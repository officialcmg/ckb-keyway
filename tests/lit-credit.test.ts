import assert from "node:assert/strict";
import test from "node:test";
import { checkLitCredit, litCreditCents } from "../src/server/lit-credit.ts";
import { sendSecurityAlert } from "../src/server/security-alerts.ts";

test("Lit reports credit as a negative balance: what is left is read off it, and nothing is left at zero or above", () => {
  assert.equal(litCreditCents(-698), 698);
  assert.equal(litCreditCents(0), 0);
  assert.equal(litCreditCents(120), 0);
  // Anything that isn't a number is no reading at all, not "plenty".
  assert.equal(litCreditCents(undefined), undefined);
  assert.equal(litCreditCents("-698"), undefined);
  assert.equal(litCreditCents(Number.NaN), undefined);
});

test("a low Lit credit balance raises one alert with the amount; a healthy one raises none; an unreadable one is an error", async () => {
  const lit = (body: unknown, status = 200) => (async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(String(url), "https://api.chipotle.litprotocol.com/core/v1/billing/balance?force=true");
    assert.equal(new Headers(init?.headers).get("X-Api-Key"), "usage-key");
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  const alerts: Array<[string, string, number, Record<string, string | number>]> = [];
  const alert = async (...args: [string, string, number, Record<string, string | number>]) => { alerts.push(args); };

  // 6.98 USD left against a 5 USD threshold: fine.
  assert.deepEqual(await checkLitCredit({ apiKey: "usage-key", thresholdCents: 500, fetcher: lit({ balance_cents: -698 }), alert }), { creditCents: 698, low: false });
  assert.equal(alerts.length, 0);
  // 3.10 USD left: low. The alert names what is left and the threshold, and is rate-limited to one per six hours.
  assert.deepEqual(await checkLitCredit({ apiKey: "usage-key", thresholdCents: 500, fetcher: lit({ balance_cents: -310 }), alert }), { creditCents: 310, low: true });
  assert.deepEqual(alerts, [["lit_credit_low", "lit-account", 360, { creditCents: 310, thresholdCents: 500 }]]);
  // Nothing left (every signature is refused from here on) is low too.
  alerts.length = 0;
  assert.deepEqual(await checkLitCredit({ apiKey: "usage-key", thresholdCents: 500, fetcher: lit({ balance_cents: 0 }), alert }), { creditCents: 0, low: true });
  assert.equal(alerts.length, 1);
  // A reply without a balance, or a refusal, is not read as "fine": the check fails and raises nothing by itself.
  alerts.length = 0;
  await assert.rejects(checkLitCredit({ apiKey: "usage-key", thresholdCents: 500, fetcher: lit({ balance_display: "?" }), alert }), /balance/);
  await assert.rejects(checkLitCredit({ apiKey: "usage-key", thresholdCents: 500, fetcher: lit({ error: "unauthorized" }, 401), alert }), /HTTP 401/);
  assert.equal(alerts.length, 0);
});

test("an alert is emailed to the operator when an address is configured, with or without a webhook", async () => {
  const saved = { ...process.env };
  const realFetch = globalThis.fetch;
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
    return new Response(JSON.stringify({ id: "email-1" }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  const quiet = console.warn;
  console.warn = () => undefined;
  try {
    delete process.env.KEYWAY_SECURITY_ALERT_WEBHOOK_URL;
    process.env.KEYWAY_SECURITY_ALERT_EMAIL = "operator@example.test";
    process.env.RESEND_API_KEY = "re_test";
    process.env.KEYWAY_AUTH_EMAIL_FROM = "KeyWay <security@auth.example.test>";
    assert.equal(await sendSecurityAlert("lit_credit_low", { creditCents: 310, thresholdCents: 500 }), true);
    assert.equal(sent.length, 1);
    assert.match(sent[0].url, /^https:\/\/api\.resend\.com\/emails/);
    assert.deepEqual([sent[0].body.to].flat(), ["operator@example.test"]);
    assert.equal(sent[0].body.from, "KeyWay <security@auth.example.test>");
    assert.match(String(sent[0].body.subject), /lit_credit_low/);
    assert.match(String(sent[0].body.text), /creditCents: 310/);
    // With a webhook as well, both are used.
    sent.length = 0;
    process.env.KEYWAY_SECURITY_ALERT_WEBHOOK_URL = "https://alerts.example.test/hook";
    assert.equal(await sendSecurityAlert("lit_credit_low", { creditCents: 310, thresholdCents: 500 }), true);
    assert.deepEqual(sent.map((item) => new URL(item.url).host).sort(), ["alerts.example.test", "api.resend.com"]);
    // No address and no webhook: logged only, as before, and counted as delivered.
    sent.length = 0;
    delete process.env.KEYWAY_SECURITY_ALERT_WEBHOOK_URL;
    delete process.env.KEYWAY_SECURITY_ALERT_EMAIL;
    assert.equal(await sendSecurityAlert("lit_credit_low", { creditCents: 310, thresholdCents: 500 }), true);
    assert.equal(sent.length, 0);
  } finally {
    console.warn = quiet;
    globalThis.fetch = realFetch;
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});
