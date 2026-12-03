import { sendSecurityAlertOnce } from "./security-alerts.ts";

const BALANCE_URL = "https://api.chipotle.litprotocol.com/core/v1/billing/balance?force=true";
const CHECK_EVERY_MS = 15 * 60_000;
/** One alert per this many minutes while the credit stays low. */
const ALERT_WINDOW_MINUTES = 360;
const DEFAULT_THRESHOLD_CENTS = 500;

/**
 * What is left of the Lit account's credit, in cents. Lit reports it as a negative balance (-698 is 6.98 USD of
 * credit); zero or more means nothing is left, and Lit then refuses every signature. Undefined when the value
 * isn't a number: an unreadable balance is never taken for a healthy one.
 */
export function litCreditCents(balanceCents: unknown): number | undefined {
  return typeof balanceCents === "number" && Number.isFinite(balanceCents) ? Math.max(0, -balanceCents) : undefined;
}

/**
 * Reads the Lit credit balance and raises `lit_credit_low` when it is at or under the threshold. Every wallet
 * signature costs credit, and at zero all signing stops, so the operator has to hear of it before then.
 */
export async function checkLitCredit(deps: {
  apiKey: string;
  thresholdCents: number;
  fetcher?: typeof fetch;
  alert?: typeof sendSecurityAlertOnce;
}): Promise<{ creditCents: number; low: boolean }> {
  const response = await (deps.fetcher ?? fetch)(BALANCE_URL, { headers: { "X-Api-Key": deps.apiKey }, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`Lit returned HTTP ${response.status} for the credit balance`);
  const body: unknown = await response.json().catch(() => null);
  const creditCents = litCreditCents(body && typeof body === "object" ? (body as { balance_cents?: unknown }).balance_cents : undefined);
  if (creditCents === undefined) throw new Error("Lit returned no credit balance");
  const low = creditCents <= deps.thresholdCents;
  if (low) await (deps.alert ?? sendSecurityAlertOnce)("lit_credit_low", "lit-account", ALERT_WINDOW_MINUTES, { creditCents, thresholdCents: deps.thresholdCents });
  return { creditCents, low };
}

/**
 * Checks the Lit credit every fifteen minutes in this process when `LIT_USAGE_API_KEY` is set; the threshold is
 * `KEYWAY_LIT_CREDIT_ALERT_CENTS` (default 500, that is 5 USD). The alert goes where security alerts go
 * (security-alerts.ts), at most once per six hours however many instances run. Returns a function that stops it.
 */
export function startLitCreditWatch(env: NodeJS.ProcessEnv = process.env): () => void {
  const apiKey = env.LIT_USAGE_API_KEY;
  if (!apiKey) return () => undefined;
  const configured = Number(env.KEYWAY_LIT_CREDIT_ALERT_CENTS);
  const thresholdCents = Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_THRESHOLD_CENTS;
  const check = () => void checkLitCredit({ apiKey, thresholdCents })
    .then(({ creditCents, low }) => { if (low) console.warn("[keyway] Lit credit is low", { creditCents, thresholdCents }); })
    .catch((error) => console.warn("[keyway] could not read the Lit credit balance", error instanceof Error ? error.message.slice(0, 120) : "unknown error"));
  const first = setTimeout(check, 20_000);
  const timer = setInterval(check, CHECK_EVERY_MS);
  first.unref?.();
  timer.unref?.();
  return () => { clearTimeout(first); clearInterval(timer); };
}
