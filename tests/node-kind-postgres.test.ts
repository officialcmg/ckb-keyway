import assert from "node:assert/strict";
import test from "node:test";
import postgres from "postgres";
import { database, migrateDatabase } from "../src/server/database.ts";
import { assignBrowserNode, assignedNodeKind, useBrowserNode } from "../src/server/node-kind.ts";

const target = process.env.KEYWAY_AUTH_TEST_DATABASE_URL;

test("a user sent to a browser node is recorded once and stays recorded; others have no record", { skip: !target }, async (t) => {
  const admin = postgres(target!, { max: 1 });
  const name = `keyway_nodekind_${crypto.randomUUID().replaceAll("-", "")}`;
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

  const [sent, other] = [crypto.randomUUID(), crypto.randomUUID()];
  assert.equal(await assignedNodeKind(sent), null);
  await assignBrowserNode(sent);
  const [{ created_at: first }] = await sql<Array<{ created_at: Date }>>`select created_at from keyway_v2_browser_node_fallbacks where user_id = ${sent}`;
  // Asking again changes nothing.
  await assignBrowserNode(sent);
  const rows = await sql<Array<{ created_at: Date }>>`select created_at from keyway_v2_browser_node_fallbacks where user_id = ${sent}`;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].created_at.getTime(), first.getTime());
  assert.equal(await assignedNodeKind(sent), "browser");
  assert.equal(await assignedNodeKind(other), null);

  // Sending a user to a browser node asks the host first. A user the host says has a hosted node stays hosted,
  // and nothing is recorded.
  const hostedUser = crypto.randomUUID();
  assert.equal(await useBrowserNode(hostedUser, { decline: async () => false }), "hosted");
  assert.equal(await assignedNodeKind(hostedUser), null);
  // One the host agrees to keep off hosted nodes is recorded.
  assert.equal(await useBrowserNode(other, { decline: async () => true }), "browser");
  assert.equal(await assignedNodeKind(other), "browser");
  // If the host can't be asked, or the record fails after it agreed, nothing is recorded and the failure is passed on.
  const unlucky = crypto.randomUUID();
  await assert.rejects(useBrowserNode(unlucky, { decline: async () => { throw new Error("host down"); } }), /host down/);
  await assert.rejects(useBrowserNode(unlucky, { decline: async () => true, assign: async () => { throw new Error("database down"); } }), /database down/);
  assert.equal(await assignedNodeKind(unlucky), null);
});
