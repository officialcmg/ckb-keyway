import assert from "node:assert/strict";
import test from "node:test";
import * as ccc from "@ckb-ccc/core";
import { normalizeCkbTransactionForCcc } from "@fiber-pay/sdk/browser";
import { managedNodeRequest, parseManagedNodeAssignments } from "../src/server/managed-node.ts";

const ownLock = async () => ({ code_hash: `0x${"11".repeat(32)}`, hash_type: "type", args: "0x" }) as never;

const node = {
  nodeInfo: async () => ({ pubkey: `0x02${"11".repeat(32)}` }),
  connectPeer: async () => undefined,
  listPeers: async () => ({ peers: [{ pubkey: "02b6d4e3ab86a2ca2fad6fae0ecb2e1e559e0b911939872a90abdda6d20302be71" }] }),
  listChannels: async () => ({ channels: [] }),
  openChannelWithExternalFunding: async () => ({
    channel_id: `0x${"33".repeat(32)}`,
    unsigned_funding_tx: { version: "0x0" },
  }),
  submitSignedFundingTx: async () => ({
    channel_id: `0x${"33".repeat(32)}`,
    funding_tx_hash: `0x${"44".repeat(32)}`,
  }),
  waitForChannelReady: async () => ({ channel_id: `0x${"33".repeat(32)}` }),
  getInvoice: async () => ({ status: "Open" }),
  parseInvoice: async ({ invoice }: { invoice: string }) => ({ invoice: { currency: invoice.slice(0, 4) } }),
  getPayment: async () => ({ status: "Created" }),
  waitForPayment: async () => ({ status: "Success" }),
};

test("managed beta exposes only bounded authenticated node operations", async () => {
  const status = await managedNodeRequest("user-1", { operation: "status" }, node as never) as {
    network: string;
    custody: string;
  };
  assert.equal(status.network, "testnet");
  assert.equal(status.custody, "keyway-managed");

  const invoice = await managedNodeRequest("user-1", {
    operation: "get-invoice",
    paymentHash: `0x${"22".repeat(32)}`,
  }, node as never) as { status: string };
  assert.equal(invoice.status, "Open");

  const parsed = await managedNodeRequest("user-1", {
    operation: "parse-invoice",
    invoice: "fibt-test",
  }, node as never) as { invoice: { currency: string } };
  assert.equal(parsed.invoice.currency, "fibt");

  const channel = await managedNodeRequest("user-1", {
    operation: "open-channel",
    params: {
      pubkey: "0x02b6d4e3ab86a2ca2fad6fae0ecb2e1e559e0b911939872a90abdda6d20302be71",
      funding_amount: "0x5f5e100",
      public: true,
      shutdown_script: { code_hash: `0x${"11".repeat(32)}`, hash_type: "type", args: "0x12" },
      funding_lock_script: { code_hash: `0x${"11".repeat(32)}`, hash_type: "type", args: "0x12" },
      funding_lock_script_cell_deps: [],
    },
  }, node as never, async () => ({ code_hash: `0x${"11".repeat(32)}`, hash_type: "type", args: "0x12" }) as never) as { channel_id: string };
  assert.equal(channel.channel_id, `0x${"33".repeat(32)}`);

  await assert.rejects(
    managedNodeRequest("user-1", { operation: "get-payment", paymentHash: "bad" }, node as never),
    /valid payment hash/,
  );
  // Invoices, payments and closes go through call, pay and act; the old dedicated operations are gone.
  for (const operation of ["new-invoice", "preflight-payment", "send-payment", "prepare-close-channel", "close-channel"]) {
    await assert.rejects(managedNodeRequest("user-1", { operation }, node as never), /Unsupported managed-node operation/);
  }
  await assert.rejects(
    managedNodeRequest("user-1", {
      operation: "open-channel",
      params: {
        pubkey: `0x02${"55".repeat(32)}`,
        funding_amount: "0x1",
        shutdown_script: { code_hash: `0x${"11".repeat(32)}`, hash_type: "type", args: "0x" },
        funding_lock_script: { code_hash: `0x${"11".repeat(32)}`, hash_type: "type", args: "0x" },
      },
    }, { ...node, call: async () => ({ nodes: [], last_cursor: "0x" }) } as never, ownLock),
    /isn't in the Fiber network graph/,
  );
  // Any public peer works, but one announcing only private addresses is refused.
  await assert.rejects(
    managedNodeRequest("user-1", {
      operation: "open-channel",
      params: {
        pubkey: `0x02${"55".repeat(32)}`,
        funding_amount: "0x1",
        funding_lock_script: { code_hash: `0x${"11".repeat(32)}`, hash_type: "type", args: "0x" },
      },
    }, { ...node, call: async () => ({ nodes: [{ pubkey: `02${"55".repeat(32)}`, addresses: ["/ip4/10.1.2.3/tcp/8228/p2p/Qm1"] }], last_cursor: "0x" }) } as never, ownLock),
    /no address a hosted node can reach/,
  );
});

test("managed users must be assigned distinct private nodes", () => {
  const assignments = parseManagedNodeAssignments(JSON.stringify({
    "user-1": "http://fiber-user-1.railway.internal:8227",
    "user-2": "https://fiber-user-2.example.com",
  }));
  assert.equal(assignments.get("user-1"), "http://fiber-user-1.railway.internal:8227/");
  assert.equal(assignments.get("user-2"), "https://fiber-user-2.example.com/");

  assert.throws(
    () => parseManagedNodeAssignments(JSON.stringify({
      "user-1": "http://fiber.railway.internal:8227",
      "user-2": "http://fiber.railway.internal:8227",
    })),
    /dedicated node/,
  );
  assert.throws(
    () => parseManagedNodeAssignments(JSON.stringify({ "user-1": "http://fiber.example.com" })),
    /HTTPS or a private Railway address/,
  );
});

test("managed funding strips older SDK input caches before native RPC submission", async () => {
  const cached = {
    version: "0x0", cell_deps: [], header_deps: [], outputs: [], outputs_data: [], witnesses: ["0x1234"],
    inputs: [{
      since: "0x0",
      previous_output: { tx_hash: `0x${"11".repeat(32)}`, index: "0x0" },
      cellOutput: { capacity: "0x5f5e100", lock: { code_hash: `0x${"22".repeat(32)}`, hash_type: "type", args: "0x" } },
      outputData: "0x",
    }],
  };
  const signed = ccc.Transaction.from(normalizeCkbTransactionForCcc(cached) as never);
  await managedNodeRequest("older-sdk-test", {
    operation: "submit-channel-funding",
    params: { channel_id: `0x${"33".repeat(32)}`, signed_funding_tx: cached },
  }, {
    ...node,
    submitSignedFundingTx: async (params: { signed_funding_tx: { inputs: object[]; witnesses: string[] } }) => {
      assert.deepEqual(Object.keys(params.signed_funding_tx.inputs[0]).sort(), ["previous_output", "since"]);
      assert.deepEqual(params.signed_funding_tx.witnesses, ["0x1234"]);
      return node.submitSignedFundingTx();
    },
  } as never, undefined, async (hash) => hash === signed.hash() ? signed : undefined);
});

test("only channel funding KeyWay signed for the account reaches the node, exactly as KeyWay signed it", async () => {
  const unsigned = {
    version: "0x0", cell_deps: [], header_deps: [], outputs: [], outputs_data: [], witnesses: ["0x"],
    inputs: [{ since: "0x0", previous_output: { tx_hash: `0x${"11".repeat(32)}`, index: "0x0" } }],
  };
  // What KeyWay signed: the same transaction, with the account's real witness.
  const signed = ccc.Transaction.from({ ...normalizeCkbTransactionForCcc(unsigned), witnesses: ["0xabcd"] } as never);
  const submitted: Array<{ witnesses: string[] }> = [];
  const recording = { ...node, submitSignedFundingTx: async (params: { signed_funding_tx: { witnesses: string[] } }) => { submitted.push(params.signed_funding_tx); return node.submitSignedFundingTx(); } };
  const submit = (transaction: unknown, signedFunding?: (hash: string) => Promise<ccc.Transaction | undefined>) => managedNodeRequest("signed-funding-test", {
    operation: "submit-channel-funding",
    params: { channel_id: `0x${"33".repeat(32)}`, signed_funding_tx: transaction },
  }, recording as never, undefined, signedFunding);
  const kept = async (hash: string) => hash === signed.hash() ? signed : undefined;
  // Without KeyWay's record, or for a transaction KeyWay never signed, nothing is submitted.
  await assert.rejects(submit(unsigned), /as KeyWay signed it/);
  await assert.rejects(submit({ ...unsigned, outputs_data: ["0x"], outputs: [{ capacity: "0x1", lock: { code_hash: `0x${"22".repeat(32)}`, hash_type: "type", args: "0x" } }] }, kept), /Only channel funding KeyWay signed/);
  assert.equal(submitted.length, 0);
  // With garbage witnesses, KeyWay's signed witnesses are what the node gets.
  await submit({ ...unsigned, witnesses: ["0xdeadbeef"] }, kept);
  assert.deepEqual(submitted.map(({ witnesses }) => witnesses), [["0xabcd"]]);
});

test("managed channels can only close to the user's own lock", async () => {
  const opened: Array<{ shutdown_script: unknown }> = [];
  const recording = { ...node, openChannelWithExternalFunding: async (params: { shutdown_script: unknown }) => { opened.push(params); return node.openChannelWithExternalFunding(); } };
  const open = (shutdown?: unknown) => managedNodeRequest("own-lock-test", {
    operation: "open-channel",
    params: {
      pubkey: "0x02b6d4e3ab86a2ca2fad6fae0ecb2e1e559e0b911939872a90abdda6d20302be71",
      funding_amount: "0x5f5e100",
      ...(shutdown === undefined ? {} : { shutdown_script: shutdown }),
      funding_lock_script: { code_hash: `0x${"11".repeat(32)}`, hash_type: "type", args: "0x" },
    },
  }, recording as never, ownLock);
  await assert.rejects(() => open({ code_hash: `0x${"11".repeat(32)}`, hash_type: "type", args: "0x99" }), /only close to your own KeyWay address/);
  await open();
  await open({ code_hash: `0x${"11".repeat(32)}`.toUpperCase().replace("0X", "0x"), hash_type: "type", args: "0x" });
  assert.equal(opened.length, 2);
  for (const params of opened) assert.deepEqual(params.shutdown_script, await ownLock());
  await assert.rejects(() => managedNodeRequest("own-lock-test", { operation: "open-channel", params: { pubkey: "0x02b6d4e3ab86a2ca2fad6fae0ecb2e1e559e0b911939872a90abdda6d20302be71", funding_amount: "0x5f5e100", funding_lock_script: { code_hash: `0x${"11".repeat(32)}`, hash_type: "type", args: "0x" } } }, recording as never), /own lock is required/);
});

test("managed funding waits until the requested peer handshake is visible", async () => {
  let polls = 0;
  const delayed = {
    ...node,
    connectPeer: async (params: { pubkey?: string; addr_type?: string; address?: string }) => {
      assert.equal(params.pubkey, "0x02b6d4e3ab86a2ca2fad6fae0ecb2e1e559e0b911939872a90abdda6d20302be71");
      assert.equal(params.addr_type, "tcp");
      assert.equal(params.address, undefined, "native nodes must not use browser WSS seeds");
    },
    listPeers: async () => ++polls === 1 ? { peers: [] } : node.listPeers(),
    openChannelWithExternalFunding: async () => {
      assert.ok(polls >= 2, "channel negotiation must wait for peer readiness");
      return node.openChannelWithExternalFunding();
    },
  };
  await managedNodeRequest("handshake-test", {
    operation: "open-channel",
    params: {
      pubkey: "0x02b6d4e3ab86a2ca2fad6fae0ecb2e1e559e0b911939872a90abdda6d20302be71",
      funding_amount: "0x5f5e100",
      shutdown_script: { code_hash: `0x${"11".repeat(32)}`, hash_type: "type", args: "0x" },
      funding_lock_script: { code_hash: `0x${"11".repeat(32)}`, hash_type: "type", args: "0x" },
    },
  }, delayed as never, ownLock);
});

test("a fresh managed node uses a TCP bootstrap hint when gossip has no address", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const fresh = {
    ...node,
    connectPeer: async (params: Record<string, unknown>) => {
      calls.push(params);
      if (params.pubkey) throw new Error("No matching address");
      assert.match(String(params.address), /\/tcp\/8119\/p2p\//);
      assert.ok(!String(params.address).includes("/wss"));
    },
  };
  await managedNodeRequest("fresh-node-test", {
    operation: "open-channel",
    params: {
      pubkey: "0x02b6d4e3ab86a2ca2fad6fae0ecb2e1e559e0b911939872a90abdda6d20302be71",
      funding_amount: "0x5f5e100",
      shutdown_script: { code_hash: `0x${"11".repeat(32)}`, hash_type: "type", args: "0x" },
      funding_lock_script: { code_hash: `0x${"11".repeat(32)}`, hash_type: "type", args: "0x" },
    },
  }, fresh as never, ownLock);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].addr_type, "tcp");
});

test("hosted channels from an Omnilock account fund at 1500 shannons/KB; others keep Fiber's default", async () => {
  const rates: unknown[] = [];
  const recording = { ...node, openChannelWithExternalFunding: async (params: { funding_fee_rate?: string }) => { rates.push(params.funding_fee_rate); return node.openChannelWithExternalFunding(); } };
  const params = {
    pubkey: "0x02b6d4e3ab86a2ca2fad6fae0ecb2e1e559e0b911939872a90abdda6d20302be71",
    funding_amount: "0x5f5e100",
    funding_lock_script: { code_hash: `0x${"11".repeat(32)}`, hash_type: "type", args: "0x" },
  };
  await managedNodeRequest("fee-rate-test", { operation: "open-channel", params }, recording as never, ownLock);
  await managedNodeRequest("fee-rate-test", { operation: "open-channel", params: { ...params, funding_fee_rate: "0x7d0" } }, recording as never, ownLock);
  const omnilock = { code_hash: "0xf329effd1c475a2978453c8600e1eaf0bc2087ee093c3ee64cc96ec6847752cb", hash_type: "type", args: `0x00${"11".repeat(20)}01${"22".repeat(32)}` };
  await managedNodeRequest("fee-rate-test", { operation: "open-channel", params: { ...params, funding_lock_script: omnilock } }, recording as never, async () => omnilock as never);
  assert.deepEqual(rates, [undefined, "0x7d0", "0x5dc"]);
});

test("a hosted channel is funded only from the account's own lock", async () => {
  const opened: Array<{ funding_lock_script: unknown }> = [];
  const recording = { ...node, openChannelWithExternalFunding: async (params: { funding_lock_script: unknown }) => { opened.push(params); return node.openChannelWithExternalFunding(); } };
  const open = (funding_lock_script: unknown) => managedNodeRequest("funding-lock-test", {
    operation: "open-channel",
    params: { pubkey: "0x02b6d4e3ab86a2ca2fad6fae0ecb2e1e559e0b911939872a90abdda6d20302be71", funding_amount: "0x5f5e100", funding_lock_script },
  }, recording as never, ownLock);
  // A lock nobody will sign for would leave the channel waiting for funding that never comes.
  for (const other of [
    { code_hash: `0x${"11".repeat(32)}`, hash_type: "type", args: "0x99" },
    { code_hash: `0x${"22".repeat(32)}`, hash_type: "type", args: "0x" },
    { code_hash: `0x${"11".repeat(32)}`, hash_type: "data1", args: "0x" },
  ]) await assert.rejects(open(other), /funded from your own KeyWay address/);
  assert.equal(opened.length, 0);
  await open({ code_hash: `0x${"11".repeat(32)}`.toUpperCase().replace("0X", "0x"), hash_type: "type", args: "0x" });
  assert.deepEqual(opened.map(({ funding_lock_script }) => funding_lock_script), [await ownLock()]);
});

test("a hosted channel's funding pays at least CKB's minimum fee rate", async () => {
  const opened: unknown[] = [];
  const recording = { ...node, openChannelWithExternalFunding: async (params: { funding_fee_rate?: string }) => { opened.push(params.funding_fee_rate); return node.openChannelWithExternalFunding(); } };
  const open = (funding_fee_rate?: string) => managedNodeRequest("fee-floor-test", {
    operation: "open-channel",
    params: { pubkey: "0x02b6d4e3ab86a2ca2fad6fae0ecb2e1e559e0b911939872a90abdda6d20302be71", funding_amount: "0x5f5e100", funding_lock_script: { code_hash: `0x${"11".repeat(32)}`, hash_type: "type", args: "0x" }, ...(funding_fee_rate ? { funding_fee_rate } : {}) },
  }, recording as never, ownLock);
  // Funding that can never confirm would keep the node running while Fiber rebroadcasts it.
  await assert.rejects(open("0x1"), /at least 1000/);
  await assert.rejects(open("0x3e7"), /at least 1000/);
  await open("0x3e8");
  await open();
  assert.deepEqual(opened, ["0x3e8", undefined]);
});

test("only the host's 'no node can be made for this user' answer is named; other failures pass through untouched", async () => {
  const { HostedNodeUnavailableError, hostedNodeFailure } = await import("../src/server/managed-node.ts");
  const named = hostedNodeFailure(new Error("HTTP error: 507 Insufficient Storage"));
  assert.ok(named instanceof HostedNodeUnavailableError);
  assert.equal((named as InstanceType<typeof HostedNodeUnavailableError>).code, "HOSTED_NODE_UNAVAILABLE");
  // A node that exists but can't run, a failed call and a lost connection keep their own errors: the payment flow
  // reads those to tell a payment that was never sent from one whose outcome is unknown.
  for (const message of ["HTTP error: 503 Service Unavailable", "HTTP error: 502 Bad Gateway", "HTTP error: 5070", "fetch failed"]) {
    const error = new Error(message);
    assert.equal(hostedNodeFailure(error), error);
  }
  assert.equal(hostedNodeFailure("HTTP error: 507 Insufficient Storage"), "HTTP error: 507 Insufficient Storage");
});

test("over HTTP, the host's 507 reaches the caller as the named error and its 503 as an ordinary failure", async (t) => {
  const { createServer } = await import("node:http");
  const { createHash } = await import("node:crypto");
  const { HostedNodeUnavailableError, managedNodeRequest } = await import("../src/server/managed-node.ts");
  const [refused, busy] = [crypto.randomUUID(), crypto.randomUUID()];
  const hostUser = (userId: string) => createHash("sha256").update(userId).digest("hex");
  // The host as it answers a refusal: a status and a JSON body, never a JSON-RPC response.
  const server = createServer((request, response) => {
    const status = request.url === `/users/${hostUser(refused)}` ? 507 : 503;
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "Managed node capacity is full" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const before = { url: process.env.KEYWAY_MANAGED_FIBER_HOST_URL, token: process.env.KEYWAY_MANAGED_FIBER_HOST_TOKEN };
  process.env.KEYWAY_MANAGED_FIBER_HOST_URL = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
  process.env.KEYWAY_MANAGED_FIBER_HOST_TOKEN = "test-host-token";
  t.after(() => {
    server.close();
    if (before.url === undefined) delete process.env.KEYWAY_MANAGED_FIBER_HOST_URL; else process.env.KEYWAY_MANAGED_FIBER_HOST_URL = before.url;
    if (before.token === undefined) delete process.env.KEYWAY_MANAGED_FIBER_HOST_TOKEN; else process.env.KEYWAY_MANAGED_FIBER_HOST_TOKEN = before.token;
  });

  await assert.rejects(managedNodeRequest(refused, { operation: "status" }), (error) => error instanceof HostedNodeUnavailableError);
  await assert.rejects(managedNodeRequest(busy, { operation: "status" }), (error) =>
    !(error instanceof HostedNodeUnavailableError) && error instanceof Error && /HTTP error: 503/.test(error.message));
});

test("only connecting can create a hosted node, so only that is refused for a user whose node runs in the browser", async () => {
  const { startsHostedNode } = await import("../src/server/managed-node.ts");
  assert.equal(startsHostedNode({ operation: "status" }), true);
  assert.equal(startsHostedNode({ operation: "call", method: "nodeInfo" }), true);
  for (const body of [{ operation: "call", method: "listChannels" }, { operation: "list-channels" }, { operation: "pay" }, { operation: "open-channel" }, { operation: "use-browser-node" }, {}]) {
    assert.equal(startsHostedNode(body), false, JSON.stringify(body));
  }
});

test("asking the host to keep a user off hosted nodes: its answer, an older host, and a host that fails", async (t) => {
  const { createServer } = await import("node:http");
  const { createHash } = await import("node:crypto");
  const { declineHostedNode, HostedNodeUnavailableError } = await import("../src/server/managed-node.ts");
  const hostUser = (userId: string) => createHash("sha256").update(userId).digest("hex");
  const [fresh, hosted, olderHost, failing, garbled] = Array.from({ length: 5 }, () => crypto.randomUUID());
  const seen: Array<{ method?: string; authorization?: string }> = [];
  const server = createServer((request, response) => {
    seen.push({ method: request.method, authorization: request.headers.authorization });
    const answer = (status: number, body: unknown) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
    if (request.url === `/users/${hostUser(fresh)}/decline`) return answer(200, { declined: true });
    if (request.url === `/users/${hostUser(hosted)}/decline`) return answer(200, { declined: false });
    if (request.url === `/users/${hostUser(olderHost)}/decline`) return answer(404, { error: "Not found" });
    if (request.url === `/users/${hostUser(garbled)}/decline`) return answer(200, {});
    return answer(502, { error: "Managed node failed" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const before = { url: process.env.KEYWAY_MANAGED_FIBER_HOST_URL, token: process.env.KEYWAY_MANAGED_FIBER_HOST_TOKEN };
  process.env.KEYWAY_MANAGED_FIBER_HOST_URL = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
  process.env.KEYWAY_MANAGED_FIBER_HOST_TOKEN = "test-host-token";
  t.after(() => {
    server.close();
    if (before.url === undefined) delete process.env.KEYWAY_MANAGED_FIBER_HOST_URL; else process.env.KEYWAY_MANAGED_FIBER_HOST_URL = before.url;
    if (before.token === undefined) delete process.env.KEYWAY_MANAGED_FIBER_HOST_TOKEN; else process.env.KEYWAY_MANAGED_FIBER_HOST_TOKEN = before.token;
  });

  assert.equal(await declineHostedNode(fresh), true);
  assert.deepEqual(seen[0], { method: "POST", authorization: "Bearer test-host-token" });
  // A user with a dedicated node outside the shared host has a hosted node: the host isn't even asked.
  const nodesBefore = process.env.KEYWAY_MANAGED_FIBER_NODES;
  process.env.KEYWAY_MANAGED_FIBER_NODES = JSON.stringify({ [fresh]: "https://dedicated.example/" });
  const asked = seen.length;
  try {
    assert.equal(await declineHostedNode(fresh), false);
    assert.equal(seen.length, asked);
  } finally {
    if (nodesBefore === undefined) delete process.env.KEYWAY_MANAGED_FIBER_NODES; else process.env.KEYWAY_MANAGED_FIBER_NODES = nodesBefore;
  }
  assert.equal(await declineHostedNode(hosted), false);
  // A host from before it could do this can't keep the user off a hosted node, so the user isn't sent anywhere.
  await assert.rejects(declineHostedNode(olderHost), (error) => error instanceof HostedNodeUnavailableError);
  await assert.rejects(declineHostedNode(failing), /unavailable \(502\)/);
  await assert.rejects(declineHostedNode(garbled), /gave no answer/);
});
