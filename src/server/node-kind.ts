import { database, type DatabaseSql } from "./database.ts";

/**
 * A user who was given a browser node because no hosted node could be made for them stays on it: a hosted node made
 * later would be a different node, without their channels. Hosted users need no record, as a user who has a hosted
 * node is never refused it for lack of room for new ones.
 */
export async function assignedNodeKind(userId: string, connection?: DatabaseSql): Promise<"browser" | null> {
  const sql = connection ?? await database();
  const rows = await sql`select 1 from keyway_v2_browser_node_fallbacks where user_id = ${userId}`;
  return rows.length > 0 ? "browser" : null;
}

/** Records that the user's Fiber node runs in the browser from now on. Asking again changes nothing. */
export async function assignBrowserNode(userId: string, connection?: DatabaseSql): Promise<void> {
  const sql = connection ?? await database();
  await sql`insert into keyway_v2_browser_node_fallbacks (user_id) values (${userId}) on conflict (user_id) do nothing`;
}
