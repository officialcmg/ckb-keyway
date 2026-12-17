# Restarting a managed host

The host owns one writable Fiber data tree. Keep the same database, node keys,
passwords and network. Never run two hosts against it. A snapshot taken before
the most recent channel update can contain revoked state. Never automatically
restore it, even during a binary rollback.

## Provision once per environment

- Pin the existing disk. After verifying its identity and data offline or through
  the current writer, put a unique random ID (32 hex characters) in
  `KEYWAY_MANAGED_DATA_DIR/.volume-id` without overwriting an existing marker.
  Set `KEYWAY_MANAGED_VOLUME_ID` to that ID outside the disk. The check is
  optional for compatibility. Set it for production. It catches wrong mounts,
  not stale clones. The host never creates the marker.
- Run one writer, stop before replacement, forward SIGTERM to tini and allow at
  least 60 seconds to exit. The host budgets 25 seconds for HTTP work, 3 for
  markers and up to 20 for child exit. A forced stop can interrupt operations.
- Use GET /healthz as a readiness probe only. Keep the service private. Route
  non-ready alerts and repeated recovery-blocked logs to the operator. Do not
  use this probe to kill a recovering host. Allow time for all nodes to start.
- Railway uses RAILWAY_DEPLOYMENT_DRAINING_SECONDS=60, one replica, no overlap
  and the existing /fiber volume. Confirm the *outgoing* deployment has grace.
  ECS Fargate uses stopTimeout=60. Do not use an ECS service-managed EBS task
  volume as the sole durable copy. On EC2, retain the disk independently of the
  instance and fence the previous writer before reattachment.
- The first rollout from a version without these endpoints needs an external
  maintenance window and independent before/after channel checks. Use the same
  checks for emergencies. A direct platform restart skips preparation.

## Planned changes

1. Pause upstream jobs and admission of wallet operations. Wait for active work
   to finish, including submitted payments. The gate covers managed HTTP calls.
   Fiber peers can still initiate activity independently.
2. Use the private host bearer token for POST /restart/prepare. Proceed only
   on HTTP 200 and phase prepared. Compare the returned channel count against
   monitoring. A 409 means stop. Inspect GET /restart and the authenticated
   GET /readyz. A failed scan returns to serving. If the response was lost,
   read the phase before deciding. Cancel a prepared restart on the original
   host with POST /restart/cancel and verify serving before resuming traffic.
3. Restart promptly. Both scans must agree and all live peers must be connected.
   The volume stores only a channel count and SHA-256 digest at .restart.json.
   It covers the user and node identity, peer, channel ID, outpoint, commitment
   hash and both balances. This is a comparison record, never a backup.
4. Wait for GET /healthz to return 200, GET /restart to say serving, and the
   recovery verified log to match the expected count. Independently check
   channel health and reconcile outstanding payment hashes before resuming.
   Never resend a payment because the HTTP response was lost.
5. If verification fails, keep traffic paused. The host retries the comparison
   every five seconds while nodes reconnect. A peer can legitimately change
   state during the window. Compare live state with independent records and
   investigate differences before any manual intervention. A corrupt record
   requires operator repair. Do not erase it to pass the check, force-close
   channels, restore an old database or start a second writer.
