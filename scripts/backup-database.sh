#!/usr/bin/env bash
# Copies the database to private off-site storage and proves the copy restores.
#
# 1. Dumps the database with the PostgreSQL 18 tools.
# 2. Restores the dump into a throwaway PostgreSQL 18 and checks that every table the dump holds came back.
# 3. Uploads the dump, downloads it again and compares the two byte for byte.
#
# Nothing here prints the database address, row counts, stored values or the tools' own error text: this runs
# where logs are public. A failed step names the step and nothing else. To see the full error, run the script
# on your own machine with BACKUP_SHOW_ERRORS=1.
#
# To restore a copy into an empty PostgreSQL 18 database:
#   pg_restore --no-owner --no-acl --exit-on-error -d <database address> keyway-<time>.dump
#
# Needs Docker and the AWS CLI, and these in the environment:
#   BACKUP_DATABASE_URL        the database to copy
#   BACKUP_S3_ENDPOINT         S3-compatible endpoint of the storage account
#   BACKUP_S3_BUCKET           private bucket the copies go to
#   AWS_ACCESS_KEY_ID          access key limited to that bucket
#   AWS_SECRET_ACCESS_KEY
set -euo pipefail

for name in BACKUP_DATABASE_URL BACKUP_S3_ENDPOINT BACKUP_S3_BUCKET AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY; do
  if [ -z "${!name:-}" ]; then
    echo "Backup is not configured: $name is not set." >&2
    exit 2
  fi
done

export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-auto}"
# Newer AWS CLI versions add checksums that not every S3-compatible store accepts.
export AWS_REQUEST_CHECKSUM_CALCULATION=when_required
export AWS_RESPONSE_CHECKSUM_VALIDATION=when_required

image="postgres:18"
container="keyway-backup-$$"
network="${BACKUP_DOCKER_NETWORK:-bridge}"
# Only this user can open the folder the dump is written to.
work="$(mktemp -d)"

cleanup() {
  docker rm -f -v "$container" >/dev/null 2>&1 || true
  docker run --rm -v "$work:/work" "$image" sh -c 'rm -rf /work/*' >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

# The tools' error text can name the server, and a failed restore can echo a statement with a password in it.
# None of it goes to the log unless the person running this asks for it.
explain_failure() {
  if [ "${BACKUP_SHOW_ERRORS:-}" = "1" ]; then
    cat "$work/step.log" >&2
    return
  fi
  if grep -q 'password authentication failed' "$work/step.log"; then
    echo "The database refused the login." >&2
  elif grep -qE 'could not translate host name|Connection refused|timeout expired|No route to host|Network is unreachable' "$work/step.log"; then
    echo "The database could not be reached." >&2
  fi
  echo "The full error is kept out of this log. To see it, run this script on your own machine with BACKUP_SHOW_ERRORS=1." >&2
}

run_quietly() {
  local label="$1"
  shift
  if ! "$@" >"$work/step.log" 2>&1; then
    echo "$label failed." >&2
    explain_failure
    exit 1
  fi
}

echo "Starting a throwaway PostgreSQL 18"
run_quietly "Starting PostgreSQL" docker run -d --name "$container" --network "$network" \
  -e POSTGRES_HOST_AUTH_METHOD=trust -v "$work:/work" "$image"
ready=""
for _ in $(seq 1 60); do
  # Over TCP on purpose: the server that runs during first-time setup only listens on a socket.
  if docker exec "$container" pg_isready -q -h 127.0.0.1 -U postgres >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done
[ -n "$ready" ] || { echo "The throwaway PostgreSQL did not start." >&2; exit 1; }

echo "Dumping the database"
run_quietly "The dump" docker exec -e BACKUP_DATABASE_URL "$container" \
  sh -c 'pg_dump --format=custom --file=/work/database.dump "$BACKUP_DATABASE_URL"'

echo "Restoring the dump into the throwaway PostgreSQL"
run_quietly "Creating the restore target" docker exec "$container" createdb -U postgres restore_check
run_quietly "The restore" docker exec "$container" \
  pg_restore -U postgres --no-owner --no-acl --exit-on-error -d restore_check /work/database.dump

# The check works from the dump's own list of tables it holds data for, so a table that never has data of its
# own (the parent of a partitioned table, say) is not counted as missing.
cat >"$work/list-tables.sh" <<'LIST'
set -euo pipefail
pg_restore --list /work/database.dump \
  | sed -nE 's/^[0-9]+; [0-9]+ [0-9]+ TABLE DATA ([^ ]+) (.+) [^ ]+$/\1\t\2/p' >/work/tables.tsv
LIST
cat >"$work/check.sql" <<'SQL'
create temp table expected (schema_name text, table_name text);
\copy expected from '/work/tables.tsv'
create temp table present as
  select e.schema_name, e.table_name
    from expected e
    join pg_namespace n on n.nspname = e.schema_name
    join pg_class c on c.relnamespace = n.oid and c.relname = e.table_name and c.relkind = 'r';
select 'expected ' || count(*) from expected;
select 'present ' || count(*) from present;
select format('select ''rows '' || (exists (select 1 from %I.%I))::text', schema_name, table_name) from present \gexec
SQL
run_quietly "Listing the tables in the dump" docker exec "$container" bash /work/list-tables.sh
run_quietly "Checking the restore" docker exec "$container" \
  psql -q -At -v ON_ERROR_STOP=1 -U postgres -d restore_check -f /work/check.sql
expected="$(sed -n 's/^expected //p' "$work/step.log")"
restored="$(sed -n 's/^present //p' "$work/step.log")"
with_rows="$(grep -c '^rows true$' "$work/step.log" || true)"
expected="${expected:-0}"
restored="${restored:-0}"
with_rows="${with_rows:-0}"
if [ "$expected" -lt 1 ] || [ "$restored" != "$expected" ] || [ "$with_rows" -lt 1 ]; then
  echo "The restore does not match the dump: $expected tables in the dump, $restored restored, $with_rows with rows." >&2
  exit 1
fi
echo "Restore check passed: $restored of $expected tables came back."

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
key="postgres/$(date -u +%Y)/$(date -u +%m)/keyway-$stamp.dump"
echo "Uploading $key"
run_quietly "The upload" aws s3 cp "$work/database.dump" "s3://$BACKUP_S3_BUCKET/$key" \
  --endpoint-url "$BACKUP_S3_ENDPOINT" --only-show-errors
run_quietly "Reading the upload back" aws s3 cp "s3://$BACKUP_S3_BUCKET/$key" "$work/readback.dump" \
  --endpoint-url "$BACKUP_S3_ENDPOINT" --only-show-errors
if ! cmp -s "$work/database.dump" "$work/readback.dump"; then
  echo "The stored copy differs from the dump." >&2
  exit 1
fi
echo "Stored and read back: $key"
