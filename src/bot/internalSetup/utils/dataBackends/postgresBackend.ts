// PostgresBackend - central-database guild storage behind the DataBackend
// contract. Owns the connection pool, self-provisioned DDL, the fenced
// ownership transactions (hydrate/flush/retire/restore), catalog reads, and
// the outage state machine. Coalescing, freeze, byte-stringification and
// metrics live in the facade / Working Set, never here.

import { randomUUID } from 'crypto';
import { Client, Pool } from 'pg';
import { guardPoolClients, shortLivedClient } from '../pgClient';
import { jsonProblem } from '../jsonProblem';
import { FLUSH_STATEMENT_BYTES, FLUSH_WIRE_MAX, flushBoundMs, utf8Pieces } from '../storableData';
import { normalizeAddress, pgConfig, pgConfigCause, showAddress, showEntry } from '../../../../utils/databaseAddress';
import { processId } from '../../fleet/processId';
import type { ClientConfig, PoolClient, PoolConfig, QueryConfig, QueryResult } from 'pg';
import {
  checkShape, encodingRefusal, freshPrivilegeRefusal, freshRefusal, gateRefusal, metaGateCause, readFoundList,
  refusalLogLines, relationPrivileges, shapeRefusal, sortDifferences, unversionedRefusal, privilegeDifference,
  freshVersionRefusal, serverRelease, serverVersionRefusal, storeIdRefusal, ScratchBuildFailed, scratchRefusal,
  ddlErrorRetries, schemaDdlRefusal, noStoreRefusal, matchWords, noReaderRefusal, noStepRefusal, tooNewRefusal,
  compareShapes, databaseNotes, listed as listedLines, noBackupRefusal, ownerRefusal, readCatalog, readReference,
  schemaWorkTexts, stepRefusal, tryFailedText,
} from './storeShape';
import type { CatalogRelation, Difference, FoundList, Refusal, ShapeCheck, ShapeMode } from './storeShape';
import { SCHEMA_BACKUP_MAX_AGE_MS, missingSteps, ownRow, parseVersionRow, schemaSpec, versionRowText, type SchemaStep, type VersionRow } from './schemaSteps';
import type { SchemaBackup, SchemaBackupAsker, SchemaBackupRequest, SchemaWork } from '../schemaBackup';
import { lineageOf } from './storeLineage';
import type {
  DataBackend,
  DocKey,
  FenceToken,
  FlushFate,
  FlushOutcome,
  GuildFlushBatch,
  GuildOwner,
  HydrationOutcome,
  LateCommit,
  ReplacedBatch,
  RestoreOutcome,
  RestoreStop,
  RetireOutcome,
} from './backend';

/** 11 was pushed and taken back: the next layout is 12. */
export const SCHEMA_VERSION = 10;
/** The first version of the bot that can read this layout, which the version row names. */
export const SCHEMA_READS_FROM = 10;
export const SCHEMA_STEPS: readonly SchemaStep[] = [];
const PROVISION_VERDICT_POLL_MS = 250;
const PARTITION_COUNT = 32;
const MAX_ROWS_PER_STATEMENT = 200;
const BACKOFF_BASE_MS = 1000;
const BACKOFF_CAP_MS = 30000;
const OUTAGE_ALERT_AFTER_MS = 10000;
const POOL_MAX = 10;
const CONNECT_TIMEOUT_MS = 5000;
const IDLE_TIMEOUT_MS = 30000;
const STATEMENT_TIMEOUT_MS = 30000;
const IDLE_IN_TX_TIMEOUT_MS = 10000;
/**
 * NB13 decision 3: how long the client waits for a COMMIT's or a save check's answer. A flush's server bound can be
 * longer; a COMMIT given up here is settled by resolveFlush, whose FOR SHARE waits until that transaction ended.
 */
export const ANSWER_BOUND_MS = 40_000;
export const KEEPALIVE_DELAY_MS = 30_000;
const BOOTSTRAP_LOCK_POLL_MS = 1000;
const BOOTSTRAP_LOCK_WAIT_MS = 300_000;
const MIN_SERVER_VERSION_NUM = 130000;

export type Sender = { query(text: string, values?: unknown[]): Promise<QueryResult> };

/**
 * The bootstrap lock, held until the client's transaction ends (NB3's migration takes the same one). Polled, so a wait
 * behind other processes' checks is not cut by a timeout of the session; false when the caller stopped while waiting.
 */
export async function takeBootstrapLock(client: Sender, tag: string, stopped: () => boolean, sleep: (ms: number) => Promise<unknown>): Promise<boolean> {
  const started = Date.now();
  let logged = false;
  for (;;) {
    const res = await client.query(`SELECT pg_try_advisory_xact_lock(hashtext('smdb_data_bootstrap')) AS locked`);
    if (res.rows[0]?.locked === true) return true;
    if (stopped()) return false;
    if (Date.now() - started >= BOOTSTRAP_LOCK_WAIT_MS) {
      throw new Error(`the bootstrap lock stayed held for ${BOOTSTRAP_LOCK_WAIT_MS / 1000} s by another bot process's schema check or a data migration`);
    }
    if (!logged) {
      logged = true;
      console.log(`[${tag}] Waiting for the bootstrap lock, held by another bot process's schema check or a data migration`);
    }
    await sleep(BOOTSTRAP_LOCK_POLL_MS);
    if (stopped()) return false;
  }
}

/** The seed rows of provisionDdl: rows, not shape, so neither the scratch copy nor a privilege check needs them. */
export function provisionSeedRows(s: string): string[] {
  return [
    `INSERT INTO ${s}.claim_clock (id, up_ms, ticked_at) VALUES (1, 0, now()) ON CONFLICT (id) DO NOTHING`,
    `INSERT INTO ${s}.reshard (id) VALUES (1) ON CONFLICT (id) DO NOTHING`,
  ];
}

/** The layout's statements without its seed rows: those that make the schema. */
export function provisionSchemaDdl(s: string): string[] {
  const spec = schemaSpec();
  const seeds = new Set(spec.seeds(s));
  return spec.ddl(s).filter(stmt => !seeds.has(stmt));
}

// A change here needs a new SCHEMA_VERSION and a step to it in SCHEMA_STEPS; the boot refuses a stored schema that differs.
/** The schema's 30 statements, rendered for a schema name (smdb_data, or the scratch copy the boot compares with). */
export function provisionDdl(s: string): string[] {
  const [clockSeed, reshardSeed] = provisionSeedRows(s);
  return [
  `CREATE SCHEMA IF NOT EXISTS ${s}`,
  `CREATE TABLE IF NOT EXISTS ${s}.meta (
    key        text PRIMARY KEY,
    value      text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS ${s}.guild_ownership (
    guild_id     text PRIMARY KEY,
    node_id      text NOT NULL,
    shard_id     integer NOT NULL,
    claim        bigint NOT NULL,
    shard_count  integer NOT NULL,
    retired_at   timestamptz,
    updated_at   timestamptz NOT NULL DEFAULT now(),
    last_flush   uuid
  )`,
  `CREATE INDEX IF NOT EXISTS guild_ownership_node_idx ON ${s}.guild_ownership (node_id)`,
  `CREATE INDEX IF NOT EXISTS guild_ownership_claim_idx ON ${s}.guild_ownership (claim)`,
  `CREATE INDEX IF NOT EXISTS guild_ownership_shard_idx ON ${s}.guild_ownership (shard_count, shard_id)`,
  `CREATE SEQUENCE IF NOT EXISTS ${s}.claim_seq`,
  `CREATE TABLE IF NOT EXISTS ${s}.shard_claims (
    shard_count     integer     NOT NULL,
    shard_id        integer     NOT NULL,
    claim           bigint      NOT NULL,
    holder_process  text        NOT NULL,
    holder_node     text        NOT NULL,
    holder_name     text        NOT NULL,
    home_node       text        NOT NULL,
    released        boolean     NOT NULL DEFAULT false,
    reserved        boolean     NOT NULL DEFAULT false,
    taken_at        timestamptz NOT NULL DEFAULT now(),
    renewed_at      timestamptz NOT NULL DEFAULT now(),
    ttl_ms          bigint      NOT NULL,
    expires_up_ms   bigint      NOT NULL,
    extended        boolean     NOT NULL DEFAULT false,
    ready           boolean     NOT NULL DEFAULT false,
    PRIMARY KEY (shard_count, shard_id)
  )`,
  `CREATE TABLE IF NOT EXISTS ${s}.claim_clock (
    id          integer     PRIMARY KEY CHECK (id = 1),
    up_ms       bigint      NOT NULL,
    ticked_at   timestamptz NOT NULL,
    last_gap_ms bigint      NOT NULL DEFAULT 0
  )`,
  clockSeed,
  `CREATE TABLE IF NOT EXISTS ${s}.shard_nodes (
    node_id          text PRIMARY KEY,
    node_name        text        NOT NULL,
    process_id       text        NOT NULL,
    capacity         integer     NOT NULL,
    takeover_seconds integer     NOT NULL,
    fit              boolean     NOT NULL,
    restartable      boolean     NOT NULL,
    returns          boolean     NOT NULL,
    started_at       timestamptz NOT NULL,
    healthy_since    timestamptz,
    seen_at          timestamptz NOT NULL,
    count_setting    integer,
    reshard_overlap  boolean     NOT NULL DEFAULT true,
    memory_room      boolean,
    memory_free_mb   integer,
    memory_use_mb    integer,
    memory_error     text,
    memory_at        timestamptz
  )`,
  `CREATE TABLE IF NOT EXISTS ${s}.reshard (
    id          integer     PRIMARY KEY CHECK (id = 1),
    target      integer,
    target_by   text,
    target_at   timestamptz,
    attempt     uuid,
    from_count  integer,
    to_count    integer,
    method      text        CHECK (method IN ('overlap', 'stop-start')),
    state       text        CHECK (state IN ('standby', 'flipped', 'stopping', 'done', 'cancelled')),
    started_by  text,
    started_at  timestamptz,
    until_at    timestamptz,
    flipped_at  timestamptz,
    ended_at    timestamptz,
    reason      text,
    retry_after timestamptz,
    failures    integer     NOT NULL DEFAULT 0
  )`,
  reshardSeed,
  `CREATE TABLE IF NOT EXISTS ${s}.identify_slots (
    bucket     integer     PRIMARY KEY,
    last_at    timestamptz NOT NULL,
    process_id text        NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ${s}.guild_data (
    guild_id   text NOT NULL,
    module     text NOT NULL,
    filename   text NOT NULL,
    doc        text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (guild_id, module, filename)
  ) PARTITION BY HASH (guild_id)`,
  // Identity columns are rejected on partitioned tables before PG17, so seq
  // takes its default from an explicit sequence instead.
  `CREATE SEQUENCE IF NOT EXISTS ${s}.guild_append_seq`,
  `CREATE TABLE IF NOT EXISTS ${s}.guild_append (
    guild_id   text NOT NULL,
    module     text NOT NULL,
    filename   text NOT NULL,
    seq        bigint NOT NULL DEFAULT nextval('${s}.guild_append_seq'),
    chunk      text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (guild_id, module, filename, seq)
  ) PARTITION BY HASH (guild_id)`,
  `CREATE TABLE IF NOT EXISTS ${s}.guild_data_graveyard (
    guild_id   text NOT NULL,
    module     text NOT NULL,
    filename   text NOT NULL,
    kind       text NOT NULL CHECK (kind IN ('doc','append')),
    doc        text NOT NULL,
    retired_at bigint NOT NULL,
    reason     text NOT NULL,
    used_at    bigint,
    PRIMARY KEY (guild_id, retired_at, module, filename)
  )`,
  `CREATE INDEX IF NOT EXISTS guild_graveyard_ttl_idx ON ${s}.guild_data_graveyard (retired_at)`,
  `CREATE TABLE IF NOT EXISTS ${s}.guild_requests (
    id            uuid        PRIMARY KEY,
    guild_id      text        NOT NULL,
    shard_count   integer     NOT NULL,
    shard_id      integer     NOT NULL,
    for_process   text        NOT NULL,
    op            text        NOT NULL CHECK (op IN ('write','delete','delete-namespace','restore-graveyard',
                                'panel:execute','panel:button','panel:dropdown','panel:modal','command:invoke',
                                'guild:channels','guild:roles','panel:list','panel:live','guild:membership')),
    body          text        NOT NULL,
    requested_by  text        NOT NULL,
    state         text        NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','applying','done','expired')),
    created_at    timestamptz NOT NULL DEFAULT now(),
    claim_by      timestamptz NOT NULL,
    answer_by     timestamptz NOT NULL,
    claim_batch   uuid,
    applier_claim bigint,
    taken_at      timestamptz,
    reply         text,
    done_at       timestamptz
  )`,
  `CREATE INDEX IF NOT EXISTS guild_requests_pending_idx ON ${s}.guild_requests (for_process, created_at) WHERE state = 'pending'`,
  `CREATE INDEX IF NOT EXISTS guild_requests_applying_idx ON ${s}.guild_requests (claim_batch) WHERE state = 'applying'`,
  `CREATE SEQUENCE IF NOT EXISTS ${s}.shared_rev_seq`,
  `CREATE TABLE IF NOT EXISTS ${s}.shared_docs (
    key         text        PRIMARY KEY,
    body        bytea       NOT NULL,
    sha         text        NOT NULL,
    rev         bigint      NOT NULL,
    updated_at  timestamptz NOT NULL DEFAULT now(),
    updated_by  text        NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ${s}.shared_lines (
    key         text        NOT NULL,
    id          uuid        PRIMARY KEY,
    seq         bigint      NOT NULL DEFAULT nextval('${s}.shared_rev_seq'),
    line        bytea       NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS shared_lines_key_seq ON ${s}.shared_lines (key, seq)`,
  `CREATE TABLE IF NOT EXISTS ${s}.shared_modules (
    module      text        PRIMARY KEY,
    sha         text        NOT NULL,
    rev         bigint      NOT NULL,
    version     text,
    file_count  integer     NOT NULL,
    bytes       bigint      NOT NULL,
    updated_at  timestamptz NOT NULL DEFAULT now(),
    updated_by  text        NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ${s}.shared_module_files (
    module      text        NOT NULL,
    rel         text        NOT NULL,
    bytes       bytea       NOT NULL,
    mode        integer     NOT NULL,
    PRIMARY KEY (module, rel)
  )`,
  `CREATE TABLE IF NOT EXISTS ${s}.shared_module_status (
    module      text        NOT NULL,
    node_id     text        NOT NULL,
    node_name   text        NOT NULL,
    sha         text        NOT NULL,
    state       text        NOT NULL CHECK (state IN ('applied', 'failed')),
    error       text,
    at          timestamptz NOT NULL DEFAULT now(),
    process_id  text        NOT NULL,
    seq         bigint      NOT NULL,
    PRIMARY KEY (module, node_id)
  )`,
  `CREATE TABLE IF NOT EXISTS ${s}.shared_ops (
    id  uuid        PRIMARY KEY,
    at  timestamptz NOT NULL DEFAULT now()
  )`,
  ];
}

/** The 64 partition statements of guild_data and guild_append, p00 to p31. */
export function partitionDdl(s: string, ifNotExists: boolean): string[] {
  const create = ifNotExists ? 'CREATE TABLE IF NOT EXISTS' : 'CREATE TABLE';
  const out: string[] = [];
  for (let i = 0; i < PARTITION_COUNT; i++) {
    const suffix = `p${String(i).padStart(2, '0')}`;
    out.push(`${create} ${s}.guild_data_${suffix} PARTITION OF ${s}.guild_data FOR VALUES WITH (MODULUS ${PARTITION_COUNT}, REMAINDER ${i})`);
    out.push(`${create} ${s}.guild_append_${suffix} PARTITION OF ${s}.guild_append FOR VALUES WITH (MODULUS ${PARTITION_COUNT}, REMAINDER ${i})`);
  }
  return out;
}

/**
 * Provisions a new store on a client inside its open transaction and answers its store id. The caller holds the
 * bootstrap advisory lock as a transaction lock; CREATE SCHEMA has no IF NOT EXISTS here, so a schema made since the
 * caller looked fails the transaction (42P06).
 */
export async function provisionStoreInTransaction(client: { query(text: string, params?: unknown[]): Promise<unknown> }): Promise<string> {
  await client.query('CREATE SCHEMA smdb_data');
  const spec = schemaSpec();
  for (const stmt of spec.ddl('smdb_data').slice(1)) await client.query(stmt);
  for (const stmt of spec.partitions('smdb_data', false)) await client.query(stmt);
  await client.query(`INSERT INTO smdb_data.meta (key, value) VALUES ('schema_version', $1)`, [versionRowText(ownRow())]);
  const storeId = randomUUID();
  await client.query(`INSERT INTO smdb_data.meta (key, value) VALUES ('store_id', $1)`, [JSON.stringify(storeId)]);
  return storeId;
}

// NB4 decision 8: a stamp lands only while the shard's claim row holds this claim for this process, unreleased. One
// upsert, so a new holder's stamp waits for an old holder's uncommitted insert and then checks the committed row. A
// guild served again after a retire is listed again.
const SHARD_CLAIM_HELD = `EXISTS (SELECT 1 FROM smdb_data.shard_claims c
   WHERE c.shard_count = $5 AND c.shard_id = $3 AND c.claim = $4 AND c.holder_process = $6 AND NOT c.released)`;

export const FENCED_OWNERSHIP_UPSERT = `
  INSERT INTO smdb_data.guild_ownership AS o (guild_id, node_id, shard_id, claim, shard_count)
  SELECT $1::text, $2::text, $3::int, $4::bigint, $5::int
   WHERE ${SHARD_CLAIM_HELD}
  ON CONFLICT (guild_id) DO UPDATE
     SET node_id = EXCLUDED.node_id, shard_id = EXCLUDED.shard_id, claim = EXCLUDED.claim,
         shard_count = EXCLUDED.shard_count, retired_at = NULL, updated_at = now()
   WHERE o.claim <= EXCLUDED.claim`;

/** The flush's own fence: FENCED_OWNERSHIP_UPSERT that also writes the batch's id as the guild's last flush. */
export const FENCED_FLUSH_UPSERT = `
  INSERT INTO smdb_data.guild_ownership AS o (guild_id, node_id, shard_id, claim, shard_count, last_flush)
  SELECT $1::text, $2::text, $3::int, $4::bigint, $5::int, $7::uuid
   WHERE ${SHARD_CLAIM_HELD}
  ON CONFLICT (guild_id) DO UPDATE
     SET node_id = EXCLUDED.node_id, shard_id = EXCLUDED.shard_id, claim = EXCLUDED.claim,
         shard_count = EXCLUDED.shard_count, retired_at = NULL, updated_at = now(), last_flush = EXCLUDED.last_flush
   WHERE o.claim <= EXCLUDED.claim`;

const FLUSH_MARK_SELECT = `SELECT claim, last_flush, node_id FROM smdb_data.guild_ownership WHERE guild_id = $1 FOR SHARE`;

// No claims test: the insert must wait on a concurrent insert of the key, and the check's rollback removes its row.
const CHECK_OWNERSHIP_INSERT = `INSERT INTO smdb_data.guild_ownership (guild_id, node_id, shard_id, claim, shard_count)
  VALUES ($1::text, $2::text, $3::int, $4::bigint, $5::int) ON CONFLICT (guild_id) DO NOTHING`;

const OWNER_SELECT = `SELECT node_id, claim FROM smdb_data.guild_ownership WHERE guild_id = $1`;

export const OWNERSHIP_RECLAIM = `
  UPDATE smdb_data.guild_ownership
     SET shard_id = $3::int, claim = $4::bigint, shard_count = $5::int, updated_at = now()
   WHERE guild_id = $1::text AND node_id = $2::text AND claim <= $4::bigint AND ${SHARD_CLAIM_HELD}`;

const OWNERSHIP_RECLAIM_INSERT = `
  INSERT INTO smdb_data.guild_ownership (guild_id, node_id, shard_id, claim, shard_count)
  SELECT $1::text, $2::text, $3::int, $4::bigint, $5::int
   WHERE ${SHARD_CLAIM_HELD}
  ON CONFLICT (guild_id) DO NOTHING`;

/** Decision 9: the shard part of a refusal line, worded by the claim row's state. */
export function describeShardRow(shardId: number, shardCount: number, row: { claim: number; holder_name: string; released: boolean; reserved: boolean } | undefined): string {
  if (!row) return `shard ${shardId} of ${shardCount} has no claim row`;
  if (!row.released) return `shard ${shardId} of ${shardCount} is held by claim ${row.claim} (${row.holder_name})`;
  if (row.reserved) return `shard ${shardId} of ${shardCount} is reserved by claim ${row.claim} (${row.holder_name}) for its restart`;
  return `shard ${shardId} of ${shardCount} was released by claim ${row.claim} (kept for ${row.holder_name})`;
}

/** A claim the database can hold and a fence can compare: a positive safe integer. */
function usableClaim(claim: unknown): claim is number {
  return typeof claim === 'number' && Number.isSafeInteger(claim) && claim > 0;
}

/**
 * How provisioning ended: the schema is one this bot can use, the version row is no version (found), the store was
 * refused for its version, its shape, the role's privileges or the database's encoding (the reason and fix line the
 * boot shows), or the backend stopped.
 */
export type ProvisionVerdict = { state: 'provisioned' } | { state: 'mismatch'; found: string } | { state: 'shape'; reason: string; fix: string } | { state: 'stopped' };

export type MismatchCause = 'version' | 'shape' | 'privileges' | 'encoding' | 'server' | 'identity' | 'nostore' | 'scratch' | 'provision';

/** What a refused check does after its ROLLBACK, on the same connection, outside any transaction. */
type Latch = (client: Sender) => void | Promise<void>;

type AlertEvent = 'outage' | 'recovered' | 'deposed';
const ASK_DATABASE_TIMEOUT_MS = 5_000;

/** An error as the held log names it: its SQLSTATE when it has one, then its message. */
export function describeFailure(error: unknown): { detail: string; code?: string } {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  const message = error instanceof Error ? error.message : String(error);
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? { detail: `SQLSTATE ${code}: ${message}`, code } : { detail: message };
}

/**
 * Whether a failed COMMIT may have landed: no SQLSTATE answered it, or the answer ended the session. The severity word
 * is localized by the server's lc_messages, so the code's class counts too: 57 (operator intervention), 08 (connection
 * exception) and XX (internal error). Counting an answered failure here costs one check; missing an unanswered one
 * sends its batch twice.
 */
export function commitMayHaveLanded(error: unknown): boolean {
  const { code, severity } = (error && typeof error === 'object' ? error : {}) as { code?: unknown; severity?: unknown };
  if (typeof code !== 'string' || !/^[0-9A-Z]{5}$/.test(code)) return true;
  return severity === 'FATAL' || severity === 'PANIC' || /^(57|08|XX)/.test(code);
}

/** The database refused the login itself (SQLSTATE 28000, a role blocked from logging in); 28P01, a wrong password, is not this. */
export function isLoginRefused(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current && typeof current === 'object'; depth++) {
    if ((current as { code?: unknown }).code === '28000') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
type AlertListener = (event: AlertEvent, detail: string) => void;

/** The host's monotonic clock (process.hrtime), which a wall-clock step does not move. */
export function monoNow(): bigint {
  return process.hrtime.bigint();
}

export function deadlineIn(ms: number): bigint {
  return monoNow() + BigInt(Math.round(ms)) * 1_000_000n;
}

/** Milliseconds left to a deadline read on monoNow; negative once it passed. */
export function msLeft(deadline: bigint): number {
  return Number(deadline - monoNow()) / 1e6;
}

const STATEMENT_FLOOR_MS = 1000;
const COMMIT_FLOOR_MS = 2000;
// pg's own error for a statement that outlived its query_timeout.
const QUERY_TIMEOUT_MESSAGE = 'Query read timeout';
// pg-pool's error for a request queued while every client of the pool is busy.
const POOL_FULL_MESSAGE = 'timeout exceeded when trying to connect';
const DID_NOT_ANSWER = 'the database did not answer';

class OutOfTime extends Error {}

type TxFailure = { kind: 'timeout' } | { kind: 'connection'; detail: string } | { kind: 'answered'; detail: string; code: string };

/** How the outage line names an error: a server error on a live session by its SQLSTATE, even in a connection class. */
function outageLine(error: unknown): string {
  if (error instanceof Error && error.message === QUERY_TIMEOUT_MESSAGE) return '[PostgresBackend] Database did not answer in time; entering outage:';
  const severity = error && typeof error === 'object' ? (error as { severity?: unknown }).severity : undefined;
  const code = describeFailure(error).code;
  const sessionLost = severity === 'FATAL' || severity === 'PANIC' || (!!code && /^(08|57P0[123])/.test(code));
  if (typeof severity === 'string' && code && !sessionLost) return `[PostgresBackend] Database operation failed (SQLSTATE ${code}); entering outage:`;
  return '[PostgresBackend] Database connection failed; entering outage:';
}

/**
 * Where an error came from: the call's own timeout, no answer (no server error, a FATAL or PANIC that ended the session,
 * class 08, or class 53, 58 or XX under a severity other than ERROR, which a FATAL or PANIC carries when
 * the server localizes it), or an answer. Only a server error (pg's DatabaseError, which carries a severity) has a
 * SQLSTATE; a socket errno such as EPIPE has the same shape and is no answer.
 */
function classifyFailure(error: unknown): TxFailure {
  if (error instanceof Error && error.message === QUERY_TIMEOUT_MESSAGE) return { kind: 'timeout' };
  const fromServer = !!error && typeof error === 'object' && typeof (error as { severity?: unknown }).severity === 'string';
  if (!fromServer) return { kind: 'connection', detail: error instanceof Error ? error.message : String(error) };
  const described = describeFailure(error);
  const code = described.code;
  const severity = (error as { severity: string }).severity;
  const sessionEnded = severity === 'FATAL' || severity === 'PANIC';
  const english = severity === 'ERROR' || sessionEnded;
  const lostSession = sessionEnded || (!english && !!code && /^(53|58|XX)/.test(code));
  if (code && !lostSession && !/^08/.test(code) && code !== '57P01' && code !== '57P02' && code !== '57P03') {
    return { kind: 'answered', detail: described.detail, code };
  }
  return { kind: 'connection', detail: described.detail };
}

/**
 * NB5 D8 and G2: a retire's or a restore's COMMIT error shows that the transaction rolled back only when the database
 * answered it, NB13's test does not read it as landed, and its class is not 53.
 */
export function commitRolledBack(error: unknown): boolean {
  if (classifyFailure(error).kind !== 'answered' || commitMayHaveLanded(error)) return false;
  return !/^53/.test(describeFailure(error).code ?? '');
}

const CERT_CODE = /^(CERT_|ERR_TLS_CERT|DEPTH_ZERO_SELF_SIGNED_CERT$|SELF_SIGNED_CERT_IN_CHAIN$|UNABLE_TO_(GET_ISSUER_CERT|VERIFY_LEAF_SIGNATURE|DECRYPT_CERT_SIGNATURE))/;
/**
 * NB5 decision 13: the hold's entry cause for a failure that starts it, null for one that does not. A failure is no
 * answer as classifyFailure reads it (no SQLSTATE, a session the server ended, class 08, a client timeout); an answer,
 * pg-pool's full-pool error and a FATAL that refused a new client at its login (atLogin) start nothing.
 */
function holdCause(error: unknown, atLogin = false): string | null {
  const { code, severity, message } = (isObject(error) ? error : {}) as { code?: unknown; severity?: unknown; message?: unknown };
  const sqlstate = typeof code === 'string' ? code : undefined;
  if (sqlstate && CERT_CODE.test(sqlstate)) return `the database's certificate was refused (${sqlstate})`;
  if (sqlstate === '28000') return 'the database refused the login (SQLSTATE 28000)';
  if (message === POOL_FULL_MESSAGE || classifyFailure(error).kind === 'answered') return null;
  if (atLogin && typeof severity === 'string' && sqlstate && !/^(08|57P0[123])/.test(sqlstate)) return null;
  if (sqlstate === '57P01' || sqlstate === '57P02') return `the database ended this process's sessions (SQLSTATE ${sqlstate})`;
  if (sqlstate === '57P03') return 'the database is not accepting connections yet (SQLSTATE 57P03)';
  return DID_NOT_ANSWER;
}

/** NB5 decision 13: whether a failure is an observation that the chosen database did not answer. */
export function isSilence(error: unknown): boolean {
  return holdCause(error) !== null;
}

/** NB5 decision 11: what made this process stop writing to its database. */
export type LatchCause =
  | { kind: 'replaced'; machine: string; generation: number }
  | { kind: 'tie'; generation: number; machines?: string[] }
  | { kind: 'behind-notice'; machine: string; generation: number; machines?: string[] }
  | { kind: 'unknown-store'; other: string; generation: number; standing: Standing };

/** How a database at a higher generation answered: accepting writes, a live copy (in recovery) or read-only. */
export type Standing = 'writable' | 'live copy' | 'read-only';

const standingAt = (other: string, standing: Standing, generation: number) =>
  standing === 'writable' ? `${other} accepts writes at generation ${generation}` : `${other} is ${standing === 'live copy' ? 'a live copy' : 'read-only'} at generation ${generation}`;

const listed = (names: string[]) => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

/** NB5 decision 11's `<why>` for a latch of the database at this address. */
export function latchWords(cause: LatchCause, address: string): string {
  if ((cause.kind === 'tie' || cause.kind === 'behind-notice') && cause.machines && cause.machines.length >= 2) {
    return `can't confirm that ${address} is still the main (${cause.machines.length} machines announced generation ${cause.generation}: ${listed(cause.machines)})`;
  }
  switch (cause.kind) {
    case 'replaced': return `${address} was replaced by ${cause.machine} (generation ${cause.generation})`;
    case 'tie': return `can't confirm that ${address} is still the main (another database accepted writes at generation ${cause.generation})`;
    case 'behind-notice': return `can't confirm that ${address} is still the main (generation ${cause.generation} was announced for ${cause.machine})`;
    case 'unknown-store': return `can't confirm that ${address} is still the main (${standingAt(cause.other, cause.standing, cause.generation)}, and the store this machine records is unknown)`;
  }
}

/** The backend's own state refused a statement before it was sent: latched (its `<why>`) or held (`holdWords()`). */
class OwnStateRefusal extends Error {
  constructor(readonly phase: 'latched' | 'held', readonly detail: string) {
    super(detail);
    this.name = 'OwnStateRefusal';
  }
}

/** The detail an operation answers for a refusal: the latch's adds that this process does not write there. */
function operationDetail(refusal: OwnStateRefusal): string {
  return refusal.phase === 'latched' ? `${refusal.detail}; this process does not write to it` : refusal.detail;
}

/** NB6 D5: shared transactions and module fetch reads on the wire at once, each also holding a place of the flush gate. */
const SHARED_PLACES = 4;
/** NB6 D6: the server bound of a landing check's BEGIN, lock and SELECT, which share one ANSWER_BOUND_MS deadline. */
export const CHECK_STATEMENT_MS = 30_000;
/** NB6 C4: a module fetch read's client bound over its server bound. */
const READ_CLIENT_MARGIN_MS = 10_000;
/** A DataRow's framing on the wire for three columns: type, length and count (7 bytes) plus 4 per column. */
export const HYDRATE_ROW_OVERHEAD_BYTES = 19;
/** The bytes a hydrate's reads (documents and append keys) carry, which size their statement_timeout as a flush's (NB20). */
export const HYDRATE_BYTES_SQL = `SELECT ((SELECT coalesce(sum(octet_length(module) + octet_length(filename) + octet_length(doc) + ${HYDRATE_ROW_OVERHEAD_BYTES}), 0) FROM smdb_data.guild_data WHERE guild_id = $1) + (SELECT coalesce(sum(octet_length(module) + octet_length(filename) + ${HYDRATE_ROW_OVERHEAD_BYTES}), 0) FROM (SELECT DISTINCT module, filename FROM smdb_data.guild_append WHERE guild_id = $1) AS k))::text AS bytes`;

/** NB6 C4 and D6: one statement of a shared transaction. */
export interface SharedStatement<S = unknown> {
  text: string;
  values: unknown[];
  /**
   * Called synchronously with the statement's answer: the statements it answers are sent next, and a stop ends the
   * transaction with ROLLBACK.
   */
  next?: (res: QueryResult) => SharedStatement<S>[] | { stop: S } | void;
}

export interface SharedTxSpec<S = unknown> {
  /** D6: the lock and the landing SELECT for an op holding unknown ids, sent after BEGIN under one 40 s deadline; null for none. */
  check: SharedStatement[] | null;
  /** Built synchronously: before BEGIN with null when check is null, else with the check's answers. 'landed' rolls back. */
  statements(checkRows: QueryResult[] | null): SharedStatement<S>[] | 'landed' | { stop: S };
  /** Called as COMMIT goes out (the op's COMMIT is on the wire from then). */
  onCommitSent?: () => void;
  /**
   * D6: publishModule's and unpublishModule's landing check, run at once on a new client when COMMIT's answer is lost,
   * while this transaction still holds its places.
   */
  checkAtOnce?: SharedStatement[];
}

/** A 57014: the statement's size, how long it ran and the server bound it ran under. */
export interface SharedTimeout {
  bytes: number;
  elapsedMs: number;
  boundMs: number;
  atBound: boolean;
}

export type SharedFailure = { detail: string; code?: string; timeout?: SharedTimeout };

export type SharedTxOutcome<S = unknown> =
  | { kind: 'committed'; results: QueryResult[] }
  /** The check found an earlier attempt: rolled back. */
  | { kind: 'landed' }
  | { kind: 'stopped'; value: S }
  /** C6: this backend's own state refused it before COMMIT was sent; nothing was committed. */
  | { kind: 'refused'; phase: 'latched' | 'held'; detail: string }
  /** Nothing was committed: the connect, the check (no answer), a statement, or the statements' build failed. */
  | ({ kind: 'failed'; step: 'connect' | 'check' | 'statements' | 'build' } & SharedFailure)
  /**
   * COMMIT was sent and its answer was lost, or came after the latch rose. checked: the at-once check's answers, null
   * when it got none; absent without checkAtOnce.
   */
  | { kind: 'unknown'; detail?: string; code?: string; landedOn?: string; checked?: QueryResult[] | null };

export type SharedReadOutcome =
  | { kind: 'read'; rows: any[] }
  | { kind: 'refused'; phase: 'latched' | 'held'; detail: string }
  | ({ kind: 'failed'; step: 'connect' | 'statements' } & SharedFailure);

/** Client timeouts of statements whose caller's own deadline was at most their answer bound (I5 case (a)). */
const deadlineCuts = new WeakSet<object>();

const isObject = (value: unknown): value is object => !!value && typeof value === 'object';

/**
 * NB5 I1: a client checked out of the data pool. The latch cuts every lease whose COMMIT was not let through; a
 * statement that was refused or got no answer spoils the lease, which then sends nothing more and is destroyed.
 */
class DataLease {
  commitPassed = false;
  cut = false;
  spoiled = false;
  spoiledBy: unknown = undefined;

  constructor(readonly client: PoolClient, readonly epoch: number, readonly entry: string, readonly move: boolean) {}
}

/**
 * NB5 decision 9's chooser as the backend sees it: the boot wait chooses the entry, and the watch probes it while the
 * backend is held and confirms through `noteEntryAnswered`, `noteConfirmingCause` and `confirmHold`.
 */
export interface DatabaseChooser {
  /** The entry chosen already, or null while the boot wait runs. */
  chosen(): string | null;
  /** Resolves once a pass chose an entry; null when the chooser stopped first. */
  awaitChoice(): Promise<string | null>;
  /** What askDatabase answers before the choice: 'refused' after a pass in which every address refused the login. */
  lastPassLogin(): 'refused' | 'unreachable';
  /** The backend entered its hold under this epoch. */
  holdStarted(backend: PostgresBackend, epoch: number): void;
  /** A drain waits on the hold: the next attempt starts without the wait before it. */
  confirmNow(): void;
  stop(): void;
}

export type MoveRefusal = string | { reason: string; details: string[] };

/** The steps of a move that other layers own (decision 12): (a)'s check, (c) and (d), (e) and (f)'s report. */
export interface MoveSteps {
  /** (a): null when the target may be written, else the reason it may not, with the differences a refusal lists. */
  checkTarget(entry: string): Promise<MoveRefusal | null>;
  /** The exit drain began: a check that ends after it starts no (b) (NB5F decision 4). */
  exitBegan?(): boolean;
  /** (c) and (d): the renewal and the re-take on the claims pool (b) built; false ends this attempt. */
  claims(entry: string): Promise<boolean>;
  /** (e): the retires sent before the latch, settled against the target; false ends this attempt. */
  settleRetires(epoch: number, entry: string): Promise<boolean>;
  /** (f): the new entry is in use. */
  moved(entry: string): void;
  /** An attempt that passed (c) and (d) ended before (f). */
  attemptEnded?(): void;
}

/**
 * One client's statements bounded by a deadline (none when null): each carries the smaller of the answer bound and the
 * time left as its query_timeout; a forward statement is not sent below its floor; after an error nothing more is sent
 * and the client is destroyed.
 */
class BoundedClient {
  destroy = false;

  constructor(
    readonly lease: DataLease,
    private readonly deadline: bigint | null,
    private readonly sendOn: (lease: DataLease, text: string, values: unknown[], boundMs: number | null, callerMs?: number, onPass?: () => void) => Promise<QueryResult>,
  ) {}

  left(): number {
    return this.deadline === null ? Infinity : msLeft(this.deadline);
  }

  async send(text: string, values: unknown[] = [], floorMs = STATEMENT_FLOOR_MS, onPass?: () => void): Promise<QueryResult> {
    const left = this.left();
    if (left < floorMs) throw new OutOfTime();
    try {
      return await this.sendOn(this.lease, text, values, ANSWER_BOUND_MS, left, onPass);
    } catch (error) {
      this.destroy = true;
      throw error;
    }
  }

  /** A closing statement (a ROLLBACK, the owner read), sent only with the statement floor left; null when skipped or failed. */
  async close(text: string, values: unknown[] = []): Promise<QueryResult | null> {
    const left = this.left();
    if (this.destroy || left < STATEMENT_FLOOR_MS) {
      this.destroy = true;
      return null;
    }
    try {
      return await this.sendOn(this.lease, text, values, ANSWER_BOUND_MS, left);
    } catch {
      this.destroy = true;
      return null;
    }
  }
}

const LIVE_CHECK = `SELECT EXISTS (SELECT 1 FROM smdb_data.guild_data WHERE guild_id = $1) OR EXISTS (SELECT 1 FROM smdb_data.guild_append WHERE guild_id = $1) AS present`;

/**
 * Tells a later version, before it changes the database, that this machine's bot can read a changed one. A build that
 * knows no such row leaves it, so the row names its process, and the proof is that this process served here last.
 */
const READER_KEY_PREFIX = 'schema_reader:';
/** The row, and the process whose heartbeat stands for this machine: every build writes that at its renewals. */
const READER_READ = `SELECT (SELECT value FROM ONLY smdb_data.meta WHERE key = $1) AS reader,
  (SELECT process_id FROM ONLY smdb_data.shard_nodes WHERE node_id = $2) AS served`;
const READER_UPSERT = `INSERT INTO smdb_data.meta AS m (key, value) VALUES ($1, $2)
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now() WHERE m.value <> EXCLUDED.value`;

const STORE_ID_INSERT = `INSERT INTO smdb_data.meta (key, value) VALUES ('store_id', $1) ON CONFLICT (key) DO NOTHING`;

/**
 * NB14 decision 6 and C4: a new batch of a guild is named by the later of the database's clock and the guild's newest
 * batch plus 1, over the guild's graveyard rows, so it is above every batch of the guild and shards on two machines
 * share one clock.
 */
export const NEW_BATCH_AT = `greatest((extract(epoch FROM clock_timestamp()) * 1000)::bigint, coalesce(max(retired_at), 0) + 1)`;

/**
 * NB14 decision 5: the guild's live rows into one new batch, in one statement whose inserts read only the rows its
 * DELETEs removed, so the batch holds exactly the rows taken out. $2 is the batch's reason.
 */
const MOVE_OUT_SQL = `WITH r AS (
    SELECT ${NEW_BATCH_AT} AS at
      FROM smdb_data.guild_data_graveyard WHERE guild_id = $1),
  gd AS (DELETE FROM smdb_data.guild_data WHERE guild_id = $1 RETURNING module, filename, doc),
  ga AS (DELETE FROM smdb_data.guild_append WHERE guild_id = $1 RETURNING module, filename, seq, chunk),
  id AS (INSERT INTO smdb_data.guild_data_graveyard (guild_id, module, filename, kind, doc, retired_at, reason)
         SELECT $1, module, filename, 'doc', doc, r.at, $2 FROM gd, r RETURNING 1),
  ia AS (INSERT INTO smdb_data.guild_data_graveyard (guild_id, module, filename, kind, doc, retired_at, reason)
         SELECT $1, module, filename, 'append', string_agg(chunk, '' ORDER BY seq), r.at, $2
           FROM ga, r GROUP BY module, filename, r.at RETURNING 1)
  SELECT (SELECT at FROM r) AS at, (SELECT count(*) FROM gd) AS docs,
         (SELECT count(*) FROM (SELECT DISTINCT module, filename FROM ga) s) AS streams,
         (SELECT count(*) FROM id) + (SELECT count(*) FROM ia) AS put`;

/**
 * NB14 decisions 5 and 19: batch $2 copied into the live tables and kept, its rows stamped with the restore's
 * statement time in the same statement.
 */
const COPY_IN_SQL = `WITH src AS (
    UPDATE smdb_data.guild_data_graveyard
       SET used_at = (extract(epoch FROM statement_timestamp()) * 1000)::bigint
     WHERE guild_id = $1 AND retired_at = $2
     RETURNING module, filename, kind, doc, reason, used_at),
  d AS (INSERT INTO smdb_data.guild_data (guild_id, module, filename, doc)
        SELECT $1, module, filename, doc FROM src WHERE kind = 'doc' RETURNING 1),
  a AS (INSERT INTO smdb_data.guild_append (guild_id, module, filename, chunk)
        SELECT $1, module, filename, doc FROM src WHERE kind = 'append' RETURNING 1)
  SELECT (SELECT count(*) FROM src) AS taken, (SELECT count(*) FROM d) + (SELECT count(*) FROM a) AS put,
         (SELECT min(reason) FROM src) AS reason, (SELECT max(used_at) FROM src) AS used_at`;

/** NB14 decision 19: restores share this lock and the sweep tries it exclusive, so neither touches a batch the other is in. */
const GRAVEYARD_LOCK_SHARED = `SELECT pg_advisory_xact_lock_shared(hashtext('smdb_data_graveyard'))`;
const GRAVEYARD_LOCK_TRY = `SELECT pg_try_advisory_xact_lock(hashtext('smdb_data_graveyard')) AS locked`;

/** A batch goes once both its delete and its newest restore are older than $1 ms on the database's clock. */
const SWEEP_SQL = `DELETE FROM smdb_data.guild_data_graveyard
  WHERE retired_at < (extract(epoch FROM statement_timestamp()) * 1000)::bigint - $1
    AND (used_at IS NULL OR used_at < (extract(epoch FROM statement_timestamp()) * 1000)::bigint - $1)`;
const SWEEP_STEP_MS = 5000;

// Decision 12 (e) and J2: whether a retire's batch is on the target, as one row.
const BATCH_PRESENT = `SELECT EXISTS (SELECT 1 FROM smdb_data.guild_data_graveyard WHERE guild_id = $1 AND retired_at = $2) AS present`;

/**
 * What NB16's check of a store found, before anything is written: a refusal, a version row this bot can't read, an older
 * version (creates: whether role may make tables in smdb_data), no relations, or a match (newer: the version of a later layout that this bot can read).
 */
export type StoreVerdict =
  | { kind: 'refused'; cause: 'server' | 'encoding' | 'privileges' | 'shape' | 'scratch'; refusal: Refusal; found?: string }
  | { kind: 'version'; found: string }
  | { kind: 'older'; v: number; role: string; creates: boolean }
  | { kind: 'empty'; found: FoundList }
  | { kind: 'matches'; newer?: number };

/** The schema_version row of a meta that passed the gate: its value, none, or why it can't be read. */
async function readVersion(client: Sender): Promise<{ value: string | undefined } | { cause: string }> {
  const res = await client.query(`SELECT value::text FROM ONLY smdb_data.meta WHERE key = 'schema_version'`);
  if (res.rows.length > 1) return { cause: `smdb_data.meta holds ${res.rows.length} schema_version rows` };
  if (res.rows.length === 0) return { value: undefined };
  const value = res.rows[0]?.value;
  if (value === null || value === undefined) return { cause: 'smdb_data.meta holds a schema_version row with no value' };
  return { value: String(value) };
}

/** checkShape, or the scratch's refusal when the scratch could not be built for a cause that repeats at every boot. */
async function compareWithScratch(client: Sender, mode: ShapeMode, found: FoundList): Promise<ShapeCheck | Extract<StoreVerdict, { kind: 'refused' }>> {
  try {
    return await checkShape(client, mode);
  } catch (error) {
    if (!(error instanceof ScratchBuildFailed)) throw error;
    return { kind: 'refused', cause: 'scratch', refusal: scratchRefusal(error.code, error.serverMessage, found.role, found.db) };
  }
}

/** What readStore found: 'held' is a store that inspectStore still compares (row null: no version row, or unreadable says why). */
type StoreReading = Exclude<StoreVerdict, { kind: 'matches' }> | { kind: 'held'; found: FoundList; row: VersionRow | null; unreadable?: string };

/** The checks of inspectStore that come before its comparison. It sends no statement that writes. */
export async function readStore(client: Sender): Promise<StoreReading> {
  const versionNum = Number((await client.query('SHOW server_version_num')).rows[0]?.server_version_num);
  if (Number.isInteger(versionNum) && versionNum > 0 && versionNum < MIN_SERVER_VERSION_NUM) {
    const release = serverRelease(versionNum);
    return { kind: 'refused', cause: 'server', refusal: serverVersionRefusal(release), found: release };
  }
  await client.query('SET LOCAL search_path = pg_catalog');
  await client.query('SET LOCAL quote_all_identifiers = off');
  await client.query('SET LOCAL default_table_access_method = heap');
  const encoding = String((await client.query('SHOW server_encoding')).rows[0]?.server_encoding ?? '');
  if (encoding !== 'UTF8') return { kind: 'refused', cause: 'encoding', refusal: encodingRefusal(encoding), found: encoding };
  const found = await readFoundList(client);
  const gate = gateRefusal(found);
  if (gate) return { kind: 'refused', cause: 'privileges', refusal: gate };
  let version: string | undefined;
  let unreadable: string | undefined;
  if (found.meta) {
    unreadable = metaGateCause(found.meta) ?? undefined;
    if (unreadable === undefined) {
      const read = await readVersion(client);
      if ('cause' in read) unreadable = read.cause;
      else version = read.value;
    }
  }
  const own = schemaSpec().version;
  const row = version === undefined ? null : parseVersionRow(version);
  if (version !== undefined) {
    if (!row || (row.v > own && row.reads > own)) return { kind: 'version', found: version };
    if (row.v < own) return { kind: 'older', v: row.v, role: found.role, creates: found.schemaCreate !== false };
  }
  if (found.relations.length === 0) return { kind: 'empty', found };
  return { kind: 'held', found, row, unreadable };
}

/**
 * NB16 decision 7 steps 1 to 7 inside the caller's open transaction: the server version, the SET LOCALs, the encoding,
 * the found list and its gate, the version, and the comparison with the scratch. Writes no row of smdb_data.
 */
export async function inspectStore(client: Sender): Promise<StoreVerdict> {
  const store = await readStore(client);
  if (store.kind !== 'held') return store;
  const { found, row, unreadable } = store;
  if (row === null) {
    const result = await compareWithScratch(client, 'unversioned', found);
    if ('kind' in result) return result;
    return { kind: 'refused', cause: 'shape', refusal: unversionedRefusal(found, result, unreadable) };
  }
  const newer = row.v > schemaSpec().version ? row.v : undefined;
  const result = await compareWithScratch(client, newer === undefined ? 'provisioned' : 'newer', found);
  if ('kind' in result) return result;
  const privileges = relationPrivileges(found, result.reference);
  if (result.differences.length || privileges.length) {
    const refusal = shapeRefusal(sortDifferences([...result.differences, ...privileges]), newer !== undefined);
    return { kind: 'refused', cause: result.differences.length ? 'shape' : 'privileges', refusal };
  }
  return newer === undefined ? { kind: 'matches' } : { kind: 'matches', newer };
}

/** The privileges the role lacks on the relations that this transaction made, and on their schema. */
async function lackingPrivileges(client: Sender, reference: CatalogRelation[]): Promise<{ role: string; lacking: Difference[] }> {
  const again = await readFoundList(client);
  const lacking = relationPrivileges(again, reference);
  if (again.schemaUsage === false) {
    lacking.push(privilegeDifference(again.role, again.db, { scope: 'schema', target: 'smdb_data', privilege: 'USAGE' }));
  }
  return { role: again.role, lacking: sortDifferences(lacking) };
}

/** Which database this is: the start time of its server, which a restart changes, and its OID, which a restore into a new database changes. */
const WHICH_DATABASE = `(extract(epoch FROM pg_postmaster_start_time()) * 1000000)::bigint::text || '|' || (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS database`;
/** Of the look at the database while the bot waits for a backup. */
const STORE_LOOK = `SELECT value, ${WHICH_DATABASE} FROM ONLY smdb_data.meta WHERE key = 'schema_version'`;

/**
 * Whether a store of version v, older than this bot's, can be changed at all: a step leads from it, and it is the store
 * that this machine records or one that continues it. Another bot's store throws.
 */
export async function olderStoreRefusal(client: Sender, v: number, markerStoreId: () => string | null): Promise<{ cause: MismatchCause; refusal: Refusal } | null> {
  if (missingSteps(v) === null) return { cause: 'version', refusal: noStepRefusal(v) };
  const recorded = markerStoreId();
  if (!recorded) return null;
  const stored = (await client.query(`SELECT value FROM ONLY smdb_data.meta WHERE key = 'store_id'`)).rows[0]?.value;
  if (stored === undefined) return { cause: 'identity', refusal: storeIdRefusal(recorded, false, v) };
  if (stored !== JSON.stringify(recorded)) {
    const lineage = (await client.query(`SELECT value FROM ONLY smdb_data.meta WHERE key = 'store_lineage'`)).rows[0]?.value;
    // The identity check that runs beside a bot's start refuses such a database.
    if (!lineageOf(lineage).includes(recorded)) throw new Error(`the database holds store ${stored}, and this machine records store ${recorded}; its schema version ${v} was not changed`);
  }
  return null;
}

/** Whether the role can alter every table and sequence of smdb_data and make new ones there (creates); null when it can. */
export async function ownershipRefusal(client: Sender, role: string, creates: boolean): Promise<Refusal | null> {
  const { rows } = await client.query(`SELECT quote_ident(c.relname) AS name FROM pg_class c
    WHERE c.relnamespace = 'smdb_data'::regnamespace AND c.relkind IN ('r', 'p', 'S') AND NOT pg_has_role(current_user, c.relowner, 'USAGE')
    ORDER BY c.relname`);
  return rows.length === 0 && creates ? null : ownerRefusal(role, rows.map(row => String(row.name)), creates);
}

const CARRY_MS = 5_000;
const CARRY_LOCK_TIMEOUT = `SET LOCAL lock_timeout = '2s'`;
/** Ends the locks of a try whose process vanished: the server waits this long for a next statement. */
const CARRY_IDLE_TIMEOUT = `SET LOCAL idle_in_transaction_session_timeout = '2s'`;
export const CARRY_TRIES = 10;
/** At least this long between two tries: a claim renewal of another machine (every 2.5 s, 625 ms for a lock) gets through before the next one locks. */
const CARRY_GAP_MS = 3_200;
/** The wait after so many failed tries. */
export const carryWaitMs = (failed: number): number => Math.max(CARRY_GAP_MS, backoffDelay(failed - 1));
export const triesFailedCause = (tries: number, last: string): string => `${tries} tries failed, the last one because ${last}`;

/** The cause of a failed try that every other try would meet too; null when a later one can pass. */
export function lastingCause(error: unknown): string | null {
  if (error instanceof ScratchBuildFailed) return error.message;
  const { code, detail } = describeFailure(error);
  return ddlErrorRetries(error) || code === '55P03' ? null : detail;
}

/** A person's word that a backup of the database stands: the command they gave it to, and when. */
export interface PersonsBackup { by: string; at: string }
/** The backup that stands before a change. Only changeByHand makes one without a file. */
type StandingBackup = { file: string } | { file: null; said: PersonsBackup };

/** Sends each statement with what is left of the time as its statement_timeout, and none once the time is up. */
function timedSender(client: Sender, ms: number): Sender {
  const endsAt = performance.now() + ms;
  return {
    query: async (text, values) => {
      const left = Math.floor(endsAt - performance.now());
      if (left < 1) throw new Error(`it took longer than ${ms / 1000} s`);
      await client.query(`SET LOCAL statement_timeout = ${left}`);
      return client.query(text, values);
    },
  };
}

/**
 * NB157: one try to change a store of version v to this bot's version, inside the caller's transaction, which holds the
 * bootstrap lock and ran readStore. Nothing else runs a step, and the caller hands over the backup that was made for
 * this change. The table locks are held from the first step to the end of the transaction, so what the caller still
 * sends goes through `timed`. A refusal is for the caller to roll back.
 */
async function carry(client: Sender, v: number, backup: StandingBackup, nodeId: string | undefined): Promise<{ timed: Sender } | { refusal: Refusal }> {
  const to = schemaSpec().version;
  const steps = missingSteps(v);
  if (steps === null) return { refusal: noStepRefusal(v) };
  const refused = (cause: string, lines?: string[]) => ({ refusal: stepRefusal(to, cause, v, lines) });
  const held = await readVersion(client);
  if (!('value' in held) || parseVersionRow(held.value ?? '')?.v !== v) throw new Error('the schema_version row changed while the bot read it');
  const store = await readCatalog(client, 'smdb_data');
  const reference = await readReference(client);

  const timed = timedSender(client, CARRY_MS);
  await timed.query(CARRY_LOCK_TIMEOUT);
  await timed.query(CARRY_IDLE_TIMEOUT);
  for (const step of steps) {
    for (const stmt of step.statements('smdb_data')) await timed.query(stmt);
  }

  const changed = await readCatalog(timed, 'smdb_data');
  const toNew = compareShapes(changed, reference, 'provisioned').differences.map(d => d.text);
  if (toNew.length) return refused(`the result differs from a new store: ${listedLines(toNew)}`, toNew);
  const toBefore = compareShapes(changed, store, 'newer').differences.map(d => d.text);
  if (toBefore.length) return refused(`the version before could not read the result: ${listedLines(toBefore)}`, toBefore);
  const lacking = (await lackingPrivileges(timed, reference.relations)).lacking.map(d => d.text);
  if (lacking.length) return refused(listedLines(lacking), lacking);

  const row = versionRowText(ownRow());
  const updated = await timed.query(`UPDATE smdb_data.meta SET value = $1, updated_at = now() WHERE key = 'schema_version' AND value = $2`, [row, held.value]);
  const reread = await readVersion(timed);
  if (updated.rowCount !== 1 || !('value' in reread) || reread.value !== row) return refused(`the schema_version row does not read ${row} after it was written`);
  await timed.query(
    `INSERT INTO smdb_data.meta (key, value) VALUES ('schema_change', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify({ from: v, to, node: nodeId, backup: backup.file, ...(backup.file === null ? { said: backup.said } : {}) })]);
  return { timed };
}

/** The store id and the seed rows, which every start keeps. newer: the store holds a later layout. */
async function keepStoreRows(client: Sender, markerStoreId: () => string | null, newer = false): Promise<Refusal | null> {
  const storeId = await client.query(`SELECT 1 FROM ONLY smdb_data.meta WHERE key = 'store_id'`);
  if (storeId.rows.length === 0) {
    // A new id would be refused by every machine whose marker records the old one, so with one recorded nothing is written.
    const recorded = markerStoreId();
    if (recorded) return storeIdRefusal(recorded, newer);
    await client.query(STORE_ID_INSERT, [JSON.stringify(randomUUID())]);
  }
  for (const stmt of schemaSpec().seeds('smdb_data')) await client.query(stmt);
  return null;
}

/**
 * One try of `smdb data change-schema --backup-made`, under carry's conditions, on a person's word in place of the Bot
 * Manager's backup. `timed` sends the COMMIT; a refusal is for the caller to roll back.
 */
export async function changeByHand(client: Sender, v: number, said: PersonsBackup, nodeId: string, markerStoreId: () => string | null): Promise<{ timed: Sender } | { refusal: Refusal }> {
  const result = await carry(client, v, { file: null, said }, nodeId);
  if ('refusal' in result) return result;
  const refusal = await keepStoreRows(result.timed, markerStoreId);
  return refusal ? { refusal } : result;
}

/** The last change, and its age by the server's clock. */
const CHANGE_READ = `SELECT value, extract(epoch FROM (clock_timestamp() - updated_at)) AS age FROM ONLY smdb_data.meta WHERE key = 'schema_change'`;
const CHANGE_TOLD_MS = 60 * 60_000;

/** What an online bot says of its database, until a performance.now() time. */
interface DatabaseNote { text: string; until: number }

/** The note of a schema_change row: null unless this machine made that change to the bot's own version. It ends an hour after the change. */
function changeNote(row: { value?: unknown; age?: unknown } | undefined, nodeId: string): DatabaseNote | null {
  let change: { from?: unknown; to?: unknown; node?: unknown; backup?: unknown } | null = null;
  try { change = JSON.parse(String(row?.value)); } catch { /* no change is known */ }
  if (!change || change.node !== nodeId || change.to !== schemaSpec().version || typeof change.from !== 'number') return null;
  const backup = typeof change.backup === 'string' ? change.backup : null;
  return { text: databaseNotes.changed(change.from, change.to, backup), until: performance.now() + CHANGE_TOLD_MS - Number(row?.age) * 1000 };
}

/** One provisioning transaction: `changes` is the version of the older store it began to change. */
interface ProvisionTx { changes?: number; timed?: Sender }

const NO_MOVE_STEPS: MoveSteps = {
  checkTarget: entry => checkMoveTarget(entry, () => null),
  claims: async () => true,
  settleRetires: async () => true,
  moved: () => undefined,
};

export class PostgresBackend implements DataBackend {
  readonly kind = 'postgres' as const;

  getPool(): Pool {
    if (!this.pool) throw new Error(this.unusable ?? 'no database is chosen yet');
    return this.pool;
  }

  private pool: Pool | null = null;
  private unusable: string | null = null;
  private entry: string | null = null;
  private poolEpoch = 0;
  private epoch = 0;
  private readonly chooser: DatabaseChooser;
  private state: 'connecting' | 'ready' | 'outage' | 'confirming' = 'connecting';
  private stateBeforeHold: 'connecting' | 'ready' = 'connecting';
  private holdEntryCause = DID_NOT_ANSWER;
  private confirmingCause = 'checking';
  private confirmedAt: number | null = null;
  private reportedHold: string | null = null;
  private latchWhy: string | null = null;
  private lastWhy: string | null = null;
  private moving: number | null = null;
  private moveSteps: MoveSteps = NO_MOVE_STEPS;
  private readonly moveRefusalsLogged = new Set<string>();
  private outageSince: number | undefined;
  private outageAlertFired = false;
  private outageAlertTimer: NodeJS.Timeout | null = null;
  private schemaMismatch = false;
  private mismatchFound = 'unreadable';
  private mismatchCause: MismatchCause = 'version';
  private refusal: Refusal | null = null;
  private provisioned = false;
  private started = false;
  private stopped = false;
  private readonly listeners: AlertListener[] = [];
  private readonly loginRefusedListeners: Array<() => void> = [];
  private readonly databaseListeners: Array<(entry: string) => void> = [];
  private readonly holdListeners: Array<(words: string | null) => void> = [];
  private readonly pendingSleeps = new Set<{ timer: NodeJS.Timeout; resolve: () => void }>();
  private readonly leases = new Set<DataLease>();
  // The epoch each failure was observed under: its pool's, or a watch pass's.
  private readonly observed = new WeakMap<object, number>();
  // Failures of a new client's connect, whose FATAL refused only that client.
  private readonly loginFailures = new WeakSet<object>();
  // The flush gate: at most FLUSH_WIRE_MAX flushes hold a client at once, the rest wait first in, first out.
  private flushesOnWire = 0;
  private readonly flushWaiters: Array<() => void> = [];
  // NB6 D5: at most SHARED_PLACES of those places hold shared work; the rest of it waits first in, first out.
  private sharedOnWire = 0;
  private readonly sharedWaiters: Array<() => void> = [];

  private readonly markerStoreId: () => string | null;
  private readonly nodeId: () => string | undefined;

  // NB157: the change of an older store: who makes its backup, the last one, the tries that failed and what is told of it.
  private readonly askBackup: SchemaBackupAsker | undefined;
  private backup: (SchemaBackup & SchemaBackupRequest) | null = null;
  private changeTries = 0;
  private changeFailure = '';
  private schemaWork: SchemaWork | null = null;
  private readonly schemaWorkListeners: Array<(work: SchemaWork | null) => void> = [];
  private note: DatabaseNote | null = null;

  /**
   * markerStoreId answers the store id this machine's marker records (null for none), read when a store lacks one; it
   * throws when the marker can't be read, and the attempt then fails for bootstrapLoop to retry. nodeId names this
   * machine's schema_reader row, and its function may throw the same way; without it no such row is written. backup makes
   * the backup that comes before a change of the schema version; without it no older store is changed.
   */
  constructor(opts: { chooser: DatabaseChooser; markerStoreId?: () => string | null; nodeId?: string | (() => string); backup?: SchemaBackupAsker }) {
    this.chooser = opts.chooser;
    this.askBackup = opts.backup;
    this.markerStoreId = opts.markerStoreId ?? (() => null);
    const { nodeId } = opts;
    this.nodeId = typeof nodeId === 'function' ? nodeId : () => nodeId;
    const entry = this.chooser.chosen();
    if (entry !== null) this.chooseEntry(entry);
  }

  /** The choice: the pool built for the entry, else why the entry can't be used, which getPool then answers. */
  private chooseEntry(entry: string): string | null {
    const cause = this.useEntry(entry);
    if (cause !== null) this.unusable = unusableEntry(entry, cause);
    return cause === null ? null : this.unusable;
  }

  /**
   * Raises the epoch and builds the data pool for the entry under it (the choice, or step (b) of a move). An entry
   * pgConfig refuses changes nothing: the answer is why, else null.
   */
  private useEntry(entry: string): string | null {
    let config: ClientConfig;
    try {
      config = pgConfig(entry);
    } catch (error) {
      return pgConfigCause(entry, error);
    }
    this.epoch += 1;
    const epoch = this.epoch;
    const pool = this.makePool({
      max: POOL_MAX,
      min: 0,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
      idleTimeoutMillis: IDLE_TIMEOUT_MS,
      keepAlive: true,
      keepAliveInitialDelayMillis: KEEPALIVE_DELAY_MS,
      // Applied in the startup packet: a connect-event SET would race the
      // caller's first query on the same session (deprecated queueing, pg@9 throws).
      statement_timeout: STATEMENT_TIMEOUT_MS,
      idle_in_transaction_session_timeout: IDLE_IN_TX_TIMEOUT_MS,
      ...config,
    });
    pool.on('error', error => {
      // Unhandled idle-client errors would crash the process.
      console.error('[PostgresBackend] Idle client error:', error.message);
      this.observedUnder(error, epoch);
      this.noteFailure(error);
    });
    guardPoolClients(pool, 'the guild-data pool');
    this.pool = pool;
    this.poolEpoch = epoch;
    this.entry = entry;
    this.unusable = null;
    return null;
  }

  private makePool(config: PoolConfig): Pool {
    return new Pool(config);
  }

  private observedUnder(error: unknown, epoch: number): void {
    if (isObject(error) && !this.observed.has(error)) this.observed.set(error, epoch);
  }

  /** The entry the data pool is built from, or null before the choice. */
  chosenEntry(): string | null {
    return this.entry;
  }

  /** Decision 13's database epoch: raised at the choice, at every latch and at step (b) of every move. */
  databaseEpoch(): number {
    return this.epoch;
  }

  private address(entry: string | null = this.entry): string {
    return showEntry(entry ?? '');
  }

  // ==========================================================================
  // LIFECYCLE, THE LATCH AND THE HOLD
  // ==========================================================================

  start(): void {
    if (this.started) return;
    this.started = true;
    void this.bootstrapLoop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.chooser.stop();
    this.clearOutageAlertTimer();
    for (const entry of this.pendingSleeps) {
      clearTimeout(entry.timer);
      entry.resolve();
    }
    this.pendingSleeps.clear();
    try {
      await this.pool?.end();
    } catch { /* already ended */ }
  }

  /** Waits until provisioning has passed, has refused the store, or the backend stopped. */
  async provisionVerdict(): Promise<ProvisionVerdict> {
    for (;;) {
      if (this.stopped) return { state: 'stopped' };
      if (this.schemaMismatch && this.refusal) return { state: 'shape', reason: this.refusal.reason, fix: this.refusal.fix };
      if (this.schemaMismatch) return { state: 'mismatch', found: this.mismatchFound };
      if (this.provisioned) return { state: 'provisioned' };
      await this.sleep(PROVISION_VERDICT_POLL_MS);
    }
  }

  /**
   * TTL sweep of graveyard batches whose delete and newest restore are both older than ttlMs on the database's clock,
   * in one transaction on one lease under the graveyard lock, tried and never waited for; guild_ownership rows are the
   * claim fence and are never deleted. Returns the number of rows deleted, 0 when a restore or another sweep holds the
   * lock; after any error nothing more is sent and the client is destroyed.
   */
  async sweepGraveyard(ttlMs: number): Promise<number> {
    let lease: DataLease;
    try {
      lease = await this.checkout();
    } catch (error) {
      if (!(error instanceof OwnStateRefusal) && classifyFailure(error).kind !== 'answered') this.noteFailure(error);
      throw error;
    }
    let destroy = false;
    try {
      await this.sendOn(lease, 'BEGIN', [], SWEEP_STEP_MS);
      const locked = (await this.sendOn(lease, GRAVEYARD_LOCK_TRY, [], SWEEP_STEP_MS)).rows[0]?.locked === true;
      if (!locked) {
        await this.sendOn(lease, 'ROLLBACK', [], SWEEP_STEP_MS);
        console.log("[Data] Graveyard row sweep skipped: the graveyard lock is held (a restore, or another process's sweep); the next sweep runs it");
        return 0;
      }
      const swept = await this.sendOn(lease, SWEEP_SQL, [ttlMs], STATEMENT_TIMEOUT_MS + SWEEP_STEP_MS);
      await this.sendOn(lease, 'COMMIT', [], SWEEP_STEP_MS);
      return swept.rowCount ?? 0;
    } catch (error) {
      destroy = true;
      const refusal = this.ownRefusal(lease, error);
      if (refusal) throw refusal;
      if (classifyFailure(error).kind !== 'answered') this.noteFailure(error);
      throw error;
    } finally {
      this.releaseLease(lease, destroy);
    }
  }

  /** True while the backend may write: provisioned at this bot's schema version, not stopped, latched or held. */
  servesData(): boolean {
    return this.provisioned && !this.schemaMismatch && !this.stopped && this.latchWhy === null && !this.isHeld();
  }

  /** A move's attempt is past (b) and has not ended (decision 19's 'moving'). */
  isMoving(): boolean {
    return this.moving !== null && this.moving === this.epoch;
  }

  connectionState(): { state: 'connecting' | 'ready' | 'outage' | 'confirming' | 'latched'; outageSinceMs?: number } {
    if (this.latchWhy !== null) return { state: 'latched' };
    if (this.state === 'outage' || this.state === 'confirming') return { state: this.state, outageSinceMs: this.outageSince };
    return { state: this.state };
  }

  private isHeld(): boolean {
    return (this.state === 'outage' || this.state === 'confirming') && !this.schemaMismatch;
  }

  /** Decision 13's hold detail, from its phase; null while not held. */
  holdWords(): string | null {
    if (!this.isHeld()) return null;
    const address = this.address();
    return this.state === 'outage'
      ? `${this.holdEntryCause}; this process checks that ${address} is still the main before writing to it`
      : `the database answers again, but this process can't confirm yet that ${address} is still the main (${this.confirmingCause})`;
  }

  /** Decision 13's confirming cause while the hold is in 'confirming', else null. */
  confirmingWords(): string | null {
    return this.isHeld() && this.state === 'confirming' ? this.confirmingCause : null;
  }

  /** The latch's `<why>` while latched, else null. */
  latchReason(): string | null {
    return this.latchWhy;
  }

  /** G9: why this backend refuses every statement now (the latched detail or `holdWords()`), else null. */
  refusalDetail(): string | null {
    if (this.latchWhy !== null) return `${this.latchWhy}; this process does not write to it`;
    return this.holdWords();
  }

  /** Decision 11: the backend itself holds the saves back (latched, or held while the database answers). */
  refusesByOwnState(): boolean {
    return this.latchWhy !== null || (this.isHeld() && this.state === 'confirming');
  }

  /** Decision 13: now while held, else when the last hold ended with a confirmation (null before any). */
  heldUntil(): number | null {
    return this.isHeld() ? Date.now() : this.confirmedAt;
  }

  /** Decision 13: a drain waits on the hold, so the chooser's next attempt starts without the wait before it. */
  confirmNow(): void {
    if (this.isHeld()) this.chooser.confirmNow();
  }

  onAlert(cb: AlertListener): void {
    this.listeners.push(cb);
  }

  /** Called each time an observation of the database in use shows that it refused the login (isLoginRefused). */
  onLoginRefused(cb: () => void): void {
    this.loginRefusedListeners.push(cb);
  }

  /** Decision 12 (b): called with the new entry when a move builds its pools. */
  onDatabaseChanged(cb: (entry: string) => void): void {
    this.databaseListeners.push(cb);
  }

  /** Decision 13: called with `holdWords()` whenever it changes, and with null when the hold ends. */
  onHoldChanged(cb: (words: string | null) => void): void {
    this.holdListeners.push(cb);
  }

  /** Called with what the bot says of itself while it changes its database or waits for that, and with null at the end. */
  onSchemaWork(cb: (work: SchemaWork | null) => void): void {
    this.schemaWorkListeners.push(cb);
  }

  private setSchemaWork(work: SchemaWork | null): void {
    if (this.schemaWork?.state === work?.state && this.schemaWork?.text === work?.text) return;
    this.schemaWork = work;
    for (const listener of this.schemaWorkListeners) {
      try { listener(work); } catch (listenerError) { console.error('[PostgresBackend] A schema work listener threw:', listenerError); }
    }
  }

  /** What the boot's check read of a change of the schema version, for an online bot to say; null when there is nothing. */
  databaseNote(): string | null {
    return this.note !== null && performance.now() < this.note.until ? this.note.text : null;
  }

  /** The steps of a move that the shard layer and the data manager own. */
  setMoveSteps(steps: MoveSteps): void {
    this.moveSteps = steps;
  }

  private noteLoginRefused(error: unknown): void {
    if (isLoginRefused(error)) this.notifyLoginRefused();
  }

  /** Another pool of this bot (the shard claims) was refused the login: the same listeners hear it. */
  notifyLoginRefused(): void {
    for (const listener of this.loginRefusedListeners) {
      try { listener(); } catch (listenerError) { console.error('[PostgresBackend] A login-refused listener threw:', listenerError); }
    }
  }

  /** SELECT 1 through the guild-data pool: the database answers, refuses the login (isLoginRefused), or neither. */
  async askDatabase(): Promise<'answers' | 'refused' | 'unreachable'> {
    if (!this.pool) return this.chooser.lastPassLogin();
    try {
      await this.leaseQuery('SELECT 1', [], ASK_DATABASE_TIMEOUT_MS);
      this.noteSuccess();
      return 'answers';
    } catch (error) {
      if (error instanceof OwnStateRefusal) return 'unreachable';
      this.noteFailure(error);
      return isLoginRefused(error) ? 'refused' : 'unreachable';
    }
  }

  private async bootstrapLoop(): Promise<void> {
    let chosen: string | null = null;
    if (!this.pool) {
      chosen = await this.chooser.awaitChoice();
      if (chosen === null || this.stopped) return;
    }
    let attempt = 0;
    while (!this.stopped) {
      const unusable = !this.pool && chosen !== null ? this.chooseEntry(chosen) : null;
      if (unusable !== null) {
        console.warn(`[PostgresBackend] Bootstrap attempt ${attempt + 1} failed (retrying): ${unusable}`);
        await this.sleep(backoffDelay(attempt++));
        continue;
      }
      try {
        await this.poolQuery('SELECT 1', [], ANSWER_BOUND_MS);
        const recovery = await this.poolQuery('SELECT pg_is_in_recovery() AS in_recovery', [], ANSWER_BOUND_MS);
        if (recovery.rows[0]?.in_recovery === true) {
          throw new Error('the database is in recovery (read-only); the bot serves only from a database that takes writes');
        }
        const next = await this.provision();
        if (next === 'try-again') {
          await this.sleep(carryWaitMs(this.changeTries));
          continue;
        }
        if (next) await this.makeBackup(next);
        if (this.schemaMismatch) this.setSchemaWork(null);
        if (this.stopped || this.schemaMismatch) return;
        if (next) continue;
        this.setSchemaWork(null);
        if (this.isHeld()) this.stateBeforeHold = 'ready';
        else if (this.latchWhy === null) this.state = 'ready';
        const notReady = this.refusalDetail();
        if (notReady === null) console.log('[PostgresBackend] Connected and provisioned; backend ready');
        else console.warn(notReadyLine(notReady));
        return;
      } catch (error) {
        if (this.stopped) return;
        this.setSchemaWork(null);
        if (!(error instanceof OwnStateRefusal) && this.observedNow(error)) this.noteLoginRefused(error);
        console.warn(`[PostgresBackend] Bootstrap attempt ${attempt + 1} failed (retrying):`, error);
        await this.sleep(Math.max(this.changeTries > 0 ? CARRY_GAP_MS : 0, backoffDelay(attempt++)));
      }
    }
  }

  /** Asks for the backup of a change and keeps it; the next transaction reads the database again whatever came of it. */
  private async makeBackup(request: SchemaBackupRequest): Promise<void> {
    const { from, to } = request;
    let logged = false;
    const answer = await this.askBackup!(request, {
      tell: work => {
        if (!logged) console.log(`[PostgresBackend] The database holds schema version ${from} and this version of the bot uses ${to}: the backup is made first`);
        logged = true;
        this.setSchemaWork(work);
      },
      changed: () => this.storeChanged(request),
      sleep: ms => this.sleep(ms),
      stopped: () => this.stopped,
    });
    if (answer === 'no-manager') this.latchRefusal('version', noBackupRefusal(from), String(from));
    if (typeof answer !== 'object') return;
    this.backup = { ...answer, ...request };
    console.log(`[PostgresBackend] The backup ${answer.file} is made; changing the database to schema version ${to}`);
    this.setSchemaWork({ state: 'starting', text: schemaWorkTexts.changes(to) });
  }

  /** Whether the database holds another version, or is another one, than the request names; false when it can't be read. */
  private async storeChanged({ from, database }: SchemaBackupRequest): Promise<boolean> {
    try {
      const row = (await this.poolQuery(STORE_LOOK, [], ANSWER_BOUND_MS)).rows[0];
      return parseVersionRow(String(row?.value))?.v !== from || row?.database !== database;
    } catch {
      return false;
    }
  }

  /** Whether a failure was observed under the current epoch (one with no record was observed now). */
  private observedNow(error: unknown): boolean {
    return (isObject(error) ? this.observed.get(error) ?? this.epoch : this.epoch) === this.epoch;
  }

  /** An answer ends nothing: only the chooser's confirmation ends a hold (decision 13). */
  private noteSuccess(): void {
    // Kept as the one place every answered operation reports to.
  }

  /**
   * Decision 13's one entry rule. A refusal and a deadline cut are no observation; an observation of an earlier epoch,
   * or made while latched, changes nothing; a failure `isSilence` accepts starts the hold.
   */
  private noteFailure(error: unknown): void {
    if (error instanceof OwnStateRefusal) return;
    if (isObject(error) && deadlineCuts.has(error)) return;
    if (this.schemaMismatch || this.stopped || this.entry === null || this.latchWhy !== null) return;
    if (!this.observedNow(error)) return;
    this.noteLoginRefused(error);
    const cause = holdCause(error, isObject(error) && this.loginFailures.has(error));
    if (cause !== null) this.enterHold(cause, error);
  }

  /** A watch pass's failed probe of the chosen entry, made under the given epoch (decision 10). */
  noteObservation(error: unknown, epoch: number, atLogin = false): void {
    this.observedUnder(error, epoch);
    if (atLogin && isObject(error)) this.loginFailures.add(error);
    this.noteFailure(error);
  }

  /** NB4's lapse puts the backend in its hold. */
  noteLapse(): void {
    if (this.schemaMismatch || this.stopped || this.entry === null || this.latchWhy !== null) return;
    this.enterHold("this process's shard claims lapsed");
  }

  private enterHold(cause: string, error?: unknown): void {
    if (this.state === 'outage') return;
    if (this.state !== 'confirming') {
      this.stateBeforeHold = this.state;
      this.outageSince = Date.now();
      if (error !== undefined) {
        const raw = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
        const line = outageLine(error);
        const code = typeof raw === 'string' && !line.includes(`SQLSTATE ${raw}`) ? ` (code ${raw})` : '';
        console.error(line, `${error instanceof Error ? error.message : String(error)}${code}`);
      }
      this.armOutageAlert();
    }
    this.state = 'outage';
    this.holdEntryCause = cause;
    this.reportHold();
    this.chooser.holdStarted(this, this.epoch);
  }

  /** The watch saw the chosen entry answer under this epoch: the hold waits for its confirmation. */
  noteEntryAnswered(epoch: number): void {
    if (epoch !== this.epoch || this.latchWhy !== null || this.state !== 'outage' || this.schemaMismatch) return;
    this.state = 'confirming';
    this.confirmingCause = 'checking';
    this.reportHold();
  }

  /** The latest attempt to confirm did not (decision 13's confirming causes). */
  noteConfirmingCause(cause: string, epoch: number): void {
    if (epoch !== this.epoch || this.latchWhy !== null || this.state !== 'confirming') return;
    this.confirmingCause = cause;
    this.reportHold();
  }

  /** The chooser confirmed the entry in use under this epoch: the hold ends. */
  confirmHold(epoch: number): void {
    if (epoch !== this.epoch || this.latchWhy !== null || !this.isHeld()) return;
    this.state = this.stateBeforeHold;
    this.outageSince = undefined;
    this.confirmedAt = Date.now();
    this.clearOutageAlertTimer();
    if (this.outageAlertFired) {
      console.log('[PostgresBackend] Recovered from outage');
      this.fireAlert('recovered', 'connection to the data backend restored');
    }
    this.outageAlertFired = false;
    this.reportHold();
  }

  private reportHold(): void {
    const words = this.holdWords();
    if (words === this.reportedHold) return;
    this.reportedHold = words;
    for (const listener of this.holdListeners) {
      try { listener(words); } catch (listenerError) { console.error('[PostgresBackend] A hold listener threw:', listenerError); }
    }
  }

  /**
   * Decision 11's latch, in one synchronous step: the epoch rises, no statement starts on the database again, and every
   * operation that has not sent COMMIT is cut through its client's end().
   */
  latch(cause: LatchCause): void {
    this.epoch += 1;
    this.latchWhy = latchWords(cause, this.address());
    this.lastWhy = this.latchWhy;
    this.moving = null;
    if (this.isHeld()) this.state = this.stateBeforeHold;
    this.outageSince = undefined;
    this.clearOutageAlertTimer();
    this.outageAlertFired = false;
    this.reportedHold = null;
    for (const lease of this.leases) {
      if (lease.commitPassed || lease.cut) continue;
      lease.cut = true;
      try {
        void Promise.resolve(lease.client.end()).catch(() => undefined);
      } catch { /* already ended */ }
    }
  }

  /**
   * Decision 12: moves this process to the entry while latched. (a) the target's check; (b) the epoch raised and the
   * pools built under it; (c) and (d) the claims; (e) the retires sent before the latch; (f) ready and the latch lifted.
   * False when this attempt ended before (f); the latch and everything held stay.
   */
  async useDatabase(entry: string, steps: MoveSteps = this.moveSteps): Promise<boolean> {
    if (this.latchWhy === null || this.stopped) return false;
    const target = this.address(entry);
    const startedUnder = this.epoch;
    const refusal = await steps.checkTarget(entry);
    if (refusal !== null) {
      const { reason, details } = typeof refusal === 'string' ? { reason: refusal, details: [] } : refusal;
      this.logMoveRefusal(moveCheckTexts.notMoving(target, reason), refusalLogLines({ header: '', lines: details, reason, fix: '' }).slice(1));
      return false;
    }
    if (this.epoch !== startedUnder || this.latchWhy === null || this.stopped || steps.exitBegan?.()) return false;
    const old = this.pool;
    const unusable = this.useEntry(entry);
    if (unusable !== null) {
      this.logMoveRefusal(moveCheckTexts.notMoving(target, moveCheckTexts.unusable(unusable)));
      return false;
    }
    const epoch = this.epoch;
    this.moving = epoch;
    if (old) void old.end().catch(error => console.error('[PostgresBackend] The pool of the database this process left did not end cleanly:', error));
    for (const listener of this.databaseListeners) {
      try { listener(entry); } catch (listenerError) { console.error('[PostgresBackend] A database listener threw:', listenerError); }
    }
    if (!(await steps.claims(entry)) || this.epoch !== epoch) return this.endAttempt(epoch);
    if (!(await steps.settleRetires(epoch, entry)) || this.epoch !== epoch) {
      steps.attemptEnded?.();
      return this.endAttempt(epoch);
    }
    this.moving = null;
    this.latchWhy = null;
    this.note = null;
    this.moveRefusalsLogged.clear();
    this.state = 'ready';
    steps.moved(entry);
    return true;
  }

  private logMoveRefusal(line: string, details: string[] = []): void {
    if (this.moveRefusalsLogged.has(line)) return;
    this.moveRefusalsLogged.add(line);
    console.error(line);
    for (const detail of details) console.error(detail);
  }

  private endAttempt(epoch: number): false {
    if (this.moving === epoch) this.moving = null;
    return false;
  }

  private armOutageAlert(): void {
    if (this.outageAlertFired || this.outageAlertTimer) return;
    this.outageAlertTimer = setTimeout(() => {
      this.outageAlertTimer = null;
      if (this.isHeld() && !this.outageAlertFired) {
        this.outageAlertFired = true;
        const sinceMs = Date.now() - (this.outageSince ?? Date.now());
        this.fireAlert('outage', `data backend unreachable for ${Math.round(sinceMs / 1000)}s`);
      }
    }, OUTAGE_ALERT_AFTER_MS);
    this.outageAlertTimer.unref();
  }

  private clearOutageAlertTimer(): void {
    if (this.outageAlertTimer) {
      clearTimeout(this.outageAlertTimer);
      this.outageAlertTimer = null;
    }
  }

  private fireAlert(event: AlertEvent, detail: string): void {
    for (const listener of this.listeners) {
      try {
        listener(event, detail);
      } catch (error) {
        console.error('[PostgresBackend] Alert listener threw:', error);
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.pendingSleeps.delete(entry);
        resolve();
      }, ms);
      timer.unref();
      const entry = { timer, resolve };
      this.pendingSleeps.add(entry);
    });
  }

  // ==========================================================================
  // THE STATEMENT HELPER (decision 13, G5, G6, I1, I5)
  // ==========================================================================

  /** The state and epoch check every statement passes right before it is sent; a move's own statements pass the latch. */
  private refusalFor(epoch: number, move = false): OwnStateRefusal | null {
    if (this.latchWhy !== null && !(move && this.moving === epoch && epoch === this.epoch)) return new OwnStateRefusal('latched', this.latchWhy);
    const words = this.holdWords();
    if (words !== null && !move) return new OwnStateRefusal('held', words);
    if (epoch !== this.epoch) return new OwnStateRefusal('latched', this.lastWhy ?? 'this process stopped writing to that database');
    return null;
  }

  private async checkout(move = false): Promise<DataLease> {
    const refusal = this.refusalFor(this.poolEpoch, move);
    if (refusal) throw refusal;
    const pool = this.getPool();
    const epoch = this.poolEpoch;
    const entry = this.entry ?? '';
    let client: PoolClient;
    try {
      client = await pool.connect();
    } catch (error) {
      this.observedUnder(error, epoch);
      if (isObject(error)) this.loginFailures.add(error);
      throw error;
    }
    const lease = new DataLease(client, epoch, entry, move);
    this.leases.add(lease);
    return lease;
  }

  /**
   * Sends one statement on a lease. A spoiled lease sends nothing; a refusal spoils it; COMMIT is marked as let through
   * before it goes out; a failure that is not an answer spoils it. boundMs null sends no client bound; callerMs is the
   * time left to the caller's deadline.
   */
  private async sendOn(lease: DataLease, text: string, values: unknown[], boundMs: number | null, callerMs = Infinity, onPass?: () => void): Promise<QueryResult> {
    if (lease.spoiled) throw lease.spoiledBy;
    const refusal = this.refusalFor(lease.epoch, lease.move);
    if (refusal) {
      lease.spoiled = true;
      lease.spoiledBy = refusal;
      throw refusal;
    }
    if (text === 'COMMIT') lease.commitPassed = true;
    onPass?.();
    const timeout = boundMs === null ? undefined : Number.isFinite(callerMs) ? Math.max(1, Math.floor(Math.min(boundMs, callerMs))) : boundMs;
    try {
      if (timeout !== undefined) return await lease.client.query({ text, values, query_timeout: timeout } as QueryConfig);
      return await (values.length > 0 ? lease.client.query(text, values) : lease.client.query(text));
    } catch (error) {
      this.observedUnder(error, lease.epoch);
      if (classifyFailure(error).kind !== 'answered') {
        if (isObject(error) && error instanceof Error && error.message === QUERY_TIMEOUT_MESSAGE && boundMs !== null && callerMs <= boundMs) deadlineCuts.add(error);
        lease.spoiled = true;
        if (lease.spoiledBy === undefined) lease.spoiledBy = error;
      }
      throw error;
    }
  }

  private releaseLease(lease: DataLease, destroy: boolean): void {
    this.leases.delete(lease);
    lease.client.release(destroy || lease.spoiled || lease.cut ? true : undefined);
  }

  /** The pool form of the helper, for one autocommit statement with no lease. */
  private async poolQuery(text: string, values: unknown[], boundMs: number): Promise<QueryResult> {
    const refusal = this.refusalFor(this.poolEpoch);
    if (refusal) throw refusal;
    const epoch = this.poolEpoch;
    try {
      return await this.getPool().query({ text, values, query_timeout: boundMs } as QueryConfig);
    } catch (error) {
      this.observedUnder(error, epoch);
      throw error;
    }
  }

  /** One autocommit statement on a lease, so a failed connect is a failed login (decision 13). */
  private async leaseQuery(text: string, values: unknown[], boundMs: number): Promise<QueryResult> {
    const lease = await this.checkout();
    try {
      return await this.sendOn(lease, text, values, boundMs);
    } catch (error) {
      if (lease.cut) throw new OwnStateRefusal('latched', this.lastWhy ?? 'this process stopped writing to that database');
      throw error;
    } finally {
      this.releaseLease(lease, false);
    }
  }

  /** The refusal a failed operation answers: its own, or the latch's when the latch cut its client. */
  private ownRefusal(lease: DataLease | undefined, error: unknown): OwnStateRefusal | null {
    if (error instanceof OwnStateRefusal) return error;
    if (lease?.cut) return new OwnStateRefusal('latched', this.lastWhy ?? 'this process stopped writing to that database');
    return null;
  }

  /** I4: a close that swallowed its failure still reports what it saw. */
  private noteClosed(lease: DataLease): void {
    if (!lease.spoiled) {
      this.noteSuccess();
      return;
    }
    if (lease.spoiledBy instanceof OwnStateRefusal) return;
    this.noteFailure(lease.spoiledBy);
  }

  // ==========================================================================
  // SELF-PROVISIONING
  // ==========================================================================

  /**
   * NB16 decision 7: one transaction under the bootstrap advisory lock. The encoding, the privilege gate and the version
   * are read first; a store that holds relations is compared with a scratch copy of the schema and gets nothing but the
   * seed rows, the store id and this machine's schema_reader row; an empty one is provisioned and compared before its
   * COMMIT. A refusal rolls back and latches; an error rolls back and is rethrown for bootstrapLoop to retry. An older
   * store is changed in the same transaction once its backup stands: the answer is the request for that backup,
   * 'try-again' after a failed try, else none.
   */
  private async provision(): Promise<SchemaBackupRequest | 'try-again' | void> {
    if (this.provisioned) return;
    const lease = await this.checkout();
    const tx: ProvisionTx = {};
    const client: Sender = { query: (text, values = []) => this.sendOn(lease, text, values, ANSWER_BOUND_MS) };
    let destroy = false;
    try {
      await client.query('BEGIN');
      // Each read after the lock wait sees what the lock holder committed, whatever default_transaction_isolation says.
      await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      if (!(await takeBootstrapLock(client, 'PostgresBackend', () => this.stopped, ms => this.sleep(ms)))) {
        await client.query('ROLLBACK');
        return;
      }
      const outcome = await this.checkStore(client, tx);
      if (outcome === 'commit') {
        await (tx.timed ?? client).query('COMMIT');
        this.provisioned = true;
        if (tx.changes !== undefined) console.log(`[PostgresBackend] The database was changed from schema version ${tx.changes} to ${schemaSpec().version}`);
        return;
      }
      await client.query('ROLLBACK');
      if (typeof outcome !== 'function') return outcome;
      await outcome(client);
    } catch (error) {
      destroy = true;
      if (!lease.spoiled) {
        try {
          await client.query('ROLLBACK');
        } catch { /* the client is destroyed below, and the transaction with its session */ }
      }
      if (tx.changes === undefined || this.stopped) throw error;
      return this.changeFailed(tx.changes, error, lease.commitPassed && commitMayHaveLanded(error));
    } finally {
      this.releaseLease(lease, destroy);
    }
  }

  /**
   * Counts a failed try to change the store. A cause that repeats, or the last try, is a refusal. A COMMIT that may have
   * landed is rethrown, since only the next read of the version row tells what became of it.
   */
  private changeFailed(from: number, error: unknown, mayHaveLanded: boolean): 'try-again' | void {
    const to = schemaSpec().version;
    const message = error instanceof Error ? error.message : String(error);
    this.changeTries += 1;
    this.changeFailure = message;
    if (mayHaveLanded) throw error;
    const refuse = (cause: string): void => this.latchRefusal('version', stepRefusal(to, cause, from), String(from));
    const lasting = lastingCause(error);
    if (lasting !== null) return refuse(lasting);
    if (this.changeTries >= CARRY_TRIES) return refuse(this.triesFailed());
    const next = this.changeTries + 1;
    console.warn(`[PostgresBackend] ${tryFailedText(to, message, next, CARRY_TRIES)}`);
    this.setSchemaWork({ state: 'starting', text: schemaWorkTexts.failed(to, message, next, CARRY_TRIES) });
    return 'try-again';
  }

  private triesFailed(): string {
    return triesFailedCause(this.changeTries, this.changeFailure);
  }

  /** Steps 1 to 8 inside the open transaction: 'commit', or after a ROLLBACK the latch to set or the backup to ask for. */
  private async checkStore(client: Sender, tx: ProvisionTx): Promise<'commit' | Latch | SchemaBackupRequest> {
    const verdict = await inspectStore(client);
    if (verdict.kind === 'refused') {
      const { cause, refusal, found } = verdict;
      return () => this.latchRefusal(cause, refusal, found);
    }
    if (verdict.kind === 'version') {
      const other = verdict.found;
      const row = parseVersionRow(other);
      if (row) return () => this.latchRefusal('version', tooNewRefusal(row.v, row.reads), String(row.v));
      return () => this.latchSchemaMismatch(other);
    }
    if (verdict.kind === 'older') {
      const stop = await this.changeOlder(client, verdict, tx);
      return stop ?? this.finishStore(tx.timed!);
    }
    if (verdict.kind === 'empty') {
      // NB35: a new store here would get another id than the one this machine records, so nothing is made.
      const recorded = this.markerStoreId();
      if (recorded) return () => this.latchRefusal('nostore', noStoreRefusal(recorded, verdict.found));
      return this.provisionFresh(client, verdict.found);
    }
    return this.finishStore(client, verdict.newer);
  }

  /**
   * NB157: a store of version v, older than this bot's: what must hold before a backup is asked for, then the backup,
   * then the change. Null when it is changed; tx.timed then sends the rest of the transaction.
   */
  private async changeOlder(client: Sender, { v, role, creates }: { v: number; role: string; creates: boolean }, tx: ProvisionTx): Promise<Latch | SchemaBackupRequest | null> {
    const to = schemaSpec().version;
    const refuse = (refusal: Refusal, cause: MismatchCause = 'version'): Latch => () => this.latchRefusal(cause, refusal, String(v));
    const other = await olderStoreRefusal(client, v, this.markerStoreId);
    if (other) return refuse(other.refusal, other.cause);
    const refusal = await this.readerRefusal(client, v) ?? await ownershipRefusal(client, role, creates);
    if (refusal) return refuse(refusal);
    if (!this.askBackup) return refuse(noBackupRefusal(v));
    if (this.changeTries >= CARRY_TRIES) return refuse(stepRefusal(to, this.triesFailed(), v));
    const database = String((await client.query(`SELECT ${WHICH_DATABASE}`)).rows[0]?.database);
    const { backup } = this;
    if (!backup || backup.from !== v || backup.to !== to || backup.database !== database || performance.now() - backup.endedAt > SCHEMA_BACKUP_MAX_AGE_MS) {
      return { from: v, to, database };
    }
    tx.changes = v;
    if (this.schemaWork === null) this.setSchemaWork({ state: 'starting', text: schemaWorkTexts.changes(to) });
    const result = await carry(client, v, backup, this.nodeId());
    if ('refusal' in result) return refuse(result.refusal);
    tx.timed = result.timed;
    return null;
  }

  /** The rows that every boot which serves keeps, and the read of the last change. newer: the version of a later layout. */
  private async finishStore(client: Sender, newer?: number): Promise<'commit' | Latch> {
    const refusal = await keepStoreRows(client, this.markerStoreId, newer !== undefined);
    if (refusal) return () => this.latchRefusal('identity', refusal);
    await this.writeReaderRow(client);
    this.note = await this.readNote(client, newer);
    if (newer !== undefined) {
      console.log(`[PostgresBackend] The database holds schema version ${newer}, newer than this version's ${schemaSpec().version}, and this version can read it`);
    }
    return 'commit';
  }

  private async readNote(client: Sender, newer: number | undefined): Promise<DatabaseNote | null> {
    if (newer !== undefined) return { text: databaseNotes.newer(newer), until: Infinity };
    const nodeId = this.nodeId();
    return nodeId === undefined ? null : changeNote((await client.query(CHANGE_READ)).rows[0], nodeId);
  }

  /** This machine's reader row, the process that served here last, and whether the row is that process's. */
  private async readReader(client: Sender, nodeId: string): Promise<{ row: boolean; served: string | null; proven: boolean }> {
    const answer = (await client.query(READER_READ, [READER_KEY_PREFIX + nodeId, nodeId])).rows[0];
    const served = answer?.served == null ? null : String(answer.served);
    if (answer?.reader == null) return { row: false, served, proven: false };
    let reader: { process?: unknown; before?: unknown } | null = null;
    try { reader = JSON.parse(String(answer.reader)); } catch { /* names no process */ }
    return { row: true, served, proven: served === null || reader?.process === served || reader?.before === served };
  }

  /** Why the version before may not be able to read a changed database; null when this machine's row says that it can. */
  private async readerRefusal(client: Sender, v: number): Promise<Refusal | null> {
    const nodeId = this.nodeId();
    if (nodeId === undefined) return noReaderRefusal(v);
    const { row, proven } = await this.readReader(client, nodeId);
    return proven ? null : noReaderRefusal(v, row);
  }

  private async writeReaderRow(client: Sender): Promise<void> {
    const nodeId = this.nodeId();
    if (nodeId === undefined) return;
    const { served, proven } = await this.readReader(client, nodeId);
    // This process can end before its first heartbeat, or be a standby that never serves: the one that served stays named.
    const before = proven && served !== null && served !== processId() ? { before: served } : {};
    await client.query(READER_UPSERT, [READER_KEY_PREFIX + nodeId, JSON.stringify({ v: schemaSpec().version, process: processId(), ...before })]);
  }

  /**
   * Step 8: a smdb_data with no relation gets the schema, compared and its privileges read before any row is written;
   * then the seed rows, the version row and its reread, the store id and the reader row, all before the COMMIT.
   */
  private async provisionFresh(client: Sender, found: FoundList): Promise<'commit' | Latch> {
    try {
      for (const stmt of provisionSchemaDdl('smdb_data')) await client.query(stmt);
      for (const stmt of schemaSpec().partitions('smdb_data', true)) await client.query(stmt);
    } catch (error) {
      if (ddlErrorRetries(error)) throw error;
      const e = error as { code: string; message?: unknown };
      return this.ddlRefusal(e.code, String(e.message ?? ''), found);
    }
    const result = await this.compare(client, 'provisioned', found);
    if (typeof result === 'function') return result;
    if (result.differences.length) return () => this.latchRefusal('shape', freshRefusal(result.differences));
    const { role, lacking } = await lackingPrivileges(client, result.reference);
    if (lacking.length) return () => this.latchRefusal('privileges', freshPrivilegeRefusal(role, lacking));
    for (const stmt of schemaSpec().seeds('smdb_data')) await client.query(stmt);
    await client.query(
      `INSERT INTO smdb_data.meta (key, value) VALUES ('schema_version', $1) ON CONFLICT (key) DO NOTHING`,
      [versionRowText(ownRow())]);
    const reread = await readVersion(client);
    if (!('value' in reread) || reread.value === undefined || parseVersionRow(reread.value)?.v !== schemaSpec().version) {
      const cause = 'cause' in reread
        ? reread.cause
        : reread.value === undefined ? 'smdb_data.meta holds no schema_version row' : `smdb_data.meta's schema_version reads ${reread.value}`;
      return () => this.latchRefusal('shape', freshVersionRefusal(cause));
    }
    await client.query(STORE_ID_INSERT, [JSON.stringify(randomUUID())]);
    await this.writeReaderRow(client);
    return 'commit';
  }

  /** checkShape, or the refusal's latch when the scratch could not be built for a cause that repeats at every boot. */
  private async compare(client: Sender, mode: ShapeMode, found: FoundList): Promise<ShapeCheck | Latch> {
    const result = await compareWithScratch(client, mode, found);
    if (!('kind' in result)) return result;
    const { refusal } = result;
    return () => this.latchRefusal('scratch', refusal);
  }

  /** The latch for a server error from the bot's schema DDL in an empty smdb_data. */
  private ddlRefusal(code: string, message: string, found: FoundList): Latch {
    return () => this.latchRefusal('provision', schemaDdlRefusal(code, message, found.role, found.db));
  }

  private latchSchemaMismatch(found: string | undefined): void {
    this.schemaMismatch = true;
    this.mismatchCause = 'version';
    this.mismatchFound = found ?? 'unreadable';
    this.state = 'outage';
    if (this.outageSince === undefined) this.outageSince = Date.now();
    this.clearOutageAlertTimer();
    const detail = `schema-mismatch: smdb_data.meta schema_version is ${found ?? 'unreadable'}, expected ${versionRowText(ownRow())}; refusing to serve`;
    console.error(`[PostgresBackend] ${detail}`);
    this.outageAlertFired = true;
    this.fireAlert('outage', detail);
  }

  /** The same latch for a refusal with composed texts: the store's version or shape, the role's privileges, the encoding. */
  private latchRefusal(cause: MismatchCause, refusal: Refusal, found?: string): void {
    this.schemaMismatch = true;
    this.mismatchCause = cause;
    this.refusal = refusal;
    if (found !== undefined) this.mismatchFound = found;
    this.state = 'outage';
    if (this.outageSince === undefined) this.outageSince = Date.now();
    this.clearOutageAlertTimer();
    for (const line of refusalLogLines(refusal)) console.error(line);
    this.outageAlertFired = true;
    this.fireAlert('outage', refusal.header);
  }

  /** The cause of the latch as a refused restore names it. */
  private mismatchText(): string {
    switch (this.mismatchCause) {
      case 'shape': return "the database's smdb_data differs from this bot's schema";
      case 'privileges': return "this bot's database role lacks privileges on smdb_data";
      case 'encoding': return `the database's server_encoding is ${this.mismatchFound}, not UTF8`;
      case 'server': return `the database server is PostgreSQL ${this.mismatchFound}, older than 13`;
      case 'identity': return "the database's smdb_data.meta holds no store_id";
      case 'nostore': return 'the database holds no store';
      case 'scratch': return 'the bot could not build its copy of its schema to compare with';
      case 'provision': return 'the bot could not make its schema in the database';
      default: return `the database holds schema version ${this.mismatchFound}`;
    }
  }

  /** A fenced call with no usable claim touches no row and leaves the outage state alone. */
  private refusedWithoutClaim(op: 'hydrate' | 'flush' | 'retire' | 'reclaim' | 'restore' | 'save check', guildId: string, token: FenceToken): boolean {
    if (usableClaim(token.claim) && typeof token.processId === 'string' && token.processId) return false;
    console.error(`[PostgresBackend] Refused ${op} for guild ${guildId}: this process holds no shard claim`);
    return true;
  }

  // ==========================================================================
  // FENCED TRANSACTIONS
  // ==========================================================================

  async hydrateGuild(guildId: string, token: FenceToken): Promise<HydrationOutcome> {
    if (this.refusedWithoutClaim('hydrate', guildId, token)) return { ok: false, reason: 'unavailable' };
    let lease: DataLease;
    try {
      lease = await this.checkout();
    } catch (error) {
      if (error instanceof OwnStateRefusal) return { ok: false, reason: 'unavailable', detail: operationDetail(error) };
      this.noteFailure(error);
      return { ok: false, reason: 'unavailable' };
    }
    let destroy = false;
    const send = (text: string, values: unknown[] = []) => this.sendOn(lease, text, values, ANSWER_BOUND_MS);
    try {
      await send('BEGIN');
      const claim = await send(FENCED_OWNERSHIP_UPSERT, this.fenceParams(guildId, token));
      if ((claim.rowCount ?? 0) !== 1) {
        await send('ROLLBACK');
        const currentOwner = await this.readOwner(lease, guildId);
        this.noteSuccess();
        return { ok: false, reason: 'deposed', currentOwner: currentOwner ?? undefined };
      }
      const size = await send(HYDRATE_BYTES_SQL, [guildId]);
      await send(`SET LOCAL statement_timeout = ${flushBoundMs(Number(size.rows[0]?.bytes ?? 0))}`);
      const read = await this.readGuildDocs(lease, guildId);
      await send('COMMIT');
      // J1: documents read from a database this process stopped writing to serve nothing; the set hydrates again.
      if (lease.epoch !== this.epoch) return { ok: false, reason: 'unavailable' };
      this.noteSuccess();
      return { ok: true, ...read };
    } catch (error) {
      destroy = true;
      const refusal = this.ownRefusal(lease, error);
      if (refusal) return { ok: false, reason: 'unavailable', detail: operationDetail(refusal) };
      await this.rollbackQuiet(lease, error);
      this.noteFailure(error);
      console.error(`[PostgresBackend] hydrateGuild failed for ${guildId}:`, error);
      return { ok: false, reason: 'unavailable' };
    } finally {
      this.releaseLease(lease, destroy);
    }
  }

  /**
   * A working set kept since its lease left, asked for again: the stamp
   * moves to the new token only while it still names this process (or the
   * guild has none), so a claim another bot process made since is never passed
   * over.
   */
  async reclaimGuild(guildId: string, token: FenceToken): Promise<'kept' | 'lost' | null> {
    if (this.refusedWithoutClaim('reclaim', guildId, token)) return null;
    let lease: DataLease;
    try {
      lease = await this.checkout();
    } catch (error) {
      this.noteFailure(error);
      return null;
    }
    let destroy = false;
    try {
      const params = this.fenceParams(guildId, token);
      let kept = ((await this.sendOn(lease, OWNERSHIP_RECLAIM, params, ANSWER_BOUND_MS)).rowCount ?? 0) === 1;
      if (!kept) kept = ((await this.sendOn(lease, OWNERSHIP_RECLAIM_INSERT, params, ANSWER_BOUND_MS)).rowCount ?? 0) === 1;
      this.noteSuccess();
      return kept ? 'kept' : 'lost';
    } catch (error) {
      destroy = true;
      this.noteFailure(error);
      return null;
    } finally {
      this.releaseLease(lease, destroy);
    }
  }

  /** J2: the guild's documents and append keys, with no client bound (an answer can be large). */
  private async readGuildDocs(lease: DataLease, guildId: string): Promise<{ docs: { key: { module: string; filename: string }; doc: string }[]; appendKeys: { module: string; filename: string }[] }> {
    const docsRes = await this.sendOn(lease,
      `SELECT module, filename, doc FROM smdb_data.guild_data WHERE guild_id = $1`, [guildId], null);
    const appendRes = await this.sendOn(lease,
      `SELECT DISTINCT module, filename FROM smdb_data.guild_append WHERE guild_id = $1`, [guildId], null);
    return {
      docs: docsRes.rows.map(row => ({ key: { module: row.module, filename: row.filename }, doc: row.doc })),
      appendKeys: appendRes.rows.map(row => ({ module: row.module, filename: row.filename })),
    };
  }

  async flushGuild(guildId: string, batch: GuildFlushBatch, token: FenceToken): Promise<FlushOutcome> {
    if (this.refusedWithoutClaim('flush', guildId, token)) return { ok: false, reason: 'unavailable' };
    await this.takeFlushPlace();
    try {
      return await this.flushOnWire(guildId, batch, token);
    } finally {
      this.giveFlushPlace();
    }
  }

  /** A flush waits here, holding no client, while FLUSH_WIRE_MAX flushes are on the wire; first in, first out. */
  private takeFlushPlace(): Promise<void> {
    if (this.flushesOnWire < FLUSH_WIRE_MAX && this.flushWaiters.length === 0) {
      this.flushesOnWire += 1;
      return Promise.resolve();
    }
    return new Promise<void>(resolve => { this.flushWaiters.push(resolve); });
  }

  private giveFlushPlace(): void {
    const next = this.flushWaiters.shift();
    if (next) next();
    else this.flushesOnWire -= 1;
  }

  private async flushOnWire(guildId: string, batch: GuildFlushBatch, token: FenceToken): Promise<FlushOutcome> {
    let fence: unknown[];
    let statements: Statement[];
    let boundMs: number;
    try {
      fence = [...this.fenceParams(guildId, token), batch.flushId ?? null];
      statements = flushStatements(guildId, batch);
      let largest = statementBytes(FENCED_FLUSH_UPSERT, fence);
      for (const st of statements) if (st.bytes > largest) largest = st.bytes;
      boundMs = flushBoundMs(largest);
    } catch (error) {
      console.error(`[PostgresBackend] flushGuild for ${guildId} could not build its statements; nothing was sent (caller retries):`, error);
      return { ok: false, reason: 'unavailable' };
    }
    batch.commitSent = false;
    let lease: DataLease;
    try {
      lease = await this.checkout();
    } catch (error) {
      if (error instanceof OwnStateRefusal) return { ok: false, reason: 'unavailable', detail: operationDetail(error) };
      this.noteFailure(error);
      return { ok: false, reason: 'unavailable', ...describeFailure(error) };
    }
    let destroy = false;
    // The query on the wire: when it was sent, its size and the server bound in force for it.
    let sent = { at: performance.now(), bytes: 0, bound: STATEMENT_TIMEOUT_MS };
    const send = (text: string, values: unknown[] = [], bound = boundMs) => {
      sent = { at: performance.now(), bytes: statementBytes(text, values), bound };
      return this.sendOn(lease, text, values, null);
    };
    let copied: { moved: number; retiredAt: number } | null = null;
    try {
      await send(`BEGIN; SET LOCAL statement_timeout = ${boundMs}`, [], STATEMENT_TIMEOUT_MS);
      const claim = await send(FENCED_FLUSH_UPSERT, fence);
      if ((claim.rowCount ?? 0) !== 1) {
        await this.sendOn(lease, 'ROLLBACK', [], ANSWER_BOUND_MS);
        const currentOwner = await this.readOwner(lease, guildId);
        const shardRow = await this.readShardRow(lease, token);
        this.noteSuccess();
        const guildPart = currentOwner
          ? `guild ${guildId} is held by claim ${currentOwner.claim} (${currentOwner.nodeId})`
          : currentOwner === null ? `guild ${guildId}'s ownership row could not be read` : `guild ${guildId} has no ownership row`;
        const shardPart = shardRow === null ? `shard ${token.shardId} of ${token.shardCount}'s claim row could not be read` : describeShardRow(token.shardId, token.shardCount, shardRow);
        const detail = `deposed: ${guildPart}; ${shardPart}; local claim ${token.claim}`;
        console.error(`[PostgresBackend] Flush rejected: ${detail}`);
        this.fireAlert('deposed', detail);
        return { ok: false, reason: 'deposed', currentOwner: currentOwner ?? undefined };
      }
      for (const st of statements) {
        const res = await send(st.text, st.values);
        if (st.copy) copied = { moved: Number(res.rows[0]?.moved ?? 0), retiredAt: Number(res.rows[0]?.retired_at ?? 0) };
      }
      sent = { at: performance.now(), bytes: statementBytes('COMMIT', []), bound: boundMs };
      await this.sendOn(lease, 'COMMIT', [], ANSWER_BOUND_MS, Infinity, () => { batch.commitSent = true; });
      if (lease.epoch !== this.epoch) {
        // Decision 12: a batch answered after this process stopped writing there is checked on the next database.
        return { ok: false, reason: 'unavailable', commitUnanswered: true, landedOn: this.address(lease.entry) };
      }
      this.noteSuccess();
      if (copied && copied.moved > 0) {
        console.log(`[Data] Guild ${guildId}: the re-save on ${this.address(lease.entry)} moved ${copied.moved} row(s) this process did not hold to the graveyard (batch ${copied.retiredAt})`);
      }
      return { ok: true };
    } catch (error) {
      const failedAt = performance.now();
      destroy = true;
      // Set by the COMMIT's onPass, which the compiler does not follow.
      const commitSent = (batch.commitSent as boolean | undefined) === true;
      const refusal = this.ownRefusal(lease, error);
      if (refusal && !commitSent) return { ok: false, reason: 'unavailable', detail: operationDetail(refusal) };
      const failure = describeFailure(error);
      // A ROLLBACK after a sent COMMIT changes nothing, and after the client bound node-pg would queue it behind the COMMIT.
      const unanswered = commitSent && commitMayHaveLanded(error);
      if (!unanswered) await this.rollbackQuiet(lease, error);
      this.noteFailure(error);
      if ((error as { code?: unknown } | null)?.code === '57014') {
        const kib = Math.ceil(sent.bytes / 1024);
        const elapsed = failedAt - sent.at;
        const boundS = Math.round(sent.bound / 1000);
        console.error(elapsed >= sent.bound
          ? `[PostgresBackend] flushGuild for ${guildId}: a statement of ${kib} KiB did not finish within the flush's ${boundS} s bound (SQLSTATE 57014); a slow link to the database, a slow database or a lock held by another transaction can cause this (caller retries)`
          : `[PostgresBackend] flushGuild for ${guildId}: a statement of ${kib} KiB was cancelled after ${Math.floor(elapsed / 1000)} s, before the flush's ${boundS} s bound (SQLSTATE 57014); a cancel request from outside the bot, such as pg_cancel_backend, ends a statement this way (caller retries)`);
      } else {
        console.error(`[PostgresBackend] flushGuild failed for ${guildId} (caller retries):`, error);
      }
      return { ok: false, reason: 'unavailable', ...failure, ...(unanswered ? { commitUnanswered: true } : {}) };
    } finally {
      this.releaseLease(lease, destroy);
    }
  }

  /**
   * NB13 decision 4: whether the flush with this id landed. FOR SHARE waits on the row lock the unanswered
   * transaction took at its fence, so the row is read only once that transaction ended. The answer is taken from the
   * row as soon as it is read; the check changes nothing, so its ROLLBACK is not awaited. A check holds a place of
   * the flush gate until its client is released, so checks and flushes together leave two clients of the pool free.
   */
  async resolveFlush(guildId: string, flushId: string, sentClaim: number, token: FenceToken): Promise<FlushFate> {
    if (this.refusedWithoutClaim('save check', guildId, token)) return { fate: 'unknown', detail: 'this process holds no shard claim' };
    await this.takeFlushPlace();
    let given = false;
    const give = () => {
      if (given) return;
      given = true;
      this.giveFlushPlace();
    };
    try {
      return await this.checkOnWire(guildId, flushId, sentClaim, token, give);
    } catch (error) {
      give();
      throw error;
    }
  }

  private async checkOnWire(guildId: string, flushId: string, sentClaim: number, token: FenceToken, give: () => void): Promise<FlushFate> {
    let lease: DataLease;
    try {
      lease = await this.checkout();
    } catch (error) {
      give();
      if (error instanceof OwnStateRefusal) return { fate: 'unknown', detail: operationDetail(error) };
      this.noteFailure(error);
      return { fate: 'unknown', ...describeFailure(error) };
    }
    const ask = (text: string, values: unknown[] = []) => this.sendOn(lease, text, values, ANSWER_BOUND_MS);
    let row: { claim: string | number; last_flush: string | null; node_id?: string } | undefined;
    try {
      await ask('BEGIN');
      row = (await ask(FLUSH_MARK_SELECT, [guildId])).rows[0];
      if (!row) {
        const inserted = await ask(CHECK_OWNERSHIP_INSERT, [guildId, token.nodeId, token.shardId, token.claim, token.shardCount]);
        if ((inserted.rowCount ?? 0) === 1) {
          this.endCheck(lease, give);
          this.noteSuccess();
          return { fate: 'not-landed' };
        }
        row = (await ask(FLUSH_MARK_SELECT, [guildId])).rows[0];
      }
    } catch (error) {
      this.releaseLease(lease, true);
      give();
      const refusal = this.ownRefusal(lease, error);
      if (refusal) return { fate: 'unknown', detail: operationDetail(refusal) };
      this.noteFailure(error);
      return { fate: 'unknown', ...describeFailure(error) };
    }
    this.endCheck(lease, give);
    this.noteSuccess();
    if (!row) return { fate: 'unknown', detail: "the guild's ownership row was not found after an insert conflicted on it" };
    const claim = Number(row.claim);
    const marked = row.last_flush === flushId;
    if (claim > (token.claim ?? 0)) {
      const currentOwner = typeof row.node_id === 'string' ? { nodeId: row.node_id, claim } : undefined;
      this.fireAlert('deposed', `deposed: guild ${guildId} is held by claim ${claim}; local claim ${token.claim}`);
      return { fate: 'deposed', landed: marked ? true : null, ...(currentOwner ? { currentOwner } : {}) };
    }
    if (marked) return { fate: 'landed' };
    if (claim > sentClaim) {
      console.error(`[Data] Guild ${guildId}: a save sent under claim ${sentClaim} got no answer, and the guild's ownership row now holds claim ${claim}; can't confirm whether it landed, so it is sent again, and lines it appended may be stored twice`);
    }
    return { fate: 'not-landed' };
  }

  /** Ends a check's read-only transaction without awaiting it: the client goes back on success, else is destroyed. */
  private endCheck(lease: DataLease, give: () => void): void {
    this.sendOn(lease, 'ROLLBACK', [], ANSWER_BOUND_MS).then(
      () => this.releaseLease(lease, false),
      error => {
        if (!(error instanceof OwnStateRefusal) && classifyFailure(error).kind !== 'answered') this.noteFailure(error);
        this.releaseLease(lease, true);
      },
    ).finally(give);
  }

  // ==========================================================================
  // SHARED TRANSACTIONS (NB6 C4, C5, C6, D5, D6, E1)
  // ==========================================================================

  /** The shared places and flush places taken now. */
  sharedPlacesInUse(): { shared: number; flush: number } {
    return { shared: this.sharedOnWire, flush: this.flushesOnWire };
  }

  /** A shared place, then a flush place, both queued at the call, so shared work and guild flushes start in call order. */
  private takeSharedPlaces(): Promise<void> {
    if (this.sharedOnWire < SHARED_PLACES && this.sharedWaiters.length === 0) {
      this.sharedOnWire += 1;
      return this.takeFlushPlace();
    }
    return new Promise<void>(resolve => { this.sharedWaiters.push(() => resolve(this.takeFlushPlace())); });
  }

  private giveSharedPlaces(): void {
    this.giveFlushPlace();
    const next = this.sharedWaiters.shift();
    if (next) next();
    else this.sharedOnWire -= 1;
  }

  /**
   * One shared transaction on the data pool. With no check, its statements are built before BEGIN, which carries
   * `SET LOCAL statement_timeout = flushBoundMs(largest)`; with a check, BEGIN carries the check's 30 s and the bound
   * follows the check's answers. Statements carry no client bound and COMMIT carries ANSWER_BOUND_MS. Both places are
   * given back when it ends; only the at-once check of a lost COMMIT keeps them until it ends.
   */
  async sharedTx<S>(spec: SharedTxSpec<S>): Promise<SharedTxOutcome<S>> {
    let planned: SharedStatement<S>[] | null = null;
    if (spec.check === null) {
      const plan = sharedPlan(() => spec.statements(null));
      if (!Array.isArray(plan)) return plan;
      planned = plan;
    }
    await this.takeSharedPlaces();
    try {
      return await this.sharedTxOnWire(spec, planned);
    } finally {
      this.giveSharedPlaces();
    }
  }

  private async sharedTxOnWire<S>(spec: SharedTxSpec<S>, planned: SharedStatement<S>[] | null): Promise<SharedTxOutcome<S>> {
    let lease: DataLease;
    try {
      lease = await this.checkout();
    } catch (error) {
      if (error instanceof OwnStateRefusal) return { kind: 'refused', phase: error.phase, detail: operationDetail(error) };
      this.noteFailure(error);
      return { kind: 'failed', step: 'connect', ...describeFailure(error) };
    }
    let destroy = false;
    let released = false;
    let commitSent = false;
    let step: 'check' | 'statements' = spec.check === null ? 'statements' : 'check';
    // The query on the wire: when it was sent, its size and the server bound in force for it.
    let sent = { at: performance.now(), bytes: 0, bound: CHECK_STATEMENT_MS };
    let boundMs = CHECK_STATEMENT_MS;
    const send = (text: string, values: unknown[] = [], bound = boundMs) => {
      sent = { at: performance.now(), bytes: statementBytes(text, values), bound };
      return this.sendOn(lease, text, values, null);
    };
    const results: QueryResult[] = [];
    try {
      let queue: SharedStatement<S>[];
      if (spec.check === null) {
        queue = planned!;
        boundMs = flushBoundMs(largestStatement(queue));
        await send(`BEGIN; SET LOCAL statement_timeout = ${boundMs}`, [], STATEMENT_TIMEOUT_MS);
      } else {
        const deadline = monoNow() + BigInt(ANSWER_BOUND_MS) * 1_000_000n;
        const ask = (text: string, values: unknown[] = []) => {
          sent = { at: performance.now(), bytes: statementBytes(text, values), bound: CHECK_STATEMENT_MS };
          return this.sendOn(lease, text, values, ANSWER_BOUND_MS, Math.max(1, msLeft(deadline)));
        };
        await ask(`BEGIN; SET LOCAL statement_timeout = ${CHECK_STATEMENT_MS}`);
        const checkRows: QueryResult[] = [];
        for (const st of spec.check) checkRows.push(await ask(st.text, st.values));
        step = 'statements';
        const plan = sharedPlan(() => spec.statements(checkRows));
        if (!Array.isArray(plan)) {
          destroy = !(await this.rollbackShared(lease));
          if (plan.kind === 'landed') this.noteSuccess();
          return plan;
        }
        queue = plan;
        boundMs = flushBoundMs(largestStatement(queue));
        await send(`SET LOCAL statement_timeout = ${boundMs}`, [], CHECK_STATEMENT_MS);
      }
      let boundBytes = largestStatement(queue);
      while (queue.length > 0) {
        const st = queue.shift()!;
        const oversize = oversizeFailure(st);
        const bytes = statementBytes(st.text, st.values);
        if (oversize) {
          destroy = !(await this.rollbackShared(lease));
          return oversize;
        }
        if (bytes > boundBytes) {
          boundBytes = bytes;
          boundMs = flushBoundMs(bytes);
          await send(`SET LOCAL statement_timeout = ${boundMs}`);
        }
        const res = await send(st.text, st.values);
        results.push(res);
        if (!st.next) continue;
        let after: ReturnType<NonNullable<SharedStatement<S>['next']>>;
        try {
          after = st.next(res);
        } catch (error) {
          destroy = !(await this.rollbackShared(lease));
          return { kind: 'failed', step: 'build', detail: error instanceof Error ? error.message : String(error) };
        }
        if (Array.isArray(after)) queue.unshift(...after);
        else if (after) {
          destroy = !(await this.rollbackShared(lease));
          return { kind: 'stopped', value: after.stop };
        }
      }
      sent = { at: performance.now(), bytes: statementBytes('COMMIT', []), bound: boundMs };
      await this.sendOn(lease, 'COMMIT', [], ANSWER_BOUND_MS, Infinity, () => {
        commitSent = true;
        spec.onCommitSent?.();
      });
      if (lease.epoch !== this.epoch) {
        // NB5: an answer after this process stopped writing there confirms nothing.
        const landedOn = this.address(lease.entry);
        this.releaseLease(lease, false);
        released = true;
        return { kind: 'unknown', landedOn, ...(spec.checkAtOnce ? { checked: await this.checkAtOnce(spec.checkAtOnce, lease.epoch) } : {}) };
      }
      this.noteSuccess();
      return { kind: 'committed', results };
    } catch (error) {
      const failedAt = performance.now();
      destroy = true;
      // Set by the COMMIT's onPass, which the compiler does not follow.
      const committing = (commitSent as boolean) === true;
      const refusal = this.ownRefusal(lease, error);
      if (refusal && !committing) return { kind: 'refused', phase: refusal.phase, detail: operationDetail(refusal) };
      if (committing && (refusal !== null || commitMayHaveLanded(error))) {
        this.releaseLease(lease, true);
        released = true;
        const checked = spec.checkAtOnce ? { checked: await this.checkAtOnce(spec.checkAtOnce, lease.epoch) } : {};
        this.noteFailure(error);
        return { kind: 'unknown', ...describeFailure(error), ...checked };
      }
      await this.rollbackQuiet(lease, error);
      this.noteFailure(error);
      const timeout = (error as { code?: unknown } | null)?.code === '57014'
        ? { timeout: { bytes: sent.bytes, elapsedMs: failedAt - sent.at, boundMs: sent.bound, atBound: failedAt - sent.at >= sent.bound } }
        : {};
      return { kind: 'failed', step, ...describeFailure(error), ...timeout };
    } finally {
      if (!released) this.releaseLease(lease, destroy);
    }
  }

  /** A ROLLBACK under the answer bound; false when it was not answered, so the client is destroyed. */
  private async rollbackShared(lease: DataLease): Promise<boolean> {
    try {
      await this.sendOn(lease, 'ROLLBACK', [], ANSWER_BOUND_MS);
      return true;
    } catch (error) {
      this.noteFailure(error);
      return false;
    }
  }

  /**
   * D6: a publish's landing check on a new client, in the transaction's database epoch: BEGIN with the 30 s server
   * bound, then the check, under one ANSWER_BOUND_MS deadline. Null when it got no answer.
   */
  private async checkAtOnce(check: SharedStatement[], epoch: number): Promise<QueryResult[] | null> {
    if (this.poolEpoch !== epoch) return null;
    let lease: DataLease;
    try {
      lease = await this.checkout();
    } catch (error) {
      this.noteFailure(error);
      return null;
    }
    let destroy = false;
    const deadline = monoNow() + BigInt(ANSWER_BOUND_MS) * 1_000_000n;
    const ask = (text: string, values: unknown[] = []) => this.sendOn(lease, text, values, ANSWER_BOUND_MS, Math.max(1, msLeft(deadline)));
    try {
      await ask(`BEGIN; SET LOCAL statement_timeout = ${CHECK_STATEMENT_MS}`);
      const rows: QueryResult[] = [];
      for (const st of check) rows.push(await ask(st.text, st.values));
      destroy = !(await this.rollbackShared(lease));
      this.noteSuccess();
      return rows;
    } catch (error) {
      destroy = true;
      this.noteFailure(error);
      return null;
    } finally {
      this.releaseLease(lease, destroy);
    }
  }

  /**
   * C4: one module fetch SELECT in its own `BEGIN READ ONLY` transaction under the server bound of a 4 MiB statement,
   * each query with a client bound of that plus 10 s. It takes a shared place and a flush place, as sharedTx does.
   */
  async sharedRead(text: string, values: unknown[]): Promise<SharedReadOutcome> {
    await this.takeSharedPlaces();
    try {
      return await this.sharedReadOnWire(text, values);
    } finally {
      this.giveSharedPlaces();
    }
  }

  private async sharedReadOnWire(text: string, values: unknown[]): Promise<SharedReadOutcome> {
    let lease: DataLease;
    try {
      lease = await this.checkout();
    } catch (error) {
      if (error instanceof OwnStateRefusal) return { kind: 'refused', phase: error.phase, detail: operationDetail(error) };
      this.noteFailure(error);
      return { kind: 'failed', step: 'connect', ...describeFailure(error) };
    }
    const boundMs = flushBoundMs(FLUSH_STATEMENT_BYTES);
    const clientMs = boundMs + READ_CLIENT_MARGIN_MS;
    let destroy = false;
    let sentAt = performance.now();
    try {
      await this.sendOn(lease, `BEGIN READ ONLY; SET LOCAL statement_timeout = ${boundMs}`, [], clientMs);
      sentAt = performance.now();
      const res = await this.sendOn(lease, text, values, clientMs);
      destroy = !(await this.rollbackShared(lease));
      this.noteSuccess();
      return { kind: 'read', rows: res.rows };
    } catch (error) {
      const failedAt = performance.now();
      destroy = true;
      const refusal = this.ownRefusal(lease, error);
      if (refusal) return { kind: 'refused', phase: refusal.phase, detail: operationDetail(refusal) };
      await this.rollbackQuiet(lease, error);
      this.noteFailure(error);
      const timeout = (error as { code?: unknown } | null)?.code === '57014'
        ? { timeout: { bytes: statementBytes(text, values), elapsedMs: failedAt - sentAt, boundMs, atBound: failedAt - sentAt >= boundMs } }
        : {};
      return { kind: 'failed', step: 'statements', ...describeFailure(error), ...timeout };
    } finally {
      this.releaseLease(lease, destroy);
    }
  }

  async retireGuild(guildId: string, reason: string, token: FenceToken, deadline: bigint | null = null): Promise<RetireOutcome> {
    if (this.refusedWithoutClaim('retire', guildId, token)) return { ok: false, reason: 'no-claim' };
    if (deadline !== null && msLeft(deadline) < STATEMENT_FLOOR_MS) return { ok: false, reason: 'out-of-time' };
    let lease: DataLease;
    try {
      lease = await this.checkout();
    } catch (error) {
      if (error instanceof OwnStateRefusal) return this.stoppedBeforeCommit('retireGuild', guildId, error);
      this.noteFailure(error);
      return { ok: false, reason: 'unavailable', detail: describeFailure(error).detail };
    }
    const tx = new BoundedClient(lease, deadline, this.sendOn.bind(this));
    let began = false;
    let commitSent = false;
    let moved = 0;
    let retiredAt = 0;
    try {
      await tx.send('BEGIN');
      began = true;
      const claim = await tx.send(FENCED_OWNERSHIP_UPSERT, this.fenceParams(guildId, token));
      if ((claim.rowCount ?? 0) !== 1) {
        await tx.close('ROLLBACK');
        this.noteClosed(lease);
        return { ok: false, reason: 'deposed' };
      }
      const out = (await tx.send(MOVE_OUT_SQL, [guildId, reason])).rows[0] ?? {};
      const taken = Number(out.docs ?? 0) + Number(out.streams ?? 0);
      const put = Number(out.put ?? 0);
      if (put !== taken) {
        console.error(`[PostgresBackend] retireGuild of guild ${guildId}: the graveyard took ${put} of ${taken} row(s); rolled back`);
        await tx.close('ROLLBACK');
        this.noteClosed(lease);
        return { ok: false, reason: 'incomplete' };
      }
      retiredAt = Number(out.at ?? 0);
      moved = put;
      await tx.send(`UPDATE smdb_data.guild_ownership SET retired_at = now() WHERE guild_id = $1`, [guildId]);
      if (tx.left() < COMMIT_FLOOR_MS) {
        await tx.close('ROLLBACK');
        this.noteClosed(lease);
        return { ok: false, reason: 'out-of-time' };
      }
      await tx.send('COMMIT', [], COMMIT_FLOOR_MS, () => { commitSent = true; });
      if (lease.epoch !== this.epoch) return { ok: false, reason: 'unknown', retiredAt, moved, ...this.lateCommit(lease, true) };
      this.noteSuccess();
      console.log(`[PostgresBackend] Guild ${guildId} retired to graveyard (${reason}); ${moved} row(s) moved`);
      return { ok: true, moved, retiredAt };
    } catch (error) {
      if (began) tx.destroy = true;
      if (error instanceof OutOfTime) return { ok: false, reason: 'out-of-time' };
      const refusal = commitSent ? null : this.ownRefusal(lease, error);
      if (refusal) {
        tx.destroy = true;
        return this.stoppedBeforeCommit('retireGuild', guildId, refusal);
      }
      const failure = this.noteTxFailure('retireGuild', guildId, error, commitSent);
      if (commitSent) {
        if (commitRolledBack(error)) return { ok: false, reason: 'refused', detail: describeFailure(error).detail };
        return { ok: false, reason: 'unknown', retiredAt, moved, ...(lease.epoch !== this.epoch ? this.lateCommit(lease, false) : {}) };
      }
      if (failure.kind === 'answered') return { ok: false, reason: 'refused', detail: failure.detail };
      return failure.kind === 'timeout' ? { ok: false, reason: 'unavailable', timedOut: true } : { ok: false, reason: 'unavailable', detail: failure.detail };
    } finally {
      this.releaseLease(lease, tx.destroy);
    }
  }

  /** C7: a retire's or a restore's COMMIT answered after the epoch moved; committed when it answered ok. */
  private lateCommit(lease: DataLease, committed: boolean): { afterLatch: true; late: LateCommit } {
    return { afterLatch: true, late: { committed, old: this.address(lease.entry), why: this.lastWhy ?? 'this process stopped writing there' } };
  }

  /** G12 and H6: the backend's own state stopped a retire or a restore before its COMMIT. */
  private stoppedBeforeCommit(op: 'retireGuild' | 'restoreGuild', guildId: string, refusal: OwnStateRefusal): { ok: false; reason: 'latched' | 'held'; detail: string } {
    console.error(`[PostgresBackend] ${op} of guild ${guildId} stopped before COMMIT (${refusal.detail}); nothing was committed`);
    return { ok: false, reason: refusal.phase, detail: refusal.detail };
  }

  /**
   * Copies one graveyard batch in (the given retiredAt, else the newest) and keeps it, in one transaction under the
   * shared graveyard lock and fenced like a flush: the fenced update locks the guild's ownership row. A plain restore is
   * refused while the guild has any live row; a replace first moves those rows into a new batch in the same
   * transaction. Every statement is bounded by deadline.
   */
  async restoreGuild(guildId: string, retiredAt: number | null, token: FenceToken, beforeCommit: () => RestoreStop | null, deadline: bigint, replace = false): Promise<RestoreOutcome> {
    if (this.schemaMismatch || !this.provisioned) {
      const reason = this.schemaMismatch ? 'schema-mismatch' : 'not-provisioned';
      console.error(`[PostgresBackend] Refused restore for guild ${guildId}: ${this.schemaMismatch
        ? this.mismatchText()
        : 'the database is not provisioned yet'}`);
      return { ok: false, reason };
    }
    if (this.refusedWithoutClaim('restore', guildId, token)) return { ok: false, reason: 'no-claim' };
    if (msLeft(deadline) < STATEMENT_FLOOR_MS) return { ok: false, reason: 'out-of-time' };
    let lease: DataLease;
    try {
      lease = await this.checkout();
    } catch (error) {
      if (error instanceof OwnStateRefusal) return this.stoppedBeforeCommit('restoreGuild', guildId, error);
      this.noteFailure(error);
      return { ok: false, reason: 'unavailable', detail: describeFailure(error).detail };
    }
    const tx = new BoundedClient(lease, deadline, this.sendOn.bind(this));
    let began = false;
    let commitSent = false;
    let batch = retiredAt;
    let replaced: ReplacedBatch | undefined;
    const decided = async (answer: RestoreOutcome): Promise<RestoreOutcome> => {
      await tx.close('ROLLBACK');
      this.noteClosed(lease);
      return answer;
    };
    try {
      await tx.send('BEGIN');
      began = true;
      await tx.send(GRAVEYARD_LOCK_SHARED);
      const params = this.fenceParams(guildId, token);
      const claimed = ((await tx.send(FENCED_OWNERSHIP_UPSERT, params)).rowCount ?? 0) === 1;
      if (!claimed) {
        const rolledBack = await tx.close('ROLLBACK');
        const row = rolledBack ? (await tx.close(OWNER_SELECT, [guildId]))?.rows[0] : undefined;
        this.noteClosed(lease);
        return row ? { ok: false, reason: 'deposed', currentOwner: { nodeId: row.node_id, claim: Number(row.claim) } } : { ok: false, reason: 'deposed' };
      }
      if (batch === null) {
        const newest = (await tx.send(`SELECT max(retired_at) AS retired_at FROM smdb_data.guild_data_graveyard WHERE guild_id = $1`, [guildId])).rows[0]?.retired_at;
        if (newest === null || newest === undefined) return await decided({ ok: false, reason: 'no-entry' });
        batch = Number(newest);
      } else {
        const found = (await tx.send(`SELECT 1 FROM smdb_data.guild_data_graveyard WHERE guild_id = $1 AND retired_at = $2 LIMIT 1`, [guildId, batch])).rowCount ?? 0;
        if (found === 0) return await decided({ ok: false, reason: 'no-entry' });
      }
      if (replace) {
        const reason = `replaced-by-restore-${batch}`;
        const out = (await tx.send(MOVE_OUT_SQL, [guildId, reason])).rows[0] ?? {};
        const taken = Number(out.docs ?? 0) + Number(out.streams ?? 0);
        const put = Number(out.put ?? 0);
        if (put !== taken) return await decided({ ok: false, reason: 'incomplete', step: 'move-out', taken, put });
        replaced = taken > 0 ? { retiredAt: Number(out.at), moved: taken, reason } : null;
      }
      const live = await tx.send(LIVE_CHECK, [guildId]);
      if (live.rows[0]?.present === true) return await decided(replace ? { ok: false, reason: 'changed' } : { ok: false, reason: 'live-rows', retiredAt: batch });
      const copied = (await tx.send(COPY_IN_SQL, [guildId, batch])).rows[0] ?? {};
      const taken = Number(copied.taken ?? 0);
      const put = Number(copied.put ?? 0);
      if (taken === 0) return await decided({ ok: false, reason: 'no-entry', retiredAt: batch });
      if (taken !== put) return await decided({ ok: false, reason: 'incomplete', step: 'copy-in', taken, put });
      const stop = beforeCommit() ?? (tx.left() < COMMIT_FLOOR_MS ? 'out-of-time' : null);
      if (stop) return await decided({ ok: false, reason: stop });
      await tx.send('COMMIT', [], COMMIT_FLOOR_MS, () => { commitSent = true; });
      const mode = replace ? { replaced: replaced ?? null } : {};
      if (lease.epoch !== this.epoch) return { ok: false, reason: 'unknown', retiredAt: batch, ...mode, ...this.lateCommit(lease, true) };
      this.noteSuccess();
      const movedTo = replaced ? `; ${replaced.moved} row(s) moved to batch ${replaced.retiredAt}` : '';
      console.log(`[PostgresBackend] Guild ${guildId} restored from graveyard batch ${batch}; ${taken} row(s) copied in${movedTo}`);
      return { ok: true, copied: taken, retiredAt: batch, reason: typeof copied.reason === 'string' ? copied.reason : '', usedAt: Number(copied.used_at), ...mode };
    } catch (error) {
      if (began) tx.destroy = true;
      if (error instanceof OutOfTime) return { ok: false, reason: 'out-of-time' };
      const refusal = commitSent ? null : this.ownRefusal(lease, error);
      if (refusal) {
        tx.destroy = true;
        return this.stoppedBeforeCommit('restoreGuild', guildId, refusal);
      }
      const failure = this.noteTxFailure('restoreGuild', guildId, error, commitSent);
      const at = batch === null ? {} : { retiredAt: batch };
      if (commitSent) {
        if (commitRolledBack(error)) return { ok: false, reason: 'refused', detail: describeFailure(error).detail, code: describeFailure(error).code };
        const mode = replace && replaced !== undefined ? { replaced } : {};
        return { ok: false, reason: 'unknown', ...at, ...mode, ...(lease.epoch !== this.epoch ? this.lateCommit(lease, false) : {}) };
      }
      if (failure.kind === 'answered') return { ok: false, reason: 'refused', detail: failure.detail, code: failure.code };
      return failure.kind === 'timeout'
        ? { ok: false, reason: 'unavailable', detail: "the database did not answer within the restore's 40 s", timedOut: true }
        : { ok: false, reason: 'unavailable', detail: failure.detail };
    } finally {
      this.releaseLease(lease, tx.destroy);
    }
  }

  /**
   * Logs a failed bounded transaction. A failure that is not an answer is an observation (a deadline cut is ignored
   * there); an answer that shows the transaction rolled back counts as one.
   */
  private noteTxFailure(op: string, guildId: string, error: unknown, commitSent: boolean): TxFailure {
    const failure = classifyFailure(error);
    if (failure.kind === 'connection' || failure.kind === 'timeout') this.noteFailure(error);
    const refused = commitSent ? commitRolledBack(error) : failure.kind === 'answered';
    if (refused) this.noteSuccess();
    if (commitSent && !refused && failure.kind === 'answered') {
      console.error(`[PostgresBackend] ${op} of guild ${guildId}: COMMIT answered ${describeFailure(error).detail}, which does not show that it rolled back; can't confirm whether it committed`);
    } else if (commitSent && !refused) {
      console.error(`[PostgresBackend] ${op} of guild ${guildId}: COMMIT got no answer (${error instanceof Error ? error.message : String(error)}); can't confirm whether it committed`);
    } else {
      console.error(`[PostgresBackend] ${op} failed for ${guildId}:`, error);
    }
    return failure;
  }

  /**
   * Decision 12 (e): whether the retire's batch is on the move's target, read on the pool (b) built while the latch is
   * up. Throws when the read fails or no move runs under the current epoch.
   */
  async retireReached(guildId: string, retiredAt: number): Promise<boolean> {
    const lease = await this.checkout(true);
    try {
      const res = await this.sendOn(lease, BATCH_PRESENT, [guildId, retiredAt], ANSWER_BOUND_MS);
      return res.rows[0]?.present === true;
    } finally {
      this.releaseLease(lease, false);
    }
  }

  private fenceParams(guildId: string, token: FenceToken): unknown[] {
    return [guildId, token.nodeId, token.shardId, token.claim, token.shardCount, token.processId];
  }

  /**
   * The claim row of the token's shard for the refusal line; undefined for no row, null when the read was answered
   * with an error. A read that got no answer, or was refused, throws.
   */
  private async readShardRow(lease: DataLease, token: FenceToken): Promise<{ claim: number; holder_name: string; released: boolean; reserved: boolean } | undefined | null> {
    try {
      const res = await this.sendOn(lease,
        `SELECT claim::text AS claim, holder_name, released, reserved FROM smdb_data.shard_claims WHERE shard_count = $1 AND shard_id = $2`,
        [token.shardCount, token.shardId], ANSWER_BOUND_MS);
      const row = res.rows[0];
      return row ? { claim: Number(row.claim), holder_name: row.holder_name, released: row.released === true, reserved: row.reserved === true } : undefined;
    } catch (error) {
      if (lease.spoiled) throw error;
      return null;
    }
  }

  /** The guild's owner; undefined for no row, null when the read was answered with an error; throws on no answer. */
  private async readOwner(lease: DataLease, guildId: string): Promise<GuildOwner | undefined | null> {
    try {
      const res = await this.sendOn(lease, OWNER_SELECT, [guildId], ANSWER_BOUND_MS);
      const row = res.rows[0];
      if (!row) return undefined;
      return { nodeId: row.node_id, claim: Number(row.claim) };
    } catch (error) {
      if (lease.spoiled) throw error;
      return null;
    }
  }

  /**
   * H2: the ROLLBACK after a failed hydrate or flush, sent only on a lease that is not spoiled. Its failure is noted
   * only when the operation's own error was an answer, since the caller notes any other error itself.
   */
  private async rollbackQuiet(lease: DataLease, error: unknown): Promise<void> {
    if (lease.spoiled) return;
    try {
      await this.sendOn(lease, 'ROLLBACK', [], ANSWER_BOUND_MS);
    } catch (rollbackError) {
      if (classifyFailure(error).kind === 'answered') this.noteFailure(rollbackError);
    }
  }

  // ==========================================================================
  // READS + CATALOG
  // ==========================================================================

  async loadDoc(guildId: string, key: DocKey): Promise<string | null> {
    const res = await this.readLong(
      `SELECT doc FROM smdb_data.guild_data WHERE guild_id = $1 AND module = $2 AND filename = $3`,
      [guildId, key.module, key.filename]);
    return res.rows[0]?.doc ?? null;
  }

  async listGuilds(): Promise<string[]> {
    const res = await this.readLong(
      `SELECT guild_id FROM smdb_data.guild_ownership WHERE retired_at IS NULL`, []);
    return res.rows.map(row => row.guild_id);
  }

  async listOwnedGuilds(shardIds: number[], shardCount: number): Promise<string[]> {
    const res = await this.readLong(
      `SELECT guild_id FROM smdb_data.guild_ownership
        WHERE retired_at IS NULL AND ((guild_id::bigint >> 22) % $1) = ANY($2)`,
      [shardCount, shardIds]);
    return res.rows.map(row => row.guild_id);
  }

  async listGuildFiles(guildId: string, module?: string): Promise<string[]> {
    // Non-recursive top-level .json parity with fileBackend.listGuildDataFiles;
    // no module means the guild namespace root ('').
    const res = await this.readLong(
      `SELECT filename FROM smdb_data.guild_data
        WHERE guild_id = $1 AND module = $2 AND filename NOT LIKE '%/%' AND filename LIKE '%.json'
       UNION
       SELECT filename FROM smdb_data.guild_append
        WHERE guild_id = $1 AND module = $2 AND filename NOT LIKE '%/%' AND filename LIKE '%.json'
        GROUP BY filename`,
      [guildId, module ?? '']);
    return res.rows.map(row => row.filename);
  }

  async guildFileExists(guildId: string, key: DocKey): Promise<boolean> {
    const res = await this.read(
      `SELECT EXISTS (SELECT 1 FROM smdb_data.guild_data WHERE guild_id = $1 AND module = $2 AND filename = $3)
           OR EXISTS (SELECT 1 FROM smdb_data.guild_append WHERE guild_id = $1 AND module = $2 AND filename = $3) AS present`,
      [guildId, key.module, key.filename]);
    return res.rows[0]?.present === true;
  }

  private async read(text: string, values: unknown[]): Promise<QueryResult> {
    try {
      const res = await this.leaseQuery(text, values, ANSWER_BOUND_MS);
      this.noteSuccess();
      return res;
    } catch (error) {
      this.noteFailure(error);
      throw error;
    }
  }

  /** NB6 decisions 11 and 49: one read of the mirror pass under its own client bound; it takes no flush place (C5). */
  async sharedSelect(text: string, values: unknown[], boundMs: number): Promise<QueryResult> {
    try {
      const res = await this.leaseQuery(text, values, boundMs);
      this.noteSuccess();
      return res;
    } catch (error) {
      this.noteFailure(error);
      throw error;
    }
  }

  /** J2: a read whose answer can be large, on a lease the latch can cut, with no client bound. */
  private async readLong(text: string, values: unknown[]): Promise<QueryResult> {
    let lease: DataLease | undefined;
    try {
      lease = await this.checkout();
      const res = await this.sendOn(lease, text, values, null);
      this.noteSuccess();
      return res;
    } catch (error) {
      if (lease?.cut) throw new OwnStateRefusal('latched', this.lastWhy ?? 'this process stopped writing to that database');
      if (error instanceof OwnStateRefusal) throw error;
      this.noteFailure(error);
      throw error;
    } finally {
      if (lease) this.releaseLease(lease, false);
    }
  }
}

// ============================================================================
// MODULE-PRIVATE SQL BUILDERS
// ============================================================================

/** The size of a statement's text and values as it goes over the wire: UTF-8, and a Buffer's raw bytes. */
export function statementBytes(text: string, values: unknown[]): number {
  return Buffer.byteLength(text) + valueBytes(values);
}

function valueBytes(values: unknown[]): number {
  let bytes = 0;
  for (const v of values) if (v !== null && v !== undefined) bytes += Buffer.isBuffer(v) ? v.length : Buffer.byteLength(String(v));
  return bytes;
}

export function largestStatement(statements: SharedStatement<unknown>[]): number {
  let largest = 0;
  for (const st of statements) largest = Math.max(largest, statementBytes(st.text, st.values));
  return largest;
}

/** NB6 C4: no statement carries more than FLUSH_STATEMENT_BYTES of values. */
export function oversizeFailure(st: SharedStatement<unknown>): { kind: 'failed'; step: 'build'; detail: string } | null {
  const bytes = valueBytes(st.values);
  if (bytes <= FLUSH_STATEMENT_BYTES) return null;
  return { kind: 'failed', step: 'build', detail: `a statement carries ${bytes} bytes of values, over the ${FLUSH_STATEMENT_BYTES} a statement may carry; it was not sent` };
}

/** A shared transaction's statements as built, or the outcome that ends it before they are sent. */
export function sharedPlan<S>(build: () => SharedStatement<S>[] | 'landed' | { stop: S }): SharedStatement<S>[] | SharedTxOutcome<S> {
  let plan: SharedStatement<S>[] | 'landed' | { stop: S };
  try {
    plan = build();
  } catch (error) {
    return { kind: 'failed', step: 'build', detail: error instanceof Error ? error.message : String(error) };
  }
  if (plan === 'landed') return { kind: 'landed' };
  if (!Array.isArray(plan)) return { kind: 'stopped', value: plan.stop };
  for (const st of plan) {
    const oversize = oversizeFailure(st);
    if (oversize) return oversize;
  }
  return plan;
}

interface Statement {
  text: string;
  values: unknown[];
  bytes: number;
  /** The replace mode's graveyard copy, whose answer the flush keeps for its line. */
  copy?: boolean;
}

/**
 * NB5 decision 12 and G7: copies the guild's live rows whose keys the set does not hold into one graveyard batch of its
 * own, numbered above the guild's newest batch, and answers the rows copied and the batch.
 */
const REPLACE_COPY = `WITH batch AS (
    SELECT ${NEW_BATCH_AT} AS at FROM smdb_data.guild_data_graveyard WHERE guild_id = $1),
  docs AS (INSERT INTO smdb_data.guild_data_graveyard (guild_id, module, filename, kind, doc, retired_at, reason)
    SELECT d.guild_id, d.module, d.filename, 'doc', d.doc, (SELECT at FROM batch), $6
      FROM smdb_data.guild_data d
     WHERE d.guild_id = $1 AND (d.module, d.filename) NOT IN (SELECT * FROM unnest($2::text[], $3::text[]))
    RETURNING 1),
  appends AS (INSERT INTO smdb_data.guild_data_graveyard (guild_id, module, filename, kind, doc, retired_at, reason)
    SELECT a.guild_id, a.module, a.filename, 'append', string_agg(a.chunk, '' ORDER BY a.seq), (SELECT at FROM batch), $6
      FROM smdb_data.guild_append a
     WHERE a.guild_id = $1 AND (a.module, a.filename) NOT IN (SELECT * FROM unnest($4::text[], $5::text[]))
     GROUP BY a.guild_id, a.module, a.filename
    RETURNING 1)
  SELECT (SELECT count(*) FROM docs) + (SELECT count(*) FROM appends) AS moved, (SELECT at FROM batch) AS retired_at`;

const REPLACE_DELETE_DATA = `DELETE FROM smdb_data.guild_data WHERE guild_id = $1 AND (module, filename) NOT IN (SELECT * FROM unnest($2::text[], $3::text[]))`;
const REPLACE_DELETE_APPEND = `DELETE FROM smdb_data.guild_append WHERE guild_id = $1 AND (module, filename) NOT IN (SELECT * FROM unnest($2::text[], $3::text[]))`;

/**
 * The flush's statements after its fenced claim: upserts of at most MAX_ROWS_PER_STATEMENT rows and
 * FLUSH_STATEMENT_BYTES of document and key text (a larger row alone), the deletes, and each append buffer as rows of
 * at most FLUSH_STATEMENT_BYTES, in order.
 */
function flushStatements(guildId: string, batch: GuildFlushBatch): Statement[] {
  const out: Statement[] = [];
  const add = (st: { text: string; values: unknown[]; copy?: boolean }) => out.push({ ...st, bytes: statementBytes(st.text, st.values) });
  if (batch.replace) {
    const docModules = batch.replace.docKeys.map(k => k.module);
    const docFiles = batch.replace.docKeys.map(k => k.filename);
    const appendModules = batch.replace.appendKeys.map(k => k.module);
    const appendFiles = batch.replace.appendKeys.map(k => k.filename);
    add({ text: REPLACE_COPY, values: [guildId, docModules, docFiles, appendModules, appendFiles, batch.replace.reason], copy: true });
    add({ text: REPLACE_DELETE_DATA, values: [guildId, docModules, docFiles] });
    add({ text: REPLACE_DELETE_APPEND, values: [guildId, appendModules, appendFiles] });
  }
  let rows: { key: DocKey; doc: string }[] = [];
  let rowBytes = 0;
  for (const row of batch.upserts) {
    const size = Buffer.byteLength(row.doc) + Buffer.byteLength(row.key.module) + Buffer.byteLength(row.key.filename);
    if (rows.length > 0 && (rows.length >= MAX_ROWS_PER_STATEMENT || rowBytes + size > FLUSH_STATEMENT_BYTES)) {
      add(buildUpsert(guildId, rows));
      rows = [];
      rowBytes = 0;
    }
    rows.push(row);
    rowBytes += size;
  }
  if (rows.length > 0) add(buildUpsert(guildId, rows));
  for (const keys of chunk(batch.deletes, MAX_ROWS_PER_STATEMENT)) {
    const tuples = buildKeyTuples(guildId, keys);
    add({ text: `DELETE FROM smdb_data.guild_data WHERE guild_id = $1 AND (module, filename) IN (${tuples.list})`, values: tuples.values });
    add({ text: `DELETE FROM smdb_data.guild_append WHERE guild_id = $1 AND (module, filename) IN (${tuples.list})`, values: tuples.values });
  }
  for (const append of batch.appends) {
    for (const piece of utf8Pieces(append.chunk, FLUSH_STATEMENT_BYTES)) {
      add({
        text: 'INSERT INTO smdb_data.guild_append (guild_id, module, filename, chunk) VALUES ($1, $2, $3, $4)',
        values: [guildId, append.key.module, append.key.filename, piece],
      });
    }
  }
  return out;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function buildUpsert(guildId: string, rows: { key: DocKey; doc: string }[]): { text: string; values: unknown[] } {
  const values: unknown[] = [guildId];
  const tuples = rows.map(row => {
    const m = values.push(row.key.module);
    const f = values.push(row.key.filename);
    const d = values.push(row.doc);
    return `($1, $${m}, $${f}, $${d})`;
  });
  return {
    text: `INSERT INTO smdb_data.guild_data (guild_id, module, filename, doc) VALUES ${tuples.join(', ')} ` +
      `ON CONFLICT (guild_id, module, filename) DO UPDATE SET doc = EXCLUDED.doc, updated_at = now()`,
    values,
  };
}

function buildKeyTuples(guildId: string, keys: DocKey[]): { list: string; values: unknown[] } {
  const values: unknown[] = [guildId];
  const tuples = keys.map(key => {
    const m = values.push(key.module);
    const f = values.push(key.filename);
    return `($${m}, $${f})`;
  });
  return { list: tuples.join(', '), values };
}

function backoffDelay(attempt: number): number {
  const ceiling = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** attempt);
  return Math.floor(Math.random() * ceiling);
}

// ============================================================================
// BOOT-TIME RECOGNITION HELPERS + TTL SWEEP (one-shot connections)
// ============================================================================

/** Thrown when the database cannot be reached, so the recognition guard can
 * tell "no marker" apart from "cannot ask". */
export class PostgresUnreachableError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'PostgresUnreachableError';
    this.cause = cause;
  }
}

/** Thrown when the database answers but is a read-only standby in recovery. */
export class PostgresInRecoveryError extends Error {
  constructor() {
    super('the configured database is in recovery (a read-only standby); point DATA_BACKEND_URL at the primary');
    this.name = 'PostgresInRecoveryError';
  }
}

function isMissingRelation(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === '42P01' || code === '3F000';
}

async function metaClient(config: ClientConfig, bounds: { connectMs: number; statementMs: number } = { connectMs: CONNECT_TIMEOUT_MS, statementMs: STATEMENT_TIMEOUT_MS }): Promise<Client> {
  const client = shortLivedClient({
    connectionTimeoutMillis: bounds.connectMs,
    statement_timeout: bounds.statementMs,
    keepAlive: true,
    ...config,
  });
  try {
    await client.connect();
  } catch (error) {
    await client.end().catch(() => { /* never connected */ });
    throw new PostgresUnreachableError('cannot reach the data backend', error);
  }
  return client;
}

/** Meta 'store_id'; null when reachable but absent, PostgresUnreachableError
 * when the DB cannot be asked, PostgresInRecoveryError from a standby. */
export async function readStoreId(config: ClientConfig): Promise<string | null> {
  const client = await metaClient(config);
  try {
    let res: QueryResult;
    try {
      const recovery = await client.query('SELECT pg_is_in_recovery() AS in_recovery');
      if (recovery.rows[0]?.in_recovery === true) throw new PostgresInRecoveryError();
      res = await client.query(`SELECT value FROM smdb_data.meta WHERE key = 'store_id'`);
    } catch (error) {
      if (error instanceof PostgresInRecoveryError) throw error;
      if (isMissingRelation(error)) return null;
      throw new PostgresUnreachableError('store_id read failed', error);
    }
    if (res.rows.length === 0) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.rows[0].value);
    } catch (error) {
      throw new Error(`its store_id row cannot be read (${jsonProblem(error)})`);
    }
    return typeof parsed === 'string' ? parsed : null;
  } finally {
    await client.end().catch(() => { /* best effort */ });
  }
}

/**
 * NB62: meta 'store_id' and 'store_lineage' in one read, so the lineage is that store's; an empty lineage with no row
 * or an unreadable one. PostgresUnreachableError when the DB cannot be asked.
 */
export async function readStoreLineage(config: ClientConfig): Promise<{ storeId: string | null; lineage: string[] }> {
  const client = await metaClient(config);
  try {
    let res: QueryResult;
    try {
      res = await client.query(`SELECT key, value FROM smdb_data.meta WHERE key IN ('store_id', 'store_lineage')`);
    } catch (error) {
      if (isMissingRelation(error)) return { storeId: null, lineage: [] };
      throw new PostgresUnreachableError('store_lineage read failed', error);
    }
    let storeId: string | null = null;
    let lineage: string[] = [];
    for (const row of res.rows) {
      if (row.key === 'store_lineage') lineage = lineageOf(row.value);
      else if (row.key === 'store_id') {
        let parsed: unknown;
        try { parsed = JSON.parse(row.value); } catch { parsed = null; }
        storeId = typeof parsed === 'string' ? parsed : null;
      }
    }
    return { storeId, lineage };
  } finally {
    await client.end().catch(() => { /* best effort */ });
  }
}

/** NB5F decision 3: the whole move check, connect included; past it the next pass chooses again. */
export const MOVE_CHECK_BOUND_MS = 60_000;

/** NB5F: the reasons a move's check of its target gives, and the line a refusal logs. */
export const moveCheckTexts = {
  markerUnknown: (why: string) => `${why}, so the bot can't confirm which store this machine records`,
  version: (found: string) => `the database holds schema version ${found}, and this bot reads only version ${schemaSpec().version}`,
  older: (v: number) => `the database holds schema version ${v}; the bot of the machine that runs it changes it to ${schemaSpec().version} when it starts, so restart the bot there`,
  empty: "the database holds no tables in smdb_data, so it holds no copy of this bot's store; a move does not provision a database",
  noStoreId: (newer: boolean) => `the database's smdb_data ${matchWords(newer)} but smdb_data.meta holds no store_id row, and this machine records no store id, so this bot can't confirm whose store it is; a move writes no store id`,
  unreadableStoreId: "its store id can't be read (the stored value is not a JSON string)",
  otherStore: (found: string, recorded: string) =>
    `the configured database is not the one this deployment's data lives in (store ${found} vs recorded ${recorded})`,
  incomplete: (detail: string) => `the check of its store could not be completed (${detail})`,
  silent: (seconds: number) => `the database did not answer within ${seconds} s`,
  overBound: `the check of its store did not finish within ${MOVE_CHECK_BOUND_MS / 1000} s`,
  unusable: (cause: string) => `its address can't be used (${cause})`,
  notMoving: (target: string, reason: string) =>
    `[Database] Not moving to ${target}: ${reason}; this process keeps its unsaved changes and stays stopped`,
};

/** Why the backend has no pool for the chosen entry, which pgConfig refused for `cause`. */
function unusableEntry(entry: string, cause: string): string {
  let name = 'the chosen address';
  try {
    name = `the address ${showAddress(normalizeAddress(entry.trim()))}`;
  } catch { /* no URL, so no address to show */ }
  return `${name} can't be used (${cause})`;
}

/** NB5F decision 5: the bootstrap's line when the check passed while the backend is held or latched. */
export function notReadyLine(detail: string): string {
  return `[PostgresBackend] Connected and provisioned; not ready: ${detail}`;
}

export interface MoveCheckSession {
  connect(): Promise<unknown>;
  query(config: QueryConfig): Promise<QueryResult>;
  end(): Promise<unknown>;
}

/** A wait the check gave up: `whole` when the check's own bound cut it, else the statement's answer bound. */
class MoveCheckCut extends Error {
  constructor(readonly whole: boolean, readonly boundMs: number) {
    super('the move check gave up waiting');
  }
}

function markerWhy(error: unknown): string {
  const why = (error as { why?: unknown } | null)?.why;
  return typeof why === 'string' ? why : error instanceof Error ? error.message : String(error);
}

function moveCheckFailure(error: unknown, lastBoundMs: number): string {
  const timedOut = error instanceof Error && error.message === QUERY_TIMEOUT_MESSAGE;
  const cut = error instanceof MoveCheckCut ? error : timedOut ? new MoveCheckCut(lastBoundMs < ANSWER_BOUND_MS, lastBoundMs) : null;
  if (cut?.whole) return moveCheckTexts.overBound;
  if (cut) return moveCheckTexts.incomplete(moveCheckTexts.silent(Math.round(cut.boundMs / 1000)));
  return moveCheckTexts.incomplete(describeFailure(error).detail);
}

/** The store id step: the target must hold the store id this machine records, and a store id at all. */
async function storeIdAnswer(send: Sender['query'], recorded: string | null, newer: boolean): Promise<MoveRefusal | null> {
  const rows = (await send(`SELECT value FROM ONLY smdb_data.meta WHERE key = 'store_id'`)).rows;
  if (rows.length === 0) return recorded ? storeIdRefusal(recorded, newer).reason : moveCheckTexts.noStoreId(newer);
  let stored: unknown;
  try { stored = JSON.parse(String(rows[0]?.value)); } catch { stored = undefined; }
  if (typeof stored !== 'string') return moveCheckTexts.unreadableStoreId;
  if (recorded !== null && stored !== recorded) return moveCheckTexts.otherStore(stored, recorded);
  return null;
}

/**
 * Decision 12 (a) as NB5F decision 3 gives it: the marker read strictly, then on one session NB16's check of the target
 * (inspectStore) and its store id, in one transaction that is rolled back. It writes nothing and makes nothing outside
 * the scratch, which the rollback removes. Null when the target may be written, else why not.
 */
export async function checkMoveTarget(
  entry: string,
  markerStoreId: () => string | null,
  deps: { session(config: ClientConfig): MoveCheckSession } = { session: shortLivedClient },
): Promise<MoveRefusal | null> {
  let recorded: string | null;
  try {
    recorded = markerStoreId();
  } catch (error) {
    return moveCheckTexts.markerUnknown(markerWhy(error));
  }
  const deadline = deadlineIn(MOVE_CHECK_BOUND_MS);
  let client: MoveCheckSession;
  try {
    client = deps.session({
      application_name: 'smdb-move-check',
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
      statement_timeout: STATEMENT_TIMEOUT_MS,
      idle_in_transaction_session_timeout: IDLE_IN_TX_TIMEOUT_MS,
      keepAlive: true,
      ...pgConfig(entry),
    } as ClientConfig);
  } catch (error) {
    return moveCheckTexts.incomplete(describeFailure(error).detail);
  }
  let answered = true;
  let lastBoundMs = ANSWER_BOUND_MS;
  const bounded = async <T>(work: Promise<T>, boundMs: number, whole: boolean): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    const cut = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new MoveCheckCut(whole, boundMs)), boundMs); });
    try {
      return await Promise.race([work, cut]);
    } finally {
      clearTimeout(timer);
    }
  };
  const send = async (text: string, values: unknown[] = []): Promise<QueryResult> => {
    const left = msLeft(deadline);
    if (left < STATEMENT_FLOOR_MS) {
      answered = false;
      throw new MoveCheckCut(true, Math.max(0, left));
    }
    const boundMs = Math.max(1, Math.floor(Math.min(ANSWER_BOUND_MS, left)));
    lastBoundMs = boundMs;
    try {
      return await bounded(client.query({ text, values, query_timeout: boundMs } as QueryConfig), boundMs, boundMs < ANSWER_BOUND_MS);
    } catch (error) {
      if (error instanceof MoveCheckCut || classifyFailure(error).kind !== 'answered') answered = false;
      throw error;
    }
  };
  const rollback = async () => {
    try { await send('ROLLBACK'); } catch { /* the session is ended below */ }
  };
  try {
    try {
      await bounded(client.connect(), Math.max(1, msLeft(deadline)), true);
    } catch (error) {
      answered = false;
      throw error;
    }
    await send('BEGIN');
    const verdict = await inspectStore({ query: send });
    let answer: MoveRefusal | null;
    if (verdict.kind === 'refused') answer = { reason: verdict.refusal.reason, details: verdict.refusal.lines };
    else if (verdict.kind === 'version') {
      const row = parseVersionRow(verdict.found);
      answer = row ? tooNewRefusal(row.v, row.reads).reason : moveCheckTexts.version(verdict.found);
    } else if (verdict.kind === 'older') answer = missingSteps(verdict.v) ? moveCheckTexts.older(verdict.v) : noStepRefusal(verdict.v).reason;
    else if (verdict.kind === 'empty') answer = moveCheckTexts.empty;
    else answer = await storeIdAnswer(send, recorded, verdict.newer !== undefined);
    await rollback();
    return answer;
  } catch (error) {
    if (answered) await rollback();
    return moveCheckFailure(error, lastBoundMs);
  } finally {
    void client.end().catch(() => { /* the server ends a session it lost within its idle bound */ });
  }
}
