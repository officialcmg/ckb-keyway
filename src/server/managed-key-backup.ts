import { database, type DatabaseSql } from "./database.ts";
import { managedHostGet } from "./managed-node.ts";

const ID = /^[0-9a-f]{64}$/;
// A sealed copy holds two short key files; anything much larger is not one.
const MAX_SEALED_LENGTH = 16_384;
const CHECK_EVERY_MS = 10 * 60_000;

export interface KeyBackupCopy {
  /** False when the host is a version from before it could hand out key copies. */
  supported: boolean;
  /** Nodes on the host that have keys. */
  nodes: number;
  /** Copies stored by this run. */
  copied: number;
  /** Nodes whose copy could not be fetched or stored this run. */
  failed: number;
}

/**
 * Stores a sealed copy of every hosted node's keys that the database doesn't hold yet. The host seals each copy
 * with a key the API never has, so the database holds nothing it can open. Each node's keys are copied once and
 * again only if they change; nothing is ever replaced or removed, so the row to restore from is a node's newest.
 * The point is the nightly off-site database backup: with these rows in it, the keys outlive the host's disk.
 */
export async function copyManagedKeyBackups(deps: { get?: (path: string) => Promise<Response>; sql?: DatabaseSql } = {}): Promise<KeyBackupCopy> {
  const get = deps.get ?? managedHostGet;
  const listing = await get("/key-backups");
  if (listing.status === 404) return { supported: false, nodes: 0, copied: 0, failed: 0 };
  if (!listing.ok) throw new Error(`The node host did not list its key copies (${listing.status})`);
  const body: unknown = await listing.json().catch(() => null);
  const { users, unreadable } = body && typeof body === "object" ? body as { users?: unknown; unreadable?: unknown } : {};
  if (!Array.isArray(users)) throw new Error("The node host returned no list of key copies");
  const listed = users.filter((entry): entry is { userId: string; digest: string } =>
    Boolean(entry) && typeof entry === "object" && ID.test((entry as { userId?: unknown }).userId as string) && ID.test((entry as { digest?: unknown }).digest as string));

  const sql = deps.sql ?? await database();
  const held = new Set((await sql<Array<{ host_user: string; digest: string }>>`select host_user, digest from keyway_managed_key_backups`)
    .map((row) => `${row.host_user}:${row.digest}`));
  let copied = 0;
  // Nodes whose keys the host could not read count as failed, with list entries that name no node.
  let failed = users.length - listed.length + (Number.isSafeInteger(unreadable) && (unreadable as number) > 0 ? unreadable as number : 0);
  for (const { userId, digest } of listed) {
    if (held.has(`${userId}:${digest}`)) continue;
    try {
      const response = await get(`/users/${userId}/key-backup`);
      if (!response.ok) throw new Error(`status ${response.status}`);
      const copy = await response.json() as { digest?: unknown; sealed?: unknown };
      if (typeof copy.digest !== "string" || !ID.test(copy.digest) || typeof copy.sealed !== "string" || copy.sealed.length === 0 || copy.sealed.length > MAX_SEALED_LENGTH) {
        throw new Error("not a key copy");
      }
      // The keys may have changed since the list was made; the copy is stored under the digest it came with.
      const stored = await sql`
        insert into keyway_managed_key_backups (host_user, digest, sealed) values (${userId}, ${copy.digest}, ${copy.sealed})
        on conflict (host_user, digest) do nothing
      `;
      copied += stored.count;
    } catch (error) {
      failed += 1;
      console.warn("[keyway] could not copy a hosted node's keys", { node: userId.slice(0, 8), cause: error instanceof Error ? error.message.slice(0, 120) : "unknown error" });
    }
  }
  return { supported: true, nodes: listed.length, copied, failed };
}

/**
 * Copies hosted nodes' keys every ten minutes in this process when the node host is configured, so a new node's
 * keys are in the database soon after it is made. Returns a function that stops it.
 */
export function startManagedKeyBackups(env: NodeJS.ProcessEnv = process.env): () => void {
  if (!env.KEYWAY_MANAGED_FIBER_HOST_URL) return () => undefined;
  let unsupportedLogged = false;
  const run = () => void copyManagedKeyBackups()
    .then((result) => {
      if (!result.supported) {
        if (!unsupportedLogged) console.warn("[keyway] the node host is a version that can't hand out key copies yet; hosted node keys are not being copied");
        unsupportedLogged = true;
      } else if (result.copied > 0) {
        console.info("[keyway] copied hosted node keys into the database", { nodes: result.nodes, copied: result.copied });
      }
    })
    .catch((error) => console.warn("[keyway] could not copy hosted node keys", error instanceof Error ? error.message.slice(0, 120) : "unknown error"));
  const first = setTimeout(run, 60_000);
  const timer = setInterval(run, CHECK_EVERY_MS);
  first.unref?.();
  timer.unref?.();
  return () => { clearTimeout(first); clearInterval(timer); };
}
