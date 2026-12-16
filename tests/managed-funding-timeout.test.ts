import assert from "node:assert/strict";
import test from "node:test";
import { managedNodeRequest } from "../src/server/managed-node.ts";

test("only external funding can wait up to 60 seconds, with no RPC retry", async (t) => {
  const env = process.env;
  process.env = { ...env };
  t.after(() => { process.env = env; });
  delete process.env.KEYWAY_MANAGED_FIBER_NODES;
  process.env.KEYWAY_MANAGED_FIBER_HOST_URL = "https://host.invalid";
  process.env.KEYWAY_MANAGED_FIBER_HOST_TOKEN = "fixture";
  const pubkey = "0x02b6d4e3ab86a2ca2fad6fae0ecb2e1e559e0b911939872a90abdda6d20302be71";
  const lock = { code_hash: "0x" + "11".repeat(32), hash_type: "type", args: "0x12" } as const;
  const open = () => managedNodeRequest("timeout-fixture", {
    operation: "open-channel",
    params: { pubkey, funding_amount: "0x2540be400", public: false,
      shutdown_script: lock, funding_lock_script: lock, funding_lock_script_cell_deps: [] },
  }, undefined, async () => lock as never);

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const funding = "open_channel_with_external_funding";
  const calls: string[] = [];
  const logs = t.mock.method(console, "info", () => {});
  let slow = funding;
  let delay = 16_000;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer fixture");
    const { method, id } = JSON.parse(String(init.body));
    calls.push(method);
    if (method === slow) {
      t.mock.timers.tick(delay);
      if (init.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    }
    const result = method === "list_channels" ? { channels: [] }
      : method === "list_peers" ? { peers: [{ pubkey }] }
      : method === funding ? { channel_id: "fixture" } : assert.fail(method);
    return Response.json({ jsonrpc: "2.0", id, result });
  });

  assert.deepEqual(await open(), { channel_id: "fixture" });
  delay = 59_999;
  await open();
  delay = 60_000;
  await assert.rejects(open(), /Request timeout/);
  assert.equal(calls.filter((method) => method === funding).length, 3);
  slow = "list_channels";
  delay = 15_000;
  calls.length = 0;
  await assert.rejects(open(), /Request timeout/);
  assert.deepEqual(calls, ["list_channels"]);
  assert.equal(logs.mock.callCount(), 4);
  for (const [index, entry] of logs.mock.calls.entries()) {
    const [message, timing] = entry.arguments;
    assert.equal(message, "Managed channel open");
    assert.deepEqual(Object.keys(timing), index === 3
      ? ["queueMs", "roomMs", "ok"] : ["queueMs", "roomMs", "peerMs", "fundingMs", "ok"]);
    assert.equal(timing.ok, index < 2);
    for (const [key, value] of Object.entries(timing)) {
      if (key !== "ok") assert.equal(typeof value, "number");
    }
  }
});
