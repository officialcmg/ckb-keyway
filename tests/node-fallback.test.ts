import assert from "node:assert/strict";
import test from "node:test";
import { KeyWayApiError } from "../src/sdk/browser/api-client.ts";
import { KeyWayError, toKeyWayError } from "../src/sdk/browser/keyway-error.ts";
import { connectWithFallback, type NodeKind } from "../src/sdk/browser/node-fallback.ts";

const unavailable = () => new KeyWayApiError("Hosted Fiber nodes are full right now. Try again later, or use a browser node.", 503, "HOSTED_NODE_UNAVAILABLE");

/** A stand-in for the provider: what the user is recorded as, what each kind of start does, and what was done. */
function setup(given: { assigned?: "browser" | null; hosted?: () => Promise<string>; isolated?: boolean; current?: boolean } = {}) {
  const done: string[] = [];
  let assigned = given.assigned ?? null;
  return {
    done,
    options: {
      assignedNodeKind: async () => { done.push("asked"); return assigned; },
      useBrowserNode: async () => { done.push("recorded"); assigned = "browser"; },
      connect: async (kind: NodeKind) => {
        done.push(`start ${kind}`);
        return kind === "hosted" ? (given.hosted ?? (async () => "hosted node"))() : "browser node";
      },
      isolated: () => given.isolated ?? true,
      current: () => given.current ?? true,
    },
  };
}

test("the API's code for 'no hosted node can be made' becomes a KeyWayError an app can check", () => {
  const error = toKeyWayError(unavailable());
  assert.equal(error.code, "HOSTED_NODE_UNAVAILABLE");
  assert.equal(error.retryable, true);
  assert.match(error.message, /Hosted Fiber nodes are full/);
  assert.equal(toKeyWayError(new KeyWayApiError("KeyWay request failed", 503)).code, "UNKNOWN");
});

test("without the fallback, a start is exactly what the app asked for", async () => {
  for (const requested of ["hosted", "browser"] as const) {
    const { done, options } = setup();
    assert.equal(await connectWithFallback({ ...options, requested }), `${requested} node`);
    assert.deepEqual(done, [`start ${requested}`]);
  }
  const refused = setup({ hosted: async () => { throw unavailable(); } });
  await assert.rejects(connectWithFallback({ ...refused.options, requested: "hosted" }), (error) => toKeyWayError(error).code === "HOSTED_NODE_UNAVAILABLE");
  assert.deepEqual(refused.done, ["start hosted"]);
  // Asking for a browser node never involves the fallback, even when it is set.
  const browser = setup();
  assert.equal(await connectWithFallback({ ...browser.options, requested: "browser", fallback: "browser" }), "browser node");
  assert.deepEqual(browser.done, ["start browser"]);
});

test("with the fallback, a user who can get a hosted node gets one and nothing is recorded", async () => {
  const { done, options } = setup();
  assert.equal(await connectWithFallback({ ...options, requested: "hosted", fallback: "browser" }), "hosted node");
  assert.deepEqual(done, ["asked", "start hosted"]);
});

test("with the fallback, a user who can't get a hosted node gets a browser node and keeps it", async () => {
  const { done, options } = setup({ hosted: async () => { throw unavailable(); } });
  assert.equal(await connectWithFallback({ ...options, requested: "hosted", fallback: "browser" }), "browser node");
  assert.deepEqual(done, ["asked", "start hosted", "recorded", "start browser"]);
  // The next start, on any device, goes straight to the browser node, even if hosted nodes have room again.
  done.length = 0;
  assert.equal(await connectWithFallback({ ...options, requested: "hosted", fallback: "browser" }), "browser node");
  assert.deepEqual(done, ["asked", "start browser"]);
});

test("any other failure of a hosted start is passed on, and the user stays a hosted user", async () => {
  const { done, options } = setup({ hosted: async () => { throw new KeyWayApiError("KeyWay is temporarily unavailable. Try again in a moment.", 503); } });
  await assert.rejects(connectWithFallback({ ...options, requested: "hosted", fallback: "browser" }), /temporarily unavailable/);
  assert.deepEqual(done, ["asked", "start hosted"]);
});

test("a page that can't run a browser node reports why, and records nothing", async () => {
  const { done, options } = setup({ hosted: async () => { throw unavailable(); }, isolated: false });
  await assert.rejects(connectWithFallback({ ...options, requested: "hosted", fallback: "browser" }), (error) =>
    error instanceof KeyWayError && error.code === "HOSTED_NODE_UNAVAILABLE" && /isn't cross-origin isolated/.test(error.message));
  assert.deepEqual(done, ["asked", "start hosted"]);
});

test("a start that was replaced by another never falls back", async () => {
  const { done, options } = setup({ hosted: async () => { throw unavailable(); }, current: false });
  await assert.rejects(connectWithFallback({ ...options, requested: "hosted", fallback: "browser" }));
  assert.deepEqual(done, ["asked", "start hosted"]);
});
