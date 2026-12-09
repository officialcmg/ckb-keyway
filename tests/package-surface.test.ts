import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("publishes only the React SDK entrypoint", async () => {
  const repositoryPackage = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const packageJson = JSON.parse(await readFile(new URL("../package.sdk.json", import.meta.url), "utf8"));

  assert.equal(repositoryPackage.private, true);
  assert.equal(packageJson.name, "@ckb-keyway/react");
  assert.deepEqual(Object.keys(packageJson.exports), [".", "./package.json"]);
  assert.deepEqual(packageJson.files, ["dist"]);
  assert.equal(packageJson.dependencies.postgres, undefined);
  assert.equal(packageJson.dependencies.stytch, undefined);
  assert.equal(packageJson.dependencies["@stytch/react"], undefined);
  assert.match(packageJson.dependencies["keyway-fiber-runtime"], /^npm:@nervosnetwork\/fiber-js@\d+\.\d+\.\d+$/);
  assert.equal(repositoryPackage.dependencies["keyway-fiber-runtime"], packageJson.dependencies["keyway-fiber-runtime"]);
  assert.equal(JSON.stringify(packageJson).includes("dist/server"), false);
  assert.match(repositoryPackage.scripts["build:sdk"], /--external react(?:\s|$)/);
  assert.match(repositoryPackage.scripts["build:sdk"], /--external react\/jsx-runtime(?:\s|$)/);
});

test("exports only the public SDK from one entrypoint", async () => {
  const sdk = await import("../src/sdk/react/index.ts");

  assert.deepEqual(Object.keys(sdk).sort(), [
    "FIBER_METHODS",
    "KeyWayError",
    "KeyWayFiberButton",
    "KeyWayLoginButton",
    "KeyWayProvider",
    "KeyWaySigner",
    "friendlyKeyWayError",
    "toKeyWayError",
    "useCkbWallet",
    "useFiber",
    "useKeyWay",
  ]);
});

test("the reference app imports the SDK package", async () => {
  const repositoryPackage = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const referenceApp = await readFile(new URL("../app/auth-panel.tsx", import.meta.url), "utf8");

  assert.equal(repositoryPackage.name, "ckb-keyway");
  assert.equal(typeof repositoryPackage.dependencies["@ckb-keyway/react"], "string");
  assert.match(referenceApp, /from "@ckb-keyway\/react"/);
  assert.doesNotMatch(referenceApp, /src\/sdk\/react/);
});

test("reference invoices expire after one hour in Fiber's seconds unit", async () => {
  const referenceApp = await readFile(new URL("../app/auth-panel.tsx", import.meta.url), "utf8");
  const docs = await readFile(new URL("../docs-site/content/docs/fiber-payments.mdx", import.meta.url), "utf8");
  for (const source of [referenceApp, docs]) {
    assert.match(source, /const INVOICE_EXPIRY_SECONDS = 60n \* 60n;/);
    assert.match(source, /expiry: toHex\(INVOICE_EXPIRY_SECONDS\)/);
    assert.doesNotMatch(source, /0x36ee80/i);
  }
});

test("defaults to managed testnet while retaining an explicit browser-wallet route", async () => {
  const provider = await readFile(new URL("../src/sdk/react/keyway-provider.tsx", import.meta.url), "utf8");
  const page = await readFile(new URL("../app/app/page.tsx", import.meta.url), "utf8");
  const demo = await readFile(new URL("../app/auth-panel.tsx", import.meta.url), "utf8");
  const view = await readFile(new URL("../app/app/demo-view.tsx", import.meta.url), "utf8");
  assert.match(provider, /fiberNode = "hosted"/);
  assert.match(page, /mode === "browser"/);
  assert.match(demo, /\/app\?mode=browser/);
  assert.match(view, /Each mode runs its own Fiber node\. Switching doesn&apos;t move open channels\./);
});

test("the published SDK depends on exactly the versions this repository tests", async () => {
  const packageJson = JSON.parse(await readFile(new URL("../package.sdk.json", import.meta.url), "utf8"));
  const lockfile = JSON.parse(await readFile(new URL("../package-lock.json", import.meta.url), "utf8"));
  assert.equal(packageJson.bundleDependencies ?? packageJson.bundledDependencies, undefined);
  // React is the app's own, so any supported version is fine; every other dependency is one the SDK runs on.
  const appProvided = new Set(["react"]);
  const pinned = ["dependencies", "optionalDependencies", "peerDependencies"]
    .flatMap((field) => Object.entries((packageJson[field] ?? {}) as Record<string, string>))
    .filter(([name]) => !appProvided.has(name));
  assert.ok(pinned.length > 0);
  for (const [name, range] of pinned) {
    // An exact version, never a range, tag, URL or workspace link that would let consumers install something else.
    const version = name === "keyway-fiber-runtime" ? range.replace(/^npm:@nervosnetwork\/fiber-js@/, "") : range;
    assert.match(version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, `${name} is pinned to an exact version, not "${range}"`);
    assert.equal(version, lockfile.packages[`node_modules/${name}`]?.version, `${name} is the version package-lock.json installs and tests`);
  }
  // A regular dependency, so every package manager installs the tested CCC for KeyWay (a peer is only a warning
  // under pnpm and yarn, and yarn 1 doesn't install it at all).
  assert.equal(packageJson.dependencies["@ckb-ccc/core"], "1.16.1");
  assert.equal(packageJson.peerDependencies?.["@ckb-ccc/core"], undefined);
});

test("the published package carries its own README, written for someone installing the SDK", async () => {
  const prepare = await readFile(new URL("../scripts/prepare-package.mjs", import.meta.url), "utf8");
  assert.match(prepare, /cp\(new URL\("package\.README\.md", root\), new URL\("README\.md", output\)\)/);
  assert.doesNotMatch(prepare, /new URL\("README\.md", root\)/);

  const readme = await readFile(new URL("../package.README.md", import.meta.url), "utf8");
  assert.match(readme, /^# @ckb-keyway\/react$/m);
  assert.match(readme, /npm install @ckb-keyway\/react/);
  // Every link works from the npm page: nothing relative to the repository.
  const links = [...readme.matchAll(/\]\(([^)]+)\)/g)].map((match) => match[1]);
  assert.ok(links.length > 0);
  for (const link of links) assert.match(link, /^https:\/\//, link);
  // Nothing about running KeyWay's own backend.
  assert.doesNotMatch(readme, /Postgres|Resend|Railway|Lit Chipotle|pack:sdk/i);
});

// 0.2.19 compiled Fiber Pay's browser code into the SDK's own file so that Vite needed no alias. A node in the
// browser built that way came back from a move to another device unable to reach its peer or find a route, in
// two live runs out of two, while the same run passed on 0.2.17's packaging and on the source. Until a build that
// passes that live run exists, Fiber Pay stays a dependency the app's bundler loads, as in 0.2.17.
test("the SDK build leaves Fiber Pay for the app's bundler, as the last packaging that passed the live device move did", async () => {
  const repositoryPackage = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  for (const script of ["build:sdk", "build:sdk:staging"]) {
    assert.doesNotMatch(repositoryPackage.scripts[script], /--config|--no-external|noExternal/);
  }
  const sdkPackage = JSON.parse(await readFile(new URL("../package.sdk.json", import.meta.url), "utf8"));
  assert.equal(sdkPackage.dependencies["@fiber-pay/sdk"], "0.2.8");
  assert.equal(sdkPackage.dependencies.zod, undefined);
  await assert.rejects(readFile(new URL("../tsup.sdk.config.ts", import.meta.url)), { code: "ENOENT" });
});
