# Security model and current limits

KeyWay runs on CKB testnet only. It is experimental and unaudited, and is not production custody software.

## Security model


- The Lit PKP private key is not returned to the browser or KeyWay backend by KeyWay's Actions. Lit Chipotle is a single attested TEE: any Action allow-listed in the KeyWay Lit group can read the key inside it, and KeyWay's Lit admin credential controls that allow-list.
- The backend accepts a complete CKB transaction, enforces testnet funding and fee limits, computes CCC's exact sighash, and invokes only a pinned Lit Action: the backend refuses to send Action code whose IPFS CID differs from the configured one, and Lit runs only CIDs allow-listed in the KeyWay group.
- The stored Fiber identity key is encrypted at rest. For a browser node, Lit creates the key and re-encrypts it to a one-time key generated in the user's browser, so KeyWay's backend relays only ciphertext and never receives the key in normal operation; the backend remains trusted to authorize Lit to release it. A hosted node runs on KeyWay's servers, which hold that node's operational keys and channel state.
- Web Locks, `BroadcastChannel`, and an atomic Postgres lease enforce one active browser node.
- Fiber state backups are encrypted in the browser and stored as ciphertext. Explicit logout appends an immutable generation; only the newest can be auto-claimed, older generations stay for rollback, and a restore refuses to overwrite Fiber state that already exists on the device.
- Session bearer tokens live in the embedding app's `localStorage`, so an XSS bug in that app can read them.
- `useCkbWallet().signer` is a CCC signer. The backend signs only the user's own lock, only the exact transaction it decoded and showed in the approval dialog, with a size-based fee cap and rate limits. Send limits are on by default: before an account's first send, a "Protect your account" dialog offers a daily limit of 100,000 CKB, which the user can change, and anything above it within 24 hours needs an emailed code; hosted-node Fiber payments count toward it. With the policy signer, KeyWay's Lit Action enforces the amount itself from an on-chain send-limit cell every send chains on, so the server alone can't exceed it ([research/send-limits](../research/send-limits/README.md)). The dialog runs in the embedding app's page, so a compromised page can approve transactions below that amount, and apps can replace the dialogs (including approving silently).
- Opt-in account recovery lets the user name backups (an EVM wallet or a JoyID passkey) that can move everything without KeyWay, through Omnilock's administrator path and the [rescue page](https://ckbkeyway.dev/rescue) (`app/rescue`, `src/rescue`). Turning it on changes the account's address once, to an Omnilock address naming the user's AdminList; backup changes never change it again. Turning it on and every backup change always need the emailed code and, to add one, the backup's own signature. Omnilock is pinned by data hash and has no public audit; the backup list is locked to the Lit key alone; backups approve a move by signing a readable text naming the destination and amounts, which KeyWay's verifiers (`contracts/`, unaudited) rebuild on chain. See [Account address & recovery](https://docs.ckbkeyway.dev/account-recovery).
- Email compromise can authorize recovery.

## Current limits


- Testnet only (Fiber currency `Fibt`). CKB channels have been run end to end in both node modes. Token channels (xUDT, including RUSD) are in preview: they have not been run end to end, and how they are handled after a force close has only been tested off-chain. Swaps, merchant checkout, and mainnet are out of scope.
- Cross-device Fiber state migration currently requires explicit logout. A crash, lost device, force-closed tab, or interrupted browser cannot create a fresh checkpoint, so background snapshots still need an upstream-safe database flush boundary.
- Channel balances and channel shutdown are available through `useFiber()`. The reference wallet renders both sides of each channel and can close one after an explicit confirmation; a cooperative close settles the latest balance back on CKB.
- The backend is trusted to authorize Lit operations, including Lit releasing a browser node's Fiber key to the signed-in user. It never sees that key: Lit creates it and seals it to a one-time browser key, and the backend only relays ciphertext. It holds hosted nodes' keys.
- Browser-node Fiber payments don't pass through KeyWay's backend, so they aren't counted toward the daily email-confirmation amount, and the method rules are enforced only in the SDK.
- The reference wallet uses fixed activation and maximum-payment-fee limits for a predictable demo; SDK consumers can configure channel funding and estimate payment fees.
- CKB balance is an indexer-derived sum of live cells, not an account field. The reference wallet polls it every ten seconds, so a newly mined or faucet-created cell can still appear after indexer delay.
- Lit, Fiber WASM, public peers, Resend, and the CKB testnet RPC remain external availability dependencies.
- Hosted nodes remain experimental testnet infrastructure. Every account is mapped to a dedicated native node on a persistent volume, with a host node-capacity limit. Authenticated operators can snapshot and restore state; current backups share the host volume and are not off-volume disaster recovery. Separate staging credentials are deferred to mainnet preparation. See [`docs/ARCHITECTURE.md`](ARCHITECTURE.md) and the funded recovery evidence.

