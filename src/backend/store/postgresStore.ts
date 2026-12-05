import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Pool, type PoolClient } from "pg";
import type { BuyBox, FundingBox } from "@shared/domain/matching";
import type { Subscriber } from "@shared/domain/newsletter";
import type { Account } from "@shared/domain/accounts";
import type { AgentDecision } from "@shared/domain/agents";
import type { DealFee, PayoutRecord, RevealRecord, StoredComparableBundle, StoredAuctionLot } from "@backend/store/schema";
import type { PayoutRecipient } from "@shared/domain/payouts";
import type { RefundTrigger } from "@shared/domain/reveal";
import type { IntakeConversation } from "@shared/domain/intakeConversation";
import type { AgentRunRecord } from "@shared/domain/agentRun";
import type { OperatorTask } from "@shared/domain/operatorTask";
import type { DealHuntQuery, DealHuntRun, DealHuntResult } from "@shared/domain/dealHuntRun";
import type { EvidenceClaim } from "@shared/domain/evidenceClaim";
import type { DecisionSnapshot } from "@shared/domain/decisionSnapshot";
import type { ComparisonRun } from "@shared/domain/comparison";
import type { WatchCursor } from "@shared/domain/watchCursor";
import type { LayoutHypothesis } from "@shared/domain/floorplan";
import type { PricePaidSale } from "@backend/sources/pricePaidBulk";
import type { LandOpportunity, StoredBrownfieldSite } from "@shared/domain/land/brownfield";
import type { LandDisposal } from "@shared/domain/land/disposals";

// Postcode area (leading letters) for the brownfield index. An indexing concern,
// inlined so the store imports no value from @shared/domain (boundary rule).
function brownfieldArea(postcode: string | undefined): string {
  if (typeof postcode !== "string") return "";
  return /^[A-Za-z]+/.exec(postcode.trim())?.[0]?.toUpperCase() ?? "";
}
import type { MergeRecord } from "@shared/domain/propertyResolution";
import { add, money, sub, ZERO, type Money } from "@shared/money";
import {
  availableBalance,
  dueForExpiry,
  planSpend,
  reversalImpact,
  reversalShare,
  type CreditLot,
  type LedgerEntry,
} from "@shared/domain/ledger";
import type { Subscription } from "@shared/domain/entitlements";
import type {
  AccountImage,
  AllowanceInput,
  AllowanceResult,
  AuditEvent,
  BlogViewCount,
  DealImage,
  NoteInput,
  ReversalInput,
  ReversalResult,
  SpendInput,
  SpendResult,
  DataRoomGrant,
  OutreachMessage,
  PendingCharge,
  StoredCandidate,
  StoredSourcedProperty,
  ContactedLead,
  StoredImportedListing,
  StoredNotification,
  Suppression,
  TopUpInput,
  TopUpResult,
  Database,
  DealRecord,
  Store,
  SubscriberTokenField,
} from "@backend/store/schema";

/**
 * Postgres-backed store.
 *
 * Records are stored whole, as JSONB keyed by id, rather than shredded into
 * relational columns. That is a deliberate choice, not laziness:
 *
 *  - the domain types are the schema, and they are already exhaustively typed
 *    and tested; a parallel column layout would be a second definition of the
 *    same shapes, free to drift from the first
 *  - `Money` is an integer count of pence and survives JSON exactly; a numeric
 *    column invites someone to write a float into it
 *  - what Postgres is needed for here is concurrency, durability and being
 *    reachable from more than one process — none of which require the data to
 *    be relational
 *
 * Where reporting needs to query inside a record, that is what a JSONB index
 * or a materialised view is for, and neither changes this file's interface.
 *
 * Every read-modify-write runs inside a transaction with `FOR UPDATE`, because
 * the reason to move off the file store is precisely that two processes now
 * write at the same time.
 */

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS deals (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  -- A seller reads their own submissions by ownerAccountId; most deals have
  -- none, so a partial index keeps it to the rows that carry one.
  CREATE INDEX IF NOT EXISTS deals_owner
    ON deals ((data->>'ownerAccountId'))
    WHERE data->>'ownerAccountId' IS NOT NULL;
  CREATE TABLE IF NOT EXISTS buy_boxes (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS funding_boxes (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS subscribers (
    id text PRIMARY KEY,
    email text NOT NULL UNIQUE,
    data jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS accounts (
    id text PRIMARY KEY,
    email text NOT NULL UNIQUE,
    data jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  -- Profile images, id = '<accountId>:<kind>'. The bytes live in the JSON
  -- record as base64; they are already re-encoded and small, and this keeps
  -- the engine symmetric with the file store rather than introducing bytea for
  -- one table. Additive: CREATE TABLE IF NOT EXISTS needs no migration.
  CREATE TABLE IF NOT EXISTS account_images (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  -- Property photos, id = '<dealId>:<position>'. Same base64-in-JSON shape as
  -- account_images: already re-encoded and modest in size, and it keeps the
  -- engine symmetric with the file store. Additive, no migration.
  CREATE TABLE IF NOT EXISTS deal_images (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS deal_images_deal
    ON deal_images ((data->>'dealId'));
  -- One row per (event, recipient, channel). The primary key is the dedupe
  -- defence: a retried emit with the same id fails to insert and is skipped,
  -- the same shape as the billing replay guard. Additive, no migration.
  CREATE TABLE IF NOT EXISTS notifications (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS notifications_recipient
    ON notifications ((data->>'recipientAccountId'));
  -- Append-only by construction as well as by convention: no UPDATE or DELETE
  -- statement against this table exists anywhere in the codebase.
  CREATE TABLE IF NOT EXISTS audit_events (
    id text PRIMARY KEY,
    at timestamptz NOT NULL,
    subject text,
    data jsonb NOT NULL
  );
  CREATE INDEX IF NOT EXISTS audit_events_at ON audit_events (at DESC);
  CREATE INDEX IF NOT EXISTS audit_events_subject ON audit_events (subject);
  -- Confirmation and unsubscribe links are looked up by token on every click.
  -- A counter per post. No visitor identifier of any kind is stored, so there
  -- is nothing here that needs protecting and nothing that could identify a
  -- reader.
  CREATE TABLE IF NOT EXISTS blog_views (
    slug text PRIMARY KEY,
    views bigint NOT NULL DEFAULT 0,
    last_viewed_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS subscriptions (
    account_id text PRIMARY KEY,
    data jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  -- Every provider event acted on, once. The primary key IS the replay
  -- defence: a redelivered event fails to insert and is skipped.
  CREATE TABLE IF NOT EXISTS billing_events (
    event_id text PRIMARY KEY,
    type text NOT NULL,
    at timestamptz NOT NULL
  );
  CREATE TABLE IF NOT EXISTS credit_lots (
    id text PRIMARY KEY,
    account_id text NOT NULL,
    kind text NOT NULL,
    original bigint NOT NULL,
    remaining bigint NOT NULL,
    cash_gross bigint NOT NULL DEFAULT 0,
    cash_tax bigint NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    payment_reference text,
    voided_at timestamptz,
    voided_reason text,
    -- Balance can be spent to zero and no further. A negative remaining would
    -- mean the service was given away, so the database refuses it outright
    -- rather than relying on every caller to check first.
    CONSTRAINT credit_lots_remaining_in_range CHECK (remaining >= 0 AND remaining <= original)
  );
  CREATE INDEX IF NOT EXISTS credit_lots_account ON credit_lots (account_id);
  CREATE INDEX IF NOT EXISTS credit_lots_payment ON credit_lots (payment_reference);
  -- Append-only, like the audit trail: no UPDATE or DELETE statement against
  -- this table exists anywhere in the codebase. The unique key is what makes
  -- every money movement happen at most once.
  CREATE TABLE IF NOT EXISTS ledger_entries (
    id text PRIMARY KEY,
    idempotency_key text NOT NULL UNIQUE,
    account_id text NOT NULL,
    kind text NOT NULL,
    amount bigint NOT NULL,
    lot_id text,
    reference text,
    at timestamptz NOT NULL,
    reason text NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ledger_entries_account ON ledger_entries (account_id, at);
  -- Discovered funders, quarantined until a person approves them.
  CREATE TABLE IF NOT EXISTS outreach_messages (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    created_at timestamptz NOT NULL
  );
  -- Seller-intake conversations with the automated assistant (§12). The whole
  -- conversation is stored as JSONB and re-saved on each turn; status is lifted
  -- out so the operator review queue can filter without scanning every row.
  CREATE TABLE IF NOT EXISTS intake_conversations (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    status text NOT NULL,
    updated_at timestamptz NOT NULL
  );
  CREATE INDEX IF NOT EXISTS intake_conversations_status
    ON intake_conversations (status, updated_at DESC);
  -- The agent-run ledger (§20.5): one row per agent execution, stored whole as
  -- JSONB and re-saved as the run moves through its lifecycle. subject_id is
  -- lifted out so a subject's runs can be read without scanning every row.
  CREATE TABLE IF NOT EXISTS agent_runs (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    subject_id text NOT NULL,
    started_at timestamptz NOT NULL
  );
  CREATE INDEX IF NOT EXISTS agent_runs_subject
    ON agent_runs (subject_id, started_at DESC);
  -- The operator worklist (§9/A03): one row per task, status lifted out so the
  -- open queue can be read without scanning every row.
  CREATE TABLE IF NOT EXISTS operator_tasks (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    status text NOT NULL,
    created_at timestamptz NOT NULL
  );
  CREATE INDEX IF NOT EXISTS operator_tasks_status
    ON operator_tasks (status, created_at DESC);
  -- Deal Hunt (Ask LODE for Deals): confirmed query revisions, the runs that
  -- executed them, the evidenced results, and the comparable bundles + evidence
  -- claims they reference. Each keeps its row shape minimal (id + jsonb + the
  -- columns a query filters on) in line with every other entity here.
  CREATE TABLE IF NOT EXISTS deal_hunt_queries (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    investor_id text NOT NULL,
    confirmed_at timestamptz NOT NULL
  );
  CREATE TABLE IF NOT EXISTS deal_hunt_runs (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    investor_id text NOT NULL,
    created_at timestamptz NOT NULL
  );
  CREATE INDEX IF NOT EXISTS deal_hunt_runs_investor
    ON deal_hunt_runs (investor_id, created_at DESC);
  CREATE TABLE IF NOT EXISTS deal_hunt_results (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    run_id text NOT NULL,
    rank integer NOT NULL
  );
  CREATE INDEX IF NOT EXISTS deal_hunt_results_run
    ON deal_hunt_results (run_id, rank);
  CREATE TABLE IF NOT EXISTS comparable_bundles (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    property_id text NOT NULL,
    created_at timestamptz NOT NULL
  );
  CREATE TABLE IF NOT EXISTS evidence_claims (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    property_id text NOT NULL,
    observed_at timestamptz NOT NULL
  );
  CREATE INDEX IF NOT EXISTS evidence_claims_property
    ON evidence_claims (property_id, observed_at);
  CREATE TABLE IF NOT EXISTS decision_snapshots (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    subject_id text NOT NULL,
    created_at timestamptz NOT NULL
  );
  CREATE INDEX IF NOT EXISTS decision_snapshots_subject
    ON decision_snapshots (subject_id, created_at DESC);
  CREATE TABLE IF NOT EXISTS comparison_runs (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    investor_id text NOT NULL,
    created_at timestamptz NOT NULL
  );
  CREATE INDEX IF NOT EXISTS comparison_runs_investor
    ON comparison_runs (investor_id, created_at DESC);
  CREATE TABLE IF NOT EXISTS watch_cursors (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    owner_id text NOT NULL,
    created_at timestamptz NOT NULL
  );
  CREATE INDEX IF NOT EXISTS watch_cursors_owner
    ON watch_cursors (owner_id, created_at DESC);
  CREATE TABLE IF NOT EXISTS layout_hypotheses (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    property_id text NOT NULL,
    created_at timestamptz NOT NULL
  );
  CREATE INDEX IF NOT EXISTS layout_hypotheses_property
    ON layout_hypotheses (property_id, created_at DESC);
  CREATE TABLE IF NOT EXISTS auction_lots (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    property_id text NOT NULL,
    created_at timestamptz NOT NULL
  );
  CREATE INDEX IF NOT EXISTS auction_lots_property
    ON auction_lots (property_id, created_at DESC);
  -- Keyed by address, because one mailbox can appear against several
  -- organisations and somebody who asked to be left alone asked once.
  CREATE TABLE IF NOT EXISTS suppressions (
    email text PRIMARY KEY,
    reason text NOT NULL,
    at timestamptz NOT NULL
  );
  -- Capability tokens granting one funder time-limited access to one deal.
  CREATE TABLE IF NOT EXISTS data_room_grants (
    token text PRIMARY KEY,
    deal_id text NOT NULL,
    data jsonb NOT NULL,
    expires_at timestamptz NOT NULL
  );
  -- What a named person decided about an agent proposal. Appended, never
  -- edited: a change of mind is a second row, and the board reads the latest.
  CREATE TABLE IF NOT EXISTS agent_decisions (
    id text PRIMARY KEY,
    deal_id text NOT NULL,
    agent_id text NOT NULL,
    proposal_key text NOT NULL,
    data jsonb NOT NULL,
    at timestamptz NOT NULL
  );
  CREATE INDEX IF NOT EXISTS agent_decisions_deal ON agent_decisions (deal_id, at DESC);
  -- Fees raised against a deal. The partial unique index is the control: one
  -- live fee of each kind per deal, enforced by the database rather than by
  -- whichever caller remembered to check.
  CREATE TABLE IF NOT EXISTS deal_fees (
    id text PRIMARY KEY,
    deal_id text NOT NULL,
    fee_key text NOT NULL,
    data jsonb NOT NULL,
    raised_at timestamptz NOT NULL,
    voided_at timestamptz
  );
  CREATE UNIQUE INDEX IF NOT EXISTS deal_fees_one_live
    ON deal_fees (deal_id, fee_key) WHERE voided_at IS NULL;
  CREATE INDEX IF NOT EXISTS deal_fees_deal ON deal_fees (deal_id, raised_at DESC);
  -- One buyer opening one opportunity. The unique idempotency key is the
  -- control: a retried payment confirmation cannot charge a buyer twice for
  -- the same introduction, and the check is the write rather than a read
  -- before it.
  CREATE TABLE IF NOT EXISTS reveals (
    id text PRIMARY KEY,
    deal_id text NOT NULL,
    account_id text NOT NULL,
    idempotency_key text NOT NULL UNIQUE,
    data jsonb NOT NULL,
    paid_at timestamptz NOT NULL,
    refunded_at timestamptz
  );
  CREATE INDEX IF NOT EXISTS reveals_account ON reveals (account_id, paid_at DESC);
  CREATE INDEX IF NOT EXISTS reveals_deal ON reveals (deal_id, paid_at DESC);
  CREATE TABLE IF NOT EXISTS payout_recipients (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  -- Money out. The unique idempotency key is the control, and it matters more
  -- here than anywhere else on the platform: a duplicate payment in can be
  -- refunded and a duplicate payment out is gone.
  CREATE TABLE IF NOT EXISTS payouts (
    id text PRIMARY KEY,
    recipient_id text NOT NULL,
    idempotency_key text NOT NULL UNIQUE,
    data jsonb NOT NULL,
    created_at timestamptz NOT NULL,
    settled_at timestamptz,
    failed_at timestamptz
  );
  CREATE INDEX IF NOT EXISTS payouts_recipient ON payouts (recipient_id, created_at DESC);
  CREATE TABLE IF NOT EXISTS pending_charges (
    id text PRIMARY KEY,
    account_id text NOT NULL,
    data jsonb NOT NULL,
    created_at timestamptz NOT NULL
  );
  CREATE TABLE IF NOT EXISTS discovery_candidates (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    discovered_at timestamptz NOT NULL,
    approved_at timestamptz
  );
  CREATE TABLE IF NOT EXISTS sourced_properties (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    last_seen_at timestamptz NOT NULL
  );
  CREATE TABLE IF NOT EXISTS imported_listings (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    submitted_at timestamptz NOT NULL
  );
  -- Leads already written to, suppressed from future runs. Keyed by the lead's
  -- own stable identity (address key, or public notice URL) — never the distress
  -- lead itself. The PRIMARY KEY makes the mark idempotent.
  CREATE TABLE IF NOT EXISTS contacted_leads (
    key text PRIMARY KEY,
    data jsonb NOT NULL,
    contacted_at timestamptz NOT NULL
  );
  -- Bulk HM Land Registry Price Paid sales. Keyed by the transaction unique
  -- identifier so a monthly refresh upserts; indexed by postcode because that
  -- is the only way it is read. Potentially millions of rows, so these are
  -- their own columns rather than a jsonb scan.
  CREATE TABLE IF NOT EXISTS price_paid_sales (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    postcode text NOT NULL,
    sold_at date NOT NULL
  );
  CREATE INDEX IF NOT EXISTS price_paid_sales_postcode
    ON price_paid_sales (postcode, sold_at DESC);
  -- National Brownfield Land Register sites. Upsert by reference; read as a
  -- score-ranked page, so a dedicated score index rather than a jsonb scan.
  CREATE TABLE IF NOT EXISTS brownfield_sites (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    score real NOT NULL,
    postcode_area text
  );
  CREATE INDEX IF NOT EXISTS brownfield_sites_score
    ON brownfield_sites (score DESC, id);
  CREATE INDEX IF NOT EXISTS brownfield_sites_area
    ON brownfield_sites (postcode_area, score DESC);
  -- Contracts Finder disposals. Upsert by notice id; read soonest-deadline-first,
  -- so an index on deadline with nulls last.
  CREATE TABLE IF NOT EXISTS land_disposals (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    deadline timestamptz
  );
  CREATE INDEX IF NOT EXISTS land_disposals_deadline
    ON land_disposals (deadline ASC NULLS LAST, id);
  CREATE TABLE IF NOT EXISTS property_merges (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    surviving_property_id text NOT NULL,
    merged_at timestamptz NOT NULL
  );
  -- Append-only enforced by the database, not by convention.
  --
  -- Every statement in this codebase against these tables is an INSERT, but
  -- that is a fact about today's code. This makes it a fact about the table: an
  -- UPDATE or DELETE from a later refactor, a migration script, or somebody at
  -- a psql prompt is silently discarded rather than quietly rewriting what
  -- money did. A ledger that can be edited answers no question worth asking,
  -- and the question is always asked after money has already gone missing.
  --
  -- A TRIGGER, and never again a RULE. This was a pair of DO INSTEAD NOTHING
  -- rules, and Postgres refuses INSERT ... ON CONFLICT against any table
  -- carrying an INSERT or UPDATE rule — so recordNote() threw on every call,
  -- which is the path that records a chargeback debt, a provider fee or a
  -- manual correction. The file store has no such restriction, so it passed;
  -- the engine that runs in production did not. Do not "simplify" this back
  -- to a rule.
  CREATE OR REPLACE FUNCTION lode_append_only() RETURNS trigger
    LANGUAGE plpgsql AS $lode$ BEGIN RETURN NULL; END; $lode$;
  DROP RULE IF EXISTS ledger_entries_no_update ON ledger_entries;
  DROP RULE IF EXISTS ledger_entries_no_delete ON ledger_entries;
  DROP RULE IF EXISTS audit_events_no_update ON audit_events;
  DROP RULE IF EXISTS audit_events_no_delete ON audit_events;
  DROP TRIGGER IF EXISTS ledger_entries_append_only ON ledger_entries;
  CREATE TRIGGER ledger_entries_append_only
    BEFORE UPDATE OR DELETE ON ledger_entries
    FOR EACH ROW EXECUTE FUNCTION lode_append_only();
  DROP TRIGGER IF EXISTS audit_events_append_only ON audit_events;
  CREATE TRIGGER audit_events_append_only
    BEFORE UPDATE OR DELETE ON audit_events
    FOR EACH ROW EXECUTE FUNCTION lode_append_only();
  CREATE INDEX IF NOT EXISTS subscribers_confirm_token
    ON subscribers ((data->>'confirmToken'));
  CREATE INDEX IF NOT EXISTS subscribers_unsubscribe_token
    ON subscribers ((data->>'unsubscribeToken'));
`;

let pool: Pool | undefined;
let ready: Promise<void> | undefined;

function getPool(): Pool {
  if (pool === undefined) {
    const connectionString = process.env.DATABASE_URL;
    if (connectionString === undefined || connectionString === "") {
      throw new Error("DATABASE_URL is not set");
    }
    // TLS is governed entirely by `sslmode` in the connection string, which is
    // the standard libpq control and — verified against pg 8.23 — overrides any
    // `ssl` option passed here rather than merging with it. Passing
    // `rejectUnauthorized: false` alongside `sslmode=require` therefore does
    // nothing at all, while looking as though it relaxes verification.
    //
    //   sslmode=require    encrypted and the certificate is verified. Correct
    //                      for managed Postgres, which presents a publicly
    //                      signed certificate.
    //   sslmode=no-verify  encrypted but NOT authenticated, so the connection
    //                      can be intercepted. Only for a self-hosted server
    //                      with a self-signed certificate on a trusted network.
    //
    // An earlier version disabled verification whenever sslmode=require
    // appeared, which is the opposite of what that setting asks for.
    pool = new Pool({
      connectionString,
      // Serverless runtimes create a pool per instance, so a large per-pool
      // maximum exhausts the server's connection limit long before it helps.
      max: Number(process.env.DATABASE_POOL_MAX ?? 5),
    });
  }
  return pool;
}

/**
 * Apply anything in `migrations/`, once each, in order.
 *
 * The base schema above is additive: every statement is
 * `CREATE TABLE IF NOT EXISTS` and re-running it is free. That covers adding a
 * table or a column that starts empty, and it covered everything until now.
 *
 * What it cannot express is a column changing shape, a backfill, or a
 * constraint added to a table that already has rows breaking it — and the
 * previous comment said, correctly, that the first time one of those was
 * needed this stopped being true. This is where it goes, so that moment is a
 * file rather than a crisis.
 *
 * Each file runs inside a transaction and is recorded. A failure rolls back and
 * throws rather than continuing: a half-applied migration is worse than an
 * unapplied one, and carrying on past a failure is how the two get confused.
 */
async function applyMigrations(): Promise<void> {
  const pool = getPool();
  await pool.query(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       name text PRIMARY KEY,
       applied_at timestamptz NOT NULL DEFAULT now()
     )`,
  );

  const directory = path.join(process.cwd(), "migrations");
  let files: string[];
  try {
    files = (await readdir(directory)).filter((f) => f.endsWith(".sql")).sort();
  } catch {
    // No directory is the normal state until the first one is written.
    return;
  }
  if (files.length === 0) return;

  const { rows } = await pool.query<{ name: string }>("SELECT name FROM schema_migrations");
  const done = new Set(rows.map((r) => r.name));

  for (const name of files) {
    if (done.has(name)) continue;
    const sql = await readFile(path.join(directory, name), "utf8");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
      await client.query("COMMIT");
      process.stdout.write(`migration applied: ${name}\n`);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw new Error(
        `Migration ${name} failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      client.release();
    }
  }
}

/**
 * Create the tables on first use, then apply any migrations.
 *
 * Idempotent DDL run once per process. The additive base schema handles the
 * ordinary case; `applyMigrations()` handles the changes it cannot express.
 */
function ensureSchema(): Promise<void> {
  ready ??= getPool()
    .query(SCHEMA)
    .then(() => applyMigrations())
    .then(() => undefined)
    .catch((error: unknown) => {
      // Do not cache a failed bootstrap: a transient connection error at boot
      // would otherwise leave every later request believing the schema exists.
      ready = undefined;
      throw error;
    });
  return ready;
}

async function all<T>(table: string): Promise<readonly T[]> {
  await ensureSchema();
  const { rows } = await getPool().query<{ data: T }>(`SELECT data FROM ${table} ORDER BY id`);
  return rows.map((r) => r.data);
}

async function one<T>(table: string, id: string): Promise<T | undefined> {
  await ensureSchema();
  const { rows } = await getPool().query<{ data: T }>(
    `SELECT data FROM ${table} WHERE id = $1`,
    [id],
  );
  return rows[0]?.data;
}

async function upsert<T extends { id: string }>(table: string, value: T): Promise<T> {
  await ensureSchema();
  await getPool().query(
    `INSERT INTO ${table} (id, data) VALUES ($1, $2)
     ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
    [value.id, JSON.stringify(value)],
  );
  return value;
}

async function remove(table: string, id: string): Promise<boolean> {
  await ensureSchema();
  const { rowCount } = await getPool().query(`DELETE FROM ${table} WHERE id = $1`, [id]);
  return (rowCount ?? 0) > 0;
}

/** Run a function inside a transaction, rolling back on any throw. */
async function transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  await ensureSchema();
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}


/* --------------------------------------------------- billing row mapping */

interface LotRow {
  id: string;
  account_id: string;
  kind: string;
  original: string;
  remaining: string;
  cash_gross: string;
  cash_tax: string;
  created_at: Date;
  expires_at: Date;
  payment_reference: string | null;
  voided_at: Date | null;
  voided_reason: string | null;
}

interface EntryRow {
  id: string;
  idempotency_key: string;
  account_id: string;
  kind: string;
  amount: string;
  lot_id: string | null;
  reference: string | null;
  at: Date;
  reason: string;
}

/**
 * bigint arrives from pg as a string, deliberately: it can exceed what a
 * JavaScript number holds exactly. Money here never will — the largest figure
 * in the catalogue is a few hundred thousand pence — so converting is safe, and
 * `money()` re-checks that it is a safe integer rather than assuming.
 */
function toLot(row: LotRow): CreditLot {
  return {
    id: row.id,
    accountId: row.account_id,
    kind: row.kind === "granted" ? "granted" : "purchased",
    original: money(Number(row.original)),
    remaining: money(Number(row.remaining)),
    cashGross: money(Number(row.cash_gross)),
    cashTax: money(Number(row.cash_tax)),
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    ...(row.payment_reference !== null ? { paymentReference: row.payment_reference } : {}),
    ...(row.voided_at !== null ? { voidedAt: row.voided_at.toISOString() } : {}),
    ...(row.voided_reason !== null ? { voidedReason: row.voided_reason } : {}),
  };
}

function toEntry(row: EntryRow): LedgerEntry {
  return {
    id: row.id,
    at: row.at.toISOString(),
    accountId: row.account_id,
    kind: row.kind as LedgerEntry["kind"],
    amount: money(Number(row.amount)),
    ...(row.lot_id !== null ? { lotId: row.lot_id } : {}),
    ...(row.reference !== null ? { reference: row.reference } : {}),
    idempotencyKey: row.idempotency_key,
    reason: row.reason,
  };
}

async function insertLot(client: PoolClient, lot: CreditLot): Promise<void> {
  await client.query(
    `INSERT INTO credit_lots
       (id, account_id, kind, original, remaining, cash_gross, cash_tax, created_at, expires_at, payment_reference)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      lot.id,
      lot.accountId,
      lot.kind,
      lot.original,
      lot.remaining,
      lot.cashGross,
      lot.cashTax,
      lot.createdAt,
      lot.expiresAt,
      lot.paymentReference ?? null,
    ],
  );
}

async function insertEntry(client: PoolClient, entry: LedgerEntry): Promise<void> {
  await client.query(
    `INSERT INTO ledger_entries
       (id, idempotency_key, account_id, kind, amount, lot_id, reference, at, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      entry.id,
      entry.idempotencyKey,
      entry.accountId,
      entry.kind,
      entry.amount,
      entry.lotId ?? null,
      entry.reference ?? null,
      entry.at,
      entry.reason,
    ],
  );
}

async function balanceIn(client: PoolClient, accountId: string, at: string): Promise<Money> {
  const { rows } = await client.query<LotRow>(
    "SELECT * FROM credit_lots WHERE account_id = $1",
    [accountId],
  );
  return availableBalance(rows.map(toLot), new Date(at));
}

export const postgresStore: Store = {
  kind: "postgres",

  listDeals: () => all<DealRecord>("deals"),

  async listDealsForOwner(ownerAccountId: string): Promise<readonly DealRecord[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: DealRecord }>(
      `SELECT data FROM deals WHERE data->>'ownerAccountId' = $1 ORDER BY data->>'createdAt' DESC`,
      [ownerAccountId],
    );
    return rows.map((r) => r.data);
  },

  async pageDeals(
    limit: number,
    offset: number,
  ): Promise<{ readonly rows: readonly DealRecord[]; readonly total: number }> {
    await ensureSchema();
    // One statement rather than two. A separate COUNT can disagree with the
    // rows it is meant to describe — a write landing between them shows "12 of
    // 4,309" beside thirteen rows — and it is a second round trip for a number
    // the same scan already knows.
    const { rows } = await getPool().query<{ data: DealRecord; total: string }>(
      `SELECT data, count(*) OVER () AS total
         FROM deals
        ORDER BY data->>'createdAt' DESC, id
        LIMIT $1 OFFSET $2`,
      [Math.max(1, Math.trunc(limit)), Math.max(0, Math.trunc(offset))],
    );
    if (rows.length > 0) {
      return { rows: rows.map((r) => r.data), total: Number(rows[0]?.total ?? 0) };
    }

    // An empty page is either an empty table or a page past the end, and the
    // window function cannot tell us which because there is no row to carry
    // the count. Reporting zero would make a page past the end say "no deals"
    // on a table with thousands, so the count is asked for separately — one
    // extra round trip, only in the case that returns nothing to render.
    const { rows: counted } = await getPool().query<{ total: string }>(
      "SELECT count(*) AS total FROM deals",
    );
    return { rows: [], total: Number(counted[0]?.total ?? 0) };
  },
  getDeal: (id) => one<DealRecord>("deals", id),
  saveDeal: (deal) => upsert("deals", deal),
  deleteDeal: (id) => remove("deals", id),

  listBuyBoxes: () => all<BuyBox>("buy_boxes"),
  getBuyBox: (id) => one<BuyBox>("buy_boxes", id),
  saveBuyBox: (box) => upsert("buy_boxes", box),
  deleteBuyBox: (id) => remove("buy_boxes", id),

  listFundingBoxes: () => all<FundingBox>("funding_boxes"),
  getFundingBox: (id) => one<FundingBox>("funding_boxes", id),
  saveFundingBox: (box) => upsert("funding_boxes", box),
  deleteFundingBox: (id) => remove("funding_boxes", id),

  listSubscribers: () => all<Subscriber>("subscribers"),

  async findSubscriberByEmail(email: string): Promise<Subscriber | undefined> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: Subscriber }>(
      "SELECT data FROM subscribers WHERE email = $1",
      [email],
    );
    return rows[0]?.data;
  },

  /**
   * Upsert by email, not by id.
   *
   * Email is the natural key: a second signup for an address that already
   * exists must update that record rather than create a duplicate, or one
   * person receives the newsletter twice and unsubscribing only removes half
   * of them. The unique constraint on `email` enforces it in the database as
   * well as here, so a race cannot produce the duplicate either.
   */
  async saveSubscriber(subscriber: Subscriber): Promise<Subscriber> {
    await ensureSchema();
    await getPool().query(
      `INSERT INTO subscribers (id, email, data) VALUES ($1, $2, $3)
       ON CONFLICT (email) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
      [subscriber.id, subscriber.email, JSON.stringify(subscriber)],
    );
    return subscriber;
  },

  async updateSubscriberByToken(
    field: SubscriberTokenField,
    token: string,
    change: (current: Subscriber) => Subscriber,
  ): Promise<Subscriber | undefined> {
    return transaction(async (client) => {
      // FOR UPDATE holds the row for the length of the transaction, so a
      // prefetching mail client that opens the link twice cannot have both
      // reads see the pre-change state.
      const { rows } = await client.query<{ data: Subscriber }>(
        `SELECT data FROM subscribers WHERE data->>$1 = $2 FOR UPDATE`,
        [field, token],
      );
      const current = rows[0]?.data;
      if (current === undefined) return undefined;
      const next = change(current);
      await client.query(
        "UPDATE subscribers SET data = $2, updated_at = now() WHERE id = $1",
        [next.id, JSON.stringify(next)],
      );
      return next;
    });
  },

  /**
   * Stamp the issue week, and report how many rows that actually changed.
   *
   * The `lastSentWeek` check is in the WHERE clause rather than in application
   * code: it is what makes a second run of the cron job a no-op, and doing it
   * in the database means two schedulers firing at once cannot both decide a
   * subscriber is unstamped.
   */
  async markIssueSent(ids: readonly string[], weekKey: string): Promise<number> {
    if (ids.length === 0) return 0;
    await ensureSchema();
    const { rowCount } = await getPool().query(
      `UPDATE subscribers
          SET data = jsonb_set(data, '{lastSentWeek}', to_jsonb($2::text)), updated_at = now()
        WHERE id = ANY($1::text[])
          AND coalesce(data->>'lastSentWeek', '') <> $2`,
      [[...ids], weekKey],
    );
    return rowCount ?? 0;
  },

  listAccounts: () => all<Account>("accounts"),
  getAccount: (id) => one<Account>("accounts", id),

  async findAccountByEmail(email: string): Promise<Account | undefined> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: Account }>(
      "SELECT data FROM accounts WHERE lower(email) = lower($1)",
      [email.trim()],
    );
    return rows[0]?.data;
  },

  async saveAccount(account: Account): Promise<Account> {
    await ensureSchema();
    await getPool().query(
      `INSERT INTO accounts (id, email, data) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, data = EXCLUDED.data, updated_at = now()`,
      [account.id, account.email, JSON.stringify(account)],
    );
    return account;
  },

  getAccountImage: (accountId, kind) =>
    one<AccountImage>("account_images", `${accountId}:${kind}`),
  saveAccountImage: (image) => upsert("account_images", image),
  async deleteAccountImage(accountId, kind): Promise<boolean> {
    await ensureSchema();
    const { rowCount } = await getPool().query(
      "DELETE FROM account_images WHERE id = $1",
      [`${accountId}:${kind}`],
    );
    return (rowCount ?? 0) > 0;
  },

  getDealImage: (dealId, position) =>
    one<DealImage>("deal_images", `${dealId}:${position}`),
  async listDealImages(dealId): Promise<readonly DealImage[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: DealImage }>(
      `SELECT data FROM deal_images
        WHERE data->>'dealId' = $1
        ORDER BY (data->>'position')::int ASC`,
      [dealId],
    );
    return rows.map((r) => r.data);
  },
  saveDealImage: (image) => upsert("deal_images", image),
  async deleteDealImage(dealId, position): Promise<boolean> {
    await ensureSchema();
    const { rowCount } = await getPool().query(
      "DELETE FROM deal_images WHERE id = $1",
      [`${dealId}:${position}`],
    );
    return (rowCount ?? 0) > 0;
  },

  async recordNotification(notification): Promise<{ created: boolean }> {
    await ensureSchema();
    const { rowCount } = await getPool().query(
      `INSERT INTO notifications (id, data) VALUES ($1, $2)
       ON CONFLICT (id) DO NOTHING`,
      [notification.id, JSON.stringify(notification)],
    );
    return { created: (rowCount ?? 0) > 0 };
  },
  async listNotificationsForAccount(accountId): Promise<readonly StoredNotification[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: StoredNotification }>(
      `SELECT data FROM notifications
        WHERE data->>'recipientAccountId' = $1
        ORDER BY data->>'createdAt' DESC`,
      [accountId],
    );
    return rows.map((r) => r.data);
  },
  async markNotificationRead(id): Promise<boolean> {
    await ensureSchema();
    const { rowCount } = await getPool().query(
      `UPDATE notifications
          SET data = jsonb_set(data, '{readAt}', to_jsonb($2::text)), updated_at = now()
        WHERE id = $1 AND data->>'readAt' IS NULL`,
      [id, new Date().toISOString()],
    );
    return (rowCount ?? 0) > 0;
  },

  /**
   * One statement, so concurrent views cannot lose each other.
   *
   * `views + 1` is evaluated by the database against the row it just locked for
   * the update, which a read-then-write from the application cannot promise.
   */
  async recordBlogView(slug: string, at: string): Promise<BlogViewCount> {
    await ensureSchema();
    const { rows } = await getPool().query<{ views: string; last_viewed_at: Date }>(
      `INSERT INTO blog_views (slug, views, last_viewed_at) VALUES ($1, 1, $2)
       ON CONFLICT (slug) DO UPDATE
         SET views = blog_views.views + 1, last_viewed_at = EXCLUDED.last_viewed_at
       RETURNING views, last_viewed_at`,
      [slug, at],
    );
    const row = rows[0];
    // bigint arrives as a string from pg, deliberately, because it can exceed
    // what a JS number holds exactly. A view count never will.
    return {
      slug,
      views: row === undefined ? 1 : Number(row.views),
      lastViewedAt: at,
    };
  },

  async listBlogViews(): Promise<readonly BlogViewCount[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{
      slug: string;
      views: string;
      last_viewed_at: Date;
    }>("SELECT slug, views, last_viewed_at FROM blog_views ORDER BY views DESC");
    return rows.map((r) => ({
      slug: r.slug,
      views: Number(r.views),
      lastViewedAt: r.last_viewed_at.toISOString(),
    }));
  },


  /* ------------------------------------------------------------- billing */

  async getSubscription(accountId: string): Promise<Subscription | undefined> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: Subscription }>(
      "SELECT data FROM subscriptions WHERE account_id = $1",
      [accountId],
    );
    return rows[0]?.data;
  },

  async listSubscriptions(): Promise<readonly Subscription[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: Subscription }>("SELECT data FROM subscriptions");
    return rows.map((r) => r.data);
  },

  async saveSubscription(subscription: Subscription): Promise<Subscription> {
    await ensureSchema();
    await getPool().query(
      `INSERT INTO subscriptions (account_id, data) VALUES ($1, $2)
       ON CONFLICT (account_id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
      [subscription.accountId, JSON.stringify(subscription)],
    );
    return subscription;
  },

  async claimBillingEvent(eventId: string, type: string, at: string): Promise<boolean> {
    await ensureSchema();
    // The primary key does the work. Two concurrent deliveries both attempt the
    // insert and exactly one reports a row; there is no window between checking
    // and claiming because there is no check.
    const { rowCount } = await getPool().query(
      `INSERT INTO billing_events (event_id, type, at) VALUES ($1, $2, $3)
       ON CONFLICT (event_id) DO NOTHING`,
      [eventId, type, at],
    );
    return (rowCount ?? 0) > 0;
  },

  async listCreditLots(accountId: string): Promise<readonly CreditLot[]> {
    await ensureSchema();
    const { rows } = await getPool().query<LotRow>(
      "SELECT * FROM credit_lots WHERE account_id = $1 ORDER BY expires_at, created_at",
      [accountId],
    );
    return rows.map(toLot);
  },

  async listLedgerEntries(accountId: string): Promise<readonly LedgerEntry[]> {
    await ensureSchema();
    const { rows } = await getPool().query<EntryRow>(
      "SELECT * FROM ledger_entries WHERE account_id = $1 ORDER BY at, id",
      [accountId],
    );
    return rows.map(toEntry);
  },

  async applyTopUp(input: TopUpInput): Promise<TopUpResult> {
    return transaction(async (client) => {
      const seen = await client.query(
        "SELECT 1 FROM ledger_entries WHERE idempotency_key = $1",
        [input.idempotencyKey],
      );
      if ((seen.rowCount ?? 0) > 0) {
        return {
          applied: false,
          duplicate: true,
          balance: await balanceIn(client, input.accountId, input.at),
          reason: "This top-up has already been applied.",
        };
      }

      await insertLot(client, {
        id: input.purchased.lotId,
        accountId: input.accountId,
        kind: "purchased",
        original: input.purchased.amount,
        remaining: input.purchased.amount,
        cashGross: input.purchased.cashGross,
        cashTax: input.purchased.cashTax,
        createdAt: input.at,
        expiresAt: input.purchased.expiresAt,
        paymentReference: input.paymentReference,
      });
      await insertEntry(client, {
        id: `${input.entryIdPrefix}-purchased`,
        at: input.at,
        accountId: input.accountId,
        kind: "topup",
        amount: input.purchased.amount,
        lotId: input.purchased.lotId,
        reference: input.paymentReference,
        idempotencyKey: input.idempotencyKey,
        reason: input.reason,
      });

      if (input.granted !== undefined) {
        await insertLot(client, {
          id: input.granted.lotId,
          accountId: input.accountId,
          kind: "granted",
          original: input.granted.amount,
          remaining: input.granted.amount,
          cashGross: ZERO,
          cashTax: ZERO,
          createdAt: input.at,
          expiresAt: input.granted.expiresAt,
          paymentReference: input.paymentReference,
        });
        await insertEntry(client, {
          id: `${input.entryIdPrefix}-granted`,
          at: input.at,
          accountId: input.accountId,
          kind: "topup",
          amount: input.granted.amount,
          lotId: input.granted.lotId,
          reference: input.paymentReference,
          idempotencyKey: `${input.idempotencyKey}:granted`,
          reason: `${input.reason} (bonus, not refundable in cash)`,
        });
      }

      return {
        applied: true,
        duplicate: false,
        balance: await balanceIn(client, input.accountId, input.at),
        reason: "Applied.",
      };
    });
  },

  async spendCredits(input: SpendInput): Promise<SpendResult> {
    return transaction(async (client) => {
      const seen = await client.query(
        "SELECT 1 FROM ledger_entries WHERE idempotency_key = $1",
        [input.idempotencyKey],
      );
      if ((seen.rowCount ?? 0) > 0) {
        return {
          ok: true,
          duplicate: true,
          shortfall: ZERO,
          balance: await balanceIn(client, input.accountId, input.at),
          reason: "Already charged for this operation.",
        };
      }

      // FOR UPDATE locks this account's lots for the rest of the transaction,
      // so a second concurrent spend waits here rather than reading the same
      // balance and succeeding alongside the first.
      const { rows } = await client.query<LotRow>(
        "SELECT * FROM credit_lots WHERE account_id = $1 ORDER BY expires_at, created_at FOR UPDATE",
        [input.accountId],
      );
      const lots = rows.map(toLot);
      const now = new Date(input.at);
      const plan = planSpend(lots, input.amount, now);

      if (!plan.ok) {
        return {
          ok: false,
          duplicate: false,
          shortfall: plan.shortfall,
          balance: availableBalance(lots, now),
          reason: plan.reason,
        };
      }

      let index = 0;
      for (const allocation of plan.allocations) {
        await client.query(
          "UPDATE credit_lots SET remaining = remaining - $2 WHERE id = $1",
          [allocation.lotId, allocation.amount],
        );
        await insertEntry(client, {
          id: `${input.entryIdPrefix}-${index}`,
          at: input.at,
          accountId: input.accountId,
          kind: "spend",
          amount: money(-allocation.amount),
          lotId: allocation.lotId,
          reference: input.reference,
          idempotencyKey: index === 0 ? input.idempotencyKey : `${input.idempotencyKey}:${index}`,
          reason: input.reason,
        });
        index += 1;
      }

      return {
        ok: true,
        duplicate: false,
        shortfall: ZERO,
        balance: await balanceIn(client, input.accountId, input.at),
        reason: plan.reason,
      };
    });
  },

  async reverseLotsForPayment(input: ReversalInput): Promise<ReversalResult> {
    return transaction(async (client) => {
      const { rows } = await client.query<LotRow>(
        "SELECT * FROM credit_lots WHERE payment_reference = $1 AND voided_at IS NULL FOR UPDATE",
        [input.paymentReference],
      );

      let lotsReversed = 0;
      let balanceRemoved = ZERO;
      let debt = ZERO;

      // One share for the whole payment, decided before any lot is touched.
      const share = reversalShare(rows.map(toLot), input.refundedGross);

      for (const row of rows) {
        const lot = toLot(row);
        const impact = reversalImpact(lot, share);
        if (impact.balanceRemoved <= 0 && impact.debt <= 0 && !impact.voids) continue;

        await client.query(
          `UPDATE credit_lots
             SET remaining = remaining - $2,
                 voided_at = CASE WHEN $3 THEN $4::timestamptz ELSE voided_at END,
                 voided_reason = CASE WHEN $3 THEN $5 ELSE voided_reason END
           WHERE id = $1`,
          [lot.id, impact.balanceRemoved, impact.voids, input.at, input.kind],
        );

        await insertEntry(client, {
          id: `${input.entryIdPrefix}-${lotsReversed}`,
          at: input.at,
          accountId: lot.accountId,
          kind: input.kind,
          amount: money(-impact.balanceRemoved),
          lotId: lot.id,
          reference: input.paymentReference,
          idempotencyKey: `${input.kind}:${input.paymentReference}:${lot.id}`,
          reason: `Payment ${input.paymentReference} reversed. ${impact.reason}`,
        });

        if (impact.debt > 0) {
          await insertEntry(client, {
            id: `${input.entryIdPrefix}-${lotsReversed}-debt`,
            at: input.at,
            accountId: lot.accountId,
            kind: "debt",
            amount: money(-impact.debt),
            lotId: lot.id,
            reference: input.paymentReference,
            idempotencyKey: `debt:${input.paymentReference}:${lot.id}`,
            reason: "Balance was spent before the payment was reversed.",
          });
          debt = add(debt, impact.debt);
        }

        balanceRemoved = add(balanceRemoved, impact.balanceRemoved);
        lotsReversed += 1;
      }

      return { lotsReversed, balanceRemoved, debt };
    });
  },

  async listDiscoveryCandidates(): Promise<readonly StoredCandidate[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: StoredCandidate }>(
      "SELECT data FROM discovery_candidates ORDER BY discovered_at DESC",
    );
    return rows.map((r) => r.data);
  },

  async saveDiscoveryCandidate(entry: StoredCandidate): Promise<StoredCandidate> {
    return transaction(async (client) => {
      const { rows } = await client.query<{ data: StoredCandidate }>(
        "SELECT data FROM discovery_candidates WHERE id = $1 FOR UPDATE",
        [entry.candidate.id],
      );
      const existing = rows[0]?.data;
      // Suppression and approval survive a rerun. Neither is something a fresh
      // crawl gets to withdraw.
      const merged: StoredCandidate = {
        ...entry,
        candidate: {
          ...entry.candidate,
          optedOut: entry.candidate.optedOut || (existing?.candidate.optedOut ?? false),
          doNotContact: entry.candidate.doNotContact || (existing?.candidate.doNotContact ?? false),
        },
        ...(existing?.approvedAt !== undefined
          ? { approvedAt: existing.approvedAt, approvedBy: existing.approvedBy }
          : {}),
      };
      await client.query(
        `INSERT INTO discovery_candidates (id, data, discovered_at, approved_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, approved_at = EXCLUDED.approved_at`,
        [merged.candidate.id, JSON.stringify(merged), merged.discoveredAt, merged.approvedAt ?? null],
      );
      return merged;
    });
  },

  async listSourcedProperties(): Promise<readonly StoredSourcedProperty[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: StoredSourcedProperty }>(
      "SELECT data FROM sourced_properties ORDER BY last_seen_at DESC",
    );
    return rows.map((r) => r.data);
  },

  async saveSourcedProperty(entry: StoredSourcedProperty): Promise<StoredSourcedProperty> {
    return transaction(async (client) => {
      // FOR UPDATE on a row that may not exist yet locks nothing, which is fine:
      // the first writer inserts, a concurrent one waits on the unique id.
      const { rows } = await client.query<{ data: StoredSourcedProperty }>(
        "SELECT data FROM sourced_properties WHERE id = $1 FOR UPDATE",
        [entry.id],
      );
      const existing = rows[0]?.data;
      // firstSeenAt and a dismissal survive a rerun; lastSeenAt is refreshed.
      const merged: StoredSourcedProperty = {
        ...entry,
        firstSeenAt: existing?.firstSeenAt ?? entry.firstSeenAt,
        ...(existing?.dismissed !== undefined
          ? { dismissed: existing.dismissed }
          : entry.dismissed !== undefined
            ? { dismissed: entry.dismissed }
            : {}),
      };
      await client.query(
        `INSERT INTO sourced_properties (id, data, last_seen_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, last_seen_at = EXCLUDED.last_seen_at`,
        [merged.id, JSON.stringify(merged), merged.lastSeenAt],
      );
      return merged;
    });
  },

  async listIntakeConversations(): Promise<readonly IntakeConversation[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: IntakeConversation }>(
      "SELECT data FROM intake_conversations ORDER BY updated_at DESC",
    );
    return rows.map((r) => r.data);
  },

  async getIntakeConversation(id: string): Promise<IntakeConversation | undefined> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: IntakeConversation }>(
      "SELECT data FROM intake_conversations WHERE id = $1",
      [id],
    );
    return rows[0]?.data;
  },

  async saveIntakeConversation(conversation: IntakeConversation): Promise<IntakeConversation> {
    await ensureSchema();
    // A whole-record upsert: the caller appends a turn and re-saves. No merge,
    // no FOR UPDATE — each save is the authoritative state of the conversation.
    await getPool().query(
      `INSERT INTO intake_conversations (id, data, status, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE
         SET data = EXCLUDED.data, status = EXCLUDED.status, updated_at = EXCLUDED.updated_at`,
      [conversation.id, JSON.stringify(conversation), conversation.status, conversation.updatedAt],
    );
    return conversation;
  },

  async saveIntakeConversationIfCurrent(
    conversation: IntakeConversation,
    expectedRev: number,
  ): Promise<IntakeConversation | undefined> {
    await ensureSchema();
    // One statement: update only the row whose stored rev still matches. A row
    // that does not exist or has moved on affects no rows, which is the
    // conflict signal. rev lives inside the JSONB record, coalesced to 0 for
    // any conversation written before versioning.
    const { rowCount } = await getPool().query(
      `UPDATE intake_conversations
         SET data = $2, status = $3, updated_at = $4
       WHERE id = $1 AND COALESCE((data->>'rev')::int, 0) = $5`,
      [conversation.id, JSON.stringify(conversation), conversation.status, conversation.updatedAt, expectedRev],
    );
    return rowCount === 1 ? conversation : undefined;
  },

  async listAgentRuns(subjectId?: string): Promise<readonly AgentRunRecord[]> {
    await ensureSchema();
    const { rows } =
      subjectId === undefined
        ? await getPool().query<{ data: AgentRunRecord }>(
            "SELECT data FROM agent_runs ORDER BY started_at DESC",
          )
        : await getPool().query<{ data: AgentRunRecord }>(
            "SELECT data FROM agent_runs WHERE subject_id = $1 ORDER BY started_at DESC",
            [subjectId],
          );
    return rows.map((r) => r.data);
  },

  async getAgentRun(id: string): Promise<AgentRunRecord | undefined> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: AgentRunRecord }>(
      "SELECT data FROM agent_runs WHERE id = $1",
      [id],
    );
    return rows[0]?.data;
  },

  async saveAgentRun(run: AgentRunRecord): Promise<AgentRunRecord> {
    await ensureSchema();
    // A whole-record upsert: the run is re-saved as its state changes. The pure
    // state machine (agentRun.ts) refuses an illegal transition, so a late or
    // duplicate close is a no-op before it ever reaches here.
    await getPool().query(
      `INSERT INTO agent_runs (id, data, subject_id, started_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE
         SET data = EXCLUDED.data, subject_id = EXCLUDED.subject_id, started_at = EXCLUDED.started_at`,
      [run.id, JSON.stringify(run), run.subjectId, run.startedAt],
    );
    return run;
  },

  async listOperatorTasks(): Promise<readonly OperatorTask[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: OperatorTask }>(
      "SELECT data FROM operator_tasks ORDER BY created_at DESC",
    );
    return rows.map((r) => r.data);
  },

  async getOperatorTask(id: string): Promise<OperatorTask | undefined> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: OperatorTask }>(
      "SELECT data FROM operator_tasks WHERE id = $1",
      [id],
    );
    return rows[0]?.data;
  },

  async saveOperatorTask(task: OperatorTask): Promise<OperatorTask> {
    await ensureSchema();
    await getPool().query(
      `INSERT INTO operator_tasks (id, data, status, created_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE
         SET data = EXCLUDED.data, status = EXCLUDED.status, created_at = EXCLUDED.created_at`,
      [task.id, JSON.stringify(task), task.status, task.createdAt],
    );
    return task;
  },

  async saveDealHuntQuery(query: DealHuntQuery): Promise<DealHuntQuery> {
    await ensureSchema();
    await getPool().query(
      `INSERT INTO deal_hunt_queries (id, data, investor_id, confirmed_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE
         SET data = EXCLUDED.data, investor_id = EXCLUDED.investor_id, confirmed_at = EXCLUDED.confirmed_at`,
      [query.id, JSON.stringify(query), query.investorId, query.confirmedAt],
    );
    return query;
  },

  async getDealHuntQuery(id: string): Promise<DealHuntQuery | undefined> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: DealHuntQuery }>(
      "SELECT data FROM deal_hunt_queries WHERE id = $1",
      [id],
    );
    return rows[0]?.data;
  },

  async saveDealHuntRun(run: DealHuntRun): Promise<DealHuntRun> {
    await ensureSchema();
    await getPool().query(
      `INSERT INTO deal_hunt_runs (id, data, investor_id, created_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE
         SET data = EXCLUDED.data, investor_id = EXCLUDED.investor_id, created_at = EXCLUDED.created_at`,
      [run.id, JSON.stringify(run), run.investorId, run.createdAt],
    );
    return run;
  },

  async getDealHuntRun(id: string): Promise<DealHuntRun | undefined> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: DealHuntRun }>(
      "SELECT data FROM deal_hunt_runs WHERE id = $1",
      [id],
    );
    return rows[0]?.data;
  },

  async listDealHuntRuns(investorId: string): Promise<readonly DealHuntRun[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: DealHuntRun }>(
      "SELECT data FROM deal_hunt_runs WHERE investor_id = $1 ORDER BY created_at DESC",
      [investorId],
    );
    return rows.map((r) => r.data);
  },

  async saveDealHuntResult(result: DealHuntResult): Promise<DealHuntResult> {
    await ensureSchema();
    await getPool().query(
      `INSERT INTO deal_hunt_results (id, data, run_id, rank)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE
         SET data = EXCLUDED.data, run_id = EXCLUDED.run_id, rank = EXCLUDED.rank`,
      [result.id, JSON.stringify(result), result.runId, result.rank],
    );
    return result;
  },

  async listDealHuntResults(runId: string): Promise<readonly DealHuntResult[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: DealHuntResult }>(
      "SELECT data FROM deal_hunt_results WHERE run_id = $1 ORDER BY rank",
      [runId],
    );
    return rows.map((r) => r.data);
  },

  async getDealHuntResult(id: string): Promise<DealHuntResult | undefined> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: DealHuntResult }>(
      "SELECT data FROM deal_hunt_results WHERE id = $1",
      [id],
    );
    return rows[0]?.data;
  },

  async saveComparableBundle(bundle: StoredComparableBundle): Promise<StoredComparableBundle> {
    await ensureSchema();
    await getPool().query(
      `INSERT INTO comparable_bundles (id, data, property_id, created_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE
         SET data = EXCLUDED.data, property_id = EXCLUDED.property_id, created_at = EXCLUDED.created_at`,
      [bundle.id, JSON.stringify(bundle), bundle.propertyId, bundle.createdAt],
    );
    return bundle;
  },

  async getComparableBundle(id: string): Promise<StoredComparableBundle | undefined> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: StoredComparableBundle }>(
      "SELECT data FROM comparable_bundles WHERE id = $1",
      [id],
    );
    return rows[0]?.data;
  },

  async savePricePaidSales(sales: readonly PricePaidSale[]): Promise<number> {
    if (sales.length === 0) return 0;
    await ensureSchema();
    // Dedup within the call, last-wins: a single multi-row INSERT ... ON
    // CONFLICT cannot touch the same id twice (Postgres rejects it), and a
    // monthly file can legitimately carry an add then a change for one sale.
    const latest = new Map<string, PricePaidSale>();
    for (const s of sales) latest.set(s.transactionId, s);
    const deduped = [...latest.values()];

    // Chunk so the bound-parameter count stays well under Postgres' 65535 cap
    // (4 params per row → 2000 per chunk).
    const CHUNK = 500;
    let written = 0;
    for (let i = 0; i < deduped.length; i += CHUNK) {
      const chunk = deduped.slice(i, i + CHUNK);
      const values: string[] = [];
      const params: unknown[] = [];
      chunk.forEach((s, j) => {
        const b = j * 4;
        values.push(`($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4})`);
        params.push(
          s.transactionId,
          JSON.stringify(s),
          s.postcode.toUpperCase().replace(/\s+/g, " ").trim(),
          s.soldAt,
        );
      });
      await getPool().query(
        `INSERT INTO price_paid_sales (id, data, postcode, sold_at)
         VALUES ${values.join(", ")}
         ON CONFLICT (id) DO UPDATE
           SET data = EXCLUDED.data, postcode = EXCLUDED.postcode, sold_at = EXCLUDED.sold_at`,
        params,
      );
      written += chunk.length;
    }
    return written;
  },

  async listPricePaidSales(postcode: string): Promise<readonly PricePaidSale[]> {
    await ensureSchema();
    const pc = postcode.toUpperCase().replace(/\s+/g, " ").trim();
    const { rows } = await getPool().query<{ data: PricePaidSale }>(
      "SELECT data FROM price_paid_sales WHERE postcode = $1 ORDER BY sold_at DESC",
      [pc],
    );
    return rows.map((r) => r.data);
  },

  async countPricePaidSales(): Promise<number> {
    await ensureSchema();
    const { rows } = await getPool().query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM price_paid_sales",
    );
    return Number(rows[0]?.count ?? 0);
  },

  async saveBrownfieldSites(records: readonly StoredBrownfieldSite[]): Promise<number> {
    if (records.length === 0) return 0;
    await ensureSchema();
    // Dedup within the call, last-wins: ON CONFLICT cannot touch the same id
    // twice in one statement, and a tiled load can revisit a site on an overlap.
    const latest = new Map<string, StoredBrownfieldSite>();
    for (const r of records) latest.set(r.opportunity.reference, r);
    const deduped = [...latest.values()];

    const CHUNK = 500; // 4 params per row, well under the 65535 cap
    let written = 0;
    for (let i = 0; i < deduped.length; i += CHUNK) {
      const chunk = deduped.slice(i, i + CHUNK);
      const values: string[] = [];
      const params: unknown[] = [];
      chunk.forEach((r, j) => {
        const b = j * 4;
        values.push(`($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4})`);
        params.push(r.opportunity.reference, JSON.stringify(r.opportunity), r.score, brownfieldArea(r.opportunity.postcode));
      });
      await getPool().query(
        `INSERT INTO brownfield_sites (id, data, score, postcode_area)
         VALUES ${values.join(", ")}
         ON CONFLICT (id) DO UPDATE
           SET data = EXCLUDED.data, score = EXCLUDED.score, postcode_area = EXCLUDED.postcode_area`,
        params,
      );
      written += chunk.length;
    }
    return written;
  },

  async listBrownfieldSites(opts: { limit: number; offset?: number; postcodeArea?: string; planningStatuses?: readonly string[] }): Promise<readonly StoredBrownfieldSite[]> {
    await ensureSchema();
    const params: unknown[] = [];
    const clauses: string[] = [];
    const area = opts.postcodeArea?.toUpperCase();
    if (area !== undefined && area !== "") {
      params.push(area);
      clauses.push(`postcode_area = $${params.length}`);
    }
    if (opts.planningStatuses !== undefined && opts.planningStatuses.length > 0) {
      params.push(opts.planningStatuses);
      // planningStatus lives in the opportunity jsonb; filter on it directly.
      clauses.push(`data->>'planningStatus' = ANY($${params.length})`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    params.push(opts.limit);
    const limIdx = params.length;
    params.push(opts.offset ?? 0);
    const offIdx = params.length;
    const { rows } = await getPool().query<{ data: LandOpportunity; score: number }>(
      `SELECT data, score FROM brownfield_sites ${where} ORDER BY score DESC, id ASC LIMIT $${limIdx} OFFSET $${offIdx}`,
      params,
    );
    return rows.map((r) => ({ opportunity: r.data, score: r.score }));
  },

  async countBrownfieldSites(): Promise<number> {
    await ensureSchema();
    const { rows } = await getPool().query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM brownfield_sites",
    );
    return Number(rows[0]?.count ?? 0);
  },

  async deleteBrownfieldSites(references: readonly string[]): Promise<number> {
    if (references.length === 0) return 0;
    await ensureSchema();
    const { rowCount } = await getPool().query(
      "DELETE FROM brownfield_sites WHERE id = ANY($1)",
      [references],
    );
    return rowCount ?? 0;
  },

  async saveLandDisposals(disposals: readonly LandDisposal[]): Promise<number> {
    if (disposals.length === 0) return 0;
    await ensureSchema();
    const latest = new Map<string, LandDisposal>();
    for (const d of disposals) latest.set(d.id, d);
    const deduped = [...latest.values()];

    const CHUNK = 500; // 3 params per row
    let written = 0;
    for (let i = 0; i < deduped.length; i += CHUNK) {
      const chunk = deduped.slice(i, i + CHUNK);
      const values: string[] = [];
      const params: unknown[] = [];
      chunk.forEach((d, j) => {
        const b = j * 3;
        values.push(`($${b + 1}, $${b + 2}, $${b + 3})`);
        params.push(d.id, JSON.stringify(d), d.deadline ?? null);
      });
      await getPool().query(
        `INSERT INTO land_disposals (id, data, deadline)
         VALUES ${values.join(", ")}
         ON CONFLICT (id) DO UPDATE
           SET data = EXCLUDED.data, deadline = EXCLUDED.deadline`,
        params,
      );
      written += chunk.length;
    }
    return written;
  },

  async listLandDisposals(opts: { limit: number; offset?: number }): Promise<readonly LandDisposal[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: LandDisposal }>(
      "SELECT data FROM land_disposals ORDER BY deadline ASC NULLS LAST, id ASC LIMIT $1 OFFSET $2",
      [opts.limit, opts.offset ?? 0],
    );
    return rows.map((r) => r.data);
  },

  async countLandDisposals(): Promise<number> {
    await ensureSchema();
    const { rows } = await getPool().query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM land_disposals",
    );
    return Number(rows[0]?.count ?? 0);
  },

  async savePropertyMerge(record: MergeRecord): Promise<MergeRecord> {
    await ensureSchema();
    await getPool().query(
      `INSERT INTO property_merges (id, data, surviving_property_id, merged_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE
         SET data = EXCLUDED.data, surviving_property_id = EXCLUDED.surviving_property_id, merged_at = EXCLUDED.merged_at`,
      [record.id, JSON.stringify(record), record.survivingPropertyId, record.at],
    );
    return record;
  },

  async listPropertyMerges(): Promise<readonly MergeRecord[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: MergeRecord }>(
      "SELECT data FROM property_merges ORDER BY merged_at DESC",
    );
    return rows.map((r) => r.data);
  },

  async getPropertyMerge(id: string): Promise<MergeRecord | undefined> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: MergeRecord }>(
      "SELECT data FROM property_merges WHERE id = $1",
      [id],
    );
    return rows[0]?.data;
  },

  async saveEvidenceClaim(claim: EvidenceClaim): Promise<EvidenceClaim> {
    await ensureSchema();
    await getPool().query(
      `INSERT INTO evidence_claims (id, data, property_id, observed_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE
         SET data = EXCLUDED.data, property_id = EXCLUDED.property_id, observed_at = EXCLUDED.observed_at`,
      [claim.id, JSON.stringify(claim), claim.propertyId, claim.observedAt],
    );
    return claim;
  },

  async listEvidenceClaims(propertyId: string): Promise<readonly EvidenceClaim[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: EvidenceClaim }>(
      "SELECT data FROM evidence_claims WHERE property_id = $1 ORDER BY observed_at",
      [propertyId],
    );
    return rows.map((r) => r.data);
  },

  async saveDecisionSnapshot(snapshot: DecisionSnapshot): Promise<DecisionSnapshot> {
    await ensureSchema();
    await getPool().query(
      `INSERT INTO decision_snapshots (id, data, subject_id, created_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE
         SET data = EXCLUDED.data, subject_id = EXCLUDED.subject_id, created_at = EXCLUDED.created_at`,
      [snapshot.id, JSON.stringify(snapshot), snapshot.subjectId, snapshot.createdAt],
    );
    return snapshot;
  },

  async getDecisionSnapshot(id: string): Promise<DecisionSnapshot | undefined> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: DecisionSnapshot }>(
      "SELECT data FROM decision_snapshots WHERE id = $1",
      [id],
    );
    return rows[0]?.data;
  },

  async listDecisionSnapshots(subjectId: string): Promise<readonly DecisionSnapshot[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: DecisionSnapshot }>(
      "SELECT data FROM decision_snapshots WHERE subject_id = $1 ORDER BY created_at DESC",
      [subjectId],
    );
    return rows.map((r) => r.data);
  },

  async saveComparisonRun(run: ComparisonRun): Promise<ComparisonRun> {
    await ensureSchema();
    await getPool().query(
      `INSERT INTO comparison_runs (id, data, investor_id, created_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE
         SET data = EXCLUDED.data, investor_id = EXCLUDED.investor_id, created_at = EXCLUDED.created_at`,
      [run.id, JSON.stringify(run), run.investorId, run.createdAt],
    );
    return run;
  },

  async getComparisonRun(id: string): Promise<ComparisonRun | undefined> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: ComparisonRun }>(
      "SELECT data FROM comparison_runs WHERE id = $1",
      [id],
    );
    return rows[0]?.data;
  },

  async listComparisonRuns(investorId: string): Promise<readonly ComparisonRun[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: ComparisonRun }>(
      "SELECT data FROM comparison_runs WHERE investor_id = $1 ORDER BY created_at DESC",
      [investorId],
    );
    return rows.map((r) => r.data);
  },

  async saveWatchCursor(watch: WatchCursor): Promise<WatchCursor> {
    await ensureSchema();
    await getPool().query(
      `INSERT INTO watch_cursors (id, data, owner_id, created_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE
         SET data = EXCLUDED.data, owner_id = EXCLUDED.owner_id, created_at = EXCLUDED.created_at`,
      [watch.id, JSON.stringify(watch), watch.ownerId, watch.createdAt],
    );
    return watch;
  },

  async getWatchCursor(id: string): Promise<WatchCursor | undefined> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: WatchCursor }>(
      "SELECT data FROM watch_cursors WHERE id = $1",
      [id],
    );
    return rows[0]?.data;
  },

  async listWatchCursors(ownerId: string): Promise<readonly WatchCursor[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: WatchCursor }>(
      "SELECT data FROM watch_cursors WHERE owner_id = $1 ORDER BY created_at DESC",
      [ownerId],
    );
    return rows.map((r) => r.data);
  },

  async saveLayoutHypothesis(hypothesis: LayoutHypothesis): Promise<LayoutHypothesis> {
    await ensureSchema();
    await getPool().query(
      `INSERT INTO layout_hypotheses (id, data, property_id, created_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE
         SET data = EXCLUDED.data, property_id = EXCLUDED.property_id, created_at = EXCLUDED.created_at`,
      [hypothesis.id, JSON.stringify(hypothesis), hypothesis.propertyId, hypothesis.createdAt],
    );
    return hypothesis;
  },

  async listLayoutHypotheses(propertyId: string): Promise<readonly LayoutHypothesis[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: LayoutHypothesis }>(
      "SELECT data FROM layout_hypotheses WHERE property_id = $1 ORDER BY created_at DESC",
      [propertyId],
    );
    return rows.map((r) => r.data);
  },

  async saveAuctionLot(lot: StoredAuctionLot): Promise<StoredAuctionLot> {
    await ensureSchema();
    await getPool().query(
      `INSERT INTO auction_lots (id, data, property_id, created_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE
         SET data = EXCLUDED.data, property_id = EXCLUDED.property_id, created_at = EXCLUDED.created_at`,
      [lot.id, JSON.stringify(lot), lot.propertyId, lot.createdAt],
    );
    return lot;
  },

  async listAuctionLots(propertyId: string): Promise<readonly StoredAuctionLot[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: StoredAuctionLot }>(
      "SELECT data FROM auction_lots WHERE property_id = $1 ORDER BY created_at DESC",
      [propertyId],
    );
    return rows.map((r) => r.data);
  },

  async listContactedLeads(): Promise<readonly ContactedLead[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: ContactedLead }>(
      "SELECT data FROM contacted_leads ORDER BY contacted_at DESC",
    );
    return rows.map((r) => r.data);
  },

  async markContactedLead(entry: ContactedLead): Promise<boolean> {
    await ensureSchema();
    // ON CONFLICT DO NOTHING makes the mark idempotent; rowCount is 0 when the
    // key was already present, which is the "already contacted" answer.
    const result = await getPool().query(
      `INSERT INTO contacted_leads (key, data, contacted_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (key) DO NOTHING`,
      [entry.key, JSON.stringify(entry), entry.contactedAt],
    );
    return (result.rowCount ?? 0) > 0;
  },

  async clearContactedLead(key: string): Promise<boolean> {
    await ensureSchema();
    const result = await getPool().query("DELETE FROM contacted_leads WHERE key = $1", [key]);
    return (result.rowCount ?? 0) > 0;
  },

  async listImportedListings(): Promise<readonly StoredImportedListing[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: StoredImportedListing }>(
      "SELECT data FROM imported_listings ORDER BY submitted_at DESC",
    );
    return rows.map((r) => r.data);
  },

  async saveImportedListing(entry: StoredImportedListing): Promise<StoredImportedListing> {
    return transaction(async (client) => {
      const { rows } = await client.query<{ data: StoredImportedListing }>(
        "SELECT data FROM imported_listings WHERE id = $1 FOR UPDATE",
        [entry.id],
      );
      const existing = rows[0]?.data;
      const merged: StoredImportedListing = {
        ...entry,
        submittedAt: existing?.submittedAt ?? entry.submittedAt,
      };
      await client.query(
        `INSERT INTO imported_listings (id, data, submitted_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, submitted_at = EXCLUDED.submitted_at`,
        [merged.id, JSON.stringify(merged), merged.submittedAt],
      );
      return merged;
    });
  },

  async listOutreachMessages(): Promise<readonly OutreachMessage[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: OutreachMessage }>(
      "SELECT data FROM outreach_messages ORDER BY created_at DESC",
    );
    return rows.map((r) => r.data);
  },

  async saveOutreachMessage(message: OutreachMessage): Promise<OutreachMessage> {
    await ensureSchema();
    await getPool().query(
      `INSERT INTO outreach_messages (id, data, created_at) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`,
      [message.id, JSON.stringify(message), message.createdAt],
    );
    return message;
  },

  async listSuppressions(): Promise<readonly Suppression[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ email: string; reason: string; at: Date }>(
      "SELECT email, reason, at FROM suppressions",
    );
    return rows.map((r) => ({ email: r.email, reason: r.reason, at: r.at.toISOString() }));
  },

  async addSuppression(entry: Suppression): Promise<boolean> {
    await ensureSchema();
    const { rowCount } = await getPool().query(
      `INSERT INTO suppressions (email, reason, at) VALUES ($1, $2, $3)
       ON CONFLICT (email) DO NOTHING`,
      [entry.email.trim().toLowerCase(), entry.reason, entry.at],
    );
    return (rowCount ?? 0) > 0;
  },

  async listDealFees(dealId: string): Promise<readonly DealFee[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: DealFee }>(
      "SELECT data FROM deal_fees WHERE deal_id = $1 ORDER BY raised_at DESC",
      [dealId],
    );
    return rows.map((r) => r.data);
  },

  async raiseDealFee(fee: DealFee): Promise<boolean> {
    await ensureSchema();
    // ON CONFLICT DO NOTHING against the partial unique index: the check and
    // the write are one statement, so two simultaneous callers cannot both
    // find the deal unbilled and both invoice it.
    const { rowCount } = await getPool().query(
      `INSERT INTO deal_fees (id, deal_id, fee_key, data, raised_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT DO NOTHING`,
      [fee.id, fee.dealId, fee.feeKey, JSON.stringify(fee), fee.raisedAt],
    );
    return (rowCount ?? 0) > 0;
  },

  async voidDealFee(id: string, at: string, by: string, reason: string): Promise<boolean> {
    await ensureSchema();
    // The timestamp is passed twice rather than reused as $2. Postgres deduces
    // a parameter's type from how it is used, and using one placeholder as both
    // a timestamptz and the text inside jsonb_build_object gives it two
    // answers — "inconsistent types deduced for parameter $2". The file store
    // has no such constraint and passed happily, which is the same trap the
    // ledger's ON CONFLICT hit.
    const { rowCount } = await getPool().query(
      `UPDATE deal_fees
          SET voided_at = $2::timestamptz,
              data = data || jsonb_build_object('voidedAt', $5::text, 'voidedBy', $3::text, 'voidReason', $4::text)
        WHERE id = $1 AND voided_at IS NULL`,
      [id, at, by, reason, at],
    );
    return (rowCount ?? 0) > 0;
  },

  async listRevealsForAccount(accountId: string): Promise<readonly RevealRecord[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: RevealRecord }>(
      "SELECT data FROM reveals WHERE account_id = $1 ORDER BY paid_at DESC",
      [accountId],
    );
    return rows.map((r) => r.data);
  },

  async listRevealsForDeal(dealId: string): Promise<readonly RevealRecord[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: RevealRecord }>(
      "SELECT data FROM reveals WHERE deal_id = $1 ORDER BY paid_at DESC",
      [dealId],
    );
    return rows.map((r) => r.data);
  },

  async recordReveal(record: RevealRecord): Promise<boolean> {
    await ensureSchema();
    // ON CONFLICT against the unique idempotency key: the check and the write
    // are one statement, so a retried confirmation cannot slip between them.
    const { rowCount } = await getPool().query(
      `INSERT INTO reveals (id, deal_id, account_id, idempotency_key, data, paid_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT DO NOTHING`,
      [
        record.id,
        record.dealId,
        record.accountId,
        record.idempotencyKey,
        JSON.stringify(record),
        record.paidAt,
      ],
    );
    return (rowCount ?? 0) > 0;
  },

  async refundReveal(
    id: string,
    at: string,
    trigger: RefundTrigger,
    reason: string,
  ): Promise<boolean> {
    await ensureSchema();
    // The timestamp is passed twice rather than reused as $2, for the same
    // reason as voidDealFee: one placeholder used as both a timestamptz and as
    // text inside jsonb_build_object gives Postgres two answers for its type.
    const { rowCount } = await getPool().query(
      `UPDATE reveals
          SET refunded_at = $2::timestamptz,
              data = data || jsonb_build_object('refundedAt', $5::text, 'refundTrigger', $3::text, 'refundReason', $4::text)
        WHERE id = $1 AND refunded_at IS NULL`,
      [id, at, trigger, reason, at],
    );
    return (rowCount ?? 0) > 0;
  },

  async listPayoutRecipients(): Promise<readonly PayoutRecipient[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: PayoutRecipient }>(
      "SELECT data FROM payout_recipients ORDER BY updated_at DESC",
    );
    return rows.map((r) => r.data);
  },

  async getPayoutRecipient(id: string): Promise<PayoutRecipient | undefined> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: PayoutRecipient }>(
      "SELECT data FROM payout_recipients WHERE id = $1",
      [id],
    );
    return rows[0]?.data;
  },

  async savePayoutRecipient(recipient: PayoutRecipient): Promise<PayoutRecipient> {
    await ensureSchema();
    await getPool().query(
      `INSERT INTO payout_recipients (id, data) VALUES ($1, $2)
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
      [recipient.id, JSON.stringify(recipient)],
    );
    return recipient;
  },

  async listPayouts(): Promise<readonly PayoutRecord[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: PayoutRecord }>(
      "SELECT data FROM payouts ORDER BY created_at DESC",
    );
    return rows.map((r) => r.data);
  },

  async recordPayout(payout: PayoutRecord): Promise<boolean> {
    await ensureSchema();
    // ON CONFLICT against the unique key: the check and the write are one
    // statement, so two callers cannot both find it unpaid and both pay it.
    const { rowCount } = await getPool().query(
      `INSERT INTO payouts (id, recipient_id, idempotency_key, data, created_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT DO NOTHING`,
      [
        payout.id,
        payout.recipientId,
        payout.idempotencyKey,
        JSON.stringify(payout),
        payout.createdAt,
      ],
    );
    return (rowCount ?? 0) > 0;
  },

  async closePayout(
    id: string,
    outcome:
      | { readonly settledAt: string; readonly transferReference: string }
      | { readonly failedAt: string; readonly failureReason: string },
  ): Promise<boolean> {
    await ensureSchema();
    // Timestamps passed twice rather than reused as one placeholder, for the
    // same reason as voidDealFee: Postgres deduces a parameter's type from how
    // it is used, and one placeholder used as both a timestamptz and as text
    // inside jsonb_build_object gives it two answers.
    if ("settledAt" in outcome) {
      const { rowCount } = await getPool().query(
        `UPDATE payouts
            SET settled_at = $2::timestamptz,
                data = data || jsonb_build_object('settledAt', $4::text, 'transferReference', $3::text)
          WHERE id = $1 AND settled_at IS NULL AND failed_at IS NULL`,
        [id, outcome.settledAt, outcome.transferReference, outcome.settledAt],
      );
      return (rowCount ?? 0) > 0;
    }
    const { rowCount } = await getPool().query(
      `UPDATE payouts
          SET failed_at = $2::timestamptz,
              data = data || jsonb_build_object('failedAt', $4::text, 'failureReason', $3::text)
        WHERE id = $1 AND settled_at IS NULL AND failed_at IS NULL`,
      [id, outcome.failedAt, outcome.failureReason, outcome.failedAt],
    );
    return (rowCount ?? 0) > 0;
  },

  async listAgentDecisions(dealId: string): Promise<readonly AgentDecision[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: AgentDecision }>(
      "SELECT data FROM agent_decisions WHERE deal_id = $1 ORDER BY at DESC",
      [dealId],
    );
    return rows.map((r) => r.data);
  },

  async saveAgentDecision(decision: AgentDecision): Promise<AgentDecision> {
    await ensureSchema();
    await getPool().query(
      `INSERT INTO agent_decisions (id, deal_id, agent_id, proposal_key, data, at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`,
      [decision.id, decision.dealId, decision.agentId, decision.proposalKey, JSON.stringify(decision), decision.at],
    );
    return decision;
  },

  async listDataRoomGrants(): Promise<readonly DataRoomGrant[]> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: DataRoomGrant }>(
      "SELECT data FROM data_room_grants ORDER BY expires_at DESC",
    );
    return rows.map((r) => r.data);
  },

  async getDataRoomGrant(token: string): Promise<DataRoomGrant | undefined> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: DataRoomGrant }>(
      "SELECT data FROM data_room_grants WHERE token = $1",
      [token],
    );
    return rows[0]?.data;
  },

  async saveDataRoomGrant(grant: DataRoomGrant): Promise<DataRoomGrant> {
    await ensureSchema();
    await getPool().query(
      `INSERT INTO data_room_grants (token, deal_id, data, expires_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (token) DO UPDATE SET data = EXCLUDED.data`,
      [grant.token, grant.dealId, JSON.stringify(grant), grant.expiresAt],
    );
    return grant;
  },

  async getPendingCharge(id: string): Promise<PendingCharge | undefined> {
    await ensureSchema();
    const { rows } = await getPool().query<{ data: PendingCharge }>(
      "SELECT data FROM pending_charges WHERE id = $1",
      [id],
    );
    return rows[0]?.data;
  },

  async savePendingCharge(charge: PendingCharge): Promise<PendingCharge> {
    await ensureSchema();
    await getPool().query(
      `INSERT INTO pending_charges (id, account_id, data, created_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`,
      [charge.id, charge.accountId, JSON.stringify(charge), charge.createdAt],
    );
    return charge;
  },

  async recordAllowanceUse(input: AllowanceInput): Promise<AllowanceResult> {
    return transaction(async (client) => {
      // Serialise this account's period before counting it.
      //
      // `FOR UPDATE` locks rows that exist, and the rows that matter here are
      // the ones that do not exist yet: with the period empty, ten concurrent
      // requests all locked nothing, all read a count of zero, and all
      // inserted. Against a limit of three, six were granted. An advisory lock
      // is taken on the *key* rather than on rows, so the first transaction in
      // holds it whether or not the period has any entries, and it is released
      // when that transaction ends.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [
        input.accountId,
        input.periodStart,
      ]);

      const { rows } = await client.query<{ idempotency_key: string }>(
        `SELECT idempotency_key FROM ledger_entries
          WHERE account_id = $1 AND kind = 'allowance' AND at >= $2`,
        [input.accountId, input.periodStart],
      );

      const used = rows.length;
      if (rows.some((r) => r.idempotency_key === input.idempotencyKey)) {
        return {
          allowed: true,
          duplicate: true,
          used,
          limit: input.limit,
          reason: "Already counted in this period.",
        };
      }

      if (used >= input.limit) {
        return {
          allowed: false,
          duplicate: false,
          used,
          limit: input.limit,
          reason:
            input.limit === 0
              ? "This plan does not include any."
              : `All ${input.limit} included this period have been used.`,
        };
      }

      await insertEntry(client, {
        id: input.entryId,
        at: input.at,
        accountId: input.accountId,
        kind: "allowance",
        amount: ZERO,
        reference: input.reference,
        idempotencyKey: input.idempotencyKey,
        reason: input.reason,
      });

      return {
        allowed: true,
        duplicate: false,
        used: used + 1,
        limit: input.limit,
        reason: `${used + 1} of ${input.limit} used this period.`,
      };
    });
  },

  async recordNote(input: NoteInput): Promise<boolean> {
    await ensureSchema();
    const { rowCount } = await getPool().query(
      `INSERT INTO ledger_entries
         (id, idempotency_key, account_id, kind, amount, reference, at, reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [
        input.entryId,
        input.idempotencyKey,
        input.accountId,
        input.kind,
        input.amount,
        input.reference ?? null,
        input.at,
        input.reason,
      ],
    );
    return (rowCount ?? 0) > 0;
  },

  async expireLapsedCredits(now: string, entryIdPrefix: string): Promise<number> {
    return transaction(async (client) => {
      const { rows } = await client.query<LotRow>(
        "SELECT * FROM credit_lots WHERE voided_at IS NULL AND remaining > 0 AND expires_at <= $1 FOR UPDATE",
        [now],
      );
      const due = dueForExpiry(rows.map(toLot), new Date(now));
      let index = 0;
      for (const expiry of due) {
        const lot = rows.map(toLot).find((l) => l.id === expiry.lotId);
        if (lot === undefined) continue;
        await client.query("UPDATE credit_lots SET remaining = 0 WHERE id = $1", [lot.id]);
        await insertEntry(client, {
          id: `${entryIdPrefix}-${index}`,
          at: now,
          accountId: lot.accountId,
          kind: "expire",
          amount: money(-expiry.amount),
          lotId: lot.id,
          idempotencyKey: `expire:${lot.id}`,
          reason: `Balance lapsed on ${expiry.expiredAt.slice(0, 10)}.`,
        });
        index += 1;
      }
      return due.length;
    });
  },

  async appendAudit(event: AuditEvent): Promise<AuditEvent> {
    await ensureSchema();
    // ON CONFLICT DO NOTHING rather than an upsert: a replayed write must not
    // be able to rewrite history, only to be ignored.
    await getPool().query(
      `INSERT INTO audit_events (id, at, subject, data) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO NOTHING`,
      [event.id, event.at, event.subject ?? null, JSON.stringify(event)],
    );
    return event;
  },

  async listAudit(
    { limit = 200, subject }: { limit?: number; subject?: string } = {},
  ): Promise<readonly AuditEvent[]> {
    await ensureSchema();
    const { rows } =
      subject === undefined
        ? await getPool().query<{ data: AuditEvent }>(
            "SELECT data FROM audit_events ORDER BY at DESC LIMIT $1",
            [limit],
          )
        : await getPool().query<{ data: AuditEvent }>(
            "SELECT data FROM audit_events WHERE subject = $2 ORDER BY at DESC LIMIT $1",
            [limit, subject],
          );
    return rows.map((r) => r.data);
  },

  async replaceAll(db: Database): Promise<void> {
    await transaction(async (client) => {
      for (const [table, rows] of [
        ["deals", db.deals],
        ["buy_boxes", db.buyBoxes],
        ["funding_boxes", db.fundingBoxes],
      ] as const) {
        await client.query(`DELETE FROM ${table}`);
        for (const row of rows) {
          await client.query(`INSERT INTO ${table} (id, data) VALUES ($1, $2)`, [
            row.id,
            JSON.stringify(row),
          ]);
        }
      }
      // Subscribers, accounts and the audit trail survive a reseed. All three
      // are evidence — of consent, of who had access, and of who looked at
      // what — and a reseed is a development convenience.
      for (const a of db.accounts) {
        await client.query(
          `INSERT INTO accounts (id, email, data) VALUES ($1, $2, $3)
           ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, data = EXCLUDED.data, updated_at = now()`,
          [a.id, a.email, JSON.stringify(a)],
        );
      }
      for (const e of db.auditEvents) {
        await client.query(
          `INSERT INTO audit_events (id, at, subject, data) VALUES ($1, $2, $3, $4)
           ON CONFLICT (id) DO NOTHING`,
          [e.id, e.at, e.subject ?? null, JSON.stringify(e)],
        );
      }
      // View counts survive a reseed for the same reason the audit trail does:
      // they are a record of something that happened, and a reseed is a
      // development convenience. Restored with GREATEST so replaying an older
      // export cannot walk a live counter backwards.
      for (const v of db.blogViews) {
        await client.query(
          `INSERT INTO blog_views (slug, views, last_viewed_at) VALUES ($1, $2, $3)
           ON CONFLICT (slug) DO UPDATE
             SET views = GREATEST(blog_views.views, EXCLUDED.views),
                 last_viewed_at = GREATEST(blog_views.last_viewed_at, EXCLUDED.last_viewed_at)`,
          [v.slug, v.views, v.lastViewedAt],
        );
      }
      for (const s of db.subscribers) {
        await client.query(
          `INSERT INTO subscribers (id, email, data) VALUES ($1, $2, $3)
           ON CONFLICT (email) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
          [s.id, s.email, JSON.stringify(s)],
        );
      }
    });
  },

  async isEmpty(): Promise<boolean> {
    await ensureSchema();
    const { rows } = await getPool().query<{ empty: boolean }>(
      `SELECT NOT EXISTS (
         SELECT 1 FROM deals
         UNION ALL SELECT 1 FROM buy_boxes
         UNION ALL SELECT 1 FROM funding_boxes
       ) AS empty`,
    );
    return rows[0]?.empty ?? true;
  },
};

/** Close the pool. Used by tests and by any script that must exit cleanly. */
export async function closePostgres(): Promise<void> {
  if (pool !== undefined) {
    await pool.end();
    pool = undefined;
    ready = undefined;
  }
}
