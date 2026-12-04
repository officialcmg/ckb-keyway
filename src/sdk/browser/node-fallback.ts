import { KeyWayError, toKeyWayError } from "./keyway-error";

export type NodeKind = "hosted" | "browser";

/**
 * Starts the user's Fiber node as the app asked, or in the page when their node runs there.
 *
 * Hosted and browser nodes are separate nodes with their own channels, so a user has one kind for good, and
 * KeyWay's servers keep that, not the app:
 * - A user who has no hosted node, at a time none can be made, is sent to a browser node if the app allows it
 *   (`fallback`). The servers record it, and refuse if a hosted node was made for the user meanwhile.
 * - From then on the servers answer that user's hosted start with "runs in the browser", and the node starts in
 *   the page whatever the app asks for, with or without `fallback`.
 * - A user who has a hosted node is never moved: the failure that triggers the fallback is only ever given to a
 *   user without one.
 */
export async function connectWithFallback<T>(options: {
  requested: NodeKind;
  fallback?: "browser";
  /** Sends the user to a browser node for good; "hosted" when they turn out to have a hosted node. */
  useBrowserNode: () => Promise<NodeKind>;
  connect: (kind: NodeKind) => Promise<T>;
  /** Whether this page can run a browser node (it is cross-origin isolated). */
  isolated: () => boolean;
  /** False once this start has been replaced by another; a replaced start goes no further. */
  current?: () => boolean;
}): Promise<T> {
  if (options.requested === "browser") return options.connect("browser");
  try {
    return await options.connect("hosted");
  } catch (cause) {
    const code = toKeyWayError(cause).code;
    if (options.current?.() === false) throw cause;
    if (code === "NODE_RUNS_IN_BROWSER") {
      if (!options.isolated()) {
        throw new KeyWayError("NODE_RUNS_IN_BROWSER", "This account's Fiber node runs in the browser, and this page can't run one because it isn't cross-origin isolated.", false, { cause });
      }
      return options.connect("browser");
    }
    if (code !== "HOSTED_NODE_UNAVAILABLE" || options.fallback !== "browser") throw cause;
    if (!options.isolated()) {
      throw new KeyWayError("HOSTED_NODE_UNAVAILABLE", "Hosted Fiber nodes are full right now, and this page can't run a browser node because it isn't cross-origin isolated.", true, { cause });
    }
    const kind = await options.useBrowserNode();
    if (options.current?.() === false) throw cause;
    return options.connect(kind);
  }
}
