# Architecture

The Better Auth/Resend replacement is local and pending cutover; see `AUTH_REPLACEMENT.md`. Legacy test identities are not migrated. Permanent KeyWay accounts, wallet mappings and bearer sessions are isolated by registered application.

## Key separation

CKB KeyWay deliberately uses two unrelated secp256k1 identities.

| Identity | Responsibility | Custody in the MVP |
| --- | --- | --- |
| Lit PKP | CKB cells and on-chain channel funding witness | Private key remains inside Lit; KeyWay receives signatures |
| Fiber node key | P2P identity and off-chain channel-state signing | Browser node: created inside Lit and re-encrypted inside Lit to a one-time browser key, so the backend relays only ciphertext into WASM memory. Hosted node: held by KeyWay's host |

The Fiber key is never derived from the PKP, an OTP, or an ECDSA signature.

## Runtime path

```text
KeyWay React OTP modal
       |
       v
managed KeyWay backend -- server-side Better Auth OTP/session and Resend delivery
       |
       +------------------------ Railway Postgres wallet metadata
       |                                  |
       |                                  +-- one Lit PKP per user
       |                                  +-- encrypted Fiber key
       v
pinned Lit Chipotle Actions
       |
       +-- sign validated CKB sighash
       +-- create Fiber key, re-encrypt it to the browser

Browser mode                         Managed beta
  Web Lock + backend lease            Railway private network
       |                                      |
       v                                      v
FiberBrowserNode / IndexedDB          native fnn / durable volume
       |                                      |
       +--------------- Fiber testnet --------+
```

The public SDK targets `https://api.ckbkeyway.dev` internally. Consumers neither provide an API URL nor import server code; CKB KeyWay operates this backend as part of the service.

The Next.js reference app imports only the published `@ckb-keyway/react` package, which re-exports the lower-level browser API. It contains no `app/api` routes and is not the backend. `server/index.ts` and `src/server` build and deploy independently to Railway; neither is included in the npm package.

## External funding boundary

1. Fiber negotiates a collaborative transaction with the selected peer.
2. CCC converts the transaction into KeyWay's signer representation.
3. `/api/keyway/sign-transaction` resolves every input cell and requires at least one KeyWay-controlled input.
4. Policy requires exactly one testnet Fiber FundingLock output and at most 1 CKB total fee. A token channel may carry one standard token (xUDT or sUDT), only on the channel output and the user's own change. There is no cap on the channel size.
5. CCC identifies exactly one KeyWay signing group and computes its CKB sighash.
6. The pinned Lit Action signs the 32-byte digest. The backend recovers and compares the PKP public key.
7. KeyWay inserts only that group's witness. Fiber verifies the transaction structure is otherwise unchanged and submits it.

Peer-owned inputs and peer change are expected because Fiber funding is collaborative. They are included in total fee accounting but are never presented as KeyWay-owned funds.

## Recovery and concurrency

The application-scoped KeyWay identity, PKP, CKB address, and encrypted Fiber key can be recovered after login. The address is the Lit key's secp256k1 address until the user opts into account recovery, which moves the account once to an Omnilock address in administrator mode (`0x00 ‖ blake160(Lit public key) ‖ 0x01 ‖ AdminList type hash`); the Lit key keeps signing on the owner path. The AdminList is a Type ID cell holding the root of the backup list (EVM wallets, flag 0x12; JoyID passkeys through the WebAuthn verifier in `contracts/`), and the transaction that writes it records the full list in a witness, so the list and its proofs can be rebuilt from the chain. Adding or removing a backup only rewrites the AdminList, so the address doesn't change again. `src/server/recovery.ts` builds and checks those transactions and always requires the emailed code; `src/server/legacy-sweep.ts` moves funds that reach the old address to the new one when the user signs in; `src/rescue` is the standalone rescue used by `/rescue`, which needs only a public CKB node and one backup. The browser never receives backend provider credentials; it calls KeyWay's `send-code`, `verify-code`, `session`, and `logout` API routes. Explicit logout stops Fiber while retaining the device lease, encrypts the wallet-scoped IndexedDB databases in the browser, uploads only ciphertext, and releases ownership after the backend acknowledges the backup. Each upload appends an immutable generation; only the newest generation can be auto-claimed, older generations stay for rollback, and `KEYWAY_BACKUP_GENERATIONS` bounds retention without pruning a claimed generation. A device claims and restores that backup before starting Fiber. The import uses fresh local database names and switches a persisted pointer only after the import succeeds; a returning device retains its older databases without starting or overwriting them. Exports rename only the selected databases to the wallet's canonical backup names. The pointer is persisted before confirming the claimed backup to the server. Crashes and forced tab closure cannot create this final checkpoint, so users must log out before changing devices.

Within the primary browser, a Web Lock and `BroadcastChannel` prevent duplicate tabs. A short atomic Postgres lease prevents a second browser process from using the same identity concurrently.

The browser sends a lease heartbeat every 30 seconds and the backend expires an abandoned lease after 120 seconds. SDK lifecycle events separate wallet recovery from Fiber startup, so applications can show the recovered CKB identity while the node restores state and connects.

`KeyWayProvider` starts Fiber automatically after OTP when `autoStartFiber` is true; otherwise the app calls `useFiber().start()`. Browser-node startup recovers the wallet, acquires the browser lock and backend lease, restores a claimed backup when present, unwraps the Fiber key, starts the WASM node, connects testnet relays, and reads the initial CKB balance. `useFiber().stop()`, logout, provider unmount, and page refresh stop the running instance; only explicit logout performs the encrypted handoff. A rejected lease heartbeat stops the node and surfaces an SDK error instead of leaving a stale instance running.

Relay connections provide P2P reachability and gossip; they are not payment channels. The reference activation flow opens a public channel with an official browser-reachable testnet channel provider (`bottle` or `bracer`). Each node builds routes from its gossiped network graph, so two KeyWay users can pay through a shared routing provider without having a direct channel. The exact balance split of remote channels is not globally reliable, so `dry_run` can test a requested amount but cannot promise a stable sender-to-recipient maximum.

`listChannels` exposes local, remote, offered-TLC, and received-TLC balances for channels known to the browser node. A channel's `channel_outpoint` is the CKB funding cell reference (`tx_hash` plus output `index`) that anchors the off-chain state. Cooperative or forced `shutdownChannel` eventually consumes that funding cell and creates settlement cells from the latest enforceable allocation; forced settlement may remain pending for the negotiated commitment delay. A cooperative close pays the user's side to their own address. In Fiber 0.9.1 a forced close settles to the node's own key instead; until Fiber pays it to the close address, KeyWay sweeps it to the user's address (browser nodes settle to a key derived from the Fiber key and the SDK sweeps it on start and every 10 minutes; hosted settlements are swept by the backend while the user's node is in use).

The reference wallet lives at `/app`; `/` is the pitch-oriented project landing page. The wallet treats ready-channel `local_balance` values as the user's Fiber balance and displays the on-chain CKB cell balance separately. Its transit-map channel list includes every non-closed channel and renders `local_balance` as "You" and `remote_balance` as "Peer", so pending lifecycle states and both sides of each channel remain visible. Each row offers a cooperative close behind an explicit confirmation sheet that shows the user's balance, the peer, and the network; a shutting-down channel is shown as closing until settlement returns the balance to CKB.

## Trust boundaries

- Better Auth verifies application-isolated email OTPs and binds database sessions to validated application scope. Resend delivers email.
- The KeyWay backend is trusted to map users to PKPs, enforce transaction policy, hold provider credentials, and authorize Lit calls.
- Lit protects PKP key material inside a single attested TEE (Chipotle) and executes only Actions whose CIDs are allow-listed in the KeyWay group for the permitted PKPs. KeyWay's Lit admin credential controls that allow-list, and the backend refuses to send code that doesn't match its pinned CID.
- The backend never sees a browser node's Fiber key: Lit creates it and seals it to a one-time browser key, and the backend only relays ciphertext. It remains trusted to authorize Lit to release the key to the signed-in user. It holds hosted nodes' keys.
- `fiber-js` owns live channel-state correctness and local persistence.
- CKB enforces the final funding and settlement scripts.

## Managed-node beta

The backend contains a controlled testnet gateway that gives each managed account its own native `fnn` process, CKB key, Fiber identity, and data directory. A managed-host service starts known nodes from one persistent Railway volume and lazily provisions new users. Native RPC ports bind to loopback; the HTTPS operator gateway requires a shared bearer token and an opaque hash of the permanent application-scoped KeyWay account ID. No unauthenticated RPC is exposed. Explicit account-to-node assignments take precedence so an existing node can keep its identity and channels during migration. Duplicate assigned URLs are rejected so two users cannot share a Fiber database. Payment submission requires a successful dry run and a one-use confirmation bound to the exact invoice and fee limit. Mutating requests are serialized per user and carry idempotency keys to prevent duplicate operations during retries.

`fiberNode="hosted"` is the default; `fiberNode="browser"` remains available explicitly. Browser and native Fiber databases are not interchangeable, so existing browser channels cannot be silently moved into the native node. Funded payment and recovery checks in both modes, plus production headless managed login without isolation headers, are recorded in `TESTNET_EVIDENCE.md`. These checks used disposable testnet accounts on the existing deployment; isolated staging identity-provider credentials are deferred to mainnet preparation. Managed hosting trusts KeyWay's host with operational Fiber keys and channel state.

Managed channel connections use the approved public peer's key with `addr_type: "tcp"`, allowing native Fiber to resolve current addresses from gossip. A fresh node can fall back to a verified TCP bootstrap hint when gossip has no address yet; the handshake must still match the approved public key. Bootstrap addresses can become stale and are not identity authorities. Browser connections continue to use WSS seeds. Both paths wait for the peer handshake before negotiating a channel.

Funding transactions use CCC's native JSON-RPC transformer before submission, excluding cached input metadata while preserving the transaction hash and witnesses. The gateway applies the same transformation for older SDK versions, which native Fiber otherwise rejects as invalid parameters.

The managed host checks once per minute for processes that have been running for at least 15 minutes with no queued or active user operation and no user operation completed in the last 15 minutes. Reads count as activity. The host checks pending openings and the full channel history twice. Only an empty or fully settled node with a readable funding record can sleep. Unresolved signed funding, unknown state, pending transfers, a changing snapshot or a failed lookup keeps the node running. Scans run serially and never overlap.

Hibernation stops the process and preserves the account assignment, keys, store and funding history. A request arriving during the stop waits for cleanup and then starts the same node. Hibernation does not close channels or move CKB. The host logs aggregate counts of stops and errors. Set `KEYWAY_MANAGED_HIBERNATION=false` before host startup to disable the periodic sweep. Existing capacity rules still apply.

The managed host caps load with `KEYWAY_MANAGED_MAX_NODES` (default 16 concurrent nodes). Only connecting a hosted node (`node_info`, which the SDK's start and fee reserve call first) creates a node; any other call for a user without one is refused. When the host is full, a new node takes the place of the least recently used running node that holds no channels: none, or all closed and not waiting for on-chain settlement, or, for a channel the node opened (KeyWay opens only channels the user's account funds), still in a state where Fiber can abort the funding (before our funding signatures are sent) with no signed funding handed to the node. A channel a peer opened counts as unfunded only while it is still negotiating, or collaborating with no step taken (where Fiber leaves a channel after a peer's premature `TxComplete`, and which it can't leave): Fiber accepts it on its own and may fund it from the node's own CKB as the peer's messages arrive. A node's channels are listed once more right before it is stopped, and it stops only if they haven't changed since it was checked. Each node keeps a `keyway-funded-channels` record of the channels whose signed funding it was handed, since Fiber passes submitted funding straight to the peer; channels from before a node's record began count as funded once past negotiation. The record also lists the cells each submitted funding spends: a channel not yet ready whose funding spends a cell that another transaction spent, while the funding itself isn't on chain or in the pool (CKB must say so twice, a minute apart), can never be funded and no longer keeps its node running (it stays in the record). A node with channels is never stopped this way, nor is one handing its user's signed funding for a waiting channel to Fiber (until a minute after Fiber answers). Nor is one started in the last minute (whatever its use, so each slot changes hands at most once a minute; which waiting account gets a freed slot is first come, first served, so accounts that ask constantly can crowd out others), one kept busy by its user's requests for less than 30 seconds (counted from when its queue last went busy after 10 idle seconds, so back-to-back requests don't renew it), or held after a successful setup step (a peer connection, channel open or funding submission) in the last five minutes; a call is given up once the API stops waiting for it. A setup is held at most 15 minutes from its first step, each user gets 3 held setups an hour, and at most half the host is held at once; reads don't hold a node. A node about to be handed signed funding for a channel it lists as waiting for it (the host refuses any other submission, or one it can't check; a submission Fiber refuses before sending anything is undone; funding already recorded for a channel Fiber still lists as waiting may be submitted again, and its record then stays whatever Fiber answers, without the recorded cells if the retry spends others), or found with a channel (including one a peer opened, seen in its channel list), gets a `keyway-channels` marker in its data directory, and every start checks a node's channels and records that it was checked. After a restart the host starts marked nodes first, and every other node starts on its user's next request. A node that exits unexpectedly counts as unchecked again (it may hold a channel nothing listed), so it is started again until it runs and counts as offline meanwhile. For the same reason a node carries a `keyway-running` marker from before its process spawns (Fiber starts its network before its RPC answers), removed only once it has been stopped for inactivity or capacity with nothing to watch, or when its start failed before Fiber created its store: a node that was running when the whole host was lost, or that was stopped for a snapshot or restore, starts after a restart and counts as offline until it runs. One that may hold channels and isn't running (a failed start or a crash) is retried with backoff up to every minute, may, if marked, take the place of any node without channels that isn't submitting funding (but not again after a failed start until it has run, or for ten minutes), and makes `/readyz` answer 503 `degraded` with an `offline` count until it runs. A node whose restore was interrupted never makes room for itself. Every running node's channels are checked as the host shuts down. A node with channels stopped for a snapshot or restore counts as offline until it runs again, and a restore that leaves one stopped has it started. Until the nodes to start after a restart are known, `/readyz` isn't ready, and listing them is retried if it fails. The API refuses a funding fee rate below 1000 shannons/KB, and forwards channel funding only if KeyWay signed that transaction for the account, and sends KeyWay's signed copy (Fiber doesn't check the signatures on submitted funding). The API refuses a new channel open once a hosted node has 32 unfinished channels or 200 channel records, and a new peer connection once it would pass 32 peers, counting dials Fiber has started whose peer isn't listed yet (until the peer they named by key connects, or for a minute). Retiring a node also requires that its own CKB key holds nothing, that no channel funding cell is live, and that every channel whose signed funding the node was handed is still listed and finished (Fiber deletes a channel whose funding it aborts). State is protected by an operator-driven snapshot API on the same bearer-token boundary:

| Request | Effect |
| --- | --- |
| `GET /users/:id/backups` | List snapshots with size, creation time, and digest |
| `POST /users/:id/backups` | Stop the user's node, encrypt its archive, record the digest and authentication metadata, prune older generations, restart the node |
| `POST /users/:id/restore` | Stop the node, authenticate and decrypt the archive, verify the directory digest, stage and swap the database, restart the node |

Snapshots live under `KEYWAY_MANAGED_BACKUP_DIR` (default `/fiber/backups`, currently the same persistent Railway volume), retain `KEYWAY_MANAGED_BACKUP_GENERATIONS` generations (default 3), and refuse a data directory larger than `KEYWAY_MANAGED_MAX_BACKUP_BYTES` (default 512 MiB). New archives use AES-256-GCM with `KEYWAY_MANAGED_BACKUP_KEY`; the entire archive is authenticated before extraction. A restore refuses missing metadata or modified content and preserves the existing directory until the replacement succeeds. A leftover `.previous` directory blocks startup and further restoration pending operator recovery. RPC, snapshots, restores, and automatic restarts are serialized per user. The pinned native runtime is Fiber 0.10.1 (d9b6bbd). Before an existing store first starts on this version, the host creates a stopped-node snapshot and approves only the known non-breaking schema update from 20260618120000 to 20260925120000. Unknown or breaking migration prompts are refused. These snapshots protect node-state recovery but are not off-volume disaster recovery.

See [Managed host restarts](MANAGED-RESTART.md) for maintenance, disk identity and recovery verification.
