import * as ccc from "@ckb-ccc/core";
import type { KeyWayRecovery } from "./account-lock";
import type { KeyWayApiClient } from "./api-client";
import type { RequestEmailCode } from "./email-code";
import { KeyWaySigner } from "./keyway-signer";
import { FEE_RESERVE, MIN_PLAIN_CELL, tokenClaimCell, tokenFeeReserve } from "./settlement-sweep";

export { FEE_RESERVE, TOKEN_FEE_RESERVE, feeReserveFor, needsFeeReserve, tokenFeeReserve } from "./settlement-sweep";

/**
 * Whether the node's key already holds a plain cell the watchtower can use for fees.
 *
 * The indexer that lists the key's cells can lag the chain, and still list a reserve cell that a sweep has
 * returned to the user; a channel opened on its word would get no reserve. So a listed cell counts only if the node
 * itself says it is live, with the node's transaction pool taken into account: a cell that a transaction still on
 * its way spends (a sweep sent before a reload, of which this page remembers nothing) doesn't count either. A cell
 * the node doesn't have yet counts only while the transaction that creates it is on its way in (the change of this
 * page's own claim or sweep, which the client lists from its cache). Cells this page's own unconfirmed sends have
 * spent are never listed (ccc leaves them out). When the node can't be asked, the cell isn't counted: at worst a
 * second reserve is sent, which comes back with the first.
 */
export async function hasFeeReserve(client: ccc.Client, lock: ccc.ScriptLike): Promise<boolean> {
  for await (const cell of client.findCellsByLock(lock, undefined, true)) {
    if (cell.cellOutput.type || cell.outputData !== "0x" || cell.cellOutput.capacity < MIN_PLAIN_CELL) continue;
    if (await reserveCellStands(client, cell.outPoint).catch(() => false)) return true;
  }
  return false;
}

/**
 * The plain CKB standing on the node's key (counted as `hasFeeReserve` counts a cell), with the cells it is in:
 * what a token channel's claim can draw on.
 */
async function standingPlainCkb(client: ccc.Client, lock: ccc.ScriptLike): Promise<{ total: bigint; cells: Set<string> }> {
  let total = 0n;
  const cells = new Set<string>();
  for await (const cell of client.findCellsByLock(lock, undefined, true)) {
    if (cell.cellOutput.type || cell.outputData !== "0x" || cell.cellOutput.capacity < MIN_PLAIN_CELL) continue;
    if (!await reserveCellStands(client, cell.outPoint).catch(() => false)) continue;
    total += cell.cellOutput.capacity;
    cells.add(`${cell.outPoint.txHash}:${Number(cell.outPoint.index)}`);
  }
  return { total, cells };
}

async function reserveCellStands(client: ccc.Client, outPoint: ccc.OutPoint): Promise<boolean> {
  if (await client.getCellLiveNoCache(outPoint, false, true)) return true;
  const created = await client.getTransactionNoCache(outPoint.txHash);
  return created?.status === "pending" || created?.status === "proposed";
}

/**
 * Sends the fee reserve from the user's account to their node's key. The user approved it in the
 * channel-open dialog, so the signer here approves only this exact transaction. It goes through KeyWay's
 * ordinary signing, so it counts toward the user's daily email-confirmation amount like any other send.
 */
export async function sendFeeReserve(options: {
  authToken: string;
  ckbPublicKey: string;
  recovery?: KeyWayRecovery;
  api: KeyWayApiClient;
  requestEmailCode?: RequestEmailCode;
  client: ccc.Client;
  lock: ccc.ScriptLike;
  /** The CKB to send: the plain reserve unless a token channel needs more (see `tokenShortfall`). */
  amount?: bigint;
}): Promise<string> {
  let expected: string | undefined;
  const signer = new KeyWaySigner(options.authToken, options.ckbPublicKey, {
    approveCkbTransaction: (preview) => expected !== undefined && preview.transactionHash === expected,
    approveCkbMessage: () => false,
    requestEmailCode: options.requestEmailCode ?? (() => Promise.resolve(undefined)),
  }, options.client, options.api, options.recovery);
  const transaction = ccc.Transaction.from({ outputs: [{ lock: options.lock, capacity: options.amount ?? FEE_RESERVE }] });
  await transaction.completeInputsByCapacity(signer);
  await transaction.completeFeeBy(signer);
  await signer.prepareTransaction(transaction);
  expected = transaction.hash();
  return signer.sendTransaction(transaction);
}

/**
 * Whether a reserve this page sent (transaction `txHash`, the reserve at its output 0) still stands although the
 * node key's view of the chain doesn't list it yet: on its way in (pending), or committed and live but not indexed.
 * Not if a transaction on its way spends it: one of the node key's own client (the page's sweep returning it), or
 * anyone else's that the node has in its transaction pool (in hosted mode the server sweeps the key, and the page's
 * client has no mark for that). Nor if the chain doesn't know it.
 */
export async function sentReserveStands(options: { client: ccc.Client; viewer: ccc.Client; txHash: ccc.HexLike }): Promise<boolean> {
  const outPoint = ccc.OutPoint.from({ txHash: options.txHash, index: 0 });
  if (await options.viewer.cache.isUnusable(outPoint)) return false;
  const found = await options.client.getTransactionNoCache(options.txHash);
  if (found?.status === "pending" || found?.status === "proposed") return true;
  if (found?.status !== "committed") return false;
  return Boolean(await options.viewer.getCellLiveNoCache(outPoint, false, true));
}

/**
 * The fee reserve around a channel open: checked before it, sent once the funding transaction is on-chain.
 * `reserveClient`: the client that sends from the node's key, if there is one in the page. It knows which of the
 * key's cells its own unconfirmed sends (a sweep returning the reserve) have already spent; the account's client
 * would still count a reserve that is on its way out, and the new channel would open without one.
 */
export function createFeeReserve(
  options: Omit<Parameters<typeof sendFeeReserve>[0], "lock" | "amount"> & { lock: () => Promise<ccc.ScriptLike>; reserveClient?: ccc.Client },
  /** `send`: sends the reserve and returns its transaction hash. */
  deps: { send: typeof sendFeeReserve } = { send: sendFeeReserve },
) {
  /** The reserve this page last sent, until the node key's view of the chain lists it; and how much it was. */
  let sent: string | undefined;
  let sentAmount = 0n;
  return {
    /**
     * The CKB an open of a channel in this token must also send to the node's key, or 0n when the key holds
     * enough: what is missing of the token's reserve (`tokenFeeReserve`), as a cell of at least the plain reserve.
     * A key that already holds the plain reserve from a CKB channel is sent the rest. Enough is what one token
     * claim needs at the least: the token cell, a plain cell beside it, and a fee.
     */
    async tokenShortfall(type: { args: ccc.HexLike }): Promise<bigint> {
      const viewer = options.reserveClient ?? options.client;
      const { total, cells } = await standingPlainCkb(viewer, await options.lock());
      let held = total;
      // A reserve this page sent that the node key's client doesn't list yet counts too (see `needed`).
      if (sent !== undefined && cells.has(`${sent}:0`)) sent = undefined;
      else if (sent !== undefined && await sentReserveStands({ client: options.client, viewer, txHash: sent }).catch(() => false)) held += sentAmount;
      if (held >= tokenClaimCell(type) + MIN_PLAIN_CELL + 1_000_000n) return 0n;
      const missing = tokenFeeReserve(type) - held;
      return missing > FEE_RESERVE ? missing : FEE_RESERVE;
    },
    /** Whether this open must also send the reserve, because the node's key doesn't hold one yet. */
    async needed(): Promise<boolean> {
      const viewer = options.reserveClient ?? options.client;
      if (await hasFeeReserve(viewer, await options.lock())) {
        // The record of a send is dropped once its own output is listed, not because another cell stands: a
        // top-up for a token channel that isn't indexed yet must still count for the next token open.
        if (sent !== undefined && (await standingPlainCkb(viewer, await options.lock())).cells.has(`${sent}:0`)) sent = undefined;
        return false;
      }
      // The account's client sent it, so the node key's client can't know of it until it is indexed: a second
      // channel opened right after the first must not send a second reserve.
      if (sent === undefined) return true;
      return !await sentReserveStands({ client: options.client, viewer, txHash: sent }).catch(() => false);
    },
    /**
     * Waits for the funding transaction, so the reserve can't spend the same cells, then sends the reserve.
     * The channel is already open by then, so a failure doesn't fail the open: it comes back as `error`, for the
     * app to show, and the next open tries again.
     */
    async send(fundingTxHash: string | undefined, amount: bigint = FEE_RESERVE): Promise<{ txHash: string } | { error: string }> {
      try {
        if (fundingTxHash) await options.client.waitTransaction(fundingTxHash, 0, 180_000);
        const lock = await options.lock();
        for (let attempt = 0; ; attempt++) {
          try {
            sent = await deps.send({ ...options, lock, amount });
            sentAmount = amount;
            return { txHash: sent };
          } catch (error) {
            // The indexer can still list the funding transaction's inputs for a few seconds after it lands.
            if (attempt >= 3 || !/Resolve|Dead|Unknown/i.test(error instanceof Error ? error.message : "")) throw error;
            await new Promise((resolve) => setTimeout(resolve, 5_000));
          }
        }
      } catch (error) {
        console.warn("[keyway] the channel opened, but its fee reserve wasn't sent; the next channel open adds it", error);
        return { error: error instanceof Error ? error.message : "The fee reserve wasn't sent" };
      }
    },
  };
}

/** What an open adds to its result about the fee reserve: the transaction that sent it, or why it wasn't sent. */
export function feeReserveOutcome(sent: { txHash: string } | { error: string } | undefined): { feeReserveTxHash?: string; feeReserveError?: string } {
  if (!sent) return {};
  return "txHash" in sent ? { feeReserveTxHash: sent.txHash } : { feeReserveError: sent.error };
}
