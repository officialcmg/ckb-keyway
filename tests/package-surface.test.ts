import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { builtinModules } from "node:module";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";

type PackageJson = {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
};

const ROOT = fileURLToPath(new URL("../", import.meta.url));

/** Builds the SDK with the `build:sdk` command (without type declarations) into a folder of its own under dist/. */
async function buildSdk(): Promise<{ file: string; remove(): Promise<void> }> {
  const repositoryPackage = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
  const [command, ...args] = (repositoryPackage.scripts["build:sdk"] as string).split(/\s+/);
  assert.equal(command, "tsup");
  const outDirAt = args.indexOf("--out-dir");
  assert.ok(outDirAt >= 0 && args.includes("--dts"));
  await mkdir(join(ROOT, "dist"), { recursive: true });
  const outDir = await mkdtemp(join(ROOT, "dist", "package-surface-"));
  args[outDirAt + 1] = relative(ROOT, outDir);
  await promisify(execFile)(process.execPath, [join(ROOT, "node_modules/tsup/dist/cli-default.js"), ...args.filter((arg) => arg !== "--dts"), "--silent"], { cwd: ROOT });
  return { file: join(outDir, "index.js"), remove: () => rm(outDir, { recursive: true, force: true }) };
}

/** The package a file belongs to: the nearest package.json above it that has a name. */
async function packageOwning(file: string): Promise<{ dir: string; json: PackageJson } | undefined> {
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    const json = await readFile(join(dir, "package.json"), "utf8").then((text) => JSON.parse(text) as PackageJson, () => undefined);
    if (json?.name) return { dir, json };
  }
  return undefined;
}

const packageNameOf = (specifier: string) => specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");

/**
 * Follows every import from the built SDK file through node_modules, the way an app's bundler does. Returns the
 * imports of a package that the importing package doesn't install (neither a dependency nor a required peer of
 * it), and the files reached. Node's own modules don't count: bundlers leave them out of a browser build.
 */
async function followImports(entry: string, sdkPackage: PackageJson): Promise<{ notInstalled: string[]; files: string[] }> {
  const notInstalled = new Set<string>();
  const nodeModules = new Set(builtinModules);
  const result = await build({
    entryPoints: [entry], bundle: true, write: false, format: "esm", platform: "browser", logLevel: "silent", metafile: true, absWorkingDir: ROOT,
    plugins: [{
      name: "installed-with-the-importer",
      setup(esbuild) {
        esbuild.onResolve({ filter: /^[^./]/ }, async (args) => {
          if (args.kind === "entry-point" || args.path.startsWith("node:") || nodeModules.has(args.path)) return undefined;
          const from = args.importer === entry ? sdkPackage : (await packageOwning(args.importer))?.json;
          const installed = new Set([
            from?.name,
            ...Object.keys(from?.dependencies ?? {}),
            ...Object.keys(from?.peerDependencies ?? {}).filter((peer) => !from?.peerDependenciesMeta?.[peer]?.optional),
          ]);
          if (!installed.has(packageNameOf(args.path))) notInstalled.add(`${from?.name ?? args.importer} imports "${args.path}"`);
          return undefined;
        });
      },
    }],
  });
  return { notInstalled: [...notInstalled].sort(), files: Object.keys(result.metafile.inputs) };
}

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

// A new app installs only what each package declares. @fiber-pay/sdk's own file imports "@nervosnetwork/fiber-js",
// an optional peer nothing installs (KeyWay installs that runtime as keyway-fiber-runtime), and Vite's development
// server then served a blank page with "Failed to resolve import" until the app added an alias for it.
test("an app's bundler can resolve every import of the built SDK from a plain install", async () => {
  const sdkPackage = JSON.parse(await readFile(join(ROOT, "package.sdk.json"), "utf8")) as PackageJson;
  const built = await buildSdk();
  try {
    const { notInstalled, files } = await followImports(built.file, sdkPackage);
    assert.deepEqual(notInstalled, []);

    // The browser node's runtime is reached under one name only, and it is the pinned Fiber release.
    const runtimes = new Map<string, PackageJson>();
    for (const file of files.filter((path) => /fiber-(js|runtime)/.test(path))) {
      const owner = await packageOwning(join(ROOT, file));
      if (owner?.json.name === "@nervosnetwork/fiber-js") runtimes.set(relative(ROOT, owner.dir), owner.json);
    }
    assert.deepEqual([...runtimes.keys()], ["node_modules/keyway-fiber-runtime"]);
    assert.equal(sdkPackage.dependencies?.["keyway-fiber-runtime"], `npm:@nervosnetwork/fiber-js@${runtimes.get("node_modules/keyway-fiber-runtime")?.version}`);

    // One file, with one place that loads the runtime. No import is marked for a bundler to skip: Vite serves such
    // an import as written, and it then resolves only where a package manager happened to put the package.
    assert.deepEqual(await readdir(dirname(built.file)), ["index.js"]);
    const source = await readFile(built.file, "utf8");
    assert.equal(source.match(/\bimport\(\s*"keyway-fiber-runtime"\s*\)/g)?.length, 1);
    assert.doesNotMatch(source, /@vite-ignore|webpackIgnore/);
  } finally {
    await built.remove();
  }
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

// The SDK declares zod because Fiber Pay's code, compiled into the SDK, imports it. A pin older than 4.6.6 would
// hold every app on a release with a published advisory (GHSA-mrhx-c7xc-m3w5) that a plain install of Fiber Pay
// would not get.
test("the SDK's zod pin is a release without the known advisory", async () => {
  const sdkPackage = JSON.parse(await readFile(new URL("../package.sdk.json", import.meta.url), "utf8"));
  const [major, minor, patch] = String(sdkPackage.dependencies.zod).split(".").map(Number);
  assert.ok(major === 4 && (minor > 6 || minor === 6 && patch >= 6), `zod ${sdkPackage.dependencies.zod}`);
});
