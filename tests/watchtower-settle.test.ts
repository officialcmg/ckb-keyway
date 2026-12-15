import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as ccc from "@ckb-ccc/core";
import { JsonRpcTransformers } from "@ckb-ccc/core/advanced";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import {
  applyUnlocks, blake160, delayFraction, encodeSettlementWitness, encodeWitnessState, epochDelayPassed, parseCommitmentArgs, parseSettlementWitness,
  planClaim, settleChannel, settlementMessage, signSettlement, trackNodeKeySends, XUDT_COMPATIBLE_WITNESS,
} from "../src/sdk/browser/watchtower-settle.ts";
import { normalizeChannel } from "../src/sdk/browser/create-keyway.ts";
import { needsFeeReserve } from "../src/sdk/browser/settlement-sweep.ts";
import { openWatchtowerStore, type WatchedChannel } from "../src/sdk/browser/watchtower-store.ts";
import { COMMITMENT_LOCK } from "../src/sdk/browser/watchtower-settle.ts";

// The commitment and the peer's settlement from the 2026-10-28 browser force close on CKB testnet.
const run2 = JSON.parse(readFileSync(new URL("./fixtures/fiber-settlement-run2.json", import.meta.url), "utf8"));
const commitment = JsonRpcTransformers.transactionTo(run2.commitment.transaction);
const peerSettlement = JsonRpcTransformers.transactionTo(run2.peerSettlement.transaction);
const hex = (bytes: Uint8Array) => ccc.hexFrom(bytes);
/** RUSD on CKB testnet, the token Fiber's testnet nodes accept; and a token whose contract KeyWay doesn't know. */
const RUSD = ccc.Script.from({ codeHash: "0x1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a", hashType: "type", args: "0x878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b" });
const UNKNOWN_TOKEN = ccc.Script.from({ codeHash: `0x${"aa".repeat(32)}`, hashType: "type", args: `0x${"cc".repeat(32)}` });
const tokenData = (amount: bigint) => ccc.hexFrom(ccc.numLeToBytes(amount, 16));
const tokensIn = (data: ccc.HexLike) => ccc.numFromBytes(ccc.bytesFrom(data).slice(0, 16));
const CKB = 100_000_000n;

test("the fixture transactions are the real ones", () => {
  assert.equal(commitment.hash(), run2.commitment.hash);
  assert.equal(peerSettlement.hash(), run2.peerSettlement.hash);
});

test("reads the commitment lock args Fiber wrote on-chain", () => {
  const args = parseCommitmentArgs(commitment.outputs[0].lock.args);
  assert.equal(args.delaySince, 0xa000010000000001n);
  assert.equal(args.commitmentNumber, 1n);
  assert.equal(hex(args.witnessHash), "0x8c180a2fdadeb82536e365d5b41e0e4930361b03");
});

test("decodes the peer's settlement witness and reproduces the successor commitment's args", () => {
  const witness = ccc.bytesFrom(peerSettlement.witnesses[0]);
  assert.equal(hex(witness.slice(0, 16)), hex(XUDT_COMPATIBLE_WITNESS));
  const parsed = parseSettlementWitness(witness.slice(16))!;
  assert.equal(parsed.pendingTlcs.length, 0);
  assert.equal(hex(parsed.first.pubkeyHash), "0x2c06cf190af53acc02d62e609383c7a0f4d9edd0");
  assert.equal(parsed.first.amount, 500n * CKB);
  assert.equal(hex(parsed.second.pubkeyHash), "0xef7bbbb41e5a46011792e9569035a3f706359186");
  assert.equal(parsed.second.amount, 250n * CKB);
  assert.deepEqual(parsed.unlocks, [{ type: 0xff, withPreimage: false }]);
  // Before the unlock, the witness hashes to the commitment's own lock args.
  assert.equal(hex(blake160(encodeWitnessState(parsed))), "0x8c180a2fdadeb82536e365d5b41e0e4930361b03");
  // After it, to the successor cell's args, which then end in 0x01.
  const next = applyUnlocks(parsed)!;
  const successorArgs = ccc.bytesFrom(peerSettlement.outputs[0].lock.args);
  assert.equal(hex(blake160(encodeWitnessState(next))), hex(successorArgs.slice(36, 56)));
  assert.equal(hex(successorArgs.slice(0, 36)), hex(ccc.bytesFrom(commitment.outputs[0].lock.args).slice(0, 36)));
  assert.equal(successorArgs[56], 1);
});

test("the settlement signature signs the transaction without cell deps, as r || s || recovery id", () => {
  const witness = ccc.bytesFrom(peerSettlement.witnesses[0]);
  const signature = witness.slice(witness.length - 65);
  const message = ccc.bytesFrom(settlementMessage(peerSettlement));
  const recovered = secp256k1.Signature.fromBytes(signature.slice(0, 64), "compact").addRecoveryBit(signature[64]).recoverPublicKey(message).toBytes(true);
  // The peer signed with the key behind the slot it claimed.
  assert.equal(hex(blake160(recovered)), "0xef7bbbb41e5a46011792e9569035a3f706359186");
});

/** A channel like a KeyWay browser channel: the user funded 500 CKB, the peer 250 CKB. */
function channelFixture() {
  const localSettlementKey = hex(secp256k1.utils.randomSecretKey());
  const remoteKey = secp256k1.utils.randomSecretKey();
  const localSettlement = { local_amount: "0xba43b7400", remote_amount: "0x5d21dba00", tlcs: [] };
  const remoteSettlement = { local_amount: "0xba43b7400", remote_amount: "0x5d21dba00", tlcs: [] };
  const channel: Pick<WatchedChannel, "localSettlementKey" | "remoteSettlementKey" | "localSettlement" | "remoteSettlement" | "pendingRemoteSettlement"> = {
    localSettlementKey, remoteSettlementKey: hex(secp256k1.getPublicKey(remoteKey, true)), localSettlement, remoteSettlement,
  };
  const prefix = ccc.bytesFrom(commitment.outputs[0].lock.args).slice(0, 36);
  const argsFor = (witness: Uint8Array) => hex(ccc.bytesConcat(prefix, blake160(witness), new Uint8Array([0])));
  return { channel, remoteKey, argsFor };
}

test("after the delay, the node's own commitment is claimed first: the user's share out, the peer's stays locked", () => {
  const { channel, argsFor } = channelFixture();
  const ours = encodeSettlementWitness(channel.localSettlement, false, channel.localSettlementKey, channel.remoteSettlementKey);
  const capacity = 75_000_000_000n - 456n;
  const decision = planClaim({ channel, cell: { capacity, args: argsFor(ours) } });
  assert.ok("claim" in decision);
  const { claim } = decision;
  assert.equal(claim.unlockType, 0xfe);
  assert.equal(claim.since, 0xa000010000000001n);
  assert.deepEqual(claim.witnessState, ours);
  // The peer's 250 CKB (less the commitment fee) stays under the commitment lock with the user's slot emptied.
  assert.equal(claim.successor?.capacity, capacity - 500n * CKB);
  const emptied = applyUnlocks({ ...parseSettlementWitness(ours, false)!, unlocks: [{ type: 0xfe, withPreimage: false }] })!;
  assert.equal(ccc.bytesFrom(claim.successor!.args).slice(36, 56).join(), blake160(encodeWitnessState(emptied)).join());
});

test("when the peer settled first, the node claims the rest of the cell without waiting", () => {
  const { channel, argsFor } = channelFixture();
  const ours = encodeSettlementWitness(channel.localSettlement, false, channel.localSettlementKey, channel.remoteSettlementKey);
  // The peer's settlement witness: unlock count, our witness, then its 0xFF unlock.
  const previous = ccc.bytesConcat(new Uint8Array([1]), ours, new Uint8Array([0xff, 0]), new Uint8Array(65));
  // The cell's args name the state after the peer's unlock, not the commitment's own: without the previous witness
  // the node can't tell what the cell holds, and leaves it alone.
  const successorArgs = ccc.hexFrom(ccc.bytesConcat(ccc.bytesFrom(argsFor(ours)).slice(0, 36), blake160(encodeWitnessState(applyUnlocks(parseSettlementWitness(previous)!)!)), new Uint8Array([1])));
  assert.notEqual(successorArgs, argsFor(ours));
  assert.ok("skip" in planClaim({ channel, cell: { capacity: 49_999_999_544n, args: successorArgs } }));
  const decision = planClaim({ channel, cell: { capacity: 49_999_999_544n, args: successorArgs }, previousWitness: previous });
  assert.ok("claim" in decision);
  assert.equal(decision.claim.unlockType, 0xfe);
  assert.equal(decision.claim.since, 0n);
  assert.equal(decision.claim.successor, undefined);
});

test("the peer's commitment is matched with the peer's settlement data", () => {
  const { channel, argsFor } = channelFixture();
  const theirs = encodeSettlementWitness(channel.remoteSettlement!, true, channel.localSettlementKey, channel.remoteSettlementKey);
  const decision = planClaim({ channel, cell: { capacity: 75_000_000_000n, args: argsFor(theirs) } });
  assert.ok("claim" in decision);
  assert.equal(decision.claim.unlockType, 0xff);
});

test("an unknown or revoked commitment, or an already claimed share, is left alone", () => {
  const { channel, argsFor } = channelFixture();
  assert.ok("skip" in planClaim({ channel, cell: { capacity: 1n, args: argsFor(new Uint8Array([0])) } }));
  const ours = encodeSettlementWitness(channel.localSettlement, false, channel.localSettlementKey, channel.remoteSettlementKey);
  const claimed = ccc.bytesConcat(new Uint8Array([1]), ours, new Uint8Array([0xfe, 0]), new Uint8Array(65));
  assert.ok("skip" in planClaim({ channel, cell: { capacity: 25_000_000_000n, args: "0x" + "00".repeat(57) }, previousWitness: claimed }));
});

// A force close with payments still in flight. The user's node had offered one TLC (an outgoing payment) and
// received another (an incoming one) when the peer's commitment went on-chain.
const HOUR = 3_600_000;
const NOW = Date.parse("2026-11-11T12:00:00Z");
function tlcFixture(options: { offeredExpiry?: number; receivedExpiry?: number } = {}) {
  const { channel, remoteKey, argsFor } = channelFixture();
  const tlcKey = () => hex(secp256k1.utils.randomSecretKey()).slice(2);
  const peerTlcKey = () => hex(secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), true)).slice(2);
  const incomingPreimage = hex(new Uint8Array(32).fill(0x42));
  const outgoing = {
    tlc_id: { Offered: "0x0" }, hash_algorithm: "CkbHash", payment_amount: `0x${(180n * CKB).toString(16)}`, payment_hash: hex(new Uint8Array(32).fill(7)),
    expiry: `0x${(options.offeredExpiry ?? NOW - HOUR).toString(16)}`, local_key: tlcKey(), remote_key: peerTlcKey(),
  };
  const incoming = {
    tlc_id: { Received: "0x0" }, hash_algorithm: "CkbHash", payment_amount: `0x${(170n * CKB).toString(16)}`, payment_hash: ccc.hashCkb(incomingPreimage),
    expiry: `0x${(options.receivedExpiry ?? NOW + HOUR).toString(16)}`, local_key: tlcKey(), remote_key: peerTlcKey(),
  };
  const remoteSettlement = { ...channel.remoteSettlement!, tlcs: [outgoing, incoming] };
  const withTlcs = { ...channel, remoteSettlement };
  const theirs = encodeSettlementWitness(remoteSettlement, true, channel.localSettlementKey, channel.remoteSettlementKey);
  // 500 CKB of the user's, 250 of the peer's, and the two payments.
  const capacity = 1100n * CKB;
  return { channel: withTlcs, remoteKey, argsFor, theirs, capacity, outgoing, incoming, incomingPreimage, cell: { capacity, args: argsFor(theirs) } };
}

test("V2 settlements preserve all 32 hash bytes and the feature flag through a TLC claim", () => {
  const f = tlcFixture();
  const channel = { ...f.channel, channelFeatures: 1 as const };
  const witness = encodeSettlementWitness(channel.remoteSettlement, true, channel.localSettlementKey, channel.remoteSettlementKey, 1);
  assert.equal(witness.length, 1 + 2 * 97 + 72);
  assert.equal(hex(witness.slice(18, 50)), f.outgoing.payment_hash);
  const parsed = parseSettlementWitness(witness, false, 1)!;
  assert.equal(parsed.pendingTlcs[1].length, 97);
  assert.equal(hex(parsed.pendingTlcs[1].slice(17, 49)), f.incoming.payment_hash);
  const args = hex(ccc.bytesConcat(ccc.bytesFrom(f.argsFor(witness)), new Uint8Array([1])));
  assert.equal(parseCommitmentArgs(args).channelFeatures, 1);
  const decision = planClaim({ channel, cell: { capacity: f.capacity, args }, preimages: new Map([[f.incoming.payment_hash, f.incomingPreimage]]), now: NOW, delayPassed: () => true });
  assert.ok("claim" in decision);
  assert.equal(decision.claim.unlockType, 1);
  assert.equal(decision.claim.preimage, f.incomingPreimage);
  assert.equal(decision.claim.successor?.capacity, f.capacity - 170n * CKB);
  assert.equal(decision.claim.successor!.args.slice(-4), "0101");
  const after = applyUnlocks({ ...parsed, unlocks: [{ type: 1, withPreimage: true }] })!;
  assert.equal(hex(parseCommitmentArgs(decision.claim.successor!.args).witnessHash), hex(blake160(encodeWitnessState(after))));
  assert.ok("skip" in planClaim({ channel: f.channel, cell: { capacity: f.capacity, args }, now: NOW }));
  assert.throws(() => parseCommitmentArgs(args.slice(0, -2) + "02"), /Unsupported/);
});

test("an incoming payment in flight is claimed with its preimage once a third of the delay has passed", () => {
  const f = tlcFixture();
  const preimages = new Map([[f.incoming.payment_hash, f.incomingPreimage]]);
  const third = 0xa000030001000000n; // a third of the one-epoch delay, as the lock works it out
  const passed = new Set<bigint>();
  const plan = (now = NOW) => planClaim({ channel: f.channel, cell: f.cell, preimages, now, delayPassed: (since) => passed.has(since) });
  assert.deepEqual(plan(), { skip: "waiting for a pending payment to resolve" });
  passed.add(third);
  const decision = plan();
  assert.ok("claim" in decision);
  const { claim } = decision;
  assert.equal(claim.unlockType, 1, "the received TLC, the second pending one");
  assert.equal(claim.preimage, f.incomingPreimage);
  assert.equal(claim.since, third);
  assert.equal(claim.feeSince, undefined, "a preimage unlock carries no timestamp");
  assert.equal(claim.signingKey, `0x${f.incoming.local_key}`, "signed by the TLC's own key");
  // Everything else stays in a successor whose args name the state without that TLC.
  assert.equal(claim.successor?.capacity, f.capacity - 170n * CKB);
  const after = applyUnlocks({ ...parseSettlementWitness(f.theirs, false)!, unlocks: [{ type: 1, withPreimage: true }] })!;
  assert.equal(after.pendingTlcs.length, 1);
  assert.equal(hex(ccc.bytesFrom(claim.successor!.args).slice(36, 56)), hex(blake160(encodeWitnessState(after))));
  // Still claimed after it expires (the peer may not have taken it back yet), and a preimage that doesn't hash to the
  // payment hash is never used.
  assert.equal((planClaim({ channel: f.channel, cell: f.cell, preimages, now: NOW + 2 * HOUR }) as { claim: { unlockType: number } }).claim.unlockType, 1);
  const wrong = planClaim({ channel: f.channel, cell: f.cell, preimages: new Map([[f.incoming.payment_hash, hex(new Uint8Array(32).fill(1))]]), now: NOW });
  assert.ok("claim" in wrong && wrong.claim.unlockType !== 1);
});

test("an outgoing payment in flight is taken back once it expires, with its expiry on the fee inputs", () => {
  const f = tlcFixture({ offeredExpiry: NOW + HOUR });
  const twoThirds = 0xa000030002000000n;
  const passed = new Set<bigint>([twoThirds]);
  const plan = (now: number) => planClaim({ channel: f.channel, cell: f.cell, now, delayPassed: (since) => passed.has(since) });
  // Not expired yet: nothing can go, and the user's share waits for its payments.
  assert.deepEqual(plan(NOW), { skip: "waiting for a pending payment to resolve" });
  const decision = plan(NOW + 2 * HOUR);
  assert.ok("claim" in decision);
  assert.equal(decision.claim.unlockType, 0);
  assert.equal(decision.claim.preimage, undefined);
  assert.equal(decision.claim.since, twoThirds);
  assert.equal(decision.claim.signingKey, `0x${f.outgoing.local_key}`);
  const expiry = BigInt(Math.floor((NOW + HOUR) / 1000));
  assert.equal(decision.claim.feeSince, (0x40n << 56n) | expiry, "an absolute timestamp: the TLC's own expiry");
});

test("the most urgent payment goes first: one claimable with a preimage before one taken back after expiry", () => {
  const f = tlcFixture({ offeredExpiry: NOW - HOUR });
  const decision = planClaim({ channel: f.channel, cell: f.cell, preimages: new Map([[f.incoming.payment_hash, f.incomingPreimage]]), now: NOW });
  assert.ok("claim" in decision);
  assert.equal(decision.claim.unlockType, 1);
});

test("the user's share waits while a payment may still be the user's, since whoever settles second may take the cell", () => {
  // Neither payment is the node's to claim yet: no preimage, and the outgoing one hasn't expired.
  const f = tlcFixture({ offeredExpiry: NOW + HOUR });
  // With the user's slot emptied first, the peer (settling second) could sweep the cell, payments and all.
  assert.deepEqual(planClaim({ channel: f.channel, cell: f.cell, now: NOW }), { skip: "waiting for a pending payment to resolve" });
  // Once nothing remains that can become the user's (the outgoing one taken back, the incoming one expired without
  // its preimage), the share goes, and a successor keeps what is the peer's to take back.
  const resolved = tlcFixture({ receivedExpiry: NOW - HOUR, offeredExpiry: NOW + HOUR });
  const outgoingBack = ccc.bytesConcat(new Uint8Array([1]), resolved.theirs, new Uint8Array([0, 0]), new Uint8Array(65));
  const decision = planClaim({ channel: resolved.channel, cell: { capacity: resolved.capacity - 180n * CKB, args: "0x" + "00".repeat(57) }, previousWitness: outgoingBack, now: NOW });
  assert.ok("claim" in decision);
  assert.equal(decision.claim.unlockType, 0xff, "the user's slot on the peer's commitment");
  assert.equal(decision.claim.since, 0n);
  assert.equal(decision.claim.successor?.capacity, resolved.capacity - 180n * CKB - 500n * CKB);
  const after = applyUnlocks({ ...parseSettlementWitness(outgoingBack)!, unlocks: [{ type: 0, withPreimage: false }, { type: 0xff, withPreimage: false }] })!;
  assert.equal(after.pendingTlcs.length, 1);
  assert.equal(hex(ccc.bytesFrom(decision.claim.successor!.args).slice(36, 56)), hex(blake160(encodeWitnessState(after))));

  // The peer settles its share first: settling second, the user's claim takes the whole cell at once, payments
  // and all, as Fiber's does.
  const peerSettled = ccc.bytesConcat(new Uint8Array([1]), f.theirs, new Uint8Array([0xfe, 0]), new Uint8Array(65));
  const afterPeer = { capacity: f.capacity - 250n * CKB, args: "0x" + "00".repeat(57) };
  const whole = planClaim({ channel: f.channel, cell: afterPeer, previousWitness: peerSettled, now: NOW });
  assert.ok("claim" in whole && whole.claim.unlockType === 0xff && whole.claim.since === 0n);
  assert.equal(whole.claim.successor, undefined);
});

test("the delay's shares are worked out as the commitment lock does", () => {
  // fiber-scripts commitment-lock `mul` vectors: 7.6 epochs, 7 1/3 epochs, 10.5 epochs.
  const since = (number: bigint, index: bigint, length: bigint) => (0xa0n << 56n) | number | (index << 24n) | (length << 40n);
  assert.equal(delayFraction(since(7n, 60n, 100n), 1n, 3n), since(2n, 160n, 300n));
  assert.equal(delayFraction(since(7n, 60n, 100n), 2n, 3n), since(5n, 20n, 300n));
  assert.equal(delayFraction(since(7n, 700n, 2100n), 1n, 3n), since(2n, 700n, 1575n));
  assert.equal(delayFraction(since(7n, 700n, 2100n), 2n, 3n), since(4n, 1400n, 1575n));
  assert.equal(delayFraction(since(10n, 1n, 2n), 2n, 3n), since(7n, 0n, 6n));
  assert.equal(epochDelayPassed([100, 0, 1], since(0n, 1n, 3n), [100, 1, 3]), true);
  assert.equal(epochDelayPassed([100, 0, 1], since(0n, 1n, 3n), [100, 332, 1000]), false);
});

test("signs the commitment input with the channel's settlement key", () => {
  const key = secp256k1.utils.randomSecretKey();
  const tx = ccc.Transaction.from({
    cellDeps: [{ outPoint: { txHash: "0x" + "11".repeat(32), index: 0 }, depType: "code" }],
    inputs: [{ previousOutput: { txHash: commitment.hash(), index: 0 } }],
    outputs: [{ capacity: 100n, lock: commitment.outputs[0].lock }],
    outputsData: ["0x"],
    witnesses: [hex(ccc.bytesConcat(XUDT_COMPATIBLE_WITNESS, new Uint8Array([1, 0xfe, 0]), new Uint8Array(65)))],
  });
  signSettlement(tx, key);
  const witness = ccc.bytesFrom(tx.witnesses[0]);
  const signature = witness.slice(witness.length - 65);
  const recovered = secp256k1.Signature.fromBytes(signature.slice(0, 64), "compact").addRecoveryBit(signature[64]).recoverPublicKey(ccc.bytesFrom(settlementMessage(tx))).toBytes(true);
  assert.deepEqual(recovered, secp256k1.getPublicKey(key, true));
  // Cell deps aren't signed, so they can be filled in later.
  const moved = tx.clone();
  moved.cellDeps = [];
  assert.equal(settlementMessage(moved), settlementMessage(tx));
});

test("a peer remainder too small for its own commitment cell is not claimed (the transaction would be invalid)", () => {
  const { channel, argsFor } = channelFixture();
  const ours = encodeSettlementWitness(channel.localSettlement, false, channel.localSettlementKey, channel.remoteSettlementKey);
  const decision = planClaim({ channel, cell: { capacity: 500n * CKB + 50n * CKB, args: argsFor(ours) } });
  assert.ok("skip" in decision && /too small/.test(decision.skip));
});

/**
 * A chain for settleChannel: the funding transaction, the commitment that spent it, any settlements after it, and
 * the node's fee reserve, served by a fake client so the chain following, the delay and the claim are checked
 * without a network.
 */
function fakeChain(options: {
  peerSettledFirst?: boolean; settlementWitness?: (ours: Uint8Array) => Uint8Array; peerTookEverything?: boolean;
  /** The peer's commitment with payments in flight (tlcFixture) instead of the node's own. */
  tlcs?: ReturnType<typeof tlcFixture>; preimages?: Map<string, string>; now?: number;
  /** The chain's median block time (ms), answered to `get_block_median_time`. */
  medianTime?: () => number;
  /**
   * After the peer's settlement, a second one empties the cell (both slots settled, so the lock checks no output) and
   * also creates an unrelated cell under a lookalike commitment lock at output 1.
   */
  bothSettledWithDecoy?: boolean;
  /**
   * Sends go through ccc's own `sendTransaction` (and its cache); the node then never mines them unless `mined`
   * says so, and reports them as `pool` says (unknown, by default: dropped).
   */
  cachedSends?: { pool?: (hash: ccc.Hex) => "pending" | undefined };
  /** The commitment on-chain is the peer's latest one (an honest force close by the peer) instead of the node's own. */
  byPeer?: boolean;
  /** The commitment on-chain is one the peer had revoked: it matches none of the node's settlement data. */
  revoked?: boolean;
  /** After a revoked commitment: the penalty has spent it, paying the whole channel to the user's own lock. */
  penalized?: boolean;
  /**
   * A token channel: RUSD, or "unknown" for a token whose contract KeyWay doesn't know. Its commitment cell holds
   * 359 CKB (the two sides' reserves) and, as tokens, the amounts a CKB channel holds as capacity.
   */
  token?: boolean | "unknown";
} = {}) {
  const tokenType = options.token === "unknown" ? UNKNOWN_TOKEN : options.token ? RUSD : undefined;
  const { channel, argsFor } = options.tlcs ?? channelFixture();
  const ours = options.tlcs?.theirs
    ?? (options.revoked ? new Uint8Array([0, 9, 9, 9]) : undefined)
    ?? encodeSettlementWitness(options.byPeer ? channel.remoteSettlement! : channel.localSettlement, Boolean(options.byPeer), channel.localSettlementKey, channel.remoteSettlementKey);
  const nodeKey = hex(secp256k1.utils.randomSecretKey());
  const plainLock = { codeHash: "0x" + "00".repeat(32), hashType: "data" as const, args: "0x01" };
  const commitmentLock = (args: ccc.HexLike) => ({ codeHash: COMMITMENT_LOCK.testnet.codeHash, hashType: "type" as const, args });
  const txs = new Map<string, { tx: ccc.Transaction; blockHash: ccc.Hex; epoch: ccc.EpochLike; blockNumber: bigint }>();
  const live = new Set<string>();
  const key = (outPoint: ccc.OutPointLike) => `${ccc.hexFrom(ccc.OutPoint.from(outPoint).txHash)}:${Number(ccc.OutPoint.from(outPoint).index)}`;
  // Each transaction lands in a block of its own, at the chain's tip.
  let height = 0n;
  const add = (tx: ccc.Transaction, epoch: ccc.EpochLike = [90, 0, 1], blockNumber = ++height) => {
    txs.set(tx.hash(), { tx, blockHash: ccc.hexFrom(ccc.hashCkb(tx.hash())), epoch, blockNumber });
    for (const input of tx.inputs) live.delete(key(input.previousOutput));
    tx.outputs.forEach((_output, index) => live.add(key({ txHash: tx.hash(), index })));
    return tx;
  };
  const funding = add(ccc.Transaction.from({ outputs: [{ capacity: 751n * CKB, lock: plainLock }], outputsData: ["0x"] }));
  const commitmentTx = add(ccc.Transaction.from({
    inputs: [{ previousOutput: { txHash: funding.hash(), index: 0 } }],
    outputs: [{ capacity: tokenType ? 359n * CKB : options.tlcs?.capacity ?? 750n * CKB, lock: commitmentLock(argsFor(ours)), ...(tokenType ? { type: tokenType } : {}) }],
    outputsData: [tokenType ? tokenData(options.tlcs?.capacity ?? 750n * CKB) : "0x"],
    witnesses: ["0x"],
  }), [100, 0, 1]);
  let liveCell = { txHash: commitmentTx.hash(), index: 0 };
  // The penalty: Fiber's revocation unlock (unlock count 0, commitment number, a key and the aggregated signature).
  const penaltyTx = options.penalized ? add(ccc.Transaction.from({
    inputs: [{ previousOutput: liveCell }],
    outputs: [{ capacity: 750n * CKB, lock: plainLock }],
    outputsData: ["0x"],
    witnesses: [ccc.hexFrom(ccc.bytesConcat(XUDT_COMPATIBLE_WITNESS, new Uint8Array([0]), new Uint8Array(8 + 32 + 64).fill(7)))],
  }), [100, 1, 2]) : undefined;
  if (options.peerSettledFirst || options.settlementWitness || options.peerTookEverything) {
    const previous = ccc.bytesConcat(new Uint8Array([1]), ours, new Uint8Array([0xff, 0]), new Uint8Array(65));
    const witness = options.settlementWitness ? options.settlementWitness(ours) : ccc.bytesConcat(XUDT_COMPATIBLE_WITNESS, previous);
    const after = blake160(encodeWitnessState(applyUnlocks(parseSettlementWitness(previous)!)!));
    const successorArgs = ccc.bytesConcat(ccc.bytesFrom(argsFor(ours)).slice(0, 36), after, new Uint8Array([1]));
    const settlement = add(ccc.Transaction.from({
      inputs: [{ previousOutput: liveCell }],
      outputs: options.peerTookEverything
        ? [{ capacity: 750n * CKB, lock: plainLock }]
        : tokenType
          // The peer's tokens to a cell of its own; the successor keeps the user's, at what it occupies.
          ? [{ capacity: 179n * CKB, lock: commitmentLock(successorArgs), type: tokenType }, { capacity: 180n * CKB, lock: plainLock, type: tokenType }]
          : [{ capacity: 500n * CKB, lock: commitmentLock(successorArgs) }, { capacity: 250n * CKB, lock: plainLock }],
      outputsData: options.peerTookEverything ? ["0x"] : tokenType ? [tokenData(500n * CKB), tokenData(250n * CKB)] : ["0x", "0x"],
      witnesses: [ccc.hexFrom(witness)],
    }), [101, 0, 1]);
    liveCell = { txHash: settlement.hash(), index: 0 };
    if (options.bothSettledWithDecoy) {
      const afterPeer = applyUnlocks(parseSettlementWitness(previous)!)!;
      const last = add(ccc.Transaction.from({
        inputs: [{ previousOutput: liveCell }],
        outputs: [
          { capacity: 500n * CKB, lock: plainLock },
          { capacity: 100n * CKB, lock: commitmentLock(ccc.bytesConcat(ccc.bytesFrom(argsFor(ours)).slice(0, 36), new Uint8Array(20).fill(9), new Uint8Array([1]))) },
        ],
        outputsData: ["0x", "0x"],
        witnesses: [ccc.hexFrom(ccc.bytesConcat(XUDT_COMPATIBLE_WITNESS, new Uint8Array([1]), encodeWitnessState(afterPeer), new Uint8Array([0xfe, 0]), new Uint8Array(65)))],
      }), [102, 0, 1]);
      liveCell = { txHash: last.hash(), index: 1 };
    }
  }
  let tip: ccc.EpochLike = [100, 0, 1];
  const sent: ccc.Transaction[] = [];
  const base = new ccc.ClientPublicTestnet({ url: "http://127.0.0.1:9/" });
  const signer = new ccc.SignerCkbPrivateKey(base, nodeKey);
  const ready = (async () => {
    const nodeLock = (await signer.getRecommendedAddressObj()).script;
    // The node's fee reserve, from before the channel's funding.
    add(ccc.Transaction.from({ outputs: [{ capacity: 200n * CKB, lock: nodeLock }], outputsData: ["0x"] }), undefined, 0n);
    return nodeLock;
  })();
  const overrides: Record<string, unknown> = {
    async getTransaction(hash: ccc.HexLike) {
      const found = txs.get(ccc.hexFrom(hash));
      return found && { transaction: found.tx, status: "committed", blockHash: found.blockHash, blockNumber: found.blockNumber };
    },
    async getTip() {
      return height;
    },
    async getCellLive(outPoint: ccc.OutPointLike) {
      return live.has(key(outPoint)) ? {} : undefined;
    },
    async *findTransactions() {
      for (const [txHash, { tx }] of txs) if (tx.inputs.length) yield { txHash, isInput: true, blockNumber: 1n, txIndex: 0n, cellIndex: 0n };
    },
    async getHeaderByHash(hash: ccc.HexLike) {
      const found = [...txs.values()].find((item) => item.blockHash === ccc.hexFrom(hash));
      return found && { epoch: ccc.epochFrom(found.epoch) };
    },
    async getTipHeader() {
      return { epoch: ccc.epochFrom(tip) };
    },
    // A contract cell, found by its type ID: one cell per ID.
    async findSingletonCellByType(type: ccc.ScriptLike) {
      return { outPoint: ccc.OutPoint.from({ txHash: ccc.hashCkb(type.args), index: 0 }) };
    },
    async *findCellsOnChain(search?: { filter?: { script?: ccc.ScriptLike } }) {
      const nodeLock = await ready;
      // Asked for one token's cells on the node's key, or (no type script named) for its plain cells: what a fee
      // or a top-up is taken from.
      const wanted = search?.filter?.script ? ccc.Script.from(search.filter.script) : undefined;
      for (const [txHash, { tx }] of txs) {
        for (let index = 0; index < tx.outputs.length; index++) {
          const type = tx.outputs[index].type;
          if (!tx.outputs[index].lock.eq(nodeLock) || (wanted ? !type?.eq(wanted) : Boolean(type)) || !live.has(key({ txHash, index }))) continue;
          yield ccc.Cell.from({ outPoint: { txHash, index }, cellOutput: tx.outputs[index], outputData: wanted ? tx.outputsData[index] ?? "0x" : "0x" });
        }
      }
    },
    requestor: {
      async request(method: string) {
        if (method !== "get_block_median_time" || !options.medianTime) throw new Error(`unexpected ${method}`);
        return `0x${options.medianTime().toString(16)}`;
      },
    },
    ...(options.cachedSends ? {
      async sendTransactionNoCache(tx: ccc.TransactionLike) {
        const signed = ccc.Transaction.from(tx);
        sent.push(signed);
        return signed.hash();
      },
      async getTransactionNoCache(hash: ccc.HexLike) {
        const found = txs.get(ccc.hexFrom(hash));
        if (found) return { transaction: found.tx, status: "committed", blockHash: found.blockHash, blockNumber: found.blockNumber };
        const pending = sent.find((tx) => tx.hash() === ccc.hexFrom(hash));
        return pending && options.cachedSends?.pool?.(pending.hash()) ? { transaction: pending, status: "pending" } : undefined;
      },
    } : {
      async sendTransaction(tx: ccc.TransactionLike) {
        const signed = ccc.Transaction.from(tx);
        sent.push(signed);
        return signed.hash();
      },
      async getTransactionNoCache(hash: ccc.HexLike) {
        const found = txs.get(ccc.hexFrom(hash));
        if (found) return { transaction: found.tx, status: "committed", blockHash: found.blockHash, blockNumber: found.blockNumber };
        return sent.some((tx) => tx.hash() === ccc.hexFrom(hash)) ? { transaction: sent.find((tx) => tx.hash() === ccc.hexFrom(hash))!, status: "pending" } : undefined;
      },
    }),
  };
  const client = new Proxy(base, {
    get: (target, property, receiver) => property in overrides ? overrides[property as string] : Reflect.get(target, property, receiver),
  }) as ccc.Client;
  const watched = {
    ...channel, channelId: "0x" + "01".repeat(32), localFundingPubkey: "", remoteFundingPubkey: "", createdAt: 0, updatedAt: 0,
    ...(tokenType ? { fundingUdtTypeScript: { code_hash: tokenType.codeHash, hash_type: tokenType.hashType, args: tokenType.args } } : {}),
  } as WatchedChannel;
  /** `record`: the watchtower's record to settle with, when it is not the one the node handed over (`watched`). */
  /** `live`: as create-keyway.ts passes it, whether the node this pass was started for is still running. */
  const settle = (dryRun?: { submit: (tx: ccc.Transaction) => Promise<ccc.Hex> }, record: WatchedChannel = watched, live?: () => boolean) => settleChannel({
    client, network: "testnet", nodeKey, channel: record,
    ref: { channelId: watched.channelId, fundingOutPoint: { txHash: funding.hash(), index: 0 } }, ...(dryRun ? { dryRun } : {}),
    preimage: async (hash) => options.preimages?.get(hash), now: options.now, ...(live ? { live } : {}),
  });
  return {
    channel, settle, sent, liveCell, ready, funding, commitmentTx, penaltyTx, client, watched,
    setTip: (epoch: ccc.EpochLike) => { tip = epoch; },
    reopen: () => live.add(key({ txHash: funding.hash(), index: 0 })),
    /** The funding cell reads as spent again (the "live" answer was a stale one). */
    respend: () => live.delete(key({ txHash: funding.hash(), index: 0 })),
    /** A transaction the node sent is mined, at the tip. */
    mine: (tx: ccc.Transaction) => add(tx, tip),
    /** `count` more blocks are mined on top. */
    bury: (count: bigint) => { height += count; },
    /** A reorganization drops a transaction: its outputs are gone, the cells it spent are live again. */
    drop: (tx: ccc.Transaction) => {
      txs.delete(tx.hash());
      tx.outputs.forEach((_output, index) => live.delete(key({ txHash: tx.hash(), index })));
      for (const input of tx.inputs) live.add(key(input.previousOutput));
    },
    /** The node's key loses its fee cell (so a claim can't be built). */
    emptyNodeKey: async () => { const nodeLock = await ready; for (const [txHash, { tx }] of txs) tx.outputs.forEach((output, index) => { if (output.lock.eq(nodeLock)) live.delete(key({ txHash, index })); }); },
    /** The channel as the node lists it, on this chain's funding cell, in the state the node reports. */
    listed: (state_name: string, state_flags?: string, shutdownTx: string | null = state_name === "CLOSED" ? commitmentTx.hash() : null) => ({
      channel_id: watched.channelId, is_public: false, pubkey: `0x02${"bb".repeat(32)}`, funding_udt_type_script: null,
      channel_outpoint: ccc.hexFrom(ccc.OutPoint.from({ txHash: funding.hash(), index: 0 }).toBytes()),
      // Once the node has seen the close, it names the transaction that closed the channel.
      shutdown_transaction_hash: shutdownTx,
      state: { state_name, ...(state_flags ? { state_flags } : {}) },
      // 360 CKB the user's, 140 CKB the peer's, as the node last knew them.
      local_balance: `0x${(360n * CKB).toString(16)}`, remote_balance: `0x${(140n * CKB).toString(16)}`,
    }) as unknown as Parameters<typeof normalizeChannel>[0],
  };
}

test("settleChannel waits out the commitment delay to the epoch, then claims", async () => {
  const chain = fakeChain();
  // The commitment confirmed in epoch 100 with a one-epoch delay: not before epoch 101.
  chain.setTip([100, 999, 1000]);
  assert.equal((await chain.settle()).status, "waiting for the commitment delay");
  assert.equal(chain.sent.length, 0);
  chain.setTip([101, 0, 1000]);
  const claimed = await chain.settle();
  assert.equal(claimed.status, "claimed");
  assert.equal(chain.sent.length, 1);
  assert.equal(claimed.txHash, chain.sent[0].hash());
  assert.equal(chain.sent[0].inputs[0].since, 0xa000010000000001n);
});

test("settleChannel builds the claim fully, then signs the commitment input over the final transaction", async () => {
  const chain = fakeChain();
  let built: ccc.Transaction | undefined;
  // A dry run builds the claim before the delay has passed and hands it over instead of sending it.
  const result = await chain.settle({ submit: async (tx) => { built = tx; return tx.hash(); } });
  assert.equal(result.status, "claimed");
  assert.equal(chain.sent.length, 0);
  const tx = built!;
  assert.ok(tx.inputs[0].previousOutput.eq(chain.liveCell));
  // The peer's 250 CKB stays under the commitment lock; the user's share goes to the node, which pays the fee
  // from its reserve (the second input) and keeps the change.
  assert.equal(tx.outputs[0].lock.codeHash, COMMITMENT_LOCK.testnet.codeHash);
  assert.equal(tx.outputs[0].capacity, 250n * CKB);
  const nodeLock = await chain.ready;
  assert.ok(tx.outputs[1].lock.eq(nodeLock));
  assert.equal(tx.inputs.length, 2);
  assert.ok(tx.outputs[1].capacity > 500n * CKB && tx.outputs[1].capacity < 700n * CKB);
  // Witness 0: the xUDT-compatible prefix, one unlock of the user's slot, and a signature by the settlement key over
  // the transaction as sent (so the fee and change were in place before it signed).
  const witness = ccc.bytesFrom(tx.witnesses[0]);
  assert.equal(hex(witness.slice(0, 16)), hex(XUDT_COMPATIBLE_WITNESS));
  assert.equal(witness[16], 1);
  const signature = witness.slice(witness.length - 65);
  const recovered = secp256k1.Signature.fromBytes(signature.slice(0, 64), "compact").addRecoveryBit(signature[64]).recoverPublicKey(ccc.bytesFrom(settlementMessage(tx))).toBytes(true);
  assert.deepEqual(recovered, secp256k1.getPublicKey(ccc.bytesFrom(chain.channel.localSettlementKey), true));
  assert.notEqual(tx.witnesses[1] ?? "0x", "0x", "the node did not sign its fee input");
});

test("settleChannel follows the peer's settlement to the live cell and claims it without waiting", async () => {
  const chain = fakeChain({ peerSettledFirst: true });
  chain.setTip([90, 0, 1]);
  const result = await chain.settle();
  assert.equal(result.status, "claimed");
  const tx = chain.sent[0];
  assert.ok(tx.inputs[0].previousOutput.eq(chain.liveCell));
  assert.equal(tx.inputs[0].since, 0n);
  // The peer's slot is already empty, so the claim empties the cell: no successor.
  assert.notEqual(tx.outputs[0].lock.codeHash, COMMITMENT_LOCK.testnet.codeHash);
});

test("settleChannel reports an open channel, a settled one and a settlement it can't read", async () => {
  const open = fakeChain();
  open.reopen();
  assert.equal((await open.settle()).status, "open");
  assert.equal((await fakeChain({ peerTookEverything: true }).settle()).status, "settled");
  const odd = fakeChain({ settlementWitness: (ours) => ccc.bytesConcat(new Uint8Array(16).fill(9), ours) });
  assert.equal((await odd.settle()).status, "unexpected settlement witness");
});

test("settleChannel claims an incoming payment with its preimage, signed by the payment's key", async () => {
  const tlcs = tlcFixture();
  const chain = fakeChain({ tlcs, preimages: new Map([[tlcs.incoming.payment_hash, tlcs.incomingPreimage]]), now: NOW });
  // A third of the one-epoch delay after the commitment's epoch 100.
  chain.setTip([100, 1, 3]);
  const result = await chain.settle();
  assert.equal(result.status, "claimed");
  const tx = chain.sent[0];
  assert.equal(tx.inputs[0].since, 0xa000030001000000n);
  assert.ok(tx.inputs.slice(1).every((input) => input.since === 0n), "no timestamp anywhere: the lock reads that as an expiry claim");
  assert.equal(tx.outputs[0].capacity, tlcs.capacity - 170n * CKB);
  const witness = ccc.bytesFrom(tx.witnesses[0]);
  const unlock = witness.slice(witness.length - 99);
  assert.deepEqual([unlock[0], unlock[1]], [1, 1], "the received TLC, with a preimage");
  assert.equal(hex(unlock.slice(67)), tlcs.incomingPreimage);
  const signature = unlock.slice(2, 67);
  const recovered = secp256k1.Signature.fromBytes(signature.slice(0, 64), "compact").addRecoveryBit(signature[64]).recoverPublicKey(ccc.bytesFrom(settlementMessage(tx))).toBytes(true);
  assert.deepEqual(recovered, secp256k1.getPublicKey(ccc.bytesFrom(`0x${tlcs.incoming.local_key}`), true));
});

test("settleChannel takes back an expired outgoing payment with its expiry on the node's fee input", async () => {
  const tlcs = tlcFixture({ offeredExpiry: NOW - HOUR });
  const chain = fakeChain({ tlcs, now: NOW });
  chain.setTip([100, 2, 3]);
  const result = await chain.settle();
  assert.equal(result.status, "claimed");
  const tx = chain.sent[0];
  assert.equal(tx.inputs[0].since, 0xa000030002000000n);
  const expiry = (0x40n << 56n) | BigInt(Math.floor((NOW - HOUR) / 1000));
  assert.ok(tx.inputs.length > 1 && tx.inputs.slice(1).every((input) => input.since === expiry));
  const witness = ccc.bytesFrom(tx.witnesses[0]);
  const unlock = witness.slice(witness.length - 67);
  assert.deepEqual([unlock[0], unlock[1]], [0, 0]);
  const recovered = secp256k1.Signature.fromBytes(unlock.slice(2, 66), "compact").addRecoveryBit(unlock[66]).recoverPublicKey(ccc.bytesFrom(settlementMessage(tx))).toBytes(true);
  assert.deepEqual(recovered, secp256k1.getPublicKey(ccc.bytesFrom(`0x${tlcs.outgoing.local_key}`), true), "signed over the transaction with the timestamps in place");
});

test("the in-page store hands back a preimage the node gave it, until the node removes it", async () => {
  const store = openWatchtowerStore(`/wasm-test-${crypto.randomUUID()}`);
  const paymentHash = `0x${"AB".repeat(32)}`;
  const preimage = `0x${"cd".repeat(32)}`;
  assert.equal(await store.preimage(paymentHash), undefined);
  await store.apply({ method: "create_preimage", params: { payment_hash: paymentHash, preimage } } as never);
  assert.equal(await store.preimage(paymentHash.toLowerCase()), preimage);
  await store.apply({ method: "remove_preimage", params: { payment_hash: paymentHash } } as never);
  assert.equal(await store.preimage(paymentHash), undefined);
  store.close();
});

test("payment expiries are judged by the chain's median time, not the browser's clock", async () => {
  // Expired an hour ago by this machine's clock, but the chain's median time hasn't reached it yet.
  const expiry = Date.now() - HOUR;
  let median = expiry - HOUR;
  const tlcs = tlcFixture({ offeredExpiry: expiry });
  const chain = fakeChain({ tlcs, medianTime: () => median });
  chain.setTip([101, 0, 1]);
  assert.equal((await chain.settle()).status, "waiting for a pending payment to resolve");
  assert.equal(chain.sent.length, 0, "a claim the chain would refuse as immature isn't sent");
  median = expiry + 1_000;
  assert.equal((await chain.settle()).status, "claimed");
  assert.equal(chain.sent[0].inputs[1].since, (0x40n << 56n) | BigInt(Math.floor(expiry / 1000)));
});

test("once the peer has settled its share, the next claim takes the whole cell at once, payments and all", () => {
  // The peer's commitment with two incoming payments the user holds preimages for, both close to expiry, and an
  // outgoing one that hasn't expired yet. The peer then settled its own share first.
  const f = tlcFixture({ offeredExpiry: NOW + HOUR, receivedExpiry: NOW + 60_000 });
  const secondPreimage = hex(new Uint8Array(32).fill(0x43));
  const secondIncoming = { ...f.incoming, tlc_id: { Received: "0x1" }, payment_hash: ccc.hashCkb(secondPreimage), payment_amount: `0x${(90n * CKB).toString(16)}` };
  const remoteSettlement = { ...f.channel.remoteSettlement!, tlcs: [...f.channel.remoteSettlement!.tlcs, secondIncoming] };
  const channel = { ...f.channel, remoteSettlement };
  const theirs = encodeSettlementWitness(remoteSettlement, true, channel.localSettlementKey, channel.remoteSettlementKey);
  const peerSettled = ccc.bytesConcat(new Uint8Array([1]), theirs, new Uint8Array([0xfe, 0]), new Uint8Array(65));
  const cell = { capacity: f.capacity + 90n * CKB - 250n * CKB, args: "0x" + "00".repeat(57) };
  const preimages = new Map([[f.incoming.payment_hash, f.incomingPreimage], [secondIncoming.payment_hash, secondPreimage]]);
  // Settling second, the user's claim may take the whole cell (the lock checks no output once both slots are empty),
  // as Fiber 0.9.1's watchtower does: one transaction secures both incoming payments and the user's share, instead of
  // one payment per pass while the peer can take the others back once they expire.
  for (const decision of [
    planClaim({ channel, cell, previousWitness: peerSettled, preimages, now: NOW }),
    // Without preimages, the unexpired outgoing payment doesn't hold the user's share back either.
    planClaim({ channel, cell, previousWitness: peerSettled, now: NOW }),
  ]) {
    assert.ok("claim" in decision, "skip" in decision ? decision.skip : "");
    assert.equal(decision.claim.unlockType, 0xff, "the user's own slot");
    assert.equal(decision.claim.since, 0n);
    assert.equal(decision.claim.successor, undefined, "nothing is left behind");
    assert.equal(decision.claim.preimage, undefined);
    assert.equal(decision.claim.signingKey, channel.localSettlementKey);
  }
});

test("only the settlement's output 0, the one the commitment lock checks, is followed as the successor", async () => {
  // Both parties have settled, so the last settlement emptied the cell; an unrelated cell under a lookalike
  // commitment lock (same prefix) sits at its output 1.
  const chain = fakeChain({ peerSettledFirst: true, bothSettledWithDecoy: true });
  chain.setTip([90, 0, 1]);
  assert.equal((await chain.settle()).status, "settled");
  assert.equal(chain.sent.length, 0);
});

test("a claim the chain dropped leaves no phantom fee cell: the next pass pays the fee from the real reserve again", async () => {
  const chain = fakeChain({ peerSettledFirst: true, cachedSends: {} });
  chain.setTip([90, 0, 1]);
  const sends = trackNodeKeySends(chain.client);
  const first = await chain.settle();
  assert.equal(first.status, "claimed");
  sends.record(first.txHash!);
  const reserve = chain.sent[0].inputs[1].previousOutput;
  // The chain drops the claim: the commitment cell is still live, and the reserve still unspent.
  await sends.refresh();
  assert.equal((await chain.settle()).status, "claimed");
  assert.deepEqual(chain.sent[1].inputs.slice(1).map((input) => input.previousOutput.toHex()), [reserve.toHex()], "not the dropped claim's output");
});

test("a claim still in the mempool keeps its reserve spent and its output usable across passes", async () => {
  let inPool = true;
  const chain = fakeChain({ peerSettledFirst: true, cachedSends: { pool: () => (inPool ? "pending" : undefined) } });
  chain.setTip([90, 0, 1]);
  const sends = trackNodeKeySends(chain.client);
  const first = await chain.settle();
  sends.record(first.txHash!);
  const reserve = chain.sent[0].inputs[1].previousOutput;
  const output = ccc.OutPoint.from({ txHash: first.txHash!, index: 0 });
  await sends.refresh();
  assert.equal(await chain.client.cache.isUnusable(reserve), true);
  assert.ok(await chain.client.cache.getCell(output));
  inPool = false;
  await sends.refresh();
  assert.equal(await chain.client.cache.isUnusable(reserve), false, "dropped: the reserve is usable again");
});

test("a sweep that lands while a pass rebuilds the cache keeps its spent marks", async () => {
  // A claim P is pending; a sweep then spends P's payout. The pass's refresh is slow to ask the node about P.
  let inPoolRead!: () => void;
  const reading = new Promise<void>((resolve) => { inPoolRead = resolve; });
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => { answer = resolve; });
  const client = new ccc.ClientPublicTestnet({ url: "http://127.0.0.1:9/" });
  const lock = { codeHash: "0x" + "00".repeat(32), hashType: "data" as const, args: "0x01" };
  const claim = ccc.Transaction.from({ inputs: [{ previousOutput: { txHash: "0x" + "aa".repeat(32), index: 0 } }], outputs: [{ capacity: 500n * CKB, lock }], outputsData: ["0x"] });
  Object.assign(client, {
    async getTransactionNoCache() {
      inPoolRead();
      await answered;
      return { transaction: claim, status: "pending" };
    },
  });
  const sends = trackNodeKeySends(client);
  sends.record(claim.hash());
  const payout = ccc.OutPoint.from({ txHash: claim.hash(), index: 0 });
  const pass = sends.exclusive(() => sends.refresh());
  await reading;
  // The sweep is sent now; ccc marks the payout it spends.
  const sweep = sends.exclusive(async () => { await client.cache.markUnusable(payout); });
  answer();
  await Promise.all([pass, sweep]);
  assert.equal(await client.cache.isUnusable(payout), true, "the next claim must not pick the swept payout");
});

test("a force-closed RUSD channel is claimed after the delay: the user's tokens to a token cell on the node's key, the peer's left in a successor", async () => {
  const chain = fakeChain({ token: true });
  assert.equal((await chain.settle()).status, "waiting for the commitment delay");
  chain.setTip([101, 0, 1]);
  const result = await chain.settle();
  assert.equal(result.status, "claimed");
  const tx = chain.sent[0];
  const nodeLock = await chain.ready;
  assert.equal(tx.outputs.length, 3);
  // Output 0, the one the lock checks: the successor keeps the token and the peer's 250, at what it occupies.
  assert.equal(tx.outputs[0].lock.codeHash, COMMITMENT_LOCK.testnet.codeHash);
  assert.ok(tx.outputs[0].type?.eq(RUSD));
  assert.equal(tokensIn(tx.outputsData[0]), 250n * CKB);
  assert.equal(tx.outputs[0].capacity, 179n * CKB, "8 + a 57-byte-args lock + the token's type + 16 bytes of data");
  // The user's 500 in a token cell on the node's key, at what it occupies there.
  assert.ok(tx.outputs[1].lock.eq(nodeLock) && tx.outputs[1].type?.eq(RUSD));
  assert.equal(tokensIn(tx.outputsData[1]), 500n * CKB);
  assert.equal(tx.outputs[1].capacity, 142n * CKB);
  // No token is created or destroyed.
  assert.equal(tokensIn(tx.outputsData[0]) + tokensIn(tx.outputsData[1]), 750n * CKB);
  // The CKB the commitment cell frees beyond those two joins the key's plain CKB (its 200 CKB reserve), less the fee.
  assert.ok(tx.outputs[2].lock.eq(nodeLock) && !tx.outputs[2].type);
  assert.equal(tx.outputsData[2], "0x");
  const fee = 359n * CKB + 200n * CKB - tx.outputs.reduce((sum, output) => sum + output.capacity, 0n);
  assert.ok(fee > 0n && fee < 10_000n, `only a fee leaves: ${fee}`);
  // The token contract's cell is among the cell deps, found by its type ID.
  const contract = ccc.hashCkb("0x97d30b723c0b2c66e9cb8d4d0df4ab5d7222cbb00d4a9a2055ce2e5d7f0d8b0f");
  assert.ok(tx.cellDeps.some((dep) => dep.outPoint.txHash === contract), "the RUSD contract cell");
  // Signed by the settlement key over the final transaction, like a CKB channel's claim.
  const witness = ccc.bytesFrom(tx.witnesses[0]);
  const signature = witness.slice(witness.length - 65);
  const recovered = secp256k1.Signature.fromBytes(signature.slice(0, 64), "compact").addRecoveryBit(signature[64]).recoverPublicKey(ccc.bytesFrom(settlementMessage(tx))).toBytes(true);
  assert.deepEqual(recovered, secp256k1.getPublicKey(ccc.bytesFrom(chain.channel.localSettlementKey), true));
});

test("once the peer has settled its tokens, the user's claim empties a RUSD channel's cell: every token left, and its CKB", async () => {
  const chain = fakeChain({ token: true, peerSettledFirst: true });
  const result = await chain.settle();
  assert.equal(result.status, "claimed");
  const tx = chain.sent[0];
  const nodeLock = await chain.ready;
  assert.equal(tx.inputs[0].since, 0n, "settling second waits for nothing");
  assert.equal(tx.outputs.length, 2, "no successor: nothing is left under the commitment lock");
  assert.ok(tx.outputs[0].lock.eq(nodeLock) && tx.outputs[0].type?.eq(RUSD));
  assert.equal(tokensIn(tx.outputsData[0]), 500n * CKB);
  assert.ok(tx.outputs[1].lock.eq(nodeLock) && !tx.outputs[1].type);
  const fee = 179n * CKB + 200n * CKB - tx.outputs.reduce((sum, output) => sum + output.capacity, 0n);
  assert.ok(fee > 0n && fee < 10_000n, `only a fee leaves: ${fee}`);
});

test("a payment in flight on a token channel is claimed into a token cell the node's key pays for; with too little CKB there the claim waits and says so", async () => {
  const tlcs = tlcFixture();
  const chain = fakeChain({ token: true, tlcs, preimages: new Map([[tlcs.incoming.payment_hash, tlcs.incomingPreimage]]), now: NOW });
  chain.setTip([100, 1, 3]);
  // The key's 200 CKB reserve is less than the token cell (142 CKB) and a plain cell (61 CKB) beside it.
  const failure = await chain.settle().then(() => undefined, (error: Error & { noFeeCell?: { address: string }; unsettled?: boolean }) => error);
  assert.match(failure?.message ?? "", /too little CKB for this token claim/);
  assert.ok(failure?.noFeeCell?.address.startsWith("ckt1"), "reported like a missing fee cell: it lasts until the key is sent more");
  assert.equal(chain.sent.length, 0);
  // More CKB arrives on the key: the claim goes out.
  const nodeLock = await chain.ready;
  chain.mine(ccc.Transaction.from({ outputs: [{ capacity: 62n * CKB, lock: nodeLock }], outputsData: ["0x"] }));
  assert.equal((await chain.settle()).status, "claimed");
  const tx = chain.sent[0];
  // The successor keeps the cell's whole capacity (the lock compares the two) and every token but the payment's.
  assert.equal(tx.outputs[0].capacity, 359n * CKB);
  assert.ok(tx.outputs[0].type?.eq(RUSD));
  assert.equal(tokensIn(tx.outputsData[0]), tlcs.capacity - 170n * CKB);
  assert.ok(tx.outputs[1].lock.eq(nodeLock) && tx.outputs[1].type?.eq(RUSD));
  assert.equal(tokensIn(tx.outputsData[1]), 170n * CKB);
  assert.equal(tx.outputs[1].capacity, 142n * CKB);
  assert.ok(tx.outputs[2].lock.eq(nodeLock) && !tx.outputs[2].type && tx.outputs[2].capacity >= 61n * CKB);
});

test("a second payment claimed on a token channel goes into the token cell the first claim made, so the reserve pays for every claim, not just one", async () => {
  // An incoming payment with its preimage and an outgoing one that has expired: two claims, one after the other.
  const tlcs = tlcFixture({ offeredExpiry: NOW - HOUR });
  const chain = fakeChain({ token: true, tlcs, preimages: new Map([[tlcs.incoming.payment_hash, tlcs.incomingPreimage]]), now: NOW });
  const nodeLock = await chain.ready;
  // The key holds 262 CKB: enough for one token cell and a plain cell beside it, not for two token cells.
  chain.mine(ccc.Transaction.from({ outputs: [{ capacity: 62n * CKB, lock: nodeLock }], outputsData: ["0x"] }));
  chain.setTip([100, 1, 3]);
  assert.equal((await chain.settle()).status, "claimed");
  const first = chain.sent[0];
  assert.equal(tokensIn(first.outputsData[1]), 170n * CKB);
  chain.mine(first);
  assert.equal((await chain.settle()).status, "claimed");
  const second = chain.sent[1];
  // The first claim's token cell is an input, and one token cell comes out holding both payments.
  assert.ok(second.inputs.some((input) => input.previousOutput.eq(ccc.OutPoint.from({ txHash: first.hash(), index: 1 }))), "the key's token cell is taken in");
  assert.equal(second.outputs.filter((output) => output.lock.eq(nodeLock) && output.type?.eq(RUSD)).length, 1);
  assert.equal(tokensIn(second.outputsData[1]), 170n * CKB + 180n * CKB);
  assert.equal(second.outputs[1].capacity, 142n * CKB);
  // The successor keeps the capacity and the rest of the tokens; nothing is created or destroyed.
  assert.equal(second.outputs[0].capacity, 359n * CKB);
  assert.equal(tokensIn(second.outputsData[0]), tlcs.capacity - 170n * CKB - 180n * CKB);
  assert.ok(second.outputs[2].lock.eq(nodeLock) && !second.outputs[2].type && second.outputs[2].capacity >= 61n * CKB);
  // An expiry claim: every input but the commitment cell carries the payment's expiry, the token cell included.
  const expiry = (0x40n << 56n) | BigInt(Math.floor((NOW - HOUR) / 1000));
  assert.ok(second.inputs.length >= 3 && second.inputs.slice(1).every((input) => input.since === expiry));
});

test("a token channel's claim plan counts tokens where a CKB channel's counts capacity", () => {
  const { channel, argsFor } = channelFixture();
  const ours = encodeSettlementWitness(channel.localSettlement, false, channel.localSettlementKey, channel.remoteSettlementKey);
  const cell = (capacity: bigint, amount: bigint) => ({ capacity, args: argsFor(ours), token: { amount, type: RUSD } });
  // The user's 500 of 750 tokens: the successor keeps 250 at what it occupies, whatever CKB the cell holds.
  const first = planClaim({ channel, cell: cell(359n * CKB, 750n * CKB) });
  assert.ok("claim" in first);
  assert.deepEqual([first.claim.tokens, first.claim.successor?.tokens, first.claim.successor?.capacity], [500n * CKB, 250n * CKB, 179n * CKB]);
  // Fewer tokens in the cell than the user's share: not a cell this data describes.
  assert.deepEqual(planClaim({ channel, cell: cell(359n * CKB, 499n * CKB) }), { skip: "the commitment cell holds less than the user's share" });
  // A user who holds none of the channel's tokens still takes the CKB the cell holds beyond its successor's needs.
  const none = { ...channel, localSettlement: { local_amount: "0x0", remote_amount: "0x5d21dba00", tlcs: [] } };
  const noneWitness = encodeSettlementWitness(none.localSettlement, false, channel.localSettlementKey, channel.remoteSettlementKey);
  const freed = planClaim({ channel: none, cell: { capacity: 359n * CKB, args: argsFor(noneWitness), token: { amount: 250n * CKB, type: RUSD } } });
  assert.ok("claim" in freed);
  assert.deepEqual([freed.claim.tokens, freed.claim.successor?.tokens, freed.claim.successor?.capacity], [0n, 250n * CKB, 179n * CKB]);
  // With nothing beyond that, there is nothing of the user's in the cell.
  assert.deepEqual(planClaim({ channel: none, cell: { capacity: 179n * CKB, args: argsFor(noneWitness), token: { amount: 250n * CKB, type: RUSD } } }), { skip: "the user has no share in this channel" });
  // A CKB channel with the same data is unchanged: no token fields, capacity as the amount.
  const ckb = planClaim({ channel, cell: { capacity: 750n * CKB, args: argsFor(ours) } });
  assert.ok("claim" in ckb && ckb.claim.tokens === undefined && ckb.claim.successor?.tokens === undefined && ckb.claim.successor?.capacity === 250n * CKB);
});

test("a channel in a token KeyWay can't move: its force close is seen and keeps the reserve, but no claim is built for it in the page", async () => {
  const open = fakeChain({ token: "unknown" });
  open.reopen();
  assert.equal((await open.settle()).status, "open");
  const closed = fakeChain({ token: "unknown" });
  closed.setTip([200, 0, 1]);
  const result = await closed.settle();
  assert.match(result.status, /token channels/);
  assert.equal(result.closingTx, closed.commitmentTx.hash(), "the commitment that spent the funding cell is reported");
  assert.equal(closed.sent.length, 0, "no claim is built for a token channel");
  const wallet = walletOver(closed);
  closed.bury(100n);
  await wallet.pass("CHANNEL_READY");
  assert.equal((await wallet.shown("CHANNEL_READY"))[0].status, "closing");
  // While anything is under its commitment lock the page reaches no verdict for it, so it holds the reserve.
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), true);
  // Once nothing is left there (here: the peer had published a revoked state and was punished), that is read off
  // the chain like for any channel: it stops holding the reserve and leaves the list.
  const emptied = fakeChain({ token: "unknown", revoked: true, penalized: true });
  emptied.bury(FINAL_DEPTH);
  const after = walletOver(emptied);
  const settled = await after.pass("CLOSED", WAITING);
  assert.equal(settled.status, "settled");
  assert.equal(settled.finishedNow, true);
  assert.equal(await after.reserveHeld("CLOSED", WAITING), false);
  assert.deepEqual(await after.shown("CLOSED", WAITING), []);
});

// What the in-page watchtower has seen of a channel's close, kept apart from what the node says (channel-closures.ts).
const closureModule = () => import("../src/sdk/browser/channel-closures.ts");
const FINAL_DEPTH = 24n;
const WAITING = "UNCOOPERATIVE_REMOTE|WAITING_ONCHAIN_SETTLEMENT";
/** The statuses that end a channel's watch for good (watchtower-settle.ts FINISHED). */
const FINISHED_STATUSES: ReadonlySet<string> = new Set(["settled", "the user's share is already claimed", "the user has no share in this channel"]);

type PassResult = Awaited<ReturnType<typeof settleChannel>> & { finishedNow: boolean };

/**
 * The wallet's side of a channel on the fake chain, through the code create-keyway.ts itself runs: its watchtower
 * pass (watchtower-pass.ts `watchChannels`: settle, then record what was seen, with what the node reports about
 * the channel), the channel list as `getChannels` builds it, and the reserve gate the sweep asks.
 *
 * Each `walletOver` is one page load over real stores (fake-indexeddb): the watchtower's own, in which a removed
 * record is gone, and the closures. A new `prefix` is a wallet that holds the channel's record, as after the node
 * handed it over; an existing `prefix` is a reload, which finds whatever the earlier page left. The gate's memory
 * is the session's.
 */
function walletOver(chain: ReturnType<typeof fakeChain>, prefix?: string, options: { /** Start without the watchtower's record. */ record?: boolean } = {}) {
  const fresh = prefix === undefined;
  const at = prefix ?? `/wasm-test-${crypto.randomUUID()}`;
  const store = openWatchtowerStore(at);
  const put = async (channel: WatchedChannel) => {
    // What a create_watch_channel and the updates after it leave in the store: the record as the node gave it.
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(`${at}-keyway-watchtower`, 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = database.transaction("channels", "readwrite");
      tx.objectStore("channels").put(channel);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    database.close();
  };
  const seeded = (async () => { await store.list(); if (fresh && options.record !== false) await put(chain.watched); })();
  const removed: string[] = [];
  let opening = false;
  let gate: Awaited<ReturnType<typeof makeGate>> | undefined;
  let node: ReturnType<typeof chain.listed>[] = [];
  let closuresFail = false;
  let buriedFail = false;
  async function makeGate() {
    const { createReserveGate, openClosureStore } = await closureModule();
    const { isBuried } = await import("../src/sdk/browser/watchtower-settle.ts");
    return createReserveGate({
      listChannels: async () => node,
      listClosures: async () => { if (closuresFail) throw new Error("IndexedDB is unavailable"); return openClosureStore(at).list(); },
      isBuried: async (txHash) => { if (buriedFail) throw new Error("the RPC timed out"); return isBuried(chain.client, txHash); },
      opening: () => opening,
      // As create-keyway.ts wires it: a verdict the chain no longer bears out is taken out of storage.
      revoke: async (closure) => (await closureModule()).revokeVerdict({ closure, closures: openClosureStore(at), watchtower: store }),
    });
  }
  return {
    prefix: at, removed,
    setOpening: (value: boolean) => { opening = value; },
    failClosures: (value: boolean) => { closuresFail = value; },
    /** Requests for a transaction's depth fail (a timeout), in the gate and in the pass. */
    failBuried: (value: boolean) => { buriedFail = value; },
    /** Whether the watchtower still holds the channel's record. */
    async watching() {
      await seeded;
      return (await store.get(chain.watched.channelId)) !== undefined;
    },
    /** The node hands the channel to the watchtower again, as Fiber does for a Channel V2 channel at every start. */
    async reregister(record: WatchedChannel = chain.watched) {
      await seeded;
      await put(record);
    },
    /** The watchtower's record of the channel, as its store holds it now. */
    async record() {
      await seeded;
      return store.get(chain.watched.channelId);
    },
    /**
     * One pass, with the node reporting the channel in this state. Returns what the look at the chain found; when
     * the pass didn't look (the channel was dropped on a standing verdict, or there is no record), a status saying so.
     */
    async pass(state_name: string, state_flags?: string, shutdownTx?: string | null, extra: {
      /** Told what the pass listed and looked at, as create-keyway.ts wires it (first-look.ts). */
      looks?: { listed(channelIds: string[]): void; seenOpen(channelId: string): void };
      /** Runs before the pass looks at the channel on-chain: a slow RPC, or one that fails. */
      beforeLook?: () => Promise<void>;
      /** What the passes have said about each channel so far, as create-keyway.ts keeps it from pass to pass. */
      statuses?: Map<string, string>;
    } = {}): Promise<PassResult> {
      await seeded;
      const { openClosureStore } = await closureModule();
      const { watchChannels } = await import("../src/sdk/browser/watchtower-pass.ts");
      const { forceCloseSettled, isBuried } = await import("../src/sdk/browser/watchtower-settle.ts");
      const raw = chain.listed(state_name, state_flags, shutdownTx);
      gate ??= await makeGate();
      const had = (await store.get(chain.watched.channelId)) !== undefined;
      let looked: Awaited<ReturnType<typeof settleChannel>> | undefined;
      let failure: Error | undefined;
      const { finished } = await watchChannels({
        watchtower: { ...store, remove: async (channelId: string) => { removed.push(channelId); await store.remove(channelId); } },
        closures: openClosureStore(at), channels: [raw as never], gate,
        // With the record the pass read from the watchtower's store, as the wallet does.
        settle: async (record) => {
          try {
            await extra.beforeLook?.();
            return looked = await chain.settle(undefined, record);
          } catch (error) {
            failure = error as Error;
            throw error;
          }
        },
        follow: async (outPoint) => { await extra.beforeLook?.(); return forceCloseSettled(chain.client, "testnet", ccc.OutPoint.decode(outPoint)); },
        ...(extra.looks ? { looks: extra.looks } : {}),
        ...(extra.statuses ? { statuses: extra.statuses } : {}),
        isBuried: async (txHash: string) => { if (buriedFail) throw new Error("the RPC timed out"); return isBuried(chain.client, txHash); },
      });
      const status = looked?.status ?? (failure ? `failed: ${failure.message}` : had ? "finished for good: not looked at again" : "no record: not looked at");
      return { ...(looked ?? { channelId: chain.watched.channelId }), status, finishedNow: finished };
    },
    /** The channel list, default (closed channels left out) or with them. */
    async shown(state_name: string, state_flags?: string, includeClosed = false) {
      const { openClosureStore, presentChannels } = await closureModule();
      return presentChannels([normalizeChannel(chain.listed(state_name, state_flags))], await openClosureStore(at).list(), includeClosed);
    },
    /** Whether the sweep would keep the fee reserve, the node listing these channels (this chain's one by default). */
    async reserveHeld(state_name: string, state_flags?: string, others: unknown[] = [], shutdownTx?: string | null) {
      node = [chain.listed(state_name, state_flags, shutdownTx), ...(others as typeof node)];
      gate ??= await makeGate();
      // As the sweep asks: every verdict the answer rests on is put to the chain again.
      return gate.needed({ fresh: true });
    },
    async stored() {
      return (await (await closureModule()).openClosureStore(at).list());
    },
  };
}

test("a channel the node still calls ready, whose funding the peer's revoked commitment has spent, is shown as closing with nothing to send", async () => {
  const chain = fakeChain({ revoked: true });
  const result = await chain.settle();
  assert.match(result.status, /needs revocation/);
  assert.equal(result.closingTx, chain.commitmentTx.hash(), "the watchtower reports that a commitment spent the funding cell");
  const wallet = walletOver(chain);
  await wallet.pass("CHANNEL_READY");
  // Fiber's own check hasn't run yet: the node still lists the channel as ready with 360 CKB to send.
  const [channel] = await wallet.shown("CHANNEL_READY");
  assert.equal(channel.status, "closing");
  assert.equal(channel.canSend, 0n);
  assert.equal(channel.canReceive, 0n);
  assert.equal(channel.capacity, 500n * CKB);
  assert.equal(await wallet.reserveHeld("CHANNEL_READY"), true, "nothing is finished yet: the reserve stays");
});

test("a force-closed channel reads the same before and after the node notices, and stays listed until nothing is left to claim", async () => {
  const chain = fakeChain({ byPeer: true });
  const wallet = walletOver(chain);
  chain.setTip([100, 500, 1000]);
  await wallet.pass("CHANNEL_READY");
  const before = (await wallet.shown("CHANNEL_READY"))[0];
  // The node's own check has run: it now calls the channel closed, with its old balance, hours before the claim.
  const after = (await wallet.shown("CLOSED", WAITING))[0];
  assert.ok(after, "still in the default list: the user's share is unclaimed");
  assert.deepEqual([after.status, after.canSend, after.canReceive], [before.status, before.canSend, before.canReceive]);
  assert.deepEqual([after.status, after.canSend], ["closing", 0n]);
  // Nothing recorded about it (the first start after an upgrade, a pass that failed, closures that can't be read):
  // the node's "closed, waiting for its settlement" is still a force close with the user's share to claim, so it
  // reads the same, and is not dropped from the list.
  const { presentChannels } = await closureModule();
  const plain = normalizeChannel(chain.listed("CLOSED", WAITING));
  assert.deepEqual(presentChannels([plain], [], false).map(({ status, canSend, canReceive }) => [status, canSend, canReceive]), [["closing", 0n, 0n]]);
});

test("a penalized channel the node keeps in WAITING_ONCHAIN_SETTLEMENT releases the fee reserve once the penalty is buried, and not before", async () => {
  const chain = fakeChain({ revoked: true, penalized: true });
  const wallet = walletOver(chain);
  const first = await wallet.pass("CHANNEL_READY");
  assert.equal(first.status, "settled");
  assert.equal(first.evidence, chain.penaltyTx!.hash(), "the verdict rests on the penalty transaction");
  // The penalty is only a block deep: a reorganization could still undo it, so nothing is final yet.
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), true);
  assert.equal((await wallet.shown("CHANNEL_READY"))[0].status, "closing");

  chain.bury(FINAL_DEPTH - 1n);
  await wallet.pass("CHANNEL_READY");
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), true, "23 blocks on top is not enough");
  chain.bury(1n);
  assert.equal((await wallet.pass("CHANNEL_READY")).finishedNow, true);
  // While the node still calls it ready: shown as closed (so out of the default list), but the watch goes on and
  // the reserve waits for the node to agree.
  assert.deepEqual(await wallet.shown("CHANNEL_READY"), []);
  assert.deepEqual((await wallet.shown("CHANNEL_READY", undefined, true)).map(({ status, canSend }) => [status, canSend]), [["closed", 0n]]);
  assert.equal(await wallet.reserveHeld("CHANNEL_READY"), true);
  assert.deepEqual(wallet.removed, [], "the watchtower keeps its record until the node agrees the channel is closed");
  // The node's check runs. Fiber 0.10.1's browser node never drops the flag; the verdict stands in for it.
  await wallet.pass("CLOSED", WAITING);
  assert.deepEqual(wallet.removed, [chain.watched.channelId], "both agree: the watch ends");
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), false);
});

test("an honest force close keeps the fee reserve until the user's share is claimed and the claim is buried", async () => {
  const chain = fakeChain({ byPeer: true });
  const wallet = walletOver(chain);
  // The peer's commitment is on-chain; its delay hasn't passed, so the user's share can't be claimed yet.
  chain.setTip([100, 500, 1000]);
  assert.equal((await wallet.pass("CHANNEL_READY")).status, "waiting for the commitment delay");
  assert.equal((await wallet.shown("CHANNEL_READY"))[0].status, "closing", "seen on-chain before the node notices");
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), true, "the claim will need the reserve for its fee");
  // The delay passes; the claim is sent, paying its fee from the reserve.
  chain.setTip([101, 0, 1000]);
  assert.equal((await wallet.pass("CLOSED", WAITING)).status, "claimed");
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), true, "a claim only sent proves nothing yet");
  // Still in the mempool on the next pass: the commitment cell is live, the claim is built again.
  assert.equal((await wallet.pass("CLOSED", WAITING)).status, "claimed");
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), true);
  // The claim is mined: the user's slot is empty in the cell it left for the peer.
  chain.mine(chain.sent[0]);
  const after = await wallet.pass("CLOSED", WAITING);
  assert.equal(after.status, "the user's share is already claimed");
  assert.equal(after.evidence, chain.sent[0].hash());
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), true, "mined, but not yet buried");
  assert.equal((await wallet.shown("CLOSED", WAITING))[0].status, "closing");
  assert.deepEqual(wallet.removed, []);
  chain.bury(FINAL_DEPTH);
  await wallet.pass("CLOSED", WAITING);
  assert.deepEqual(wallet.removed, [chain.watched.channelId]);
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), false);
  assert.deepEqual(await wallet.shown("CLOSED", WAITING), [], "closed now: out of the default list");
});

test("the verdict survives a reload, and speaks only for its channel, funding cell and closing transaction", async () => {
  const chain = fakeChain({ revoked: true, penalized: true });
  chain.bury(FINAL_DEPTH);
  const first = walletOver(chain);
  await first.pass("CLOSED", WAITING);
  assert.deepEqual(first.removed, [chain.watched.channelId], "a finished channel's watchtower record is removed");
  assert.equal(await first.watching(), false, "and is really gone from the watchtower's store");
  // A reload: nothing in memory, the watchtower record gone. Only the stored verdict is left.
  const wallet = walletOver(chain, first.prefix);
  const stored = await wallet.stored();
  assert.equal(stored.length, 1);
  assert.deepEqual(stored[0].finished, { status: "settled", evidence: chain.penaltyTx!.hash() });
  assert.equal(stored[0].closingTx, chain.commitmentTx.hash());
  const waiting = chain.listed("CLOSED", WAITING);
  assert.equal(needsFeeReserve([waiting]), true, "by the node's own state the reserve would stay forever");
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), false);
  // Another channel still waiting to settle keeps the reserve, as does the same channel ID on another funding cell,
  // one the node saw closed by another transaction than the verdict followed, and one it doesn't name a transaction for.
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING, [{ ...waiting, channel_id: "0x" + "02".repeat(32) }]), true);
  assert.equal(needsFeeReserve([{ ...waiting, channel_outpoint: "0x" + "aa".repeat(36) }], stored), true);
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING, [], "0x" + "cc".repeat(32)), true);
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING, [], null), true);
  // Fiber hands the channel over again at the next start: the pass that follows drops it again without reading
  // the chain, the verdict untouched.
  assert.equal(await wallet.watching(), false, "the reload finds no record");
  await wallet.reregister();
  assert.match((await wallet.pass("CLOSED", WAITING)).status, /not looked at again/);
  assert.equal(await wallet.watching(), false);
  assert.deepEqual(wallet.removed, [chain.watched.channelId]);
  assert.deepEqual((await wallet.stored())[0].finished, stored[0].finished);
});

test("a verdict is taken back when the chain no longer bears it out", async () => {
  // The funding cell is live again (a deep reorganization, or the verdict was written on a wrong answer).
  const reopened = fakeChain({ revoked: true, penalized: true });
  reopened.bury(FINAL_DEPTH);
  let wallet = walletOver(reopened);
  await wallet.pass("CHANNEL_READY");
  assert.ok((await wallet.stored())[0].finished);
  assert.deepEqual(wallet.removed, [], "the node hasn't agreed, so the watchtower still holds the channel's data");
  reopened.reopen();
  assert.equal((await wallet.pass("CHANNEL_READY")).status, "open");
  assert.deepEqual(await wallet.stored(), []);
  const back = (await wallet.shown("CHANNEL_READY"))[0];
  assert.deepEqual([back.status, back.canSend], ["ready", 360n * CKB]);

  // The claim that emptied the user's slot is dropped by a reorganization: the commitment cell is live again.
  const unclaimed = fakeChain({ byPeer: true });
  wallet = walletOver(unclaimed);
  unclaimed.setTip([101, 0, 1000]);
  await wallet.pass("CHANNEL_READY");
  unclaimed.mine(unclaimed.sent[0]);
  unclaimed.bury(FINAL_DEPTH);
  assert.equal((await wallet.pass("CHANNEL_READY")).finishedNow, true);
  unclaimed.drop(unclaimed.sent[0]);
  const again = await wallet.pass("CHANNEL_READY");
  assert.equal(again.status, "claimed", "the watchtower still had the data and claims again");
  assert.equal((await wallet.stored())[0].finished, undefined);
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), true);
  assert.equal((await wallet.shown("CLOSED", WAITING))[0].status, "closing");

  // After both agreed and the record is gone, the verdict's transaction is asked about once more before the
  // reserve goes: one that is no longer on-chain doesn't release it.
  const gone = fakeChain({ revoked: true, penalized: true });
  gone.bury(FINAL_DEPTH);
  const before = walletOver(gone);
  await before.pass("CLOSED", WAITING);
  assert.deepEqual(before.removed, [gone.watched.channelId]);
  gone.drop(gone.penaltyTx!);
  const reloaded = walletOver(gone, before.prefix);
  assert.equal(await reloaded.reserveHeld("CLOSED", WAITING), true);
  // And the channel Fiber hands over again at that start is looked at afresh, not dropped on the stale verdict.
  await reloaded.reregister();
  assert.match((await reloaded.pass("CLOSED", WAITING)).status, /needs revocation/);
  assert.deepEqual(reloaded.removed, []);
  assert.equal((await reloaded.stored())[0].finished, undefined);
});

test("a verdict whose transaction a reorganization replaced gives way to the new one, at its own depth", async () => {
  const chain = fakeChain({ byPeer: true });
  const wallet = walletOver(chain);
  chain.setTip([101, 0, 1000]);
  await wallet.pass("CHANNEL_READY");
  chain.mine(chain.sent[0]);
  chain.bury(FINAL_DEPTH);
  assert.equal((await wallet.pass("CHANNEL_READY")).finishedNow, true);
  // The claim is dropped and another transaction makes the same claim instead (here: the same one, a shannon apart).
  chain.drop(chain.sent[0]);
  const replacement = chain.sent[0].clone();
  replacement.outputs[replacement.outputs.length - 1].capacity -= 1n;
  chain.mine(replacement);
  assert.notEqual(replacement.hash(), chain.sent[0].hash());
  // The node has noticed the close meanwhile. The status is the same, the transaction under it is not.
  const after = await wallet.pass("CLOSED", WAITING);
  assert.equal(after.status, "the user's share is already claimed");
  assert.equal(after.evidence, replacement.hash());
  assert.equal((await wallet.stored())[0].finished, undefined, "the old verdict is void; the new transaction is one block deep");
  assert.deepEqual(wallet.removed, [], "the watchtower keeps its record until the new one is buried");
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), true);
  chain.bury(FINAL_DEPTH);
  assert.equal((await wallet.pass("CLOSED", WAITING)).finishedNow, true);
  assert.deepEqual((await wallet.stored())[0].finished, { status: "the user's share is already claimed", evidence: replacement.hash() });
  assert.deepEqual(wallet.removed, [chain.watched.channelId]);
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), false);
});

test("the sweep puts a verdict to the chain every time; a restart forgets every earlier answer", async () => {
  const { createReserveGate } = await closureModule();
  const id = "0x" + "0a".repeat(32);
  const outPoint = "0x" + "0b".repeat(32) + "00000000";
  const closingTx = "0x" + "0d".repeat(32);
  const closure = { channelId: id, fundingOutPoint: outPoint, closingTx, seenAt: 0, finished: { status: "settled", evidence: "0x" + "0c".repeat(32) } };
  const listed = { channel_id: id, channel_outpoint: outPoint, shutdown_transaction_hash: closingTx, state: { state_name: "CLOSED", state_flags: WAITING } };
  let buried = true;
  let asked = 0;
  const gate = createReserveGate({
    listChannels: async () => [listed], listClosures: async () => [closure], opening: () => false,
    isBuried: async () => { asked++; return buried; },
  });
  // A channel Fiber hands over again is dropped on one answer, and noticing that the reserve may be due reuses it.
  assert.equal(await gate.settledForGood(closure, listed), true);
  assert.equal(await gate.needed(), false);
  assert.equal(asked, 1);
  // A reorganization then drops the verdict's transaction. The answer already had would still say "buried"...
  buried = false;
  assert.equal(await gate.needed(), false);
  // ...so the sweep, which is what moves the reserve, never goes by it.
  assert.equal(await gate.needed({ fresh: true }), true);
  assert.equal(asked, 2);
  assert.equal(await gate.needed(), true, "and the stale answer is gone with it");
  // The node is stopped and started again: nothing is taken from before.
  buried = true;
  assert.equal(await gate.needed({ fresh: true }), false);
  buried = false;
  gate.reset();
  assert.equal(await gate.settledForGood(closure, listed), false, "the channel handed over again is looked at afresh");
  assert.equal(await gate.needed(), true);
  // An RPC failure is not an answer.
  const failing = createReserveGate({ listChannels: async () => [listed], listClosures: async () => [closure], opening: () => false, isBuried: async () => { throw new Error("unreachable"); } });
  assert.equal(await failing.needed({ fresh: true }), true);
});

test("a close that a reorganization undid before it was final is forgotten", async () => {
  const chain = fakeChain({ byPeer: true });
  const wallet = walletOver(chain);
  chain.setTip([100, 500, 1000]);
  await wallet.pass("CHANNEL_READY");
  assert.equal((await wallet.shown("CHANNEL_READY"))[0].status, "closing");
  chain.reopen();
  assert.equal((await wallet.pass("CHANNEL_READY")).status, "open");
  const back = (await wallet.shown("CHANNEL_READY"))[0];
  assert.equal(back.status, "ready");
  assert.equal(back.canSend, 360n * CKB);
});

test("a claim that can't be built doesn't unsee the close", async () => {
  const chain = fakeChain({ byPeer: true });
  chain.setTip([101, 0, 1000]);
  await chain.emptyNodeKey();
  // No fee cell on the node's key: the claim can't be built, and settleChannel rejects.
  const failure = await chain.settle().then(() => undefined, (error: Error & { closingTx?: string; unsettled?: true }) => error);
  assert.ok(failure, "the claim was expected to fail without a fee cell");
  assert.equal(failure.closingTx, chain.commitmentTx.hash(), "the failure still says the channel is force-closed");
  assert.equal(failure.unsettled, true, "and that something in it was the user's to claim");
  const wallet = walletOver(chain);
  assert.match((await wallet.pass("CHANNEL_READY")).status, /^failed/);
  assert.equal((await wallet.shown("CHANNEL_READY"))[0].status, "closing");
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), true);

  // Nor does it leave a verdict standing: the claim was mined and buried, the channel called finished, then a
  // reorganization dropped the claim and the fee cell with it. The pass that now fails to claim takes the verdict
  // back and keeps the watchtower's record, although the node reports the channel closed.
  const undone = fakeChain({ byPeer: true });
  const after = walletOver(undone);
  undone.setTip([101, 0, 1000]);
  await after.pass("CHANNEL_READY");
  undone.mine(undone.sent[0]);
  undone.bury(FINAL_DEPTH);
  assert.equal((await after.pass("CHANNEL_READY")).finishedNow, true);
  undone.drop(undone.sent[0]);
  await undone.emptyNodeKey();
  assert.match((await after.pass("CLOSED", WAITING)).status, /^failed/);
  assert.equal((await after.stored())[0].finished, undefined);
  assert.deepEqual(after.removed, []);
  assert.equal(await after.reserveHeld("CLOSED", WAITING), true);
});

test("the close is recorded before the chain is asked whether a verdict is final", async () => {
  const chain = fakeChain({ revoked: true, penalized: true });
  const { openClosureStore, recordSettleResult } = await closureModule();
  const prefix = `/wasm-test-${crypto.randomUUID()}`;
  const result = await chain.settle();
  await assert.rejects(recordSettleResult({
    result, closures: openClosureStore(prefix), fundingOutPoint: String(chain.listed("CHANNEL_READY").channel_outpoint),
    watchtower: { get: async () => undefined, restore: async () => undefined, remove: async () => assert.fail("nothing may end the watch here") },
    isBuried: async () => { throw new Error("the RPC is unreachable"); },
  }), /unreachable/);
  const stored = await openClosureStore(prefix).list();
  assert.equal(stored.length, 1);
  assert.equal(stored[0].finished, undefined);
  assert.equal(stored[0].closingTx, chain.commitmentTx.hash());
});

test("the reserve stays while a channel is being opened, and while the closures can't be read", async () => {
  const chain = fakeChain({ revoked: true, penalized: true });
  chain.bury(FINAL_DEPTH);
  const wallet = walletOver(chain);
  await wallet.pass("CLOSED", WAITING);
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), false);
  // The node lists a channel being opened only once the peer has answered; the open itself holds the reserve.
  wallet.setOpening(true);
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), true);
  wallet.setOpening(false);
  wallet.failClosures(true);
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), true);
  wallet.failClosures(false);
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), false);
});

test("a pending payment the node's data doesn't know keeps a channel from being called finished", () => {
  // The peer's commitment with two payments in flight; the user's share is already claimed. The node's data for
  // the channel is incomplete: it knows neither payment.
  const f = tlcFixture({ offeredExpiry: NOW - HOUR, receivedExpiry: NOW - HOUR });
  const claimed = ccc.bytesConcat(new Uint8Array([1]), f.theirs, new Uint8Array([0xff, 0]), new Uint8Array(65));
  const cell = { capacity: f.capacity - 500n * CKB, args: "0x" + "00".repeat(57) };
  const blind = { ...f.channel, remoteSettlement: { ...f.channel.remoteSettlement!, tlcs: [] } };
  const decision = planClaim({ channel: blind, cell, previousWitness: claimed, now: NOW });
  assert.ok("skip" in decision);
  assert.match(decision.skip, /already claimed, but a pending payment in the cell matches none of the node's data/);
  // With the payments known, the expired outgoing one is the user's to take back: there is something to claim.
  assert.ok("claim" in planClaim({ channel: f.channel, cell, previousWitness: claimed, now: NOW }));
});

test("a transaction counts as buried only when committed with 24 blocks on top", async () => {
  const { FINISHED, isBuried } = await import("../src/sdk/browser/watchtower-settle.ts");
  assert.deepEqual([...FINISHED].sort(), [...FINISHED_STATUSES].sort(), "the tests name the same statuses as final as the code does");
  const chain = fakeChain({ revoked: true, penalized: true });
  const penalty = chain.penaltyTx!.hash();
  chain.bury(FINAL_DEPTH - 1n);
  assert.equal(await isBuried(chain.client, penalty), false);
  chain.bury(1n);
  assert.equal(await isBuried(chain.client, penalty), true);
  assert.equal(await isBuried(chain.client, "0x" + "ee".repeat(32)), false, "unknown to the chain");
  // A claim sent but not mined is not evidence of anything.
  const claiming = fakeChain({ byPeer: true });
  claiming.setTip([101, 0, 1000]);
  const claimed = await claiming.settle();
  claiming.bury(100n);
  assert.equal(await isBuried(claiming.client, claimed.txHash!), false);
});

// Review round 3. Each test below fails on the code before the round (b72e4e4, which behaves as d72a8f4).

test("an incoming payment that expired without its preimage is still the user's to claim, so the channel isn't finished while it is in the cell", () => {
  // The peer's commitment with two payments in flight, both expired. The outgoing one was taken back, then the
  // user's share claimed: the cell now holds the peer's share and the incoming payment, whose preimage the node
  // doesn't have.
  const f = tlcFixture({ offeredExpiry: NOW - HOUR, receivedExpiry: NOW - HOUR });
  const afterOutgoing = applyUnlocks({ ...parseSettlementWitness(f.theirs, false)!, unlocks: [{ type: 0, withPreimage: false }] })!;
  const claimed = ccc.bytesConcat(new Uint8Array([1]), encodeWitnessState(afterOutgoing), new Uint8Array([0xff, 0]), new Uint8Array(65));
  const cell = { capacity: f.capacity - 180n * CKB - 500n * CKB, args: "0x" + "00".repeat(57) };
  const without = planClaim({ channel: f.channel, cell, previousWitness: claimed, now: NOW });
  assert.ok("skip" in without);
  assert.equal(FINISHED_STATUSES.has(without.skip), false, `"${without.skip}" would end the watch for good`);
  assert.match(without.skip, /already claimed; a pending payment is still in the cell/);
  // The preimage arrives after the expiry, before the peer has taken the payment back: it is claimed.
  const withPreimage = planClaim({ channel: f.channel, cell, previousWitness: claimed, preimages: new Map([[f.incoming.payment_hash, f.incomingPreimage]]), now: NOW });
  assert.ok("claim" in withPreimage);
  assert.equal(withPreimage.claim.preimage, f.incomingPreimage);
  assert.equal(withPreimage.claim.successor?.capacity, cell.capacity - 170n * CKB);
  // Only once the chain shows the payment gone (the peer took it back) is nothing left that is the user's.
  const afterIncoming = applyUnlocks({ ...afterOutgoing, unlocks: [{ type: 0xff, withPreimage: false }, { type: 0, withPreimage: false }] })!;
  assert.equal(afterIncoming.pendingTlcs.length, 0);
  const peerTookItBack = ccc.bytesConcat(new Uint8Array([1]), encodeWitnessState(applyUnlocks({ ...afterOutgoing, unlocks: [{ type: 0xff, withPreimage: false }] })!), new Uint8Array([0, 0]), new Uint8Array(65));
  assert.deepEqual(planClaim({ channel: f.channel, cell: { ...cell, capacity: cell.capacity - 170n * CKB }, previousWitness: peerTookItBack, now: NOW }), { skip: "the user's share is already claimed" });
  // The same holds when the user has no share of its own in the channel.
  const noShare = { ...parseSettlementWitness(f.theirs, false)!, unlocks: [{ type: 0, withPreimage: false }] };
  noShare.second = { ...noShare.second, amount: 0n };
  const empty = planClaim({ channel: f.channel, cell: { capacity: f.capacity - 180n * CKB - 500n * CKB, args: "0x" + "00".repeat(57) }, previousWitness: ccc.bytesConcat(new Uint8Array([1]), encodeWitnessState({ ...noShare, unlocks: [] }), new Uint8Array([0, 0]), new Uint8Array(65)), now: NOW });
  assert.ok("skip" in empty);
  assert.match(empty.skip, /no share in this channel; a pending payment is still in the cell/);
  assert.equal(FINISHED_STATUSES.has(empty.skip), false);
});

test("a cell whose witness doesn't name the user's key at all is not read as the user's share already claimed", () => {
  // Another channel's settlement state: neither slot is this channel's key, and neither has been emptied.
  const other = channelFixture();
  const mine = channelFixture();
  const theirs = encodeSettlementWitness(other.channel.localSettlement, false, other.channel.localSettlementKey, other.channel.remoteSettlementKey);
  const decision = planClaim({ channel: mine.channel, cell: { capacity: 750n * CKB, args: "0x" + "00".repeat(57) }, previousWitness: ccc.bytesConcat(new Uint8Array([0]), theirs) });
  assert.ok("skip" in decision);
  assert.equal(FINISHED_STATUSES.has(decision.skip), false, `"${decision.skip}" would end the watch for good`);
  // Nor is a blank slot next to a key that isn't this channel's peer.
  const blanked = ccc.bytesConcat(new Uint8Array([1]), theirs, new Uint8Array([0xfe, 0]), new Uint8Array(65));
  const foreign = planClaim({ channel: mine.channel, cell: { capacity: 250n * CKB, args: "0x" + "00".repeat(57) }, previousWitness: blanked });
  assert.ok("skip" in foreign);
  assert.equal(FINISHED_STATUSES.has(foreign.skip), false, `"${foreign.skip}" would end the watch for good`);
  // The channel's own state, with the user's slot blanked by the user's claim, is.
  assert.deepEqual(planClaim({ channel: other.channel, cell: { capacity: 250n * CKB, args: "0x" + "00".repeat(57) }, previousWitness: blanked }), { skip: "the user's share is already claimed" });
});

test("a preimage that arrives after an incoming payment expired is still used: until the chain shows the payment gone the channel isn't finished, its record stays and so does the reserve", async () => {
  const tlcs = tlcFixture({ offeredExpiry: NOW - HOUR, receivedExpiry: NOW - HOUR });
  const preimages = new Map<string, string>();
  const chain = fakeChain({ tlcs, preimages, now: NOW });
  const wallet = walletOver(chain);
  chain.setTip([101, 0, 1]);
  // The expired outgoing payment is taken back, then the user's share is claimed (the incoming payment, expired
  // without its preimage, doesn't hold it back, as in Fiber).
  assert.equal((await wallet.pass("CLOSED", WAITING)).status, "claimed");
  chain.mine(chain.sent[0]);
  assert.equal((await wallet.pass("CLOSED", WAITING)).status, "claimed");
  chain.mine(chain.sent[1]);
  assert.equal(ccc.bytesFrom(chain.sent[1].witnesses[0]).at(-67), 0xff, "the second claim is the user's own slot");
  // What is left: the peer's share and the incoming payment. Buried deep, with the node reporting the close.
  chain.bury(FINAL_DEPTH);
  const waiting = await wallet.pass("CLOSED", WAITING);
  assert.match(waiting.status, /a pending payment is still in the cell/);
  assert.equal(waiting.finishedNow, false);
  await wallet.pass("CLOSED", WAITING);
  assert.equal((await wallet.stored())[0].finished, undefined, "no verdict while the payment is in the cell");
  assert.equal(await wallet.watching(), true, "the watchtower keeps the channel's record");
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), true, "and the reserve that would pay for the claim stays");
  assert.equal((await wallet.shown("CLOSED", WAITING))[0].status, "closing");
  // The preimage arrives.
  preimages.set(tlcs.incoming.payment_hash, tlcs.incomingPreimage);
  const late = await wallet.pass("CLOSED", WAITING);
  assert.equal(late.status, "claimed");
  const unlock = ccc.bytesFrom(chain.sent[2].witnesses[0]).slice(-99);
  assert.deepEqual([unlock[0], unlock[1]], [0, 1], "the remaining payment, with its preimage");
  assert.equal(hex(unlock.slice(67)), tlcs.incomingPreimage);
  // Mined and buried: now the cell holds nothing that is or can become the user's.
  chain.mine(chain.sent[2]);
  chain.bury(FINAL_DEPTH);
  assert.equal((await wallet.pass("CLOSED", WAITING)).finishedNow, true);
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), false);
});

test("a pending payment that can't be classified holds the user's share back, as in Fiber's watchtower, until the peer has settled its own", () => {
  // The peer's commitment with two payments in flight. The peer has taken one; the cell holds both shares and the
  // other payment. The node's data for the channel is incomplete: it knows neither payment.
  const f = tlcFixture({ offeredExpiry: NOW - HOUR, receivedExpiry: NOW - HOUR });
  const blind = { ...f.channel, remoteSettlement: { ...f.channel.remoteSettlement!, tlcs: [] } };
  const peerTookOne = ccc.bytesConcat(new Uint8Array([1]), f.theirs, new Uint8Array([1, 0]), new Uint8Array(65));
  const cell = { capacity: f.capacity - 170n * CKB, args: "0x" + "00".repeat(57) };
  const decision = planClaim({ channel: blind, cell, previousWitness: peerTookOne, now: NOW });
  // Settling first would leave the payment to the peer, who may then take the whole remaining cell.
  assert.ok("skip" in decision, "the user's share must not be claimed first while a payment can't be told the peer's from the user's");
  assert.match(decision.skip, /waiting for the peer to settle its share first/);
  assert.equal(FINISHED_STATUSES.has(decision.skip), false);
  // With the payment known, it is the user's to take back first (it has expired), and the share follows.
  const known = planClaim({ channel: f.channel, cell, previousWitness: peerTookOne, now: NOW });
  assert.ok("claim" in known && known.claim.unlockType === 0);
  // The peer settles its own share: settling second, the user's claim takes the whole cell, that payment included.
  const afterOne = applyUnlocks(parseSettlementWitness(peerTookOne)!)!;
  const peerSettled = ccc.bytesConcat(new Uint8Array([1]), encodeWitnessState(afterOne), new Uint8Array([0xfe, 0]), new Uint8Array(65));
  const whole = planClaim({ channel: blind, cell: { ...cell, capacity: cell.capacity - 250n * CKB }, previousWitness: peerSettled, now: NOW });
  assert.ok("claim" in whole);
  assert.equal(whole.claim.unlockType, 0xff);
  assert.equal(whole.claim.successor, undefined, "nothing is left behind");
});

test("a verdict the chain no longer bears out is taken out of storage: after a reload the channel shows as closing again, and the watchtower has its record back and claims", async () => {
  const chain = fakeChain({ byPeer: true });
  const wallet = walletOver(chain);
  chain.setTip([101, 0, 1000]);
  assert.equal((await wallet.pass("CLOSED", WAITING)).status, "claimed");
  chain.mine(chain.sent[0]);
  chain.bury(FINAL_DEPTH);
  assert.equal((await wallet.pass("CLOSED", WAITING)).finishedNow, true);
  assert.equal(await wallet.watching(), false, "finished and agreed: the record is out of the watchtower's store");
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), false);
  assert.deepEqual(await wallet.shown("CLOSED", WAITING), []);
  // A reorganization deeper than the 24 blocks drops the claim: the user's share is under the commitment lock again.
  chain.drop(chain.sent[0]);
  // The sweep asks before it moves the reserve, and finds the verdict's transaction gone.
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), true);
  // A reload: nothing in memory. This is an old-format channel: Fiber does not hand it over again.
  const reloaded = walletOver(chain, wallet.prefix);
  assert.equal((await reloaded.stored())[0].finished, undefined, "the stored verdict is revoked, not just passed over");
  assert.deepEqual((await reloaded.shown("CLOSED", WAITING)).map(({ status, canSend }) => [status, canSend]), [["closing", 0n]]);
  assert.equal(await reloaded.reserveHeld("CLOSED", WAITING), true);
  // The watchtower acts again: the record kept with the verdict is back, exactly as it was, and the share is
  // claimed again with it (the pass settles with the record it reads from the store).
  const again = await reloaded.pass("CLOSED", WAITING);
  assert.equal(again.status, "claimed");
  assert.equal(await reloaded.watching(), true);
  assert.deepEqual(await openWatchtowerStore(reloaded.prefix).get(chain.watched.channelId), chain.watched);
  assert.deepEqual((await reloaded.stored())[0].record, chain.watched, "the kept copy survives the closure being rewritten");
  assert.equal(chain.sent.length, 2);
  // Mined and buried, the channel is finished again, on the new claim.
  chain.mine(chain.sent[1]);
  chain.bury(FINAL_DEPTH);
  assert.equal((await reloaded.pass("CLOSED", WAITING)).finishedNow, true);
  assert.deepEqual((await reloaded.stored())[0].finished, { status: "the user's share is already claimed", evidence: chain.sent[1].hash() });
  assert.equal(await reloaded.reserveHeld("CLOSED", WAITING), false);
});

test("only the chain's own answer takes a verdict back: an RPC that can't be reached keeps the reserve and the verdict", async () => {
  const { createReserveGate } = await closureModule();
  const id = "0x" + "0a".repeat(32);
  const outPoint = "0x" + "0b".repeat(32) + "00000000";
  const closingTx = "0x" + "0d".repeat(32);
  const closure = { channelId: id, fundingOutPoint: outPoint, closingTx, seenAt: 0, finished: { status: "settled", evidence: "0x" + "0c".repeat(32) } };
  const listed = { channel_id: id, channel_outpoint: outPoint, shutdown_transaction_hash: closingTx, state: { state_name: "CLOSED", state_flags: WAITING } };
  let answer: () => Promise<boolean> = async () => { throw new Error("unreachable"); };
  const revoked: string[] = [];
  const gate = createReserveGate({
    listChannels: async () => [listed], listClosures: async () => [closure], opening: () => false,
    isBuried: () => answer(),
    revoke: async (item: { channelId: string }) => { revoked.push(item.channelId); },
  } as never);
  assert.equal(await gate.needed({ fresh: true }), true, "no answer: the reserve stays");
  assert.deepEqual(revoked, [], "and no verdict is taken back on a failed request");
  answer = async () => false;
  assert.equal(await gate.needed({ fresh: true }), true);
  assert.deepEqual(revoked, [id], "the chain says the transaction is not buried: the verdict goes");
  answer = async () => true;
  assert.equal(await gate.needed({ fresh: true }), false);
  assert.deepEqual(revoked, [id]);
});

test("what the previous SDK left behind (no watchtower record, no closures, the node still waiting) is listed as closing with nothing to send, not dropped", async () => {
  // An honest close whose claim is still to come: the earlier SDK kept no closures, and here even the record is gone.
  const chain = fakeChain({ byPeer: true });
  const wallet = walletOver(chain, undefined, { record: false });
  assert.deepEqual(await wallet.stored(), []);
  assert.deepEqual((await wallet.shown("CLOSED", WAITING)).map(({ status, canSend, canReceive }) => [status, canSend, canReceive]), [["closing", 0n, 0n]]);
  // A pass changes nothing about that while the commitment cell is live.
  await wallet.pass("CLOSED", WAITING);
  assert.deepEqual((await wallet.shown("CLOSED", WAITING)).map(({ status, canSend }) => [status, canSend]), [["closing", 0n]]);
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), true);
});

test("what the previous SDK left behind (no watchtower record, no closures, the node still waiting): the reserve returns once the chain shows nothing left under the commitment lock, buried, and not before", async () => {
  // The peer published a revoked state and was punished; the earlier SDK saw the channel settled and removed its
  // record. Fiber keeps reporting the channel closed and waiting, and (an old-format channel) never hands it over again.
  const chain = fakeChain({ revoked: true, penalized: true });
  const wallet = walletOver(chain, undefined, { record: false });
  assert.equal(await wallet.watching(), false);
  assert.deepEqual(await wallet.stored(), []);
  // The penalty is one block deep.
  assert.equal((await wallet.pass("CLOSED", WAITING)).finishedNow, false);
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), true);
  chain.bury(FINAL_DEPTH - 1n);
  assert.equal((await wallet.pass("CLOSED", WAITING)).finishedNow, false, "23 blocks on top is not enough");
  assert.deepEqual((await wallet.stored()).filter((closure) => closure.finished), []);
  chain.bury(1n);
  assert.equal((await wallet.pass("CLOSED", WAITING)).finishedNow, true);
  const [stored] = await wallet.stored();
  assert.deepEqual(stored.finished, { status: "settled", evidence: chain.penaltyTx!.hash() });
  assert.equal(stored.closingTx, chain.commitmentTx.hash());
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), false);
  assert.deepEqual(await wallet.shown("CLOSED", WAITING), [], "finished: out of the default list");
  // A reload keeps it, and the next pass has nothing more to ask.
  const reloaded = walletOver(chain, wallet.prefix);
  assert.equal(await reloaded.reserveHeld("CLOSED", WAITING), false);
  assert.equal((await reloaded.pass("CLOSED", WAITING)).finishedNow, false);
  // If the chain later drops the penalty, the next start's pass finds the verdict wanting by itself (no sweep has
  // to ask first): the verdict goes and the channel is followed again.
  chain.drop(chain.penaltyTx!);
  const later = walletOver(chain, wallet.prefix);
  assert.equal((await later.pass("CLOSED", WAITING)).finishedNow, false, "a live commitment cell: nothing is finished");
  assert.equal((await later.stored())[0].finished, undefined);
  assert.equal(await later.reserveHeld("CLOSED", WAITING), true);
  assert.equal((await later.shown("CLOSED", WAITING))[0].status, "closing");
});

test("a channel without a record that the node still calls ready is shown as closing once a commitment has spent its funding cell", async () => {
  // The peer closed by force while the wallet was shut; the earlier SDK had no record of this channel (or removed
  // it), and Fiber's own check hasn't run yet.
  const chain = fakeChain({ byPeer: true });
  const wallet = walletOver(chain, undefined, { record: false });
  assert.deepEqual((await wallet.shown("CHANNEL_READY")).map(({ status, canSend }) => [status, canSend]), [["ready", 360n * CKB]], "before the pass has looked");
  assert.equal((await wallet.pass("CHANNEL_READY")).finishedNow, false);
  assert.deepEqual((await wallet.shown("CHANNEL_READY")).map(({ status, canSend, canReceive }) => [status, canSend, canReceive]), [["closing", 0n, 0n]]);
  assert.equal((await wallet.stored())[0].closingTx, chain.commitmentTx.hash());
  assert.equal((await wallet.stored())[0].finished, undefined);
  assert.equal(await wallet.reserveHeld("CHANNEL_READY"), true);
  // However deep, and even with nothing left under the lock, there is no verdict until the node reports the close.
  const punished = fakeChain({ revoked: true, penalized: true });
  punished.bury(100n);
  const early = walletOver(punished, undefined, { record: false });
  assert.equal((await early.pass("CHANNEL_READY")).finishedNow, false);
  assert.equal((await early.stored())[0].finished, undefined);
  assert.equal((await early.shown("CHANNEL_READY"))[0].status, "closing");
  assert.equal((await early.pass("CLOSED", WAITING)).finishedNow, true);
  // A reorganization undoes the close: the funding cell is live again, and the channel reads as the node has it.
  chain.reopen();
  await wallet.pass("CHANNEL_READY");
  assert.deepEqual(await wallet.stored(), []);
  assert.equal((await wallet.shown("CHANNEL_READY"))[0].status, "ready");
  // A channel that is simply open is left alone.
  const open = fakeChain();
  open.reopen();
  const untouched = walletOver(open, undefined, { record: false });
  await untouched.pass("CHANNEL_READY");
  assert.deepEqual(await untouched.stored(), []);
});

test("a verdict is asked about again after ten minutes, even while another channel keeps the reserve and no sweep asks", async () => {
  const { createReserveGate } = await closureModule();
  const id = "0x" + "0a".repeat(32);
  const outPoint = "0x" + "0b".repeat(32) + "00000000";
  const closingTx = "0x" + "0d".repeat(32);
  const closure = { channelId: id, fundingOutPoint: outPoint, closingTx, seenAt: 0, finished: { status: "settled", evidence: "0x" + "0c".repeat(32) } };
  const listed = { channel_id: id, channel_outpoint: outPoint, shutdown_transaction_hash: closingTx, state: { state_name: "CLOSED", state_flags: WAITING } };
  const other = { ...listed, channel_id: "0x" + "1a".repeat(32), shutdown_transaction_hash: null, state: { state_name: "CHANNEL_READY" } };
  let clock = 1_000_000;
  let buried = true;
  const revoked: string[] = [];
  const gate = createReserveGate({
    listChannels: async () => [listed, other], listClosures: async () => [closure], opening: () => false,
    isBuried: async () => buried, now: () => clock,
    revoke: async (item: { channelId: string }) => { revoked.push(item.channelId); },
  } as never);
  assert.equal(await gate.holds(closure as never), true);
  // A deep reorganization drops the verdict's transaction. The other channel keeps the reserve needed, so the
  // sweep never gets as far as asking about this verdict.
  buried = false;
  assert.equal(await gate.needed({ fresh: true }), true);
  assert.deepEqual(revoked, []);
  clock += 9 * 60_000;
  assert.equal(await gate.holds(closure as never), true, "within ten minutes the earlier answer is reused");
  clock += 2 * 60_000;
  assert.equal(await gate.holds(closure as never), false, "after ten minutes the pass asks again");
  assert.deepEqual(revoked, [id]);
});

test("a finished status that rests on another transaction than the stored verdict voids the verdict until that one is buried", async () => {
  const { openClosureStore, recordSettleResult } = await closureModule();
  const prefix = `/wasm-test-${crypto.randomUUID()}`;
  const closures = openClosureStore(prefix);
  const channelId = "0x" + "0a".repeat(32);
  const fundingOutPoint = "0x" + "0b".repeat(32) + "00000000";
  const closingTx = "0x" + "0d".repeat(32);
  const [first, second]: Array<`0x${string}`> = [`0x${"c1".repeat(32)}`, `0x${"c2".repeat(32)}`];
  const removed: string[] = [];
  const buried = new Set<string>([first]);
  const record = (evidence: `0x${string}`) => recordSettleResult({
    result: { channelId, status: "the user's share is already claimed", closingTx: closingTx as `0x${string}`, evidence },
    fundingOutPoint, nodeClosedBy: closingTx, closures,
    watchtower: { get: async () => undefined, restore: async () => undefined, remove: async (id) => { removed.push(id); } },
    isBuried: async (txHash) => buried.has(txHash),
  });
  assert.equal(await record(first), true);
  assert.deepEqual(removed, [channelId]);
  // The same status now rests on another transaction, one block deep.
  removed.length = 0;
  assert.equal(await record(second), false);
  assert.equal((await closures.list())[0].finished, undefined, "the verdict on the first transaction is void");
  assert.deepEqual(removed, [], "and nothing ends the watch on it");
  buried.add(second);
  assert.equal(await record(second), true);
  assert.deepEqual((await closures.list())[0].finished, { status: "the user's share is already claimed", evidence: second });
});

test("a record put back never replaces what the node has handed over since, and fills in what that record lacks", async () => {
  const store = openWatchtowerStore(`/wasm-test-${crypto.randomUUID()}`);
  const kept = { ...fakeChain().watched, updatedAt: 1, revocation: { version: "0x2" } };
  assert.ok(kept.remoteSettlement, "the kept copy has the peer's settlement data");
  await store.restore(kept);
  assert.deepEqual(await store.get(kept.channelId), kept, "nothing there: the kept copy goes back");
  // A record already there is not replaced: nothing it holds changes.
  await store.restore({ ...kept, updatedAt: 2, localSettlementKey: "0x" + "99".repeat(32), remoteSettlement: { local_amount: "0x1", remote_amount: "0x1", tlcs: [] } });
  assert.deepEqual(await store.get(kept.channelId), kept);
  // The node hands the channel over again at a start, so far with its registration only: its record has the
  // settlement it was funded with and nothing of the peer's. The kept copy fills in what is missing, no more.
  await store.remove(kept.channelId);
  assert.equal(await store.get(kept.channelId), undefined);
  const { remoteSettlement: _peer, revocation: _revocation, ...registered } = { ...kept, updatedAt: 3, localSettlement: { local_amount: "0x7", remote_amount: "0x7", tlcs: [] } };
  await store.restore(registered as WatchedChannel);
  await store.restore(kept);
  assert.deepEqual(await store.get(kept.channelId), { ...registered, remoteSettlement: kept.remoteSettlement, revocation: kept.revocation }, "the node's own data stays; the peer's settlement and the revocation come from the kept copy");
  store.close();
});

test("without a record, nothing weaker than an empty commitment lock finishes a channel", async () => {
  // An honest close. The earlier SDK claimed the user's share, saw "the user's share is already claimed" and
  // removed its record; the peer's share is still under the commitment lock.
  const claimed = fakeChain({ byPeer: true });
  claimed.setTip([101, 0, 1000]);
  await claimed.settle();
  claimed.mine(claimed.sent[0]);
  claimed.bury(100n);
  const wallet = walletOver(claimed, undefined, { record: false });
  assert.equal((await wallet.pass("CLOSED", WAITING)).finishedNow, false);
  assert.deepEqual((await wallet.stored()).filter((closure) => closure.finished), [], "a live cell under the lock: without the record nobody can tell whose it is");
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), true);

  // Nothing left under the lock and buried, but the node names another closing transaction, or none, or doesn't
  // report the channel closed at all: no verdict.
  const punished = fakeChain({ revoked: true, penalized: true });
  punished.bury(100n);
  const other = walletOver(punished, undefined, { record: false });
  assert.equal((await other.pass("CLOSED", WAITING, "0x" + "cc".repeat(32))).finishedNow, false);
  assert.equal((await other.pass("CLOSED", WAITING, null)).finishedNow, false);
  assert.equal((await other.pass("CHANNEL_READY")).finishedNow, false);
  assert.equal((await other.pass("SHUTTING_DOWN", "WAITING_COMMITMENT_CONFIRMATION")).finishedNow, false);
  assert.deepEqual((await other.stored()).map(({ closingTx, finished }) => [closingTx, finished]), [[punished.commitmentTx.hash(), undefined]], "the close is noted, no verdict");
  assert.equal(await other.reserveHeld("CLOSED", WAITING, [], "0x" + "cc".repeat(32)), true);
  assert.equal(await other.reserveHeld("CHANNEL_READY"), true);
  // A cooperative close, or a channel still open, is none of this function's business.
  const { forceCloseSettled } = await import("../src/sdk/browser/watchtower-settle.ts");
  const open = fakeChain();
  open.reopen();
  assert.deepEqual(await forceCloseSettled(open.client, "testnet", { txHash: open.funding.hash(), index: 0 }), { notForceClosed: true });
  assert.deepEqual(await forceCloseSettled(punished.client, "testnet", { txHash: punished.funding.hash(), index: 0 }), { closingTx: punished.commitmentTx.hash(), settledBy: punished.penaltyTx!.hash() });
  assert.deepEqual(await forceCloseSettled(claimed.client, "testnet", { txHash: claimed.funding.hash(), index: 0 }), { closingTx: claimed.commitmentTx.hash(), liveIn: claimed.sent[0].hash() });
});

test("the kept copy of a record is never dropped on what the chain alone says: a failed depth request and a stale \"funding live\" answer in one pass leave it where it is", async () => {
  // An old-format channel, claimed, buried and agreed: the record is out of the watchtower's store, its copy kept
  // with the verdict. Fiber does not hand this channel over again.
  const chain = fakeChain({ byPeer: true });
  const wallet = walletOver(chain);
  chain.setTip([101, 0, 1000]);
  await wallet.pass("CLOSED", WAITING);
  chain.mine(chain.sent[0]);
  chain.bury(FINAL_DEPTH);
  assert.equal((await wallet.pass("CLOSED", WAITING)).finishedNow, true);
  assert.equal(await wallet.watching(), false);
  assert.deepEqual((await wallet.stored())[0].record, chain.watched);
  // A later start. The depth request times out, and the node answers that the funding cell is live.
  const later = walletOver(chain, wallet.prefix);
  later.failBuried(true);
  chain.reopen();
  await later.pass("CLOSED", WAITING);
  const [after] = await later.stored();
  assert.ok(after, "the closure is still there");
  assert.deepEqual(after.record, chain.watched, "and with it the only copy of the channel's keys");
  assert.equal(await later.reserveHeld("CLOSED", WAITING), true);
  // The answer was a stale one. The record goes back to the watchtower, which reads the chain with it and comes
  // to the same verdict as before.
  later.failBuried(false);
  chain.respend();
  const again = await later.pass("CLOSED", WAITING);
  assert.equal(again.status, "the user's share is already claimed");
  assert.equal(again.finishedNow, true);
  assert.equal(await later.reserveHeld("CLOSED", WAITING), false);
  assert.deepEqual((await later.stored())[0].record, chain.watched);
});

test("a closure rewritten by a later pass keeps the copy of the record it carries", async () => {
  const { openClosureStore, recordSettleResult } = await closureModule();
  const closures = openClosureStore(`/wasm-test-${crypto.randomUUID()}`);
  const kept = fakeChain().watched;
  const channelId = kept.channelId;
  const fundingOutPoint = "0x" + "0b".repeat(32) + "00000000";
  const closingTx: `0x${string}` = `0x${"0d".repeat(32)}`;
  await closures.put({ channelId, fundingOutPoint, closingTx, seenAt: 1, finished: { status: "settled", evidence: "0x" + "c1".repeat(32) }, record: kept });
  const watchtower = { get: async () => kept, restore: async () => undefined, remove: async () => assert.fail("nothing ends the watch here") };
  // A pass reads a live commitment cell with something still to settle: the verdict goes, the copy stays.
  await recordSettleResult({ result: { channelId, status: "waiting for the commitment delay", closingTx, unsettled: true }, fundingOutPoint, closures, watchtower, isBuried: async () => false });
  assert.deepEqual(await closures.list(), [{ channelId, fundingOutPoint, closingTx, seenAt: 1, record: kept }]);
  // Another commitment closes the channel (a reorganization replaced the first): a new closure, the same copy.
  const other: `0x${string}` = `0x${"0e".repeat(32)}`;
  await recordSettleResult({ result: { channelId, status: "waiting for the commitment delay", closingTx: other, unsettled: true }, fundingOutPoint, closures, watchtower, isBuried: async () => false, now: 2 });
  assert.deepEqual(await closures.list(), [{ channelId, fundingOutPoint, closingTx: other, seenAt: 2, record: kept }]);
});

// Review round 4.

/** Collects what is written to console.warn while `work` runs, as one line per call. */
async function warningsOf(work: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args.map((arg) => arg instanceof Error ? arg.message : String(arg)).join(" ")); };
  try {
    await work();
  } finally {
    console.warn = original;
  }
  return lines;
}

test("the node key's queue, stopped as createKeyWay's stopTimers stops it: the stop waits for the sweep in progress and the one queued behind it, the device is let go only after both, and neither sends", async () => {
  const { sweepSettlement } = await import("../src/sdk/browser/settlement-sweep.ts");
  const { createNodeLifecycle } = await import("../src/sdk/browser/node-lifecycle.ts");
  // The node's key holds a claim's payout and the fee reserve, all of it due to the user. The sweep's read of the
  // key's cells is slow, so a stop finds one sweep at work and another queued behind it.
  const key = hex(secp256k1.utils.randomSecretKey());
  const client = new ccc.ClientPublicTestnet({ url: "http://127.0.0.1:9/" });
  const from = (await new ccc.SignerCkbPrivateKey(client, key).getRecommendedAddressObj()).script;
  const to = (await new ccc.SignerCkbPrivateKey(client, hex(secp256k1.utils.randomSecretKey())).getRecommendedAddressObj()).script;
  const cells = [ccc.Cell.from({ outPoint: { txHash: `0x${"a1".repeat(32)}`, index: 0 }, cellOutput: { lock: from, capacity: 562n * CKB }, outputData: "0x" })];
  let slow = true;
  let reading!: () => void;
  const atWork = new Promise<void>((resolve) => { reading = resolve; });
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => { answer = resolve; });
  const sent: ccc.Transaction[] = [];
  Object.assign(client, {
    findCells: async function* (search: Parameters<ccc.Client["findCells"]>[0]) {
      reading();
      if (slow) await answered;
      const plainOnly = Number(search.filter?.scriptLenRange?.[1] ?? 2) <= 1;
      for (const cell of cells) if (plainOnly || cell.cellOutput.type) yield cell;
    },
    // How the sweep read the key before this round.
    findCellsByLock: async function* () { reading(); if (slow) await answered; yield* cells; },
    getFeeRate: async () => 1000n,
    sendTransaction: async (tx: ccc.Transaction) => { sent.push(tx); return tx.hash(); },
  });
  await client.cache.recordCells(cells);

  // Wired here as create-keyway.ts wires it (createKeyWay itself needs the WASM node and runs in no test): every
  // sweep takes its turn in the node key's queue and is told whether the run of the node it was queued in is still
  // going; stopTimers ends the run and waits for the queue; a start begins a new run.
  const sends = trackNodeKeySends(client);
  const log: string[] = [];
  let live: () => boolean = () => false;
  let running = false;
  const sweep = (name: string) => {
    const mine = live;
    return sends.exclusive(async () => { log.push(`${name}: ${await sweepSettlement(client, key, to, 0n, { live: mine }) ? "sent" : "nothing sent"}`); });
  };
  const lifecycle = createNodeLifecycle({
    node: { get isRunning() { return running; }, async start() { running = true; return "info"; }, async stop() { running = false; }, async nodeInfo() { return "info"; } },
    async claim() {}, openBridge() {}, async closeBridge() {},
    afterStart: () => { live = sends.lifetime(); },
    stopTimers: () => sends.stop(),
    async release() { log.push("device let go"); },
    overtaken: () => new Error("overtaken"),
  });
  await lifecycle.start();
  const first = sweep("the sweep in progress");
  await atWork;
  const second = sweep("the sweep queued behind it");
  const stopping = lifecycle.stop();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(log, [], "the device is not let go while a sweep is at work");
  answer();
  await stopping;
  await Promise.all([first, second]);
  assert.deepEqual(log, ["the sweep in progress: nothing sent", "the sweep queued behind it: nothing sent", "device let go"]);
  assert.equal(sent.length, 0, "a sweep of a run that has stopped sends nothing");

  // A start is a new run: its sweep sends.
  slow = false;
  await lifecycle.start();
  await sweep("the next run's sweep");
  assert.equal(log.at(-1), "the next run's sweep: sent");
  assert.equal(sent.length, 1);
});

test("a claim built for a node that has stopped meanwhile is not sent, and the close it saw is still reported", async () => {
  const chain = fakeChain({ byPeer: true });
  chain.setTip([101, 0, 1000]);
  let live = false;
  const stopped = await chain.settle(undefined, chain.watched, () => live);
  assert.equal(chain.sent.length, 0, "nothing is sent with the node's key once its node has stopped");
  assert.equal(stopped.txHash, undefined);
  assert.equal(stopped.closingTx, chain.commitmentTx.hash());
  assert.equal(stopped.unsettled, true, "and the claim is still due");
  assert.ok(!FINISHED_STATUSES.has(stopped.status));
  // The same pass in a run that is still going sends it.
  live = true;
  assert.equal((await chain.settle(undefined, chain.watched, () => live)).status, "claimed");
  assert.equal(chain.sent.length, 1);
});

test("a claim that can't be built because the node's key holds no fee cell says so once, naming the channel and the key, instead of the general warning", async () => {
  // The claim was mined and buried, the channel was called finished and its fee reserve returned to the user. Then
  // a reorganization deeper than FINAL_DEPTH dropped the claim: the user's share is under the commitment lock again.
  const chain = fakeChain({ byPeer: true });
  const wallet = walletOver(chain);
  chain.setTip([101, 0, 1000]);
  await wallet.pass("CLOSED", WAITING);
  chain.mine(chain.sent[0]);
  chain.bury(FINAL_DEPTH);
  assert.equal((await wallet.pass("CLOSED", WAITING)).finishedNow, true);
  assert.equal(await wallet.reserveHeld("CLOSED", WAITING), false, "the reserve is released");
  chain.drop(chain.sent[0]);
  await chain.emptyNodeKey();
  // A later start. The verdict is taken back and the watchtower has its record again (the pass that asks about
  // the verdict)...
  const later = walletOver(chain, wallet.prefix);
  await later.pass("CLOSED", WAITING);
  assert.equal((await later.stored())[0].finished, undefined);
  assert.equal(await later.watching(), true);
  // ...and the claim the next pass tries has nothing to pay its fee with. The passes after it (one a minute) find
  // the same, and say nothing more: the warning is given once, not every minute.
  let result!: PassResult;
  const said = new Map<string, string>();
  const warnings = await warningsOf(async () => {
    result = await later.pass("CLOSED", WAITING, undefined, { statuses: said });
    await later.pass("CLOSED", WAITING, undefined, { statuses: said });
    await later.pass("CLOSED", WAITING, undefined, { statuses: said });
  });
  assert.match(result.status, /^failed: The node's key \(ckt1\w+\) holds no cell to pay the claim's fee/);
  const about = warnings.filter((line) => line.includes(chain.watched.channelId));
  assert.equal(about.length, 1, `one warning about the channel, got: ${JSON.stringify(warnings)}`);
  assert.match(about[0], /the node's key \(ckt1\w+\) holds no CKB cell to pay its fee/);
  assert.match(about[0], /fee cell/);
  assert.ok(!warnings.some((line) => line.includes("could not be settled yet")), "not the general warning");
  // Once a pass has had something else to say about the channel, a fee cell that is missing again is news again.
  const again = await warningsOf(async () => {
    await later.pass("CLOSED", WAITING, undefined, { statuses: said, beforeLook: async () => { throw new Error("the RPC timed out"); } });
    await later.pass("CLOSED", WAITING, undefined, { statuses: said });
    await later.pass("CLOSED", WAITING, undefined, { statuses: said });
  });
  assert.equal(again.filter((line) => line.includes("could not be settled yet")).length, 1, JSON.stringify(again));
  assert.equal(again.filter((line) => line.includes("holds no CKB cell to pay its fee")).length, 1, `said again after another failure, once: ${JSON.stringify(again)}`);
  // The channel shows as closing and holds whatever reserve the key is given next.
  assert.equal((await later.shown("CLOSED", WAITING))[0].status, "closing");
  assert.equal(await later.reserveHeld("CLOSED", WAITING), true);

  // Any other failure of a claim keeps the general warning, with its cause.
  const other = fakeChain({ byPeer: true });
  other.setTip([101, 0, 1000]);
  const failing = walletOver(other);
  const general = await warningsOf(() => failing.pass("CLOSED", WAITING, undefined, { beforeLook: async () => { throw new Error("the RPC timed out"); } }));
  assert.ok(general.some((line) => line.includes("could not be settled yet") && line.includes("the RPC timed out")), JSON.stringify(general));
  assert.ok(!general.some((line) => line.includes("fee cell")));
});

test("without a record, a verdict is taken back as soon as the chain shows the commitment cell live again under the same closing transaction, even while the depth of the old transaction can't be asked", async () => {
  // The peer published a revoked state and was punished; an earlier SDK removed the record, the verdict rests on
  // the penalty. A reorganization then drops the penalty: the commitment cell is live again.
  const chain = fakeChain({ revoked: true, penalized: true });
  const wallet = walletOver(chain, undefined, { record: false });
  chain.bury(FINAL_DEPTH);
  assert.equal((await wallet.pass("CLOSED", WAITING)).finishedNow, true);
  assert.deepEqual(await wallet.shown("CLOSED", WAITING), []);
  chain.drop(chain.penaltyTx!);
  const later = walletOver(chain, wallet.prefix, { record: false });
  // Every request for the old transaction's depth times out, in the gate and in the pass.
  later.failBuried(true);
  assert.equal((await later.pass("CLOSED", WAITING)).finishedNow, false);
  const [stored] = await later.stored();
  assert.equal(stored.closingTx, chain.commitmentTx.hash(), "the same close");
  assert.equal(stored.finished, undefined, "the chain shows a live cell under the commitment lock: the verdict is gone");
  assert.deepEqual((await later.shown("CLOSED", WAITING)).map(({ status, canSend }) => [status, canSend]), [["closing", 0n]], "listed again, as closing");
  later.failBuried(false);
  assert.equal(await later.reserveHeld("CLOSED", WAITING), true);
});

test("a verdict with a kept record, taken back on a live commitment cell while the depth can't be asked, puts the record back, and the next pass claims with it", async () => {
  // An old-format channel (Fiber does not hand it over again): claimed, buried, agreed. The record is out of the
  // watchtower's store, its copy kept with the verdict. A reorganization then drops the claim.
  const chain = fakeChain({ byPeer: true });
  const wallet = walletOver(chain);
  chain.setTip([101, 0, 1000]);
  await wallet.pass("CLOSED", WAITING);
  const claim = chain.sent[0];
  chain.mine(claim);
  chain.bury(FINAL_DEPTH);
  assert.equal((await wallet.pass("CLOSED", WAITING)).finishedNow, true);
  assert.equal(await wallet.watching(), false);
  chain.drop(claim);
  const later = walletOver(chain, wallet.prefix);
  later.failBuried(true);
  await later.pass("CLOSED", WAITING);
  assert.equal((await later.stored())[0].finished, undefined, "the verdict is taken back on what the chain shows");
  assert.deepEqual((await later.stored())[0].record, chain.watched, "the copy stays with the closure");
  assert.equal(await later.watching(), true, "and the record is back with the watchtower in the same pass");
  assert.equal((await later.shown("CLOSED", WAITING))[0].status, "closing");
  // The next pass reads the chain with the record and claims again.
  const again = await later.pass("CLOSED", WAITING);
  assert.equal(again.status, "claimed");
  assert.equal(chain.sent.length, 2);

  // An answer that can't be read to its end decides nothing: the verdict stays for the next pass to ask about.
  const { openClosureStore, recordChainVerdict } = await closureModule();
  const closures = openClosureStore(`/wasm-test-${crypto.randomUUID()}`);
  const closure = { channelId: chain.watched.channelId, fundingOutPoint: `0x${"0b".repeat(32)}00000000`, closingTx: `0x${"0d".repeat(32)}`, seenAt: 1, finished: { status: "settled", evidence: `0x${"c1".repeat(32)}` } };
  await closures.put(closure);
  const listed = { channel_id: closure.channelId, channel_outpoint: closure.fundingOutPoint, shutdown_transaction_hash: closure.closingTx, state: { state_name: "CLOSED", state_flags: WAITING } };
  const undecided = async () => ({ closingTx: closure.closingTx as `0x${string}`, unfollowed: true as const });
  await recordChainVerdict({ channel: listed, follow: undecided, closures, isBuried: async () => { throw new Error("the RPC timed out"); } });
  assert.deepEqual(await closures.list(), [closure]);
  // Nothing left under the lock, but by another transaction than the verdict rests on: the old verdict is void,
  // and the new transaction has its own depth to reach.
  const replaced = async () => ({ closingTx: closure.closingTx as `0x${string}`, settledBy: `0x${"c2".repeat(32)}` as `0x${string}` });
  assert.equal(await recordChainVerdict({ channel: listed, follow: replaced, closures, isBuried: async () => false }), false);
  assert.equal((await closures.list())[0].finished, undefined);
  assert.equal(await recordChainVerdict({ channel: listed, follow: replaced, closures, isBuried: async () => true }), true);
  assert.deepEqual((await closures.list())[0].finished, { status: "settled", evidence: `0x${"c2".repeat(32)}` });
});

test("a first pass slower than the wait: the list comes back on time with the channel held back as pending with nothing to send, never ready, until a pass has looked at it", async () => {
  const { openClosureStore } = await closureModule();
  const { createFirstLooks, listPresented } = await import("../src/sdk/browser/first-look.ts");
  const WAIT = 150;
  /** A wallet reopened over `chain`, the node calling the channel ready; `list` is `getChannels` as create-keyway.ts builds it. */
  const reopened = (chain: ReturnType<typeof fakeChain>, record = true) => {
    const wallet = walletOver(chain, undefined, { record });
    const looks = createFirstLooks({ wait: WAIT });
    let asked = 0;
    const list = async (extraChannels: ReturnType<typeof chain.listed>[] = []) => {
      const began = Date.now();
      const channels = await listPresented({
        looks, includeClosed: false, lookNow: () => { asked++; },
        channels: async () => [chain.listed("CHANNEL_READY"), ...extraChannels].map((channel) => normalizeChannel(channel)),
        closures: () => openClosureStore(wallet.prefix).list(),
      });
      return { took: Date.now() - began, shown: channels.map(({ status, canSend, canReceive }) => [status, canSend, canReceive]) };
    };
    return { wallet, looks, list, asked: () => asked };
  };
  const HELD = [["pending", 0n, 0n]];
  const READY = [["ready", 360n * CKB, 140n * CKB]];

  // The peer closed by force while the wallet was shut. The first pass's look at the chain takes far longer than the wait.
  const closed = fakeChain({ byPeer: true });
  const a = reopened(closed);
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => { answer = resolve; });
  const firstPass = a.wallet.pass("CHANNEL_READY", undefined, undefined, { looks: a.looks, beforeLook: () => answered });
  a.looks.begin(firstPass);
  // The pass does not end until the test lets it: a list that comes back at all has stopped waiting for it.
  const first = await a.list();
  assert.ok(first.took >= WAIT - 20, `the list gives the pass its ${WAIT} ms first: took ${first.took} ms`);
  assert.deepEqual(first.shown, HELD, "not ready, and nothing to send");
  assert.equal(a.asked(), 1, "and a pass is asked for");
  // The wait is counted from the start, not from each list: a later one has nothing left to wait for.
  const stillWaiting = Symbol("waiting");
  assert.notEqual(await Promise.race([a.looks.settled(), new Promise((resolve) => setImmediate(() => setImmediate(() => resolve(stillWaiting))))]), stillWaiting);
  assert.deepEqual((await a.list()).shown, HELD);
  answer();
  await firstPass;
  assert.deepEqual((await a.list()).shown, [["closing", 0n, 0n]], "the pass found the force close");

  // An open channel, same slow pass: held back until the pass has seen its funding cell live, then ready.
  const open = fakeChain();
  open.reopen();
  const b = reopened(open);
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const slowPass = b.wallet.pass("CHANNEL_READY", undefined, undefined, { looks: b.looks, beforeLook: () => released });
  b.looks.begin(slowPass);
  assert.deepEqual((await b.list()).shown, HELD);
  release();
  await slowPass;
  const after = await b.list();
  assert.deepEqual(after.shown, READY);
  assert.equal(b.asked(), 1, "nothing is held back any more: no further pass is asked for");

  // A first pass that fails before it has seen anything of the channel (the RPC is down) leaves it held back,
  // however long ago the start was; the pass that gets through releases it.
  const c = reopened(open);
  const failed = c.wallet.pass("CHANNEL_READY", undefined, undefined, { looks: c.looks, beforeLook: async () => { throw new Error("the RPC timed out"); } });
  c.looks.begin(failed);
  await failed;
  assert.deepEqual((await c.list()).shown, HELD);
  await new Promise((resolve) => setTimeout(resolve, WAIT + 30));
  assert.deepEqual((await c.list()).shown, HELD, "the wait running out doesn't make it ready");
  await c.wallet.pass("CHANNEL_READY", undefined, undefined, { looks: c.looks });
  assert.deepEqual((await c.list()).shown, READY);
  // A channel opened during this run was not there when the first pass listed the node's channels: it can't have
  // been closed behind the wallet's back, and is not held back.
  const opened = { ...open.listed("CHANNEL_READY"), channel_id: `0x${"0e".repeat(32)}` } as ReturnType<typeof open.listed>;
  assert.deepEqual((await c.list([opened])).shown, [...READY, ...READY]);
  // A restart of the node starts over: what an earlier run saw says nothing about the time in between.
  c.looks.begin(new Promise(() => undefined));
  assert.deepEqual((await c.list([opened])).shown, [...HELD, ...HELD]);

  // A channel without a watchtower record is looked at on the chain alone, and held back the same way.
  const d = reopened(open, false);
  d.looks.begin(Promise.resolve());
  assert.deepEqual((await d.list()).shown, HELD);
  await d.wallet.pass("CHANNEL_READY", undefined, undefined, { looks: d.looks });
  assert.deepEqual((await d.list()).shown, READY);
});

test("a list that holds a channel back while a pass is running asks for one more pass behind it, which runs only if the channel is still waiting", async () => {
  const { createFirstLooks, lookAgain } = await import("../src/sdk/browser/first-look.ts");
  const looks = createFirstLooks({ wait: 0 });
  looks.begin(Promise.resolve());
  const id = `0x${"0a".repeat(32)}`;
  const other = `0x${"0b".repeat(32)}`;
  // The wallet's passes, one at a time: `end` ends the one running.
  let running: Promise<void> | undefined;
  let end!: () => void;
  let passes = 0;
  const pass = () => running ?? (passes++, running = new Promise<void>((resolve) => { end = () => { running = undefined; resolve(); }; }));
  const settle = async () => { for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve)); };
  const ask = lookAgain({ looks, running: () => running, pass });

  // No pass is running: one is started at once.
  ask([id]);
  assert.equal(passes, 1);
  // That pass had the node's channel list before the channel could be looked at. Lists keep asking while it
  // runs: nothing more starts yet, and however many ask, one pass is queued.
  ask([id]);
  ask([other]);
  ask([id]);
  assert.equal(passes, 1);
  // The pass ends without having looked at the channel: the queued one runs, without waiting for the next minute.
  end();
  await settle();
  assert.equal(passes, 2, "one more pass, and only one");
  // Asked again during it; this pass looks at both channels. Nothing is waiting when it ends: no third pass.
  ask([id]);
  looks.seenOpen(id);
  looks.seenOpen(other);
  end();
  await settle();
  assert.equal(passes, 2, "a pass that looked at the channels is not followed by another");
  // A channel asked for by a later list than the first is not forgotten.
  const third = `0x${"0c".repeat(32)}`;
  ask([id]);
  assert.equal(passes, 3);
  ask([third]);
  end();
  await settle();
  assert.equal(passes, 4, "the channel a later list held back still waits");
});

// From the review of this round's own changes.

test("a failed depth request takes nothing back while the chain still shows what the verdict was read from: the peer's remainder live under the lock is no contradiction", async () => {
  // Claimed, buried, agreed: the verdict "the user's share is already claimed" rests on the claim, whose successor
  // cell (the peer's part) stays live under the commitment lock. The record is out of the watchtower's store.
  const chain = fakeChain({ byPeer: true });
  const wallet = walletOver(chain);
  chain.setTip([101, 0, 1000]);
  await wallet.pass("CLOSED", WAITING);
  const claim = chain.sent[0];
  chain.mine(claim);
  chain.bury(FINAL_DEPTH);
  assert.equal((await wallet.pass("CLOSED", WAITING)).finishedNow, true);
  const verdict = { status: "the user's share is already claimed", evidence: claim.hash() };
  assert.deepEqual((await wallet.stored())[0].finished, verdict);
  // A later start, and every request for a transaction's depth times out. Nothing on the chain has changed.
  const later = walletOver(chain, wallet.prefix);
  later.failBuried(true);
  for (let pass = 0; pass < 2; pass++) {
    assert.equal((await later.pass("CLOSED", WAITING)).finishedNow, false);
    assert.deepEqual((await later.stored())[0].finished, verdict, "the verdict stands");
    assert.equal(await later.watching(), false, "and the record stays where it was, with the closure");
    assert.deepEqual(await later.shown("CLOSED", WAITING), [], "the channel does not come back into the list");
  }
  assert.equal(chain.sent.length, 1, "nothing is claimed again");
  // The RPC answers again: the reserve is still not needed.
  later.failBuried(false);
  assert.equal(await later.reserveHeld("CLOSED", WAITING), false);
});

test("a kept copy of a record goes into the record the node has handed over again before a \"funding live\" answer forgets the closure", async () => {
  // Claimed, buried, agreed: the record is out of the watchtower's store, its copy kept with the verdict.
  const chain = fakeChain({ byPeer: true });
  const wallet = walletOver(chain);
  chain.setTip([101, 0, 1000]);
  await wallet.pass("CLOSED", WAITING);
  chain.mine(chain.sent[0]);
  chain.bury(FINAL_DEPTH);
  assert.equal((await wallet.pass("CLOSED", WAITING)).finishedNow, true);
  assert.ok(chain.watched.remoteSettlement, "the kept copy has the peer's settlement data");
  // A later start. The node hands the channel over again, so far with its registration only (nothing of the
  // peer's); the depth request times out; and the funding cell is reported live (a stale answer).
  const later = walletOver(chain, wallet.prefix);
  const { remoteSettlement: _peer, ...registered } = chain.watched;
  await later.reregister(registered as WatchedChannel);
  later.failBuried(true);
  chain.reopen();
  assert.equal((await later.pass("CLOSED", WAITING)).status, "open");
  // "Open" forgets the closure, as it must if the close was really undone. What the copy held is not lost with it.
  assert.deepEqual(await later.stored(), []);
  assert.deepEqual((await later.record())?.remoteSettlement, chain.watched.remoteSettlement, "the record the watchtower holds was completed from the copy first");
  // The answer was stale: the next pass finds the close again and, with the completed record, the same verdict.
  later.failBuried(false);
  chain.respend();
  const again = await later.pass("CLOSED", WAITING);
  assert.equal(again.status, "the user's share is already claimed");
  assert.equal(again.finishedNow, true);
});

test("a transaction is buried only if it is still in the same block after the tip was read", async () => {
  const { isBuried } = await import("../src/sdk/browser/watchtower-settle.ts");
  const txHash = `0x${"e1".repeat(32)}`;
  const tx = ccc.Transaction.from({ outputs: [], outputsData: [] });
  const [first, other] = [`0x${"b1".repeat(32)}`, `0x${"b2".repeat(32)}`];
  /** A node that answers each read of the transaction with the next of `answers` (the last one from then on). */
  const node = (answers: Array<{ status: string; blockHash?: string; blockNumber?: bigint } | undefined>, tip: bigint) => {
    let read = 0;
    const client = new ccc.ClientPublicTestnet({ url: "http://127.0.0.1:9/" });
    Object.assign(client, {
      getTransactionNoCache: async () => { const answer = answers[Math.min(read++, answers.length - 1)]; return answer && { transaction: tx, ...answer }; },
      getTip: async () => tip,
    });
    return client;
  };
  const inFirst = { status: "committed", blockHash: first, blockNumber: 100n };
  assert.equal(await isBuried(node([inFirst], 124n), txHash), true, "the same block before and after the tip was read");
  assert.equal(await isBuried(node([inFirst], 123n), txHash), false);
  // Between the two reads a reorganization moved the transaction to another block, or dropped it: the depth was
  // counted against a chain it is no longer on.
  assert.equal(await isBuried(node([inFirst, { status: "committed", blockHash: other, blockNumber: 123n }], 124n), txHash), false);
  assert.equal(await isBuried(node([inFirst, { status: "pending" }], 124n), txHash), false);
  assert.equal(await isBuried(node([inFirst, undefined], 124n), txHash), false);
});
