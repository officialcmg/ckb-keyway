#!/bin/bash
# Temporary, for one run. Waits until about 7 minutes before the first force-closed channel's delay ends, then
# signs the test account in and keeps its page open until both channels are claimed; ends with a report read
# from the chain. Needs: KEYWAY_TEST_APP_ID, TOKEN_ACCOUNT_EMAIL, TOKEN_ACCOUNT_PASSWORD, PLAYWRIGHT_MODULE.
cd "$(dirname "$0")/.."
SECOND=0xb1bf8b716ce72fa73aea1f167e55cb830e2aafa32a036072e22a20994d96b572
say() { echo "$(date -u +%H:%M:%S) $*"; }
say "waiting for channel 2's delay"
while :; do
  left=$(node scripts/token-chain.mjs left $SECOND 2>/dev/null)
  if [ -n "$left" ] && awk "BEGIN{exit !($left < 0.03)}"; then break; fi
  sleep 60
done
say "about 7 minutes left ($left epochs): opening the page"
node scripts/verify-token-claims.mjs claims
code=$?
say "page closed (exit $code)"
node scripts/token-chain.mjs report
say "done"
exit $code
