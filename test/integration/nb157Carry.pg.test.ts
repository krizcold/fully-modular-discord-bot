import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool, type Client, type QueryResult } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FenceToken } from '../../src/bot/internalSetup/utils/dataBackends/backend';
import { PostgresBackend, type ProvisionVerdict } from '../../src/bot/internalSetup/utils/dataBackends/postgresBackend';
import { _setSchemaSpec, type SchemaSpec } from '../../src/bot/internalSetup/utils/dataBackends/schemaSteps';
import { ClaimStore } from '../../src/bot/internalSetup/fleet/claimStore';
import { claimTimings, type ClaimTimings, type Me, type Pair } from '../../src/bot/internalSetup/fleet/claimRules';
import { processId } from '../../src/bot/internalSetup/fleet/processId';
import { MODULE_STATUS_SQL } from '../../src/bot/internalSetup/utils/moduleApply';
import { setBackendKind } from '../helpers/backendKind';
import { fixedChooser } from '../helpers/fixedDatabase';
import { Hop } from '../helpers/hop';
import { LAYOUT_12, LAYOUT_13, NEW_OP, ROW_10, ROW_12, ROW_13, STEP_10_TO_12 } from '../helpers/nb157Layout';
import {
  BOT_ROLE, botUrl, clientOn, ensureBotRole, grantBot, makeTemplate, newDatabase, shapeSchemas, stopNb16Rig,
  storeSnapshot, urlOf, type Nb16Rig,
} from '../helpers/nb16Rig';
import { heartbeat, me, TIMINGS } from '../helpers/pgClaimRig';
import { untilReady } from '../helpers/pgReady';
import { POSTGRES_IMAGE } from '../helpers/postgres';
import { PG_READY_MS, TIME_SCALE } from '../helpers/time.mjs';

// NB157 P1 and P3 to P12 on real Postgres: a bot whose layout is the stand-in 12 or 13 changes a database of layout 10.
// The bot asks for its backup with its own askSchemaBackup over HTTP, and each case decides what the manager answers.

interface Asked { method: string; path: string; token: unknown; body: { from: number; to: number; database: string; ask: string } }
type Answer = { status: number; body: Record<string, unknown> } | 'no answer';

/** Up before src loads: src/updater reads the manager's address once, when it is loaded. */
const manager = await vi.hoisted(async () => {
  const http = await import('http');
  const state = { asked: [] as Asked[], answer: ((): Answer => 'no answer') as (asked: Asked) => Answer, close: (): void => undefined };
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', chunk => { text += chunk; });
    req.on('end', () => {
      const asked: Asked = { method: String(req.method), path: String(req.url), token: req.headers['x-bot-token'], body: JSON.parse(text || '{}') };
      state.asked.push(asked);
      const answer = state.answer(asked);
      if (answer === 'no answer') {
        req.socket.destroy();
        return;
      }
      res.writeHead(answer.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => resolve()); });
  server.unref();
  state.close = () => { server.close(); };
  process.env.BOT_MANAGER_INTERNAL_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.BOT_ID = 'bot-157';
  process.env.BOT_MANAGER_UPDATE_TOKEN = 'nb157-token';
  return state;
});

// The product's own start is read up to the data layer's verdict: Discord then refuses the token, so no shard is taken.
vi.mock('../../src/bot/internalSetup/fleet/placement', async orig => ({ ...(await orig<any>()), fetchGatewayInfoResult: async () => ({ info: null, error: 'HTTP 401' }) }));
vi.mock('../../src/bot/internalSetup/ingest/ingestService', () => ({
  getIngestService: () => ({ setShardPlan: () => undefined, isStarted: () => false, getClient: () => null, setIdentifyThrottler: () => undefined }),
}));

const PG_IMAGE = process.env.SMDB_TEST_PG_IMAGE || POSTGRES_IMAGE;
const T = 3 * PG_READY_MS + 240_000 * TIME_SCALE;
const G = '880000000000000171';
const R = '880000000000000172';
/** The machine whose manager runs the database. */
const MAIN: Me = { nodeId: 'n-main', nodeName: 'MAIN', processId: processId() };
const OTHER = me('other');

const FILE = 'pre-schema-10-to-12-2027-01-10T18-37-02-114Z.dump';
const SECOND_FILE = 'pre-schema-10-to-12-2027-01-10T18-49-30-000Z.dump';
/** The database as contract.md has the request name it. */
const DATABASE_SQL = `SELECT (extract(epoch FROM pg_postmaster_start_time()) * 1000000)::bigint::text || '|' || (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS name`;

const BY_HAND = 'make a backup of the database, set the bot to Off, update it, set it to Running, then run smdb data change-schema --backup-made in its console';
const W1 = `the database holds schema version 10 and this version of the bot uses 12. The bot of the machine whose Bot Manager runs that database changes it: update the bot there first, then this one. When no Bot Manager runs it: ${BY_HAND}`;
const w2 = (error: string) => `no backup of the database could be made (${error}), so it was not changed. It holds schema version 10 and this version of the bot uses 12. When the Bot Manager can't make one: ${BY_HAND}`;
const WAITS_FOR_BACKUP = 'it waits for the backup that is made before its database is changed to schema version 12';
const CHANGES = 'it changes its database to schema version 12';
const BACKUP_FIRST_LINE = '[PostgresBackend] The database holds schema version 10 and this version of the bot uses 12: the backup is made first';
const BACKUP_MADE_LINE = `[PostgresBackend] The backup ${FILE} is made; changing the database to schema version 12`;
const CHANGED_LINE = '[PostgresBackend] The database was changed from schema version 10 to 12';
const readableLine = (v: number, own: number) => `[PostgresBackend] The database holds schema version ${v}, newer than this version's ${own}, and this version can read it`;
const NOTE = `The database was changed from schema version 10 to 12 for this version. The backup made before it is ${FILE}`;
const rolledBack = (cause: string) => `the change of the database to schema version 12 was rolled back (${cause}); it holds schema version 10 as before`;
const LOCK_TIMEOUT = 'canceling statement due to lock timeout';
const failedLine = (message: string, next: number) => `[PostgresBackend] The change to schema version 12 failed (${message}) and was rolled back; try ${next} of 10 follows`;
const failedText = (message: string, next: number) => `the change of its database to schema version 12 failed (${message}); try ${next} of 10 follows`;
const tenFailed = (message: string) => rolledBack(`10 tries failed, the last one because ${message}`);
/** Every character of a text as itself in a RegExp. */
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

let rig: Nb16Rig;
let lines: string[];
const ending: Array<() => Promise<unknown>> = [];

beforeAll(async () => {
  const container = await new PostgreSqlContainer(PG_IMAGE).start();
  const admin = new Pool({ connectionString: container.getConnectionUri(), max: 4 });
  admin.on('error', () => undefined);
  rig = { container, admin, pools: new Map() };
  await ensureBotRole(rig);
  await makeTemplate(rig);
}, PG_READY_MS + 240_000 * TIME_SCALE);
afterAll(async () => {
  manager.close();
  await stopNb16Rig(rig);
});
beforeEach(() => {
  lines = [];
  manager.asked.length = 0;
  manager.answer = () => done();
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
  }
});
afterEach(async () => {
  await endAll();
  _setSchemaSpec(null);
  delete process.env.DATA_BACKEND_URL;
  vi.restoreAllMocks();
});

async function endAll(): Promise<void> {
  for (const end of ending.splice(0).reverse()) await end();
}
const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

// ---------------------------------------------------------------------------------------------------------------------
// The manager, the bots and the databases
// ---------------------------------------------------------------------------------------------------------------------

const done = (file = FILE, endedAgoMs = 1_000): Answer => ({ status: 200, body: { success: true, state: 'done', file, endedAgoMs } });
const says = (body: Record<string, unknown>): Answer => ({ status: 200, body: { success: true, ...body } });
/** How many backups were asked for: a request that is repeated keeps its id. */
const backupsAsked = () => new Set(manager.asked.map(a => a.body.ask)).size;

let schemaBackup: Promise<typeof import('../../src/bot/internalSetup/utils/schemaBackup')> | null = null;
/** Loaded inside the cases, so the file loads before the module exists; one copy for all of them. */
const loadSchemaBackup = () => (schemaBackup ??= import('../../src/bot/internalSetup/utils/schemaBackup'));

/** Runs a part of a case as the version of the bot that has this layout; what it starts must have its verdict before it ends. */
async function as<X>(spec: SchemaSpec, run: () => Promise<X>): Promise<X> {
  _setSchemaSpec(spec);
  try {
    return await run();
  } finally {
    _setSchemaSpec(null);
  }
}

type Work = { state: string; text: string } | null;
/** The state and its text, given as one object or as two values. */
function workOf(args: unknown[]): Work {
  const [first, second] = args;
  if (first === null || first === undefined) return null;
  if (typeof first === 'string') return { state: first, text: String(second) };
  const given = first as { state?: unknown; text?: unknown; detail?: unknown };
  return { state: String(given.state), text: String(given.text ?? given.detail) };
}

interface Bot { backend: PostgresBackend; work: Work[] }
interface BotOptions { nodeId?: string; storeId?: string }

/** A bot that can ask its manager for a backup, not started. */
async function newBot(url: string, opts: BotOptions = {}): Promise<Bot> {
  const { askSchemaBackup } = await loadSchemaBackup();
  const backend = new PostgresBackend({
    chooser: fixedChooser(url), nodeId: opts.nodeId ?? MAIN.nodeId, markerStoreId: () => opts.storeId ?? null, backup: askSchemaBackup,
  });
  const work: Work[] = [];
  backend.onSchemaWork((...args: unknown[]) => { work.push(workOf(args)); });
  ending.push(() => backend.stop());
  return { backend, work };
}

async function startBot(url: string, opts: BotOptions = {}): Promise<Bot> {
  const bot = await newBot(url, opts);
  bot.backend.start();
  return bot;
}

async function serves(backend: PostgresBackend): Promise<void> {
  expect(await backend.provisionVerdict()).toEqual({ state: 'provisioned' });
  await untilReady(backend);
  expect(backend.servesData()).toBe(true);
}

/** A bot of the product's layout, 10, that needs no backup. */
async function version10(url: string, nodeId = MAIN.nodeId): Promise<PostgresBackend> {
  const backend = new PostgresBackend({ chooser: fixedChooser(url), nodeId });
  ending.push(() => backend.stop());
  backend.start();
  await serves(backend);
  return backend;
}

/** The reason and the fix of a start that refused, with the bot ended. */
async function refusal(bot: Bot): Promise<{ reason: string; fix: string }> {
  const verdict: ProvisionVerdict = await bot.backend.provisionVerdict();
  if (verdict.state !== 'shape') throw new Error(`the start answered ${JSON.stringify(verdict)}`);
  expect(bot.backend.servesData()).toBe(false);
  await endAll();
  return verdict;
}

const renew = (s: ClaimStore, who: Me, pairs: Pair[], ttlMs: number) => s.renew({ me: who, pairs, ttlMs, heartbeat: heartbeat() });
const tokenOf = (who: Me, p: Pair): FenceToken => ({ nodeId: who.nodeId, claim: p.claim, processId: who.processId, shardId: p.shardId, shardCount: p.shardCount });
const doc = (filename: string, text: string) => ({ key: { module: 'm', filename }, doc: text });
const metaValue = async (pool: Pool, key: string): Promise<string | undefined> => (await pool.query('SELECT value FROM smdb_data.meta WHERE key = $1', [key])).rows[0]?.value;
const versionRow = (pool: Pool) => metaValue(pool, 'schema_version');
const changeRow = (pool: Pool) => metaValue(pool, 'schema_change');
const databaseName = async (pool: Pool): Promise<string> => (await pool.query(DATABASE_SQL)).rows[0].name;
const storeIdOf = async (pool: Pool) => JSON.parse(String(await metaValue(pool, 'store_id'))) as string;

function claimsOn(url: string, timings: ClaimTimings = TIMINGS): ClaimStore {
  const store = new ClaimStore(url, timings);
  ending.push(() => store.end());
  return store;
}

/** The heartbeat that makes a process the one that served last on its machine. */
async function beat(url: string, who: Me): Promise<void> {
  await renew(claimsOn(url), who, [], TIMINGS.ttlMs);
}

interface Filled { claims: ClaimStore; pair: Pair; token: FenceToken }
/** Rows in every table of layout 10: the bot's own writes for the claims and the guild, the statements for the rest. */
async function fill(pool: Pool, backend: PostgresBackend, url: string, who: Me, timings: ClaimTimings = TIMINGS): Promise<Filled> {
  const claims = claimsOn(url, timings);
  await renew(claims, who, [], timings.ttlMs);
  const got = await claims.take({ me: who, capacity: 4, ttlMs: timings.ttlMs, boot: true, known: [], localCount: 1, reserve: false });
  if (got.kind !== 'done' || got.taken.length !== 1) throw new Error(`the take answered ${JSON.stringify(got)}`);
  const pair = got.taken[0].pair;
  await renew(claims, who, [pair], timings.ttlMs);
  const token = tokenOf(who, pair);
  expect((await backend.hydrateGuild(G, token)).ok).toBe(true);
  expect(await backend.flushGuild(G, {
    upserts: [doc('a.json', '{"from":"ten"}')], deletes: [], appends: [{ key: { module: 'm', filename: 's.jsonl' }, chunk: 'one\n' }],
  }, token)).toEqual({ ok: true });
  await pool.query(`INSERT INTO smdb_data.identify_slots (bucket, last_at, process_id) VALUES (0, now(), 'p-old')`);
  await pool.query(`INSERT INTO smdb_data.guild_data_graveyard (guild_id, module, filename, kind, doc, retired_at, reason) VALUES ('1', 'm', 'x.json', 'doc', '{}', 5, 'test')`);
  await pool.query(
    `INSERT INTO smdb_data.guild_requests (id, guild_id, shard_count, shard_id, for_process, op, body, requested_by, state, claim_by, answer_by, reply, done_at)
     VALUES ($1, $2, 1, 0, 'p-old', 'write', '', 'OLD', 'done', now(), now(), '{"ok":true}', now())`, [randomUUID(), G]);
  await pool.query(`INSERT INTO smdb_data.shared_docs (key, body, sha, rev, updated_by) VALUES ('global/m/d.json', '{}', 's1', 1, 'OLD')`);
  await pool.query(`INSERT INTO smdb_data.shared_lines (key, id, line) VALUES ('global/m/l.jsonl', $1, 'l')`, [randomUUID()]);
  await pool.query(`INSERT INTO smdb_data.shared_modules (module, sha, rev, file_count, bytes, updated_by) VALUES ('mod', 's1', 1, 1, 1, 'OLD')`);
  await pool.query(`INSERT INTO smdb_data.shared_module_files (module, rel, bytes, mode) VALUES ('mod', 'index.js', 'x', 420)`);
  await pool.query(MODULE_STATUS_SQL, ['mod', who.nodeId, who.nodeName, 's1', 'applied', null, '2026-12-26T10:00:00.000Z', who.processId, 1]);
  await pool.query('INSERT INTO smdb_data.shared_ops (id) VALUES ($1)', [randomUUID()]);
  return { claims, pair, token };
}

type Rows = Record<string, Array<Record<string, unknown>>>;
/** Every row of every table, a partitioned table read through its parent. */
async function rowsOf(pool: Pool): Promise<Rows> {
  const tables = (await pool.query(
    `SELECT c.relname::text AS name FROM pg_class c WHERE c.relnamespace = 'smdb_data'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition ORDER BY 1`)).rows;
  const out: Rows = {};
  for (const { name } of tables) out[name] = (await pool.query(`SELECT to_jsonb(x) AS r FROM smdb_data."${name}" x ORDER BY to_jsonb(x)::text`)).rows.map(r => r.r);
  return out;
}

const ADDED: Record<string, string[]> = { shared_module_status: ['running', 'running_seq'], shared_modules: ['pinned'], shared_docs: ['note'] };
const isSchemaRow = (key: unknown) => /^schema_/.test(String(key));
/** The rows as layout 10 has them: without the columns, the table and the rows of meta that a change adds. */
function asLayout10(rows: Rows): Rows {
  const out: Rows = {};
  for (const [table, list] of Object.entries(rows)) {
    if (table === 'module_notes') continue;
    const kept = table === 'meta' ? list.filter(r => !isSchemaRow(r.key)) : list;
    out[table] = kept
      .map(r => Object.fromEntries(Object.entries(r).filter(([column]) => !ADDED[table]?.includes(column))))
      .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  }
  return out;
}

interface Made { pool: Pool; url: string; rows: Rows; pair: Pair; token: FenceToken }
/** A store that a version 10 bot of this machine served and filled, and ended. */
async function madeBy10(db: string): Promise<Made> {
  const pool = await newDatabase(rig, db, 'store');
  const url = urlOf(rig, db);
  const ten = await version10(url);
  const { pair, token } = await fill(pool, ten, url, MAIN);
  await endAll();
  const rows = await rowsOf(pool);
  expect(Object.keys(rows)).toHaveLength(17);
  for (const [table, list] of Object.entries(rows)) expect(list.length, `${table} holds a row`).toBeGreaterThan(0);
  expect(await versionRow(pool)).toBe(ROW_10);
  return { pool, url, rows, pair, token };
}

/** PostgreSQL 18 also keeps relallfrozen by itself, which the rig's own list does not name. */
async function snapshot(pool: Pool): Promise<unknown> {
  return JSON.parse(JSON.stringify(await storeSnapshot(pool)).replace(/\\"relallfrozen\\": -?\d+, /g, ''));
}

/** The whole catalog of smdb_data by name, without OIDs and without the order of columns. */
async function shapeOf(pool: Pool): Promise<Record<string, unknown[]>> {
  const reads: Record<string, string> = {
    relations: `SELECT c.relname, c.relkind, c.relpersistence, c.relispartition, c.relrowsecurity, am.amname, pg_get_expr(c.relpartbound, c.oid) AS bound,
        (SELECT string_agg(p.relname, ',' ORDER BY p.relname) FROM pg_inherits h JOIN pg_class p ON p.oid = h.inhparent WHERE h.inhrelid = c.oid) AS parents
      FROM pg_class c LEFT JOIN pg_am am ON am.oid = c.relam WHERE c.relnamespace = 'smdb_data'::regnamespace`,
    columns: `SELECT c.relname, a.attname, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull, a.attidentity, a.attgenerated, a.attstorage,
        l.collname, pg_get_expr(d.adbin, d.adrelid) AS filled
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        LEFT JOIN pg_collation l ON l.oid = a.attcollation
      WHERE c.relnamespace = 'smdb_data'::regnamespace AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped`,
    constraints: `SELECT c.relname, k.conname, k.contype, k.convalidated, pg_get_constraintdef(k.oid) AS def
      FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid WHERE c.relnamespace = 'smdb_data'::regnamespace`,
    indexes: `SELECT c.relname, i.indisvalid, i.indisunique, pg_get_indexdef(i.indexrelid) AS def
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relnamespace = 'smdb_data'::regnamespace`,
    sequences: `SELECT c.relname, format_type(s.seqtypid, NULL) AS type, s.seqstart::text, s.seqincrement::text, s.seqmin::text, s.seqmax::text, s.seqcache::text, s.seqcycle
      FROM pg_sequence s JOIN pg_class c ON c.oid = s.seqrelid WHERE c.relnamespace = 'smdb_data'::regnamespace`,
    triggers: `SELECT c.relname, t.tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = 'smdb_data'::regnamespace`,
  };
  const out: Record<string, unknown[]> = {};
  for (const [name, text] of Object.entries(reads)) out[name] = (await pool.query(text)).rows.map(r => JSON.stringify(r)).sort();
  return out;
}

const withStep = (statements: (s: string) => string[], ddl: SchemaSpec['ddl'] = LAYOUT_12.ddl): SchemaSpec =>
  ({ ...LAYOUT_12, ddl, steps: [{ from: 10, to: 12, statements }] });

const changeRowText = (backup: string | null, to = 12, node = MAIN.nodeId) => JSON.stringify({ from: 10, to, node, backup });

/** The store is changed to layout 12, whole, and no row of layout 10 is lost or altered. */
async function expectChanged(made: Made, file = FILE): Promise<void> {
  expect(await versionRow(made.pool)).toBe(ROW_12);
  expect(await changeRow(made.pool)).toBe(changeRowText(file));
  expect(asLayout10(await rowsOf(made.pool))).toEqual(asLayout10(made.rows));
  expect(await shapeSchemas(made.pool)).toEqual([]);
}

/** A bot of layout 12 carries the store and serves it. */
async function carryTo12(url: string): Promise<Bot> {
  return as(LAYOUT_12, async () => {
    const bot = await startBot(url);
    await serves(bot.backend);
    return bot;
  });
}

type Send = (lease: unknown, text: string, values: unknown[], boundMs: number | null, ...rest: unknown[]) => Promise<QueryResult>;
/** Puts `act` around each statement of the backend; `send` sends it, `kill` ends its session from a second connection. */
function around(backend: PostgresBackend, act: (text: string, send: () => Promise<QueryResult>, kill: () => Promise<void>) => Promise<QueryResult>): void {
  const inner = backend as unknown as { sendOn: Send };
  const real = inner.sendOn.bind(backend);
  inner.sendOn = (lease, text, values, boundMs, ...rest) => act(text, () => real(lease, text, values, boundMs, ...rest), async () => {
    const { pid } = (await real(lease, 'SELECT pg_backend_pid() AS pid', [], 40_000)).rows[0];
    await rig.admin.query('SELECT pg_terminate_backend($1)', [pid]);
    await vi.waitFor(async () => {
      expect((await rig.admin.query('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [pid])).rows).toEqual([]);
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The product's own start, as a process of its own
// ---------------------------------------------------------------------------------------------------------------------

const ROOT = process.env.DATA_DIR as string;

/** This machine's /data as a bot has it that serves from Postgres; the marker names a store or none yet. */
function freshMachine(storeId: string | null): void {
  for (const name of fs.readdirSync(ROOT)) fs.rmSync(path.join(ROOT, name), { recursive: true, force: true });
  fs.writeFileSync(path.join(ROOT, '.backend.json'), JSON.stringify({ live: 'postgres', storeId, flippedAt: 1 }, null, 2));
}

interface Product {
  backend: PostgresBackend;
  status(): { state: string; refusalReason: string | null; waitReason: string | null };
  /** What the bot reports once it is online without a shard. */
  online(): { state: string; detail?: string };
  end(): Promise<void>;
}

/** initDataBackendLayer and bootShards on modules of their own, so each start is another process of one machine. */
async function productStart(url: string, spec: SchemaSpec | null): Promise<Product> {
  await loadSchemaBackup();
  vi.resetModules();
  const steps = await import('../../src/bot/internalSetup/utils/dataBackends/schemaSteps');
  const { initDataBackendLayer, getDataBootStatus } = await import('../../src/bot/internalSetup/utils/dataBackends/boot');
  const { getGuildDataBackend } = await import('../../src/bot/internalSetup/utils/dataManager');
  const state = await import('../../src/bot/internalSetup/fleet/discordState');
  const { bootShards } = await import('../../src/bot/internalSetup/fleet/shardBoot');
  steps._setSchemaSpec(spec);
  setBackendKind('postgres');
  process.env.DATA_BACKEND_URL = url;
  initDataBackendLayer();
  const backend = getGuildDataBackend() as unknown as PostgresBackend;
  void bootShards().catch(() => undefined);
  const end = async () => {
    await backend.stop();
    state._resetDiscordState();
  };
  ending.push(end);
  return {
    backend,
    status: getDataBootStatus,
    online: () => {
      state.noteTokenRefused(false);
      state.noteEmptyPlan();
      state.noteBootEnded();
      return state.discordState();
    },
    end,
  };
}

async function untilState(product: Product, state: 'serving'): Promise<void> {
  await vi.waitFor(() => { expect(product.status().state).toMatch(/^(serving|refused)$/); }, { timeout: PG_READY_MS, interval: 100 });
  expect(product.status()).toMatchObject({ state });
}
/** Waits for a point of the change; a bot that refuses never reaches it. */
async function reaches(product: Product, point: Promise<void>): Promise<void> {
  let ended = false;
  const refused = (async () => {
    while (!ended && product.status().state !== 'refused') await sleep(100);
    if (!ended) throw new Error(`the bot refused its database: ${product.status().refusalReason}`);
  })();
  try {
    await Promise.race([point, refused]);
  } finally {
    ended = true;
  }
}
const untilNote = (product: Product) => vi.waitFor(() => {
  expect(product.online()).toMatchObject({ state: 'online', detail: expect.stringContaining(NOTE) });
}, { timeout: 30_000 * TIME_SCALE, interval: 100 });

/** A machine whose version 10 served this store once, and the store with its rows. */
async function servedMachine(db: string): Promise<Made> {
  const made = await madeBy10(db);
  freshMachine(null);
  await made.pool.query('DELETE FROM smdb_data.shard_nodes');
  const ten = await productStart(made.url, null);
  await untilState(ten, 'serving');
  await endAll();
  return { ...made, rows: await rowsOf(made.pool) };
}

async function hopTo(db: string): Promise<{ hop: Hop; url: string }> {
  const target = new URL(urlOf(rig, db));
  const hop = new Hop({ host: target.hostname, port: Number(target.port) });
  const port = await hop.listen();
  ending.push(() => hop.close());
  target.hostname = '127.0.0.1';
  target.port = String(port);
  return { hop, url: target.toString() };
}

// ---------------------------------------------------------------------------------------------------------------------

describe('P1: a store of layout 10 with rows in every table', () => {
  it('is backed up once and changed by version 12, with its rows the same and the catalog of a new store', async () => {
    const made = await madeBy10('nb157c_p1');
    const { pool, url } = made;
    // The first answer is that the dump still runs: the bot repeats the same request.
    manager.answer = () => (manager.asked.length === 1 ? says({ state: 'running' }) : done());

    const bot = await carryTo12(url);

    expect(manager.asked).toHaveLength(2);
    const database = await databaseName(pool);
    const ask = manager.asked[0].body.ask;
    expect(ask).toMatch(/^[a-z0-9-]{8,64}$/);
    for (const asked of manager.asked) {
      expect(asked).toEqual({ method: 'POST', path: '/api/bots/bot-157/schema-backup', token: 'nb157-token', body: { from: 10, to: 12, database, ask } });
    }

    await expectChanged(made);
    const after = await rowsOf(pool);
    expect(after.shared_modules).toEqual([expect.objectContaining({ module: 'mod', pinned: false })]);
    expect(after.shared_module_status).toEqual([expect.objectContaining({ module: 'mod', running: null, running_seq: null })]);
    expect(after.module_notes).toEqual([]);
    expect(await metaValue(pool, `schema_reader:${MAIN.nodeId}`)).toBe(JSON.stringify({ v: 12, process: MAIN.processId }));
    expect(after.meta.map(r => r.key).filter(isSchemaRow).sort()).toEqual(['schema_change', `schema_reader:${MAIN.nodeId}`, 'schema_version']);

    expect(lines.filter(line => [BACKUP_FIRST_LINE, BACKUP_MADE_LINE, CHANGED_LINE].includes(line))).toEqual([BACKUP_FIRST_LINE, BACKUP_MADE_LINE, CHANGED_LINE]);
    expect(lines.filter(line => line.includes(' of 10 follows'))).toEqual([]);
    await vi.waitFor(() => { expect(bot.work.at(-1)).toBeNull(); });
    const told = bot.work.map(w => (w ? `${w.state}: ${w.text}` : null)).filter((w, i, all) => w !== all[i - 1]);
    expect(told).toEqual([`starting: ${WAITS_FOR_BACKUP}`, `starting: ${CHANGES}`, null]);

    const fresh = await newDatabase(rig, 'nb157c_p1new', 'empty');
    await as(LAYOUT_12, async () => { await serves((await startBot(urlOf(rig, 'nb157c_p1new'))).backend); });
    expect(await shapeOf(pool)).toEqual(await shapeOf(fresh));
    expect(await changeRow(fresh)).toBeUndefined();
    expect(backupsAsked()).toBe(1);
  }, T);
});

describe('P3: back to version 10 after the change, and again version 12', () => {
  it('version 10 saves into the changed store; version 12 then serves without a second backup and takes no old value as current', async () => {
    const { pool, url, pair, token } = await madeBy10('nb157c_p3');
    await carryTo12(url);
    await endAll();
    /** What version 12 takes as the running version: `running` counts only beside the seq it was written with. */
    const current = async () => Object.fromEntries((await pool.query(
      `SELECT node_id, CASE WHEN running_seq = seq THEN running END AS current FROM smdb_data.shared_module_status ORDER BY node_id`)).rows.map(r => [r.node_id, r.current]));
    await pool.query(`UPDATE smdb_data.shared_module_status SET running = 's1', running_seq = seq`);
    expect(await current()).toEqual({ [MAIN.nodeId]: 's1' });
    lines.length = 0;

    const ten = await version10(url);
    expect(lines).toContain(readableLine(12, 10));
    const claims = claimsOn(url);
    expect((await renew(claims, MAIN, [pair], TIMINGS.ttlMs)).rows).toEqual([expect.objectContaining({ shardId: 0, claim: pair.claim, mine: true })]);
    expect(await ten.hydrateGuild(G, token)).toEqual({ ok: true, docs: [doc('a.json', '{"from":"ten"}')], appendKeys: [{ module: 'm', filename: 's.jsonl' }] });
    expect(await ten.flushGuild(G, { upserts: [doc('a.json', '{"from":"ten again"}')], deletes: [], appends: [{ key: { module: 'm', filename: 's.jsonl' }, chunk: 'two\n' }] }, token)).toEqual({ ok: true });
    expect((await ten.hydrateGuild(R, token)).ok).toBe(true);
    expect(await ten.flushGuild(R, { upserts: [doc('r.json', '{"r":1}')], deletes: [], appends: [] }, token)).toEqual({ ok: true });
    const retired = await ten.retireGuild(R, 'test', token);
    if (!retired.ok) throw new Error(`the retire answered ${JSON.stringify(retired)}`);
    expect(await ten.restoreGuild(R, retired.retiredAt, token, () => null, process.hrtime.bigint() + 40_000_000_000n)).toMatchObject({ ok: true, copied: 1 });
    expect((await pool.query(MODULE_STATUS_SQL, ['mod', MAIN.nodeId, MAIN.nodeName, 's2', 'applied', null, '2026-12-26T11:00:00.000Z', MAIN.processId, 2])).rowCount).toBe(1);
    expect((await pool.query(MODULE_STATUS_SQL, ['mod', OTHER.nodeId, OTHER.nodeName, 's2', 'applied', null, '2026-12-26T11:00:00.000Z', OTHER.processId, 1])).rowCount).toBe(1);
    await pool.query(
      `INSERT INTO smdb_data.guild_requests (id, guild_id, shard_count, shard_id, for_process, op, body, requested_by, claim_by, answer_by)
       VALUES ($1, $2, 1, 0, $3, $4, 'kept', 'TWELVE', now() + interval '1 hour', now() + interval '1 hour')`, [randomUUID(), G, MAIN.processId, NEW_OP]);
    await endAll();
    const saved = await rowsOf(pool);
    lines.length = 0;

    await carryTo12(url);
    expect(backupsAsked()).toBe(1);
    expect(lines).not.toContain(CHANGED_LINE);
    expect(asLayout10(await rowsOf(pool))).toEqual(asLayout10(saved));
    expect(await versionRow(pool)).toBe(ROW_12);
    expect((await pool.query('SELECT running, running_seq::int AS written, seq::int AS seq FROM smdb_data.shared_module_status WHERE node_id = $1', [MAIN.nodeId])).rows)
      .toEqual([{ running: 's1', written: 1, seq: 2 }]);
    expect(await current()).toEqual({ [MAIN.nodeId]: null, [OTHER.nodeId]: null });
  }, T);
});

describe('P4: another machine serves with version 10 all through the change', () => {
  it('its saves and renewals succeed, no claim lapses, and no statement waits longer than the change may hold its locks', async () => {
    const db = 'nb157c_p4';
    const pool = await newDatabase(rig, db, 'store');
    const url = urlOf(rig, db);
    await version10(url);
    await beat(url, MAIN);
    await endAll();

    // The shortest takeover delay: a claim is served for 10 s after its last renewal.
    const timings = claimTimings(15);
    const ten = await version10(url, OTHER.nodeId);
    const { claims, pair, token } = await fill(pool, ten, url, OTHER, timings);
    const waits = { save: [] as number[], status: [] as number[], renewal: [] as number[] };
    const wrong: string[] = [];
    let running = true;
    const loop = async (into: number[], pauseMs: number, send: (n: number) => Promise<string | null>) => {
      for (let n = 2; running; n += 1) {
        const from = performance.now();
        const error = await send(n).catch((e: unknown) => String(e));
        into.push(performance.now() - from);
        if (error !== null) wrong.push(error);
        await sleep(pauseMs);
      }
    };
    let renewedAt = performance.now();
    const gaps: number[] = [];
    const loops = [
      loop(waits.save, 20, async n => {
        const out = await ten.flushGuild(G, { upserts: [doc('n.json', `{"n":${n}}`)], deletes: [], appends: [] }, token);
        return out.ok ? null : JSON.stringify(out);
      }),
      loop(waits.status, 20, async n => {
        const out = await pool.query(MODULE_STATUS_SQL, ['mod', OTHER.nodeId, OTHER.nodeName, 's1', 'applied', null, '2026-12-26T10:00:00.000Z', OTHER.processId, n]);
        return out.rowCount === 1 ? null : `the status write changed ${out.rowCount} rows`;
      }),
      loop(waits.renewal, 250, async () => {
        const { rows } = await renew(claims, OTHER, [pair], timings.ttlMs);
        gaps.push(performance.now() - renewedAt);
        renewedAt = performance.now();
        return rows.some(r => r.mine && r.claim === pair.claim && !r.released) ? null : `the renewal answered ${JSON.stringify(rows)}`;
      }),
    ];
    await sleep(500);
    // The change keeps the locks of its first statements for 2.5 s.
    const slow = withStep(s => [...STEP_10_TO_12.statements(s), 'SELECT pg_sleep(2.5)']);
    try {
      await as(slow, async () => { await serves((await startBot(url)).backend); });
      await sleep(500);
    } finally {
      running = false;
      await Promise.all(loops);
    }

    const longest = Object.fromEntries(Object.entries(waits).map(([name, list]) => [name, Math.round(Math.max(...list))]));
    process.stdout.write(`[P4] longest wait in ms: ${JSON.stringify(longest)}; longest time between two renewals: ${Math.round(Math.max(...gaps))}\n`);
    expect(wrong).toEqual([]);
    expect(longest.save).toBeLessThan(5_000);
    expect(longest.renewal).toBeLessThan(5_000);
    expect(longest.status, 'the change ran beside these writes').toBeGreaterThan(2_000);
    expect(longest.status).toBeLessThan(6_000);
    expect(Math.max(...gaps)).toBeLessThan(timings.deadlineMs);
    expect(await versionRow(pool)).toBe(ROW_12);
    expect((await pool.query('SELECT claim::int AS claim, holder_process, released FROM smdb_data.shard_claims')).rows).toEqual([{ claim: pair.claim, holder_process: OTHER.processId, released: false }]);
    expect(ten.servesData()).toBe(true);
    expect((await pool.query(`SELECT doc FROM smdb_data.guild_data WHERE guild_id = $1 AND filename = 'n.json'`, [G])).rows[0].doc).toBe(`{"n":${waits.save.length + 1}}`);
  }, T);
});

describe('P5: without a backup nothing changes', () => {
  /** The bot starts and waits with this text; the store is as it was. */
  async function waitsWith(made: Made, answer: (asked: Asked) => Answer, text: string | RegExp, boundMs = 60_000 * TIME_SCALE): Promise<Bot> {
    const before = await snapshot(made.pool);
    manager.answer = answer;
    const bot = await startBot(made.url);
    await vi.waitFor(() => { expect(bot.work.at(-1)).toMatchObject({ state: 'waiting' }); }, { timeout: boundMs, interval: 200 });
    const told = bot.work.at(-1)!.text;
    if (typeof text === 'string') expect(told).toBe(text);
    else expect(told).toMatch(text);
    expect(told.length).toBeLessThan(500);
    expect(manager.asked.length).toBeGreaterThan(0);
    expect(bot.backend.servesData()).toBe(false);
    expect(await snapshot(made.pool)).toEqual(before);
    return bot;
  }

  const NO_SPACE = 'there is not enough free disk space for a dump';
  it.each([
    ['refused', 'nb157c_p5a', () => says({ state: 'refused', reason: NO_SPACE }), w2(NO_SPACE)],
    ['failed', 'nb157c_p5b', () => says({ state: 'failed', error: 'pg_dump ended with code 1' }), w2('pg_dump ended with code 1')],
    ['made by a manager that does not run this database', 'nb157c_p5c', () => says({ state: 'other-database' }), W1],
    ['asked of a manager that does not know the request', 'nb157c_p5d', (): Answer => ({ status: 404, body: { success: false, error: 'Not found' } }),
      /^no backup of the database could be made \(this machine's Bot Manager does not know this request\), so it was not changed\. It holds schema version 10 and this version of the bot uses 12\. Update the Bot Manager first, then the bot\.?$/],
  ])('a backup %s', async (_name, db, answer, text) => {
    const made = await madeBy10(db);
    await as(LAYOUT_12, async () => {
      const bot = await waitsWith(made, answer, text);
      await endAll();
      expect(await bot.backend.provisionVerdict()).toEqual({ state: 'stopped' });
      expect(await versionRow(made.pool)).toBe(ROW_10);
      expect(await shapeSchemas(made.pool)).toEqual([]);
    });
  }, T);

  it('a manager that runs another database on the same server makes no backup for this one', async () => {
    const managed = await databaseName(await newDatabase(rig, 'nb157c_p5h_managed', 'empty'));
    const made = await madeBy10('nb157c_p5h');
    const asked = await databaseName(made.pool);
    expect(asked.split('|')[0]).toBe(managed.split('|')[0]);
    await as(LAYOUT_12, async () => {
      await waitsWith(made, ({ body }) => (body.database === managed ? done() : says({ state: 'other-database' })), W1);
      await endAll();
    });
    expect(manager.asked.map(a => a.body.database)).toEqual([asked]);
    expect(await versionRow(made.pool)).toBe(ROW_10);
  }, T);

  it('no answer for 2 minutes', async () => {
    const made = await madeBy10('nb157c_p5e');
    await as(LAYOUT_12, async () => {
      const from = performance.now();
      const bot = await waitsWith(made, () => 'no answer', new RegExp(`^${literal(w2('@')).replace('@', '.{1,150}')}$`), 300_000 * TIME_SCALE);
      expect(performance.now() - from).toBeGreaterThan(115_000);
      expect(bot.work[0]).toEqual({ state: 'starting', text: WAITS_FOR_BACKUP });
      expect(backupsAsked()).toBe(1);
    });
  }, T);

  it('a bot without a manager is held with the reason and the fix', async () => {
    const { pool, url } = await madeBy10('nb157c_p5f');
    const before = await snapshot(pool);
    await loadSchemaBackup();
    const names = ['BOT_MANAGER_INTERNAL_URL', 'BOT_ID', 'BOT_MANAGER_UPDATE_TOKEN'];
    const saved = names.map(name => process.env[name]);
    for (const name of names) delete process.env[name];
    vi.resetModules();
    try {
      const steps = await import('../../src/bot/internalSetup/utils/dataBackends/schemaSteps');
      const fresh = await import('../../src/bot/internalSetup/utils/dataBackends/postgresBackend');
      const { askSchemaBackup } = await import('../../src/bot/internalSetup/utils/schemaBackup');
      steps._setSchemaSpec(LAYOUT_12);
      const backend = new fresh.PostgresBackend({ chooser: fixedChooser(url), nodeId: MAIN.nodeId, backup: askSchemaBackup });
      ending.push(() => backend.stop());
      backend.start();
      expect(await backend.provisionVerdict()).toEqual({
        state: 'shape',
        reason: 'the database holds schema version 10 and this version of the bot uses 12. This bot has no Bot Manager to make the backup that comes first, so nothing was changed',
        fix: "Make a backup of the database with your own tool, run smdb data change-schema --backup-made in the bot's console, then restart the bot",
      });
      await endAll();
    } finally {
      names.forEach((name, i) => { process.env[name] = saved[i]; });
    }
    expect(manager.asked).toEqual([]);
    expect(await snapshot(pool)).toEqual(before);
  }, T);

  it('a bot that waits for another machine serves by itself once the database was changed there', async () => {
    const made = await madeBy10('nb157c_p5g');
    await as(LAYOUT_12, async () => {
      const bot = await waitsWith(made, () => says({ state: 'other-database' }), W1);
      const client = await made.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT pg_advisory_xact_lock(hashtext('smdb_data_bootstrap'))`);
        for (const text of STEP_10_TO_12.statements('smdb_data')) await client.query(text);
        await client.query(`UPDATE smdb_data.meta SET value = $1 WHERE key = 'schema_version'`, [ROW_12]);
        await client.query('COMMIT');
      } finally {
        client.release();
      }
      await vi.waitFor(() => { expect(bot.backend.servesData()).toBe(true); }, { timeout: 15_000 * TIME_SCALE, interval: 100 });
      await vi.waitFor(() => { expect(bot.work.at(-1)).toBeNull(); });
      expect(await changeRow(made.pool)).toBeUndefined();
    });
  }, T);
});

describe('P6: a change that does not end well leaves the store as it was', () => {
  const STEP = STEP_10_TO_12.statements;
  const PINNED = 'pinned      boolean     NOT NULL DEFAULT false';
  const RANK = 'rank bigint CHECK (rank > 0)';
  const withRank = (s: string) => LAYOUT_12.ddl(s).map(text => text.replace(PINNED, `${PINNED},\n    ${RANK}`));

  it.each([
    ['whose second statement fails', 'nb157c_p6a',
      withStep(s => [STEP(s)[0], `ALTER TABLE ${s}.nb157_none ADD COLUMN a text`, ...STEP(s).slice(1)]),
      'SQLSTATE 42P01: relation "smdb_data.nb157_none" does not exist'],
    ['whose result differs from a new store', 'nb157c_p6b',
      withStep(s => STEP(s).filter(text => !text.startsWith('CREATE INDEX '))),
      'smdb_data.shared_modules_rev_idx (index) is missing'],
    ['whose result version 10 could not read', 'nb157c_p6c',
      withStep(s => STEP(s).map(text => (text.includes('ADD COLUMN pinned') ? `${text}, ADD COLUMN ${RANK}` : text)), withRank),
      'the version before could not read the result: smdb_data.shared_modules has constraint shared_modules_rank_check (CHECK ((rank > 0)))'],
  ])('a step %s: refused at once with its cause; the next start with the right step carries', async (_name, db, spec, cause) => {
    expect(withRank('smdb_data').some(text => text.includes(RANK))).toBe(true);
    const made = await madeBy10(db);
    const before = await snapshot(made.pool);
    const told = await as(spec, async () => refusal(await startBot(made.url)));
    expect(told.reason).toContain(cause);
    expect(told.reason.startsWith('the change of the database to schema version 12 was rolled back (')).toBe(true);
    expect(told.reason.endsWith('); it holds schema version 10 as before')).toBe(true);
    if (cause.startsWith('SQLSTATE')) expect(told.reason).toBe(rolledBack(cause));
    expect(told.fix).toContain('correct what the message names, then restart the bot');
    expect(backupsAsked()).toBe(1);
    expect(lines.filter(line => line.includes(' of 10 follows'))).toEqual([]);
    expect(lines).not.toContain(CHANGED_LINE);
    expect(await snapshot(made.pool)).toEqual(before);

    await carryTo12(made.url);
    await expectChanged(made);
  }, T);

  const isVersionUpdate = (text: string) => /^\s*UPDATE smdb_data\.meta SET value/.test(text);
  it.each([
    ...STEP('smdb_data').map((text, i) => [`after statement ${i + 1} of the step`, `nb157c_p6k${i + 1}`, (sent: string) => sent === text, 'after'] as const),
    ['after the update of the version row', 'nb157c_p6kv', isVersionUpdate, 'after'] as const,
    ['before COMMIT', 'nb157c_p6kc', (sent: string) => sent === 'COMMIT', 'before'] as const,
  ])('the session killed %s: unchanged, and the next start carries', async (_name, db, at, when) => {
    const made = await madeBy10(db);
    const before = await snapshot(made.pool);
    await as(LAYOUT_12, async () => {
      const { backend } = await newBot(made.url);
      let stopped: Promise<void> | null = null;
      around(backend, async (text, send, kill) => {
        if (stopped !== null || !at(text)) return send();
        const answer = when === 'after' ? await send() : null;
        await kill();
        // The bot ends with its session, so no second try hides what the first one left.
        stopped = backend.stop();
        return answer ?? send();
      });
      backend.start();
      expect(await backend.provisionVerdict()).toEqual({ state: 'stopped' });
      expect(stopped, 'the session was killed there').not.toBeNull();
      await stopped;
    });
    expect(await snapshot(made.pool)).toEqual(before);

    await carryTo12(made.url);
    await expectChanged(made);
  }, T);
});

describe('P7: the end of the change is read, never guessed', () => {
  it('COMMIT lands and its answer is cut: the next attempt serves, changes nothing again, and says that the database was changed', async () => {
    const db = 'nb157c_p7a';
    const made = await servedMachine(db);
    const { hop, url } = await hopTo(db);
    lines.length = 0;
    const seen = hop.armCommit('drop-answer');
    const twelve = await productStart(url, LAYOUT_12);
    await reaches(twelve, seen);
    await untilState(twelve, 'serving');
    const nodeId = String((await made.pool.query(`SELECT value::json ->> 'node' AS node FROM smdb_data.meta WHERE key = 'schema_change'`)).rows[0].node);
    expect(await changeRow(made.pool)).toBe(changeRowText(FILE, 12, nodeId));
    expect(await metaValue(made.pool, `schema_reader:${nodeId}`)).toMatch(/^\{"v":12,/);
    expect(await versionRow(made.pool)).toBe(ROW_12);
    expect(asLayout10(await rowsOf(made.pool))).toEqual(asLayout10(made.rows));
    expect(backupsAsked()).toBe(1);
    expect(lines.filter(line => line.includes('was rolled back'))).toEqual([]);
    await untilNote(twelve);
  }, T);

  it('the process ends right after COMMIT: the next start serves without a backup and says that the database was changed', async () => {
    const made = await servedMachine('nb157c_p7b');
    const first = await productStart(made.url, LAYOUT_12);
    let gone: Promise<void> | null = null;
    await reaches(first, new Promise<void>(resolve => {
      around(first.backend, async (text, send) => {
        const answer = await send();
        if (text !== 'COMMIT' || gone !== null) return answer;
        gone = first.backend.stop();
        resolve();
        throw new Error('the process is gone');
      });
    }));
    await endAll();
    expect(await versionRow(made.pool)).toBe(ROW_12);
    expect(backupsAsked()).toBe(1);

    const second = await productStart(made.url, LAYOUT_12);
    await untilState(second, 'serving');
    expect(backupsAsked()).toBe(1);
    await untilNote(second);
    expect(asLayout10(await rowsOf(made.pool))).toEqual(asLayout10(made.rows));
  }, T);

  it('COMMIT does not land: the next attempt changes the database with the same backup', async () => {
    const db = 'nb157c_p7c';
    const made = await servedMachine(db);
    const { hop, url } = await hopTo(db);
    const seen = hop.armCommit('drop-commit');
    const twelve = await productStart(url, LAYOUT_12);
    await reaches(twelve, seen);
    await untilState(twelve, 'serving');
    expect(await versionRow(made.pool)).toBe(ROW_12);
    expect(asLayout10(await rowsOf(made.pool))).toEqual(asLayout10(made.rows));
    expect(backupsAsked()).toBe(1);
    await untilNote(twelve);
  }, T);
});

describe('P8: the change never holds its locks for more than 5 s, and it does not try for ever', () => {
  const TRY_MS = 5_000;
  /** The last sample of a try can stand beside its ROLLBACK. */
  const SLACK_MS = 1_000;

  /** The time, by the server's clock, that each transaction held or waited for a table lock of a change. */
  async function watchTries(url: string): Promise<{ tries(): Array<{ from: number; to: number }>; waiting(): boolean; holds(): boolean }> {
    const client: Client = await clientOn(url);
    const seen = new Map<string, { from: number; to: number }>();
    let waiting = false;
    let holds = false;
    let running = true;
    const watching = (async () => {
      while (running) {
        const { rows } = await client.query(
          `SELECT l.virtualtransaction AS tx, bool_and(l.granted) AS granted, (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS at
             FROM pg_locks l JOIN pg_class c ON c.oid = l.relation JOIN pg_stat_activity a ON a.pid = l.pid AND a.backend_type = 'client backend'
            WHERE l.mode = 'AccessExclusiveLock' AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
              AND c.relnamespace = 'smdb_data'::regnamespace GROUP BY 1`);
        waiting = rows.some(r => !r.granted);
        holds = rows.some(r => r.granted);
        for (const { tx, at } of rows) seen.set(tx, { from: seen.get(tx)?.from ?? at, to: at });
        await sleep(50);
      }
    })();
    ending.push(async () => {
      running = false;
      await watching;
      await client.end();
    });
    return { tries: () => [...seen.values()], waiting: () => waiting, holds: () => holds };
  }

  /** A session that reads the table of the first statement and keeps its transaction open. */
  async function holdStatus(url: string): Promise<() => Promise<void>> {
    const reader = await clientOn(url);
    ending.push(() => reader.end());
    await reader.query('BEGIN');
    await reader.query('SELECT count(*) FROM smdb_data.shared_module_status');
    return async () => { await reader.query('ROLLBACK'); };
  }

  const triesTold = () => lines.filter(line => line.endsWith(' of 10 follows'));
  const NEXT_TRIES = [2, 3, 4, 5, 6, 7, 8, 9, 10];
  const expectShortTries = (tries: Array<{ from: number; to: number }>) => {
    for (const { from, to } of tries) expect(to - from).toBeLessThanOrEqual(TRY_MS + SLACK_MS);
    // Another machine's claim renewal comes every 2.5 s and waits 625 ms for a lock: it gets through between any two tries.
    const inOrder = [...tries].sort((x, y) => x.from - y.from);
    inOrder.slice(1).forEach((next, i) => { expect(next.from - inOrder[i].to).toBeGreaterThan(3_125); });
  };

  it('a reader holds a table: each try ends in time and other tables take writes; once released, the database is changed with the one backup', async () => {
    const made = await madeBy10('nb157c_p8a');
    const watch = await watchTries(made.url);
    const release = await holdStatus(made.url);
    const writer = await clientOn(made.url);
    ending.push(() => writer.end());
    await writer.query(`SET statement_timeout = '1500ms'`);
    await as(LAYOUT_12, async () => {
      const { backend, work } = await startBot(made.url);
      await vi.waitFor(() => { expect(watch.waiting()).toBe(true); }, { timeout: PG_READY_MS, interval: 20 });
      await writer.query(`INSERT INTO smdb_data.guild_data (guild_id, module, filename, doc) VALUES ('9', 'm', 'w.json', '{}')`);
      await writer.query(`UPDATE smdb_data.shared_docs SET rev = rev`);
      await writer.query(`UPDATE smdb_data.shared_modules SET rev = rev`);
      await writer.query(`UPDATE smdb_data.guild_requests SET body = body`);
      await writer.query(`DELETE FROM smdb_data.guild_data WHERE guild_id = '9'`);
      await vi.waitFor(() => { expect(triesTold()).toContain(failedLine(LOCK_TIMEOUT, 3)); }, { timeout: PG_READY_MS, interval: 100 });
      await vi.waitFor(() => { expect(work).toContainEqual({ state: 'starting', text: failedText(LOCK_TIMEOUT, 3) }); });
      await release();
      await serves(backend);
    });
    expect(backupsAsked()).toBe(1);
    await expectChanged(made);
    expect(watch.tries().length).toBeGreaterThanOrEqual(2);
    expectShortTries(watch.tries());
  }, T);

  it('a reader that never lets go: held after 10 tries with the cause, one backup asked, unchanged', async () => {
    const made = await madeBy10('nb157c_p8b');
    const before = await snapshot(made.pool);
    const watch = await watchTries(made.url);
    await holdStatus(made.url);
    // No wait between two tries, so that the case ends sooner.
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { tries, told } = await as(LAYOUT_12, async () => {
      const { backend } = await startBot(made.url);
      const verdict = await backend.provisionVerdict();
      return { tries: watch.tries(), told: verdict as { state: string; reason: string } };
    });
    expect(told).toMatchObject({ state: 'shape', reason: tenFailed(LOCK_TIMEOUT) });
    expect(triesTold()).toEqual(NEXT_TRIES.map(next => failedLine(LOCK_TIMEOUT, next)));
    expect(tries).toHaveLength(10);
    expectShortTries(tries);
    expect(backupsAsked()).toBe(1);
    await endAll();
    expect(await snapshot(made.pool)).toEqual(before);
  }, T);

  it('a full disk at each step: held after 10 tries with the message, one backup asked, unchanged', async () => {
    const FULL = 'could not extend file "base/1/2": No space left on device';
    const made = await madeBy10('nb157c_p8c');
    await made.pool.query(`CREATE FUNCTION public.nb157_full() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '${FULL}' USING ERRCODE = '53100'; END $$`);
    await made.pool.query(`CREATE EVENT TRIGGER nb157_full ON ddl_command_start WHEN TAG IN ('ALTER TABLE') EXECUTE FUNCTION public.nb157_full()`);
    const before = await snapshot(made.pool);
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const told = await as(LAYOUT_12, async () => refusal(await startBot(made.url)));
    expect(told.reason).toBe(tenFailed(FULL));
    expect(triesTold()).toEqual(NEXT_TRIES.map(next => failedLine(FULL, next)));
    expect(backupsAsked()).toBe(1);
    expect(await snapshot(made.pool)).toEqual(before);
  }, T);

  it('statements that are each short but together long: the clock ends the try', async () => {
    const made = await madeBy10('nb157c_p8d');
    const before = await snapshot(made.pool);
    const watch = await watchTries(made.url);
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const slow = withStep(s => [...STEP_10_TO_12.statements(s), ...Array.from({ length: 5 }, () => 'SELECT pg_sleep(2)')]);
    await as(slow, async () => {
      await startBot(made.url);
      await vi.waitFor(() => { expect(triesTold().length).toBeGreaterThanOrEqual(2); }, { timeout: PG_READY_MS, interval: 50 });
      expect(watch.tries().length).toBeGreaterThanOrEqual(2);
      expectShortTries(watch.tries());
      await endAll();
    });
    expect(backupsAsked()).toBe(1);
    expect(await snapshot(made.pool)).toEqual(before);
  }, T);

  it('the bot falls silent after its first step: the server ends the try after 2 s, and the next one changes the database', async () => {
    const made = await madeBy10('nb157c_p8f');
    const watch = await watchTries(made.url);
    const first = STEP_10_TO_12.statements('smdb_data')[0];
    let silentMs: number | null = null;
    await as(LAYOUT_12, async () => {
      const { backend } = await newBot(made.url);
      around(backend, async (text, send) => {
        const answer = await send();
        if (text !== first || silentMs !== null) return answer;
        const from = performance.now();
        silentMs = 0;
        await vi.waitFor(() => { expect(watch.tries()).toHaveLength(1); }, { timeout: 5_000, interval: 20 });
        await vi.waitFor(() => { expect(watch.holds()).toBe(false); }, { timeout: 30_000, interval: 20 });
        silentMs = performance.now() - from;
        return answer;
      });
      backend.start();
      await serves(backend);
    });
    expect(silentMs).toBeGreaterThan(1_000);
    expect(silentMs).toBeLessThan(TRY_MS);
    expect(backupsAsked()).toBe(1);
    expect(triesTold()).toHaveLength(1);
    await expectChanged(made);
  }, T);

  it('a backup that gets older than 10 minutes between two tries is made again, and the change names the new one', async () => {
    const made = await madeBy10('nb157c_p8e');
    const release = await holdStatus(made.url);
    const NEAR_ITS_END_MS = 10 * 60_000 - 4_000;
    manager.answer = () => (backupsAsked() === 1 ? done(FILE, NEAR_ITS_END_MS) : done(SECOND_FILE, 0));
    await as(LAYOUT_12, async () => {
      const { backend } = await startBot(made.url);
      await vi.waitFor(() => { expect(backupsAsked()).toBe(2); }, { timeout: PG_READY_MS, interval: 50 });
      await release();
      await serves(backend);
    });
    expect(backupsAsked()).toBe(2);
    await expectChanged(made, SECOND_FILE);
  }, T);
});

describe('P9: two version 12 processes at once', () => {
  it('one changes the database and the other serves it', async () => {
    const made = await madeBy10('nb157c_p9');
    // Both have seen the old version before either gets its backup.
    manager.answer = () => (backupsAsked() < 2 ? says({ state: 'running' }) : done());
    await as(LAYOUT_12, async () => {
      const bots = [await newBot(made.url), await newBot(made.url)];
      for (const { backend } of bots) backend.start();
      await Promise.all(bots.map(({ backend }) => serves(backend)));
    });
    expect(backupsAsked()).toBe(2);
    expect(lines.filter(line => line === CHANGED_LINE)).toHaveLength(1);
    expect(lines.filter(line => line.includes(' of 10 follows'))).toEqual([]);
    await expectChanged(made);
  }, T);
});

describe('P10: layout 13 on a store of layout 10', () => {
  it('runs both steps in one transaction after one backup, and versions 10 and 12 serve the result', async () => {
    const made = await madeBy10('nb157c_p10a');
    const { pool, url } = made;
    const file = FILE.replace('to-12', 'to-13');
    manager.answer = () => done(file);
    await as(LAYOUT_13, async () => { await serves((await startBot(url)).backend); });
    await endAll();
    expect(backupsAsked()).toBe(1);
    expect(manager.asked[0].body).toMatchObject({ from: 10, to: 13 });
    expect(await versionRow(pool)).toBe(ROW_13);
    expect(await changeRow(pool)).toBe(changeRowText(file, 13));
    expect(lines).toContain('[PostgresBackend] The database was changed from schema version 10 to 13');
    expect(lines.filter(line => line.includes('was changed from schema version'))).toHaveLength(1);
    const writers = (await pool.query(
      `SELECT (SELECT xmin::text FROM smdb_data.meta WHERE key = 'schema_version') AS version,
              (SELECT xmin::text FROM pg_attribute WHERE attrelid = 'smdb_data.shared_module_status'::regclass AND attname = 'running') AS first,
              (SELECT xmin::text FROM pg_attribute WHERE attrelid = 'smdb_data.shared_docs'::regclass AND attname = 'note') AS second`)).rows[0];
    expect(writers).toEqual({ version: writers.version, first: writers.version, second: writers.version });
    expect(asLayout10(await rowsOf(pool))).toEqual(asLayout10(made.rows));

    lines.length = 0;
    await version10(url);
    expect(lines).toContain(readableLine(13, 10));
    await endAll();
    await carryTo12(url);
    expect(lines).toContain(readableLine(13, 12));
    expect(backupsAsked()).toBe(1);
    expect(await versionRow(pool)).toBe(ROW_13);
  }, T);

  const NO_ROW = 'smdb_data.meta has no schema_reader row of this machine';
  const STALE = 'The schema_reader row of this machine in smdb_data.meta is not from the bot process that served here last';
  it.each([
    ['no reader row of this machine', 'nb157c_p10b', NO_ROW, async (made: Made) => {
      await made.pool.query('DELETE FROM smdb_data.meta WHERE key = $1', [`schema_reader:${MAIN.nodeId}`]);
    }],
    ['a reader row of another process than the one that served last', 'nb157c_p10c', STALE, async (made: Made) => {
      await beat(made.url, { ...MAIN, processId: 'p-build-before' });
    }],
  ])('%s: refused with no backup asked; after one start of version 10 it carries', async (_name, db, cause, change) => {
    const made = await madeBy10(db);
    await change(made);
    await endAll();
    const before = await snapshot(made.pool);
    const told = await as(LAYOUT_13, async () => refusal(await startBot(made.url)));
    expect(told.reason).toBe(`the database holds schema version 10 and this version of the bot uses 13. ${cause}, so the bot can't confirm that the version before could be put back after the change, and nothing was changed. To change it: ${BY_HAND}`);
    expect(manager.asked).toEqual([]);
    expect(await snapshot(made.pool)).toEqual(before);

    await version10(made.url);
    await beat(made.url, MAIN);
    await endAll();
    await as(LAYOUT_13, async () => { await serves((await startBot(made.url)).backend); });
    expect(await versionRow(made.pool)).toBe(ROW_13);
    expect(backupsAsked()).toBe(1);
  }, T);
});

describe("P11: another bot's store of layout 10", () => {
  it("is never chosen at the bot's start, with no backup asked and nothing changed", async () => {
    const made = await madeBy10('nb157c_p11a');
    const theirs = await storeIdOf(made.pool);
    freshMachine('store-mine');
    vi.resetModules();
    const { getNodeId } = await import('../../src/bot/internalSetup/fleet/nodeIdentity');
    // This machine's proof stands, so that the store id alone is what refuses.
    await made.pool.query('INSERT INTO smdb_data.meta (key, value) VALUES ($1, $2)', [`schema_reader:${getNodeId()}`, JSON.stringify({ v: 10, process: 'p-before' })]);
    const before = await snapshot(made.pool);
    const product = await productStart(made.url, LAYOUT_12);
    const notTaken = new RegExp(`^No database in DATA_BACKEND_URL can be used \\(.*/nb157c_p11a: another bot's store \\(${literal(theirs)}\\)\\)$`);
    await vi.waitFor(() => { expect(product.status().waitReason).toMatch(notTaken); }, { timeout: PG_READY_MS, interval: 100 });
    // The bot goes on looking for a database.
    await sleep(6_000);
    expect(product.status()).toMatchObject({ state: 'starting', waitReason: expect.stringMatching(notTaken) });
    await endAll();
    expect(manager.asked).toEqual([]);
    expect(await snapshot(made.pool)).toEqual(before);
  }, T);

  it('gets no verdict from the backend alone, which keeps trying and changes nothing', async () => {
    const made = await madeBy10('nb157c_p11b');
    const before = await snapshot(made.pool);
    await as(LAYOUT_12, async () => {
      const { backend } = await startBot(made.url, { storeId: 'store-mine' });
      const verdict = await Promise.race([backend.provisionVerdict(), sleep(8_000).then(() => 'none yet')]);
      expect(verdict).toBe('none yet');
      expect(lines.some(line => line.startsWith('[PostgresBackend] Bootstrap attempt 1 failed (retrying):'))).toBe(true);
      await endAll();
    });
    expect(manager.asked).toEqual([]);
    expect(await snapshot(made.pool)).toEqual(before);
  }, T);

  it("a store that a migration made from this machine's store is its own and is changed", async () => {
    const made = await madeBy10('nb157c_p11c');
    await made.pool.query(`INSERT INTO smdb_data.meta (key, value) VALUES ('store_lineage', '["store-mine"]')`);
    made.rows = await rowsOf(made.pool);
    await as(LAYOUT_12, async () => { await serves((await startBot(made.url, { storeId: 'store-mine' })).backend); });
    await expectChanged(made);
  }, T);
});

describe('P12: a role that does not own the tables', () => {
  it('is refused before a backup is asked, and the printed statements make the next start pass', async () => {
    const db = 'nb157c_p12';
    const pool = await newDatabase(rig, db, 'store');
    const url = botUrl(rig, db);
    await grantBot(pool, db);
    await version10(url);
    await endAll();
    const before = await snapshot(pool);

    const told = await as(LAYOUT_12, async () => refusal(await startBot(url)));
    expect(told.reason).toMatch(new RegExp(`^this bot's database role ${BOT_ROLE} does not own smdb_data\\.\\w+(?:, smdb_data\\.\\w+)* and \\d+ more \\(the bot's log lists them\\) and lacks CREATE on the schema smdb_data, so it can't change them to schema version 12; nothing was changed$`));
    expect(manager.asked).toEqual([]);
    expect(await snapshot(pool)).toEqual(before);

    const statements = [...told.fix.matchAll(new RegExp(`ALTER TABLE smdb_data\\.(\\w+) OWNER TO ${BOT_ROLE}`, 'g'))];
    const owned = (await pool.query(`SELECT relname::text AS name FROM pg_class WHERE relnamespace = 'smdb_data'::regnamespace AND relkind IN ('r', 'p', 'S')`)).rows.map(r => r.name);
    expect(statements.map(m => m[1]).sort()).toEqual(owned.sort());
    const printed = / run (.*), then restart the bot$/.exec(told.fix)![1].split('; ');
    expect(printed).toEqual([`GRANT CREATE ON SCHEMA smdb_data TO ${BOT_ROLE}`, ...statements.map(m => m[0])]);
    for (const text of printed) await pool.query(text);

    await as(LAYOUT_12, async () => { await serves((await startBot(url)).backend); });
    expect(await versionRow(pool)).toBe(ROW_12);
    expect(backupsAsked()).toBe(1);
  }, T);

  it('that owns the tables but cannot make one in the schema is refused before a backup is asked, and the printed GRANT makes the next start pass', async () => {
    const db = 'nb157c_p12b';
    const pool = await newDatabase(rig, db, 'store');
    const url = botUrl(rig, db);
    await grantBot(pool, db);
    const owned = (await pool.query(`SELECT relname::text AS name FROM pg_class WHERE relnamespace = 'smdb_data'::regnamespace AND relkind IN ('r', 'p', 'S')`)).rows;
    for (const { name } of owned) await pool.query(`ALTER TABLE smdb_data."${name}" OWNER TO ${BOT_ROLE}`);
    await version10(url);
    await endAll();
    const before = await snapshot(pool);

    const told = await as(LAYOUT_12, async () => refusal(await startBot(url)));
    expect(told.reason).toBe(`this bot's database role ${BOT_ROLE} lacks CREATE on the schema smdb_data, so it can't change the database to schema version 12; nothing was changed`);
    expect(manager.asked).toEqual([]);
    expect(await snapshot(pool)).toEqual(before);

    await pool.query(/ run (.*), then restart the bot$/.exec(told.fix)![1]);
    await as(LAYOUT_12, async () => { await serves((await startBot(url)).backend); });
    expect(await versionRow(pool)).toBe(ROW_12);
    expect(backupsAsked()).toBe(1);
  }, T);
});
