import assert from "node:assert/strict";
import test from "node:test";
import { reconnectChannelPeers, TESTNET_CHANNEL_PEERS } from "../src/sdk/browser/channel-peers.ts";

const BOTTLE = TESTNET_CHANNEL_PEERS[0];
const OTHER = `0x03${"ab".repeat(32)}` as const;
const RELAY = `0x02${"cd".repeat(32)}` as const;
const channel = (pubkey: string, state = "ChannelReady") => ({ pubkey, state: { state_name: state } });

/** A stand-in for a browser node: the peers it is connected to, its channels, and every dial it was asked for. */
function node(given: { channels: Array<ReturnType<typeof channel>>; connected: string[]; reachable?: string[]; failDial?: boolean }) {
  const connected = new Set(given.connected);
  const dials: Array<Record<string, unknown>> = [];
  return {
    dials,
    client: {
      listChannels: async () => ({ channels: given.channels }),
      listPeers: async () => ({ peers: [...connected].map((pubkey) => ({ pubkey, address: "" })) }) as never,
      connectPeer: async (params: Record<string, unknown>) => {
        dials.push(params);
        if (given.failDial) throw new Error("dial failed");
        const pubkey = typeof params.pubkey === "string" ? params.pubkey : BOTTLE.addresses.includes(params.address as string) ? BOTTLE.pubkey : undefined;
        if (pubkey && (given.reachable ?? [BOTTLE.pubkey, OTHER]).includes(pubkey)) connected.add(pubkey);
      },
    },
  };
}

// After a reload, or a move to another device, a node started with only the network's relays connected: payments
// over its channels found no route, and a close reported the peer offline, until Fiber redialed on its own.
test("a node that starts with a channel dials that channel's peer", async () => {
  const { client, dials } = node({ channels: [channel(BOTTLE.pubkey)], connected: [RELAY] });
  assert.deepEqual(await reconnectChannelPeers(client, { intervalMs: 1 }), { missing: [BOTTLE.pubkey], reconnected: [BOTTLE.pubkey] });
  // An official peer is dialed at its known address, and saved so Fiber redials it too.
  assert.deepEqual(dials, BOTTLE.addresses.map((address) => ({ address, save: true })));
});

test("a peer that isn't an official one is dialed by its key, at a secure WebSocket address", async () => {
  const { client, dials } = node({ channels: [channel(OTHER)], connected: [RELAY] });
  assert.deepEqual(await reconnectChannelPeers(client, { intervalMs: 1 }), { missing: [OTHER], reconnected: [OTHER] });
  assert.deepEqual(dials, [{ pubkey: OTHER, addr_type: "wss", save: true }]);
});

test("nothing is dialed for a node without channels, with only closed ones, or whose channel peers are connected", async () => {
  for (const given of [
    { channels: [], connected: [RELAY] },
    { channels: [channel(BOTTLE.pubkey, "Closed"), channel(OTHER, "CLOSED")], connected: [RELAY] },
    { channels: [channel(BOTTLE.pubkey), channel(BOTTLE.pubkey.slice(2))], connected: [BOTTLE.pubkey] },
  ]) {
    const { client, dials } = node(given);
    assert.deepEqual(await reconnectChannelPeers(client, { intervalMs: 1 }), { missing: [], reconnected: [] });
    assert.deepEqual(dials, []);
  }
});

test("each missing peer is dialed once however many channels it has, and a peer that can't be reached doesn't stop the start", async () => {
  const twoChannels = node({ channels: [channel(BOTTLE.pubkey), channel(BOTTLE.pubkey), channel(OTHER)], connected: [], reachable: [BOTTLE.pubkey] });
  assert.deepEqual(await reconnectChannelPeers(twoChannels.client, { timeoutMs: 30, intervalMs: 5 }), { missing: [BOTTLE.pubkey, OTHER], reconnected: [BOTTLE.pubkey] });
  assert.equal(twoChannels.dials.length, BOTTLE.addresses.length + 1);

  const failing = node({ channels: [channel(BOTTLE.pubkey)], connected: [], failDial: true });
  assert.deepEqual(await reconnectChannelPeers(failing.client, { timeoutMs: 30, intervalMs: 5 }), { missing: [BOTTLE.pubkey], reconnected: [] });
});
