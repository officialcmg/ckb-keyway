import assert from "node:assert/strict";
import { chmod, cp, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";

// A stand-in for fnn: answers node_info, and list_channels from channels.json in its data directory. It creates
// its store there (fiber/store) and writes its pid; with a slow-start file it takes a while to answer, and with a
// slow-stop file it takes a while to exit, writing a stopping file once asked to. With a fail-start file it exits at
// once, before creating its store, noting it in failed-starts.
// It writes the worker thread count it was given to worker-threads, and with a hold-start file it doesn't answer
// until that file is removed.
// Each start is logged to starts.log beside the data directories, and slow_call (or, with a slow-rpc file, any
// call but list_channels) answers after 1.5s. With an advance-channels.json file, the channels become those once
// list_channels has answered, as a peer moving a channel on would; with a drop-funding file, a funding submission
// is cut off before Fiber reads it.
const FAKE_FNN = `#!${process.execPath}
const { createServer } = require("node:http");
const { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
const dir = args[args.indexOf("-d") + 1];
if (existsSync(join(dir, "fail-start"))) { appendFileSync(join(dir, "failed-starts"), "x"); process.exit(1); }
// Like Fiber, which opens its store before it starts its network or RPC.
mkdirSync(join(dir, "fiber", "store"), { recursive: true });
const port = Number(args.find((arg) => arg.startsWith("--rpc-listening-addr=")).split(":").pop());
const parent = process.ppid;
writeFileSync(join(dir, "pid"), String(process.pid));
writeFileSync(join(dir, "worker-threads"), String(process.env.TOKIO_WORKER_THREADS));
appendFileSync(join(dir, "..", "starts.log"), dir.split("/").pop() + "\\n");
setInterval(() => { try { process.kill(parent, 0); } catch { process.exit(0); } }, 500);
process.on("SIGTERM", () => {
  if (!existsSync(join(dir, "slow-stop"))) process.exit(0);
  writeFileSync(join(dir, "stopping"), "");
  setTimeout(() => process.exit(0), 1_000);
});
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => { body += chunk; });
  request.on("end", () => {
    const { id, method, params } = JSON.parse(body);
    if (method === "submit_signed_funding_tx" && existsSync(join(dir, "drop-funding"))) return request.socket.destroy();
    if (method === "submit_signed_funding_tx") writeFileSync(join(dir, "funding-received"), "");
    if (method === "abandon_channel") appendFileSync(join(dir, "abandoned"), "x");
    let result = null;
    if (method === "list_peers") result = { peers: existsSync(join(dir, "disconnected")) ? [] : [{pubkey:"03" + "22".repeat(32)}] };
    if (method === "node_info") result = { pubkey: "02" + "11".repeat(32), version: "fake", default_funding_lock_script: { code_hash: "0x" + "22".repeat(32), hash_type: "type", args: "0x" } };
    if (method === "list_channels") {
      try { result = { channels: JSON.parse(readFileSync(join(dir, "channels.json"), "utf8")) }; } catch { result = { channels: [] }; }
      if (params?.[0]?.only_pending) {
        if (existsSync(join(dir, "pending-error"))) return request.socket.destroy();
        if (existsSync(join(dir, "pause-pending"))) {
          writeFileSync(join(dir, "scanning"), "");
          const resume = () => existsSync(join(dir, "pause-pending")) ? setTimeout(resume, 10)
            : response.end(JSON.stringify({ jsonrpc: "2.0", id, result: { channels: [] } }));
          return resume();
        }
        try { result = { channels: JSON.parse(readFileSync(join(dir, "pending.json"), "utf8")) }; } catch { result = { channels: [] }; }
      }
      if (!params?.[0]?.only_pending && existsSync(join(dir, "advance-channels.json"))) {
        response.once("finish", () => renameSync(join(dir, "advance-channels.json"), join(dir, "channels.json")));
      }
    }
    if (method === "open_channel_with_external_funding") result = { channel_id: "0x" + "33".repeat(32) };
    // Refused in Fiber's checks before it sends anything, or failing after it has sent the funding to the peer.
    const refusal = existsSync(join(dir, "refuse-funding")) ? "Signed funding transaction raw data mismatch; only witnesses may change for external funding"
      : existsSync(join(dir, "fail-after-sending")) ? "Failed to sign the commitment"
      : existsSync(join(dir, "channel-gone")) ? "Channel not found error: Hash256(0x44)" : undefined;
    if (method === "submit_signed_funding_tx" && refusal) {
      response.writeHead(200, { "content-type": "application/json" });
      return response.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: refusal } }));
    }
    response.writeHead(200, { "content-type": "application/json" });
    const slow = method === "slow_call" || (existsSync(join(dir, "slow-rpc")) && method !== "list_channels");
    setTimeout(() => response.end(JSON.stringify({ jsonrpc: "2.0", id, result })), slow ? 1_500 : 0);
  });
});
const listen = () => {
  // Held back until the hold-start file is taken away.
  if (existsSync(join(dir, "hold-start"))) return setTimeout(listen, 25);
  setTimeout(() => server.listen(port, "127.0.0.1"), existsSync(join(dir, "slow-start")) ? 1_500 : 0);
};
if (existsSync(join(dir, "needs-migration"))) {
  process.stderr.write("Database migration required (20260618120000 -> 20260925120000), 1 pending migration(s). Backup recommended.\\nContinue? [y/N] ");
  process.stdin.once("data", (answer) => {
    if (answer.toString().trim() !== "yes") process.exit(1);
    writeFileSync(join(dir, "migrated"), "yes");
    listen();
  });
} else listen();
`;

// As Fiber 0.9.1's list_channels sends them to the host, which reads them unchanged.
const OPEN_CHANNEL = [{ state: { state_name: "ChannelReady" } }];
const CLOSED_CHANNEL = [{ state: { state_name: "Closed", state_flags: "COOPERATIVE" } }];
const SETTLING_FORCE_CLOSE = [{ state: { state_name: "Closed", state_flags: "UNCOOPERATIVE_LOCAL|WAITING_ONCHAIN_SETTLEMENT" } }];
const SETTLED_FORCE_CLOSE = [{ state: { state_name: "Closed", state_flags: "UNCOOPERATIVE_LOCAL" } }];
const SETTLED_REMOTE_CLOSE = [{ state: { state_name: "Closed", state_flags: "UNCOOPERATIVE_REMOTE" } }];
// Fiber names every flag constant that shares a bit with the value, composite ones included.
// Channels KeyWay opened (with external funding) are listed with is_acceptor false; one a peer opened, true.
const UNFUNDED_CHANNEL = [{ is_acceptor: false, state: { state_name: "NegotiatingFunding", state_flags: "AWAITING_EXTERNAL_FUNDING" } }];
const ABORTED_FUNDING = [{ state: { state_name: "Closed", state_flags: "FUNDING_ABORTED" } }];
const FUNDING_TX = `0x${"77".repeat(32)}`;
// A creation time after any funding record in these tests began.
const LATER = `0x${(4_000_000_000_000).toString(16)}`;
// The cell `submit`'s funding spends.
const FUNDING_INPUT_TX = `0x${"88".repeat(32)}`;
// A channel waiting for its user's signed funding, which `submit` hands over.
const WAITING_ID = `0x${"44".repeat(32)}`;
const WAITING_CHANNEL = [{ channel_id: WAITING_ID, is_acceptor: false, created_at: LATER, state: { state_name: "NegotiatingFunding", state_flags: "AWAITING_EXTERNAL_FUNDING" } }];
// The same channel once its funding was handed over.
const SUBMITTED_CHANNEL = [{ channel_id: WAITING_ID, is_acceptor: false, created_at: LATER, state: { state_name: "CollaboratingFundingTx", state_flags: "OUR_TX_COMPLETE_SENT|THEIR_TX_COMPLETE_SENT|COLLABORATION_COMPLETED" } }];
// Past funding negotiation. Unless the node's funding record shows the funding was never submitted (see the
// tests below), the peer may hold the user's signed funding and broadcast it at any time.
const COLLABORATED_CHANNEL = [{ is_acceptor: false, state: { state_name: "CollaboratingFundingTx", state_flags: "OUR_TX_COMPLETE_SENT|THEIR_TX_COMPLETE_SENT|COLLABORATION_COMPLETED" } }];
const COMMITTING_CHANNEL = [{ is_acceptor: false, state: { state_name: "SigningCommitment", state_flags: "THEIR_COMMITMENT_SIGNED_SENT|COMMITMENT_SIGNED_SENT" } }];
const THEIRS_SIGNED_CHANNEL = [{ is_acceptor: false, state: { state_name: "AwaitingTxSignatures", state_flags: "THEIR_TX_SIGNATURES_SENT|TX_SIGNATURES_SENT" }, channel_outpoint: `${FUNDING_TX}00000000` }];
const SIGNED_CHANNEL = [{ is_acceptor: false, state: { state_name: "AwaitingTxSignatures", state_flags: "OUR_TX_SIGNATURES_SENT|TX_SIGNATURES_SENT" }, channel_outpoint: `${FUNDING_TX}00000000` }];
const BROADCAST_CHANNEL = [{ is_acceptor: false, state: { state_name: "AwaitingChannelReady", state_flags: "OUR_CHANNEL_READY|CHANNEL_READY" }, channel_outpoint: `${FUNDING_TX}00000000` }];
const exists = (path: string) => stat(path).then(() => true, () => false);

async function until(check: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting");
}
const [A, B, C, F] = ["a", "b", "c", "f"].map((letter) => letter.repeat(64));
const FEW_MINUTES = 5 * 60_000;
let instances = 0;

/**
 * A stand-in for the CKB node: transaction statuses by hash, live and spent cells by "hash:index", and the CKB at
 * the hosted nodes' own lock.
 */
async function fakeCkb(context: TestContext) {
  const chain = { live: new Set<string>(), dead: new Set<string>(), transactions: new Map<string, string>(), capacity: 0n };
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const { id, method, params } = JSON.parse(body);
      let result: unknown = null;
      // Unless a test says otherwise, it has never seen a transaction.
      if (method === "get_transaction") result = { tx_status: { status: chain.transactions.get(params[0]) ?? "unknown" } };
      if (method === "get_cells_capacity") result = { capacity: `0x${chain.capacity.toString(16)}` };
      const cell = `${params?.[0]?.tx_hash}:${params?.[0]?.index}`;
      if (method === "get_live_cell") result = { status: chain.dead.has(cell) ? "dead" : chain.live.has(cell) ? "live" : "unknown" };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());
  return { chain, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` };
}

/** A host of at most two nodes on a fresh volume, as its own module instance so tests don't share nodes. */
async function host(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "keyway-host-capacity-"));
  const ckb = await fakeCkb(context);
  const fnn = join(root, "fnn.cjs");
  await writeFile(fnn, FAKE_FNN);
  await chmod(fnn, 0o755);
  await mkdir(join(root, "users"));
  Object.assign(process.env, {
    FNN_PATH: fnn,
    KEYWAY_MANAGED_DATA_DIR: join(root, "users"),
    KEYWAY_MANAGED_BACKUP_DIR: join(root, "backups"),
    KEYWAY_MANAGED_BACKUP_KEY: "07".repeat(32),
    KEYWAY_MANAGED_RETIRED_DIR: join(root, "retired"),
    KEYWAY_MANAGED_DECLINED_DIR: join(root, "declined"),
    KEYWAY_MANAGED_MAX_NODES: "2",
    CKB_NODE_RPC_URL: ckb.url,
  });
  const path = `../managed-host/index.mjs?instance=${++instances}`;
  const module = await import(path) as typeof import("../managed-host/index.mjs");
  context.after(async () => {
    await module.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  const request = (user: string, method = "node_info", signal?: AbortSignal) => module
    .proxyUserRequest(user, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] })), signal)
    .then(({ status }) => status, () => 502);
  const submit = (user: string, channelId = WAITING_ID, signal?: AbortSignal) => module
    .proxyUserRequest(user, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "submit_signed_funding_tx", params: [{ channel_id: channelId, signed_funding_tx: { inputs: [{ previous_output: { tx_hash: FUNDING_INPUT_TX, index: "0x0" }, since: "0x0" }] } }] })), signal)
    .then(({ status }) => status, () => 502);
  const running = () => module.runningUsers().sort();
  const marked = (user: string) => stat(join(root, "users", user, "keyway-channels")).then(() => true, () => false);
  const withChannels = async (user: string, channels: unknown[] = OPEN_CHANNEL) => {
    await mkdir(join(root, "users", user), { recursive: true });
    await writeFile(join(root, "users", user, "channels.json"), JSON.stringify(channels));
  };
  /** A node from before this restart, marked as holding channels. */
  const markedNode = async (user: string, channels: unknown[] = OPEN_CHANNEL) => {
    await withChannels(user, channels);
    await writeFile(join(root, "users", user, "keyway-channels-checked"), "");
    await writeFile(join(root, "users", user, "keyway-channels"), "");
  };
  const starts = async () => (await readFile(join(root, "users", "starts.log"), "utf8").catch(() => "")).split("\n").filter(Boolean);
  return { module, root, chain: ckb.chain, request, submit, running, marked, withChannels, markedNode, starts };
}

test("a V2 upgrade snapshots a stopped existing store before confirming the known migration", async (context) => {
  const h = await host(context);
  const dir = join(h.root, "users", A);
  await mkdir(join(dir, "fiber", "store"), { recursive: true });
  await writeFile(join(dir, "needs-migration"), "");
  assert.equal(await h.request(A), 200);
  assert.equal(await readFile(join(dir, "migrated"), "utf8"), "yes");
  const snapshots = await h.module.listSnapshots({ userId: A });
  assert.equal(snapshots.length, 1);
  assert.equal(await readFile(join(dir, "keyway-fiber-0.10.1"), "utf8"), snapshots[0].name);
  const message = "Database migration required (20260618120000 -> 20260925120000), 1 pending migration(s)";
  assert.equal(h.module.approvedFiberMigration(message, false), false);
  assert.equal(h.module.approvedFiberMigration(message + " WARNING: breaking changes", true), false);
  assert.equal(h.module.approvedFiberMigration(message.replace("20260925120000", "20270101000000"), true), false);
});

test("at capacity, a node idle for a few minutes makes room for a new user; one with channels or just used is never stopped", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const later = () => context.mock.timers.tick(FEW_MINUTES);
  const { request, running, marked, withChannels } = await host(context);

  assert.equal(await request(F), 200);
  await withChannels(F);
  assert.equal(await request(A), 200);
  assert.equal(await request(A, "connect_peer"), 200);
  // A just connected to a peer: its user may be about to open a channel with it.
  assert.equal(await request(B), 502);
  assert.deepEqual(running(), [A, F]);
  later();
  // Now a new user takes the idle node's place, never the one with a channel, which is marked for restarts.
  assert.equal(await request(B), 200);
  assert.deepEqual(running(), [B, F]);
  assert.equal(await marked(F), true);
  assert.equal(await marked(B), false);
  later();
  assert.equal(await request(C), 200);
  assert.deepEqual(running(), [C, F]);
  // A returning user gets their node back the same way.
  later();
  assert.equal(await request(A), 200);
  assert.deepEqual(running(), [A, F]);
  // Once every node has a channel, nothing is stopped and the host is full.
  await withChannels(A);
  later();
  assert.equal(await request(B), 502);
  assert.deepEqual(running(), [A, F]);
});

test("handing a channel's funding to the node marks it to start first after a restart; opening alone doesn't", async (context) => {
  const { request, submit, marked, withChannels } = await host(context);
  assert.equal(await request(A), 200);
  assert.equal(await marked(A), false);
  await withChannels(A, WAITING_CHANNEL);
  assert.equal(await request(A, "open_channel_with_external_funding"), 200);
  assert.equal(await marked(A), false);
  assert.equal(await submit(A), 200);
  assert.equal(await marked(A), true);
});

test("after a restart, only nodes with channels start, however many idle ones are listed first", async (context) => {
  const { module, root, request, running } = await host(context);
  const idle = Array.from({ length: 20 }, (_, index) => index.toString(16).padStart(64, "0"));
  for (const user of [...idle, F]) {
    await mkdir(join(root, "users", user), { recursive: true });
    await writeFile(join(root, "users", user, "keyway-channels-checked"), "");
  }
  await writeFile(join(root, "users", F, "keyway-channels"), "");

  await module.startKnownNodes([...idle, F]);
  assert.deepEqual(running(), [F]);
  // Any other node starts when its user next needs it.
  assert.equal(await request(idle[0]), 200);
  assert.deepEqual(running(), [idle[0], F]);
});

test("after a restart, nodes from before channel markers start once and are marked by their channels", async (context) => {
  const { module, root, running, marked } = await host(context);
  // Neither was ever checked: A holds an open channel, B has none.
  for (const user of [A, B]) await mkdir(join(root, "users", user), { recursive: true });
  await writeFile(join(root, "users", A, "channels.json"), JSON.stringify(OPEN_CHANNEL));

  await module.startKnownNodes([A, B]);
  assert.deepEqual(running().sort(), [A, B].sort());
  assert.equal(await marked(A), true);
  assert.equal(await marked(B), false);
  assert.equal(await exists(join(root, "users", A, "keyway-channels-checked")), true);
  assert.equal(await exists(join(root, "users", B, "keyway-channels-checked")), true);
});

test("a node making room keeps its channel marker until it has stopped", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { root, request, submit, running, marked, withChannels } = await host(context);
  // A once opened a channel, since closed cooperatively, so it may make room but is still marked.
  assert.equal(await request(A), 200);
  await withChannels(A, WAITING_CHANNEL);
  assert.equal(await submit(A), 200);
  await writeFile(join(root, "users", A, "channels.json"), JSON.stringify(CLOSED_CHANNEL));
  await writeFile(join(root, "users", A, "slow-stop"), "");
  assert.equal(await request(B), 200);
  context.mock.timers.tick(FEW_MINUTES);

  const admission = request(C);
  await until(() => exists(join(root, "users", A, "stopping")));
  assert.equal(await marked(A), true);
  assert.equal(await admission, 200);
  assert.equal(await marked(A), false);
  assert.deepEqual(running(), [B, C]);
});

test("a node waiting for room never starts once the host is shutting down", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { module, root, request, running } = await host(context);
  assert.equal(await request(A), 200);
  assert.equal(await request(B), 200);
  await writeFile(join(root, "users", A, "slow-stop"), "");
  context.mock.timers.tick(FEW_MINUTES);

  // C waits while A stops to make room, and the host shuts down meanwhile.
  const admission = request(C);
  await until(() => exists(join(root, "users", A, "stopping")));
  const stopped = module.shutdown();
  assert.equal(await admission, 502);
  await stopped;
  assert.equal(await exists(join(root, "users", C, "pid")), false);
  assert.deepEqual(running(), []);
});

test("a node still starting when the host shuts down stops with it", async (context) => {
  const { module, root, request, running } = await host(context);
  await mkdir(join(root, "users", C), { recursive: true });
  await writeFile(join(root, "users", C, "slow-start"), "");

  const admission = request(C);
  await until(() => exists(join(root, "users", C, "pid")));
  await module.shutdown();
  const pid = Number(await readFile(join(root, "users", C, "pid"), "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.equal(await admission, 502);
  assert.deepEqual(running(), []);
});

test("a refusal tells a user with no node (507) apart from one whose node can't run now (503)", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { root, module, request, withChannels } = await host(context);
  const refusal = (user: string) => module
    .proxyUserRequest(user, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "node_info", params: [] })))
    .then(({ status }) => status, (error) => module.failureStatus(error));
  // Two nodes with channels fill the host.
  assert.equal(await request(A), 200);
  await withChannels(A);
  assert.equal(await request(F), 200);
  await withChannels(F);
  context.mock.timers.tick(FEW_MINUTES);
  // B has no node, and none can be made for it.
  assert.equal(await refusal(B), 507);
  assert.equal(await exists(join(root, "users", B)), false);
  // C has a node from before, which can't run while the host is full.
  await withChannels(C, []);
  context.mock.timers.tick(FEW_MINUTES);
  assert.equal(await refusal(C), 503);
  // With the disk nearly full a user with no node gets the same answer as with the host full.
  process.env.KEYWAY_MANAGED_MIN_FREE_BYTES = String(Number.MAX_SAFE_INTEGER);
  context.after(() => { delete process.env.KEYWAY_MANAGED_MIN_FREE_BYTES; });
  context.mock.timers.tick(FEW_MINUTES);
  assert.equal(await refusal(B), 507);
  // Anything else stays a plain failure.
  assert.equal(module.failureStatus(new Error("Fiber node startup timed out")), 502);
});

test("a user whose node runs in the browser is never given a hosted one, and a user with a hosted node can't be declined", async (context) => {
  const { root, module, request } = await host(context);
  const refusal = (user: string) => module
    .proxyUserRequest(user, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "node_info", params: [] })))
    .then(({ status }) => status, (error) => module.failureStatus(error));
  // A has a hosted node: it stays a hosted user.
  assert.equal(await request(A), 200);
  assert.deepEqual(await module.withUserOperation(A, () => module.declineUser(A)), { declined: false });
  assert.equal(await request(A), 200);
  // B has none and is declined: there is room, and still no hosted node is made, however often it asks.
  assert.deepEqual(await module.withUserOperation(B, () => module.declineUser(B)), { declined: true });
  assert.deepEqual(await module.withUserOperation(B, () => module.declineUser(B)), { declined: true });
  assert.equal(await refusal(B), 507);
  assert.equal(await refusal(B), 507);
  assert.equal(await exists(join(root, "users", B)), false);
  // F's node was set aside by a restore that didn't finish: its keys and channels are still on the disk, so F is
  // not a user without a node. It can't be declined, and with the disk nearly full it is not told to go elsewhere.
  await mkdir(join(root, "users", `${F}.previous`, "ckb"), { recursive: true });
  assert.deepEqual(await module.withUserOperation(F, () => module.declineUser(F)), { declined: false });
  process.env.KEYWAY_MANAGED_MIN_FREE_BYTES = String(Number.MAX_SAFE_INTEGER);
  context.after(() => { delete process.env.KEYWAY_MANAGED_MIN_FREE_BYTES; });
  assert.notEqual(await refusal(F), 507);
  delete process.env.KEYWAY_MANAGED_MIN_FREE_BYTES;
  // A request that is creating C's node and a decline for C, sent together: whichever runs first decides, and
  // C never ends up both with a hosted node and declined.
  const [started, declined] = await Promise.all([request(C), module.withUserOperation(C, () => module.declineUser(C))]);
  assert.equal(started === 200, !declined.declined);
  assert.equal(await exists(join(root, "users", C)), !declined.declined);
});

test("a new node says before Fiber first runs that it has nothing to migrate, so a failed first start isn't followed by snapshots", async (context) => {
  const { root, request, running, module } = await host(context);
  const fnn = process.env.FNN_PATH;
  const dir = join(root, "users", A);
  // The first start of a brand-new node fails.
  process.env.FNN_PATH = "/nonexistent/fnn";
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const started = request(A);
  for (let second = 0; second < 70 && !(await exists(join(dir, "keyway-fiber-0.10.1"))); second++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    context.mock.timers.tick(1_000);
  }
  for (let second = 0; second < 70; second++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    context.mock.timers.tick(1_000);
  }
  assert.equal(await started, 502);
  assert.equal(await readFile(join(dir, "keyway-fiber-0.10.1"), "utf8"), "new");
  // Fiber had begun its store before it died, as on a full disk.
  await mkdir(join(dir, "fiber", "store"), { recursive: true });
  process.env.FNN_PATH = fnn;
  context.mock.timers.tick(11 * 60_000);
  assert.equal(await request(A), 200);
  assert.deepEqual(running(), [A]);
  assert.deepEqual(await module.listSnapshots({ userId: A }), []);
  assert.equal(await readFile(join(dir, "keyway-fiber-0.10.1"), "utf8"), "ready");
});

test("a folder left half-made by a full disk, from before nodes were marked at creation, starts again", async (context) => {
  const { root, request, running, module } = await host(context);
  // What the full disk left for a brand-new node: the host's plain CKB key, a store Fiber had begun, an identity
  // key file of no bytes, and no marker.
  const dir = join(root, "users", A);
  await mkdir(join(dir, "ckb"), { recursive: true });
  await mkdir(join(dir, "fiber", "store"), { recursive: true });
  await writeFile(join(dir, "ckb", "key"), "ab".repeat(32));
  await writeFile(join(dir, "fiber", "sk"), "");
  assert.equal(await request(A), 200);
  assert.deepEqual(running(), [A]);
  assert.equal(await exists(join(dir, "fiber", "sk")), false);
  // It has a store and no marker, so one snapshot is taken, as for any node that might need migrating.
  assert.equal((await module.listSnapshots({ userId: A })).length, 1);
  assert.equal(await exists(join(dir, "keyway-fiber-0.10.1")), true);
});

test("with the disk nearly full no new node is created, existing nodes still start, and /readyz says so", async (context) => {
  const { root, module, request, running, withChannels } = await host(context);
  context.after(() => { delete process.env.KEYWAY_MANAGED_MIN_FREE_BYTES; });
  // A is a node from before; B has none yet.
  await withChannels(A, []);
  process.env.KEYWAY_MANAGED_MIN_FREE_BYTES = String(Number.MAX_SAFE_INTEGER);
  assert.equal(await request(B), 502);
  assert.equal(await exists(join(root, "users", B)), false);
  assert.deepEqual({ status: module.readiness().status, diskLow: module.readiness().diskLow }, { status: "degraded", diskLow: true });
  assert.equal(await request(A), 200);
  assert.deepEqual(running(), [A]);

  // With room again, the new node is made and the host is ready.
  process.env.KEYWAY_MANAGED_MIN_FREE_BYTES = "0";
  assert.equal(await request(B), 200);
  assert.deepEqual(running(), [A, B]);
  assert.deepEqual({ status: module.readiness().status, diskLow: module.readiness().diskLow }, { status: "ready", diskLow: false });
  // A host that has made no node yet has no data folder: the disk it will be made on is measured.
  assert.equal(await module.diskHasRoom(join(root, "missing", "users")), true);
  process.env.KEYWAY_MANAGED_MIN_FREE_BYTES = String(Number.MAX_SAFE_INTEGER);
  assert.equal(await module.diskHasRoom(join(root, "missing", "users")), false);
  assert.equal(module.readiness().diskLow, true);
});

test("only connecting a hosted node creates one; no other call does", async (context) => {
  const { root, request, running } = await host(context);
  const others = ["list_channels", "list_peers", "graph_nodes", "get_invoice", "connect_peer", "open_channel_with_external_funding", "submit_signed_funding_tx"];
  for (const method of others) assert.equal(await request(A, method), 502, method);
  assert.equal(await exists(join(root, "users", A)), false);
  assert.deepEqual(running(), []);
  assert.equal(await request(A, "node_info"), 200);
  for (const method of others.filter((method) => method !== "submit_signed_funding_tx")) assert.equal(await request(A, method), 200, method);
});

test("reads don't keep a node from making room; the steps of a channel setup do, for a few minutes", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const later = () => context.mock.timers.tick(FEW_MINUTES);
  const { request, running } = await host(context);
  assert.equal(await request(A), 200);
  assert.equal(await request(B), 200);
  later();
  // Both keep reading, as a page polling its node does, yet a new user still gets a node.
  assert.equal(await request(A, "list_channels"), 200);
  assert.equal(await request(B, "list_peers"), 200);
  assert.equal(await request(C), 200);
  assert.deepEqual(running(), [B, C]);
  later();
  // B connects to a peer to open a channel, so it keeps its node even though C was used after it.
  assert.equal(await request(B, "connect_peer"), 200);
  assert.equal(await request(C, "list_channels"), 200);
  assert.equal(await request(A), 200);
  assert.deepEqual(running(), [A, B]);
});

test("a setup holds its node at most 15 minutes from its first step, a few setups an hour, on at most half the host", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { request, running } = await host(context);
  const minute = () => context.mock.timers.tick(61_000);
  // A's user opens a channel long after connecting: the setup is held from its own first step.
  assert.equal(await request(A), 200);
  context.mock.timers.tick(20 * 60_000);
  assert.equal(await request(A, "connect_peer"), 200);
  // With A held, B's setup step doesn't hold B: half of this host is one node.
  assert.equal(await request(B), 200);
  assert.equal(await request(B, "connect_peer"), 200);
  minute();
  assert.equal(await request(C), 200);
  assert.deepEqual(running(), [A, C]);
  // A keeps repeating a setup step, while C is read after it each time; the hold ends 15 minutes in.
  for (let step = 0; step < 4; step++) {
    context.mock.timers.tick(3 * 60_000);
    assert.equal(await request(A, "connect_peer"), 200);
    assert.equal(await request(C, "list_channels"), 200);
  }
  context.mock.timers.tick(4 * 60_000);
  assert.equal(await request(B), 200);
  assert.deepEqual(running(), [B, C]);
  // A new setup is held again, but only a few times an hour.
  for (let setup = 2; setup <= 4; setup++) {
    assert.equal(await request(A, "connect_peer"), 200, `setup ${setup}`);
    assert.ok(running().includes(A));
    assert.equal(await request(B, "list_channels"), 200);
    minute();
    assert.equal(await request(C), 200);
    // Held, A stays and B makes room; past the budget, A isn't held and makes room itself.
    assert.deepEqual(running(), setup <= 3 ? [A, C] : [B, C], `setup ${setup}`);
    context.mock.timers.tick(16 * 60_000);
    if (setup < 4) assert.equal(await request(B), 200);
  }
});

test("accounts that only connect can't make the host start nodes faster than once a slot a minute", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { request, running, starts } = await host(context);
  const crowd = ["1", "2", "3", "4"].map((digit) => digit.repeat(64));
  const hammer = async () => { for (let round = 0; round < 20; round++) await request(crowd[round % 4]); };
  await hammer();
  assert.equal((await starts()).length, 2);
  context.mock.timers.tick(61_000);
  await hammer();
  assert.equal((await starts()).length, 4);
  // Once a slot's minute is up, whoever asks first gets it. (Accounts that ask constantly win most such
  // handovers; sharing slots fairly among them is a capacity decision, not something this test shows.)
  context.mock.timers.tick(61_000);
  assert.equal(await request(B), 200);
  assert.ok(running().includes(B));
});

test("a node started on demand is recorded as checked, so a restart starts it only if it has channels", async (context) => {
  const { root, request, marked } = await host(context);
  assert.equal(await request(A), 200);
  assert.equal(await exists(join(root, "users", A, "keyway-channels-checked")), true);
  assert.equal(await marked(A), false);
});

test("after a restart, nodes with channels start before nodes never checked", async (context) => {
  const { module, root, running, markedNode, starts } = await host(context);
  const unchecked = ["1", "2"].map((digit) => digit.repeat(64));
  for (const user of unchecked) await mkdir(join(root, "users", user), { recursive: true });
  await markedNode(F);

  await module.startKnownNodes([...unchecked, F]);
  assert.ok(running().includes(F));
  // F is in the first batch, before the second node never checked.
  // F is in the first batch. The second node never checked has no priority, so it starts only where there is room.
  const order = await starts();
  assert.ok(order.includes(F), order.join(","));
  assert.ok(!order.includes(unchecked[1]) || order.indexOf(F) < order.indexOf(unchecked[1]), order.join(","));
});

test("after a restart, nodes with channels start a few at a time, not all at once", async (context) => {
  const { module, root, running, markedNode, starts } = await host(context);
  process.env.KEYWAY_MANAGED_MAX_NODES = "4";
  process.env.KEYWAY_MANAGED_BOOT_TOGETHER = "2";
  context.after(() => { delete process.env.KEYWAY_MANAGED_BOOT_TOGETHER; });
  const users = ["1", "2", "3", "4"].map((digit) => digit.repeat(64));
  for (const user of users) {
    await markedNode(user);
    // None comes up until it is let go.
    await writeFile(join(root, "users", user, "hold-start"), "");
  }
  const booted = module.startKnownNodes(users);
  for (let wait = 0; wait < 400 && (await starts()).length < 2; wait++) await new Promise((resolve) => setTimeout(resolve, 25));
  // Two have been started and wait to come up; the other two are not started while they do.
  await new Promise((resolve) => setTimeout(resolve, 750));
  assert.deepEqual((await starts()).sort(), users.slice(0, 2));
  assert.deepEqual(running(), []);
  for (const user of users) await rm(join(root, "users", user, "hold-start"));
  await booted;
  assert.deepEqual(running(), users);
  assert.equal((await starts()).length, 4);
});

test("the retry of a failed start waits its turn with the other starts", async (context) => {
  const { module, root, running, markedNode, starts } = await host(context);
  process.env.KEYWAY_MANAGED_MAX_NODES = "4";
  process.env.KEYWAY_MANAGED_BOOT_TOGETHER = "1";
  context.after(() => { delete process.env.KEYWAY_MANAGED_BOOT_TOGETHER; });
  const [failing, held] = ["1", "2"].map((digit) => digit.repeat(64));
  await markedNode(failing);
  await markedNode(held);
  await writeFile(join(root, "users", failing, "fail-start"), "");
  await writeFile(join(root, "users", held, "hold-start"), "");
  const failures = async () => (await readFile(join(root, "users", failing, "failed-starts"), "utf8").catch(() => "")).length;
  const booted = module.startKnownNodes([failing, held]);
  for (let wait = 0; wait < 400 && !(await starts()).includes(held); wait++) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(await failures(), 1);
  // The second node holds the only place. The first is due again after a second, and waits for it.
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  assert.equal(await failures(), 1);
  await rm(join(root, "users", failing, "fail-start"));
  await rm(join(root, "users", held, "hold-start"));
  await booted;
  for (let wait = 0; wait < 400 && running().length < 2; wait++) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(running(), [failing, held]);
});

test("each node is given a fixed number of worker threads, whatever the host's CPU count", async (context) => {
  const { root, request } = await host(context);
  process.env.KEYWAY_MANAGED_MAX_NODES = "3";
  const before = process.env.TOKIO_WORKER_THREADS;
  context.after(() => { if (before === undefined) delete process.env.TOKIO_WORKER_THREADS; else process.env.TOKIO_WORKER_THREADS = before; });
  delete process.env.TOKIO_WORKER_THREADS;
  assert.equal(await request(A), 200);
  assert.equal(await readFile(join(root, "users", A, "worker-threads"), "utf8"), "4");
  // A count set on the host is passed on; one that isn't a count is not.
  process.env.TOKIO_WORKER_THREADS = "2";
  assert.equal(await request(B), 200);
  assert.equal(await readFile(join(root, "users", B, "worker-threads"), "utf8"), "2");
  process.env.TOKIO_WORKER_THREADS = "many";
  assert.equal(await request(C), 200);
  assert.equal(await readFile(join(root, "users", C, "worker-threads"), "utf8"), "4");
});

test("a node with channels takes the place of a just-used node without channels", async (context) => {
  const { module, request, running, markedNode } = await host(context);
  assert.equal(await request(A), 200);
  assert.equal(await request(B), 200);
  await markedNode(F);
  await module.startKnownNodes([F]);
  assert.equal(running().length, 2);
  assert.ok(running().includes(F));
});

test("a node with channels takes the place of a node without channels even while that one serves requests", async (context) => {
  const { module, request, running, markedNode } = await host(context);
  assert.equal(await request(A), 200);
  assert.equal(await request(B), 200);
  const busy = [request(A, "slow_call"), request(B, "slow_call")];
  await markedNode(F);
  await module.startKnownNodes([F]);
  assert.ok(running().includes(F), running().join(","));
  await Promise.all(busy);
});

test("a node with channels that crashes is restarted until it runs, and /readyz reports it offline meanwhile", async (context) => {
  const { module, root, request, running, withChannels } = await host(context);
  await withChannels(F);
  assert.equal(await request(F), 200);
  assert.deepEqual(module.readiness?.(), { status: "ready", nodes: 1, maxNodes: 2, offline: 0, diskLow: false });
  // It crashes, and its first restarts fail.
  await writeFile(join(root, "users", F, "fail-start"), "");
  process.kill(Number(await readFile(join(root, "users", F, "pid"), "utf8")), "SIGKILL");
  await until(() => exists(join(root, "users", F, "failed-starts")));
  assert.deepEqual(running(), []);
  const whileOffline = module.readiness?.();
  await rm(join(root, "users", F, "fail-start"));
  await until(async () => running().includes(F));
  assert.deepEqual(whileOffline, { status: "degraded", nodes: 0, maxNodes: 2, offline: 1, diskLow: false });
  assert.deepEqual(module.readiness(), { status: "ready", nodes: 1, maxNodes: 2, offline: 0, diskLow: false });
});

test("a node with channels that keeps crashing right after it starts is restarted with growing delays", async (context) => {
  const { root, request, running, withChannels } = await host(context);
  await withChannels(F);
  assert.equal(await request(F), 200);
  const crash = async () => {
    const pid = Number(await readFile(join(root, "users", F, "pid"), "utf8"));
    const crashedAt = Date.now();
    process.kill(pid, "SIGKILL");
    await until(async () => running().includes(F) && Number(await readFile(join(root, "users", F, "pid"), "utf8")) !== pid);
    return Date.now() - crashedAt;
  };
  assert.ok(await crash() >= 900);
  assert.ok(await crash() >= 1_900);
});

test("an offline node with channels is tried again whatever stopped its last attempt", async (context) => {
  const { module, root, running, markedNode } = await host(context);
  await markedNode(F);
  // The retired list can't be read, so the attempt fails before the node starts.
  await writeFile(join(root, "retired"), "");
  await module.startKnownNodes([F]);
  assert.deepEqual(running(), []);
  assert.equal(module.readiness().offline, 1);
  await rm(join(root, "retired"));
  await until(async () => running().includes(F));
  assert.equal(module.readiness().offline, 0);
});

test("a channel a peer opened to the node marks it once the node's channels show it", async (context) => {
  const { request, marked, withChannels } = await host(context);
  assert.equal(await request(A), 200);
  assert.equal(await marked(A), false);
  await withChannels(A);
  assert.equal(await request(A, "list_channels"), 200);
  assert.equal(await marked(A), true);
});

test("a node whose channels can hold nothing more makes room once its user has stopped, and loses its marker", async (context) => {
  // Force-closed and settled on-chain (by either side), opened but not yet funded, and funding aborted by Fiber.
  for (const channels of [SETTLED_FORCE_CLOSE, SETTLED_REMOTE_CLOSE, UNFUNDED_CHANNEL, ABORTED_FUNDING]) {
    context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { request, running, marked, markedNode } = await host(context);
    await markedNode(F, channels);
    assert.equal(await request(F), 200);
    assert.equal(await request(A), 200);
    context.mock.timers.tick(FEW_MINUTES);
    assert.equal(await request(B), 200, JSON.stringify(channels));
    assert.deepEqual(running(), [A, B], JSON.stringify(channels));
    assert.equal(await marked(F), false);
    context.mock.timers.reset();
  }
});

test("a node whose channel is settling, or may have had its funding submitted, keeps running whatever CKB shows", async (context) => {
  // These nodes predate the funding record, so nothing shows their funding wasn't submitted.
  for (const channels of [SETTLING_FORCE_CLOSE, COLLABORATED_CHANNEL, COMMITTING_CHANNEL, THEIRS_SIGNED_CHANNEL, SIGNED_CHANNEL, BROADCAST_CHANNEL]) {
    context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { request, running, marked, markedNode } = await host(context);
    await markedNode(F, channels);
    assert.equal(await request(F), 200);
    assert.equal(await request(A), 200);
    context.mock.timers.tick(FEW_MINUTES);
    assert.equal(await request(B), 200);
    assert.deepEqual(running(), [B, F], JSON.stringify(channels));
    assert.equal(await marked(F), true);
    context.mock.timers.reset();
  }
});

test("a node waiting for its channel's funding keeps its node while its user is signing", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { request, running, withChannels } = await host(context);
  await withChannels(F, UNFUNDED_CHANNEL);
  assert.equal(await request(F, "open_channel_with_external_funding"), 200);
  assert.equal(await request(A), 200);
  context.mock.timers.tick(FEW_MINUTES - 60_000);
  assert.equal(await request(B), 200);
  assert.deepEqual(running(), [B, F]);
});

test("a node can be retired once its channels are finished and nothing of it is left on chain", async (context) => {
  const { module, root, chain, request, withChannels } = await host(context);
  const retire = () => module.withUserOperation(F, () => module.retireUser(F));
  await withChannels(F, [...SETTLED_FORCE_CLOSE, { ...CLOSED_CHANNEL[0], channel_outpoint: `${FUNDING_TX}01000000` }]);
  assert.equal(await request(F), 200);
  // The settlement, or the fee reserve, is still at the node's own key.
  chain.capacity = 62n * 100_000_000n;
  await assert.rejects(retire(), /still holds funds/);
  chain.capacity = 0n;
  chain.live.add(`${FUNDING_TX}:0x1`);
  await assert.rejects(retire(), /still on chain/);
  chain.live.clear();
  await withChannels(F, SETTLING_FORCE_CLOSE);
  await assert.rejects(retire(), /closure is incomplete/);
  // Funding aborted after the user's signed funding was handed over: the peer may still broadcast it. For a
  // channel the node's funding record doesn't cover (created before it began), any aborted funding that was built
  // counts.
  const aborted = { ...ABORTED_FUNDING[0], channel_id: `0x${"55".repeat(32)}`, channel_outpoint: `${FUNDING_TX}00000000` };
  await withChannels(F, [{ ...aborted, created_at: "0x1" }]);
  await assert.rejects(retire(), /aborted after it was signed/);
  const recorded = { ...aborted, created_at: LATER };
  // Fiber deletes a channel whose funding it aborts: a channel whose funding was handed over must still be
  // listed, and finished.
  await writeFile(join(root, "users", F, "keyway-funded-channels"), `since 1000\n0x${"55".repeat(32)}\n`);
  await withChannels(F, SETTLED_REMOTE_CLOSE);
  await assert.rejects(retire(), /aborted after it was signed/);
  await withChannels(F, [recorded]);
  await assert.rejects(retire(), /aborted after it was signed/);
  // An open the user never funded, aborted after its transaction was built, doesn't block retirement.
  await writeFile(join(root, "users", F, "keyway-funded-channels"), `since 1000\n0x${"55".repeat(32)}\n`);
  await withChannels(F, [{ ...CLOSED_CHANNEL[0], channel_id: `0x${"55".repeat(32)}`, created_at: LATER }, { ...recorded, channel_id: `0x${"66".repeat(32)}` }]);
  assert.deepEqual(await retire(), { retired: true, databasePreserved: true });
  assert.equal(await exists(join(root, "retired", F)), true);
});

test("a node handing its signed funding to Fiber is never stopped to make room, even for a node with channels", async (context) => {
  const { module, root, request, submit, running, markedNode, withChannels } = await host(context);
  assert.equal(await request(A), 200);
  assert.equal(await request(B), 200);
  await withChannels(A, WAITING_CHANNEL);
  await writeFile(join(root, "users", A, "slow-rpc"), "");
  await writeFile(join(root, "users", B, "slow-rpc"), "");
  const busy = [submit(A), request(B, "get_payment")];
  await new Promise((resolve) => setTimeout(resolve, 200));
  await markedNode(F);
  await module.startKnownNodes([F]);
  assert.deepEqual(running(), [A, F].sort());
  assert.deepEqual(await Promise.all(busy), [200, 502]);
});

test("a node without a marker that exits unexpectedly is started again, and marked if it holds a channel", async (context) => {
  const { root, request, running, marked, withChannels } = await host(context);
  assert.equal(await request(A), 200);
  // A peer opened a channel to it, which nothing has listed yet.
  await withChannels(A);
  assert.equal(await marked(A), false);
  const pid = Number(await readFile(join(root, "users", A, "pid"), "utf8"));
  process.kill(pid, "SIGKILL");
  await until(async () => running().includes(A) && Number(await readFile(join(root, "users", A, "pid"), "utf8")) !== pid);
  await until(() => marked(A));
});

test("a node that can't start never stops another node to make room for it", async (context) => {
  const { module, root, request, running, markedNode } = await host(context);
  assert.equal(await request(A), 200);
  assert.equal(await request(B), 200);
  // F's last restore was interrupted, so it can't start until an operator recovers it.
  await markedNode(F);
  await mkdir(join(root, "users", `${F}.previous`));
  await module.startKnownNodes([F]);
  assert.deepEqual(running(), [A, B]);
  assert.equal(module.readiness().offline, 1);
});

test("a Fiber binary that can't be run fails the start without stopping the host", async (context) => {
  const { request, running } = await host(context);
  process.env.FNN_PATH = "/nonexistent/fnn";
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const started = request(A);
  // The start gives up after a minute of waiting for the node's RPC.
  for (let second = 0; second < 70 && running().length === 0; second++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    context.mock.timers.tick(1_000);
  }
  assert.equal(await started, 502);
  assert.deepEqual(running(), []);
});

test("a slow channel setup step keeps its node only briefly, and never from a node with channels", async (context) => {
  // Fiber can take long to answer an open, for example when the peer doesn't accept it.
  {
    const { module, root, request, running, markedNode } = await host(context);
    assert.equal(await request(A), 200);
    assert.equal(await request(B), 200);
    for (const user of [A, B]) await writeFile(join(root, "users", user, "slow-rpc"), "");
    const slow = [request(A, "open_channel_with_external_funding"), request(B, "open_channel_with_external_funding")];
    await new Promise((resolve) => setTimeout(resolve, 200));
    await markedNode(F);
    await module.startKnownNodes([F]);
    assert.ok(running().includes(F), running().join(","));
    await Promise.all(slow);
  }
  {
    context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { root, request, running } = await host(context);
    assert.equal(await request(A), 200);
    assert.equal(await request(B), 200);
    assert.equal(await request(B, "connect_peer"), 200);
    context.mock.timers.tick(61_000);
    await writeFile(join(root, "users", A, "slow-rpc"), "");
    const slow = request(A, "open_channel_with_external_funding");
    await new Promise((resolve) => setTimeout(resolve, 200));
    // For half a minute A's request keeps it; after that, however long Fiber takes, a new user may take its place.
    assert.equal(await request(C), 502);
    context.mock.timers.tick(31_000);
    assert.equal(await request(C), 200);
    assert.deepEqual(running(), [B, C]);
    await slow;
  }
});

test("a call is given up once the API stops waiting for it", async (context) => {
  const { root, request } = await host(context);
  assert.equal(await request(A), 200);
  await writeFile(join(root, "users", A, "slow-rpc"), "");
  const gone = new AbortController();
  const startedAt = Date.now();
  const call = request(A, "open_channel_with_external_funding", gone.signal);
  setTimeout(() => gone.abort(), 100);
  assert.equal(await call, 502);
  assert.ok(Date.now() - startedAt < 1_000);
});

test("a restore that leaves a node with channels stopped has it started", async (context) => {
  const { module, running, markedNode } = await host(context);
  process.env.KEYWAY_MANAGED_BACKUP_KEY = "07".repeat(32);
  await markedNode(F);
  const { name } = await module.createSnapshot({ userId: F });
  // F wasn't running; its restored data has channels, so it must run.
  await module.withUserOperation(F, () => module.restoreUser(F, name));
  await until(async () => running().includes(F));
  assert.equal(module.readiness().offline, 0);
});

test("once its funding is submitted, a node keeps running and stays marked, even when a node with channels needs room", async (context) => {
  const { module, request, submit, running, marked, withChannels, markedNode } = await host(context);
  await withChannels(A, WAITING_CHANNEL);
  assert.equal(await request(A), 200);
  assert.equal(await request(B), 200);
  assert.equal(await submit(A), 200);
  await withChannels(A, SUBMITTED_CHANNEL);
  // B is used after A, so A is the least recently used.
  assert.equal(await request(B, "list_channels"), 200);
  await markedNode(F);
  await module.startKnownNodes([F]);
  assert.deepEqual(running(), [A, F].sort());
  assert.equal(await marked(A), true);
});

test("if the nodes to start can't be listed at boot, /readyz isn't ready and listing is tried again", async (context) => {
  const { module, root, running, markedNode } = await host(context);
  await markedNode(F);
  process.env.KEYWAY_MANAGED_DATA_DIR = join(root, "not-yet");
  await writeFile(join(root, "not-yet"), "");
  await module.bootKnownNodes();
  assert.equal(module.readiness().status, "degraded");
  await rm(join(root, "not-yet"));
  await rename(join(root, "users"), join(root, "not-yet"));
  await until(async () => running().includes(F));
  assert.equal(module.readiness().status, "ready");
});

test("a request the API gave up on while it waited starts no node", async (context) => {
  const { root, request, running } = await host(context);
  assert.equal(await request(A), 200);
  await writeFile(join(root, "users", A, "slow-rpc"), "");
  const first = request(A, "slow_call");
  const gone = new AbortController();
  const queued = request(B, "node_info", gone.signal);
  gone.abort();
  assert.equal(await queued, 502);
  await first;
  assert.deepEqual(running(), [A]);
});

test("a node with channels stopped for a snapshot counts as offline until it runs again", async (context) => {
  const { module, root, request, withChannels } = await host(context);
  process.env.KEYWAY_MANAGED_BACKUP_KEY = "07".repeat(32);
  await withChannels(F);
  assert.equal(await request(F), 200);
  await writeFile(join(root, "users", F, "fail-start"), "");
  await assert.rejects(module.withUserOperation(F, () => module.snapshotUser(F)));
  assert.equal(module.readiness().offline, 1);
  await rm(join(root, "users", F, "fail-start"));
  await until(async () => module.readiness().offline === 0);
});

test("signed funding the host recorded reaches Fiber even if the API stops waiting, and the node is marked first", async (context) => {
  const { root, request, submit, marked, withChannels } = await host(context);
  await withChannels(A, WAITING_CHANNEL);
  assert.equal(await request(A), 200);
  await writeFile(join(root, "users", A, "slow-rpc"), "");
  const gone = new AbortController();
  const handed = submit(A, WAITING_ID, gone.signal);
  await until(() => marked(A));
  gone.abort();
  assert.equal(await handed, 200);
  assert.equal(await exists(join(root, "users", A, "funding-received")), true);
  assert.ok((await readFile(join(root, "users", A, "keyway-funded-channels"), "utf8")).includes(WAITING_ID));
  assert.equal(await marked(A), true);
});

test("a node with a channel nothing has listed is marked as the host shuts down", async (context) => {
  const { module, request, marked, withChannels } = await host(context);
  assert.equal(await request(A), 200);
  await withChannels(A);
  assert.equal(await marked(A), false);
  await module.shutdown();
  assert.equal(await marked(A), true);
});

test("a node that no longer may hold channels after a failed restore isn't left counted as offline", async (context) => {
  const { module, root, request, withChannels } = await host(context);
  process.env.KEYWAY_MANAGED_BACKUP_KEY = "07".repeat(32);
  // A snapshot from before F had channels, of a node checked and not running (a node that was running may hold a
  // channel nothing listed), which can't start (it holds a fail-start file).
  await mkdir(join(root, "users", F), { recursive: true });
  await writeFile(join(root, "users", F, "keyway-channels-checked"), "");
  await writeFile(join(root, "users", F, "fail-start"), "");
  const { name } = await module.createSnapshot({ userId: F });
  await rm(join(root, "users", F, "fail-start"));
  assert.equal(await request(F), 200);
  await withChannels(F);
  assert.equal(await request(F, "list_channels"), 200);
  await assert.rejects(module.withUserOperation(F, () => module.restoreUser(F, name)));
  assert.equal(module.readiness().offline, 0);
});

test("a channel whose funding was never submitted counts as unfunded in any state Fiber can still abort", async (context) => {
  // A peer may sign the commitment before the user submits: the channel is then in SigningCommitment, unfunded.
  const notSubmitted = (channels: Array<{ state: unknown }>) => channels.map((channel, index) => ({ ...channel, channel_id: `0x${String(index + 1).padStart(64, "0")}`, created_at: LATER }));
  for (const channels of [COLLABORATED_CHANNEL, COMMITTING_CHANNEL, THEIRS_SIGNED_CHANNEL]) {
    context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { request, running, marked, withChannels } = await host(context);
    assert.equal(await request(F), 200);
    await withChannels(F, notSubmitted(channels));
    assert.equal(await request(A), 200);
    context.mock.timers.tick(FEW_MINUTES);
    assert.equal(await request(B), 200, JSON.stringify(channels));
    assert.deepEqual(running(), [A, B], JSON.stringify(channels));
    assert.equal(await marked(F), false);
    context.mock.timers.reset();
  }
  // Once its funding is submitted through the host, the same channel keeps the node running.
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { root, request, running, withChannels } = await host(context);
  assert.equal(await request(F), 200);
  const submitted = notSubmitted(COMMITTING_CHANNEL);
  await withChannels(F, submitted);
  const record = await readFile(join(root, "users", F, "keyway-funded-channels"), "utf8");
  await writeFile(join(root, "users", F, "keyway-funded-channels"), `${record}${submitted[0].channel_id}\n`);
  assert.equal(await request(A), 200);
  context.mock.timers.tick(FEW_MINUTES);
  assert.equal(await request(B), 200);
  assert.deepEqual(running(), [B, F]);
});

test("a node mid-submission keeps its marker through the host's shutdown check", async (context) => {
  const { module, root, request, submit, marked, withChannels } = await host(context);
  await withChannels(F, WAITING_CHANNEL);
  assert.equal(await request(F), 200);
  await writeFile(join(root, "users", F, "slow-rpc"), "");
  const handed = submit(F);
  await until(() => marked(F));
  await module.shutdown();
  assert.equal(await marked(F), true);
  await handed;
});

test("a funding submission for no channel waiting for it, or one Fiber refuses, protects and marks nothing", async (context) => {
  const { module, root, request, submit, running, marked, withChannels, markedNode } = await host(context);
  assert.equal(await request(A), 200);
  assert.equal(await request(B), 200);
  // A names a channel its node doesn't have, so the host refuses it; B's is waiting, but Fiber refuses the funding.
  assert.equal(await submit(A, `0x${"99".repeat(32)}`), 502);
  await withChannels(B, WAITING_CHANNEL);
  await writeFile(join(root, "users", B, "refuse-funding"), "");
  assert.equal(await submit(B), 200);
  assert.equal(await marked(A), false);
  assert.equal(await marked(B), false);
  assert.equal(await readFile(join(root, "users", B, "keyway-funded-channels"), "utf8").then((text) => text.includes(WAITING_ID)), false);
  // Neither keeps a node with channels from taking its place.
  await markedNode(F);
  await module.startKnownNodes([F]);
  assert.ok(running().includes(F), running().join(","));
});

test("V2 accepts signed funding after both commitments and records it before handing it to Fiber", async (context) => {
  const { root, request, submit, marked, withChannels } = await host(context);
  await withChannels(A, [{ ...WAITING_CHANNEL[0], channel_outpoint: `${FUNDING_TX}00000000`, state: { state_name: "SigningCommitment", state_flags: "OUR_COMMITMENT_SIGNED_SENT|THEIR_COMMITMENT_SIGNED_SENT|COMMITMENT_SIGNED_SENT" } }]);
  assert.equal(await request(A), 200);
  assert.equal(await submit(A), 200);
  assert.equal(await marked(A), true);
  assert.ok((await readFile(join(root, "users", A, "keyway-funded-channels"), "utf8")).includes(WAITING_ID));
  assert.equal(await readFile(join(root, "users", A, "funding-received"), "utf8"), "");
});

test("an opening is abandoned only until its signed funding is recorded, whatever Fiber remembers", async (context) => {
  const { module, root, request, submit, withChannels } = await host(context);
  const abandon = (params: unknown[] = [{ channel_id: WAITING_ID }]) => module
    .proxyUserRequest(A, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "abandon_channel", params })))
    .then(({ status }) => String(status), (error: Error) => error.message);
  const abandoned = () => readFile(join(root, "users", A, "abandoned"), "utf8").catch(() => "");
  await withChannels(A, WAITING_CHANNEL);
  assert.equal(await request(A), 200);
  // Unsigned: nothing was handed to Fiber, so the opening can go.
  assert.equal(await abandon(), "200");
  assert.equal(await abandoned(), "x");
  assert.equal(await submit(A), 200);
  // The stand-in Fiber would abandon it (as Fiber does once a restart has dropped its own marker): the host doesn't ask.
  assert.match(await abandon(), /already handed to Fiber/);
  assert.match(await abandon([]), /already handed to Fiber/);
  // A record that can't be read says nothing, so nothing is abandoned.
  const record = join(root, "users", A, "keyway-funded-channels");
  await rm(record);
  await mkdir(record);
  assert.match(await abandon([{ channel_id: `0x${"55".repeat(32)}` }]), /already handed to Fiber/);
  assert.equal(await abandoned(), "x");
});

test("funding Fiber fails on after sending it to the peer stays recorded and marked", async (context) => {
  const { root, request, submit, marked, withChannels } = await host(context);
  await withChannels(A, WAITING_CHANNEL);
  assert.equal(await request(A), 200);
  await writeFile(join(root, "users", A, "fail-after-sending"), "");
  assert.equal(await submit(A), 200);
  assert.equal(await marked(A), true);
  assert.ok((await readFile(join(root, "users", A, "keyway-funded-channels"), "utf8")).includes(WAITING_ID));
});

test("a funding submission is refused when the node's channels can't be read", async (context) => {
  const { module, root, request, submit, marked, withChannels } = await host(context);
  assert.equal(await request(A), 200);
  await withChannels(A, WAITING_CHANNEL);
  // The funding record can't be read, so whether the channel was handed funding before can't be checked.
  await rm(join(root, "users", A, "keyway-funded-channels"));
  await mkdir(join(root, "users", A, "keyway-funded-channels"));
  assert.equal(await submit(A), 502);
  assert.equal(await marked(A), false);
  // Refused as any other submission is, without the host's own error.
  const refusal = await module.proxyUserRequest(A, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "submit_signed_funding_tx", params: [{ channel_id: WAITING_ID, signed_funding_tx: {} }] }))).then(() => "", (error: Error) => error.message);
  assert.equal(refusal, "This channel isn't waiting for its funding");
});

test("a batch request is refused, so no call can slip past the host's checks", async (context) => {
  const { module, request, marked } = await host(context);
  assert.equal(await request(A), 200);
  const batch = Buffer.from(JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "submit_signed_funding_tx", params: [{ channel_id: WAITING_ID, signed_funding_tx: {} }] }]));
  await assert.rejects(module.proxyUserRequest(A, batch), /Batch requests/);
  assert.equal(await marked(A), false);
});

test("funding refused because Fiber no longer has the channel is undone", async (context) => {
  const { root, request, submit, marked, withChannels } = await host(context);
  await withChannels(A, WAITING_CHANNEL);
  assert.equal(await request(A), 200);
  await writeFile(join(root, "users", A, "channel-gone"), "");
  assert.equal(await submit(A), 200);
  assert.equal(await marked(A), false);
  assert.equal((await readFile(join(root, "users", A, "keyway-funded-channels"), "utf8")).includes(WAITING_ID), false);
});

test("a node whose submitted funding can never confirm, as a cell it spends was spent elsewhere, makes room", async (context) => {
  // The peer withheld its signatures and the account spent the funding's cell in another transaction.
  const stalled = [{ channel_id: WAITING_ID, is_acceptor: false, created_at: LATER, channel_outpoint: `${FUNDING_TX}00000000`, state: { state_name: "AwaitingTxSignatures", state_flags: "OUR_TX_SIGNATURES_SENT|TX_SIGNATURES_SENT" } }];
  const ready = [{ ...stalled[0], state: { state_name: "ChannelReady" } }];
  for (const outcome of ["still live", "spent elsewhere", "spent by the funding", "ready after one reading"] as const) {
    context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { root, chain, request, submit, running, marked, withChannels } = await host(context);
    await withChannels(F, WAITING_CHANNEL);
    assert.equal(await request(F), 200);
    assert.equal(await submit(F), 200);
    await withChannels(F, stalled);
    if (outcome !== "still live") chain.dead.add(`${FUNDING_INPUT_TX}:0x0`);
    if (outcome === "spent by the funding") chain.transactions.set(FUNDING_TX, "committed");
    assert.equal(await request(A), 200);
    context.mock.timers.tick(FEW_MINUTES);
    // One reading isn't believed: F keeps running.
    assert.equal(await request(B), 200, outcome);
    assert.deepEqual(running(), [B, F], outcome);
    // A minute later CKB says so again, unless the channel has become ready meanwhile.
    if (outcome === "ready after one reading") await withChannels(F, ready);
    context.mock.timers.tick(61_000);
    assert.equal(await request(C), 200, outcome);
    assert.deepEqual(running(), outcome === "spent elsewhere" ? [B, C] : [C, F], outcome);
    assert.equal(await marked(F), outcome !== "spent elsewhere", outcome);
    // The record stays, so retirement still waits for the channel.
    assert.ok((await readFile(join(root, "users", F, "keyway-funded-channels"), "utf8")).includes(WAITING_ID));
    context.mock.timers.reset();
  }
});

test("a node with channels whose start fails stops no other node again until it has run", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { module, root, request, running, markedNode } = await host(context);
  assert.equal(await request(A), 200);
  assert.equal(await request(B), 200);
  await markedNode(F);
  await writeFile(join(root, "users", F, "fail-start"), "");
  await module.startKnownNodes([F]);
  // Its first start took one node's place, and failed.
  assert.equal(running().length, 1);
  const stopped = [A, B].find((user) => !running().includes(user))!;
  assert.equal(await request(stopped), 200);
  // Its retries find no room, and stop nobody, even once the other nodes are past their first minute.
  await until(async () => (await readFile(join(root, "users", F, "failed-starts"), "utf8").catch(() => "")).length >= 1);
  context.mock.timers.tick(61_000);
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  assert.deepEqual(running(), [A, B]);
  assert.equal(module.readiness().offline, 1);
});

test("back-to-back requests can't keep renewing a node's protection while it serves them", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { root, request, running } = await host(context);
  assert.equal(await request(A), 200);
  assert.equal(await request(B, "node_info"), 200);
  assert.equal(await request(B, "connect_peer"), 200);
  context.mock.timers.tick(61_000);
  await writeFile(join(root, "users", A, "slow-rpc"), "");
  // A's user keeps a slow request in flight, each starting right after the last, for well over half a minute.
  for (let round = 0; round < 3; round++) {
    const slow = request(A, "open_channel_with_external_funding");
    await new Promise((resolve) => setTimeout(resolve, 100));
    context.mock.timers.tick(20_000);
    await slow;
  }
  const another = request(A, "open_channel_with_external_funding");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await request(C), 200);
  assert.deepEqual(running(), [B, C]);
  await another;
});

test("a node that exits unexpectedly and loses its slot meanwhile stays counted offline and is tried again", async (context) => {
  const { module, root, request, running } = await host(context);
  assert.equal(await request(A), 200);
  assert.equal(await request(B), 200);
  const pid = Number(await readFile(join(root, "users", A, "pid"), "utf8"));
  process.kill(pid, "SIGKILL");
  await until(async () => !running().includes(A));
  // Another user takes A's slot before A's restart: A may hold a channel nothing has listed yet.
  assert.equal(await request(C), 200);
  await until(async () => module.readiness().offline === 1);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.deepEqual(running(), [B, C]);
  assert.equal(module.readiness().offline, 1);
  assert.equal(await exists(join(root, "users", A, "keyway-channels-checked")), false);
});

test("signed funding is neither recorded nor sent if the API gives up while the node starts", async (context) => {
  const { root, submit, marked, withChannels } = await host(context);
  // F has a channel waiting for its funding, and its node is stopped and slow to start.
  await withChannels(F, WAITING_CHANNEL);
  await writeFile(join(root, "users", F, "keyway-channels-checked"), "");
  await writeFile(join(root, "users", F, "slow-start"), "");
  const gone = new AbortController();
  const handed = submit(F, WAITING_ID, gone.signal);
  setTimeout(() => gone.abort(), 300);
  assert.equal(await handed, 502);
  assert.equal(await exists(join(root, "users", F, "funding-received")), false);
  assert.equal(await marked(F), false);
  const record = await readFile(join(root, "users", F, "keyway-funded-channels"), "utf8").catch(() => "");
  assert.equal(record.includes(WAITING_ID), false);
});

test("a node that was running when the host was lost starts after the restart, even with a channel nothing listed", async (context) => {
  const { module, root, request, running, marked, withChannels } = await host(context);
  assert.equal(await request(A), 200);
  assert.equal(await marked(A), false);
  // A peer opens a channel to A while it runs, with no request through the host, so A is still unmarked.
  await withChannels(A);
  // A's data directory as losing the whole host leaves it (no exit handler, no shutdown check), as C's.
  await cp(join(root, "users", A), join(root, "users", C), { recursive: true });
  await module.startKnownNodes([C]);
  assert.ok(running().includes(C), running().join(","));
  assert.equal(await marked(C), true);
  assert.equal(module.readiness().status, "ready");
});

test("a node stopped for a snapshot that may hold a channel nothing listed stays offline until it runs again", async (context) => {
  const { module, root, request, running, withChannels } = await host(context);
  process.env.KEYWAY_MANAGED_BACKUP_KEY = "07".repeat(32);
  assert.equal(await request(A), 200);
  await withChannels(A);
  await writeFile(join(root, "users", A, "fail-start"), "");
  await assert.rejects(module.withUserOperation(A, () => module.snapshotUser(A)));
  assert.equal(module.readiness().offline, 1);
  await rm(join(root, "users", A, "fail-start"));
  await until(async () => module.readiness().offline === 0);
  assert.ok(running().includes(A));
});

test("a node isn't stopped to make room if its channels changed while it was checked", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { root, request, running } = await host(context);
  assert.equal(await request(F), 200);
  assert.equal(await request(A), 200);
  context.mock.timers.tick(FEW_MINUTES);
  // F holds nothing when it is checked, but meanwhile a peer opens a channel to it and F sends its funding signatures.
  const signed = [{ channel_id: `0x${"55".repeat(32)}`, is_acceptor: true, created_at: LATER, channel_outpoint: `${FUNDING_TX}00000000`, state: { state_name: "AwaitingTxSignatures", state_flags: "OUR_TX_SIGNATURES_SENT|TX_SIGNATURES_SENT" } }];
  await writeFile(join(root, "users", F, "advance-channels.json"), JSON.stringify(signed));
  assert.equal(await request(B), 200);
  assert.deepEqual(running(), [B, F]);
});

test("a channel a peer opened keeps its node running once past negotiation, as Fiber may fund it from the node's own CKB", async (context) => {
  const inbound = (channels: Array<Record<string, unknown>>) => channels.map((channel) => ({ ...channel, is_acceptor: true, channel_id: `0x${"66".repeat(32)}`, created_at: LATER }));
  const negotiating = [{ state: { state_name: "NegotiatingFunding", state_flags: "OUR_INIT_SENT|THEIR_INIT_SENT|INIT_SENT" } }];
  // Where Fiber leaves a channel after a peer's TxComplete with no funding transaction, which it can't leave.
  const prematurelyCompleted = [{ state: { state_name: "CollaboratingFundingTx", state_flags: "" } }];
  for (const channels of [negotiating, prematurelyCompleted, COLLABORATED_CHANNEL, COMMITTING_CHANNEL, THEIRS_SIGNED_CHANNEL]) {
    context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { request, running, marked, withChannels } = await host(context);
    assert.equal(await request(F), 200);
    await withChannels(F, inbound(channels));
    assert.equal(await request(A), 200);
    context.mock.timers.tick(FEW_MINUTES);
    assert.equal(await request(B), 200, JSON.stringify(channels));
    // Still negotiating, or stuck before collaborating, nothing of the node's is in it, so a peer stalling there
    // can't keep the node.
    const kept = channels !== negotiating && channels !== prematurelyCompleted;
    assert.deepEqual(running(), kept ? [B, F] : [A, B], JSON.stringify(channels));
    assert.equal(await marked(F), kept, JSON.stringify(channels));
    context.mock.timers.reset();
  }
});

test("funding recorded but never delivered can be submitted again while Fiber still waits for it, and stays recorded", async (context) => {
  const { root, request, submit, marked, withChannels } = await host(context);
  const record = () => readFile(join(root, "users", A, "keyway-funded-channels"), "utf8");
  await withChannels(A, WAITING_CHANNEL);
  assert.equal(await request(A), 200);
  // The connection to Fiber fails after the host recorded the funding: Fiber never got it.
  await writeFile(join(root, "users", A, "drop-funding"), "");
  assert.equal(await submit(A), 502);
  assert.equal(await exists(join(root, "users", A, "funding-received")), false);
  assert.ok((await record()).includes(WAITING_ID));
  assert.equal(await marked(A), true);
  await rm(join(root, "users", A, "drop-funding"));
  // A retry Fiber refuses in its checks leaves the record, as an earlier attempt may have reached the peer.
  await writeFile(join(root, "users", A, "refuse-funding"), "");
  assert.equal(await submit(A), 200);
  assert.ok((await record()).includes(WAITING_ID));
  assert.equal(await marked(A), true);
  await rm(join(root, "users", A, "refuse-funding"));
  await rm(join(root, "users", A, "funding-received"));
  // And a retry Fiber takes reaches it, recorded once.
  assert.equal(await submit(A), 200);
  assert.equal(await exists(join(root, "users", A, "funding-received")), true);
  assert.equal((await record()).split("\n").filter((line) => line.startsWith(WAITING_ID)).length, 1);
});

test("a node lost while it starts counts as running, as Fiber's network is up before its RPC", async (context) => {
  const { module, root, request, running, marked, withChannels } = await host(context);
  // A was checked earlier and holds nothing; its start is slow to answer RPC.
  await mkdir(join(root, "users", A), { recursive: true });
  await writeFile(join(root, "users", A, "keyway-channels-checked"), "");
  await writeFile(join(root, "users", A, "slow-start"), "");
  const started = request(A);
  await until(() => exists(join(root, "users", A, "pid")));
  // Meanwhile a peer opens a channel to it, and the host is lost: A's data directory as that leaves it, as C's.
  await withChannels(A);
  await cp(join(root, "users", A), join(root, "users", C), { recursive: true });
  assert.equal(await started, 200);
  await module.startKnownNodes([C]);
  assert.ok(running().includes(C), running().join(","));
  assert.equal(await marked(C), true);
});

test("a node whose start fails after Fiber created its store counts as offline; one that failed before doesn't", async (context) => {
  const { module, root, request } = await host(context);
  for (const user of [A, B]) {
    await mkdir(join(root, "users", user), { recursive: true });
    await writeFile(join(root, "users", user, "keyway-channels-checked"), "");
    await writeFile(join(root, "users", user, "fail-start"), "");
  }
  // A's store exists, so its network may have run before it failed; B's doesn't.
  await mkdir(join(root, "users", A, "fiber", "store"), { recursive: true });
  assert.equal(await request(A), 502);
  assert.equal(await request(B), 502);
  assert.equal(module.readiness().offline, 1);
  await rm(join(root, "users", A, "fail-start"));
  await until(async () => module.readiness().offline === 0);
  assert.ok(module.runningUsers().includes(A));
});

test("a funding retry spending other cells than the recorded attempt is never judged unable to confirm", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { module, root, chain, request, running, marked, withChannels } = await host(context);
  const submitSpending = (input: string) => module.proxyUserRequest(F, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "submit_signed_funding_tx", params: [{ channel_id: WAITING_ID, signed_funding_tx: { inputs: [{ previous_output: { tx_hash: input, index: "0x0" }, since: "0x0" }] } }] })))
    .then(({ status }) => status, () => 502);
  const other = `0x${"99".repeat(32)}`;
  await withChannels(F, WAITING_CHANNEL);
  assert.equal(await request(F), 200);
  // The first attempt is cut off on its way to Fiber; the retry carries other funding, which Fiber takes.
  await writeFile(join(root, "users", F, "drop-funding"), "");
  assert.equal(await submitSpending(other), 502);
  await rm(join(root, "users", F, "drop-funding"));
  assert.equal(await submitSpending(FUNDING_INPUT_TX), 200);
  // The peer withholds its signatures, and the first attempt's cell is spent elsewhere: that says nothing of the
  // funding Fiber has.
  await withChannels(F, [{ channel_id: WAITING_ID, is_acceptor: false, created_at: LATER, channel_outpoint: `${FUNDING_TX}00000000`, state: { state_name: "AwaitingTxSignatures", state_flags: "OUR_TX_SIGNATURES_SENT|TX_SIGNATURES_SENT" } }]);
  chain.dead.add(`${other}:0x0`);
  assert.equal(await request(A), 200);
  context.mock.timers.tick(FEW_MINUTES);
  assert.equal(await request(B), 200);
  context.mock.timers.tick(61_000);
  assert.equal(await request(C), 200);
  assert.deepEqual(running(), [C, F]);
  assert.equal(await marked(F), true);
  assert.ok((await readFile(join(root, "users", F, "keyway-funded-channels"), "utf8")).includes(WAITING_ID));
});

const IDLE = 15 * 60_000;

test("hibernation below capacity waits for inactivity, skips restart and wakes the same store on demand", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const h = await host(t);
  assert.equal(await h.request(A), 200);
  const dir = join(h.root, "users", A);
  const key = await readFile(join(dir, "ckb", "key"));
  const sentinel = join(dir, "fiber", "store", "history");
  await writeFile(sentinel, "preserved");
  t.mock.timers.tick(IDLE - 1);
  assert.equal(await h.module.hibernateIdleNodes(), 0);
  assert.equal(await h.request(A, "list_channels"), 200);
  t.mock.timers.tick(IDLE - 1);
  assert.equal(await h.module.hibernateIdleNodes(), 0);
  t.mock.timers.tick(1);
  assert.equal(await h.module.hibernateIdleNodes(), 1);
  assert.deepEqual(h.running(), []);
  assert.equal(await exists(join(dir, "keyway-running")), false);
  await h.module.startKnownNodes([A]);
  assert.deepEqual(h.running(), []);
  assert.equal(await h.request(A, "list_channels"), 200);
  assert.deepEqual(await readFile(join(dir, "ckb", "key")), key);
  assert.equal(await readFile(sentinel, "utf8"), "preserved");
  assert.deepEqual(await h.starts(), [A, A]);
});

test("hibernation keeps open, negotiating, shutting down, unsettled and uncertain channels awake", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const h = await host(t);
  await h.markedNode(A);
  await h.module.startKnownNodes([A]);
  t.mock.timers.tick(IDLE);
  for (const channels of [OPEN_CHANNEL, UNFUNDED_CHANNEL, SIGNED_CHANNEL, BROADCAST_CHANNEL,
    SETTLING_FORCE_CLOSE, [{ state: { state_name: "ShuttingDown" } }], [{}],
    [{ state: { state_name: "Closed", state_flags: "UNKNOWN" } }],
    [{ ...CLOSED_CHANNEL[0], pending_tlcs: [{}] }]]) {
    await h.withChannels(A, channels);
    assert.equal(await h.module.hibernateIdleNodes(), 0);
  }
  assert.equal(await h.marked(A), true);
  await h.withChannels(A, [...CLOSED_CHANNEL, ...SETTLED_FORCE_CLOSE, ...SETTLED_REMOTE_CLOSE]);
  assert.equal(await h.module.hibernateIdleNodes(), 1);
  assert.equal(await h.marked(A), false);
});

test("pending-only offers, RPC errors, malformed results and changes during the scan prevent hibernation", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const h = await host(t);
  await h.request(A);
  const dir = join(h.root, "users", A);
  t.mock.timers.tick(IDLE);
  await writeFile(join(dir, "pending-error"), "");
  assert.equal(await h.module.hibernateIdleNodes(), 0);
  await rm(join(dir, "pending-error"));
  for (const pending of [null, {}, UNFUNDED_CHANNEL]) {
    await writeFile(join(dir, "pending.json"), JSON.stringify(pending));
    assert.equal(await h.module.hibernateIdleNodes(), 0);
  }
  await writeFile(join(dir, "pending.json"), JSON.stringify(ABORTED_FUNDING));
  await writeFile(join(dir, "advance-channels.json"), JSON.stringify(OPEN_CHANNEL));
  assert.equal(await h.module.hibernateIdleNodes(), 0);
  await h.withChannels(A, []);
  assert.equal(await h.module.hibernateIdleNodes(), 1);
});

test("hibernation does not trust a missing channel after signed funding", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const h = await host(t);
  await h.withChannels(A, WAITING_CHANNEL);
  assert.equal(await h.submit(A), 200);
  await h.withChannels(A, []);
  t.mock.timers.tick(IDLE);
  assert.equal(await h.module.hibernateIdleNodes(), 0);
  await h.withChannels(A, [{ ...CLOSED_CHANNEL[0], channel_id: WAITING_ID }]);
  assert.equal(await h.module.hibernateIdleNodes(), 1);
});

test("idle sweeps respect busy users, never overlap and serialize wake-up behind shutdown", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const h = await host(t);
  await h.request(A);
  const dir = join(h.root, "users", A);
  await writeFile(join(dir, "slow-stop"), "");
  t.mock.timers.tick(IDLE);
  await h.module.withUserOperation(A, async () => {
    t.mock.timers.tick(IDLE);
    assert.equal(await h.module.hibernateIdleNodes(), 0);
  });
  assert.equal(await h.module.hibernateIdleNodes(), 0);
  t.mock.timers.tick(IDLE);
  const scan = h.module.hibernateIdleNodes();
  await until(() => exists(join(dir, "stopping")));
  assert.equal(await h.module.hibernateIdleNodes(), 0);
  const wake = h.request(A);
  assert.equal(await scan, 1);
  assert.equal(await wake, 200);
  assert.equal(await exists(join(dir, "keyway-running")), true);
  assert.deepEqual(h.running(), [A]);
});

test("a request completed during the idle scan cancels the stop, even if channels did not change", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const h = await host(t);
  await h.request(A);
  const dir = join(h.root, "users", A);
  await writeFile(join(dir, "pause-pending"), "");
  t.mock.timers.tick(IDLE);
  const scan = h.module.hibernateIdleNodes();
  await until(() => exists(join(dir, "scanning")));
  assert.equal(await h.request(A, "connect_peer"), 200);
  await rm(join(dir, "pause-pending"));
  assert.equal(await scan, 0);
  assert.deepEqual(h.running(), [A]);
});

const readyForRestart = {
  ...OPEN_CHANNEL[0], enabled: true, pubkey: "03" + "22".repeat(32), channel_id: WAITING_ID,
  channel_outpoint: FUNDING_TX + "00000000", latest_commitment_transaction_hash: FUNDING_TX,
  offered_tlc_balance: "0x0", received_tlc_balance: "0x0", local_balance: "0x101", remote_balance: "0x55",
  pending_tlcs: [{ status: { Outbound: "RemoveAckConfirmed" } }],
};

test("a planned restart freezes RPCs, survives a new host process and verifies channels before serving", async context => {
  const h = await host(context);
  await h.markedNode(A, [readyForRestart]);
  await h.module.bootKnownNodes();
  assert.equal((await h.module.prepareRestart()).channels, 1);
  assert.equal(h.module.readiness().status, "degraded");
  assert.equal(await h.request(A), 502);
  assert.equal((await h.module.cancelRestart()).phase, "serving");
  assert.equal(await h.request(A), 200);
  assert.equal((await h.module.prepareRestart()).phase, "prepared");
  await h.module.shutdown();
  const next = await import(`../managed-host/index.mjs?instance=${++instances}`) as typeof h.module;
  try {
    await next.bootKnownNodes();
    assert.equal(next.readiness().status, "ready");
    assert.deepEqual(next.runningUsers(), [A]);
    assert.equal(await exists(join(h.root, "users", ".restart.json")), false);
  } finally { await next.shutdown(); }
});

test("changed balances leave the replacement gated and the checkpoint intact", async context => {
  const h = await host(context);
  await h.markedNode(A, [readyForRestart]);
  await h.module.bootKnownNodes();
  await h.module.prepareRestart();
  await h.module.shutdown();
  await h.withChannels(A, [{ ...readyForRestart, local_balance: "0x102" }]);
  const next = await import(`../managed-host/index.mjs?instance=${++instances}`) as typeof h.module;
  try {
    await next.bootKnownNodes();
    assert.equal(next.readiness().status, "degraded");
    await assert.rejects(next.cancelRestart());
    assert.equal(await exists(join(h.root, "users", ".restart.json")), true);
  } finally { await next.shutdown(); }
});

test("restart refuses unknown, negotiating, disconnected, settling and in-flight state", async context => {
  const h = await host(context);
  await h.markedNode(A, [readyForRestart]);
  await h.module.bootKnownNodes();
  const dir = join(h.root, "users", A);
  for (const channels of [UNFUNDED_CHANNEL, SETTLING_FORCE_CLOSE, OPEN_CHANNEL,
    [{ ...readyForRestart, received_tlc_balance: "0x1" }],
    [{ ...readyForRestart, pending_tlcs: [{ status: { Inbound: "Committed" } }] }]]) {
    await h.withChannels(A, channels);
    await assert.rejects(h.module.prepareRestart());
    assert.equal(h.module.readiness().status, "ready");
  }
  await h.withChannels(A, [readyForRestart]);
  await writeFile(join(dir, "pending.json"), JSON.stringify(UNFUNDED_CHANNEL));
  await assert.rejects(h.module.prepareRestart(), /opening/);
  await writeFile(join(dir, "pending.json"), "[]");
  await writeFile(join(dir, "disconnected"), "");
  await assert.rejects(h.module.prepareRestart(), /disconnected/);
  assert.equal(await exists(join(h.root, "users", ".restart.json")), false);
});

test("a pinned host rejects an empty or different volume", async context => {
  const h = await host(context);
  const id = "test-volume-123456789";
  await assert.rejects(h.module.verifyVolume(id));
  await writeFile(join(h.root, "users", ".volume-id"), id + "\n");
  await assert.rejects(h.module.verifyVolume(id + "x"), /mismatch/);
  await h.module.verifyVolume(id);
});

test("a corrupt checkpoint keeps funded nodes watching but blocks new requests", async context => {
  const h = await host(context);
  await h.markedNode(A, [readyForRestart]);
  await writeFile(join(h.root, "users", ".restart.json"), "{");
  await h.module.bootKnownNodes();
  assert.deepEqual(h.running(), [A]);
  assert.equal(h.module.readiness().status, "degraded");
  assert.equal(await h.request(A), 502);
});
