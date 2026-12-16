import {
  FiberRpcClient,
  type ChannelId,
  type Hash256,
  type OpenChannelWithExternalFundingParams,
  type PaymentHash,
  type Pubkey,
  type SubmitSignedFundingTxParams,
} from "@fiber-pay/sdk/node";
import { createHash } from "node:crypto";
import { connectCandidates, TESTNET_CHANNEL_PEERS } from "../sdk/browser/channel-peers.ts";
import { normalizeCkbTransactionForCcc } from "@fiber-pay/sdk/browser";
import { serializeCccTransactionForRpc } from "../sdk/browser/ccc-transaction.ts";
import { approveFiberParams, FIBER_METHODS, fundingFeeRate, freeFiberParams, paymentFiberParams, type FiberMethod } from "../sdk/browser/fiber-methods.ts";
import { pinPublicPeerAddress } from "./peer-address.ts";
import * as ccc from "@ckb-ccc/core";
import { JsonRpcTransformers } from "@ckb-ccc/core/advanced";
import { channelFinished, feeReserveFor, needsFeeReserve, sweepSettlement } from "../sdk/browser/settlement-sweep.ts";

type ManagedNodeClient = Pick<
  FiberRpcClient,
  | "nodeInfo"
  | "connectPeer"
  | "listPeers"
  | "listChannels"
  | "openChannelWithExternalFunding"
  | "submitSignedFundingTx"
  | "waitForChannelReady"
  | "getInvoice"
  | "parseInvoice"
  | "getPayment"
  | "waitForPayment"
  | "call"
>;

const clients = new Map<string, ManagedNodeClient>();
const mutations = new Map<string, Promise<void>>();

type RpcScript = NonNullable<OpenChannelWithExternalFundingParams["shutdown_script"]>;

/** The signed transaction KeyWay signed for this account with the given hash, if it signed one. */
export type SignedFunding = (hash: string) => Promise<ccc.TransactionLike | undefined>;

export async function managedNodeRequest(
  userId: string,
  body: Record<string, unknown>,
  override?: ManagedNodeClient,
  ownLock?: () => Promise<RpcScript>,
  signedFunding?: SignedFunding,
): Promise<unknown> {
  const node = override ?? managedNodeClient(userId);

  if (body.operation === "call") {
    // Free methods from the shared table; anything else is refused before it reaches the node.
    const method = typeof body.method === "string" ? body.method : "";
    // A payment's dry run moves nothing, so it is free; real payments go through the payment flow.
    if ((method === "sendPayment" || method === "sendPaymentWithRouter") && (body.params as { dry_run?: unknown } | undefined)?.dry_run === true) {
      return node.call(FIBER_METHODS[method].rpc, [paymentFiberParams(method, body.params, "testnet")]);
    }
    const params = freeFiberParams(method, body.params, "testnet");
    if (method === "nodeInfo") return publicNodeInfo(await node.nodeInfo());
    const rpc = FIBER_METHODS[method as FiberMethod].rpc;
    const run = () => node.call(rpc, method === "listPeers" ? [] : [params]);
    return ["newInvoice", "settleInvoice", "cancelInvoice"].includes(method) ? serializeMutation(userId, run) : run();
  }
  if (body.operation === "act") {
    // Closes, peers and channel settings, after the user approved them in the page.
    const method = typeof body.method === "string" ? body.method : "";
    if (!["shutdownChannel", "connectPeer", "disconnectPeer", "updateChannel"].includes(method)) {
      throw new Error(`${method} isn't available through KeyWay`);
    }
    const params = approveFiberParams(method, body.params);
    let dial = params;
    if (method === "connectPeer") {
      // The node dials only what was checked here: a host name becomes its checked IP, and a peer named by key
      // is dialed at its checked TCP addresses, or by key over TCP only when it is an official peer. Any other
      // peer that is already connected isn't dialed again: by key, the node would pick from addresses the peer
      // announced itself, which nothing here checked.
      if (typeof params.address === "string") dial = { ...params, address: await pinPublicPeerAddress(params.address) };
      else if (isOfficialPeer(String(params.pubkey))) dial = { ...params, addr_type: "tcp" };
      else {
        const peer = `0x${String(params.pubkey).toLowerCase().replace(/^0x/, "")}` as Pubkey;
        const addresses = await assertKnownPublicPeer(node, peer);
        if (addresses.length === 0) return { done: true };
        // The room check and the dial run one at a time per user, so parallel requests can't both pass it.
        await serializePeerWork(userId, async () => {
          await assertPeerRoom(userId, node, undefined, addresses.length);
          await connectGraphPeer(userId, node, peer, addresses);
        });
        return { done: true };
      }
      await serializePeerWork(userId, async () => {
        // Only a dial by key to a peer already connected takes no room: a new address can reach another node.
        const byKey = typeof params.pubkey === "string" && params.address === undefined ? params.pubkey : undefined;
        await assertPeerRoom(userId, node, byKey);
        noteDial(userId, byKey);
        await node.call(FIBER_METHODS[method as FiberMethod].rpc, [dial]);
      });
      return { done: true };
    }
    await serializeMutation(userId, () => node.call(FIBER_METHODS[method as FiberMethod].rpc, [dial]));
    return { done: true };
  }
  if (body.operation === "status") {
    return {
      node: publicNodeInfo(await node.nodeInfo()),
      peers: (await node.listPeers()).peers,
      network: "testnet",
      custody: "keyway-managed",
    };
  }
  // Where the user's fee reserve goes: the hosted node's own CKB lock, which Fiber's watchtower pays fees from.
  if (body.operation === "fee-reserve") {
    const info = await node.nodeInfo() as { default_funding_lock_script?: unknown };
    if (!info.default_funding_lock_script) throw new Error("The hosted node didn't report its CKB lock");
    return { lockScript: info.default_funding_lock_script };
  }
  if (body.operation === "list-channels") {
    return node.listChannels({ include_closed: body.includeClosed === true });
  }
  if (body.operation === "cancel-channel-opening") {
    const id = channelId(body.channelId);
    return serializeMutation(userId, async () => {
      const channel = (await node.listChannels({})).channels.find((item) => item.channel_id === id);
      const state = channel && String(channel.state.state_name).replaceAll("_", "").toLowerCase();
      if (!channel || channel.is_acceptor || !["negotiatingfunding", "collaboratingfundingtx", "signingcommitment"].includes(state!)) {
        throw new Error("Only an opening still waiting for unsigned external funding can be cancelled");
      }
      // V2 negotiates commitments (and a funding outpoint) BEFORE the wallet signs, so the state alone can't
      // tell an unsigned opening from a funded one. The managed host refuses to abandon an opening whose signed
      // funding it recorded (its record is on disk and written before the funding reaches Fiber), and Fiber
      // refuses one whose funding it was handed since it started, or that confirmed. Never replace this with
      // state-only abandonment: submission can race with cancellation.
      await node.call("abandon_channel", [{ channel_id: id }]);
      return { done: true };
    });
  }
  if (body.operation === "get-invoice") {
    return node.getInvoice({ payment_hash: paymentHash(body.paymentHash) });
  }
  if (body.operation === "parse-invoice") {
    return node.parseInvoice({ invoice: invoice(body.invoice) });
  }
  if (body.operation === "get-payment") {
    return node.getPayment({ payment_hash: paymentHash(body.paymentHash) });
  }
  if (body.operation === "wait-for-payment") {
    return node.waitForPayment(paymentHash(body.paymentHash), { timeout: 120_000, interval: 2_000 });
  }
  if (body.operation === "open-channel") {
    const params = openChannelParams(body.params);
    if (!ownLock) throw new Error("The account's own lock is required to open a channel");
    const own = await ownLock();
    // Fiber pays the channel out to the shutdown script when it closes, so it must be the user's own lock.
    params.shutdown_script = ownShutdownScript(body.params, own);
    // And the account funds it: a lock nobody signs for would leave the channel waiting for funding forever.
    if (!sameScript(params.funding_lock_script, own)) throw new Error("Channels can only be funded from your own KeyWay address");
    params.funding_lock_script = own;
    // One at a time per user, so parallel opens can't all pass the room check.
    const queued = performance.now();
    return serializePeerWork(userId, async () => {
      const started = performance.now();
      const timing: Record<string, number> = { queueMs: Math.round(started - queued) };
      async function measure<T>(stage: string, run: () => Promise<T>): Promise<T> {
        const start = performance.now();
        try {
          return await run();
        } finally {
          timing[stage] = Math.round(performance.now() - start);
        }
      }
      let ok = false;
      try {
        await measure("roomMs", () => assertChannelRoom(node));
        await measure("peerMs", () => connectManagedPeer(userId, node, params.pubkey));
        const result = await measure("fundingMs", () => node.openChannelWithExternalFunding(params));
        ok = true;
        return result;
      } finally {
        console.info("Managed channel open", { ...timing, ok });
      }
    });
  }
  if (body.operation === "submit-channel-funding") {
    // Fiber doesn't check the signatures on submitted funding, and a submission keeps the hosted node running,
    // so only funding KeyWay signed for this account goes to the node, exactly as KeyWay signed it.
    if (!signedFunding) throw new Error("Channel funding can only be submitted as KeyWay signed it");
    const params = submitFundingParams(body.params);
    const signed = await signedFunding(JsonRpcTransformers.transactionTo(params.signed_funding_tx as never).hash());
    if (!signed) throw new Error("Only channel funding KeyWay signed for this account can be submitted");
    params.signed_funding_tx = serializeCccTransactionForRpc(ccc.Transaction.from(signed));
    return serializeMutation(userId, () => node.submitSignedFundingTx(params));
  }
  if (body.operation === "wait-channel-ready") {
    return node.waitForChannelReady(channelId(body.channelId), { timeout: 180_000, interval: 3_000 });
  }
  throw new Error("Unsupported managed-node operation");
}

const lastSweep = new Map<string, number>();
/** A script in Fiber's RPC shape, as the user's lock is passed around on the server. */
type FiberScript = { code_hash: string; hash_type: ccc.HashTypeLike; args: string };
const SWEEP_INTERVAL_MS = 10 * 60_000;

/**
 * Stopgap until Fiber pays force-closed channels to their close address: Fiber settles them to the hosted
 * node's own CKB key, so while the user's node is in use KeyWay moves anything there to the user's own
 * address, leaving the user's fee reserve while any channel may still need settling. Runs at most every
 * 10 minutes per user and never fails the request that triggered it.
 */
export function sweepHostedSettlement(userId: string, destination: () => Promise<FiberScript>): void {
  if (!process.env.KEYWAY_MANAGED_FIBER_HOST_URL || managedNodeAssignments(false).has(userId)) return;
  const now = Date.now();
  if (now - (lastSweep.get(userId) ?? 0) < SWEEP_INTERVAL_MS) return;
  lastSweep.set(userId, now);
  void (async () => {
    const hostUser = createHash("sha256").update(userId).digest("hex");
    const response = await fetch(new URL(`/users/${hostUser}/settlement-key`, managedHostUrl()), {
      headers: { Authorization: `Bearer ${requiredEnv("KEYWAY_MANAGED_FIBER_HOST_TOKEN")}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) return;
    const { key } = await response.json() as { key?: string };
    if (typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key)) return;
    const { channels } = await managedNodeClient(userId).listChannels({ include_closed: true });
    const keep = needsFeeReserve(channels as never) ? feeReserveFor(channels as never) : 0n;
    const to = await destination();
    const hash = await sweepSettlement(new ccc.ClientPublicTestnet(), `0x${key}`, { codeHash: to.code_hash, hashType: to.hash_type, args: to.args }, keep);
    if (hash) console.info("[keyway] swept a hosted node's settlement funds to the user", { tx: hash });
  })().catch((error) => console.error("[keyway] settlement sweep failed", { cause: error instanceof Error ? error.message.slice(0, 200) : "sweep" }));
}

/** The user's hosted node, for the payment flow. */
export function managedFiberNode(userId: string): Pick<ManagedNodeClient, "call"> {
  return managedNodeClient(userId);
}

export async function managedNodeReady(): Promise<unknown> {
  const ready: unknown[] = [];
  if (process.env.KEYWAY_MANAGED_FIBER_HOST_URL) {
    const response = await fetch(new URL("/readyz", managedHostUrl()), {
      headers: { Authorization: `Bearer ${requiredEnv("KEYWAY_MANAGED_FIBER_HOST_TOKEN")}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Managed Fiber host is unavailable (${response.status})`);
    ready.push(await response.json());
  }
  const assignments = managedNodeAssignments(false);
  ready.push(...await Promise.all([...assignments.keys()].map((userId) => managedNodeClient(userId).nodeInfo())));
  if (ready.length === 0) throw new Error("Managed Fiber is not configured");
  return ready;
}

function managedNodeClient(userId: string): ManagedNodeClient {
  const existing = clients.get(userId);
  if (existing) return existing;
  const assignedUrl = managedNodeAssignments(false).get(userId);
  const url = assignedUrl ?? (process.env.KEYWAY_MANAGED_FIBER_HOST_URL
    ? new URL(`/users/${createHash("sha256").update(userId).digest("hex")}`, managedHostUrl()).toString()
    : undefined);
  if (!url) throw new Error("Managed Fiber is not enabled for this account");
  const connection = {
    url,
    biscuitToken: assignedUrl
      ? process.env.KEYWAY_MANAGED_FIBER_RPC_TOKEN
      : process.env.KEYWAY_MANAGED_FIBER_HOST_TOKEN,
  };
  const client = new FiberRpcClient({ ...connection, timeout: 15_000 });
  // Every method goes through `call`, so this is where the host's refusal of a new user is recognised.
  const call = client.call.bind(client);
  client.call = (async (...args: Parameters<typeof call>) => {
    try {
      // Funding waits for the peer to contribute inputs. Never change the shared client's timeout.
      if (args[0] === "open_channel_with_external_funding") {
        return await new FiberRpcClient({ ...connection, timeout: 60_000 }).call(...args);
      }
      return await call(...args);
    } catch (error) {
      throw hostedNodeFailure(error);
    }
  }) as typeof client.call;
  clients.set(userId, client);
  return client;
}

/** A user who has no hosted node asked for one, and the host can't make it: it is full, or its disk is. */
export class HostedNodeUnavailableError extends Error {
  readonly code = "HOSTED_NODE_UNAVAILABLE";
  constructor() {
    super("Hosted Fiber nodes are full right now. Try again later, or use a browser node.");
    this.name = "HostedNodeUnavailableError";
  }
}

/** This user's Fiber node runs in the browser, so they have no hosted node and are never given one. */
export class NodeRunsInBrowserError extends Error {
  readonly code = "NODE_RUNS_IN_BROWSER";
  constructor() {
    super("This account's Fiber node runs in the browser.");
    this.name = "NodeRunsInBrowserError";
  }
}

/** Whether a hosted-node request is one that can create the user's node: only connecting does (the host's rule). */
export function startsHostedNode(body: Record<string, unknown>): boolean {
  return body.operation === "status" || body.operation === "call" && body.method === "nodeInfo";
}

/**
 * Has the host record that this user's node runs in the browser, so it never makes them a hosted one. False when
 * the user has a hosted node already: they stay a hosted user. The host decides this in the same queue as the
 * requests that create nodes, so a node being made for the user on another device is never crossed.
 */
export async function declineHostedNode(userId: string): Promise<boolean> {
  // A user with a node of their own outside the shared host has a hosted node, though the host knows nothing of it.
  if (managedNodeAssignments(false).has(userId)) return false;
  const hostUser = createHash("sha256").update(userId).digest("hex");
  const response = await fetch(new URL(`/users/${hostUser}/decline`, managedHostUrl()), {
    method: "POST",
    headers: { Authorization: `Bearer ${requiredEnv("KEYWAY_MANAGED_FIBER_HOST_TOKEN")}` },
    signal: AbortSignal.timeout(30_000),
  });
  // A host from before it could do this can't keep the user off a hosted node, so there is no falling back.
  if (response.status === 404) throw new HostedNodeUnavailableError();
  if (!response.ok) throw new Error(`Managed Fiber host is unavailable (${response.status})`);
  const { declined } = await response.json() as { declined?: unknown };
  if (typeof declined !== "boolean") throw new Error("Managed Fiber host gave no answer");
  return declined;
}

/**
 * The host answers 507 only when a user with no node can't be given one. Nothing has reached a node then, so the
 * failure is named. Every other failure is passed on as it is: the payment flow reads those to tell a payment
 * that was never sent from one whose outcome is unknown.
 */
export function hostedNodeFailure(error: unknown): unknown {
  return error instanceof Error && /^HTTP error: 507\b/.test(error.message) ? new HostedNodeUnavailableError() : error;
}

function managedHostUrl(): string {
  return managedRpcUrl(requiredEnv("KEYWAY_MANAGED_FIBER_HOST_URL"));
}

/** A GET to the hosted node host, with the token only the API holds. */
export function managedHostGet(path: string): Promise<Response> {
  return fetch(new URL(path, managedHostUrl()), {
    headers: { Authorization: `Bearer ${requiredEnv("KEYWAY_MANAGED_FIBER_HOST_TOKEN")}` },
    signal: AbortSignal.timeout(30_000),
  });
}

export function parseManagedNodeAssignments(raw: string): Map<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Managed Fiber node assignments must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Managed Fiber node assignments must be an object");
  }
  const assignments = new Map<string, string>();
  const urls = new Set<string>();
  for (const [userId, value] of Object.entries(parsed)) {
    if (!userId || typeof value !== "string") throw new Error("Managed Fiber node assignment is invalid");
    const url = managedRpcUrl(value);
    if (urls.has(url)) throw new Error("Each managed Fiber user must have a dedicated node");
    assignments.set(userId, url);
    urls.add(url);
  }
  if (assignments.size === 0) throw new Error("At least one managed Fiber node assignment is required");
  return assignments;
}

function managedNodeAssignments(required = true): Map<string, string> {
  const raw = process.env.KEYWAY_MANAGED_FIBER_NODES;
  if (!raw && !required) return new Map();
  return parseManagedNodeAssignments(raw ?? requiredEnv("KEYWAY_MANAGED_FIBER_NODES"));
}

function managedRpcUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" && url.hostname !== "127.0.0.1" && !url.hostname.endsWith(".railway.internal")) {
    throw new Error("Managed Fiber RPC must use HTTPS or a private Railway address");
  }
  return url.toString();
}

function invoice(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("fibt") || value.length > 4_096) {
    throw new Error("A valid testnet Fiber invoice is required");
  }
  return value;
}

function paymentHash(value: unknown): PaymentHash {
  if (typeof value !== "string" || !/^0x[0-9a-f]{64}$/i.test(value)) {
    throw new Error("A valid payment hash is required");
  }
  return value as Hash256 as PaymentHash;
}

function channelId(value: unknown): ChannelId {
  return paymentHash(value) as ChannelId;
}

function openChannelParams(value: unknown): OpenChannelWithExternalFundingParams {
  const params = object(value, "Channel parameters are required");
  const fundingLock = script(params.funding_lock_script);
  return {
    pubkey: pubkey(params.pubkey),
    funding_amount: positiveHex(params.funding_amount, "Funding amount"),
    public: params.public === undefined ? true : boolean(params.public, "Channel visibility"),
    // The node accepts only tokens on its whitelist; funding signing accepts only standard tokens.
    ...(params.funding_udt_type_script === undefined ? {} : { funding_udt_type_script: script(params.funding_udt_type_script) }),
    shutdown_script: params.shutdown_script === undefined ? undefined as never : script(params.shutdown_script),
    funding_lock_script: fundingLock,
    funding_lock_script_cell_deps: cellDeps(params.funding_lock_script_cell_deps),
    funding_fee_rate: fundingFeeRate(minimumFeeRate(optionalHex(params.funding_fee_rate, "Funding fee rate")), fundingLock),
    commitment_fee_rate: optionalHex(params.commitment_fee_rate, "Commitment fee rate"),
  };
}

function ownShutdownScript(value: unknown, own: RpcScript): RpcScript {
  const requested = (value as { shutdown_script?: unknown } | undefined)?.shutdown_script;
  if (requested === undefined) return own;
  if (!sameScript(script(requested), own)) throw new Error("Channels can only close to your own KeyWay address");
  return own;
}

function sameScript(candidate: RpcScript, own: RpcScript): boolean {
  return candidate.code_hash.toLowerCase() === own.code_hash.toLowerCase() &&
    candidate.hash_type === own.hash_type && candidate.args.toLowerCase() === own.args.toLowerCase();
}

function submitFundingParams(value: unknown): SubmitSignedFundingTxParams {
  const params = object(value, "Signed funding parameters are required");
  const transaction = object(params.signed_funding_tx, "Signed funding transaction is required");
  return {
    channel_id: channelId(params.channel_id),
    signed_funding_tx: serializeCccTransactionForRpc(normalizeCkbTransactionForCcc(transaction)),
  };
}

const MAX_PEERS = 32;
// Each unfinished channel keeps a hosted node running, and Fiber keeps the record of every closed one; so a
// hosted node opens no more once it has this many unfinished channels or channel records in all.
const MAX_UNFINISHED_CHANNELS = 32;
const MAX_CHANNEL_RECORDS = 200;

async function assertChannelRoom(node: ManagedNodeClient): Promise<void> {
  const { channels } = await node.listChannels({ include_closed: true });
  if (channels.length >= MAX_CHANNEL_RECORDS) throw new Error(`A hosted node can hold at most ${MAX_CHANNEL_RECORDS} channel records`);
  if (channels.filter((channel) => !channelFinished(channel as never)).length >= MAX_UNFINISHED_CHANNELS) {
    throw new Error(`A hosted node can have at most ${MAX_UNFINISHED_CHANNELS} channels open or being set up`);
  }
}
// A peer's announced addresses are checked and dialed; only this many, however many it announces.
const MAX_PEER_ADDRESSES = 4;

/**
 * Connecting by pubkey makes the node dial the addresses the peer announced to the network, so those must
 * be public too. A peer that is already connected, or one of the official peers, needs no check.
 */
function isOfficialPeer(peer: string): boolean {
  const bare = peer.toLowerCase().replace(/^0x/, "");
  return TESTNET_CHANNEL_PEERS.some(({ pubkey }) => pubkey.slice(2) === bare);
}

async function assertKnownPublicPeer(node: ManagedNodeClient, peer: string): Promise<string[]> {
  const bare = peer.toLowerCase().replace(/^0x/, "");
  if (isOfficialPeer(peer)) return [];
  if ((await node.listPeers()).peers.some(({ pubkey }) => pubkey.toLowerCase().replace(/^0x/, "") === bare)) return [];
  let after: string | undefined;
  for (let page = 0; page < 8; page++) {
    const result = await node.call<{ nodes: Array<{ pubkey: string; addresses: string[] }>; last_cursor: string }>("graph_nodes", [{ limit: "0x100", ...(after ? { after } : {}) }]);
    const found = result.nodes.find((item) => item.pubkey.toLowerCase().replace(/^0x/, "") === bare);
    if (found) {
      const tcp = found.addresses.filter((address) => /\/tcp\/\d+(\/p2p\/|$)/.test(address) && !/\/(ws|wss)(\/|$)/.test(address));
      // An address that isn't a plain public one is left out, not dialed: the peer chose what it announced.
      const pinned: string[] = [];
      for (const address of tcp.slice(0, MAX_PEER_ADDRESSES)) {
        const checked = await pinPublicPeerAddress(address).catch(() => undefined);
        if (checked) pinned.push(checked);
      }
      if (pinned.length === 0) throw new Error("This peer announces no address a hosted node can reach; pass one with connectPeer");
      return pinned;
    }
    if (result.nodes.length < 256) break;
    after = result.last_cursor;
  }
  throw new Error("This peer isn't in the Fiber network graph yet; connect to it first with connectPeer and its address");
}

// Fiber 0.9.1 answers connect_peer once it has started the dial, and lists the peer only after the handshake;
// tentacle 0.7.7, its network library, gives the connection 10 s and then the handshake its own time. So each dial
// counts against MAX_PEERS until the peer it named by key is listed, or for PENDING_DIAL_MS. A dial by address may
// reach any node, so it counts for the whole time.
const PENDING_DIAL_MS = 60_000;
const pendingDials = new Map<string, Array<{ peer?: string; until: number; settled?: boolean }>>();

function barePubkey(pubkey: string): string {
  return pubkey.toLowerCase().replace(/^0x/, "");
}

function noteDial(userId: string, peer?: string): void {
  pendingDials.set(userId, [...(pendingDials.get(userId) ?? []), { peer: peer ? barePubkey(peer) : undefined, until: Date.now() + PENDING_DIAL_MS }]);
}

/**
 * The user's dials that may still add a peer. A connected peer settles one dial that named it, once, and that
 * dial is kept (not counted) until it expires, so checking again doesn't settle another: the other addresses
 * dialed for the peer may reach other nodes.
 */
function pendingDialCount(userId: string, connected: Set<string>): number {
  const dials = (pendingDials.get(userId) ?? []).filter(({ until }) => until > Date.now());
  for (const peer of connected) {
    if (dials.some((dial) => dial.peer === peer && dial.settled)) continue;
    const open = dials.find((dial) => dial.peer === peer);
    if (open) open.settled = true;
  }
  if (dials.length > 0) pendingDials.set(userId, dials);
  else pendingDials.delete(userId);
  return dials.filter(({ settled }) => !settled).length;
}

/** The node, with each dial counted against the user's peer room (see noteDial), as dialing the given peer. */
function dialing(userId: string, node: ManagedNodeClient, peer: string): Pick<ManagedNodeClient, "connectPeer" | "listPeers"> {
  return {
    connectPeer: (params) => {
      noteDial(userId, peer);
      return node.connectPeer(params);
    },
    listPeers: () => node.listPeers(),
  };
}

/**
 * Refuses a connection that could take the node past MAX_PEERS, counting dials whose handshake may still be under
 * way. Each address dialed may reach a different node, so dialing several needs room for each. A peer that is
 * already connected takes no more room.
 */
async function assertPeerRoom(userId: string, node: ManagedNodeClient, peer?: string, dials = 1): Promise<void> {
  const { peers } = await node.listPeers();
  const connected = new Set(peers.map(({ pubkey }) => barePubkey(pubkey)));
  if (peer && connected.has(barePubkey(peer))) return;
  if (peers.length + pendingDialCount(userId, connected) + dials > MAX_PEERS) {
    throw new Error(`A hosted node can connect to at most ${MAX_PEERS} peers`);
  }
}

/**
 * Dials a peer at the addresses it announced to the network, which were checked to be public. Fiber accepts
 * a dial before the handshake, and an address without /p2p/, or a stale one, can reach a different node, so
 * the peer counts as connected only once its own key is among the node's peers. Like any peer an app asks
 * for, it isn't saved to the node's permanent peer store.
 */
async function connectGraphPeer(userId: string, node: ManagedNodeClient, peer: Pubkey, addresses: string[]): Promise<void> {
  if ((await connectCandidates(dialing(userId, node, peer), [{ pubkey: peer as `0x${string}`, nodeName: "selected peer", addresses, minimumFunding: 0n }], 10_000, 250, false)).length === 0) {
    throw new Error("Could not connect to the selected Fiber channel peer");
  }
}

async function connectManagedPeer(userId: string, node: ManagedNodeClient, peer: Pubkey): Promise<void> {
  const candidate = TESTNET_CHANNEL_PEERS.find(({ pubkey }) => pubkey === peer.toLowerCase());
  if (!candidate) {
    // Any public peer: its announced addresses must be public, and the handshake must match its key.
    const addresses = await assertKnownPublicPeer(node, peer);
    if (addresses.length === 0) return;
    await assertPeerRoom(userId, node, undefined, addresses.length);
    await connectGraphPeer(userId, node, peer, addresses);
    return;
  }
  await assertPeerRoom(userId, node, peer);
  // Native nodes resolve current TCP addresses from gossip, not browser WSS seeds.
  let addresses: string[] = [];
  try {
    noteDial(userId, peer);
    await node.connectPeer({ pubkey: peer, addr_type: "tcp", save: true });
  } catch {
    // Bootstrap hints may go stale; the handshake still must match the approved key.
    addresses = candidate.nativeAddresses ?? [];
  }
  const nativeCandidate = { ...candidate, addresses };
  // The fallback dials each of its addresses, so it needs room for each.
  if (addresses.length > 0) await assertPeerRoom(userId, node, peer, addresses.length);
  if ((await connectCandidates(dialing(userId, node, peer), [nativeCandidate], 10_000, 250)).length === 0) {
    throw new Error("Could not connect to the selected Fiber channel peer");
  }
}

function pubkey(value: unknown): Pubkey {
  if (typeof value !== "string" || !/^0x0[23][0-9a-f]{64}$/i.test(value)) {
    throw new Error("A valid compressed Fiber peer public key is required");
  }
  return value as Pubkey;
}

function script(value: unknown): OpenChannelWithExternalFundingParams["funding_lock_script"] {
  const candidate = object(value, "A valid CKB script is required");
  if (
    typeof candidate.code_hash !== "string" || !/^0x[0-9a-f]{64}$/i.test(candidate.code_hash) ||
    (candidate.hash_type !== "type" && candidate.hash_type !== "data" && candidate.hash_type !== "data1" && candidate.hash_type !== "data2") ||
    typeof candidate.args !== "string" || !/^0x(?:[0-9a-f]{2})*$/i.test(candidate.args)
  ) throw new Error("A valid CKB script is required");
  return {
    code_hash: candidate.code_hash,
    hash_type: candidate.hash_type,
    args: candidate.args,
  } as OpenChannelWithExternalFundingParams["funding_lock_script"];
}

function cellDeps(value: unknown): OpenChannelWithExternalFundingParams["funding_lock_script_cell_deps"] {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 16) throw new Error("Funding lock cell deps are invalid");
  return value.map((entry) => {
    const dep = object(entry, "Funding lock cell dep is invalid");
    const outPoint = object(dep.out_point, "Funding lock out point is invalid");
    if (
      (dep.dep_type !== "code" && dep.dep_type !== "dep_group") ||
      typeof outPoint.tx_hash !== "string" || !/^0x[0-9a-f]{64}$/i.test(outPoint.tx_hash) ||
      typeof outPoint.index !== "string" || !/^0x[0-9a-f]+$/i.test(outPoint.index)
    ) throw new Error("Funding lock cell dep is invalid");
    return {
      dep_type: dep.dep_type,
      out_point: { tx_hash: outPoint.tx_hash, index: outPoint.index },
    } as NonNullable<OpenChannelWithExternalFundingParams["funding_lock_script_cell_deps"]>[number];
  });
}

function positiveHex(value: unknown, label: string): `0x${string}` {
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value) || BigInt(value) <= 0n) {
    throw new Error(`${label} must be a positive hexadecimal amount`);
  }
  return value as `0x${string}`;
}

function optionalHex(value: unknown, label: string): `0x${string}` | undefined {
  return value === undefined ? undefined : positiveHex(value, label);
}

// CKB's default minimum fee rate. Funding paying less never confirms, and Fiber keeps rebroadcasting it, so the
// channel would keep its hosted node running indefinitely.
const MIN_FUNDING_FEE_RATE = 1_000n;

function minimumFeeRate(rate: `0x${string}` | undefined): `0x${string}` | undefined {
  if (rate !== undefined && BigInt(rate) < MIN_FUNDING_FEE_RATE) throw new Error(`Funding fee rate must be at least ${MIN_FUNDING_FEE_RATE} shannons/KB`);
  return rate;
}

function boolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${label} must be boolean`);
  return value;
}

function object(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(message);
  return value as Record<string, unknown>;
}

/** The host's internal addresses and the node's own funding lock aren't the app's business. */
function publicNodeInfo<T extends object>(info: T): Omit<T, "addresses" | "default_funding_lock_script"> {
  const { addresses: _addresses, default_funding_lock_script: _lock, ...rest } = info as T & { addresses?: unknown; default_funding_lock_script?: unknown };
  return rest as Omit<T, "addresses" | "default_funding_lock_script">;
}

// Peer connections and channel opens wait on handshakes (up to 10 s each), so a user may have only this many queued.
const MAX_QUEUED_PEER_WORK = 3;
const queuedPeerWork = new Map<string, number>();

/** serializeMutation for peer connections and opens, refusing more once MAX_QUEUED_PEER_WORK are queued. */
async function serializePeerWork<T>(userId: string, operation: () => Promise<T>): Promise<T> {
  const queued = queuedPeerWork.get(userId) ?? 0;
  if (queued >= MAX_QUEUED_PEER_WORK) throw new Error("Too many peer connections in progress. Try again shortly");
  queuedPeerWork.set(userId, queued + 1);
  try {
    return await serializeMutation(userId, operation);
  } finally {
    const left = (queuedPeerWork.get(userId) ?? 1) - 1;
    if (left > 0) queuedPeerWork.set(userId, left);
    else queuedPeerWork.delete(userId);
  }
}

function serializeMutation<T>(userId: string, operation: () => Promise<T>): Promise<T> {
  const previous = mutations.get(userId) ?? Promise.resolve();
  const next = previous.then(operation, operation);
  const settled = next.then(() => undefined, () => undefined);
  mutations.set(userId, settled);
  void settled.finally(() => {
    if (mutations.get(userId) === settled) mutations.delete(userId);
  });
  return next;
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing server configuration: ${name}`);
  return value;
}
