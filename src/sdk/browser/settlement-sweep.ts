import * as ccc from "@ckb-ccc/core";
import { hasPlainTokenArgs, isXudtCompatible } from "./tokens";

const RUSD_CONTRACT_TYPE_ID_ARGS = "0x97d30b723c0b2c66e9cb8d4d0df4ab5d7222cbb00d4a9a2055ce2e5d7f0d8b0f";

/**
 * Fiber 0.9.1's watchtower claims a force-closed channel's funds only if the node's own key holds a plain
 * CKB cell to pay the fee (`watchtower/actor.rs`); without one, the user's share stays locked. So the user
 * keeps one small cell of their own CKB on their node's key while any channel might need settling, and gets
 * it back once every channel is fully closed.
 */
export const FEE_RESERVE = 62n * 100_000_000n;
/** The smallest plain CKB cell (61 CKB of occupied capacity). */
export const MIN_PLAIN_CELL = 61n * 100_000_000n;
/**
 * A claim on a force-closed token channel pays its tokens into a token cell on the node's key (a secp256k1 lock):
 * what that cell occupies, 142 CKB for a token whose type args are 32 bytes (RUSD) and 146 CKB for the 36-byte
 * form. Fiber's watchtower (hosted nodes) takes that cell's capacity from the key's plain CKB, beside a 61 CKB
 * change cell and the fee (`watchtower/actor.rs` `build_settlement_tx`, the token branch); the in-page watchtower
 * needs it from there for a payment in flight (watchtower-settle.ts).
 */
export function tokenClaimCell(type: { args: ccc.HexLike }): bigint {
  return ccc.fixedPointFrom(8 + (32 + 1 + 20) + (32 + 1 + ccc.bytesFrom(type.args).length) + 16);
}
/** The fee reserve while a channel in this token is open: FEE_RESERVE and the token cell a claim pays into. */
export function tokenFeeReserve(type: { args: ccc.HexLike }): bigint {
  return FEE_RESERVE + tokenClaimCell(type);
}
/** `tokenClaimCell` and `tokenFeeReserve` for a token whose type args are 32 bytes, such as RUSD. */
export const TOKEN_CLAIM_CELL = 142n * 100_000_000n;
export const TOKEN_FEE_RESERVE = FEE_RESERVE + TOKEN_CLAIM_CELL;

type ChannelState = { channel_id?: unknown; channel_outpoint?: unknown; shutdown_transaction_hash?: unknown; state: { state_name: string; state_flags?: unknown } };
/**
 * A channel the in-page watchtower has established as finished on-chain (channel-closures.ts): on which funding
 * cell, and after which commitment transaction spent it.
 */
export type FinishedOnChain = { channelId: string; fundingOutPoint: string; closingTx: string; finished?: unknown };

/** A channel ID or transaction hash as a key: 32 bytes of lower-case hex, or undefined for anything else. */
export function channelKey(value: unknown): string | undefined {
  return typeof value === "string" && /^0x[0-9a-f]{64}$/i.test(value) ? value.toLowerCase() : undefined;
}
/** The transaction the node says closed the channel (`shutdown_transaction_hash`), once it reports the channel closed. */
export function closedBy(channel: ChannelState): string | undefined {
  return isClosed(channel.state) ? channelKey(channel.shutdown_transaction_hash) : undefined;
}
/** A funding cell as Fiber names it in `channel_outpoint` (a serialized out point, 36 bytes of hex), as a key. */
export function outPointKey(value: unknown): string | undefined {
  return typeof value === "string" && /^0x[0-9a-f]{72}$/i.test(value) ? value.toLowerCase() : undefined;
}

/** A channel's state flags, which Fiber sends as one string such as "UNCOOPERATIVE_LOCAL|WAITING_ONCHAIN_SETTLEMENT". */
function stateFlags(flags: unknown): Set<string> {
  return new Set(JSON.stringify(flags ?? "").match(/\b[A-Z][A-Z0-9_]*\b/g) ?? []);
}

/**
 * True once a channel is closed and not waiting for its on-chain settlement. Fiber 0.9.1 reports a force close as
 * UNCOOPERATIVE_LOCAL|WAITING_ONCHAIN_SETTLEMENT (or _REMOTE) and drops WAITING_ONCHAIN_SETTLEMENT once it has
 * settled. Flags are read as whole names. The hosted node server (managed-host/index.mjs) keeps its own copy; a
 * test holds the two equal.
 */
export function channelFinished({ state }: ChannelState): boolean {
  if (!isClosed(state)) return false;
  return !stateFlags(state.state_flags).has("WAITING_ONCHAIN_SETTLEMENT");
}

const isClosed = (state: ChannelState["state"]) => String(state?.state_name).replaceAll("_", "").toLowerCase() === "closed";

/**
 * True for a channel the node reports closed but still waiting for its on-chain settlement: a force close, by
 * either side, whose funds may still be under the commitment lock.
 */
export function waitingOnChain(channel: ChannelState): boolean {
  return isClosed(channel.state) && !channelFinished(channel);
}

/**
 * True while any channel is open, closing, or closed but not yet settled on-chain.
 *
 * Fiber 0.10.1's browser node never drops WAITING_ONCHAIN_SETTLEMENT from a force-closed channel (it waits for a
 * settlement record its build can't write), so for a channel the node itself reports closed, the in-page
 * watchtower's verdict that nothing is left to claim (`finishedOnChain`) counts as settled. Both must agree, about
 * the same funding cell and the same closing transaction: a channel the node still calls open keeps the reserve
 * whatever the verdict says, so does one the node saw closed by another transaction than the verdict followed,
 * and so does a force-closed channel without a verdict, whose claim the reserve pays for.
 */
export function needsFeeReserve(channels: ChannelState[], finishedOnChain: readonly FinishedOnChain[] = []): boolean {
  return channels.some((channel) => stillNeedsReserve(channel, finishedOnChain));
}

/** A channel that isn't finished, by the node's word or by the watchtower's verdict for this very close. */
function stillNeedsReserve(channel: ChannelState, finishedOnChain: readonly FinishedOnChain[]): boolean {
  if (channelFinished(channel)) return false;
  const id = channelKey(channel.channel_id);
  const outPoint = outPointKey(channel.channel_outpoint);
  const closing = closedBy(channel);
  return !(id !== undefined && outPoint !== undefined && closing !== undefined
    && finishedOnChain.some((item) => Boolean(item.finished) && item.channelId === id && item.fundingOutPoint === outPoint && item.closingTx === closing));
}

/**
 * The reserve a sweep leaves on the key while one is needed: the plain one, or, while any channel that isn't
 * finished is a token channel, the largest of those channels' token reserves. Finished is judged as
 * `needsFeeReserve` judges it, so a force-closed token channel the watchtower found settled no longer counts.
 */
export function feeReserveFor(channels: Array<ChannelState & { funding_udt_type_script?: unknown }>, finishedOnChain: readonly FinishedOnChain[] = []): bigint {
  let reserve = FEE_RESERVE;
  for (const channel of channels) {
    const type = channel.funding_udt_type_script as { args?: unknown } | null | undefined;
    if (!type || !stillNeedsReserve(channel, finishedOnChain)) continue;
    // A script that can't be read is counted at the longest args a movable token has.
    const args = typeof type.args === "string" && /^0x([0-9a-f]{2})*$/i.test(type.args) ? type.args : `0x${"00".repeat(36)}`;
    reserve = ccc.numMax(reserve, tokenFeeReserve({ args }));
  }
  return reserve;
}

/**
 * How a sweep splits the key's plain CKB: the reserve stays, the rest goes to the user. Undefined when there's
 * nothing to move beyond the reserve. With a reserve to keep and less than it on the key, all of it stays: what is
 * there is what is left of the reserve, and `reserve` comes back smaller than was asked for.
 */
export function planSweep(plainTotal: bigint, tokenCells: number, keepReserve: bigint): { toUser: bigint; reserve: bigint } | undefined {
  let reserve = keepReserve > 0n ? (plainTotal >= keepReserve ? keepReserve : plainTotal) : 0n;
  let toUser = plainTotal - reserve;
  // Too little for a cell of its own: it stays with the reserve.
  if (reserve > 0n && toUser < MIN_PLAIN_CELL + SWEEP_FEE_MARGIN) { reserve += toUser; toUser = 0n; }
  if (tokenCells === 0 && toUser === 0n) return undefined;
  return { toUser, reserve };
}

/** The cells one sweep spends at most: the key's plain cells first, then token cells in the room that is left. */
const MAX_CELLS = 50;
const SWEEP_FEE_MARGIN = 1_000_000n;

/**
 * Stopgap until Fiber pays force-closed channels to their close address: moves everything at a node's
 * settlement key to the user's own address, keeping tokens as they are, with the fee taken from the CKB.
 * `keepReserve` CKB stays on the key as the watchtower's fee reserve (see FEE_RESERVE); pass 0n once
 * every channel is settled to return it too. Cells with a type script it can't move safely are left where
 * they are, and so are token cells the plain CKB can't bring up to the destination lock's minimum. Returns the
 * transaction hash, or undefined when there is nothing to sweep.
 *
 * While a reserve is to be kept, only the plain CKB beyond it is spent on anything: token top-ups, the fee, the
 * user's output. A token cell that can't be topped up from that waits on the key, a sweep whose fee nothing but
 * the reserve could pay isn't sent, and plain CKB that adds up to less than the reserve isn't touched. So the
 * output kept on the key is never smaller than `keepReserve`, whatever else sits on the key (anyone can send a
 * cell there).
 *
 * `returnableReserve`: a reserve smaller than the destination's smallest cell (62 CKB against the 95 CKB of a
 * recovery account's Omnilock) could never be returned on its own. With this set, a sweep that keeps the reserve
 * keeps that smallest cell's worth instead whenever the key holds enough, so the reserve can leave later.
 *
 * The key's plain cells and its token cells are asked for separately, so neither kind can crowd the other out of a
 * sweep, however many cells sit on the key: plain cells are always found (up to MAX_CELLS of them go into one
 * sweep), and the token cells of one sweep are chosen among every movable one on the key (cells with a type script
 * the sweep doesn't move are passed over), so a token cell that is put off for now takes no other cell's place.
 *
 * A key with more cells than one sweep spends is emptied over several, and the CKB must last until the last of
 * them: a token cell can need a top-up, and at its minimum it can't pay a fee. So while token cells that the CKB
 * could move are still waiting for room, a sweep pays no plain CKB to the user: what isn't spent on top-ups stays
 * on the key, with the reserve or as one cell of its own, and leaves with the sweep that leaves no such token cell
 * behind. (Less than a cell's minimum and a fee can't be kept as a cell, and goes on as it would have.)
 *
 * `live`: asked right before the transaction is sent. When it answers false (the node this sweep was started for
 * has been stopped since, create-keyway.ts), nothing is sent.
 */
export async function sweepSettlement(client: ccc.Client, settlementKey: ccc.HexLike, destination: ccc.ScriptLike, keepReserve = 0n, options: { returnableReserve?: boolean; live?: () => boolean } = {}): Promise<string | undefined> {
  const signer = new ccc.SignerCkbPrivateKey(client, settlementKey);
  const from = (await signer.getRecommendedAddressObj()).script;
  const to = ccc.Script.from(destination);
  if (from.eq(to)) return undefined;

  const xudt = await client.getKnownScript(ccc.KnownScript.XUdt);
  const movable = (type: ccc.Script | undefined) => !type
    || (((type.codeHash === xudt.codeHash && type.hashType === xudt.hashType) || isXudtCompatible(type)) && hasPlainTokenArgs(type));
  const underKey = { script: from, scriptType: "lock" as const, scriptSearchMode: "exact" as const, withData: true };
  // Plain cells: asked for by the indexer's own filter (no type script), so they are found whatever else is listed
  // before them. Anyone can send a cell to the key, and a sweep that read one list of everything would, behind
  // enough cells it can't move yet, never see the CKB that could move them, nor the reserve it is there to return.
  const allPlain: ccc.Cell[] = [];
  for await (const cell of client.findCells({ ...underKey, filter: { scriptLenRange: [0, 1] } }, undefined, MAX_CELLS)) {
    if (cell.cellOutput.type) continue;
    allPlain.push(cell);
    if (allPlain.length >= MAX_CELLS) break;
  }
  // Token cells: every movable one on the key is a candidate, and all of them are read. Anyone can send cells to
  // the key, and a search that stopped after so many cells, of whatever kind, would stop at the same place every
  // time, before the token cells listed behind them; and what a sweep may pay out depends on whether any token cell
  // is still waiting (below), which it can only know of the cells it has read.
  const tokenCells: ccc.Cell[] = [];
  for await (const cell of client.findCells({ ...underKey, filter: { scriptLenRange: [1, 0xffff_ffff] } }, undefined, 100)) {
    if (cell.cellOutput.type && movable(cell.cellOutput.type)) tokenCells.push(cell);
  }
  if (allPlain.length === 0 && tokenCells.length === 0) return undefined;

  // Token cells move as they are, each at least at what it occupies under the destination's lock (an Omnilock
  // needs 176 CKB for a standard xUDT cell where secp256k1 needs 142); the difference comes out of the plain CKB
  // that isn't the reserve. Token cells that can't be topped up from that stay on the key for a later sweep. Plain
  // CKB is pooled: the reserve stays on the key, the rest goes to the user.
  const keeping = keepReserve > 0n;
  const allPlainTotal = allPlain.reduce((total, cell) => total + cell.cellOutput.capacity, 0n);
  // Less than the reserve on the key: it is what is left of the reserve, and no part of it moves or pays for anything.
  const short = keeping && allPlainTotal < keepReserve;
  const plainCells = short ? [] : allPlain;
  const plainTotal = short ? 0n : allPlainTotal;
  const spendable = keeping ? plainTotal - (short ? 0n : keepReserve) : plainTotal;
  const sized = tokenCells.map((cell) => {
    const output = ccc.CellOutput.from({ lock: to, type: cell.cellOutput.type, capacity: 0n });
    const minimum = ccc.fixedPointFrom(output.occupiedSize + ccc.bytesFrom(cell.outputData).length);
    output.capacity = ccc.numMax(cell.cellOutput.capacity, minimum);
    return { cell, output, minimum, extra: output.capacity - cell.cellOutput.capacity };
  }).sort((a, b) => a.extra < b.extra ? -1 : a.extra > b.extra ? 1 : 0);
  let budget = 0n;
  // The token cells of this sweep: those the CKB beyond the reserve can top up, the smallest top-ups first, as many
  // as fit beside the plain cells. One that is put off (too dear for now, or beyond the room) is simply not among
  // them: the next sweep chooses again.
  const fundable = sized.filter(({ extra: needed }) => {
    if (budget + needed > spendable) return false;
    budget += needed;
    return true;
  });
  const affordable = fundable.slice(0, MAX_CELLS - plainCells.length);
  // Token cells the CKB could top up, but for which this sweep has no room, move with a later sweep, and that one
  // needs CKB for their top-ups and its fee. Until none is waiting, no plain CKB is paid out.
  const waiting = fundable.length > affordable.length;
  // Too little for a plain cell of its own at the destination (95 CKB at an Omnilock): it joins the reserve, or
  // rides in the first token cell, or waits for a later sweep.
  const minimumPlain = ccc.fixedPointFrom(ccc.CellOutput.from({ lock: to, capacity: 0n }).occupiedSize);
  const returnable = minimumPlain + SWEEP_FEE_MARGIN;

  // The fee comes out of the user's CKB; else out of what the kept output holds beyond the reserve; else out of a
  // token cell's capacity beyond what it occupies. Never out of the reserve, and never out of capacity a cell needs
  // to exist. When every CKB beyond the reserve went into top-ups and nothing can pay, the token cell that needs
  // the largest top-up is left for a later sweep and the rest is tried again; with nothing left to try, the sweep waits.
  for (let count = affordable.length; count >= 0; count--) {
    const tokens = affordable.slice(0, count).map(({ cell, output, minimum, extra }) => ({ cell, minimum, extra, output: output.clone() }));
    const extra = tokens.reduce((total, token) => total + token.extra, 0n);
    const rest = plainTotal - extra;
    // The reserve is kept at a returnable size only when that doesn't hold back a payout: if what would go to the
    // user beyond it is too little for a cell at the destination, while beyond the plain reserve it is enough, the
    // user is paid and the reserve stays as it is.
    const wantsReturnable = options.returnableReserve && keeping && !short && keepReserve < returnable && rest >= returnable;
    const beyondReturnable = rest - returnable;
    const holdsBack = wantsReturnable && beyondReturnable < minimumPlain + SWEEP_FEE_MARGIN && rest - keepReserve >= minimumPlain + SWEEP_FEE_MARGIN;
    const keep = wantsReturnable && !holdsBack ? returnable : (short ? 0n : keepReserve);
    const plan = planSweep(rest, tokens.length, keep);
    if (!plan) continue;
    let { toUser, reserve } = plan;
    // Token cells are waiting for room: what would go to the user stays on the key for them, on top of a reserve
    // that stays anyway, else as a cell of its own, which takes a cell's minimum and what a fee can be paid from
    // (less than that can't be kept as a cell, and goes on as it would have).
    let held = false;
    if (waiting && toUser > 0n && (reserve > 0n || toUser >= MIN_PLAIN_CELL + SWEEP_FEE_MARGIN)) {
      reserve += toUser;
      toUser = 0n;
      held = true;
    }
    if (toUser > 0n && toUser < minimumPlain + SWEEP_FEE_MARGIN) {
      if (reserve > 0n) reserve += toUser;
      else if (tokens.length > 0) tokens[0].output.capacity += toUser;
      else continue;
      toUser = 0n;
    }
    // Nothing leaves the key: no transaction that only turns the key's cells into one of its own, at a fee. Except
    // when token cells wait for room that the key's plain cells take up: then turning those into one makes the room.
    if (toUser === 0n && tokens.length === 0 && !(held && plainCells.length > 1)) continue;
    const plainOutputs = [
      ...(toUser > 0n ? [{ lock: to, capacity: toUser }] : []),
      ...(reserve > 0n ? [{ lock: from, capacity: reserve }] : []),
    ];
    const tx = ccc.Transaction.from({
      inputs: [...plainCells, ...tokens.map(({ cell }) => cell)].map((cell) => ({ previousOutput: cell.outPoint })),
      outputs: [...tokens.map(({ output }) => output), ...plainOutputs],
      outputsData: [...tokens.map(({ cell }) => cell.outputData), ...plainOutputs.map(() => "0x")],
    });
    const userIndex = toUser > 0n ? tokens.length : undefined;
    const reserveIndex = reserve > 0n ? tokens.length + (toUser > 0n ? 1 : 0) : undefined;
    // What stays on the key is a cell there, whether or not a reserve is kept in it.
    const floor = (index: number) => index === reserveIndex ? ccc.numMax(keep, MIN_PLAIN_CELL) : index === userIndex ? minimumPlain : tokens[index].minimum;
    const spare = (index: number) => tx.outputs[index].capacity - floor(index);
    const payer = [userIndex, reserveIndex, ...tokens.map((_token, index) => index).sort((x, y) => spare(x) > spare(y) ? -1 : spare(x) < spare(y) ? 1 : 0)]
      .find((index): index is number => index !== undefined && spare(index) >= SWEEP_FEE_MARGIN);
    if (payer === undefined) continue;
    await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.Secp256k1Blake160);
    await addTokenCellDeps(client, tx, tokens.map(({ cell }) => cell));
    // Every cell that may be spent is already an input: the fee must not draw in another of the key's cells.
    await tx.completeFeeChangeToOutput(signer, payer, undefined, undefined, { shouldAddInputs: false });
    // Whatever the fee rate turned out to be: the payer still holds what it must, and the reserve is whole.
    if (tx.outputs[payer].capacity < floor(payer)) return undefined;
    if (reserveIndex !== undefined && tx.outputs[reserveIndex].capacity < keep) return undefined;
    // Signed first, so that nothing but the send itself comes after the last question: has the node this sweep was
    // started for stopped meanwhile? Then whoever holds the device now decides about the key.
    const signed = await signer.signTransaction(tx);
    if (options.live && !options.live()) return undefined;
    return client.sendTransaction(signed);
  }
  return undefined;
}

const TYPE_ID_CODE_HASH = "0x00000000000000000000000000000000000000000000000000545950455f4944";

/**
 * Whether KeyWay can build transactions that move this token: CCC's xUDT deployment or RUSD's own, with plain args
 * (see `hasPlainTokenArgs`). These are the tokens `addTokenCellDeps` knows the contract cell of.
 */
export async function isMovableToken(client: ccc.Client, type: ccc.ScriptLike): Promise<boolean> {
  const script = ccc.Script.from(type);
  if (!hasPlainTokenArgs(script)) return false;
  if (isXudtCompatible(script)) return true;
  const xudt = await client.getKnownScript(ccc.KnownScript.XUdt);
  return script.codeHash === xudt.codeHash && script.hashType === xudt.hashType;
}

/** A token cell's amount: the first 16 bytes of its data, little-endian. Undefined when the data is shorter. */
export function tokenAmountOf(data: ccc.HexLike): bigint | undefined {
  const bytes = ccc.bytesFrom(data);
  return bytes.length < 16 ? undefined : ccc.numFromBytes(bytes.slice(0, 16));
}

/** Cell deps for moving xUDT cells: CCC's xUDT deployment, and the RUSD contract for xUDT-compatible ones. */
export async function addTokenCellDeps(client: ccc.Client, tx: ccc.Transaction, cells: Array<{ cellOutput: { type?: ccc.Script } }>): Promise<void> {
  if (cells.some((cell) => cell.cellOutput.type && !isXudtCompatible(cell.cellOutput.type))) {
    await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.XUdt);
  }
  if (cells.some((cell) => cell.cellOutput.type && isXudtCompatible(cell.cellOutput.type))) {
    const contract = await client.findSingletonCellByType({ codeHash: TYPE_ID_CODE_HASH, hashType: "type", args: RUSD_CONTRACT_TYPE_ID_ARGS }, true);
    if (!contract) throw new Error("Could not find the token contract to move token cells");
    tx.addCellDeps({ outPoint: contract.outPoint, depType: "code" });
  }
}
