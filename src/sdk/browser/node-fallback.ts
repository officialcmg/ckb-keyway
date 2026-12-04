import { KeyWayError, toKeyWayError } from "./keyway-error";

export type NodeKind = "hosted" | "browser";

/**
 * Starts the user's Fiber node as the app asked, or, when the app allows it, in the page for a user who has no
 * hosted node at a time KeyWay can't make one.
 *
 * Hosted and browser nodes are separate nodes with their own channels, so the choice is made once: a user sent to
 * a browser node is recorded and starts there from then on, and a user who already has a hosted node is never
 * moved (the failure that triggers the fallback is only ever given to a user without one).
 */
export async function connectWithFallback<T>(options: {
  requested: NodeKind;
  fallback?: "browser";
  /** "browser" for a user recorded as sent to a browser node before. */
  assignedNodeKind: () => Promise<"browser" | null>;
  /** Records that the user's node runs in the browser from now on. */
  useBrowserNode: () => Promise<void>;
  connect: (kind: NodeKind) => Promise<T>;
  /** Whether this page can run a browser node (it is cross-origin isolated). */
  isolated: () => boolean;
  /** False once this start has been replaced by another; a replaced start never falls back. */
  current?: () => boolean;
}): Promise<T> {
  const mayFallBack = options.requested === "hosted" && options.fallback === "browser";
  if (!mayFallBack) return options.connect(options.requested);
  if (await options.assignedNodeKind() === "browser") return options.connect("browser");
  try {
    return await options.connect("hosted");
  } catch (cause) {
    if (toKeyWayError(cause).code !== "HOSTED_NODE_UNAVAILABLE" || options.current?.() === false) throw cause;
    if (!options.isolated()) {
      throw new KeyWayError(
        "HOSTED_NODE_UNAVAILABLE",
        "Hosted Fiber nodes are full right now, and this page can't run a browser node because it isn't cross-origin isolated.",
        true,
        { cause },
      );
    }
    await options.useBrowserNode();
    return options.connect("browser");
  }
}
