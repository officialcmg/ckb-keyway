import type { DatabaseSql } from "./database";
import { authSchemaSql } from "./auth-schema.ts";

export const migrations: Array<{
  version: number;
  name: string;
  up: (sql: DatabaseSql) => Promise<unknown>;
  /**
   * False for a migration that can't run inside a transaction (building an index concurrently). It must be safe to
   * run again from the start, since it's recorded only once it has finished.
   */
  transaction?: false;
}> = [
  {
    version: 1,
    name: "wallets-and-leases",
    up: async (sql) => {
      await sql`
        create table if not exists keyway_wallets (
          stytch_user_id text primary key,
          wallet jsonb not null,
          updated_at timestamptz not null default now()
        )
      `;
      await sql`
        create table if not exists keyway_device_leases (
          stytch_user_id text primary key,
          device_id_hash text not null,
          lease_id uuid not null,
          expires_at timestamptz not null
        )
      `;
      await sql`
        create table if not exists keyway_signing_confirmations (
          stytch_user_id text primary key,
          nonce uuid not null,
          transaction_digest text not null,
          expires_at timestamptz not null
        )
      `;
    },
  },
  {
    version: 2,
    name: "encrypted-node-backups",
    up: (sql) => sql`
      create table if not exists keyway_node_backups (
        stytch_user_id text primary key,
        generation bigint not null,
        format_version integer not null,
        database_prefix text not null,
        salt text not null,
        iv text not null,
        ciphertext bytea not null,
        digest text not null,
        source_device_id_hash text not null,
        status text not null check (status in ('available', 'claimed', 'consumed')),
        claimed_device_id_hash text,
        claim_expires_at timestamptz,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      )
    `,
  },
  {
    version: 3,
    name: "developer-applications",
    up: async (sql) => {
      await sql`
        create table if not exists keyway_applications (
          app_id text primary key,
          owner_stytch_user_id text not null,
          name text not null,
          disabled boolean not null default false,
          otp_login_template_id text,
          otp_signup_template_id text,
          otp_limit_per_minute integer not null default 30 check (otp_limit_per_minute between 1 and 120),
          created_at timestamptz not null default now(),
          updated_at timestamptz not null default now()
        )
      `;
      await sql`
        create index if not exists keyway_applications_owner_idx
        on keyway_applications (owner_stytch_user_id)
      `;
      await sql`
        create table if not exists keyway_application_origins (
          app_id text not null references keyway_applications(app_id) on delete cascade,
          origin text not null,
          environment text not null check (environment in ('development', 'production')),
          created_at timestamptz not null default now(),
          primary key (app_id, origin)
        )
      `;
      await sql`
        create table if not exists keyway_otp_events (
          id bigint generated always as identity primary key,
          app_id text not null,
          email_hash text not null,
          ip_hash text not null,
          outcome text not null check (outcome in (
            'requested', 'sent', 'send_failed', 'verified', 'verify_failed', 'rate_limited'
          )),
          created_at timestamptz not null default now()
        )
      `;
      await sql`
        create index if not exists keyway_otp_events_limits_idx
        on keyway_otp_events (outcome, created_at, app_id, email_hash, ip_hash)
      `;
      await sql`
        create table if not exists keyway_otp_methods (
          method_id text primary key,
          app_id text not null,
          email_hash text not null,
          ip_hash text not null,
          created_at timestamptz not null default now()
        )
      `;
    },
  },
  {
    version: 4,
    name: "managed-node-confirmations",
    up: (sql) => sql`
      create table if not exists keyway_managed_confirmations (
        stytch_user_id text not null,
        purpose text not null check (purpose in ('payment', 'channel_close')),
        nonce uuid not null,
        operation_digest text not null,
        expires_at timestamptz not null,
        primary key (stytch_user_id, purpose)
      )
    `,
  },
  {
    version: 5,
    name: "idempotent-mutations",
    up: async (sql) => {
      await sql`
        create table if not exists keyway_idempotency_keys (
          stytch_user_id text not null,
          operation text not null,
          idempotency_key text not null,
          request_digest text not null,
          status text not null check (status in ('running', 'completed', 'failed')),
          response jsonb,
          error_message text,
          expires_at timestamptz not null,
          created_at timestamptz not null default now(),
          updated_at timestamptz not null default now(),
          primary key (stytch_user_id, operation, idempotency_key)
        )
      `;
      await sql`
        create index if not exists keyway_idempotency_expiry_idx
        on keyway_idempotency_keys (expires_at)
      `;
    },
  },
  {
    version: 6,
    name: "security-events",
    up: async (sql) => {
      await sql`
        create table if not exists keyway_security_events (
          id bigint generated always as identity primary key,
          kind text not null,
          subject_hash text not null,
          created_at timestamptz not null default now()
        )
      `;
      await sql`
        create index if not exists keyway_security_events_window_idx
        on keyway_security_events (kind, created_at)
      `;
    },
  },
  {
    version: 7,
    name: "node-backup-generations",
    up: async (sql) => {
      await sql`alter table keyway_node_backups drop constraint if exists keyway_node_backups_pkey`;
      await sql`alter table keyway_node_backups add primary key (stytch_user_id, generation)`;
      await sql`
        create index if not exists keyway_node_backups_latest_idx
        on keyway_node_backups (stytch_user_id, generation desc)
      `;
    },
  },
  {
    version: 8,
    name: "application-scoped-authentication",
    up: async (sql) => {
      await sql`create table keyway_users (
        id uuid primary key, auth_user_id uuid not null, scope_id text not null,
        created_at timestamptz not null default now(), unique (auth_user_id, scope_id)
      )`;
      await sql`alter table keyway_applications alter column owner_stytch_user_id drop not null`;
      await sql`alter table keyway_applications add column owner_user_id uuid`;
      for (const suffix of ["wallets", "device_leases", "signing_confirmations", "node_backups", "managed_confirmations", "idempotency_keys"]) {
        await sql.unsafe(`create table keyway_v2_${suffix} (like keyway_${suffix} including all)`);
        await sql.unsafe(`alter table keyway_v2_${suffix} rename column stytch_user_id to user_id`);
      }
      await sql`create table keyway_auth_challenges (
        id uuid primary key, scope_id text not null, email text not null,
        expires_at timestamptz not null, created_at timestamptz not null default now(),
        status text not null check (status in ('pending', 'sent', 'failed', 'consumed', 'superseded'))
      )`;
      await sql`create index keyway_auth_challenge_subject on keyway_auth_challenges (scope_id, email, created_at desc)`;
      await sql`create table keyway_auth_rate_limits (key text primary key, count integer not null, starts_at timestamptz not null)`;
    },
  },
  { version: 9, name: "better-auth-1.7.7-schema", up: (sql) => sql.unsafe(authSchemaSql) },
  {
    version: 10, name: "settlement-approved-browser-cleanup",
    up: (sql) => sql`create table keyway_legacy_cleanup (
      origin text not null, database_prefix text not null, epoch text not null,
      settlement_evidence jsonb not null, approved_at timestamptz not null default now(),
      primary key (origin, database_prefix)
    )`,
  },
  {
    // The Stytch-era tables hold only retired test accounts with no open channels (verified 2026-10-12);
    // no current code reads them. A private JSON backup was taken before this ran.
    version: 11, name: "drop-stytch-era-tables",
    up: async (sql) => {
      for (const table of ["keyway_device_leases", "keyway_signing_confirmations", "keyway_node_backups", "keyway_managed_confirmations", "keyway_idempotency_keys", "keyway_otp_methods", "keyway_wallets"]) {
        await sql.unsafe(`drop table if exists ${table}`);
      }
      await sql`alter table keyway_applications drop column if exists owner_stytch_user_id`;
    },
  },
  {
    version: 12, name: "general-signing",
    up: async (sql) => {
      // One pending approval per user and purpose, bound to the exact transaction or message it previewed.
      await sql`create table keyway_v2_signature_requests (
        user_id uuid not null,
        purpose text not null check (purpose in ('transaction', 'message', 'settings')),
        nonce uuid not null,
        request_digest text not null,
        summary jsonb not null,
        requires_email_code boolean not null default false,
        email_code_hash text,
        email_code_expires_at timestamptz,
        email_attempts integer not null default 0,
        expires_at timestamptz not null,
        primary key (user_id, purpose)
      )`;
      // The user's own email-confirmation threshold, in shannons; null means off.
      await sql`create table keyway_v2_signing_settings (
        user_id uuid primary key,
        email_threshold_shannons numeric(30, 0),
        updated_at timestamptz not null default now()
      )`;
    },
  },
  {
    version: 13, name: "signed-outflows",
    up: async (sql) => {
      // CKB each signed transaction sends out of the account, so the email threshold can cover a rolling 24 hours.
      await sql`create table keyway_v2_signed_outflows (
        user_id uuid not null,
        transaction_hash text not null,
        outflow_shannons numeric(30, 0) not null,
        signed_at timestamptz not null default now(),
        primary key (user_id, transaction_hash)
      )`;
      await sql`create index keyway_v2_signed_outflows_recent on keyway_v2_signed_outflows (user_id, signed_at)`;
    },
  },
  {
    version: 14, name: "fiber-payment-approvals",
    up: async (sql) => {
      // Fiber payments are fast and may overlap, so a user can hold several pending payment approvals at once.
      await sql`alter table keyway_v2_signature_requests drop constraint keyway_v2_signature_requests_pkey`;
      await sql`alter table keyway_v2_signature_requests add primary key (nonce)`;
      await sql`create index keyway_v2_signature_requests_user on keyway_v2_signature_requests (user_id, purpose)`;
      await sql`alter table keyway_v2_signature_requests drop constraint keyway_v2_signature_requests_purpose_check`;
      await sql`alter table keyway_v2_signature_requests add constraint keyway_v2_signature_requests_purpose_check
        check (purpose in ('transaction', 'message', 'settings', 'payment'))`;
    },
  },
  {
    version: 15, name: "daily-amounts-per-asset",
    up: async (sql) => {
      // The user's daily email-confirmation amount per asset: "ckb", or a token's type script hash.
      await sql`create table keyway_v2_daily_amounts (
        user_id uuid not null,
        asset text not null check (asset = 'ckb' or asset ~ '^0x[0-9a-f]{64}$'),
        amount numeric(40, 0) not null check (amount > 0),
        updated_at timestamptz not null default now(),
        primary key (user_id, asset)
      )`;
      await sql`
        insert into keyway_v2_daily_amounts (user_id, asset, amount)
        select user_id, 'ckb', email_threshold_shannons from keyway_v2_signing_settings where email_threshold_shannons is not null
      `;
      // Tokens sent, counted toward each token's daily amount. CKB stays in keyway_v2_signed_outflows.
      await sql`create table keyway_v2_token_outflows (
        user_id uuid not null,
        outflow_id text not null,
        asset text not null,
        amount numeric(40, 0) not null,
        signed_at timestamptz not null default now(),
        primary key (user_id, outflow_id, asset)
      )`;
      await sql`create index keyway_v2_token_outflows_recent on keyway_v2_token_outflows (user_id, asset, signed_at)`;
    },
  },
  {
    version: 16, name: "recovery-approvals",
    up: async (sql) => {
      // Turning account recovery on is approved like a transaction, always with an emailed code. Only widens the check.
      await sql`alter table keyway_v2_signature_requests drop constraint keyway_v2_signature_requests_purpose_check`;
      await sql`alter table keyway_v2_signature_requests add constraint keyway_v2_signature_requests_purpose_check
        check (purpose in ('transaction', 'message', 'settings', 'payment', 'recovery'))`;
    },
  },
  {
    version: 17, name: "legacy-address-sweeps",
    up: async (sql) => {
      // The last sweep from a recovery account's old address, kept until it is committed or gone, so a sweep
      // still in the mempool is never rebuilt.
      await sql`create table keyway_v2_legacy_sweeps (
        user_id uuid primary key,
        transaction_hash text not null check (transaction_hash ~ '^0x[0-9a-f]{64}$'),
        sent_at timestamptz not null default now()
      )`;
    },
  },
  {
    // Created empty by version 8 (`like` copies no rows); no code has ever read or written it.
    version: 18, name: "drop-managed-confirmations",
    up: (sql) => sql`drop table if exists keyway_v2_managed_confirmations`,
  },
  {
    version: 19, name: "browser-node-watchtower",
    up: async (sql) => {
      // KeyWay's watchtower for browser nodes: per channel, the funding keys and the newest revocation only
      // (never a private key). Kept until the channel's close is resolved, then 30 days for the user's history.
      await sql`create table keyway_v2_watchtower_channels (
        user_id uuid not null,
        channel_id text not null check (channel_id ~ '^0x[0-9a-f]{64}$'),
        local_funding_pubkey text not null check (local_funding_pubkey ~ '^0x[0-9a-f]{66}$'),
        remote_funding_pubkey text not null check (remote_funding_pubkey ~ '^0x[0-9a-f]{66}$'),
        funding_lock_args text not null check (funding_lock_args ~ '^0x[0-9a-f]{40}$'),
        peer_commitment_key text not null check (peer_commitment_key ~ '^0x[0-9a-f]{64}$'),
        funding_udt_type_script jsonb,
        commitment_number numeric(20, 0),
        aggregated_signature text check (aggregated_signature ~ '^0x[0-9a-f]{128}$'),
        revocation_output text,
        revocation_output_data text,
        state text not null default 'watching' check (state in ('watching', 'penalty-sent', 'penalized', 'closed', 'missed', 'invalid')),
        attempts integer not null default 0,
        detail text,
        funding_out_point text,
        -- The scans of the funding lock's history: where each resumes, whether any cell was seen, and the first spend.
        history_cursor text,
        recent_scan text,
        funding_seen boolean not null default false,
        funding_spend text,
        closing_tx text,
        penalty_tx text,
        -- A close or penalty is final only once a check made REORG_RECHECK_MINUTES after it still finds it on-chain.
        resolution_confirmed boolean not null default false,
        unwatch_requested_at timestamptz,
        checked_at timestamptz,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        primary key (user_id, channel_id)
      )`;
      await sql`create index keyway_v2_watchtower_channels_active on keyway_v2_watchtower_channels (state, checked_at)`;
    },
  },
  {
    version: 20, name: "pending-transactions",
    up: async (sql) => {
      // Every transaction KeyWay signs for an account until the node reports it committed, rejected or gone, so a
      // client that didn't make it (another tab, device, or an app's backend) can skip its spent cells and use its
      // change. `seq` keeps the order they were signed in, which a client marks them in.
      await sql`create table keyway_v2_pending_transactions (
        user_id uuid not null,
        transaction_hash text not null check (transaction_hash ~ '^0x[0-9a-f]{64}$'),
        transaction jsonb not null,
        seq bigserial not null,
        signed_at timestamptz not null default now(),
        seen_at timestamptz,
        primary key (user_id, transaction_hash)
      )`;
      await sql`create index keyway_v2_pending_transactions_user on keyway_v2_pending_transactions (user_id, seq)`;
    },
  },
  {
    version: 21, name: "session-origins",
    up: async (sql) => {
      // The origin each session was issued at, so removing an origin from an app ends its sessions. Sessions from
      // before this have none and are not tied to an origin.
      await sql`alter table keyway_auth_sessions add column if not exists "origin" text`;
    },
  },
  {
    version: 22, name: "watchtower-closing-commitment",
    // The commitment number of the peer's commitment that closed a channel, so a revocation that arrives after the
    // close reopens it only when it can punish that commitment.
    up: (sql) => sql`alter table keyway_v2_watchtower_channels add column closing_commitment_number numeric(20, 0)`,
  },
  {
    version: 23, name: "security-alert-state",
    // When each kind of alert last went out, so concurrent signings raise one alert per window between them.
    up: (sql) => sql`create table keyway_security_alert_state (kind text primary key, alerted_at timestamptz not null, claim_id uuid not null)`,
  },
  {
    version: 24, name: "wallet-provisioning-claims",
    // The one request setting up a new account's wallet, so its Lit calls run without holding the wallet lock.
    up: (sql) => sql`create table keyway_v2_provisioning_claims (
      user_id text primary key,
      claim_id uuid not null,
      claimed_at timestamptz not null default now()
    )`,
  },
  {
    version: 25, name: "idempotency-pruning", transaction: false,
    // Lets each new record find the expired records still holding a response or error text to drop, and count the
    // account's records from the last day. Built concurrently, so live writes to the table carry on meanwhile: a
    // plain index build would hold every new record behind it, and behind any write still in progress. Existing
    // records are left as they are; new ones prune them in small batches. An interrupted build leaves an invalid
    // index, so each is dropped first and the migration can simply run again.
    up: async (sql) => {
      const indexes = [
        ["keyway_v2_idempotency_keys_unpruned", "(expires_at) where response is not null or error_message is not null"],
        ["keyway_v2_idempotency_keys_user_created", "(user_id, created_at)"],
      ];
      for (const [name, definition] of indexes) {
        await sql.unsafe(`drop index concurrently if exists ${name}`);
        await sql.unsafe(`create index concurrently ${name} on keyway_v2_idempotency_keys ${definition}`);
      }
    },
  },
  {
    version: 26, name: "session-origin-required",
    // Every session issued since version 21 has the origin it was issued at. The older ones have none, so removing an
    // origin could never end them; they are signed out, and sessions without an origin are refused.
    up: (sql) => sql`delete from keyway_auth_sessions where "origin" is null`,
  },
  {
    version: 27, name: "step-up-code-failures",
    up: async (sql) => {
      // Wrong step-up codes per user and session, kept for a day: each code allows five tries, and codes can be sent again.
      await sql`create table keyway_v2_step_up_failures (
        id bigint generated always as identity primary key,
        user_id uuid not null,
        session_id text not null,
        created_at timestamptz not null default now()
      )`;
      await sql`create index keyway_v2_step_up_failures_user on keyway_v2_step_up_failures (user_id, created_at)`;
      await sql`create index keyway_v2_step_up_failures_age on keyway_v2_step_up_failures (created_at)`;
    },
  },
  {
    version: 28, name: "login-code-sources",
    up: async (sql) => {
      // The wrong codes tried on each login challenge, so its owner can still use a fresh code while wrong codes from
      // others pause the email's checks.
      await sql`alter table keyway_auth_challenges add column wrong_attempts integer not null default 0`;
      // Expired challenges hold the emails people typed: removed now, and from here on as new ones are made.
      await sql`delete from keyway_auth_challenges where expires_at < now()`;
      await sql`create index keyway_auth_challenges_expiry on keyway_auth_challenges (expires_at)`;
      // The network (IPv4 address or IPv6 /48) of each login-code event, and whether a wrong code was tried while
      // the email's checks were paused.
      await sql`alter table keyway_otp_events add column network_hash text, add column bypass boolean not null default false`;
      // Every code check counts one email's wrong codes over a day; this keeps that from reading everyone's.
      await sql`create index keyway_otp_events_failures on keyway_otp_events (app_id, email_hash, created_at) where outcome = 'verify_failed'`;
      // Networks that signed in to an email's account in an app, kept 90 days: the owner's own, which strangers can't add.
      await sql`create table keyway_otp_known_networks (
        app_id text not null, email_hash text not null, network_hash text not null, verified_at timestamptz not null,
        primary key (app_id, email_hash, network_hash)
      )`;
      await sql`create index keyway_otp_known_networks_age on keyway_otp_known_networks (verified_at)`;
    },
  },
  {
    version: 29, name: "security-alert-marks",
    // When each deduplicated security alert last went out, by kind and hashed subject.
    up: (sql) => sql`create table keyway_security_alert_marks (key text primary key, sent_at timestamptz not null)`,
  },
  {
    version: 30, name: "lit-step-up-tries",
    // A try of a code the Lit Action emailed counts as a wrong code until the request it was for is used up, which
    // happens only once the Action has signed; this names that request.
    up: (sql) => sql`alter table keyway_v2_step_up_failures add column request_nonce text`,
  },
  {
    version: 31, name: "auth-rate-limit-expiry",
    up: async (sql) => {
      // When each rate-limit window ends, so ended ones can be removed. Every window in use is 10 minutes or less,
      // so a day after a window started it has ended.
      await sql`alter table keyway_auth_rate_limits add column expires_at timestamptz`;
      await sql`update keyway_auth_rate_limits set expires_at = starts_at + interval '1 day'`;
      // The default keeps the API from before this migration working until the new one replaces it.
      await sql`alter table keyway_auth_rate_limits alter column expires_at set default now() + interval '1 day', alter column expires_at set not null`;
      await sql`create index keyway_auth_rate_limits_expiry on keyway_auth_rate_limits (expires_at)`;
    },
  },
  {
    version: 32, name: "device-lease-key-delivery",
    // The device's latest Fiber-key delivery under this lease: a backup is accepted only from the logout that took
    // that key, so an upload that lands after the node ran again (and got its key again) can't be restored.
    up: (sql) => sql`alter table keyway_v2_device_leases add column key_delivery uuid`,
  },
  {
    version: 33, name: "daily-amount-versions",
    // Counts writes to each user's daily amounts, so a raise written after its send-limit transaction was sent can
    // tell whether any other change was written since; and the last transaction sent to make the send-limit cell, so a
    // server-only raise can tell the cell exists before an indexer lists it.
    up: (sql) => sql`create table keyway_v2_daily_amount_versions (
      user_id uuid primary key,
      version bigint not null,
      genesis_transaction text check (genesis_transaction ~ '^0x[0-9a-f]{64}$')
    )`,
  },
  {
    version: 34, name: "managed-key-backups",
    // Sealed copies of each hosted node's key files, fetched from the node host, so the keys are in the database's
    // off-site backups and not only on the host's disk. Only the host can open them; a changed key adds a row.
    up: (sql) => sql`create table keyway_managed_key_backups (
      host_user text not null check (host_user ~ '^[0-9a-f]{64}$'),
      digest text not null check (digest ~ '^[0-9a-f]{64}$'),
      sealed text not null,
      created_at timestamptz not null default now(),
      primary key (host_user, digest)
    )`,
  },
  {
    version: 35, name: "browser-node-fallbacks",
    // Users given a browser node because no hosted node could be made for them. They stay on it (node-kind.ts).
    up: (sql) => sql`create table keyway_v2_browser_node_fallbacks (
      user_id uuid primary key,
      created_at timestamptz not null default now()
    )`,
  },
];
