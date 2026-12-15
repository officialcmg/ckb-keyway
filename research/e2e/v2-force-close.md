# Force close on Channel V2 (Fiber 0.10.1): live testnet results

**Result: both modes finished.** In each mode a committed transaction downstream of the commitment pays the user's own
address: 4 h 02 min after the force close with the node in the browser, 4 h 05 min with a hosted node.

**One defect found, in browser mode, since fixed on `main`:** the user's share arrived, but the 62 CKB fee reserve
stayed at the node key, and would have stayed for good. It came back to the user's address once the page ran an SDK
with a fix. See "Defect: the fee reserve never came back in browser mode". The fix that is on `main` now came with
officialcmg/ckb-keyway#50 and is not the one this run used. It was run live after an honest force close on 2026-12-03:
see "Run on the released code, 2026-12-03" below.

**Run again on 2026-12-09 against the same public peer, which now announces Fiber 0.11.0-rc2:** both modes finished
and the share and the fee reserve came back in each. See "Run against the public peer on Fiber 0.11.0-rc2,
2026-12-09" at the end.

CKB testnet, production KeyWay API, 2026-11-18. All times UTC. Block numbers, block times and epochs are from CKB RPC
(`testnet.ckb.dev`), not an explorer; times marked "harness clock" are the test machine's clock when the SDK call
returned. SDK: `main` (`67b6b79`, `@ckb-keyway/react` 0.2.14, Fiber 0.10.1) built locally and served under the
production origin, for everything up to and including the payment to each user's address; the last browser-mode step
(the fee reserve's return) ran this branch's SDK as it was then (commit `e020d97`), with a first fix that is no longer
on this branch. The API and the hosted nodes are production.

The 2026-11-17 live run (`docs/LIVE_TEST_2026-11-17.md`) left the force close of a Channel V2 channel to unit tests.
This run does the honest force close (the node closes with its own latest state) once with the node in the browser and
once with a hosted node. Not part of this run: the penalty for a revoked state (run live since, see
officialcmg/ckb-keyway#50), and a node database created on Fiber 0.9.1.

## What was done

Two disposable accounts (emailed sign-in codes), one per mode, at the same time:

1. Sign in, fund the user's address with 10,000 CKB from the Nervos testnet faucet, start the node.
2. Open a public channel with 500 CKB through the SDK. Both channels were opened with the public testnet node
   `02b6d4e3ab86a2ca2fad6fae0ecb2e1e559e0b911939872a90abdda6d20302be71`, which added 250 CKB to each.
3. The two accounts paid each other 1 CKB over these channels, routed through that node (each payment `Success`, fee
   0.001 CKB), so each channel was closed from a state after one payment sent and one received, with no payment pending.
4. Force close through the SDK: `node.shutdownChannel({ channel_id, force: true })`, approving the "Force close" dialog.
5. The page stayed signed in with the node running (browser mode) or in use, listing its channels every minute (hosted
   mode), while the harness followed the funding cell on chain until a transaction downstream of the commitment paid
   the user's own lock.
6. Browser mode only, after the payment: the harness was started again on the same account and browser profile to
   see whether the fee reserve left at the node key would come back too, first with the same SDK for 45 minutes, then
   with the first fix. (In hosted mode the reserve came back with the share.)

Harness: `research/e2e/browser-settlement.mjs` (`FIBER_MODE=hosted` for the hosted run, `KEYWAY_EVIDENCE` for each
run's own folder, `KEYWAY_PAY_WITH` for the payment exchange, `KEYWAY_RESERVE_MINUTES` for how long a run stays on
after the payment to watch the fee reserve), `research/e2e/trace-close.mjs` to read a close from the chain,
`research/e2e/claim-dry-run.mjs` for the early check below. The reserve watch was added during the run: the two
restarts in step 6 were made by hand, by marking the saved run as paid but not finished.

## Browser mode

- User address `ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsq0xg7plqezsvqhv3qjd50lxw05h9el0wuqlxgqgr`
  (secp256k1 lock, args `0xe64783f06450602ec8824da3fe673e972e7ef770`)
- Node `023378f0ecf198e02856ae7f16ed6a8e7f2e53c9b5b00962446a6fd093c5a58fbf`
- Channel `0xb3189e4cf4b3f0e1dc0d0168f55c1099cbca386c27f624fd7525c57d21200a1c`

| Step | Transaction | Block | Time (UTC) |
|---|---|---|---|
| Funding, 750 CKB (500 user + 250 peer) | `0x0c198c84841fb485a3fef9d185379eb6336558920fec14f221b0b321f4783a2e` | 23099036 | 01:06:16 |
| Fee reserve, 62 CKB to the node key (lock args `0xdca3a45df6d6ea042294af013a4a80d58f7c1956`) | `0xb2d7cc8466720aab75f88e8335e7ae11ab220b4a996ca6fc2ab408c4b0c2459a` | 23099040 | 01:07:09 |
| Payment sent, 1 CKB (payment hash `0x37484c8d…af67`) and received, 1 CKB (`0x7137d471…f02d`) | off chain | n/a | 01:13:06 (harness clock) |
| Force close accepted by the node | n/a | n/a | 01:13:08 (harness clock) |
| Commitment, 749.99999543 CKB | `0x314702be3d8d98f1efb15ed0cf7404bfc0c1ebd86411e9cc6fcf3aa5d0c23879` | 23099093 | 01:13:25 |
| The peer's side claims first: 250.001 CKB out of the commitment cell, 499.99899543 CKB left in a successor commitment cell for the user | `0x16c198dfa5160275120e9ef2a39cabaa6969c63710764e32d906b34af109ba7e` | 23100896 | 05:13:39 |
| Claim of the user's share by the in-page watchtower: the successor cell and the 62 CKB fee reserve in, 561.99898905 CKB to the node key | `0x63466adcc2bb9842e8a1cc8253bf98f888acb0c5f53639f5ff9c5479e3b245e1` | 23100903 | 05:15:06 |
| Sweep by the SDK: **499.99896589 CKB to the user's address**, 62 CKB (the fee reserve) kept at the node key | `0x91ff72f977e25838bf02fba093c6ea0b025a956ee1b7b15c25bb185cc42e6849` | 23100909 | 05:15:45 |
| Return of the fee reserve, by the SDK with the first fix (commit `e020d97`): 61.99988206 CKB to the user's address, nothing left at the node key | `0xa3b3bce7c638b5f7b87895753554d67664a319d0cda890715421521ce317ccdd` | 23101293 | 06:08:40 |

The commitment cell's lock args are 58 bytes (Channel V2), commitment number 5, delay `0xa000010000000001`: a relative
`since` of 1 epoch. The commitment is in epoch 14210 at block 1441 of 1800, so the delay ends at epoch 14211, block
1441 of 1800. That is block 23100893, 05:13:09.

- **Commitment delay observed:** 4 h 00 min 14 s (1803 blocks) from the commitment's block to the first block with a
  claim in it; the delay itself (1800 blocks) took 3 h 59 min 44 s.
- **Force close to the user's address:** 4 h 02 min 37 s (force close accepted 01:13:08 harness clock, sweep in a
  block at 05:15:45); 4 h 02 min 20 s from the commitment's block. The user's own claim and sweep took 2 min 36 s from
  the end of the delay.
- **Amounts:** the user's balance in the channel was 499.999 CKB (500 funded, 1.001 paid including the routing fee, 1
  received). 499.99896589 CKB reached the user's address: 0.00003411 CKB less, which is the commitment transaction's
  fee (457 shannons), the claim's fee (638) and the sweep's fee (2316). The reserve's return cost another 11794
  shannons. At the end the node key held 0 CKB and the user's address 9999.99850945 CKB of the 10,000 from the
  faucet (`get_cells_capacity` at block 23101301).
- **The peer's part:** claimed by the peer's side three blocks after the delay ended, in one transaction with the
  delay's `since` on the commitment input: 250.001 CKB went, together with one of that lock's existing cells, to the
  secp256k1 lock with args `0x24ab9e804a1b7f3f303ff54af57e6a0112c72f2a` (1412.00095478 CKB, still live at the time
  of writing; fee 785 shannons). That this lock is the public node's own is inferred from it paying the fee and
  receiving the peer's part; it was not checked any other way.

Early check, 01:16 (before the delay): the claim the in-page watchtower builds for this commitment (unlock `0xFE`,
`since` `0xa000010000000001`, 499.999 CKB out of the cell for the user, 250.00099543 CKB left in a successor cell for
the peer), built from the page's own watchtower data without the fee cell and run through CKB `estimate_cycles`, was
accepted by the commitment lock (1,513,074 cycles). Nothing was sent.

### What did not go to plan in browser mode

The watchtower's first claim, at 05:13:38 (harness clock), was the one checked above: it spends the commitment cell
itself. The node pool refused it (`PoolRejectedRBF`, "Tx's current fee is 785, expect it to >= 1962 to replace old
txs") because the peer's claim of the same cell was already in the pool. The watchtower logged "could not be settled
yet" and, on its next pass a minute later (05:14:38), claimed the user's share from the successor cell the peer's
claim had left, with no `since`. That transaction is the claim in the table. So the claim that ran live is the
"peer settled first" one; the "user settles first" claim was only checked with `estimate_cycles`, not committed.

Who settles first decides who carries the commitment transaction's fee: the first claim takes its full balance out
of the cell and the rest stays in the successor. Here the peer was first, so the 457 shannons came off the user's
part (499.99899543 CKB instead of 499.999). In the early check, where the user would have been first, they came off
the peer's part.

### Defect: the fee reserve never came back in browser mode

**What happened.** The sweep at 05:15:45 paid the user's share and kept 62 CKB at the node key, as it does while any
channel may still need settling. After that sweep nothing of the channel was left to settle: the commitment cell and
its successor were both spent. The harness kept the page open with the node running for another 45 minutes (05:18:46
to 06:04:37, after a restart of the harness, which had ended at the payment). The node went on reporting the channel
as `CLOSED` / `UNCOOPERATIVE_LOCAL|WAITING_ONCHAIN_SETTLEMENT` at every reading, one a minute, and at 06:04:37 the
node key still held the 62 CKB. The hosted node, by contrast, dropped `WAITING_ONCHAIN_SETTLEMENT` within a minute
and a half of its claim, and the API's sweep returned the share and the reserve together.

**Root cause** (Fiber v0.10.1 source, `d9b6bbd`). A node checks every 5 minutes whether a force-closed channel has
settled: no live cell is left under the commitment lock (`network.rs`, `check_channel_shutdown_settlement`). The
browser node does notice this: its log has "on-chain settlement reconciliation incomplete; keeping
ONCHAIN_SETTLEMENT_CONFIRMED" (`channel.rs:4438`) 46 times, from 05:15:36 to 06:03:43. But it only drops
`WAITING_ONCHAIN_SETTLEMENT` when no payment of the closing commitment is unresolved, and
`has_unresolved_onchain_tlcs` (`onchain_tlc_reconcile.rs`) answers "unresolved" for every force close that has no
stored settlement snapshot ("a force-close without a valid snapshot must keep waiting"). The only places that store
that snapshot build it from `store.get_local_watch_channel`, the node's own watchtower data, and without the
`watchtower` feature that function returns `None` (`store_impl/mod.rs`). `fiber-wasm` compiles the library with
`default-features = false`, so the browser node never has a snapshot and never finishes a force close, with or
without payments. The SDK released the reserve only when the node reported every channel as finished
(`needsFeeReserve`), so in browser mode one force-closed channel kept the reserve at the node key for good.

**The first fix, used in this run** (commit `e020d97` of this branch; no longer on it). For a channel closed by
force and still reported as waiting, the browser sweep asked the chain instead of the node: it followed the funding
cell to the commitment and through every settlement, and released the reserve once nothing was left under the
channel's commitment lock, which is the node's own test.

**On the same channel.** The page was started again at 06:08 with that SDK (same account, same browser profile). On
its first sweep the SDK sent the 62 CKB to the user's address: `0xa3b3bce7…ccdd`, block 23101293, 06:08:40. The node
still reported the channel as waiting at that time.

**The fix on `main`** (officialcmg/ckb-keyway#50, merged as `cbf33bb`). The same defect showed after a penalty, and
that pull request fixes it for every kind of close on chain, so this branch's own fix was dropped for it. The
in-page watchtower records what it sees of a force close and calls a channel finished only when the chain shows
nothing left for the user, the transaction that shows it is 24 blocks deep, and the node reports the channel closed
by that same close; the sweep keeps the reserve until then (`channel-closures.ts`, `watchtower-pass.ts`, the reserve
gate in `create-keyway.ts`). Until then the channel is listed as `closing`. So after an honest force close the
reserve now comes back once the user's claim is 24 blocks deep and the node has reported the close, not on the first
sweep after the claim. Its test for this case is "an honest force close keeps the fee reserve until the user's share
is claimed and the claim is buried" (`tests/watchtower-settle.test.ts`), on a fake chain. **At the time of this run
that fix had not been run live after an honest force close** (its live runs were penalties); it has been since, see
"Run on the released code, 2026-12-03". When a hosted node's reserve is released is unchanged; the sweep's
arithmetic and the check for an existing reserve, which hosted mode shares, did change there.

A user who force closes a browser-mode channel on 0.2.14 should be in the same position until they run an SDK with
a fix: the share paid, the 62 CKB reserve at their node key. On this channel the reserve came back on the first
sweep after the update to the first fix; no other account was checked.

## Hosted mode

- User address `ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsq2ntrl0h0gej7g7ashkmjrlwalp8srrwwc66rlyc`
  (secp256k1 lock, args `0x5358fefbbd199791eec2f6dc87f777e13c06373b`)
- Node `02a9aa320f1365214e620ba56c575b454ccf60e9fae5e3f108ef97edb1fbc0887a`
- Channel `0xe19de0cd53e5014f65d5eb7684d349eb789f630c7015794245127a8b8d7e19c3`

| Step | Transaction | Block | Time (UTC) |
|---|---|---|---|
| Funding, 750 CKB (500 user + 250 peer) | `0x103eb91868ec9532bf995d83b3b17e9ed6101f8c69ac2875861f1c5e87490c6e` | 23099035 | 01:06:12 |
| Fee reserve, 62 CKB to the hosted node's key (lock args `0x536e4e20a4becc6ea4787d1b420c5676714611d2`) | `0xd3f163cd15ff532483e6fec63967235c3c35a40efa6b23542453ee49d1826b88` | 23099040 | 01:07:09 |
| Payment sent, 1 CKB (payment hash `0x7137d471…f02d`) and received, 1 CKB (`0x37484c8d…af67`) | off chain | n/a | 01:12:24 and 01:13:06 (harness clock) |
| Force close accepted by the node | n/a | n/a | 01:13:07 (harness clock) |
| Commitment, 749.99999543 CKB | `0xf68fb120c50b9e26aedb6ba656d0c68e8306e4fa06f2342125d985ecb4777ffd` | 23099093 | 01:13:25 |
| The peer's side claims first: 250.001 CKB out of the commitment cell, 499.99899543 CKB left in a successor commitment cell for the user | `0xebc89d13cff34a0de9a3e710271c13cd92b63a53562a250a86c75b9777e4a395` | 23100896 | 05:13:39 |
| Claim of the user's share by the hosted node's watchtower: the successor cell and the 62 CKB fee reserve in, 561.99898905 CKB to the hosted node's key | `0x8b6c592c26ed382952b9b80b9241ef5d317c66fdce29f0ea6488a6c6b3c09b0a` | 23100903 | 05:15:06 |
| Sweep by the API: **561.99887111 CKB to the user's address** (the user's share and the fee reserve), nothing left at the hosted node's key | `0xb5ca1a17b406fbaaef7a49bae24552711f5a2355195d9f6c622dc26dfe3fdf8e` | 23100932 | 05:18:22 |

Same commitment format and delay as in browser mode (58-byte args, commitment number 5, delay `0xa000010000000001`),
in the same block, so the delay ended at the same block (23100893, 05:13:09).

- **Commitment delay observed:** 4 h 00 min 14 s (1803 blocks) from the commitment's block to the first block with a
  claim in it, as in browser mode.
- **Force close to the user's address:** 4 h 05 min 15 s (force close accepted 01:13:07 harness clock, sweep in a
  block at 05:18:22); 4 h 04 min 57 s from the commitment's block. The sweep came 3 min 16 s after the claim; the
  API sweeps at most once per 10 minutes per user, so in general this gap can be up to about 10 minutes.
- **Amounts:** the user's balance in the channel was 499.999 CKB, and the fee reserve 62 CKB. 561.99887111 CKB
  reached the user's address: 0.00012889 CKB less, which is the commitment transaction's fee (457 shannons), the
  claim's fee (638) and the sweep's fee (11794). After the sweep the hosted node's key held 0 CKB and the user's
  address 9999.99853261 CKB of the 10,000 from the faucet (`get_cells_capacity` at block 23100949).
- **The peer's part:** as in browser mode, claimed first, in block 23100896: 250.001 CKB went, with one of that
  lock's existing cells, to the same lock `0x24ab9e80…2f2a` (1271.66702358 CKB, still live at the time of writing;
  fee 785 shannons).
- The node reported the channel as `Closed` / `UNCOOPERATIVE_LOCAL|WAITING_ONCHAIN_SETTLEMENT` until 05:15:35 and as
  `Closed` / `UNCOOPERATIVE_LOCAL` from 05:16:36 (harness clock, one reading a minute).
- Not checked: whether the hosted node's watchtower also tried to claim the commitment cell itself before the peer's
  claim was committed. The hosted node's logs were not read; only the chain and the SDK's view of the node were.

## Not covered

- The watchtower's penalty for a revoked state, and a node database created on Fiber 0.9.1 (both out of this run's scope).
- A claim by the user's side of the commitment cell itself, before the peer's: both channels' peers claimed first.
  In browser mode that claim was built and accepted by `estimate_cycles` but lost to the peer's in the pool; in
  hosted mode it is not known whether it was tried.
- A force close with a payment pending, a force close started by the peer, and a peer that never claims its part.
- Token (UDT) channels: both channels held CKB only.
- A page that is closed, or a hosted node that is not in use, during or after the delay. Both pages stayed open and
  signed in for the whole run.
- A private channel, and any peer other than the one public testnet node.
- The published package and the deployed website: the SDK was built locally. The last published package is 0.2.14,
  which has neither fix.
- The fix that is on `main`, after an honest force close: tests on a fake chain only, not run live at the time (run
  live on 2026-12-03, see that run's section, and with the user's claim first on 2026-12-09, see the last section).
  Nor with more than one channel, nor on mainnet.

## Reading it from the chain

```bash
node research/e2e/trace-close.mjs 0x0c198c84841fb485a3fef9d185379eb6336558920fec14f221b0b321f4783a2e:0 0x103eb91868ec9532bf995d83b3b17e9ed6101f8c69ac2875861f1c5e87490c6e:0
```

prints both closes from CKB RPC alone: each transaction downstream of the funding cell with its block, block time,
epoch, the inputs' `since` and whether each output is still live.

## Checks on this branch

This branch now changes no SDK code: against `main` (`cbf33bb`) it adds this write-up, the scripts under
`research/e2e/` with the test of the harness's saved state (`tests/settlement-state.test.ts`), and one line in
`docs/LIVE_TEST_2026-11-17.md`. With `main` merged in and `KEYWAY_AUTH_TEST_DATABASE_URL` unset: `npm test` ran 743
tests (632 passed, 0 failed, 111 skipped), the same counts as `main`, and `npm run typecheck` passes.

Changed in the harness after the run, and not run live since: it waits for `CHANNEL_READY` exactly; a run stopped
while waiting for its channel to become ready comes back to that channel instead of opening a second one; and the
claim check looks for the channel in every watchtower database the page holds.

## Run on the released code, 2026-12-03

**Result: both modes finished, and in browser mode the 62 CKB fee reserve came back by itself**, 3 min 41 s after
the claim of the user's share and 30 s after that claim was 24 blocks deep. This is the first live run of the fix
from officialcmg/ckb-keyway#50 after an honest force close. No defect was found in the reserve's return. Two things
did not go to plan and limit what the run shows: the test machine restarted once, so both pages were closed for
about a minute shortly before the delay ended, and the first reading of `fiber.channels` after the force close still
said `ready` (see "What did not go to plan").

CKB testnet, production KeyWay API (the SDK's production target, `https://api.ckbkeyway.dev`), 2026-12-03 20:25 UTC
to 2026-12-04 00:41 UTC. All times UTC. Block numbers, block times and epochs are from CKB RPC (`testnet.ckb.dev`),
not an explorer; times marked "harness clock" are the test machine's clock. SDK: `main` at `cced360` (release 0.2.16,
Fiber 0.10.1), built locally by the harness and served under the production origin, for every step. The API and the
hosted node are production.

Same procedure as "What was done" above, steps 1 to 5, with the harness as it is on `main`
(`research/e2e/browser-settlement.mjs`, unchanged): two disposable accounts (emailed sign-in codes), one per mode,
at the same time; 10,000 CKB each from the faucet; a public channel opened with 500 CKB, to which the public testnet
node `02b6d4e3ab86a2ca2fad6fae0ecb2e1e559e0b911939872a90abdda6d20302be71` added 250 CKB; one payment of 1 CKB each
way between the two accounts (each `Success`, fee 0.001 CKB); then
`node.shutdownChannel({ channel_id, force: true })` with the "Force close" dialog approved. The reserve watch was
`KEYWAY_RESERVE_MINUTES=120` in browser mode and 30 in hosted mode. In addition, about once a minute from the force
close on, a snippet was evaluated in each page through the harness's `eval.js` (239 readings in browser mode and 248
in hosted mode, never more than 72 s apart, 82 s across the restart below): it read `fiber.channels`, the node's
own channel list (`node.listChannels({ include_closed: true })`) and, in browser mode, the closures the page has
stored. Of the harness changes listed above as not run live since 2026-11-18, the exact wait for `CHANNEL_READY`
ran here, and so did a resume, though of runs already past their force close, not of one still waiting for its
channel.

### Browser mode

- User address `ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqghdyp99vglyztpqljphj6xdsfxryhzvaqtuwjpu`
  (secp256k1 lock, args `0x17690252b11f2096107e41bcb466c126192e2674`)
- Node `03c7128e7963856e988f7fa619ba2abbb585422c96646d7f0c2d531ecacb2b9520`
- Channel `0xc0e16595fea318a7a621b8bd3a9b125d089a97b26bdaa21f0f5749524f8361ba`

| Step | Transaction | Block | Time (UTC) |
|---|---|---|---|
| Funding, 750 CKB (500 user + 250 peer) | `0xfaec279d6cce9aeccdf95b1811e727bfab63c61f994890f47dc86cb0ad25e373` | 23269187 | 20:26:50 |
| Fee reserve, 62 CKB to the node key (lock args `0x59c11bf012549d1ba69781ad21bffb160d72cfdd`) | `0x32647fbfe57a4c0c565c1cff004b28d27625bfe3c4a418433355bfe89a5d33ec` | 23269191 | 20:27:26 |
| Payment sent, 1 CKB (payment hash `0xb8b5162f…a867`) and received, 1 CKB (`0xfa918a6a…0253`) | off chain | n/a | 20:30:00 (harness clock) |
| Force close accepted by the node | n/a | n/a | 20:30:01 (harness clock) |
| Commitment, 749.99999543 CKB | `0xb5b3937ae94eb21d5058f7ff4d40aac1aa3c789ba53eef2ee4b06dc67440bef5` | 23269209 | 20:30:13 |
| The peer's side claims first: 250.001 CKB out of the commitment cell, 499.99899543 CKB left in a successor commitment cell for the user | `0xe69a2eeeb5a38a907f1f73a764c8834bcd71f3302758b32a424df98000e080d9` | 23271013 | 00:25:24 |
| Claim of the user's share by the in-page watchtower: the successor cell and the 62 CKB fee reserve in, 561.99898905 CKB to the node key | `0x224d0d5142b4db10667899f6f37a807fa5f04e7932c345c420f46e137192a60e` | 23271023 | 00:26:17 |
| Sweep by the SDK: **499.99889625 CKB to the user's address**, 62 CKB (the fee reserve) kept at the node key | `0x28d37db1909b97ffe7489f0030364ec6a5f77a11b2b68bda5e189ed847b7df09` | 23271029 | 00:26:54 |
| Return of the fee reserve by the SDK: **61.999929 CKB to the user's address**, nothing left at the node key | `0xba4454a7e7ee8c7752185cc369c104643a656768d21fd936d9c3e31944a02bdc` | 23271053 | 00:29:58 |

The commitment cell's lock args are 58 bytes (Channel V2) and the peer's claim spends it with `since`
`0xa000010000000001`, a relative `since` of 1 epoch. The commitment is in epoch 14305 at block 557 of 1800, so the
delay ended at epoch 14306, block 557 of 1800: block 23271009, 00:24:44.

- **Commitment delay observed:** 3 h 55 min 11 s (1804 blocks) from the commitment's block to the first block with a
  claim in it; the delay itself (1800 blocks) took 3 h 54 min 31 s.
- **Force close to the user's address:** 3 h 56 min 53 s (force close accepted 20:30:01 harness clock, sweep in a
  block at 00:26:54); 3 h 56 min 41 s from the commitment's block. The user's own claim and sweep took 2 min 10 s
  from the end of the delay.
- **The fee reserve's return:** in a block 3 min 41 s (30 blocks) after the block of the claim. The claim was 24
  blocks deep from block 23271047 (00:29:28), which is how `isBuried` counts (tip minus the claim's block, at least
  24). The page's watchtower pass runs once a minute; the pass at 00:28:48 (harness clock) came before that block
  and said nothing, the pass at 00:29:48 logged "is finished on-chain (settled); nothing is left to claim", and the
  return was in a block about 10 s later, 30 s after block 23271047. Far inside the 120 minutes this run allowed for it.
- **What the node reported at that time:** `CLOSED` / `UNCOOPERATIVE_LOCAL|WAITING_ONCHAIN_SETTLEMENT`, with the
  commitment as its `shutdown_transaction_hash`, at every reading from 20:32:03 to the last one at 00:31:01. It never
  dropped `WAITING_ONCHAIN_SETTLEMENT`, as described for Fiber 0.10.1's browser node above. So the reserve was
  released on the page's own verdict together with the node naming the same closing transaction, not on the node
  calling the channel finished.
- **Amounts:** before the close the node listed the channel with 399.999 CKB local and 150.001 CKB remote. On chain
  each side received 100 CKB more than that: 250.001 CKB went to the peer and 499.999 CKB, less the commitment
  transaction's fee, was left for the user. That the 100 CKB per side is an amount each side has in the channel cell
  beyond its listed balance is inferred from these numbers; it was not looked up in Fiber. 499.99889625 CKB reached
  the user's address with the sweep: 0.00010375 CKB less than 499.999, which is the commitment transaction's fee
  (457 shannons), the claim's fee (638) and the sweep's fee (9280). The reserve's return cost another 7100 shannons.
  At the end the node key held 0 CKB and the user's address 9999.99861607 CKB of the 10,000 from the faucet
  (`get_cells_capacity` at block 23271137). The difference, 0.00138393 CKB, is the 0.001 CKB routing fee of the
  payment sent plus 38393 shannons of transaction fees: the user's part of the funding transaction's fee (464), a
  transaction that split a 174 CKB cell off at the user's address before the reserve was sent
  (`0xea1a36fe…9b5c`, 894; what it is for was not looked into), the reserve transaction (19560), and the four
  above.
- **The peer's part:** claimed by the peer's side four blocks after the delay ended: 250.001 CKB went, together with
  one of that lock's existing cells, to the secp256k1 lock with args `0x24ab9e804a1b7f3f303ff54af57e6a0112c72f2a`
  (fee 785 shannons). The peer's 250 CKB in the funding transaction came from a cell of the same lock.

**What `fiber.channels` showed for the channel** (the SDK's list, as the React hook holds it), next to the node's own
state and the closure the page had stored. Harness clock; one reading about every minute, the number of readings in
brackets.

| Readings | Stage | `fiber.channels` | Node's own state | Stored closure |
|---|---|---|---|---|
| 20:30:01 (1) | one second after the node accepted the force close, 12 s before the commitment's block | `ready`, 401 CKB to send, 149 CKB to receive | `SHUTTING_DOWN` / `WAITING_COMMITMENT_CONFIRMATION` | none |
| 20:31:02 (1) | commitment on chain (block at 20:30:13) | `closing`, 0 to send, 0 to receive | `SHUTTING_DOWN` / `WAITING_COMMITMENT_CONFIRMATION` | the commitment as closing transaction, seen at 20:30:25; no verdict |
| 20:32:03 to 00:17:27 (224) | the delay | `closing`, 0 to send, 0 to receive | `CLOSED` / `UNCOOPERATIVE_LOCAL\|WAITING_ONCHAIN_SETTLEMENT` | same |
| 00:18:49 (1) | the second the node was running again after the restart (below) | empty list | same | same |
| 00:19:49 to 00:28:58 (10) | end of the delay, the peer's claim, the user's claim and the sweep; claim not yet 24 blocks deep | `closing`, 0 to send, 0 to receive | same | same |
| 00:30:00 and 00:31:01 (2) | after the verdict and the reserve's return | not listed (the list leaves closed channels out) | same | verdict `settled`, resting on the claim `0x224d0d51…a60e`; the watchtower's record of the channel kept with it |

So from the first reading after the commitment was on chain until nothing was left to claim, the channel was
`closing` with nothing to send at all 235 readings, and it left the list only once the verdict stood. The two
exceptions are the first row and the empty list at 00:18:49; both are taken up below. At the end the page's
watchtower store held no record of the channel any more (`settlement-watchtower-final.json`: 0 rows), and the stored
closure held the copy.

Every console line of the page that mentions the watchtower for this channel, apart from the node's "stored …"
hand-overs (harness clock):

```
20:27:24 [keyway] watchtower: channel 0xc0e1…61ba: open
20:30:25 [keyway] watchtower: channel 0xc0e1…61ba: waiting for the commitment delay
00:18:48 [keyway] watchtower: channel 0xc0e1…61ba: waiting for the commitment delay   (after the restart)
00:25:48 [keyway] watchtower: channel 0xc0e1…61ba: claimed 0x224d0d51…a60e
00:26:48 [keyway] watchtower: channel 0xc0e1…61ba: settled
00:29:48 [keyway] watchtower: channel 0xc0e1…61ba is finished on-chain (settled); nothing is left to claim
```

There was no "could not be settled yet" line and no `[keyway]` warning; the page's only error lines are the node's
"no path found" while the payment had no route yet. The SDK printed no line of its own about returning the
reserve; that it did is read from the chain.

### Hosted mode

- User address `ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsq23h4ufhuhnzucqeu9kgxe9y6nqh3trszg0as3a2`
  (secp256k1 lock, args `0x51bd789bf2f317300cf0b641b2526a60bc563809`)
- Node `02c0e607899770b2ba1cf62c311217ee1c39c1bc95662971a9e10f424ec3820a7b`
- Channel `0xc437dbee66ebef7964cc944c052a1a50e774383407e89a61ff06a6ea7ebe49fa`

| Step | Transaction | Block | Time (UTC) |
|---|---|---|---|
| Funding, 750 CKB (500 user + 250 peer) | `0xeb000b111292e56550978868c59df737146b0411a709ac175d9c8bdb039ad38c` | 23269187 | 20:26:50 |
| Fee reserve, 62 CKB to the hosted node's key (lock args `0x5e403b7991d860f1ed97316e12859106b90f3722`) | `0x8e27c867d896b4d406090e0508f318408174c73119e5d1a0856999685765209c` | 23269194 | 20:28:08 |
| Payment sent, 1 CKB (payment hash `0xfa918a6a…0253`) and received, 1 CKB (`0xb8b5162f…a867`) | off chain | n/a | 20:28:48 and 20:30:01 (harness clock) |
| Force close accepted by the node | n/a | n/a | 20:30:03 (harness clock) |
| Commitment, 749.99999543 CKB | `0x4df3a2ec589baa77d9ca169a4232391a710adfdbc4d3721066a30d7e179c3b2a` | 23269209 | 20:30:13 |
| The peer's side claims first: 250.001 CKB out of the commitment cell, 499.99899543 CKB left in a successor commitment cell for the user | `0x761d4f98a14a82c0d8dfed7d68ea29fab938a068a75a72dd984f7837e38c1910` | 23271013 | 00:25:24 |
| Claim of the user's share: the successor cell and the 62 CKB fee reserve in, 561.99898905 CKB to the hosted node's key | `0xf4e8598b1899cccb784b7023b70793952a43731ecbb19e37cb5ca2536ccad1a1` | 23271028 | 00:26:53 |
| First sweep: **499.99889625 CKB to the user's address**, 62 CKB (the fee reserve) kept at the hosted node's key | `0xbabadfa945cf133d07154c80be07817afb24123cf5288c0191fb333e22bbbb16` | 23271061 | 00:31:16 |
| Second sweep: **61.999929 CKB to the user's address** (the fee reserve), nothing left at the hosted node's key | `0x29167eb616bb8ad5c8eab9f1a79457608448ac04c354a3e425587065b8b35257` | 23271131 | 00:40:56 |

Same commitment format and delay as in browser mode, in the same block, so the delay ended at the same block
(23271009, 00:24:44). Who sent the claim and the two sweeps is not read from anywhere: they spend cells of the hosted
node's key, which in hosted mode is the hosted node's watchtower and the API's sweep; the server's logs were not read.

- **Commitment delay observed:** 3 h 55 min 11 s (1804 blocks) to the first block with a claim in it, as in browser
  mode.
- **Force close to the user's address:** 4 h 01 min 13 s (force close accepted 20:30:03 harness clock, first sweep in
  a block at 00:31:16); 4 h 01 min 03 s from the commitment's block. The first sweep came 4 min 23 s after the claim.
- **The fee reserve came back separately this time:** 9 min 40 s after the share, 14 min 03 s after the claim. On
  2026-11-18 one sweep carried the share and the reserve together. The node reported the channel as `Closed` /
  `UNCOOPERATIVE_LOCAL|WAITING_ONCHAIN_SETTLEMENT` up to the reading at 00:31:03 and as `Closed` /
  `UNCOOPERATIVE_LOCAL` from the reading at 00:32:07 (harness clock, one reading a minute); the first sweep is in a
  block between those two readings. That the first sweep kept the reserve because the node still reported the
  channel as waiting when the sweep was built, and that the second is the API's next sweep about ten minutes later,
  is inferred from this timing; it was not checked on the server.
- **Amounts:** 499.99889625 CKB and 61.999929 CKB reached the user's address, 561.99882525 CKB in all: 0.00017475 CKB
  less than the 499.999 CKB share plus the 62 CKB reserve, which is the commitment transaction's fee (457 shannons),
  the claim's fee (638) and the two sweeps' fees (9280 and 7100). After the second sweep the hosted node's key held
  0 CKB and the user's address 9999.99861607 CKB of the 10,000 from the faucet (`get_cells_capacity` at block
  23271137), the same figure as in browser mode.
- **The peer's part:** as in browser mode, claimed first, in block 23271013, to the same lock `0x24ab9e80…2f2a`
  (fee 785 shannons).
- **`fiber.channels` in hosted mode** (not asked of this run, read with the same snippet): `ready` at the one
  reading at 20:30:03, the second the node accepted the force close, and an empty list at all 247 readings from
  20:31:04 to the end. The force-closed channel is not listed while the user's share is still to be claimed: the
  hosted client asks the node for its channels without closed ones (`create-managed-keyway.ts`, `getChannels`), and
  the node calls the channel `Closed` from the commitment on.
- Not checked, as before: whether the hosted node's watchtower tried to claim the commitment cell itself before the
  peer's claim was committed.

### What did not go to plan

- **The pages were not open for the whole delay.** The test machine restarted between 00:17:48 and 00:18:19 on
  2026-12-04, under seven minutes before the delay ended. Both harness processes and both pages went with it. The
  last readings before it are at 00:17:28 (browser) and 00:17:48 (hosted). The run folders, with each account's
  browser profile and the browser node's databases, were still there, and both runs were started again from them at
  00:18:39 with the harness's own resume: same account, same channel. Neither page signed in again: each profile
  still held its session, and each account was ready two seconds after its page opened. The browser node was running
  again at 00:18:49 and the hosted node in use again at 00:18:42. So each page was closed for about a minute, and
  the browser-mode claim, sweep and reserve return ran in a page opened six minutes before the delay ended, on a
  node started from its stored databases. Nothing was seen to be lost over the restart: the stored closure was the
  same record (same closing transaction, same `seenAt`), and the first watchtower pass after it logged "waiting for
  the commitment delay" again. What this run therefore does not show is a page left open without interruption from
  the force close to the reserve's return.
- **The first reading of `fiber.channels` after the force close said `ready`**, in both modes, with money to send
  (401 CKB in browser mode). It was taken in the same second the node accepted the force close, before the
  commitment was in a block, and the amounts in it are those from between the two payments, so the list was one the
  hook had fetched before the close. The harness force closes through `fiber.node.shutdownChannel`, which does not
  refresh the hook's list the way `fiber.closeChannel` does, and the hook refreshes by itself every 10 s
  (`wallet-hooks.ts`); that this is the whole explanation is inferred from the code, not measured. The next reading,
  61 s later, was `closing` with nothing to send. What the list showed in between was not read, so this run cannot
  say how long after an accepted force close the list can still say `ready`, nor what it shows between the node
  accepting the close and the watchtower recording the commitment (here 24 s later, at 20:30:25).
- **The empty list at 00:18:49** in browser mode is the hook's list in the second the node came back after the
  restart, before its first refresh; the reading a minute later was `closing` again. Whether a reader of
  `fiber.channels` should see an empty list at that moment is not judged here.
- **The peer claimed first again, in both modes**, four blocks after the delay ended. The in-page watchtower's pass
  at 00:24:48 (harness clock) came about four seconds after the block that ended the delay (00:24:44) and logged
  nothing new; its next pass, at 00:25:48, claimed from the successor cell the peer's claim had left about 23 s
  earlier. So unlike on 2026-11-18 the console shows no attempt to claim the commitment cell itself, and no rejected
  claim. The claim by the user's side ahead of the peer's has still not been committed live.
- **Hosted mode returned the reserve in a second sweep**, about ten minutes after the share (see above). Nothing was
  lost; it cost one more transaction fee (7100 shannons) and the wait.
- **The payments needed a wait for a route:** the first estimates found no route (from 20:27:31 in hosted mode and
  20:27:36 in browser mode); the hosted account's payment went through at 20:28:48 and the browser account's at
  20:30:00. The hosted page's console has seven "status of 400" resource errors between 20:27:31 and 20:28:32, one
  about every ten seconds, which is when its estimates were failing; they are taken to be those estimates.
- The disposable mailboxes gave no trouble: each account signed in once.

### Not covered by this run

- A page open without interruption for the whole delay (the restart), a page closed for longer than about a minute,
  and a page that is closed when the delay ends.
- The time after the reserve's return in browser mode: the harness ends a run once nothing is left at the node's
  key, a minute after the return here. Not seen live: a reload of the page after the verdict, a verdict taken back
  (a reorganization), and whether anything else is sent from the node's key later.
- `fiber.channels` between the readings (one about every minute), and its state before the force close other than
  the stale reading above.
- A claim by the user's side of the commitment cell itself, ahead of the peer's (committed live since, in both
  modes: see the 2026-12-09 run at the end).
- A force close with a payment pending, a force close started by the peer, and a peer that never claims its part.
- More than one channel on a node (the reserve is held until every channel is finished), token (UDT) channels, a
  private channel, and any peer other than the one public testnet node.
- Accounts other than email-code accounts (an EVM wallet or a passkey sign-in), and anything but one browser
  (headless Chromium) on one machine.
- The package as published and the deployed website: the SDK was built locally from `main` at the release commit.
  That the published 0.2.16 package is the same code was not checked.
- The hosted node's and the API's own logs: only the chain and the SDK's view of the node were read.
- Mainnet.

### Reading it from the chain

```bash
node research/e2e/trace-close.mjs 0xfaec279d6cce9aeccdf95b1811e727bfab63c61f994890f47dc86cb0ad25e373:0 0xeb000b111292e56550978868c59df737146b0411a709ac175d9c8bdb039ad38c:0
```

### Checks

This section, and three pointers to it in the 2026-11-18 text above, are the only change: no SDK, server or harness
code. On this branch, with
`KEYWAY_AUTH_TEST_DATABASE_URL` unset: `npm test` ran 743 tests (632 passed, 0 failed, 111 skipped) and
`npm run typecheck` passes.

## Run against the public peer on Fiber 0.11.0-rc2, 2026-12-09

**Result: both modes finished, and in both the user's share and the 62 CKB fee reserve came back to the user's own
address.** The channel peer was the same public testnet node as before, which now announces Fiber 0.11.0-rc2; the
user's node was Fiber 0.10.1 in both modes. Opening the channel, a payment each way through that peer, the force
close, the claim after the delay and the peer's own claim all worked. No defect was found in the close or in the
return of the funds, and nothing was lost. This is the first force close run here from a 0.10.1 node against a
0.11.0-rc2 peer. Three things went differently from 2026-12-03: the user's side claimed the commitment cell first in
both modes, ahead of the peer; in browser mode the reserve's return therefore waited for the peer's claim; and
hosted mode returned the share and the reserve in one sweep. Both pages stayed open without interruption this time.
See "What differs from 2026-12-03".

CKB testnet, production KeyWay API (the SDK's production target, `https://api.ckbkeyway.dev`), 2026-12-09 17:44 UTC
to 21:58 UTC. All times UTC. Block numbers, block times and epochs are from CKB RPC (`testnet.ckb.dev`), not an
explorer; times marked "harness clock" are the test machine's clock. SDK: `main` at `c852399`
(`@ckb-keyway/react` 0.2.17, Fiber 0.10.1), built locally by the harness and served under the production origin,
for every step. The API and the hosted node are production.

**The peer and its version.** The 2026-12-03 run already used a public node, not one the harness runs: the SDK's
first default channel peer, `02b6d4e3ab86a2ca2fad6fae0ecb2e1e559e0b911939872a90abdda6d20302be71`
(`bottle.fiber.channel`). This run used the same peer, so nothing had to be adapted and the harness
(`research/e2e/browser-settlement.mjs`) is unchanged. What the nodes report:

- The peer's node announcement, read from each user node's graph (`graphNodes`) nine times per mode between 17:48
  and 21:53: node name `CkbaNode-1`, version `0.11.0-rc2`, at every reading. The announcement was renewed during the
  run (its timestamp went from 17:00:35 to 21:16:56) and the version stayed the same. The SDK's second default peer
  (`0291a657…2fcc`, `bracer.fiber.channel`, `CkbaNode-2`) announces `0.11.0-rc2` too; it was connected in browser
  mode but no channel was opened with it.
- The peer's own `node_info` cannot be asked from outside, so the version is the one it announces, not one read
  from its RPC.
- The user's nodes, from their own `nodeInfo`: `0.10.1` (commit `d9b6bbd`) in browser mode and `0.10.1` (commit
  `d9b6bbd-dirty`) for the hosted node.
- The graph as both user nodes had it, at every one of those readings, listed 74 nodes: 42 announcing 0.10.1, 21 a
  0.11.0 release candidate (rc1 8, rc2 11, rc3 2) and 11 older versions.

Same procedure as "What was done" above, steps 1 to 5: two disposable accounts (emailed sign-in codes), one per
mode, at the same time; 10,000 CKB each from the faucet; a public channel opened with 500 CKB, to which the peer
added 250 CKB; one payment of 1 CKB each way between the two accounts, routed through the peer (each `Success`, fee
0.001 CKB); then `node.shutdownChannel({ channel_id, force: true })` with the "Force close" dialog approved. The
reserve watch was `KEYWAY_RESERVE_MINUTES=120` in browser mode and 60 in hosted mode. About once a minute from the
force close on, a snippet was evaluated in each page through the harness's `eval.js`: it read `fiber.channels`, the
node's own channel list (`node.listChannels({ include_closed: true })`) and, in browser mode, the closures the page
has stored (240 readings in browser mode, 236 in hosted mode). Every thirtieth turn the snippet read the graph
instead, so the evaluations were never more than 94 s apart and the readings never more than 123 s apart.

### Browser mode

- User address `ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsq07pj60xylh4n0ehv6kcm82qqlg7cvzxggaee63j`
  (secp256k1 lock, args `0xfe0cb4f313f7acdf9bb356c6cea003e8f6182321`)
- Node `039260498869d10ee904575ae86db474e6d614e54863d4517019a7f2fe2ac87bbf`
- Channel `0xca2022eec859603bf6b316c127e436f97bbaf38f6a52310f5827eb331eff220f`

| Step | Transaction | Block | Time (UTC) |
|---|---|---|---|
| Funding, 750 CKB (500 user + 250 peer) | `0x61e9040efddceb7902e8e09847ae76dd16e7afe8ba345885e9d6db53e294f76d` | 23332844 | 17:45:48 |
| Fee reserve, 62 CKB to the node key (lock args `0x2fa6a85438edfa4947cc059f5431f62a6645bdfb`) | `0xda7f88bd39875a302c7b21fc00b45cee46339ff2bd48ccff9e93a580bd0fc648` | 23332849 | 17:46:38 |
| Payment sent, 1 CKB (payment hash `0xfa5040ee…d3a9`) and received, 1 CKB (`0x3d0398ca…143e`) | off chain | n/a | 17:47:28 (harness clock) |
| Force close accepted by the node | n/a | n/a | 17:47:29 (harness clock) |
| Commitment, 749.99999543 CKB | `0x660db25d697286f5205745f8291b7160c18f1c146c99a6bd19bf57372cb87e8d` | 23332854 | 17:47:43 |
| Claim of the user's share by the in-page watchtower, first: the commitment cell and the 62 CKB fee reserve in, 561.99899215 CKB to the node key, 250.00099543 CKB left in a successor commitment cell for the peer | `0x6a735b374ca5cfd3bdcccec74a5b7d89e4e390132ad5f79c196734b990c59f61` | 23334659 | 21:52:19 |
| The peer's side claims its part: the successor cell out | `0x6f0eba75a79970fbce9f4fb3b0ec8485ec73f6f12fb3e21a51cae5d002d1d920` | 23334665 | 21:53:01 |
| Sweep by the SDK: **499.99889935 CKB to the user's address**, 62 CKB (the fee reserve) kept at the node key | `0x585e3ef19a0be1077da855707f40d19e7692977e79f40a2e4705521d08e8a6f0` | 23334667 | 21:53:24 |
| Return of the fee reserve by the SDK: **61.999929 CKB to the user's address**, nothing left at the node key | `0x8710e675843986793fd93acbae7d63bc44c7dac3fe53136e9b76da4a3e6e7362` | 23334696 | 21:57:22 |

The commitment cell's lock args are 58 bytes (Channel V2) and the user's claim spends it with `since`
`0xa000010000000001`, a relative `since` of 1 epoch. The commitment is in epoch 14340 at block 1202 of 1800, so the
delay ended at epoch 14341, block 1202 of 1800: block 23334654, 21:51:44. The peer's claim of the successor cell
carries no `since`.

- **Commitment delay observed:** 4 h 04 min 36 s (1805 blocks) from the commitment's block to the first block with a
  claim in it; the delay itself (1800 blocks) took 4 h 04 min 01 s.
- **Force close to the user's address:** 4 h 05 min 55 s (force close accepted 17:47:29 harness clock, sweep in a
  block at 21:53:24); 4 h 05 min 41 s from the commitment's block. The user's own claim and sweep took 1 min 40 s
  from the end of the delay. The watchtower pass at 21:52:01 (harness clock), 17 s after the block that ended the
  delay, sent the claim; it was in a block 18 s later.
- **The fee reserve's return:** in a block 5 min 03 s (37 blocks) after the block of the user's claim, and 4 h
  09 min 53 s after the force close was accepted. The page's verdict `settled` rests on the transaction that spent
  the last cell under the commitment lock (`commitmentFate` in `watchtower-settle.ts`), which this time is the
  peer's claim, not the user's. The peer's claim was 24 blocks deep from block 23334689 (21:56:04). The pass at
  21:56 came just before that block and said nothing; the pass at 21:57:01 logged "is finished on-chain (settled);
  nothing is left to claim", and the return was in a block 21 s later, 78 s after block 23334689. Far inside the
  120 minutes this run allowed for it.
- **What the node reported at that time:** `CLOSED` / `UNCOOPERATIVE_LOCAL|WAITING_ONCHAIN_SETTLEMENT`, with the
  commitment as its `shutdown_transaction_hash`, at every reading from 17:49:32 to the last one at 21:58:19. It
  never dropped `WAITING_ONCHAIN_SETTLEMENT`, as on 2026-12-03. From 21:55:00 to 21:58:05 the node logged "on-chain
  settlement reconciliation incomplete; keeping ONCHAIN_SETTLEMENT_CONFIRMED" for the channel five times, about once
  a minute. What that line means in Fiber was not looked up, and the earlier runs' console logs are not in the
  repository, so whether it is new is not known.
- **Amounts:** before the close the node listed the channel with 399.999 CKB local and 150.001 CKB remote. On chain
  each side received 100 CKB more than that, as before: the user's claim took 499.999 CKB out of the commitment
  cell and left 250.001 CKB, less the commitment transaction's fee (457 shannons), for the peer. 499.99889935 CKB
  reached the user's address with the sweep: 0.00010065 CKB less than 499.999, which is the claim's fee (785
  shannons) and the sweep's fee (9280). The reserve's return cost another 7100 shannons. At the end the node key
  held 0 CKB and the user's address 9999.99861917 CKB of the 10,000 from the faucet (`get_cells_capacity` at block
  23334716). The difference, 0.00138083 CKB, is the 0.001 CKB routing fee of the payment sent plus 38083 shannons of
  transaction fees: the user's part of the funding transaction's fee (464), the transaction that split a 174 CKB
  cell off at the user's address before the reserve was sent (`0x0d45bca4…30f2`, 894), the reserve transaction
  (19560), and the claim, the sweep and the return above.
- **The peer's part:** claimed by the peer's side six blocks after the user's claim, eleven blocks after the delay
  ended: 250.00099543 CKB went, together with one of that lock's existing cells, to the secp256k1 lock with args
  `0x24ab9e804a1b7f3f303ff54af57e6a0112c72f2a` (fee 638 shannons), the same lock as in the earlier runs. The
  peer's 250 CKB in the funding transaction came from a cell of the same lock.

**What `fiber.channels` showed for the channel** (the SDK's list, as the React hook holds it), next to the node's own
state and the closure the page had stored. Harness clock; the number of readings in brackets.

| Readings | Stage | `fiber.channels` | Node's own state | Stored closure |
|---|---|---|---|---|
| 17:47:29 (1) | the second the node accepted the force close, 14 s before the commitment's block | `ready`, 399.999 CKB to send, 150.001 CKB to receive | `SHUTTING_DOWN` / `WAITING_COMMITMENT_CONFIRMATION` | none |
| 17:49:32 to 21:56:16 (237) | the delay, the user's claim, the peer's claim and the sweep; the peer's claim not yet 24 blocks deep | `closing`, 0 to send, 0 to receive | `CLOSED` / `UNCOOPERATIVE_LOCAL\|WAITING_ONCHAIN_SETTLEMENT` | the commitment as closing transaction, seen at 17:48:00; no verdict |
| 21:57:17 and 21:58:19 (2) | after the verdict; the reserve's return is in a block at 21:57:22 | not listed (the list leaves closed channels out) | same | verdict `settled`, resting on the peer's claim `0x6f0eba75…d920`; the watchtower's record of the channel kept with it |

So from the first reading after the commitment was on chain until nothing was left to claim, the channel was
`closing` with nothing to send at all 237 readings, and it left the list only once the verdict stood. That includes
the three and a half minutes between the sweep, when the user's share was already at the user's address, and the
verdict. There was no reading between 17:47:29 and 17:49:32: the turn in between read the graph. At the end the
page's watchtower store held no record of the channel any more (`settlement-watchtower-final.json`: 0 rows), and
the stored closure held the copy.

Every console line of the page that mentions the watchtower for this channel, apart from the node's "stored …"
hand-overs (harness clock):

```
17:46:00 [keyway] watchtower: channel 0xca20…220f: funding spent; closing transaction not indexed yet
17:47:00 [keyway] watchtower: channel 0xca20…220f: open
17:48:00 [keyway] watchtower: channel 0xca20…220f: waiting for the commitment delay
21:52:01 [keyway] watchtower: channel 0xca20…220f: claimed 0x6a735b37…9f61
21:53:01 [keyway] watchtower: channel 0xca20…220f: the user's share is already claimed
21:54:00 [keyway] watchtower: channel 0xca20…220f: settled
21:57:01 [keyway] watchtower: channel 0xca20…220f is finished on-chain (settled); nothing is left to claim
```

There was no "could not be settled yet" line and no `[keyway]` warning. The first line is taken up below. The
page's error and warning lines are the node's "no path found" while the payment had no route yet (17:47:15), two
gossip errors at 17:47:41 ("Failed to query messages from peer" `0313dcf9…108f`, a node this run did not open a
channel with: one `Timeout`, one `PeerNotFound`), and one gossip warning at 19:45:16: "Aborting active sync with
peer" `02b6d4e3…be71` "after 20 consecutive no-progress events: messages are pending". That peer is the channel
peer. The channel was already force-closed by then and nothing else was seen to follow from the warning. The SDK
printed no line of its own about returning the reserve; that it did is read from the chain.

### Hosted mode

- User address `ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsq2pszr7ufmqmxq5kyu2ww2v2jahcexnspsv5g2jy`
  (secp256k1 lock, args `0x418087ee2760d9814b138a7394c54bb7c64d3806`)
- Node `0293983d39eed2c588a348148988fa2f5b353e0810323b9fec2deb625f898408dd`
- Channel `0x656bd919cc80b719838ca2c25bb0a30736ef11cd8879774443bae0b899c7d7b7`

| Step | Transaction | Block | Time (UTC) |
|---|---|---|---|
| Funding, 750 CKB (500 user + 250 peer) | `0x411cfb368622e4a43f890c477308cf6c154ce486b3f2321db67510433ab54738` | 23332845 | 17:46:10 |
| Fee reserve, 62 CKB to the hosted node's key (lock args `0x804593a4cd917b9dcbd3b7b3caf056bad1a4c39b`) | `0x2cbab712ff9f04a68cb02a10e17d17fbaaee567fe914a0a8f9780158be188721` | 23332850 | 17:47:06 |
| Payment sent, 1 CKB (payment hash `0x3d0398ca…143e`) and received, 1 CKB (`0xfa5040ee…d3a9`) | off chain | n/a | 17:47:15 and 17:47:31 (harness clock) |
| Force close accepted by the node | n/a | n/a | 17:47:32 (harness clock) |
| Commitment, 749.99999543 CKB | `0xe00de29331f5363babf86955963c3a523d9edb968f5b61b5914f06f9f476b9fc` | 23332855 | 17:47:47 |
| Claim of the user's share, first: the commitment cell and the 62 CKB fee reserve in, 561.99899215 CKB to the hosted node's key, 250.00099543 CKB left in a successor commitment cell for the peer | `0x8af71b915ca4b0eca76c794557b6eee5d1d80ce24fc5190369834c7eed68c723` | 23334659 | 21:52:19 |
| The peer's side claims its part: the successor cell out | `0xec11255797ed8771c3800c097d188a96cc50cab3a9cbcd624e468226f81823f0` | 23334665 | 21:53:01 |
| One sweep: **561.99892115 CKB to the user's address** (the share and the fee reserve), nothing left at the hosted node's key | `0x70129b88aed1fcfd61eea5acb044e88c03cf8108c5d63ea526e1216fb52a2f00` | 23334687 | 21:55:53 |

Same commitment format and `since` as in browser mode. The commitment is one block later (epoch 14340, block 1203 of
1800), so the delay ended at block 23334655, 21:51:47. Who sent the claim and the sweep is not read from anywhere:
they spend cells of the hosted node's key, which in hosted mode is the hosted node's watchtower and the API's sweep;
the server's logs were not read.

- **Commitment delay observed:** 4 h 04 min 32 s (1804 blocks) to the first block with a claim in it; the delay
  itself took 4 h 04 min 00 s.
- **Force close to the user's address:** 4 h 08 min 21 s (force close accepted 17:47:32 harness clock, sweep in a
  block at 21:55:53); 4 h 08 min 06 s from the commitment's block. The sweep came 3 min 34 s (28 blocks) after the
  claim.
- **The fee reserve came back with the share**, in the one sweep, as on 2026-11-18 and unlike 2026-12-03. The node
  reported the channel as `Closed` / `UNCOOPERATIVE_LOCAL|WAITING_ONCHAIN_SETTLEMENT` up to the reading at 21:54:05
  and as `Closed` / `UNCOOPERATIVE_LOCAL` at the readings at 21:55:07 and 21:56:09 (harness clock); the sweep is in
  a block after the first of those two. That fits what was inferred on 2026-12-03, that a sweep keeps the reserve
  while the node still reports the channel as waiting; it was again not checked on the server.
- **Amounts:** 561.99892115 CKB reached the user's address: 0.00007885 CKB less than the 499.999 CKB share plus the
  62 CKB reserve, which is the claim's fee (785 shannons) and the sweep's fee (7100). After the sweep the hosted
  node's key held 0 CKB and the user's address 9999.99871197 CKB of the 10,000 from the faucet (`get_cells_capacity`
  at block 23334716). The difference, 0.00128803 CKB, is the 0.001 CKB routing fee plus 28803 shannons of
  transaction fees (464, 894 and 19560 as in browser mode, then the claim and the sweep).
- **The peer's part:** as in browser mode, claimed second, in block 23334665, to the same lock `0x24ab9e80…2f2a`
  (fee 638 shannons).
- **`fiber.channels` in hosted mode** (read with the same snippet): `ready` with 399.999 CKB to send at the one
  reading at 17:47:32, the second the node accepted the force close, and an empty list at all 235 readings from
  17:49:35 to the end, as on 2026-12-03.
- The hosted page's console has nine "status of 400" resource errors, one every half hour from 17:48:34 to
  21:53:03. Each is within a second of a graph reading: the snippet asked for a second page of the graph with a
  cursor the node refused. That is a fault of the snippet, not of the SDK; the first page held all 74 nodes.

### What differs from 2026-12-03

- **The peer announces Fiber 0.11.0-rc2.** What version it ran on 2026-12-03 was not recorded then. Nothing in
  the channel's life failed against it: the open, both payments, the force close and both claims went through.
- **The user's side claimed first, in both modes**, five blocks (browser) and four blocks (hosted) after the delay
  ended, both in block 23334659; the peer claimed its part six blocks later. On 2026-11-18 and 2026-12-03 the peer
  claimed first, three or four blocks after the delay ended. So a claim by the user's side of the commitment cell
  itself, ahead of the peer's, is now committed live in both modes; it was listed as not covered before. Why the
  order changed is not known: whether the peer on 0.11.0-rc2 sends its claim later than before, or sent one earlier
  that lost to the user's, cannot be read from the chain, and the peer's logs are not available.
- **The fees fell differently.** The commitment transaction's fee (457 shannons) comes out of what is left for the
  second claimer, this time the peer. The first claim costs 785 shannons and the second 638, so the user paid 785
  where on 2026-12-03 it paid 457 and 638: 310 shannons less.
- **In browser mode the reserve's return waited for the peer's claim.** With the user's claim first, the last cell
  under the commitment lock is the peer's, so the verdict `settled` came only once the peer had claimed and that
  claim was 24 blocks deep: 5 min 03 s after the user's claim, against 3 min 41 s on 2026-12-03. Here the peer
  claimed 42 s after the user. A peer that claims late, or never, was not seen.
- **Hosted mode needed one sweep, not two** (see above).
- **Both pages stayed open from the force close to the end.** There was no restart: the browser node was running
  and the hosted node in use at every pass of the harness (248 and 244 passes), and neither account signed in
  again. This is the uninterrupted run that 2026-12-03 could not show.
- **The delay took about ten minutes longer** (4 h 04 min against 3 h 54 min 31 s for 1800 blocks), which is the
  chain's block rate.

### What did not go to plan

- **The in-page watchtower's first line for the new channel said "funding spent; closing transaction not indexed
  yet"**, at 17:46:00 (harness clock), 12 s after the funding transaction's block and before the channel was
  ready. The funding cell was not spent; the next pass, at 17:47:00, said "open". The line comes from `fundingFate`
  in `watchtower-settle.ts`, for a funding transaction that is found while its output is not reported live and no
  spender is found. That the RPC node did not report the new cell as live yet at that moment is inferred from the
  code, not measured. On 2026-12-03 the first line was "open". Nothing followed from it here: no closure was
  stored (the first reading, at 17:47:29, shows none). Whether a pass in that state can ever do more than log was
  not looked into.
- **The first reading of `fiber.channels` after the force close said `ready` again**, in both modes, with 399.999
  CKB to send. It was taken in the same second the node accepted the force close, 14 s before the commitment's
  block, so it shows the same thing as on 2026-12-03 and no more. The next reading was two minutes later, not one
  (the turn in between read the graph), so this run says even less about how long the list can still say `ready`.
- **The browser account's payment needed one wait for a route:** its first estimate, at 17:47:15, found none, and
  the payment went through at 17:47:28. The hosted account's first estimate found a route.
- **The graph was read as one page.** The snippet's request for a second page failed in both modes (in hosted mode
  with the 400 errors above). The first page held 74 nodes, among them both public peers, so the peer's version
  does not depend on it; the count of versions is of that one page.
- The disposable mailboxes gave no trouble: each account signed in once.

### Not covered by this run

- What the peer's node itself reports (its `node_info`, its logs), and any peer on a version other than
  0.11.0-rc2: the public node `bracer` and every other node were left out.
- A user's node on Fiber 0.11: both user nodes were 0.10.1, which is what the SDK ships.
- A claim by the peer ahead of the user's against this version (the order of 2026-12-03), a peer that claims late
  or never, and with it how long the browser-mode reserve can stay at the node key when the user claims first.
- A page closed during the delay or when it ends (the page was open throughout).
- The time after the reserve's return in browser mode: the harness ends a run once nothing is left at the node's
  key, a minute after the return here. Not seen live: a reload of the page after the verdict, a verdict taken back
  (a reorganization), and whether anything else is sent from the node's key later.
- `fiber.channels` between the readings, in particular the two minutes after the force close.
- A force close with a payment pending, a force close started by the peer, and a cooperative close with this peer.
- More than one channel on a node, token (UDT) channels and a private channel.
- Accounts other than email-code accounts (an EVM wallet or a passkey sign-in), and anything but one browser
  (headless Chromium) on one machine.
- The package as published and the deployed website: the SDK was built locally from `main`. That the published
  0.2.17 package is the same code was not checked.
- The hosted node's and the API's own logs: only the chain and the SDK's view of the node were read.
- Mainnet.

### Reading it from the chain

```bash
node research/e2e/trace-close.mjs 0x61e9040efddceb7902e8e09847ae76dd16e7afe8ba345885e9d6db53e294f76d:0 0x411cfb368622e4a43f890c477308cf6c154ce486b3f2321db67510433ab54738:0
```

### Checks

This section, and three pointers to it in the text above, are the only change: no SDK, server or harness code. On
this branch, with `KEYWAY_AUTH_TEST_DATABASE_URL` unset: `npm test` ran 765 tests (651 passed, 0 failed, 114
skipped), the same counts as `main` at `c852399`, and `npm run typecheck` passes.
