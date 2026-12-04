import assert from "node:assert/strict";
import test from "node:test";
import postgres from "postgres";
import { database, migrateDatabase } from "../src/server/database.ts";
import { copyManagedKeyBackups } from "../src/server/managed-key-backup.ts";

const target = process.env.KEYWAY_AUTH_TEST_DATABASE_URL;
const A = "a".repeat(64);
const B = "b".repeat(64);
const digest = (letter: string) => letter.repeat(64);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("hosted node keys are copied into the database once, and again only when they change", { skip: !target }, async (t) => {
  const admin = postgres(target!, { max: 1 });
  const name = `keyway_keycopy_${crypto.randomUUID().replaceAll("-", "")}`;
  await admin.unsafe(`create database ${name}`);
  const url = new URL(target!);
  url.pathname = `/${name}`;
  Object.assign(process.env, { NODE_ENV: "test", DATABASE_URL: url.toString() });
  const sql = await database();
  t.after(async () => {
    await sql.end({ timeout: 0 });
    await admin.unsafe(`drop database if exists ${name} with (force)`);
    await admin.end();
  });
  await migrateDatabase(sql);

  // A stand-in for the node host: what it lists, what it hands out, and every path it was asked for.
  const host = { keys: new Map<string, { digest: string; sealed: string } | "broken">(), asked: [] as string[], listStatus: 200, unreadable: 0 };
  const get = async (path: string) => {
    host.asked.push(path);
    if (path === "/key-backups") {
      return host.listStatus === 200
        ? json({ users: [...host.keys].map(([userId, copy]) => ({ userId, digest: copy === "broken" ? digest("f") : copy.digest })), unreadable: host.unreadable })
        : json({ error: "Not found" }, host.listStatus);
    }
    const copy = host.keys.get(/^\/users\/([0-9a-f]{64})\/key-backup$/.exec(path)?.[1] ?? "");
    if (!copy) return json({ error: "Not found" }, 404);
    return copy === "broken" ? json({ error: "Managed node failed" }, 502) : json(copy);
  };
  const rows = () => sql<Array<{ host_user: string; digest: string; sealed: string }>>`
    select host_user, digest, sealed from keyway_managed_key_backups order by host_user, created_at, digest`;

  // A host from before key copies answers 404 for the list: nothing is stored, and nothing fails.
  host.listStatus = 404;
  assert.deepEqual(await copyManagedKeyBackups({ get }), { supported: false, nodes: 0, copied: 0, failed: 0 });
  host.listStatus = 503;
  await assert.rejects(copyManagedKeyBackups({ get }), /did not list/);
  host.listStatus = 200;
  assert.deepEqual([...await rows()], []);

  host.keys.set(A, { digest: digest("1"), sealed: "sealed-a-1" });
  host.keys.set(B, { digest: digest("2"), sealed: "sealed-b-1" });
  assert.deepEqual(await copyManagedKeyBackups({ get }), { supported: true, nodes: 2, copied: 2, failed: 0 });
  assert.deepEqual([...await rows()], [
    { host_user: A, digest: digest("1"), sealed: "sealed-a-1" },
    { host_user: B, digest: digest("2"), sealed: "sealed-b-1" },
  ]);

  // Nothing changed: only the list is read, and nothing is stored again.
  host.asked.length = 0;
  assert.deepEqual(await copyManagedKeyBackups({ get }), { supported: true, nodes: 2, copied: 0, failed: 0 });
  assert.deepEqual(host.asked, ["/key-backups"]);

  // A changed key adds a row and keeps the old one. A node the host can't read doesn't stop the others.
  host.keys.set(A, { digest: digest("3"), sealed: "sealed-a-2" });
  host.keys.set("c".repeat(64), "broken");
  assert.deepEqual(await copyManagedKeyBackups({ get }), { supported: true, nodes: 3, copied: 1, failed: 1 });
  assert.deepEqual((await rows()).map((row) => `${row.host_user.slice(0, 1)}:${row.sealed}`), ["a:sealed-a-1", "a:sealed-a-2", "b:sealed-b-1"]);

  // Something that isn't a key copy is refused: an oversized body, and a list entry that names no node.
  host.keys.delete("c".repeat(64));
  host.keys.set(B, { digest: digest("4"), sealed: "x".repeat(16_385) });
  assert.deepEqual(await copyManagedKeyBackups({ get }), { supported: true, nodes: 2, copied: 0, failed: 1 });
  host.keys.set(B, { digest: digest("2"), sealed: "sealed-b-1" });
  host.keys.set("../etc", { digest: digest("5"), sealed: "sealed-x" });
  assert.deepEqual(await copyManagedKeyBackups({ get }), { supported: true, nodes: 2, copied: 0, failed: 1 });
  assert.equal((await rows()).length, 3);

  // Nodes whose keys the host could not read are reported as failed.
  host.keys.delete("../etc");
  host.unreadable = 2;
  assert.deepEqual(await copyManagedKeyBackups({ get }), { supported: true, nodes: 2, copied: 0, failed: 2 });
});
