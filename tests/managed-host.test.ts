import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  authorizationMatches,
  clearEmptyIdentity,
  completeDatabaseOperation,
  createCkbKey,
  createSnapshot,
  listKeyBackups,
  listSnapshots,
  managedUserId,
  openKeyBackup,
  sealKeyBackup,
  restoreSnapshot,
  requireCleanRestore,
  snapshotDigest,
  waitForExit,
  withUserOperation,
  requireClosedChannels,
  purgeRetiredUser,
  channelFinished as hostChannelFinished,
} from "../managed-host/index.mjs";
import { channelFinished as sweepChannelFinished } from "../src/sdk/browser/settlement-sweep.ts";

const USER = "a".repeat(64);
const ENCRYPTION_KEY = randomBytes(32);

test("retired node purge is exact, preserves other users and keeps the tombstone", async () => {
  const root = await mkdtemp(join(tmpdir(), "keyway-purge-test-"));
  const roots = { dataRoot: join(root, "users"), backupRoot: join(root, "backups"), retiredRoot: join(root, "retired") };
  const other = "b".repeat(64);
  try {
    for (const path of Object.values(roots)) await mkdir(path, { recursive: true });
    for (const id of [USER, other]) {
      await mkdir(join(roots.dataRoot, id));
      await mkdir(join(roots.backupRoot, id));
    }
    await assert.rejects(purgeRetiredUser(USER, roots), /Only a retired/);
    await assert.rejects(purgeRetiredUser("../users", roots), /invalid/);
    await writeFile(join(roots.retiredRoot, USER), "retired");
    await purgeRetiredUser(USER, roots);
    await assert.rejects(stat(join(roots.dataRoot, USER)));
    await assert.rejects(stat(join(roots.backupRoot, USER)));
    await stat(join(roots.dataRoot, other));
    await stat(join(roots.backupRoot, other));
    await stat(join(roots.retiredRoot, USER));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("node retirement rejects active, settling, or unknown channel states", () => {
  requireClosedChannels([]);
  requireClosedChannels([{ state: { state_name: "Closed", state_flags: "COOPERATIVE" } }]);
  assert.throws(() => requireClosedChannels([{ state: { state_name: "Closed", state_flags: "UNCOOPERATIVE_LOCAL|WAITING_ONCHAIN_SETTLEMENT" } }]), /preserve/);
  for (const state_name of ["ChannelReady", "ShuttingDown", "AwaitingTxSignatures", "Unknown"]) {
    assert.throws(() => requireClosedChannels([{ state: { state_name } }]), /preserve/);
  }
  assert.throws(() => requireClosedChannels(undefined), /preserve/);
});

test("a force-closed channel counts as finished once it has settled on-chain, read by flag, not by string", () => {
  // As Fiber 0.9.1's list_channels reports them: WAITING_ONCHAIN_SETTLEMENT goes once the close has settled.
  const closed = (state_flags: unknown) => [{ state: { state_name: "Closed", state_flags } }];
  for (const flags of ["UNCOOPERATIVE_LOCAL", "UNCOOPERATIVE_REMOTE", "FUNDING_ABORTED", "ABANDONED", "COOPERATIVE"]) {
    requireClosedChannels(closed(flags));
  }
  for (const flags of ["UNCOOPERATIVE_LOCAL|WAITING_ONCHAIN_SETTLEMENT", "UNCOOPERATIVE_REMOTE | WAITING_ONCHAIN_SETTLEMENT", ["WAITING_ONCHAIN_SETTLEMENT"], "UNCOOPERATIVE_LOCAL|WAITING_ONCHAIN_SETTLEMENT|ONCHAIN_SETTLEMENT_CONFIRMED"]) {
    assert.throws(() => requireClosedChannels(closed(flags)), /preserve/, String(flags));
  }
  // A channel still negotiating its funding isn't closed, so it still blocks retirement.
  assert.throws(() => requireClosedChannels([{ state: { state_name: "NEGOTIATING_FUNDING", state_flags: "AWAITING_EXTERNAL_FUNDING" } }]), /preserve/);
});

test("the hosted node and the settlement sweep agree on which channels are finished", () => {
  const states = [
    ["CHANNEL_READY", undefined], ["ChannelReady", undefined], ["NEGOTIATING_FUNDING", "AWAITING_EXTERNAL_FUNDING"],
    ["AWAITING_TX_SIGNATURES", "OUR_TX_SIGNATURES_SENT"], ["SHUTTING_DOWN", "WAITING_COMMITMENT_CONFIRMATION"],
    ["CLOSED", "COOPERATIVE"], ["Closed", "COOPERATIVE"], ["CLOSED", "UNCOOPERATIVE_LOCAL|WAITING_ONCHAIN_SETTLEMENT"],
    ["CLOSED", "UNCOOPERATIVE_LOCAL"], ["CLOSED", "UNCOOPERATIVE_REMOTE"], ["CLOSED", "UNCOOPERATIVE_REMOTE|WAITING_ONCHAIN_SETTLEMENT"],
    ["CLOSED", "UNCOOPERATIVE_LOCAL|WAITING_ONCHAIN_SETTLEMENT|ONCHAIN_SETTLEMENT_CONFIRMED"], ["CLOSED", "FUNDING_ABORTED"],
    ["CLOSED", "ABANDONED"], ["Closed", "UNCOOPERATIVE_LOCAL"], ["Closed", "UNCOOPERATIVE_LOCAL|WAITING_ONCHAIN_SETTLEMENT"],
    ["NegotiatingFunding", "AWAITING_EXTERNAL_FUNDING"], ["AwaitingTxSignatures", "OUR_TX_SIGNATURES_SENT"], ["CLOSED", undefined], ["CLOSED", ["WAITING_ONCHAIN_SETTLEMENT"]], ["CLOSED", "NOT_WAITING_ONCHAIN_SETTLEMENT_YET"],
  ] as const;
  for (const [state_name, state_flags] of states) {
    const channel = { state: { state_name, state_flags } };
    assert.equal(hostChannelFinished(channel), sweepChannelFinished(channel as never), `${state_name} ${String(state_flags)}`);
  }
  assert.equal(hostChannelFinished({ state: { state_name: "CLOSED", state_flags: "UNCOOPERATIVE_LOCAL" } }), true);
  assert.equal(hostChannelFinished({ state: { state_name: "CLOSED", state_flags: "UNCOOPERATIVE_LOCAL|WAITING_ONCHAIN_SETTLEMENT" } }), false);
});

test("managed database operations report success only after the node resumes", async () => {
  const events: string[] = [];
  const result = await completeDatabaseOperation(
    async () => { events.push("database"); return { restored: true }; },
    async () => { events.push("resume"); },
  );
  assert.deepEqual(result, { restored: true });
  assert.deepEqual(events, ["database", "resume"]);
  await assert.rejects(completeDatabaseOperation(
    async () => ({ restored: true }),
    async () => { throw new Error("node startup failed"); },
  ), /node startup failed/);
  let resumed = false;
  await assert.rejects(completeDatabaseOperation(
    async () => { throw new Error("snapshot failed"); },
    async () => { resumed = true; },
  ), /snapshot failed/);
  assert.equal(resumed, true);
});

test("managed database operations serialize per user without blocking other users", async () => {
  const events: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const first = withUserOperation(USER, async () => {
    events.push("snapshot");
    await gate;
    throw new Error("snapshot failed");
  });
  const failure = assert.rejects(first, /snapshot failed/);
  const next = withUserOperation(USER, async () => { events.push("rpc"); });
  await withUserOperation("b".repeat(64), async () => { events.push("other user"); });
  assert.deepEqual(events, ["snapshot", "other user"]);
  release();
  await failure;
  await next;
  assert.deepEqual(events, ["snapshot", "other user", "rpc"]);
});

test("managed shutdown waits for actual exit after forced termination", async (context) => {
  const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); process.send('ready'); setInterval(()=>{},1000)"], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  context.after(() => { child.kill("SIGKILL"); });
  await once(child, "message");
  await waitForExit(child, 10);
  assert.equal(child.signalCode, "SIGKILL");
});

async function fixture(context: { after: (fn: () => Promise<void>) => void }) {
  const workspace = await mkdtemp(join(tmpdir(), "keyway-managed-backup-"));
  context.after(() => rm(workspace, { recursive: true, force: true }));
  const dataDir = join(workspace, "users", USER);
  const root = join(workspace, "backups", USER);
  await mkdir(join(dataDir, "ckb"), { recursive: true });
  return { workspace, dataDir, root };
}

test("managed host uses stable opaque user directories", () => {
  const id = managedUserId("user-test-123");
  assert.match(id, /^[0-9a-f]{64}$/);
  assert.equal(id, managedUserId("user-test-123"));
  assert.notEqual(id, managedUserId("user-test-456"));
});

test("managed host requires an exact bearer token", () => {
  assert.equal(authorizationMatches("Bearer secret", "secret"), true);
  assert.equal(authorizationMatches("Bearer wrong", "secret"), false);
  assert.equal(authorizationMatches(undefined, "secret"), false);
});

test("managed host creates one private persistent CKB key", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "keyway-managed-host-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "key");
  await createCkbKey(path);
  const first = await readFile(path, "utf8");
  await createCkbKey(path);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(await readFile(path, "utf8"), first);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test("managed host snapshots and restores durable node state", async (context) => {
  const { dataDir, root } = await fixture(context);
  const keyPath = join(dataDir, "ckb", "key");
  await createCkbKey(keyPath);
  await writeFile(join(dataDir, "fiber.db"), "channel-state");

  const snapshot = await createSnapshot({ userId: USER, dataDir, root, encryptionKey: ENCRYPTION_KEY });
  assert.match(snapshot.name, /^snap-\d+$/);
  assert.equal(snapshot.digest.length, 64);
  assert.equal(snapshot.bytes, (await stat(keyPath)).size + "channel-state".length);
  assert.equal((await listSnapshots({ userId: USER, root })).length, 1);
  assert.equal((await readFile(join(root, `${snapshot.name}.enc`))).includes(await readFile(keyPath)), false);

  await writeFile(join(dataDir, "fiber.db"), "overwritten");
  await rm(keyPath);
  await restoreSnapshot({ userId: USER, dataDir, root, name: snapshot.name, encryptionKey: ENCRYPTION_KEY });
  assert.equal(await readFile(join(dataDir, "fiber.db"), "utf8"), "channel-state");
  assert.equal((await stat(keyPath)).mode & 0o777, 0o600);
});

test("managed host rejects a tampered snapshot before overwriting live state", async (context) => {
  const { dataDir, root } = await fixture(context);
  await writeFile(join(dataDir, "fiber.db"), "channel-state");
  const snapshot = await createSnapshot({ userId: USER, dataDir, root, encryptionKey: ENCRYPTION_KEY });

  await assert.rejects(
    restoreSnapshot({ userId: USER, dataDir, root, name: snapshot.name, encryptionKey: randomBytes(32) }),
    /authenticate/,
  );
  assert.equal(await readFile(join(dataDir, "fiber.db"), "utf8"), "channel-state");
  await writeFile(join(root, `${snapshot.name}.enc`), "tampered");
  await assert.rejects(
    restoreSnapshot({ userId: USER, dataDir, root, name: snapshot.name, encryptionKey: ENCRYPTION_KEY }),
  );
  assert.equal(await readFile(join(dataDir, "fiber.db"), "utf8"), "channel-state");
  await assert.rejects(
    restoreSnapshot({ userId: USER, dataDir, root, name: "../escape", encryptionKey: ENCRYPTION_KEY }),
    /valid managed Fiber snapshot name/,
  );
});

test("an interrupted restore preserves old state and blocks startup or another restore", async (context) => {
  const { dataDir, root } = await fixture(context);
  await writeFile(join(dataDir, "fiber.db"), "current-state");
  const snapshot = await createSnapshot({ userId: USER, dataDir, root, encryptionKey: ENCRYPTION_KEY });
  await rename(dataDir, `${dataDir}.previous`);
  await assert.rejects(requireCleanRestore(dataDir), /operator recovery/);
  await assert.rejects(
    restoreSnapshot({ userId: USER, dataDir, root, name: snapshot.name, encryptionKey: ENCRYPTION_KEY }),
    /operator recovery/,
  );
  assert.equal(await readFile(join(`${dataDir}.previous`, "fiber.db"), "utf8"), "current-state");
  await assert.rejects(stat(dataDir), { code: "ENOENT" });
});

test("managed host can restore a pre-encryption snapshot", async (context) => {
  const { dataDir, root } = await fixture(context);
  const name = "snap-1";
  await mkdir(join(root, name), { recursive: true });
  await writeFile(join(root, name, "fiber.db"), "legacy-state");
  await writeFile(join(root, `${name}.json`), JSON.stringify({
    digest: await snapshotDigest(join(root, name)),
    bytes: "legacy-state".length,
    createdAt: new Date().toISOString(),
  }));
  await restoreSnapshot({ userId: USER, dataDir, root, name, encryptionKey: ENCRYPTION_KEY });
  assert.equal(await readFile(join(dataDir, "fiber.db"), "utf8"), "legacy-state");
});

test("managed host keeps bounded backup generations and enforces a size limit", async (context) => {
  const { dataDir, root } = await fixture(context);
  await writeFile(join(dataDir, "fiber.db"), "state");
  for (let generation = 0; generation < 4; generation += 1) {
    await createSnapshot({ userId: USER, dataDir, root, keep: 2, limitBytes: 64, encryptionKey: ENCRYPTION_KEY });
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.equal((await listSnapshots({ userId: USER, root })).length, 2);
  await assert.rejects(
    createSnapshot({ userId: USER, dataDir, root, limitBytes: 1, encryptionKey: ENCRYPTION_KEY }),
    /backup size limit/,
  );
});

test("the host reads a node's CKB key in FNN's plain and encrypted formats", async () => {
  const { readSettlementKey } = await import("../managed-host/index.mjs");
  const { scryptSync, createCipheriv, randomBytes } = await import("node:crypto");
  const { mkdir: makeDir, writeFile: write, mkdtemp: makeTemp } = await import("node:fs/promises");
  const root = await makeTemp(join(tmpdir(), "keyway-settlement-"));
  process.env.KEYWAY_MANAGED_DATA_DIR = root;
  const user = "ab".repeat(32);
  await makeDir(join(root, user, "ckb"), { recursive: true });
  const key = randomBytes(32);

  await write(join(root, user, "ckb", "key"), key.toString("hex"));
  assert.equal(await readSettlementKey(user, "password"), key.toString("hex"));

  // FNN 0.9.1: version 0, 16-byte salt, 12-byte nonce, AES-256-GCM ciphertext with the tag, scrypt(N=2^17, r=8, p=1).
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", scryptSync("password", salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 }), nonce);
  const sealed = Buffer.concat([cipher.update(key), cipher.final(), cipher.getAuthTag()]);
  await write(join(root, user, "ckb", "key"), Buffer.concat([Buffer.from([0]), salt, nonce, sealed]));
  assert.equal(await readSettlementKey(user, "password"), key.toString("hex"));
  await assert.rejects(() => readSettlementKey(user, "wrong"));
});

test("a sealed key copy opens to the same key files, only for its user and only with the backup key", async (context) => {
  const dataRoot = await mkdtemp(join(tmpdir(), "keyway-key-copy-test-"));
  context.after(() => rm(dataRoot, { recursive: true, force: true }));
  const other = "b".repeat(64);
  const ckbKey = randomBytes(61);
  const identity = randomBytes(32);
  await mkdir(join(dataRoot, USER, "ckb"), { recursive: true });
  await mkdir(join(dataRoot, USER, "fiber", "store"), { recursive: true });
  await writeFile(join(dataRoot, USER, "ckb", "key"), ckbKey);
  await writeFile(join(dataRoot, USER, "fiber", "sk"), identity);
  await writeFile(join(dataRoot, USER, "fiber", "store", "channels"), "channel-state");
  // A node folder with no key yet, and something that isn't a node folder.
  await mkdir(join(dataRoot, other));
  await mkdir(join(dataRoot, "not-a-user"));

  const dataDir = join(dataRoot, USER);
  const copy = await sealKeyBackup({ userId: USER, dataDir, encryptionKey: ENCRYPTION_KEY });
  assert.ok(copy);
  assert.match(copy.digest, /^[0-9a-f]{64}$/);
  for (const secret of [ckbKey, identity]) {
    assert.equal(copy.sealed.includes(secret.toString("base64")), false);
    assert.equal(copy.sealed.includes(secret.toString("hex")), false);
  }
  const opened = openKeyBackup({ userId: USER, sealed: copy.sealed, encryptionKey: ENCRYPTION_KEY });
  assert.deepEqual(Object.keys(opened), ["ckb/key", "fiber/sk"]);
  assert.deepEqual(opened["ckb/key"], ckbKey);
  assert.deepEqual(opened["fiber/sk"], identity);
  assert.equal(JSON.stringify(Object.values(opened).map(String)).includes("channel-state"), false);

  assert.throws(() => openKeyBackup({ userId: other, sealed: copy.sealed, encryptionKey: ENCRYPTION_KEY }));
  assert.throws(() => openKeyBackup({ userId: USER, sealed: copy.sealed, encryptionKey: randomBytes(32) }));
  const tampered = JSON.parse(copy.sealed);
  const flipped = Buffer.from(tampered.data, "base64");
  flipped[0] ^= 1;
  tampered.data = flipped.toString("base64");
  assert.throws(() => openKeyBackup({ userId: USER, sealed: JSON.stringify(tampered), encryptionKey: ENCRYPTION_KEY }));

  // The digest names the keys: the same while they are, different once one changes, and not derivable without the key.
  const again = await sealKeyBackup({ userId: USER, dataDir, encryptionKey: ENCRYPTION_KEY });
  assert.equal(again?.digest, copy.digest);
  assert.notEqual(again?.sealed, copy.sealed);
  assert.notEqual((await sealKeyBackup({ userId: USER, dataDir, encryptionKey: randomBytes(32) }))?.digest, copy.digest);
  assert.deepEqual(await listKeyBackups({ dataRoot, encryptionKey: ENCRYPTION_KEY }), { users: [{ userId: USER, digest: copy.digest }], unreadable: 0 });
  assert.equal(await sealKeyBackup({ userId: other, dataDir: join(dataRoot, other), encryptionKey: ENCRYPTION_KEY }), undefined);

  await writeFile(join(dataRoot, USER, "ckb", "key"), randomBytes(61));
  const changed = await sealKeyBackup({ userId: USER, dataDir, encryptionKey: ENCRYPTION_KEY });
  assert.notEqual(changed?.digest, copy.digest);

  // Before Fiber has made its identity key, the copy holds the CKB key alone.
  await rm(join(dataRoot, USER, "fiber", "sk"));
  const early = await sealKeyBackup({ userId: USER, dataDir, encryptionKey: ENCRYPTION_KEY });
  assert.deepEqual(Object.keys(openKeyBackup({ userId: USER, sealed: early!.sealed, encryptionKey: ENCRYPTION_KEY })), ["ckb/key"]);
  assert.deepEqual(await listKeyBackups({ dataRoot: join(dataRoot, "missing"), encryptionKey: ENCRYPTION_KEY }), { users: [], unreadable: 0 });

  // A node whose key can't be read is counted, and the others are still listed.
  await mkdir(join(dataRoot, other, "ckb", "key"), { recursive: true });
  const listed = await listKeyBackups({ dataRoot, encryptionKey: ENCRYPTION_KEY });
  assert.deepEqual(listed, { users: [{ userId: USER, digest: early!.digest }], unreadable: 1 });
});

// On 2026-12-12 the host's disk filled. What follows is what that left behind, and what each start now does with it.

test("a CKB key is written whole or not at all, and an empty key file is replaced", async (context) => {
  const { dataDir } = await fixture(context);
  const path = join(dataDir, "ckb", "key");
  await createCkbKey(path);
  const first = await readFile(path, "utf8");
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  // Nothing but the key is left beside it.
  assert.deepEqual(await readdir(join(dataDir, "ckb")), ["key"]);
  // A key that exists is never replaced.
  await createCkbKey(path);
  assert.equal(await readFile(path, "utf8"), first);
  // A full disk left an empty file where the key belongs: it holds no key, so one is made.
  await writeFile(path, "");
  await createCkbKey(path);
  assert.match(await readFile(path, "utf8"), /^[0-9a-f]{64}$/);
  assert.deepEqual(await readdir(join(dataDir, "ckb")), ["key"]);
});

test("an empty identity key file is removed so Fiber can make one; a real one is never touched", async (context) => {
  const { dataDir } = await fixture(context);
  assert.equal(await clearEmptyIdentity(dataDir), false);
  await mkdir(join(dataDir, "fiber"));
  await writeFile(join(dataDir, "fiber", "sk"), "");
  assert.equal(await clearEmptyIdentity(dataDir), true);
  await assert.rejects(stat(join(dataDir, "fiber", "sk")), { code: "ENOENT" });
  const identity = randomBytes(32);
  await writeFile(join(dataDir, "fiber", "sk"), identity);
  assert.equal(await clearEmptyIdentity(dataDir), false);
  assert.deepEqual(await readFile(join(dataDir, "fiber", "sk")), identity);
});

test("a snapshot record cut short, or an archive without a record, stops nothing and is cleared by the next snapshot", async (context) => {
  const { dataDir, root } = await fixture(context);
  await createCkbKey(join(dataDir, "ckb", "key"));
  await writeFile(join(dataDir, "fiber.db"), "channel-state");
  const good = await createSnapshot({ userId: USER, dataDir, root, encryptionKey: ENCRYPTION_KEY });
  // What a full disk leaves: a record of no bytes beside its archive, and an archive with no record at all.
  await writeFile(join(root, "snap-1.json"), "");
  await writeFile(join(root, "snap-1.enc"), randomBytes(64));
  await writeFile(join(root, "snap-2.enc"), randomBytes(64));
  assert.deepEqual((await listSnapshots({ userId: USER, root })).map((snapshot) => snapshot.name), [good.name]);

  const next = await createSnapshot({ userId: USER, dataDir, root, encryptionKey: ENCRYPTION_KEY });
  assert.deepEqual((await readdir(root)).sort(), [`${good.name}.enc`, `${good.name}.json`, `${next.name}.enc`, `${next.name}.json`].sort());
  // Only the newest few readable snapshots are kept, however many attempts there were.
  for (let attempt = 0; attempt < 5; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 2));
    await createSnapshot({ userId: USER, dataDir, root, encryptionKey: ENCRYPTION_KEY, keep: 2 });
  }
  assert.equal((await readdir(root)).length, 4);
  const [older, newer] = await listSnapshots({ userId: USER, root });
  await restoreSnapshot({ userId: USER, dataDir, root, name: newer.name, encryptionKey: ENCRYPTION_KEY });
  assert.ok(older.name < newer.name);
});

test("a snapshot in the older folder form is never cleared for a damaged record: it can still be read", async (context) => {
  const { dataDir, root } = await fixture(context);
  await createCkbKey(join(dataDir, "ckb", "key"));
  await writeFile(join(dataDir, "fiber.db"), "channel-state");
  // An old snapshot kept as a folder, whose record a full disk cut short.
  await mkdir(join(root, "snap-5", "ckb"), { recursive: true });
  await writeFile(join(root, "snap-5", "fiber.db"), "older channel-state");
  await writeFile(join(root, "snap-5.json"), "");
  for (let attempt = 0; attempt < 4; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 2));
    await createSnapshot({ userId: USER, dataDir, root, encryptionKey: ENCRYPTION_KEY, keep: 2 });
  }
  assert.equal(await readFile(join(root, "snap-5", "fiber.db"), "utf8"), "older channel-state");
  // The two newest readable snapshots, and the folder with its record.
  assert.equal((await readdir(root)).length, 6);
});
