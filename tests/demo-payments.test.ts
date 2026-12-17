import assert from "node:assert/strict";
import test from "node:test";
import { paidActivity, rememberPaidAmount } from "../app/app/payments";

const CKB = { symbol: "CKB", decimals: 8 };
function memoryStore(initial?: string) {
  let value = initial ?? null;
  return { getItem: () => value, setItem: (_key: string, next: string) => { value = next; } };
}
// What a hosted node on Fiber's release build returns: no `routers`.
const sent = { payment_hash: "0xaa", status: "Success", created_at: "0x3e8", fee: "0x7a120" };

test("a successful payment is listed with the amount remembered when it was paid", () => {
  const store = memoryStore();
  rememberPaidAmount(store, "0xaa", { amount: 500_500_000n, unit: CKB });
  assert.deepEqual(paidActivity(store, [sent]), [{ id: "paid-0xaa", kind: "paid", amount: 500_500_000n, unit: CKB, at: 1000 }]);
});

test("a payment from another browser is listed without an amount, and a failed one is not listed", () => {
  assert.deepEqual(paidActivity(memoryStore(), [sent, { ...sent, payment_hash: "0xbb", status: "Failed" }]), [{ id: "paid-0xaa", kind: "paid", at: 1000 }]);
});

test("unreadable or blocked storage never hides a payment or throws", () => {
  assert.equal(paidActivity(memoryStore("{broken"), [sent]).length, 1);
  assert.equal(paidActivity(memoryStore('[null,{"hash":"0xaa","amount":"x"}]'), [sent]).length, 1);
  assert.doesNotThrow(() => rememberPaidAmount({ getItem: () => null, setItem: () => { throw new Error("full"); } }, "0xaa", { amount: 1n, unit: CKB }));
});
