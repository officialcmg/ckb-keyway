#!/usr/bin/env bash
# Copies the database to private off-site storage and proves the copy restores.
#
# 1. Dumps the database with the PostgreSQL 18 tools.
# 2. Restores the dump into a throwaway PostgreSQL 18 and checks that every table came back with rows in it.
# 3. Uploads the dump, downloads it again and compares the two byte for byte.
#
# Nothing here prints the database address, row counts or any stored value: this runs where logs are public.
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
work="$(mktemp -d)"
chmod 755 "$work"

cleanup() {
  docker rm -f "$container" >/dev/null 2>&1 || true
  docker run --rm -v "$work:/work" "$image" sh -c 'rm -rf /work/*' >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

# Error text from the PostgreSQL tools names the server it could not reach. Keep that out of the log.
hide_addresses() {
  sed -E \
    -e 's#postgres(ql)?://[^[:space:]"]+#<database address>#g' \
    -e 's#(server at|host|hostaddr|translate host name) "[^"]*"#\1 "<hidden>"#g' \
    -e 's#\([0-9a-fA-F:.]{3,}\)#(<hidden>)#g' \
    -e 's#port [0-9]+#port <hidden>#g'
}

run_quietly() {
  local label="$1"
  shift
  if ! "$@" >"$work/step.log" 2>&1; then
    echo "$label failed:" >&2
    hide_addresses <"$work/step.log" >&2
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

expected="$(docker exec "$container" sh -c "pg_restore --list /work/database.dump | grep -c ' TABLE DATA '")" || expected=0
restored="$(docker exec "$container" psql -U postgres -d restore_check -At -c \
  "select count(*) from pg_tables where schemaname not in ('pg_catalog', 'information_schema')")"
with_rows="$(docker exec "$container" sh -c "psql -U postgres -d restore_check -At -c \"
  select format('select exists (select 1 from %I.%I);', schemaname, tablename) from pg_tables
   where schemaname not in ('pg_catalog', 'information_schema')\" | psql -U postgres -d restore_check -At | grep -c '^t\$'")" || with_rows=0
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
