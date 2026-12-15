# Force close of token channels, claimed by the page on a new device: live testnet run

**Result: both claims went through.** A browser node that had been handed to a new device claimed its share of two
force-closed token channels. The 165 KWT reached the account, which now holds exactly 958 KWT. The 204 CKB fee
reserve came back 3 min 55 s after the claims. No defect in the product code was found.

**One run.** Each of the two cases (the user closes, the peer closes) ran once.

**What this run does not show:** how soon after the delay the page claims. The cloud machine restarted while it was
waiting, so the page was only opened 1 h 40 min after the first delay ended. See "What did not go to plan".

Token channels are in preview.

CKB testnet, production KeyWay API, 2026-12-14 and 2026-12-15. All times UTC. Transactions, blocks, block times,
epochs and balances were read from CKB RPC (`https://testnet.ckb.dev/`), not from an explorer. Times marked "script
clock" are the test machine's clock.

## Code

- officialcmg/ckb-keyway#81, branch `feat/rusd-channels`, at commit `d43fad6`. The pull request was open, not merged.
- The run used branch `chore/token-claim-run` at `c0f4894`: that commit plus three one-off scripts
  (`scripts/verify-token-claims.mjs`, `scripts/token-chain.mjs`, `scripts/token-claims-cloud.sh`). Nothing under
  `src/` differs from `d43fad6`.
- The page is the repository's test fixture (`tests/fixtures/react-sdk.tsx`), bundled locally and served under the
  production origin, with the node in the browser (Fiber 0.10.1).
- One change to the bundle, made by the script: the browser node's token whitelist, which comes from
  `@fiber-pay/sdk` and names RUSD only, also takes the test token. The node reported its tokens as `RUSD`, `KWT`.
- This run's device: a cloud machine, headless Chromium driven by Playwright.

## Setup, done on 2026-12-14 from a local machine

This part was not done by this run. It is written down as it was handed over. Where this run read something of it
from the chain, the line says so.

- Test token "KWT": a standard xUDT, 100,000 in all (type args
  `0xa387e90611baae66f4a45c48a7d0c6b93e5130a69eb057aba58a0e6dc8cfdb6d`). Read from the chain: every live cell of
  it adds up to 100,000 (1 KWT is 100,000,000 units of cell data, as the scripts count it).
- Peer: a local Fiber 0.10.1 node. It was switched off after the setup and claims nothing.
- Account: `ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqgu4kyuz22kxufnj53tjmeruppsae977ws6pa4wz`
  (secp256k1 lock, args `0x1cad89c12956371339522b96f23e0430ee4bef3a`).
- Channel 1: opened with 100 KWT, paid both ways, closed normally. The tokens came back on chain.
- Channel 2: opened with 100 KWT, 10 paid to the peer, then force-closed by the user.
  90 KWT the user's, 10 the peer's.
- Channel 3: opened with 100 KWT, 25 paid to the peer, then force-closed by the peer.
  75 KWT the user's, 25 the peer's.
- The account was then logged out on the local machine. That backs the browser node up to KeyWay, with the in-page
  watchtower's records, for the next device.

Read from the chain by this run (the page names channel 2
`0x8812dbdc62d0a39c077673ce26643ac9d1a8dbde75f76ee5a5ac8108b43c612e` and channel 3
`0x0d1f99d348d98c770cd4e23f79c7b0a9f65083e4cc853358fadbe50ab4e4a6af`):

| Step | Transaction | Block | Time, 2026-12-14 |
|---|---|---|---|
| Channel 2 funding: 362 CKB + 100 KWT | `0x2241b297c374661e64d4df406fea4f16721fb7d7d7dfbd5268d36a65579a3495` | 23388298 | 20:57:13 |
| Fee reserve: 204 CKB from the account to the node's key (secp256k1 lock, args `0x1362e6e62d7ff4506510851710a0aae3c61b3ec9`) | `0xc56883a4191b63bd7e3120c6e84f0f3a074328a99c2dd57bb665b6eaa2df42c9` | 23388301 | 20:57:56 |
| Channel 2 commitment (closed by the user): 361.99999405 CKB + 100 KWT | `0xb1bf8b716ce72fa73aea1f167e55cb830e2aafa32a036072e22a20994d96b572` | 23388307 | 20:58:32 |
| Channel 3 funding: 362 CKB + 100 KWT | `0x685b58fe652386237a95e8d7d9a94f6325938546ede6648be15727084e3183d6` | 23388320 | 21:00:11 |
| Channel 3 commitment (closed by the peer): 361.99999405 CKB + 100 KWT | `0x9be990fdeaeb2ef8a5862724b37b1c5e50367a0aa4bda2ef23e05fd073299dd4` | 23388328 | 21:01:15 |

- In each funding transaction the account put in 181 CKB and the peer's key 181 CKB (plus their parts of the fee).
- Both commitment cells are under the commitment lock (code hash
  `0x740dee83f87c6f309824d8fd3fbdd3c8380ee6fc9acc90b1a748438afcdf81d8`, 58 bytes of args), with a delay of
  `0xa000010000000001`: a relative `since` of 1 epoch.
- Channel 2's commitment is in epoch 14371 at block 855 of 1800. Its delay ends at epoch 14372, block 855 of 1800:
  block 23390107, 01:09:23 on 2026-12-15. The 1800 blocks took 4 h 10 min 51 s.
- Channel 3's commitment is at block 876 of 1800. Its delay ends at block 23390128, 01:12:27. That took 4 h 11 min 12 s.

Balances at 22:09 on 2026-12-14, before any claim:

| Where | KWT | Cells |
|---|---|---|
| Account | 793 | 93 + 300 + 400 |
| Peer's key (args `0x9a8741caa768c91a2406cb2d1257fd2ed0d88e1b`) | 7 | 1 |
| Holder (the key that minted the token) | 99,000 | 1 |
| Under the commitment lock | 200 | the two commitment cells |
| Node's key | 0 | one plain cell of 204 CKB |

## What this run did

1. **Handover check, 2026-12-14 22:07:31 to 22:08:03 (script clock).** Signed in on the new device with one emailed
   code and started the node. That was the only sign-in of this run: the later stages reused the browser profile,
   and the mailbox shows no later sign-in code. The node
   came back with the account's address and its channels. The page logged both channels as "waiting for the
   commitment delay". The page was then closed.
2. **Wait.** A script polled the chain once a minute, to open the page about 7 minutes before channel 2's delay
   ended. It did not get that far: see "What did not go to plan".
3. **Claims, 2026-12-15 02:49:21 (script clock).** The script was started again and opened the page at once. Both
   delays had ended. The node was running at 02:49:38.
4. **Block 23390859, 02:50:05.** Both claims and the sweep are in this one block, in this order: the claim on
   channel 3, the claim on channel 2, the sweep. The block's time is 44 s after the page was opened (script clock).
5. **Block 23390889, 02:54:00.** The fee reserve went back to the account.
6. **03:06:09 (script clock).** The page listed no channels. The page was closed.
7. **Logout, 03:12:51 to 03:13:06 (script clock).** The account was logged out here once, so the node is handed
   back for the next device.

Nothing was moved by hand. No other channel was opened, closed or touched.

## The transactions

### Claim on channel 3 (closed by the peer), sent by the page

`0xb3f90f64c4f7d6410a059448c7bcfd2d532b52c63dc780bb121730e27e0b5715`, block 23390859 (transaction 6 in the block),
02:50:05. Fee 1133 shannons.

| | Cell |
|---|---|
| Input 0 | Channel 3's commitment cell, `0x9be990fd…9dd4:0`, `since` `0xa000010000000001`: 361.99999405 CKB + 100 KWT |
| Input 1 | The fee reserve on the node's key, `0xc56883a4…42c9:0`: 204 CKB |
| Output 0 | Successor cell under the commitment lock: 180 CKB + **25 KWT** (the peer's) |
| Output 1 | Token cell on the node's key: 142 CKB + **75 KWT** (the user's) |
| Output 2 | Plain cell on the node's key: 243.99998272 CKB |

This claim came first. It is in a block 731 blocks and 1 h 37 min 37 s after channel 3's delay ended.

### Claim on channel 2 (closed by the user), sent by the page

`0x906fa4de3420fc392feabcd11ef60e5566edbeca2c984e74055eaca584a86049`, block 23390859 (transaction 7), 02:50:05.
Fee 1177 shannons.

| | Cell |
|---|---|
| Input 0 | Channel 2's commitment cell, `0xb1bf8b71…b572:0`, `since` `0xa000010000000001`: 361.99999405 CKB + 100 KWT |
| Input 1 | The token cell the first claim made, `0xb3f90f64…5715:1`: 142 CKB + 75 KWT |
| Input 2 | The plain cell the first claim made, `0xb3f90f64…5715:2`: 243.99998272 CKB |
| Output 0 | Successor cell under the commitment lock: 180 CKB + **10 KWT** (the peer's) |
| Output 1 | Token cell on the node's key: 142 CKB + **165 KWT** (90 from this channel and the 75 taken in) |
| Output 2 | Plain cell on the node's key: 425.999965 CKB |

So the second claim took in the token cell the first claim had made, before the first claim was in a block. It is in
a block 752 blocks and 1 h 40 min 41 s after channel 2's delay ended.

Both successor cells keep the commitment lock's code hash and the first 36 bytes of its args. The last 22 bytes
changed.

### Sweep to the account, sent by the page

`0x542da448c50b37558c5c047db523e7b59013aa429989fc7122dae912642e72bb`, block 23390859 (transaction 8), 02:50:05.
Fee 15,100 shannons.

| | Cell |
|---|---|
| Input 0 | `0x906fa4de…6049:2`, node's key: 425.999965 CKB |
| Input 1 | `0x906fa4de…6049:1`, node's key: 142 CKB + 165 KWT |
| Output 0 | Account: 142 CKB + **165 KWT** |
| Output 1 | Account: 221.999814 CKB |
| Output 2 | Node's key: 204 CKB (the fee reserve, kept) |

### Return of the fee reserve, sent by the page

`0xde48ffb677c5ca7398a4f774ebcbfa046eec3f47d400e9665ed0fad746eab778`, block 23390889, 02:54:00. Fee 7,100 shannons.

| | Cell |
|---|---|
| Input 0 | `0x542da448…72bb:2`, node's key: 204 CKB |
| Output 0 | Account: 203.999929 CKB |

That is 30 blocks and 3 min 55 s after the claims' block. After it the node's key holds no cell.

## What the page said

Every `[keyway] watchtower` message of the claims stage, in order. The script did not put a time on these lines.

```
KeyWay refused watch for channel 0x0d1f99d3…a6af Token channels are not watched yet
KeyWay refused watch for channel 0x8812dbdc…c612e Token channels are not watched yet
stored create_watch_channel, update_revocation, update_pending_remote_settlement, update_local_settlement (twice: once per channel)
channel 0x0d1f99d3…a6af: claimed 0xb3f90f64c4f7d6410a059448c7bcfd2d532b52c63dc780bb121730e27e0b5715
channel 0x8812dbdc…c612e: claimed 0x906fa4de3420fc392feabcd11ef60e5566edbeca2c984e74055eaca584a86049
channel 0x0d1f99d3…a6af: the user's share is already claimed
channel 0x8812dbdc…c612e: the user's share is already claimed
channel 0x0d1f99d3…a6af is finished on-chain (the user's share is already claimed); nothing is left to claim
channel 0x8812dbdc…c612e is finished on-chain (the user's share is already claimed); nothing is left to claim
```

- **KeyWay's own watchtower** refused both channels at every start of the node (HTTP 400 from
  `/api/v1/keyway/watchtower`, "Token channels are not watched yet"). The claims were made by the page alone.
- **Channels as the page listed them.** At 02:51:08, after the claims were in a block: both `closing`. At 03:06:09:
  no channel listed. No listing was taken before the claims: the script takes its first one 90 s after the node
  starts, and the claims were sent sooner.
- **The node's own states** did not change: channel 2 `CLOSED` / `UNCOOPERATIVE_LOCAL|WAITING_ONCHAIN_SETTLEMENT`,
  channel 3 `CLOSED` / `UNCOOPERATIVE_REMOTE|WAITING_ONCHAIN_SETTLEMENT`, at 02:51:08 and again at the logout.
- **The fee reserve.** The sweep at 02:50:05 kept 204 CKB on the node's key. The page then called both channels
  "finished on-chain (the user's share is already claimed); nothing is left to claim", and the reserve went back
  to the account at 02:54:00. So the page counts a channel as finished once the user's own share is claimed. The
  peer's share does not hold the reserve back: the peer's 10 and 25 KWT were still in the successor cells, unclaimed,
  when the reserve left. In the code a claim has to be 24 blocks deep before its channel is called finished
  (`FINAL_DEPTH`); the reserve's return is 30 blocks after the claims.
- The page sent no message for the sweep or for the reserve's return. Those two are known from the chain only.

## Final balances

Read from the chain at block 23391009, 03:13:16 on 2026-12-15, after the logout.

| Where | KWT | Cells |
|---|---|---|
| Account | **958** | 93 + 300 + 400 + 165 |
| Peer's key | 7 | 1 |
| Holder | 99,000 | 1 |
| Under the commitment lock (the peer's, unclaimed) | 35 | 25 in `0xb3f90f64…5715:0`, 10 in `0x906fa4de…6049:0`, both live |
| Node's key | 0 | no cell at all |
| **All live KWT cells** | **100,000** | 8 |

CKB: the account gained two plain cells, 221.999814 CKB and 203.999929 CKB, and the 142 CKB that carries the
165 KWT. The node's key went from 204 CKB to nothing.

## What passed

For each of the two commitment transactions:

- A claim sent by the page spent the commitment cell, in a block after the delay had ended, with the delay's
  `since` on that input.
- Output 0 of the claim is a successor cell under the commitment lock that keeps the token and the peer's tokens:
  10 KWT for channel 2, 25 KWT for channel 3.
- The user's tokens (90 and 75 KWT) went to a token cell on the node's key and were then swept to the account's
  address, as one cell of 165 KWT.

And overall:

- The account ends with exactly 958 KWT (793 + 90 + 75).
- No KWT was created or destroyed: account 958 + peer's key 7 + holder 99,000 + under the commitment lock 35 =
  100,000, and those are all the live cells of the token.
- The second claim reused the first claim's token cell.
- The fee reserve returned to the account. Nothing is left on the node's key.
- The node came back on a new device after a logout elsewhere, with what the in-page watchtower needed to claim.

## What did not go to plan

None of these is in the product code.

- **The claims were late.** The cloud machine stopped while the script was waiting. The script was still running
  at 00:09 on 2026-12-15; at 02:48 the machine had just come back up and the script was gone. Its log holds one
  line, "waiting for channel 2's delay", from 22:08:14: it never opened the page. Nothing had been claimed. The
  script was started again at 02:49:20. So the page was not open when the delays
  ended (01:09:23 and 01:12:27), and this run cannot say how soon after a delay the page claims. Once the page was
  open, both claims were in a block within 44 s.
- **No listing before the claims.** See above.
- **The claims stage did not exit.** After the page had closed (03:06), the script's process stayed alive. It was
  ended by hand at 03:12:37, so the stage's exit code (143) is not a result. Everything the stage checks had passed
  and been recorded by then. Fixed on `chore/token-claim-run` (`0175b03`): the script now exits explicitly. The
  logout ran on that commit and exited by itself. The fix was not tried on the claims stage again.
- **Page messages carry no time.** The script printed them without one.

## An observation on the CKB

Each side put 181 CKB into each 362 CKB funding cell. Each claim left the peer's successor cell at 180 CKB and took
the other 181.99999405 CKB to the node's key, from where it went to the account. So on each channel the user's side
ended with about 1 CKB more than it put in, and the peer's cell holds 1 CKB less than the peer put in. This is the token
branch of `planClaim` in `src/sdk/browser/watchtower-settle.ts`: on a token channel the party that settles first
leaves the successor at its occupied capacity (180 CKB here) and takes the rest of the cell's CKB. A CKB channel's
claim is different: there the successor keeps the cell's capacity less the user's share. Fiber v0.10.1's own
watchtower does the same on a token channel (`crates/fiber-lib/src/watchtower/actor.rs`, `build_settlement_tx`, the
token branch: for a party's own unlock the new commitment output is set to its occupied capacity and the settlement
output takes the remainder). That was read from Fiber's source when the claim was written, not checked by this run.

## Not covered

- RUSD itself. The token here is a standard xUDT made for the test.
- Hosted nodes.
- KeyWay's own watchtower. It refused both channels.
- The peer claiming first and the user taking the rest. Here the user claimed first on both channels.
- A payment in flight at the force close.
- A claim at the moment the delay ends, and a page that stays open across the delay.
- The peer claiming its part. Both successor cells were still live at the end.
- More than one run.
