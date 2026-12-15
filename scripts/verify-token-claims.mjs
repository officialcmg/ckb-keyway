// Temporary, for one run: a KeyWay browser node with channels in a test token (KWT, a standard xUDT) that were
// force-closed on 2026-12-14. Stage "claims" signs the test account in on a new device, keeps the page open while
// the in-page watchtower claims both channels after their delay, and checks the tokens reach the account.
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile, readFile, appendFile } from "node:fs/promises";
import * as ccc from "@ckb-ccc/core";
import { build } from "esbuild";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright");
const api = "https://api.ckbkeyway.dev/api/v1/keyway";
const origin = "https://www.ckbkeyway.dev";
const browserMode = true;
let verifyWrongCode = false;
const appId = process.env.KEYWAY_TEST_APP_ID;
const tokenKey = process.env.KEYWAY_TEST_TOKEN_KEY;
const evidenceDirectory = process.env.TOKEN_RUN_DIR ?? await mkdtemp("/tmp/keyway-token-run-");
const stage = process.argv[2];
assert.ok(appId && stage, "KEYWAY_TEST_APP_ID and a stage are required");
await mkdir(evidenceDirectory, { recursive: true });
const PEER_RPC = "http://127.0.0.1:8227";
const PEER_PUBKEY = "03f1f76ad069bb860dc94c4f6c4c261c596c136f4384602b2a75bd04a712549b76";
const UNIT = 100_000_000n;
const chain = new ccc.ClientPublicTestnet();
// Only the stages that fund accounts need the key that minted the token.
const holderSigner = tokenKey ? new ccc.SignerCkbPrivateKey(chain, tokenKey) : undefined;
const holderLock = holderSigner ? (await holderSigner.getRecommendedAddressObj()).script : undefined;
const xudt = await chain.getKnownScript(ccc.KnownScript.XUdt);
const KWT_TYPE = { codeHash: xudt.codeHash, hashType: xudt.hashType, args: "0xa387e90611baae66f4a45c48a7d0c6b93e5130a69eb057aba58a0e6dc8cfdb6d" };
const KWT = { code_hash: KWT_TYPE.codeHash, hash_type: KWT_TYPE.hashType, args: KWT_TYPE.args };
// The browser node's config comes from @fiber-pay/sdk's builder, which whitelists RUSD only: for this run the
// bundle also takes the tokens the page names in `__keywayTestTokens`.
let injected = false;
const whitelist = { name: "test-token-whitelist", setup(b) {
  b.onLoad({ filter: /@fiber-pay[\\/]sdk[\\/]dist[\\/]browser[\\/]index\.js$/ }, async args => {
    const source = await readFile(args.path, "utf8");
    const before = "isTestnet ? [TESTNET_RUSD_UDT] : []";
    assert.ok(source.includes(before), "the config builder's whitelist default has moved");
    injected = true;
    return { contents: source.replace(before, "isTestnet ? [TESTNET_RUSD_UDT, ...(globalThis.__keywayTestTokens ?? [])] : []"), loader: "js" };
  });
} };
const bundle = await build({ entryPoints: ["tests/fixtures/react-sdk.tsx"], bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic", plugins: [whitelist], define: { "process.env.KEYWAY_API_TARGET": '"production"', "process.env.NODE_ENV": '"development"' } });
assert.ok(injected, "the test token was not added to the browser node's whitelist");
const TEST_TOKENS = [{ name: "KWT", script: KWT, cell_deps: [{ type_id: { code_hash: "0x00000000000000000000000000000000000000000000000000545950455f4944", hash_type: "type", args: "0x44ec8b96663e06cc94c8c468a4d46d7d9af69eaf418f6390c9f11bb763dda0ae" } }], auto_accept_amount: 1e8 }];
async function json(url, body, token, headers = {}) {
  let response;
  for (let attempt = 0; attempt < 4; attempt++) {
    response = await fetch(url, { method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", ...(url.startsWith(api) ? { Origin: origin, "X-KeyWay-App-Id": appId } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30_000) });
    if (response.status !== 429 || attempt === 3) break;
    await new Promise(resolve => setTimeout(resolve, 20_000));
  }
  if (!response.ok) throw new Error(`Verification request failed: ${response.status} ${new URL(url).pathname}`);
  if (response.status === 204) return;
  return response.json();
}
async function markSeen(mailbox) {
  for (const message of (await json("https://api.mail.tm/messages", undefined, mailbox.token))["hydra:member"]) mailbox.seen.add(message.id);
}
async function nextCode(mailbox, digits = 6) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    for (const message of (await json("https://api.mail.tm/messages", undefined, mailbox.token))["hydra:member"]) {
      if (mailbox.seen.has(message.id)) continue;
      const full = await json(`https://api.mail.tm/messages/${message.id}`, undefined, mailbox.token);
      // Funding emails contain eight decimal places before the code. Match its label, never an arbitrary number.
      const code = `${full.text ?? ""}`.match(new RegExp(`(?:Your confirmation code is|Your code is)\\s+(\\d{${digits}})\\b`, "i"))?.[1];
      if (code) { mailbox.seen.add(message.id); return code; }
    }
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  throw new Error(`Disposable ${digits}-digit email did not arrive within two minutes`);
}
// Drive the actual dialogs; never log mailbox addresses, codes, sessions or browser storage.
async function signIn(page, mailbox, live = false) {
  await markSeen(mailbox);
  if (live) await page.getByRole("button", { name: "Sign in with email", exact: true }).click();
  else {
    await page.waitForFunction(() => window.probe?.auth.ready);
    await page.evaluate(() => { window.probe.auth.login(); });
  }
  await page.locator('input[type="email"]').fill(mailbox.email);
  for (let attempt = 0; attempt < 5; attempt++) {
    const sent = page.waitForResponse(response => response.url().endsWith("/auth/send-code") && response.request().method() === "POST");
    await page.locator('input[type="email"]').press("Enter");
    const response = await sent;
    if (response.ok()) break;
    if (response.status() !== 429 || attempt === 4) throw new Error(`UI sign-in request failed: HTTP ${response.status()}`);
    const body = await response.json();
    const seconds = Number(String(body.error ?? "").match(/(?:in|wait) (\d+) seconds/i)?.[1] ?? 60);
    console.log(`Sign-in cooldown: waiting ${seconds + 1}s before retry`);
    await page.waitForTimeout((seconds + 1) * 1000);
  }
  await page.locator('input[autocomplete="one-time-code"]').fill(await nextCode(mailbox));
}
async function record(event, details = {}) {
  const row = { at: new Date().toISOString(), event, ...details };
  await appendFile(`${evidenceDirectory}/results.jsonl`, `${JSON.stringify(row)}\n`, { mode: 0o600 });
  console.log(event, JSON.stringify(details));
}
// Start operations without blocking Playwright while the SDK waits for a user dialog.
async function approved(page, mailbox, operation, argument, buttons, validate) {
  await markSeen(mailbox);
  await page.evaluate(({ source, argument }) => {
    window.liveOperation = { done: false };
    Promise.resolve().then(() => (0, eval)(`(${source})`)(argument)).then(
      value => { window.liveOperation = { done: true, value: JSON.parse(JSON.stringify(value ?? null, (_k, v) => typeof v === "bigint" ? v.toString() : v)) }; },
      error => { window.liveOperation = { done: true, error: error.message }; },
    );
  }, { source: operation.toString(), argument });
  const deadline = Date.now() + 360_000;
  let nextProgress = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => window.liveOperation);
    if (state.done) {
      if (state.error) throw new Error(state.error);
      return state.value;
    }
    if (await page.getByRole("heading", { name: "Couldn't confirm", exact: true }).isVisible()) {
      const error = (await page.getByRole("alert").allTextContents()).join("; ");
      await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
      await page.waitForFunction(() => window.liveOperation.done);
      throw new Error(error);
    }
    if (Date.now() >= nextProgress) {
      console.log("Waiting for operation", JSON.stringify({ headings: await page.getByRole("dialog").getByRole("heading").allTextContents(), alerts: (await page.getByRole("alert").allTextContents()).map(text => text.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[disposable email]")) }));
      nextProgress = Date.now() + 30_000;
    }
    const code = page.locator('input[autocomplete="one-time-code"]');
    // The box can close between two looks at it: a missing box is not waited for.
    if (await code.isVisible() && await code.isEnabled({ timeout: 2000 }).catch(() => false) && !(await code.inputValue({ timeout: 2000 }).catch(() => "gone"))) {
      const digits = Number(await code.getAttribute("maxlength")) || 8;
      const value = await nextCode(mailbox, digits);
      if (verifyWrongCode && digits === 8) {
        verifyWrongCode = false;
        await code.fill(value === "00000000" ? "11111111" : "00000000");
        await page.getByRole("alert").filter({ hasText: "That email code isn't right" }).waitFor({ timeout: 60_000 });
        await record("PASS incorrect confirmation code remains retryable");
      }
      await code.fill(value);
    } else {
      for (const name of buttons) {
        const button = page.getByRole("dialog").getByRole("button", { name, exact: true });
        if (await button.isVisible() && await button.isEnabled()) {
          if (validate) await validate(name, await page.getByRole("dialog").innerText());
          await button.click();
          break;
        }
      }
    }
    await page.waitForTimeout(500);
  }
  throw new Error(`Operation timed out; visible dialog: ${(await page.getByRole("dialog").getByRole("heading").allTextContents()).join(", ")}`);
}
async function rpc(method, params) {
  const result = await json("https://testnet.ckb.dev/", { id: 1, jsonrpc: "2.0", method, params });
  if (result.error) throw new Error(`CKB ${method}: ${result.error.message}`);
  return result.result;
}
async function committed(hash) {
  for (let attempt = 0; attempt < 90; attempt++) {
    const result = await rpc("get_transaction", [hash]);
    if (result?.tx_status.status === "committed") return result;
    if (result?.tx_status.status === "rejected") throw new Error(`CKB transaction rejected: ${hash}`);
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  throw new Error(`CKB transaction not committed within three minutes: ${hash}`);
}
async function fixture(page) {
  const isolation = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" };
  await page.route(`${origin}/__sdk-verification*`, route => route.fulfill({ contentType: "text/html", headers: isolation, body: '<div id="root"></div><script src="/__sdk-fixture.js"></script>' }));
  await page.route(`${origin}/__sdk-fixture.js`, route => route.fulfill({ contentType: "text/javascript", headers: isolation, body: Buffer.from(bundle.outputFiles[0].contents) }));
  await page.goto(`${origin}/__sdk-verification?app=${encodeURIComponent(appId)}${browserMode ? "&browser" : ""}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
}
/** Sends this page's signing requests through the configured proxy, when one is set. Every page needs it. */
async function routeSigning(page) {
  if (!process.env.KEYWAY_TEST_SIGNING_PROXY) return;
  await page.route(`${api}/sign-transaction`, async route => {
    const response = await route.fetch({ url: `${process.env.KEYWAY_TEST_SIGNING_PROXY}/api/v1/keyway/sign-transaction` });
    await route.fulfill({ response });
  });
}
function observeRuntime(page) {
  page.on("pageerror", error => console.log("Browser runtime error:", error.message.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[disposable email]")));
  page.on("console", message => { if (/panicked at|Uncaught RuntimeError/.test(message.text())) console.log("WASM diagnostic:", message.text().slice(0, 2000)); });
}
function base58(bytes) {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = BigInt("0x" + Buffer.from(bytes).toString("hex")), out = "";
  while (n > 0n) { out = alphabet[Number(n % 58n)] + out; n /= 58n; }
  return out;
}
const PEER_ID = base58(Buffer.concat([Buffer.from([0x12, 0x20]), createHash("sha256").update(Buffer.from(PEER_PUBKEY, "hex")).digest()]));
const PEER_ADDRESS = `/ip4/127.0.0.1/tcp/8228/ws/p2p/${PEER_ID}`;
async function peer(method, params = {}) {
  const response = await fetch(PEER_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params: [params] }), signal: AbortSignal.timeout(30_000) });
  const body = await response.json();
  if (body.error) throw new Error(`peer ${method}: ${JSON.stringify(body.error).slice(0, 300)}`);
  return body.result;
}
/** The KWT an address holds on-chain, with its cells. */
async function kwtOf(lock) {
  let total = 0n, cells = 0;
  for await (const cell of chain.findCellsOnChain({ script: lock, scriptType: "lock", scriptSearchMode: "exact", filter: { script: KWT_TYPE }, withData: true })) {
    total += ccc.numFromBytes(ccc.bytesFrom(cell.outputData).slice(0, 16)); cells++;
  }
  return { total, cells };
}
async function sendKwtFromHolder(toLock, amount) {
  const sized = lock => { const output = ccc.CellOutput.from({ capacity: 0n, lock, type: KWT_TYPE }); output.capacity = ccc.fixedPointFrom(output.occupiedSize + 16); return output; };
  const tx = ccc.Transaction.from({ outputs: [sized(toLock)], outputsData: [ccc.numLeToBytes(amount, 16)] });
  await tx.completeInputsByUdt(holderSigner, KWT_TYPE);
  const change = await tx.getInputsUdtBalance(chain, KWT_TYPE) - tx.getOutputsUdtBalance(KWT_TYPE);
  if (change > 0n) tx.addOutput(sized(holderLock), ccc.numLeToBytes(change, 16));
  await tx.addCellDepsOfKnownScripts(chain, ccc.KnownScript.XUdt);
  await tx.completeInputsByCapacity(holderSigner);
  await tx.completeFeeBy(holderSigner, 1000);
  return holderSigner.sendTransaction(tx);
}
const save = async (name, value) => writeFile(`${evidenceDirectory}/${name}.json`, JSON.stringify(value, (_k, v) => typeof v === "bigint" ? v.toString() : v, 1), { mode: 0o600 });
const load = async name => readFile(`${evidenceDirectory}/${name}.json`, "utf8").then(JSON.parse).catch(() => undefined);

const domain = (await json("https://api.mail.tm/domains"))["hydra:member"][0].domain;
const saved = await load("account") ?? (process.env.TOKEN_ACCOUNT_EMAIL ? { email: process.env.TOKEN_ACCOUNT_EMAIL, password: process.env.TOKEN_ACCOUNT_PASSWORD } : undefined);
const email = saved?.email ?? `keyway-sdk-${randomBytes(8).toString("hex")}@${domain}`;
const password = saved?.password ?? randomBytes(24).toString("base64url");
if (!saved) await json("https://api.mail.tm/accounts", { address: email, password });
const mailbox = { email, token: (await json("https://api.mail.tm/token", { address: email, password })).token, seen: new Set() };
await save("account", { ...saved, email, password });
const context = await chromium.launchPersistentContext(`${evidenceDirectory}/profile`, { headless: true, ...(process.env.PLAYWRIGHT_CHANNEL === "chromium" ? {} : { channel: "chrome" }), args: ["--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests"] });
const page = await context.newPage();
page.setDefaultTimeout(120_000);
observeRuntime(page);
const watch = [];
page.on("console", message => { const text = message.text(); if (/WebSocket connection/.test(text)) console.log("page:", text.slice(0, 200)); if (/\[keyway\]/.test(text)) { watch.push(text); if (/watchtower|reserve|sweep|claim/i.test(text)) console.log("page:", text.slice(0, 400)); } });
page.on("response", async response => {
  if (response.url().startsWith(api) && response.status() >= 400) {
    const body = await response.json().catch(() => ({}));
    console.log(`API failure: ${new URL(response.url()).pathname} HTTP ${response.status()}`, String(typeof body.error === "string" ? body.error : body.error?.message ?? body.message ?? "").replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[disposable email]").slice(0, 300));
  }
});
await context.addInitScript(tokens => { globalThis.__keywayTestTokens = tokens; }, TEST_TOKENS);
const tokenChannels = () => page.evaluate(async () => (await window.probe.fiber.node.listChannels({ include_closed: true })).channels.filter(channel => channel.funding_udt_type_script).map(channel => ({ id: channel.channel_id, state: channel.state, local: BigInt(channel.local_balance).toString(), remote: BigInt(channel.remote_balance).toString(), outpoint: channel.channel_outpoint, shutdown: channel.shutdown_transaction_hash })));
/** Fiber names a state CHANNEL_READY in the browser node's answers and ChannelReady in a native node's. */
const isState = (channel, name) => String(channel.state?.state_name ?? "").replace(/_/g, "").toLowerCase() === name.replace(/_/g, "").toLowerCase();
async function waitFor(what, check, seconds = 240) {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 3000));
  }
}
async function openTokenChannel(amount, expectReserve) {
  const before = new Set((await tokenChannels()).map(channel => channel.id));
  const opened = await approved(page, mailbox, ({ kwt, peer, amount }) => window.probe.fiber.openChannel({ udtTypeScript: kwt, fundingAmount: BigInt(amount), public: false, peer }).catch(error => { throw new Error(`${error.message}${error.cause ? ` | cause: ${error.cause.message ?? error.cause}` : ""}`); }), { kwt: KWT, peer: PEER_PUBKEY, amount: amount.toString() }, ["Activate", "Continue"], async (button, text) => {
    if (button !== "Activate") return;
    console.log("channel-open dialog:", text.replace(/\s+/g, " ").slice(0, 600));
    if (expectReserve) assert.ok(text.includes(`${expectReserve} CKB`), `The channel-open dialog must show a ${expectReserve} CKB fee reserve`);
  });
  assert.ok(opened.fundingTxHash, "Token channel funding must return its transaction hash");
  await committed(opened.fundingTxHash);
  const ready = await waitFor("the token channel to be ready", async () => (await tokenChannels()).find(channel => !before.has(channel.id) && isState(channel, "CHANNEL_READY")));
  await waitFor("the peer to see the channel ready", async () => (await peer("list_channels", {})).channels.find(channel => channel.channel_id === ready.id && isState(channel, "CHANNEL_READY")));
  if (opened.feeReserveTxHash) await committed(opened.feeReserveTxHash);
  await record("PASS token channel funded and READY", { channelId: ready.id, fundingTxHash: opened.fundingTxHash, feeReserveTxHash: opened.feeReserveTxHash, local: ready.local, remote: ready.remote });
  return ready;
}
async function payPeer(amount) {
  const payment = await approved(page, mailbox, async ({ kwt, peer, amount }) => {
    const sent = await window.probe.fiber.node.sendPayment({ keysend: true, target_pubkey: peer, amount, udt_type_script: kwt });
    for (let attempt = 0; attempt < 60; attempt++) {
      const payment = await window.probe.fiber.node.getPayment({ payment_hash: sent.payment_hash });
      if (payment.status === "Success" || payment.status === "Failed") return payment;
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
    throw new Error("The token payment did not finish");
  }, { kwt: KWT, peer: PEER_PUBKEY, amount: `0x${amount.toString(16)}` }, ["Continue", "Approve"]);
  assert.equal(payment.status, "Success", `Token payment to the peer: ${payment.failed_error ?? payment.status}`);
  await record("PASS token payment to the peer", { paymentHash: payment.payment_hash, amount: amount.toString() });
}
async function paidByPeer(amount) {
  const invoice = await page.evaluate(async ({ kwt, amount }) => (await window.probe.fiber.createInvoice({ amount, currency: "Fibt", description: "KeyWay token verification", expiry: "0xe10", udt_type_script: kwt })), { kwt: KWT, amount: `0x${amount.toString(16)}` });
  const sent = await peer("send_payment", { invoice: invoice.invoice_address });
  const done = await waitFor("the peer's payment", async () => { const payment = await peer("get_payment", { payment_hash: sent.payment_hash }); return ["Success", "Failed"].includes(payment.status) ? payment : undefined; }, 120);
  assert.equal(done.status, "Success", `Token payment from the peer: ${done.failed_error ?? done.status}`);
  const received = await page.evaluate(hash => window.probe.fiber.getInvoice({ payment_hash: hash }), sent.payment_hash);
  assert.equal(received.status, "Paid");
  await record("PASS token payment received from the peer", { paymentHash: sent.payment_hash, amount: amount.toString() });
}
try {
  await fixture(page);
  await page.waitForFunction(() => window.probe?.auth.ready);
  if (!await page.evaluate(() => window.probe.auth.authenticated)) await signIn(page, mailbox);
  await page.waitForFunction(() => ["ready", "error"].includes(window.probe?.account.status), undefined, { timeout: 180_000 });
  assert.equal(await page.evaluate(() => window.probe.account.status), "ready");
  const address = await page.evaluate(() => window.probe.account.address);
  const accountLock = (await ccc.Address.fromString(address, chain)).script;
  await page.evaluate(() => window.probe.fiber.start());
  await page.waitForFunction(() => window.probe.fiber.status === "running" && window.probe.fiber.node, undefined, { timeout: 180_000 });
  const info = await page.evaluate(async () => { const info = await window.probe.fiber.node.nodeInfo(); return { pubkey: info.pubkey, tokens: info.udt_cfg_infos.map(token => token.name) }; });
  assert.ok(info.tokens.includes("KWT"), `The browser node must accept the test token: ${info.tokens}`);
  await record("PASS browser node running with the test token accepted", { stage, address, node: info.pubkey, tokens: info.tokens });

  if (stage === "setup") {
    if (BigInt(await page.evaluate(async () => (await window.probe.account.refreshBalance()).toString())) < 3000n * UNIT) {
      await json("https://faucet-api.nervos.org/claim_events", { claim_event: { address_hash: address, amount: "10000" } });
      await waitFor("faucet CKB", async () => BigInt(await page.evaluate(async () => (await window.probe.account.refreshBalance()).toString())) >= 3000n * UNIT, 300);
    }
    if ((await kwtOf(accountLock)).total < 500n * UNIT) {
      const funded = await sendKwtFromHolder(accountLock, 500n * UNIT);
      await committed(funded);
      await record("PASS account funded with the test token", { transactionHash: funded, kwt: "500" });
    }
    await approved(page, mailbox, address => window.probe.fiber.node.connectPeer({ address }), PEER_ADDRESS, ["Connect", "Continue"]);
    await waitFor("the peer connection", async () => page.evaluate(async peer => (await window.probe.fiber.node.listPeers()).peers.some(item => item.pubkey.replace(/^0x/, "") === peer), PEER_PUBKEY), 60);
    await record("PASS connected to the local peer", { peer: PEER_PUBKEY });
    // Channel 1: open (a new account: the whole 204 CKB token reserve), pay 10, be paid 3, close normally.
    const first = (await tokenChannels()).find(channel => isState(channel, "CHANNEL_READY")) ?? await openTokenChannel(100n * UNIT, "204");
    await payPeer(10n * UNIT);
    await paidByPeer(3n * UNIT);
    const after = (await tokenChannels()).find(channel => channel.id === first.id);
    assert.deepEqual([after.local, after.remote], [(93n * UNIT).toString(), (7n * UNIT).toString()]);
    await record("PASS token channel balances after the payments", { local: after.local, remote: after.remote });
    await approved(page, mailbox, id => window.probe.fiber.closeChannel(id), first.id, ["Close channel", "Continue"]);
    const closed = await waitFor("the cooperative close", async () => (await tokenChannels()).find(channel => channel.id === first.id && isState(channel, "CLOSED")), 300);
    const back = await waitFor("the tokens back on-chain", async () => { const held = await kwtOf(accountLock); return held.total === 493n * UNIT ? held : undefined; }, 300);
    await record("PASS cooperative close of a token channel: tokens back at the account", { channelId: first.id, shutdownTx: closed.shutdown, kwt: (back.total / UNIT).toString(), cells: back.cells });
  }

  if (stage === "force") {
    await waitFor("the peer connection", async () => page.evaluate(async peer => (await window.probe.fiber.node.listPeers()).peers.some(item => item.pubkey.replace(/^0x/, "") === peer), PEER_PUBKEY), 90).catch(async () => {
      await approved(page, mailbox, address => window.probe.fiber.node.connectPeer({ address }), PEER_ADDRESS, ["Connect", "Continue"]);
    });
    // Channel 2: the user force-closes it holding 90, the peer 10. Channel 3: the peer force-closes it holding 25, the user 75.
    const second = await openTokenChannel(100n * UNIT, undefined);
    await payPeer(10n * UNIT);
    await approved(page, mailbox, id => window.probe.fiber.closeChannel(id, { force: true }), second.id, ["Force close", "Continue"]);
    const mine = await waitFor("the user's force close on-chain", async () => (await tokenChannels()).find(channel => channel.id === second.id && channel.shutdown), 300);
    await committed(mine.shutdown);
    await record("PASS the user force-closed token channel 2", { channelId: second.id, commitmentTx: mine.shutdown, fundingOutpoint: mine.outpoint });
    await save("force", { second: { ...mine }, at: new Date().toISOString() });
    const third = await openTokenChannel(100n * UNIT, undefined);
    await payPeer(25n * UNIT);
    await peer("shutdown_channel", { channel_id: third.id, force: true });
    const theirs = await waitFor("the peer's force close on-chain", async () => (await tokenChannels()).find(channel => channel.id === third.id && channel.shutdown), 300);
    await committed(theirs.shutdown);
    await record("PASS the peer force-closed token channel 3", { channelId: third.id, commitmentTx: theirs.shutdown, fundingOutpoint: theirs.outpoint });
    await save("force", { second: { ...mine }, third: { ...theirs }, at: new Date().toISOString() });
    // Let the in-page watchtower take its first look at both.
    await page.waitForTimeout(90_000);
    await record("Channels as the page lists them after the force closes", { channels: await page.evaluate(async () => (await window.probe.fiber.refreshChannels()).map(channel => ({ id: channel.id.slice(0, 12), status: channel.status }))) });
  }

  if (stage === "logout") {
    // Hands the node to KeyWay for the next device: the logout backs it up, watchtower records included.
    const channels = await tokenChannels();
    await page.evaluate(() => window.probe.auth.logout());
    await page.waitForFunction(() => !window.probe.auth.authenticated, undefined, { timeout: 240_000 });
    await record("PASS logged out here: the node is handed over for the next device", { channels: channels.map(channel => ({ id: channel.id.slice(0, 14), state: channel.state })) });
  }

  if (stage === "claims") {
    // Both commitments, from the chain: 0 = channel 2 (closed by the user, 90 KWT the user's), 1 = channel 3
    // (closed by the peer, 75 KWT the user's). The account held 793 KWT on-chain before any claim.
    const commitments = { second: "0xb1bf8b716ce72fa73aea1f167e55cb830e2aafa32a036072e22a20994d96b572", third: "0x9be990fdeaeb2ef8a5862724b37b1c5e50367a0aa4bda2ef23e05fd073299dd4" };
    const expected = 958n * UNIT;
    const live = hash => chain.getCellLiveNoCache({ txHash: hash, index: 0 }, false, false).then(Boolean).catch(() => true);
    const listed = () => page.evaluate(async () => (await window.probe.fiber.refreshChannels()).map(channel => ({ id: channel.id.slice(0, 14), status: channel.status })));
    await page.waitForTimeout(90_000);
    await record("Channels as the page lists them on the new device", { channels: await listed(), tokenChannels: (await tokenChannels()).map(channel => ({ id: channel.id.slice(0, 14), state: channel.state })) });
    const spent = {};
    const deadline = Date.now() + Number(process.env.CLAIM_WAIT_SECONDS ?? 7200) * 1000;
    let held;
    for (;;) {
      for (const [name, hash] of Object.entries(commitments)) {
        if (!spent[name] && !(await live(hash))) { spent[name] = new Date().toISOString(); await record(`The commitment cell of channel ${name} has been spent`, { commitment: hash }); }
      }
      held = await kwtOf(accountLock);
      if (spent.second && spent.third && held.total >= expected) break;
      if (Date.now() > deadline) throw new Error(`The claims did not finish: spent ${JSON.stringify(spent)}, account holds ${Number(held.total) / 1e8} KWT`);
      await page.waitForTimeout(30_000);
    }
    assert.equal(held.total, expected, "The account must hold exactly its own tokens");
    await record("PASS both force-closed token channels claimed and swept: the tokens are at the account", { kwt: (Number(held.total) / 1e8).toString(), cells: held.cells });
    // The fee reserve comes back once the page has found both channels finished (24 blocks after each claim).
    await page.waitForTimeout(Number(process.env.AFTER_CLAIM_SECONDS ?? 900) * 1000);
    await record("Channels as the page lists them at the end", { channels: await listed() });
  }

  if (stage === "claim") {
    // Keeps the page open until the given channel's commitment cell has been claimed by the node's key, then until
    // the tokens are at the account. Which channel: argv[3] = second | third.
    const force = await load("force");
    const which = process.argv[3];
    const target = force[which];
    const commitment = target.shutdown;
    const key = `0x${commitment.slice(2)}`;
    const claimed = await waitFor(`a claim on ${which}'s commitment`, async () => {
      const cell = await chain.getCellLiveNoCache({ txHash: key, index: 0 }, false, false).catch(() => "unknown");
      return cell === undefined ? true : undefined;
    }, Number(process.env.CLAIM_WAIT_SECONDS ?? 18_000));
    await record("The commitment cell has been spent", { which, commitment, claimed });
    await page.waitForTimeout(Number(process.env.AFTER_CLAIM_SECONDS ?? 240) * 1000);
    const held = await kwtOf(accountLock);
    await record("Account's test tokens on-chain now", { kwt: (Number(held.total) / 1e8).toString(), cells: held.cells });
  }
  await save(`watch-${stage}-${Date.now()}`, watch.slice(-200));
} catch (error) {
  await record("FAIL token run", { stage, error: String(error.message).replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[disposable email]") });
  await record("Failure page state", { headings: await page.getByRole("heading").allTextContents().catch(() => []), alerts: await page.getByRole("alert").allTextContents().catch(() => []) });
  await save(`watch-fail-${Date.now()}`, watch.slice(-200));
  process.exitCode = 1;
} finally {
  // The node is stopped cleanly; the session and the node's data stay in the profile for the next stage.
  await page.evaluate(() => window.probe?.fiber.status === "running" ? window.probe.fiber.stop?.() : undefined).catch(() => undefined);
  await context.close();
}
// The chain client's connections can keep the process alive after the browser has closed (the claims stage of
// 2026-12-15 had to be ended by hand): leave explicitly, as token-chain.mjs does.
process.exit(process.exitCode ?? 0);
