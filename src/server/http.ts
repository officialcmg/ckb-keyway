import * as ccc from "@ckb-ccc/core";
import { currentLock, verifyRecoveryAnchor } from "../sdk/browser/account-lock.ts";
import type { User } from "./auth-user.ts";
import { bootstrap } from "./bootstrap.ts";
import { markChannelOpened, readWallet, type ReadyWallet } from "./user-wallet.ts";
import {
  authenticateUser,
  publicUser,
  revokeSession,
  sendEmailCode,
  verifyEmailCode,
  sessionForRequest,
  resolveAuthScope,
  sessionEmail,
  sendTransactionalEmail,
  consumeRateLimit,
  CHALLENGE_ID,
} from "./auth.ts";
import { acquireLease, heartbeatLease, releaseLease, requireLease } from "./device-lease.ts";
import { loadLitAction } from "./lit-actions.ts";
import { LIT_ACTION_CIDS } from "./lit-config.ts";
import { wrapFiberKey } from "./lit.ts";
import { serializeTransaction } from "./funding-transaction.ts";
import { database, withUserLock } from "./database.ts";
import { confirmNodeBackupRestored, readClaimedNodeBackup, retireOwnBackups, saveFencedNodeBackup } from "./node-backup.ts";
import {
  addApplicationOrigin,
  createApplication,
  listApplications,
  removeApplicationOrigin,
  updateApplication,
} from "./applications.ts";
import { declineHostedNode, HostedNodeUnavailableError, managedFiberNode, managedNodeReady, managedNodeRequest, NodeRunsInBrowserError, startsHostedNode, sweepHostedSettlement } from "./managed-node.ts";
import { assignedNodeKind, useBrowserNode } from "./node-kind.ts";
import { fiberPayment } from "./fiber-payments.ts";
import { runIdempotentMutation } from "./idempotency.ts";
import { recordSigningEvent } from "./security-alerts.ts";
import { fundingSigning, type FundingContext } from "./funding-signing.ts";
import { messageSigning, sendLimitOffer, signingSettings, transactionSigning, type SigningContext } from "./general-signing.ts";
import { listPendingTransactions, nodeStatus, signedTransaction } from "./pending-transactions.ts";
import { sendLimitHead } from "./send-limits.ts";
import { recoveryBackupChange, recoverySetup, settleRecoveryChange } from "./recovery.ts";
import { sweepLegacyAfterSignIn } from "./legacy-sweep.ts";
import { parseWatchtowerRequest, watchtowerRequest } from "./watchtower.ts";

export async function handleKeyWayRequest(request: Request): Promise<Response> {
  const cors = await corsHeaders(request);
  if (cors instanceof Response) return cors;
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (request.method === "GET" && new URL(request.url).pathname === "/healthz") {
    return Response.json({ status: "ok" }, { headers: cors });
  }
  if (request.method === "GET" && new URL(request.url).pathname === "/readyz") {
    return readiness("database", async () => { const sql = await database(); await sql`select 1`; }, cors);
  }
  if (request.method === "GET" && new URL(request.url).pathname === "/managed-readyz") {
    return readiness("managed-fiber", managedNodeReady, cors);
  }
  if (request.method !== "POST") return jsonError("Not found", 404, cors);

  try {
    const path = apiPath(new URL(request.url).pathname);
    const scope = await resolveAuthScope(request);
    if (scope.id === "dashboard" && !path.startsWith("/api/keyway/auth/") && path !== "/api/keyway/developer/apps") {
      return jsonError("Dashboard credentials cannot authorize wallet operations", 403, cors);
    }
    const response = path === "/api/keyway/auth/send-code" ? await sendCodeRequest(request)
      : path === "/api/keyway/auth/legacy-cleanup" ? await legacyCleanupRequest(request)
      : path === "/api/keyway/auth/verify-code" ? await verifyCodeRequest(request)
      : path === "/api/keyway/auth/session" ? await sessionRequest(request)
      : path === "/api/keyway/auth/logout" ? await logoutRequest(request)
      : path === "/api/keyway/bootstrap" ? await bootstrapRequest(request)
      : path === "/api/keyway/fiber-key" ? await fiberKeyRequest(request)
      : path === "/api/keyway/channel-state" ? await channelStateRequest(request)
      : path === "/api/keyway/device-lease" ? await deviceLeaseRequest(request)
      : path === "/api/keyway/node-backup/save" ? await saveNodeBackupRequest(request)
      : path === "/api/keyway/node-backup/load" ? await loadNodeBackupRequest(request)
      : path === "/api/keyway/node-backup/confirm" ? await confirmNodeBackupRequest(request)
      : path === "/api/keyway/sign-transaction" ? await signTransactionRequest(request)
      : path === "/api/keyway/pending-transactions" ? await pendingTransactionsRequest(request)
      : path === "/api/keyway/sign-message" ? await generalSigningRequest(request, "message")
      : path === "/api/keyway/signing-settings" ? await generalSigningRequest(request, "settings")
      : path === "/api/keyway/recovery" ? await generalSigningRequest(request, "recovery")
      : path === "/api/keyway/recovery-backups" ? await generalSigningRequest(request, "recovery-backups")
      : path === "/api/keyway/developer/apps" ? await developerAppsRequest(request)
      : path === "/api/keyway/managed-node" ? await managedNodeHttpRequest(request)
      : path === "/api/keyway/watchtower" ? await watchtowerHttpRequest(request)
      : jsonError("Not found", 404);
    for (const [name, value] of cors) response.headers.set(name, value);
    return response;
  } catch (error) {
    // A new user can't be given a hosted node. Named with a code, so an app can send that user to a browser node.
    if (error instanceof HostedNodeUnavailableError) {
      console.error("[keyway] request failed", { status: 503, cause: "hosted-node-unavailable" });
      const response = Response.json({ error: error.message, code: error.code }, { status: 503, headers: cors ?? new Headers(SECURITY_HEADERS) });
      response.headers.set("Retry-After", "300");
      return response;
    }
    // The user's node runs in the browser: the SDK starts it there, whatever kind of node the app asked for.
    if (error instanceof NodeRunsInBrowserError) {
      return Response.json({ error: error.message, code: error.code }, { status: 409, headers: cors ?? new Headers(SECURITY_HEADERS) });
    }
    // Database, network and DNS failures name internal hosts: callers get one plain sentence, operators a code.
    // A Postgres data or constraint error (SQLSTATE class 22 or 23) comes from the request's own input.
    if (isInputError(error)) {
      console.error("[keyway] request failed", { status: 400, cause: "input", code: errorCode(error) });
      return jsonError("The request is invalid", 400, cors);
    }
    if (isInternalError(error)) {
      console.error("[keyway] request failed", { status: 503, cause: "internal", code: errorCode(error) });
      return jsonError("KeyWay is temporarily unavailable. Try again in a moment.", 503, cors);
    }
    const message = error instanceof Error ? error.message : "KeyWay request failed";
    const unauthorized = /session|bearer/i.test(message);
    const rateLimited = /too many/i.test(message);
    // Another request is setting this account's wallet up; the client can try again shortly.
    const busy = /still being set up/i.test(message);
    const status = unauthorized ? 401 : rateLimited ? 429 : busy ? 409 : 400;
    // A sanitized cause for operators: Lit refuses everything once the account's credit runs out.
    const cause = /payment_required|HTTP 402/i.test(message) ? "lit-out-of-credit" : PROVIDER_ERROR.test(message) ? "provider" : undefined;
    console.error("[keyway] request failed", { status, ...(cause ? { cause } : {}) });
    const response = jsonError(publicErrorMessage(message), status, cors);
    if (busy) response.headers.set("Retry-After", "5");
    return response;
  }
}

/**
 * A readiness check for anonymous callers: ready or unavailable, never why. The cause goes to the operator's log
 * as an error code only, since database, DNS and hosted-node errors name internal hosts.
 */
async function readiness(check: string, probe: () => Promise<unknown>, cors: Headers): Promise<Response> {
  try {
    await probe();
    return Response.json({ status: "ready" }, { headers: cors });
  } catch (error) {
    console.error("[keyway] readiness check failed", { check, code: errorCode(error) });
    return Response.json({ status: "unavailable" }, { status: 503, headers: cors });
  }
}

const INTERNAL_CODE = /^(CONNECT_TIMEOUT|CONNECTION_[A-Z_]+|E[A-Z]+|[0-9A-Z]{5})$/;
const INTERNAL_MESSAGE = /CONNECT_TIMEOUT|CONNECTION_(CLOSED|ENDED|DESTROYED)|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|getaddrinfo|DATABASE_URL/;

export function isInputError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { name, code } = error as { name?: unknown; code?: unknown };
  return name === "PostgresError" && typeof code === "string" && /^2[23][0-9A-Z]{3}$/.test(code);
}

/**
 * A database, network or DNS error rather than one of KeyWay's own: a Postgres error, a Node system error, a
 * postgres.js connection error, or a message naming one.
 */
export function isInternalError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { name, code, syscall, errno, message } = error as { name?: unknown; code?: unknown; syscall?: unknown; errno?: unknown; message?: unknown };
  if (name === "PostgresError" || typeof syscall === "string" || errno !== undefined) return true;
  if (typeof code === "string" && INTERNAL_CODE.test(code)) return true;
  return typeof message === "string" && INTERNAL_MESSAGE.test(message);
}

/** A short code for an error (ECONNREFUSED, 28P01, ...) that names no host, address or account. */
export function errorCode(error: unknown): string {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : "unknown";
}

async function managedNodeHttpRequest(request: Request): Promise<Response> {
  const user = await authenticateUser(request);
  const body = await objectBody(request, "Invalid managed-node request");
  const operation = typeof body.operation === "string" ? body.operation : "unknown";
  // A user whose node runs in the browser is never started on a hosted one, whichever the app asks for.
  if (startsHostedNode(body) && await assignedNodeKind(user.id) === "browser") throw new NodeRunsInBrowserError();
  // While the user's hosted node is in use, move any force-close settlement to their own address.
  if (operation === "status" || operation === "list-channels" || operation === "call") {
    sweepHostedSettlement(user.id, () => ownLockScript(user));
  }
  const rateLimit = managedNodeRateLimit(operation);
  if (rateLimit) {
    const limit = await consumeRateLimit(`${rateLimit.key}:${user.id}`, rateLimit.rule);
    if (!limit.allowed) throw new Error(`${rateLimit.message}. Try again in ${limit.retryAfter ?? 60} seconds`);
  }
  // Sends a user who can't be given a hosted node to a browser node for good, unless they have a hosted one.
  if (operation === "use-browser-node") {
    return Response.json({ kind: await useBrowserNode(user.id, { decline: declineHostedNode }) }, { headers: { "Cache-Control": "no-store" } });
  }
  if (operation === "pay") {
    const scope = await resolveAuthScope(request);
    const context = { user, appName: scope.name, email: () => sessionEmail(request), sendEmail: sendTransactionalEmail, rateLimit: consumeRateLimit };
    const result = await fiberPayment(context, managedFiberNode(user.id), body, request.headers.get("idempotency-key") || undefined);
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  }
  const result = ["open-channel", "submit-channel-funding", "cancel-channel-opening"].includes(operation)
    ? await runIdempotentMutation(
      user.id,
      `managed:${operation}`,
      request.headers.get("idempotency-key") ?? "",
      body,
      () => managedNodeRequest(user.id, body, undefined, () => ownLockScript(user), (hash) => signedTransaction(user.id, hash)),
      // Releasing an opening is checked afresh each time and changes nothing unless it succeeds, so a failure
      // (the node being unreachable, say) never stays this key's answer.
      { retryFailures: operation === "cancel-channel-opening" },
    )
    : await managedNodeRequest(user.id, body);
  return Response.json(result, {
    headers: { "Cache-Control": "no-store" },
  });
}

/**
 * Per-user limits on hosted-node requests: free calls, changes such as peers, channel opens and their funding,
 * releasing an unsigned opening, and every other read (status and the fee reserve also start the node). Payments have limits of their own.
 */
export function managedNodeRateLimit(operation: string): { key: string; rule: { max: number; window: number }; message: string } | undefined {
  if (operation === "pay") return undefined;
  if (operation === "call") return { key: "fiber-call", rule: { max: 120, window: 60 }, message: "Too many Fiber node requests" };
  if (["act", "open-channel", "submit-channel-funding"].includes(operation)) return { key: "fiber-act", rule: { max: 30, window: 60 }, message: "Too many Fiber node changes" };
  // Counted apart from the changes above, so an opening that used the last of that allowance can still be released.
  if (operation === "cancel-channel-opening") return { key: "fiber-cancel", rule: { max: 30, window: 60 }, message: "Too many Fiber node changes" };
  return { key: "fiber-read", rule: { max: 120, window: 60 }, message: "Too many Fiber node requests" };
}

/**
 * A browser node registers its channels with KeyWay's watchtower and sends the newest revocation after every
 * payment, so a revoked commitment is punished while the tab is closed. Only the user's own channels are visible.
 */
async function watchtowerHttpRequest(request: Request): Promise<Response> {
  const user = await authenticateUser(request);
  const parsed = parseWatchtowerRequest(await objectBody(request, "Invalid watchtower request"));
  // The SDK sends only the newest revocation per channel, so even a busy node stays well under this.
  const limit = parsed.operation === "status"
    ? await consumeRateLimit(`watchtower-status:${user.id}`, { max: 30, window: 60 })
    : await consumeRateLimit(`watchtower:${user.id}`, { max: 240, window: 60 });
  if (!limit.allowed) throw new Error(`Too many watchtower updates. Try again in ${limit.retryAfter ?? 60} seconds`);
  return Response.json(await watchtowerRequest(user, parsed), { headers: { "Cache-Control": "no-store" } });
}

/** The user's own CKB lock, in Fiber RPC shape. */
async function ownLockScript(user: User) {
  const wallet = await readWallet(user);
  if (wallet?.status !== "ready") throw new Error("KeyWay wallet is not ready");
  const client = new ccc.ClientPublicTestnet();
  if (wallet.recovery) await verifyRecoveryAnchor(client, wallet.litPublicKey, wallet.recovery);
  const script = await currentLock(client, wallet.litPublicKey, wallet.recovery);
  return { code_hash: script.codeHash, hash_type: script.hashType, args: script.args } as never;
}

async function sendCodeRequest(request: Request): Promise<Response> {
  const { email } = await objectBody(request, "Invalid email OTP request");
  if (typeof email !== "string" || !/^\S+@\S+\.\S+$/.test(email) || email.length > 254) {
    throw new Error("A valid email address is required");
  }
  return Response.json(await sendEmailCode(request, email));
}

async function legacyCleanupRequest(request: Request): Promise<Response> {
  await resolveAuthScope(request);
  const sql = await database();
  const rows = await sql<Array<{ database_prefix: string; epoch: string }>>`select database_prefix, epoch from keyway_legacy_cleanup where origin = ${request.headers.get("origin")!} order by database_prefix`;
  return Response.json({ epoch: rows.map((row) => row.epoch).join(":"), prefixes: rows.map((row) => row.database_prefix) }, { headers: { "Cache-Control": "no-store" } });
}

async function verifyCodeRequest(request: Request): Promise<Response> {
  const { challengeId, code } = await objectBody(request, "Invalid email OTP verification");
  if (typeof challengeId !== "string" || !CHALLENGE_ID.test(challengeId)) {
    throw new Error("A valid OTP challenge is required");
  }
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) throw new Error("Enter the six-digit code");
  return Response.json(await verifyEmailCode(request, challengeId, code));
}

async function sessionRequest(request: Request): Promise<Response> {
  const session = await sessionForRequest(request);
  return Response.json({ ...session, user: publicUser(session.user) }, { headers: { "Cache-Control": "no-store" } });
}

async function logoutRequest(request: Request): Promise<Response> {
  await revokeSession(request);
  return new Response(null, { status: 204 });
}

async function bootstrapRequest(request: Request): Promise<Response> {
  const user = await authenticateUser(request);
  // Every sign-in bootstraps; this bounds what one account can queue (old-address sweeps, idempotency records).
  const limit = await consumeRateLimit(`bootstrap:${user.id}`, { max: 30, window: 60 });
  if (!limit.allowed) throw new Error(`Too many sign-in requests. Try again in ${limit.retryAfter ?? 60} seconds`);
  const body = await objectBody(request, "Invalid bootstrap request");
  const { deviceIdHash, nodeMode, keyCustody } = body;
  if (typeof deviceIdHash !== "string") throw new Error("Device ID hash is required");
  // Lit creates the Fiber key; SDKs that send their own key are no longer accepted.
  if (keyCustody !== "lit") throw new Error("Update @ckb-keyway/react to 0.2.4 or later");
  if (nodeMode !== undefined && nodeMode !== "browser" && nodeMode !== "managed") throw new Error("Node mode is invalid");
  const result = await versionedMutation(request, user.id, "bootstrap", body, () =>
    bootstrap(user, deviceIdHash, nodeMode),
  );
  // A recovery change sent earlier takes effect here once its transaction is committed.
  let wallet = result.wallet;
  if (wallet.recoveryPending) {
    const scope = await resolveAuthScope(request);
    const { encryptedFiberKey: _encrypted, ...settled } = await settleRecoveryChange({ user, appName: scope.name, email: () => sessionEmail(request), sendEmail: sendTransactionalEmail });
    wallet = settled;
  }
  // Every sign-in bootstraps, in both node modes. With recovery on, the record must be one the chain backs, and
  // anything at the old address moves to the new one after this response.
  if (wallet.recovery) {
    await verifyRecoveryAnchor(new ccc.ClientPublicTestnet(), wallet.litPublicKey, wallet.recovery);
    sweepLegacyAfterSignIn(user);
  }
  return Response.json({ ...result, wallet });
}

async function fiberKeyRequest(request: Request): Promise<Response> {
  const user = await authenticateUser(request);
  // Each request runs a paid Lit Action on the operator's shared credit; a node needs its key once per start.
  const limit = await consumeRateLimit(`fiber-key:${user.id}`, { max: 5, window: 60 });
  if (!limit.allowed) throw new Error(`Too many Fiber key requests. Try again in ${limit.retryAfter ?? 60} seconds`);
  const { deviceIdHash, leaseId, recipientPublicKey } = await objectBody(request, "Invalid Fiber key request");
  if (typeof deviceIdHash !== "string") throw new Error("Device ID hash is required");
  if (typeof leaseId !== "string") throw new Error("Device lease is required");
  if (typeof recipientPublicKey !== "string") throw new Error("Update @ckb-keyway/react to 0.2.4 or later");
  // Lit seals the key to the browser's one-time key, so this server only relays ciphertext.
  const { delivered: bundle, keyDelivery } = await fiberKeyAccess(user, deviceIdHash, leaseId, async (wallet) => wrapFiberKey(wallet.encryptedFiberKey, wallet.litPkpId, recipientPublicKey, deviceIdHash, {
    apiKey: requiredEnv("LIT_USAGE_API_KEY"),
    actionCid: LIT_ACTION_CIDS["wrap-fiber-key"],
    actionCode: await loadLitAction("wrap-fiber-key"),
  }));
  // The delivery's ID goes with the logout's backup, which is accepted only while it is the latest (saveFencedNodeBackup).
  return Response.json({ ...bundle, keyDelivery }, { headers: { "Cache-Control": "no-store" } });
}

/**
 * Hands this device its Fiber key (`deliver` wraps it) if it may have it: the wallet's device, holding the lease.
 * Its node runs again once it has the key, so once the key is wrapped for it, every backup it made before stops
 * being restorable elsewhere (see `retireOwnBackups`), and so does any upload still on its way from before
 * (`keyDelivery`, see `saveFencedNodeBackup`). A key that couldn't be wrapped retires nothing.
 */
export async function fiberKeyAccess<T>(user: User, deviceIdHash: string, leaseId: string, deliver: (wallet: ReadyWallet) => Promise<T>): Promise<{ delivered: T; keyDelivery: string }> {
  const wallet = await readWallet(user);
  if (!wallet || wallet.status !== "ready") throw new Error("KeyWay wallet is not provisioned");
  if (wallet.primaryDeviceIdHash !== deviceIdHash) throw new Error("Fiber wallet is bound to another device");
  await requireLease(user, deviceIdHash, leaseId);
  const delivered = await deliver(wallet);
  // Wrapping takes a while: the lease may have run out and another device claimed the backups and been bound
  // meanwhile. Under the lock bootstrap claims and rebinds with, this device must still be the wallet's and hold the
  // lease (its row locked until the retire commits); otherwise it gets no key and nothing is retired.
  const keyDelivery = crypto.randomUUID();
  await withUserLock(user.id, async (sql) => {
    const current = await readWallet(user, sql);
    if (!current || current.status !== "ready" || current.primaryDeviceIdHash !== deviceIdHash) throw new Error("Fiber wallet is bound to another device");
    const [lease] = await sql`
      select 1 from keyway_v2_device_leases
      where user_id = ${user.id} and device_id_hash = ${deviceIdHash} and lease_id = ${leaseId} and expires_at > now()
      for update
    `;
    if (!lease) throw new Error("An active device lease is required");
    await retireOwnBackups(user, deviceIdHash, sql);
    await sql`
      update keyway_v2_device_leases set key_delivery = ${keyDelivery}::uuid
      where user_id = ${user.id} and device_id_hash = ${deviceIdHash} and lease_id = ${leaseId}
    `;
  });
  return { delivered, keyDelivery };
}

async function channelStateRequest(request: Request): Promise<Response> {
  const user = await authenticateUser(request);
  const { deviceIdHash } = await objectBody(request, "Invalid channel-state request");
  if (typeof deviceIdHash !== "string") throw new Error("Device ID hash is required");
  await markChannelOpened(user, deviceIdHash);
  return new Response(null, { status: 204 });
}

async function deviceLeaseRequest(request: Request): Promise<Response> {
  const user = await authenticateUser(request);
  const { operation, deviceIdHash, leaseId } = await objectBody(request, "Invalid lease request");
  if (typeof operation !== "string" || typeof deviceIdHash !== "string") {
    throw new Error("Lease operation and device ID hash are required");
  }
  const wallet = await readWallet(user);
  if (!wallet || wallet.status !== "ready") throw new Error("KeyWay wallet is not provisioned");
  if (wallet.primaryDeviceIdHash !== deviceIdHash) throw new Error("Fiber wallet is bound to another device");
  if (operation === "acquire") return Response.json(publicLease(await acquireLease(user, deviceIdHash)));
  if (typeof leaseId !== "string") throw new Error("Lease ID is required");
  if (operation === "heartbeat") return Response.json(publicLease(await heartbeatLease(user, deviceIdHash, leaseId)));
  if (operation === "release") {
    await releaseLease(user, deviceIdHash, leaseId);
    return new Response(null, { status: 204 });
  }
  throw new Error("Unsupported lease operation");
}

async function saveNodeBackupRequest(request: Request): Promise<Response> {
  const user = await authenticateUser(request);
  const body = await objectBody(request, "Invalid Fiber node backup request");
  const { deviceIdHash, leaseId, keyDelivery, backup } = body;
  if (typeof deviceIdHash !== "string" || typeof leaseId !== "string") {
    throw new Error("Device ID hash and lease ID are required");
  }
  if (typeof keyDelivery !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(keyDelivery)) {
    throw new Error("The Fiber key delivery this backup was taken with is required");
  }
  const wallet = await readWallet(user);
  if (!wallet || wallet.status !== "ready") throw new Error("KeyWay wallet is not provisioned");
  if (wallet.primaryDeviceIdHash !== deviceIdHash) throw new Error("Fiber wallet is bound to another device");
  await requireLease(user, deviceIdHash, leaseId);
  const parsed = parseNodeBackup(backup);
  if (parsed.databasePrefix !== `/wasm-${wallet.litPkpId}`) {
    throw new Error("Fiber node backup does not belong to this wallet");
  }
  return Response.json(await versionedMutation(request, user.id, "node-backup:save", body, () =>
    saveFencedNodeBackup(user, deviceIdHash, leaseId, keyDelivery, parsed),
  ));
}

async function loadNodeBackupRequest(request: Request): Promise<Response> {
  const user = await authenticateUser(request);
  const body = await objectBody(request, "Invalid Fiber node backup request");
  const { deviceIdHash, leaseId } = body;
  if (typeof deviceIdHash !== "string" || typeof leaseId !== "string") {
    throw new Error("Device ID hash and lease ID are required");
  }
  const wallet = await readWallet(user);
  if (!wallet || wallet.status !== "ready" || wallet.primaryDeviceIdHash !== deviceIdHash) {
    throw new Error("Fiber wallet is bound to another device");
  }
  await requireLease(user, deviceIdHash, leaseId);
  // A plain read, safe to repeat: it isn't run as an idempotent mutation, which would store the whole backup again.
  const backup = await readClaimedNodeBackup(user, deviceIdHash);
  const { sourceDeviceIdHash: _source, status: _status, claimedDeviceIdHash: _claimed, ...publicBackup } = backup;
  return Response.json(publicBackup, { headers: { "Cache-Control": "no-store" } });
}

async function confirmNodeBackupRequest(request: Request): Promise<Response> {
  const user = await authenticateUser(request);
  const body = await objectBody(request, "Invalid Fiber node backup confirmation");
  const { deviceIdHash, leaseId, generation } = body;
  if (typeof deviceIdHash !== "string" || typeof leaseId !== "string" || !Number.isSafeInteger(generation)) {
    throw new Error("Device ID hash, lease ID, and backup generation are required");
  }
  await requireLease(user, deviceIdHash, leaseId);
  await versionedMutation(request, user.id, "node-backup:confirm", body, async () => {
    await confirmNodeBackupRestored(user, deviceIdHash, generation as number);
    return { confirmed: true };
  });
  return new Response(null, { status: 204 });
}

async function signTransactionRequest(request: Request): Promise<Response> {
  const user = await authenticateUser(request);
  const body = await objectBody(request, "Invalid signing request");
  // General transactions go through the general policy; requests without a purpose are channel funding.
  if (body.purpose === "transaction") return generalSigningRequest(request, "transaction", body);
  const wallet = await readWallet(user);
  if (!wallet || wallet.status !== "ready") throw new Error("KeyWay wallet is not provisioned");
  const scope = await resolveAuthScope(request);
  const context: FundingContext = {
    user,
    wallet,
    appName: scope.name,
    email: () => sessionEmail(request),
    sendEmail: sendTransactionalEmail,
    rateLimit: consumeRateLimit,
    recordSigning: recordSigningEvent,
  };
  if (body.operation === "sign") return Response.json(await versionedMutation(request, user.id, "sign-transaction", body, () => fundingSigning(context, body)));
  return Response.json(await fundingSigning(context, body));
}

/** The account's pending transactions and its newest send-limit cell, which a client loads before it builds a send. */
async function pendingTransactionsRequest(request: Request): Promise<Response> {
  const user = await authenticateUser(request);
  const wallet = await readWallet(user);
  if (!wallet || wallet.status !== "ready") throw new Error("KeyWay wallet is not provisioned");
  const limit = await consumeRateLimit(`pending:${user.id}`, { max: 120, window: 60 });
  if (!limit.allowed) throw new Error(`Too many requests. Try again in ${limit.retryAfter ?? 60} seconds`);
  const client = new ccc.ClientPublicTestnet();
  const pending = await listPendingTransactions(user.id, nodeStatus(client));
  const sendLimit = await sendLimitHead(client, wallet, pending);
  // Send limits are on by default: an account that could have them is offered them on its next send.
  const offer = await sendLimitOffer(user, wallet, sendLimit, client).catch(() => undefined);
  return Response.json({
    transactions: pending.map(({ transaction }) => serializeTransaction(transaction)),
    ...(sendLimit ? { sendLimit: JSON.parse(ccc.stringify(sendLimit)) } : {}),
    ...(offer ? { sendLimitOffer: { ckb: offer.ckb.toString() } } : {}),
  }, { headers: { "Cache-Control": "no-store" } });
}

async function generalSigningRequest(
  request: Request,
  kind: "transaction" | "message" | "settings" | "recovery" | "recovery-backups",
  parsedBody?: Record<string, unknown>,
): Promise<Response> {
  const user = await authenticateUser(request);
  const body = parsedBody ?? await objectBody(request, "Invalid signing request");
  const wallet = await readWallet(user);
  if (!wallet || wallet.status !== "ready") throw new Error("KeyWay wallet is not provisioned");
  const scope = await resolveAuthScope(request);
  const context: SigningContext = {
    user,
    wallet,
    appName: scope.name,
    email: () => sessionEmail(request),
    sendEmail: sendTransactionalEmail,
    rateLimit: consumeRateLimit,
    recordSigning: recordSigningEvent,
  };
  const run = () => kind === "transaction" ? transactionSigning(context, body)
    : kind === "message" ? messageSigning(context, body)
    : kind === "recovery" ? recoverySetup(context, body)
    : kind === "recovery-backups" ? recoveryBackupChange(context, body)
    : signingSettings(context, body);
  const result = body.operation === "sign" || body.operation === "enable" || body.operation === "apply" ? await versionedMutation(request, user.id, `general-${kind}`, body, run) : await run();
  return Response.json(result, { headers: { "Cache-Control": "no-store" } });
}

async function developerAppsRequest(request: Request): Promise<Response> {
  const user = await authenticateUser(request);
  if (user.scopeId !== "dashboard") throw new Error("Dashboard session is required");
  const body = await objectBody(request, "Invalid developer application request");
  const operation = body.operation;
  if (operation === "list") return Response.json({ applications: await listApplications(user) });
  if (operation === "create") {
    if (typeof body.name !== "string") throw new Error("Application name is required");
    return Response.json(await createApplication(user, {
      name: body.name,
    }));
  }
  if (typeof body.appId !== "string") throw new Error("Application ID is required");
  if (operation === "update") {
    return Response.json(await updateApplication(user, {
      appId: body.appId,
      name: optionalString(body.name),
      disabled: optionalBoolean(body.disabled),
    }));
  }
  if (operation === "add-origin") {
    if (typeof body.origin !== "string") throw new Error("Application origin is required");
    if (body.environment !== "development" && body.environment !== "production") {
      throw new Error("Origin environment must be development or production");
    }
    return Response.json(await addApplicationOrigin(user, {
      appId: body.appId,
      origin: body.origin,
      environment: body.environment,
    }));
  }
  if (operation === "remove-origin") {
    if (typeof body.origin !== "string") throw new Error("Application origin is required");
    return Response.json(await removeApplicationOrigin(user, { appId: body.appId, origin: body.origin }));
  }
  throw new Error("Unsupported developer application operation");
}

async function objectBody(request: Request, message: string): Promise<Record<string, unknown>> {
  const body: unknown = await request.json();
  if (!body || typeof body !== "object") throw new Error(message);
  return body as Record<string, unknown>;
}

function parseNodeBackup(value: unknown) {
  if (!value || typeof value !== "object") throw new Error("Encrypted Fiber node backup is required");
  const backup = value as Record<string, unknown>;
  if (
    backup.formatVersion !== 1 ||
    typeof backup.databasePrefix !== "string" || !backup.databasePrefix.startsWith("/wasm-") ||
    typeof backup.salt !== "string" || Buffer.from(backup.salt, "base64").length !== 32 ||
    typeof backup.iv !== "string" || Buffer.from(backup.iv, "base64").length !== 12 ||
    typeof backup.ciphertext !== "string" || Buffer.from(backup.ciphertext, "base64").length > 12_000_000 ||
    typeof backup.digest !== "string" || !/^[0-9a-f]{64}$/.test(backup.digest)
  ) {
    throw new Error("Encrypted Fiber node backup is invalid");
  }
  return {
    formatVersion: 1 as const,
    databasePrefix: backup.databasePrefix,
    salt: backup.salt,
    iv: backup.iv,
    ciphertext: backup.ciphertext,
    digest: backup.digest,
  };
}

async function corsHeaders(request: Request): Promise<Headers | Response> {
  const origin = request.headers.get("origin");
  const allowed = (process.env.KEYWAY_ALLOWED_ORIGINS ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  if (new URL(request.url).pathname.includes("/keyway/")) {
    if (request.method !== "OPTIONS") {
      try { await resolveAuthScope(request); } catch { return jsonError("Application origin is not allowed", 403); }
    } else if (!origin) return jsonError("Origin is required", 403);
  } else if (origin && !allowed.includes(origin) && origin !== new URL(request.url).origin) {
    return jsonError("Origin is not allowed", 403);
  }
  const headers = new Headers({
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Idempotency-Key, X-KeyWay-App-Id, X-KeyWay-Auth-Scope",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
    ...SECURITY_HEADERS,
  });
  if (origin) headers.set("Access-Control-Allow-Origin", origin);
  return headers;
}

function apiPath(path: string): string {
  return path.startsWith("/api/v1/keyway/") ? path.replace("/api/v1/keyway/", "/api/keyway/") : path;
}

function versionedMutation<T>(
  request: Request,
  userId: string,
  operation: string,
  body: unknown,
  mutation: () => Promise<T>,
): Promise<T> {
  if (!new URL(request.url).pathname.startsWith("/api/v1/keyway/")) return mutation();
  return runIdempotentMutation(
    userId,
    operation,
    request.headers.get("idempotency-key") ?? "",
    body,
    mutation,
  );
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error("Expected a string value");
  return value;
}

function optionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error("Expected a boolean value");
  return value;
}

function optionalNumber(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number") throw new Error("Expected a number value");
  return value;
}

/** Every API response is private, uncacheable JSON. */
const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
} as const;

const LIT_OR_NETWORK_ERROR = /lit_node::|Actions failed|Lit Action failed|Lit returned|Lit has not granted|Lit could not|Chipotle|ECONN|fetch failed/i;
/** The email provider by its name, as a word: KeyWay's own "wait before resending" is not a provider failure. */
const EMAIL_PROVIDER_ERROR = /\bResend\b/;
const PROVIDER_ERROR = { test: (message: string) => LIT_OR_NETWORK_ERROR.test(message) || EMAIL_PROVIDER_ERROR.test(message) };

/**
 * Error text that is safe to show in a browser: provider internals (Lit stack traces, upstream responses)
 * become one plain sentence, control characters are stripped, and the length is capped.
 */
export function publicErrorMessage(message: string): string {
  if (PROVIDER_ERROR.test(message)) return "The Lit signature service is temporarily unavailable. Try again in a moment.";
  const clean = message.replace(/\u001b\[[0-9;]*m/g, "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return clean.length > 240 ? `${clean.slice(0, 237)}...` : clean || "KeyWay request failed";
}

function jsonError(message: string, status: number, headers?: Headers): Response {
  return Response.json({ error: message }, { status, headers: headers ?? new Headers(SECURITY_HEADERS) });
}

function publicLease(lease: { leaseId: string; expiresAt: string }) {
  return { leaseId: lease.leaseId, expiresAt: lease.expiresAt };
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing server configuration: ${name}`);
  return value;
}
