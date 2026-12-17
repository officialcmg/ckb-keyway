import type { DemoActivity } from "./demo-view";
import type { Unit } from "./format";

/** What left the user's channel for one payment: the amount plus the routing fee. */
export type PaidAmount = { amount: bigint; unit: Unit };

type AmountStore = Pick<Storage, "getItem" | "setItem">;
type StoredAmount = { hash: string; amount: string; symbol: string; decimals: number };

const STORAGE_KEY = "keyway-demo:paid-amounts";
const MAX_STORED = 100;
// More decimals than any token the demo names; a stored value outside the range can't be formatted.
const MAX_DECIMALS = 38;

// Fiber's release builds report a sent payment's fee but not its amount (`routers` exists only in debug
// builds), so the demo keeps each amount in this browser when it pays.
function readStored(store: AmountStore): StoredAmount[] {
  try {
    const value: unknown = JSON.parse(store.getItem(STORAGE_KEY) ?? "[]");
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is StoredAmount => typeof item?.hash === "string" && /^\d+$/.test(item.amount) && typeof item.symbol === "string" && Number.isInteger(item.decimals) && item.decimals >= 0 && item.decimals <= MAX_DECIMALS);
  } catch {
    return [];
  }
}

export function rememberPaidAmount(store: AmountStore, hash: string, { amount, unit }: PaidAmount): void {
  const others = readStored(store).filter((item) => item.hash !== hash);
  const next = [...others, { hash, amount: amount.toString(), symbol: unit.symbol, decimals: unit.decimals }].slice(-MAX_STORED);
  // A full or blocked store must not make a payment that went through look failed.
  try { store.setItem(STORAGE_KEY, JSON.stringify(next)); } catch { /* the row shows without its amount */ }
}

/** Activity rows for the node's successful payments. One made in another browser has no known amount. */
export function paidActivity(store: AmountStore, payments: ReadonlyArray<{ payment_hash: string; status: string; created_at: string }>): DemoActivity[] {
  const amounts = new Map(readStored(store).map((item) => [item.hash, item]));
  return payments.flatMap((payment) => {
    if (payment.status !== "Success") return [];
    const known = amounts.get(payment.payment_hash);
    return [{
      id: `paid-${payment.payment_hash}`,
      kind: "paid" as const,
      ...(known ? { amount: BigInt(known.amount), unit: { symbol: known.symbol, decimals: known.decimals } } : {}),
      at: Number(BigInt(payment.created_at)),
    }];
  });
}
