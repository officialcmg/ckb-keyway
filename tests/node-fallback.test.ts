import assert from "node:assert/strict";
import test from "node:test";
import { KeyWayApiError } from "../src/sdk/browser/api-client.ts";
import { KeyWayError, toKeyWayError } from "../src/sdk/browser/keyway-error.ts";
import { connectWithFallback, type NodeKind } from "../src/sdk/browser/node-fallback.ts";

const unavailable = () => new KeyWayApiError("Hosted Fiber nodes are full right now. Try again later, or use a browser node.", 503, "HOSTED_NODE_UNAVAILABLE");
const inBrowser = () => new KeyWayApiError("This account's Fiber node runs in the browser.", 409, "NODE_RUNS_IN_BROWSER");

/**
 * A stand-in for KeyWay's servers and the page: `hosted` is what a hosted start does, `madeMeanwhile` whether a
 * hosted node turns out to exist when the user is to be sent to a browser node. Once sent, hosted starts are
 * answered "runs in the browser", as the servers do.
 */
function setup(given: { hosted?: () => Promise<string>; madeMeanwhile?: boolean; isolated?: boolean; current?: () => boolean } = {}) {
  const done: string[] = [];
  let sent = false;
  return {
    done,
    options: {
      useBrowserNode: async (): Promise<NodeKind> => {
        done.push("asked to use a browser node");
        if (given.madeMeanwhile) return "hosted";
        sent = true;
        return "browser";
      },
      connect: async (kind: NodeKind) => {
        done.push(`start ${kind}`);
        if (kind === "browser") return "browser node";
        if (sent) throw inBrowser();
        return (given.hosted ?? (async () => "hosted node"))();
      },
      isolated: () => given.isolated ?? true,
      current: given.current ?? (() => true),
    },
  };
}

test("the API's codes become KeyWayErrors an app can check", () => {
  const error = toKeyWayError(unavailable());
  assert.deepEqual([error.code, error.retryable], ["HOSTED_NODE_UNAVAILABLE", true]);
  assert.match(error.message, /Hosted Fiber nodes are full/);
  assert.deepEqual([toKeyWayError(inBrowser()).code, toKeyWayError(inBrowser()).retryable], ["NODE_RUNS_IN_BROWSER", false]);
  assert.equal(toKeyWayError(new KeyWayApiError("KeyWay request failed", 503)).code, "UNKNOWN");
  // Anything can be thrown, including nothing at all.
  for (const nothing of [null, undefined, "plain text", 7]) assert.equal(toKeyWayError(nothing).code, "UNKNOWN");
});

test("a plain object that carries a code and a message keeps both", () => {
  // What an error looks like after it crossed a boundary that drops its class (JSON, postMessage, a state store).
  const error = toKeyWayError({ code: "HOSTED_NODE_UNAVAILABLE", message: "Hosted Fiber nodes are full right now." });
  assert.deepEqual([error.code, error.retryable, error.message], ["HOSTED_NODE_UNAVAILABLE", true, "Hosted Fiber nodes are full right now."]);
  assert.equal(toKeyWayError({ code: "NODE_RUNS_IN_BROWSER", message: "This account's Fiber node runs in the browser." }).message, "This account's Fiber node runs in the browser.");
  // The message is read for the failures that are told apart by their text, too.
  assert.equal(toKeyWayError({ message: "Failed to build route" }).code, "NO_ROUTE");
  // Only a string is a message; anything else is described as before.
  assert.equal(toKeyWayError({ code: "HOSTED_NODE_UNAVAILABLE", message: 7 }).message, "[object Object]");
  assert.equal(toKeyWayError({ code: "HOSTED_NODE_UNAVAILABLE" }).code, "HOSTED_NODE_UNAVAILABLE");
});

test("a start is what the app asked for while that works", async () => {
  for (const requested of ["hosted", "browser"] as const) {
    for (const fallback of [undefined, "browser"] as const) {
      const { done, options } = setup();
      assert.equal(await connectWithFallback({ ...options, requested, fallback }), `${requested} node`);
      assert.deepEqual(done, [`start ${requested}`]);
    }
  }
});

test("without the fallback, a user who can't get a hosted node gets the named error and nothing else happens", async () => {
  const { done, options } = setup({ hosted: async () => { throw unavailable(); } });
  await assert.rejects(connectWithFallback({ ...options, requested: "hosted" }), (error) => toKeyWayError(error).code === "HOSTED_NODE_UNAVAILABLE");
  assert.deepEqual(done, ["start hosted"]);
});

test("with the fallback, a user who can't get a hosted node gets a browser node and keeps it, even if the app drops the fallback", async () => {
  const { done, options } = setup({ hosted: async () => { throw unavailable(); } });
  assert.equal(await connectWithFallback({ ...options, requested: "hosted", fallback: "browser" }), "browser node");
  assert.deepEqual(done, ["start hosted", "asked to use a browser node", "start browser"]);
  // Later starts: the servers answer the hosted start with "runs in the browser", and the node starts in the page.
  for (const fallback of ["browser", undefined] as const) {
    done.length = 0;
    assert.equal(await connectWithFallback({ ...options, requested: "hosted", fallback }), "browser node");
    assert.deepEqual(done, ["start hosted", "start browser"]);
  }
});

test("a user for whom a hosted node was made meanwhile stays a hosted user", async () => {
  let refusals = 1;
  const { done, options } = setup({ madeMeanwhile: true, hosted: async () => { if (refusals-- > 0) throw unavailable(); return "hosted node"; } });
  assert.equal(await connectWithFallback({ ...options, requested: "hosted", fallback: "browser" }), "hosted node");
  assert.deepEqual(done, ["start hosted", "asked to use a browser node", "start hosted"]);
});

test("any other failure of a hosted start is passed on, and the user stays a hosted user", async () => {
  const { done, options } = setup({ hosted: async () => { throw new KeyWayApiError("KeyWay is temporarily unavailable. Try again in a moment.", 503); } });
  await assert.rejects(connectWithFallback({ ...options, requested: "hosted", fallback: "browser" }), /temporarily unavailable/);
  assert.deepEqual(done, ["start hosted"]);
});

test("a page that can't run a browser node reports why, and the user is not sent to one", async () => {
  const refused = setup({ hosted: async () => { throw unavailable(); }, isolated: false });
  await assert.rejects(connectWithFallback({ ...refused.options, requested: "hosted", fallback: "browser" }), (error) =>
    error instanceof KeyWayError && error.code === "HOSTED_NODE_UNAVAILABLE" && /isn't cross-origin isolated/.test(error.message));
  assert.deepEqual(refused.done, ["start hosted"]);
  // A user whose node already runs in the browser, on a page that can't run one.
  const sent = setup({ hosted: async () => { throw inBrowser(); }, isolated: false });
  await assert.rejects(connectWithFallback({ ...sent.options, requested: "hosted" }), (error) =>
    error instanceof KeyWayError && error.code === "NODE_RUNS_IN_BROWSER" && /isn't cross-origin isolated/.test(error.message));
  assert.deepEqual(sent.done, ["start hosted"]);
});

test("a start that was replaced by another goes no further", async () => {
  const replaced = setup({ hosted: async () => { throw unavailable(); }, current: () => false });
  await assert.rejects(connectWithFallback({ ...replaced.options, requested: "hosted", fallback: "browser" }));
  assert.deepEqual(replaced.done, ["start hosted"]);
  // Replaced while the servers were being asked: the user is recorded, but this start makes no node.
  let current = true;
  const late = setup({ hosted: async () => { throw unavailable(); }, current: () => current });
  const useBrowserNode = async () => { const kind = await late.options.useBrowserNode(); current = false; return kind; };
  await assert.rejects(connectWithFallback({ ...late.options, useBrowserNode, requested: "hosted", fallback: "browser" }));
  assert.deepEqual(late.done, ["start hosted", "asked to use a browser node"]);
});
