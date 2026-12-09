import assert from "node:assert/strict";
import test from "node:test";
import { createElement, Fragment } from "react";
import { renderToString } from "react-dom/server";
import { KeyWayFiberButton, KeyWayLoginButton, KeyWayProvider, useCkbWallet, useFiber, useKeyWay } from "../src/sdk/react/index.ts";
import { lazyTabId } from "../src/sdk/browser/logout-handoff.ts";

// Next.js with `cacheComponents` (create-next-app's default) prerenders client components and stops the build at
// "Next.js encountered the unstable value `crypto.randomUUID()` in a Client Component" when one makes a random
// value or reads the clock while rendering, unless the app wraps it in a Suspense boundary.
test("rendering the provider, its buttons and its hooks makes no random value and doesn't read the clock", (t) => {
  const unstable: string[] = [];
  const note = (name: string) => () => {
    // Only the SDK's own calls: React's renderer may read the clock for its own scheduling.
    const stack = new Error().stack ?? "";
    if (stack.includes("/src/sdk/")) unstable.push(`${name}\n${stack}`);
  };
  const randomUUID = crypto.randomUUID.bind(crypto);
  const getRandomValues = crypto.getRandomValues.bind(crypto);
  const random = Math.random;
  const now = Date.now;
  t.mock.method(crypto, "randomUUID", () => (note("crypto.randomUUID()")(), randomUUID()));
  t.mock.method(crypto, "getRandomValues", (array: Uint8Array<ArrayBuffer>) => (note("crypto.getRandomValues()")(), getRandomValues(array)));
  t.mock.method(Math, "random", () => (note("Math.random()")(), random()));
  t.mock.method(Date, "now", () => (note("Date.now()")(), now()));

  function Hooks() {
    const keyway = useKeyWay();
    const wallet = useCkbWallet();
    const fiber = useFiber();
    return createElement("p", null, `${keyway.ready} ${wallet.status} ${fiber.status}`);
  }
  const children = createElement(Fragment, null, createElement(Hooks), createElement(KeyWayLoginButton), createElement(KeyWayFiberButton));
  const html = renderToString(createElement(KeyWayProvider, { appId: "keyway_test", appName: "Acme Pay", theme: "light", children }));

  assert.equal(html, '<p>false disconnected stopped</p><button type="button" disabled="">Loading...</button><button type="button">Start Fiber</button>');
  assert.deepEqual(unstable, []);
});

test("a tab's ID is made when it is first asked for, and stays the same after that", (t) => {
  const made = t.mock.method(crypto, "randomUUID");
  const tabId = lazyTabId();
  const other = lazyTabId();
  assert.equal(made.mock.callCount(), 0);

  const id = tabId();
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(made.mock.callCount(), 1);
  assert.equal(tabId(), id);
  assert.equal(tabId(), id);
  assert.equal(made.mock.callCount(), 1);
  // Each tab (each provider) has its own.
  assert.notEqual(other(), id);
});
