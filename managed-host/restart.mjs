import { createHash } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";

function requireSafe(ok, reason) {
  if (!ok) throw new Error(reason);
}

const key = value => {
  requireSafe(typeof value === "string" && /^(0x)?0[23][a-f0-9]{64}$/i.test(value), "invalid identity");
  return value.toLowerCase().replace(/^0x/, "");
};
const amount = value => {
  requireSafe(typeof value === "string" && /^(0x[0-9a-f]+|[0-9]+)$/i.test(value), "invalid balance");
  return BigInt(value).toString();
};

// Compare canonical, order-independent fingerprints. No keys or RPC payloads go in the journal.
export async function inventory({ nodes, rpc, finished, protectedIds, idle }) {
  requireSafe(idle(), "host busy");
  const rows = [];
  const entries = [...nodes];
  async function inspect([id, node]) {
    const call = (method, params = []) => rpc(node, method, params);
    const pending = (await call("list_channels", [{ only_pending: true }]))?.channels;
    requireSafe(Array.isArray(pending) && pending.every(finished), "opening pending");
    const all = (await call("list_channels", [{ include_closed: true }]))?.channels;
    requireSafe(Array.isArray(all), "missing history");
    const known = new Set(all.map(c => c.channel_id?.toLowerCase()));
    for (const signed of await protectedIds(id)) requireSafe(known.has(signed), "unresolved funding");
    const active = all.filter(c => !finished(c));
    if (!active.length) return;
    const identity = key((await call("node_info")).pubkey);
    const peers = new Set((await call("list_peers")).peers.map(p => key(p.pubkey)));
    for (const c of active) {
      requireSafe(c.state?.state_name === "ChannelReady" && c.enabled === true, "channel unavailable");
      requireSafe(peers.has(key(c.pubkey)), "peer disconnected");
      requireSafe(amount(c.offered_tlc_balance) === "0" && amount(c.received_tlc_balance) === "0" &&
        Array.isArray(c.pending_tlcs) && c.pending_tlcs.every(t => {
          const s = t?.status;
          return s && Object.keys(s).length === 1 && (s.Outbound ?? s.Inbound) === "RemoveAckConfirmed";
        }), "transfer pending");
      requireSafe(c.channel_id && c.channel_outpoint && c.latest_commitment_transaction_hash, "missing channel evidence");
      rows.push(JSON.stringify([id, identity, key(c.pubkey), c.channel_id, c.channel_outpoint,
        c.latest_commitment_transaction_hash, amount(c.local_balance), amount(c.remote_balance)]));
    }
  }
  for (let i = 0; i < entries.length; i += 8) await Promise.all(entries.slice(i, i + 8).map(inspect));
  requireSafe(idle() && nodes.size === entries.length && entries.every(([id, node]) => nodes.get(id) === node), "inventory changed");
  return { channels: rows.length, digest: createHash("sha256").update(JSON.stringify(rows.sort())).digest("hex") };
}

export function restartGate(path, scan) {
  let phase = "serving";
  let expected;

  const status = () => ({ phase, channels: expected?.channels });
  async function stable() {
    const a = await scan();
    const b = await scan();
    requireSafe(a.digest === b.digest, "inventory changed");
    return b;
  }
  return {
    status,
    blocked: () => phase !== "serving",
    async prepare() {
      if (phase !== "serving") return status();
      phase = "checking";
      try {
        const snapshot = await stable();
        await writeFile(path + ".tmp", JSON.stringify(snapshot), { mode: 0o600, flush: true });
        await rename(path + ".tmp", path);
        expected = snapshot;
        phase = "prepared";
      } catch (error) {
        phase = "serving";
        throw error;
      }
      return status();
    },
    async cancel() {
      requireSafe(phase === "prepared", "no prepared restart");
      phase = "cancelling";
      try { await rm(path); } catch (error) { phase = "prepared"; throw error; }
      expected = undefined;
      phase = "serving";
      return status();
    },
    async load() {
      phase = "recovering";
      try {
        const record = JSON.parse(await readFile(path, "utf8"));
        requireSafe(/^[a-f0-9]{64}$/.test(record?.digest) && Number.isSafeInteger(record.channels), "invalid checkpoint");
        expected = record;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        phase = "serving";
        return;
      }
    },
    async verify() {
      if (phase !== "recovering") return;
      const observed = await stable();
      requireSafe(expected.digest === observed.digest && expected.channels === observed.channels, "channel state mismatch");
      await rm(path);
      phase = "serving";
      return observed.channels;
    },
  };
}
