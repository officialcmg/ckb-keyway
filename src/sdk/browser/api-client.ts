import type * as ccc from "@ckb-ccc/core";
import type { SendLimitHead } from "./send-limits";

export type KeyWayApiClientOptions = {
  fetch?: typeof globalThis.fetch;
  appId?: string;
};

export class KeyWayApiError extends Error {
  /** `code` names the failure when the API gives it one, such as "HOSTED_NODE_UNAVAILABLE". */
  constructor(message: string, readonly status: number, readonly code?: string) { super(message); }
}

export type NodeBackupPayload = {
  formatVersion: 1;
  databasePrefix: string;
  salt: string;
  iv: string;
  ciphertext: string;
  digest: string;
};

export type ClaimedNodeBackup = NodeBackupPayload & { generation: number };

const KEYWAY_API_BASE_URL = process.env.KEYWAY_API_TARGET === "staging"
  ? "https://keyway-api-staging-staging.up.railway.app"
  : "https://api.ckbkeyway.dev";
const KEYWAY_API_PATH = "/api/v1/keyway";

export class KeyWayApiClient {
  private readonly fetcher: typeof globalThis.fetch;
  private readonly appId?: string;

  constructor(options: KeyWayApiClientOptions = {}) {
    this.fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.appId = options.appId;
  }

  async sendCode(email: string): Promise<{ challengeId: string }> {
    return this.publicJson(`${KEYWAY_API_PATH}/auth/send-code`, { email });
  }

  legacyCleanup(): Promise<{ epoch: string; prefixes: string[] }> {
    return this.publicJson(`${KEYWAY_API_PATH}/auth/legacy-cleanup`, {});
  }

  async verifyCode(challengeId: string, code: string): Promise<{ sessionToken: string; user: { id: string }; expiresAt: string }> {
    return this.publicJson(`${KEYWAY_API_PATH}/auth/verify-code`, { challengeId, code });
  }

  async session(authToken: string): Promise<{ user: { id: string }; expiresAt: string; sessionToken?: string }> {
    return this.json(`${KEYWAY_API_PATH}/auth/session`, authToken, {});
  }

  async logout(authToken: string): Promise<void> {
    const response = await this.request(`${KEYWAY_API_PATH}/auth/logout`, authToken, {});
    if (!response.ok) throw new Error(await responseError(response, "Could not log out"));
  }

  bootstrap(authToken: string, body: {
    deviceIdHash: string;
    nodeMode?: "browser" | "managed";
    keyCustody: "lit";
  }) {
    return this.idempotentJson(`${KEYWAY_API_PATH}/bootstrap`, authToken, body);
  }

  /** Returns the sealed Fiber key bundle; only the browser holding the matching one-time key can open it. */
  async loadFiberKey(authToken: string, body: { deviceIdHash: string; leaseId: string; recipientPublicKey: string }): Promise<unknown> {
    const response = await this.request(`${KEYWAY_API_PATH}/fiber-key`, authToken, body);
    if (!response.ok) throw new Error(await responseError(response, "Could not unlock Fiber credentials"));
    return response.json();
  }

  async markChannelOpened(authToken: string, body: { deviceIdHash: string }): Promise<void> {
    const response = await this.request(`${KEYWAY_API_PATH}/channel-state`, authToken, body);
    if (!response.ok) throw new Error(await responseError(response, "Could not protect Fiber channel recovery state"));
  }

  async requestLease(
    authToken: string,
    body: { operation: string; deviceIdHash: string; leaseId?: string },
  ): Promise<{ leaseId: string; expiresAt: string }> {
    const response = await this.request(`${KEYWAY_API_PATH}/device-lease`, authToken, body);
    if (response.status === 204) return { leaseId: body.leaseId ?? "", expiresAt: "" };
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? "Device lease failed");
    return result;
  }

  signTransaction(authToken: string, body: Record<string, unknown>) {
    return body.operation === "sign"
      ? this.idempotentJson(`${KEYWAY_API_PATH}/sign-transaction`, authToken, body)
      : this.json(`${KEYWAY_API_PATH}/sign-transaction`, authToken, body);
  }

  signMessage(authToken: string, body: Record<string, unknown>) {
    return body.operation === "sign"
      ? this.idempotentJson(`${KEYWAY_API_PATH}/sign-message`, authToken, body)
      : this.json(`${KEYWAY_API_PATH}/sign-message`, authToken, body);
  }

  recovery(authToken: string, body: Record<string, unknown>) {
    return body.operation === "enable"
      ? this.idempotentJson(`${KEYWAY_API_PATH}/recovery`, authToken, body)
      : this.json(`${KEYWAY_API_PATH}/recovery`, authToken, body);
  }

  recoveryBackups(authToken: string, body: Record<string, unknown>) {
    return body.operation === "apply"
      ? this.idempotentJson(`${KEYWAY_API_PATH}/recovery-backups`, authToken, body)
      : this.json(`${KEYWAY_API_PATH}/recovery-backups`, authToken, body);
  }

  /**
   * The account's transactions KeyWay signed that may still be in the node's pool, oldest first, and its newest
   * send-limit cell. A signer loads them before it builds a send, so it never picks a cell another client spent.
   */
  pendingTransactions(authToken: string): Promise<{ transactions: ccc.TransactionLike[]; sendLimit?: SendLimitHead; sendLimitOffer?: { ckb: string } }> {
    return this.json(`${KEYWAY_API_PATH}/pending-transactions`, authToken, {});
  }

  signingSettings(authToken: string, body: Record<string, unknown>) {
    return this.json(`${KEYWAY_API_PATH}/signing-settings`, authToken, body);
  }

  managedNode<T>(
    authToken: string,
    body: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<T> {
    return this.json(`${KEYWAY_API_PATH}/managed-node`, authToken, body, idempotencyKey
      ? { "Idempotency-Key": idempotencyKey }
      : undefined);
  }

  /** "browser" for a user who was given a browser node because no hosted node could be made; otherwise null. */
  async assignedNodeKind(authToken: string): Promise<"browser" | null> {
    const { kind } = await this.managedNode<{ kind?: unknown }>(authToken, { operation: "node-kind" });
    return kind === "browser" ? "browser" : null;
  }

  /** Records that this user's Fiber node runs in the browser from now on. */
  async useBrowserNode(authToken: string): Promise<void> {
    await this.managedNode(authToken, { operation: "use-browser-node" });
  }

  /** KeyWay's watchtower for browser nodes: register a channel, send its newest revocation, or read the status. */
  watchtower<T = unknown>(authToken: string, body: Record<string, unknown>): Promise<T> {
    return this.json(`${KEYWAY_API_PATH}/watchtower`, authToken, body);
  }

  saveNodeBackup(
    authToken: string,
    body: { deviceIdHash: string; leaseId: string; keyDelivery: string; backup: NodeBackupPayload },
  ): Promise<{ generation: number; digest: string }> {
    return this.idempotentJson(`${KEYWAY_API_PATH}/node-backup/save`, authToken, body);
  }

  loadNodeBackup(
    authToken: string,
    body: { deviceIdHash: string; leaseId: string },
  ): Promise<ClaimedNodeBackup> {
    return this.idempotentJson(`${KEYWAY_API_PATH}/node-backup/load`, authToken, body);
  }

  async confirmNodeBackup(
    authToken: string,
    body: { deviceIdHash: string; leaseId: string; generation: number },
  ): Promise<void> {
    const response = await this.request(
      `${KEYWAY_API_PATH}/node-backup/confirm`,
      authToken,
      body,
      { "Idempotency-Key": crypto.randomUUID() },
    );
    if (!response.ok) throw new Error(await responseError(response, "Could not confirm Fiber state restoration"));
  }

  private async publicJson<T>(path: string, body: unknown): Promise<T> {
    const response = await this.fetcher(`${KEYWAY_API_BASE_URL}${path}`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) throw new KeyWayApiError(result.error ?? "KeyWay request failed", response.status, typeof result.code === "string" ? result.code : undefined);
    return result;
  }

  private async json<T>(
    path: string,
    authToken: string,
    body: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<T> {
    const response = await this.request(path, authToken, body, extraHeaders);
    const result = await response.json();
    if (!response.ok) throw new KeyWayApiError(result.error ?? "KeyWay request failed", response.status, typeof result.code === "string" ? result.code : undefined);
    return result;
  }

  private idempotentJson<T>(path: string, authToken: string, body: unknown): Promise<T> {
    return this.json(path, authToken, body, { "Idempotency-Key": crypto.randomUUID() });
  }

  private request(
    path: string,
    authToken: string,
    body: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<Response> {
    const request = () => this.fetcher(`${KEYWAY_API_BASE_URL}${path}`, {
      method: "POST",
      headers: { ...this.headers(authToken), ...extraHeaders },
      body: JSON.stringify(body),
    });
    if (!extraHeaders?.["Idempotency-Key"]) return request();
    return request().then(
      (response) => [502, 503, 504].includes(response.status) ? request() : response,
      () => request(),
    );
  }

  private headers(authToken?: string): Record<string, string> {
    return {
      "Content-Type": "application/json",
      ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
      ...(this.appId ? { "X-KeyWay-App-Id": this.appId } : {}),
    };
  }
}

async function responseError(response: Response, fallback: string): Promise<string> {
  const result = await response.json().catch(() => ({}));
  return result.error ?? fallback;
}
