import * as ccc from "@ckb-ccc/core";

type FiberScript = { code_hash: string; hash_type: string; args: string };

/** What the app asked Fiber to open: its funding_amount (CKB, or the token for a token channel). */
export type FundingRequest = {
  fundingAmount: bigint;
  udtTypeScript?: FiberScript | null;
  /** The account's shutdown script, which sets the CKB a token channel reserves. */
  shutdownScript?: FiberScript | null;
};

const CKB = 100_000_000n;
/** Fiber's DEFAULT_MIN_SHUTDOWN_FEE (fiber-lib v0.9.1 fiber/config.rs). */
const MIN_SHUTDOWN_FEE = CKB;

/**
 * The commitment lock's args in the longest form Fiber uses: 58 bytes for a channel with the feature byte (every
 * channel Fiber 0.10.1 opens with a peer that supports it), 57 for an older channel.
 */
const COMMITMENT_LOCK_ARGS = 58;

/**
 * The most CKB Fiber reserves on one side of a token channel, as fiber-lib v0.10.1 `reserved_capacity` works it
 * out: the occupied capacity of a cell under the shutdown lock (with args at least as long as the commitment
 * lock's) with the token's type and 16 bytes of data, plus the minimum shutdown fee. A channel without the feature
 * byte reserves 1 CKB less.
 */
export function tokenChannelReservedCkb(udtTypeScript: FiberScript, shutdownScript?: FiberScript | null): bigint {
  const lockArgs = Math.max(COMMITMENT_LOCK_ARGS, shutdownScript ? ccc.bytesFrom(shutdownScript.args).length : 0);
  const bytes = 8 + (32 + 1 + lockArgs) + (32 + 1 + ccc.bytesFrom(udtTypeScript.args).length) + 16;
  return BigInt(bytes) * CKB + MIN_SHUTDOWN_FEE;
}

/**
 * Refuses a funding whose share from the account is more than the app asked for, before it is shown for approval.
 * Fiber puts exactly funding_amount of CKB into a CKB channel; a token channel takes funding_amount of the token
 * and its CKB reserve. The network fee is shown apart and is not part of the amount; the fee reserve is a separate
 * transaction sent after the channel opens. Change the account gets back under a token script that could keep it
 * (one with extension scripts) is never part of what was asked for.
 */
export function refuseFundingBeyondRequest(preview: { amountCkb: string; token?: { amount: string }; heldUnderScriptsCkb?: string }, request: FundingRequest | undefined): void {
  if (!request) throw new Error("This channel funding wasn't requested through KeyWay");
  // Change put under a token script that could keep it is CKB the app never asked for.
  if (preview.heldUnderScriptsCkb !== undefined && ccc.fixedPointFrom(preview.heldUnderScriptsCkb) > 0n) {
    throw new Error("The channel funding puts more of the account's CKB under the token's script than was requested");
  }
  const amount = ccc.fixedPointFrom(preview.amountCkb);
  if (!request.udtTypeScript) {
    if (preview.token || amount > request.fundingAmount) throw new Error("The channel funding takes more from the account than was requested");
    return;
  }
  if (!preview.token || BigInt(preview.token.amount) > request.fundingAmount) {
    throw new Error("The channel funding takes more of the token than was requested");
  }
  if (amount > tokenChannelReservedCkb(request.udtTypeScript, request.shutdownScript)) {
    throw new Error("The channel funding takes more CKB than a token channel reserves");
  }
}

/** The open a funding preview belongs to: what was requested, with which peer, and whether a fee reserve follows. */
export type ChannelOpening = {
  peer?: string;
  withReserve: boolean;
  /** The CKB the reserve sends when `withReserve`: more for a token channel's than for a CKB channel's. */
  reserve?: bigint;
  /** The token of the channel being opened, known from the start of the open. */
  token?: FiberScript;
  request?: FundingRequest;
  /** The caller's progress callback, told when the preview is shown and once it is approved. */
  progress?: (stage: "confirming" | "signing") => void;
};

/**
 * For a token channel's open, works out the fee reserve at the moment the funding is shown for approval. A hosted
 * node's key is swept by the server, which keeps a token channel's larger reserve only once the node lists the
 * channel; by the time a funding is shown it does, so what `shortfall` reads then can no longer be swept away
 * before the channel opens. A CKB channel's open is left as it was decided.
 */
export async function decideTokenReserve(opening: ChannelOpening | undefined, shortfall: (token: FiberScript) => Promise<bigint>): Promise<void> {
  if (!opening?.token) return;
  opening.reserve = await shortfall(opening.token);
  opening.withReserve = opening.reserve > 0n;
}

/**
 * Runs one channel open at a time. A funding preview is checked against, and shown with, the open in progress, so
 * two opens that overlapped would have checked one channel's funding against the other's request and shown it with
 * the other's peer. Each open waits for the one before it, and the slot is empty between opens, so a preview that
 * arrives outside any open is refused.
 */
export function createChannelOpenings() {
  let tail: Promise<void> = Promise.resolve();
  let current: ChannelOpening | undefined;
  return {
    /** The open in progress, if any. */
    current: () => current,
    async run<T>(work: (opening: ChannelOpening) => Promise<T>): Promise<T> {
      const previous = tail;
      let finished!: () => void;
      tail = new Promise((resolve) => { finished = resolve; });
      await previous;
      const opening: ChannelOpening = { withReserve: false };
      current = opening;
      try {
        return await work(opening);
      } finally {
        current = undefined;
        finished();
      }
    },
  };
}
