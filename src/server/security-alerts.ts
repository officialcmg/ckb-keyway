import { createHash } from "node:crypto";
import { Resend } from "resend";
import { database, type DatabaseSql } from "./database.ts";

const SIGNING_WINDOW_MINUTES = 5;
/** Signing events are kept this long for operators, then removed a batch at a time. */
const SIGNING_EVENT_RETENTION = "1 day";
const PRUNE_BATCH = 500;
/** Delivery attempts per alert, and the wait before the second. */
export const ALERT_ATTEMPTS = 3;
export const alertRetry = { delayMs: 1_000 };

/**
 * Records one signing and raises `unusual_signing_volume` once the last five minutes hold `threshold` or more.
 * The count is taken after this signing is stored, so concurrent signings can't step past the threshold unseen,
 * and one alert per five minutes is claimed atomically. A delivery that still fails after its retries gives the
 * claim back, so a later signing in the burst raises it again. Delivery never holds up the signing: `connection`
 * may be a reserved connection the caller holds, and it is used only for the short writes here.
 */
export async function recordSigningEvent(userId: string, connection?: DatabaseSql): Promise<void> {
  const sql = connection ?? await database();
  await sql`
    insert into keyway_security_events (kind, subject_hash)
    values ('signing', ${createHash("sha256").update(userId).digest("hex")})
  `;
  await sql`
    delete from keyway_security_events where id in (
      select id from keyway_security_events
      where kind = 'signing' and created_at < now() - ${SIGNING_EVENT_RETENTION}::interval
      order by created_at limit ${PRUNE_BATCH}
    )
  `;
  const [row] = await sql<Array<{ count: number }>>`
    select count(*)::int as count from keyway_security_events
    where kind = 'signing' and created_at >= now() - make_interval(mins => ${SIGNING_WINDOW_MINUTES})
  `;
  const threshold = positiveInteger(process.env.KEYWAY_SIGNING_ALERT_THRESHOLD, 20);
  if (row.count < threshold) return;
  // Read first, so signings in a burst that already alerted don't all queue on the claim's row lock.
  const [recent] = await sql`
    select 1 from keyway_security_alert_state
    where kind = 'unusual_signing_volume' and alerted_at >= now() - make_interval(mins => ${SIGNING_WINDOW_MINUTES})
  `;
  if (recent) return;
  const claimId = crypto.randomUUID();
  const [claimed] = await sql`
    insert into keyway_security_alert_state (kind, alerted_at, claim_id) values ('unusual_signing_volume', now(), ${claimId})
    on conflict (kind) do update set alerted_at = excluded.alerted_at, claim_id = excluded.claim_id
    where keyway_security_alert_state.alerted_at < now() - make_interval(mins => ${SIGNING_WINDOW_MINUTES})
    returning 1
  `;
  if (!claimed) return;
  void sendSecurityAlert("unusual_signing_volume", { count: row.count, windowMinutes: SIGNING_WINDOW_MINUTES }).then(async (delivered) => {
    if (delivered) return;
    const pool = await database();
    await pool`delete from keyway_security_alert_state where kind = 'unusual_signing_volume' and claim_id = ${claimId}`;
  }).catch(() => console.error("[keyway-security] couldn't release an undelivered alert"));
}

/**
 * Sends an alert at most once per `windowMinutes` for one kind and subject, however many callers reach it at once.
 * Waits only for the database; the alert itself goes out in the background, and one that could be delivered
 * nowhere frees its window again.
 */
export async function sendSecurityAlertOnce(kind: string, subject: string, windowMinutes: number, details: Record<string, string | number>): Promise<void> {
  const sql = await database();
  const key = alertKey(kind, subject);
  // The claim's time is carried as text: a JavaScript date drops the microseconds Postgres keeps.
  const rows = await sql<Array<{ sent_at: string }>>`
    insert into keyway_security_alert_marks (key, sent_at) values (${key}, now())
    on conflict (key) do update set sent_at = now()
    where keyway_security_alert_marks.sent_at < now() - ${`${windowMinutes} minutes`}::interval
    returning sent_at::text as sent_at
  `;
  if (!rows[0]) return;
  const claimed = rows[0].sent_at;
  // An alert that reached nobody gives its claim back (this one only), so the next caller raises it again instead
  // of the window passing in silence: a low-credit warning that failed once must not wait six hours.
  void sendSecurityAlert(kind, details).then(async (delivered) => {
    if (delivered) return;
    await sql`delete from keyway_security_alert_marks where key = ${key} and sent_at::text = ${claimed}`;
  }).catch(() => console.error("[keyway-security] couldn't release an undelivered alert"));
  await sql`delete from keyway_security_alert_marks where key in (
    select key from keyway_security_alert_marks where sent_at < now() - interval '1 day' limit 100
  )`;
}

/**
 * Logs an alert and sends it to the operator: to the webhook in `KEYWAY_SECURITY_ALERT_WEBHOOK_URL`, by email to
 * `KEYWAY_SECURITY_ALERT_EMAIL`, or both, retrying a failed delivery. Resolves whether it reached at least one of
 * them; with neither configured the log line is all there is, and that counts as delivered.
 */
export async function sendSecurityAlert(kind: string, details: Record<string, string | number>): Promise<boolean> {
  console.warn("[keyway-security]", JSON.stringify({ kind, ...details }));
  const webhook = process.env.KEYWAY_SECURITY_ALERT_WEBHOOK_URL;
  const email = process.env.KEYWAY_SECURITY_ALERT_EMAIL;
  if (!webhook && !email) return true;
  const results = await Promise.all([
    ...(webhook ? [deliverToWebhook(webhook, kind, details)] : []),
    ...(email ? [deliverByEmail(email, kind, details)] : []),
  ]);
  return results.some(Boolean);
}

/** An alert carries a kind and counts, never an account's details, so it can go out as plain text. */
async function deliverByEmail(to: string, kind: string, details: Record<string, string | number>): Promise<boolean> {
  const key = process.env.RESEND_API_KEY;
  const from = process.env.KEYWAY_AUTH_EMAIL_FROM;
  if (!key || !from) {
    console.error("[keyway-security] alert delivery failed", "email delivery is not configured");
    return false;
  }
  const text = [`KeyWay alert: ${kind}`, "", ...Object.entries(details).map(([name, value]) => `${name}: ${value}`), "", `Raised at ${new Date().toISOString()}`].join("\n");
  for (let attempt = 1; ; attempt++) {
    try {
      const { error } = await new Resend(key).emails.send({ from, to, subject: `KeyWay alert: ${kind}`, text });
      if (error) throw new Error("the email provider refused the alert");
      return true;
    } catch (error) {
      console.error("[keyway-security] alert delivery failed", { attempt, cause: error instanceof Error ? error.message.slice(0, 120) : "unknown error" });
      if (attempt >= ALERT_ATTEMPTS) return false;
      await new Promise((resolve) => setTimeout(resolve, alertRetry.delayMs * 2 ** (attempt - 1)));
    }
  }
}

async function deliverToWebhook(webhook: string, kind: string, details: Record<string, string | number>): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(webhook);
    if (url.protocol !== "https:") throw new Error("Security alert webhook must use HTTPS");
  } catch (error) {
    console.error("[keyway-security] alert delivery failed", error instanceof Error ? error.message : "unknown error");
    return false;
  }
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, {
        method: "POST",
        signal: AbortSignal.timeout(5_000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind, ...details }),
      });
      if (!response.ok) throw new Error(`Security alert webhook returned HTTP ${response.status}`);
      return true;
    } catch (error) {
      console.error("[keyway-security] alert delivery failed", { attempt, cause: error instanceof Error ? error.message.slice(0, 120) : "unknown error" });
      if (attempt >= ALERT_ATTEMPTS) return false;
      await new Promise((resolve) => setTimeout(resolve, alertRetry.delayMs * 2 ** (attempt - 1)));
    }
  }
}

function positiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Whether `sendSecurityAlertOnce` sent this alert in the last `windowMinutes`. */
export async function securityAlertSentWithin(kind: string, subject: string, windowMinutes: number): Promise<boolean> {
  const sql = await database();
  const rows = await sql`select 1 from keyway_security_alert_marks where key = ${alertKey(kind, subject)} and sent_at >= now() - ${`${windowMinutes} minutes`}::interval`;
  return rows.length > 0;
}

function alertKey(kind: string, subject: string): string {
  return `${kind}:${createHash("sha256").update(subject).digest("hex")}`;
}
