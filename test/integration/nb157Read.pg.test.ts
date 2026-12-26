import { randomUUID } from 'crypto';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FenceToken } from '../../src/bot/internalSetup/utils/dataBackends/backend';
import { PostgresBackend, checkMoveTarget, type MoveSteps } from '../../src/bot/internalSetup/utils/dataBackends/postgresBackend';
import { ClaimStore } from '../../src/bot/internalSetup/fleet/claimStore';
import { processId } from '../../src/bot/internalSetup/fleet/processId';
import type { Pair } from '../../src/bot/internalSetup/fleet/claimRules';
import { GuildRequestSweep } from '../../src/bot/internalSetup/fleet/guildRequests';
import { MODULE_STATUS_SQL } from '../../src/bot/internalSetup/utils/moduleApply';
import { WebuiDataReader, setWebuiDataStoreUrl } from '../../src/webui/utils/webuiDataReader';
import { _resetGuildRequests, _setGuildRequestDeps, planGuildChange, sendGuildChange } from '../../src/webui/utils/guildRequests';
import { showEntry } from '../../src/utils/databaseAddress';
import { setBackendKind } from '../helpers/backendKind';
import { fixedChooser } from '../helpers/fixedDatabase';
import { LAYOUT_12, NEW_OP, ROW_12, STEP_10_TO_12 } from '../helpers/nb157Layout';
import {
  BOT_ROLE, boot, botUrl, clientOn, ensureBotRole, grantBot, makeTemplate, newDatabase, shapeSchemas, stopNb16Rig,
  storeSnapshot, urlOf, type Nb16Rig,
} from '../helpers/nb16Rig';
import { heartbeat, me, TIMINGS } from '../helpers/pgClaimRig';
import { untilReady } from '../helpers/pgReady';
import { POSTGRES_IMAGE } from '../helpers/postgres';
import { PG_READY_MS, TIME_SCALE } from '../helpers/time.mjs';

// NB157 P2 and P13 on real Postgres: this version of the bot (layout 10) serves a database of the stand-in layout 12,
// which says that 10 can read it, and refuses one that does not say so; the move's check of a newer and an older target.

/** Another PostgreSQL release is tried by naming its image, such as postgres:13-alpine. */
const PG_IMAGE = process.env.SMDB_TEST_PG_IMAGE || POSTGRES_IMAGE;

const T = 2 * PG_READY_MS + 120_000 * TIME_SCALE;
const G = '880000000000000157';
const R = '880000000000000158';
const OLD = me('old');
const TEN = me('ten');
const READABLE_LINE = "[PostgresBackend] The database holds schema version 12, newer than this version's 10, and this version can read it";
const READER_ROW = JSON.stringify({ v: 10, process: processId() });
const BOT_DOWN = { ok: false, status: 503, code: 'bot-down', error: 'the bot process is not running' };
const stoppedBot = { writerRoute: () => BOT_DOWN, writeGuildData: async () => BOT_DOWN, readGuildData: async () => BOT_DOWN } as never;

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
afterAll(async () => { await stopNb16Rig(rig); });
beforeEach(() => {
  lines = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
  }
});
afterEach(async () => {
  for (const end of ending.splice(0).reverse()) await end();
  _setGuildRequestDeps(null);
  _resetGuildRequests();
  setWebuiDataStoreUrl(null);
  vi.restoreAllMocks();
});

/** Runs a part of a case as the stand-in version of the bot whose layout is 12. */
async function asVersion12<X>(run: () => Promise<X>): Promise<X> {
  const { _setSchemaSpec } = await import('../../src/bot/internalSetup/utils/dataBackends/schemaSteps');
  _setSchemaSpec(LAYOUT_12);
  try {
    return await run();
  } finally {
    _setSchemaSpec(null);
  }
}

function started(url: string, nodeId?: string): PostgresBackend {
  const backend = new PostgresBackend({ chooser: fixedChooser(url), nodeId });
  ending.push(() => backend.stop());
  backend.start();
  return backend;
}

function claimsOn(url: string): ClaimStore {
  const store = new ClaimStore(url, TIMINGS);
  ending.push(() => store.end());
  return store;
}

const renew = (s: ClaimStore, who: typeof OLD, pairs: Pair[] = []) => s.renew({ me: who, pairs, ttlMs: TIMINGS.ttlMs, heartbeat: heartbeat() });
const tokenOf = (who: typeof OLD, p: Pair): FenceToken => ({ nodeId: who.nodeId, claim: p.claim, processId: who.processId, shardId: p.shardId, shardCount: p.shardCount });
async function takeOne(s: ClaimStore, who: typeof OLD, bootTake: boolean): Promise<Pair> {
  const got = await s.take({ me: who, capacity: 4, ttlMs: TIMINGS.ttlMs, boot: bootTake, known: [], localCount: 1, reserve: false });
  if (got.kind !== 'done' || got.taken.length !== 1) throw new Error(`the take answered ${JSON.stringify(got)}`);
  return got.taken[0].pair;
}
const doc = (filename: string, text: string) => ({ key: { module: 'm', filename }, doc: text });
const metaValue = async (pool: Pool, key: string) => (await pool.query('SELECT value FROM smdb_data.meta WHERE key = $1', [key])).rows[0]?.value;
const setVersion = (pool: Pool, value: string) => pool.query(`UPDATE smdb_data.meta SET value = $1 WHERE key = 'schema_version'`, [value]);
const docsOf = async (pool: Pool, guildId: string) => Object.fromEntries((await pool.query(
  'SELECT filename, doc FROM smdb_data.guild_data WHERE guild_id = $1 ORDER BY filename', [guildId])).rows.map(r => [r.filename, r.doc]));

/** Rows in every table of layout 10: the bot's own writes for the claims and the guild, the statements for the rest. */
async function fill(pool: Pool, backend: PostgresBackend, url: string): Promise<void> {
  const claims = claimsOn(url);
  await renew(claims, OLD);
  const pair = await takeOne(claims, OLD, true);
  await renew(claims, OLD, [pair]);
  const token = tokenOf(OLD, pair);
  expect((await backend.hydrateGuild(G, token)).ok).toBe(true);
  expect(await backend.flushGuild(G, {
    upserts: [doc('a.json', '{"from":"old"}')], deletes: [], appends: [{ key: { module: 'm', filename: 's.jsonl' }, chunk: 'one\n' }],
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
  await pool.query(MODULE_STATUS_SQL, ['mod', OLD.nodeId, OLD.nodeName, 's1', 'applied', null, '2026-12-26T10:00:00.000Z', OLD.processId, 1]);
  await pool.query('INSERT INTO smdb_data.shared_ops (id) VALUES ($1)', [randomUUID()]);
}

/** A row in the table that layout 12 added, and the proof that no table of the store is empty. */
async function finish(pool: Pool): Promise<void> {
  await pool.query(`INSERT INTO smdb_data.module_notes (id, module, note) VALUES ($1, 'mod', 'n')`, [randomUUID()]);
  const tables = (await pool.query(
    `SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace = 'smdb_data'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition ORDER BY 1`)).rows;
  expect(tables).toHaveLength(18);
  for (const { name } of tables) {
    expect((await pool.query(`SELECT EXISTS (SELECT 1 FROM smdb_data."${name}") AS filled`)).rows[0].filled, `${name} holds a row`).toBe(true);
  }
  expect(await metaValue(pool, 'schema_version')).toBe(ROW_12);
}

async function endWriters(): Promise<void> {
  for (const end of ending.splice(0).reverse()) await end();
}

async function applyStep(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const text of STEP_10_TO_12.statements('smdb_data')) await client.query(text);
    await client.query(`UPDATE smdb_data.meta SET value = $1 WHERE key = 'schema_version'`, [ROW_12]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function madeByVersion12(db: string): Promise<Pool> {
  const pool = await newDatabase(rig, db, 'empty');
  const url = urlOf(rig, db);
  const backend = await asVersion12(async () => {
    const twelve = started(url);
    expect(await twelve.provisionVerdict()).toEqual({ state: 'provisioned' });
    await untilReady(twelve);
    return twelve;
  });
  await fill(pool, backend, url);
  await endWriters();
  await finish(pool);
  return pool;
}

async function changedByTheStep(db: string): Promise<Pool> {
  const pool = await newDatabase(rig, db, 'store');
  const url = urlOf(rig, db);
  const backend = started(url);
  await untilReady(backend);
  await fill(pool, backend, url);
  await endWriters();
  await applyStep(pool);
  await finish(pool);
  return pool;
}

type Snapshot = Record<string, unknown> & { rows: Record<string, string[]> };
/** The whole store but the reader row of one machine, which its boot writes. */
async function snapshotBut(pool: Pool, nodeId: string): Promise<Snapshot> {
  const snapshot = await storeSnapshot(pool) as Snapshot;
  snapshot.rows.meta = snapshot.rows.meta.filter(row => !row.includes(`schema_reader:${nodeId}`));
  return snapshot;
}

describe.each([
  ['a database that version 12 made', 'nb157_made', madeByVersion12],
  ['a database of layout 10 changed by the statements of the step', 'nb157_step', changedByTheStep],
] as const)('P2: version 10 on %s', (_name, db, make) => {
  it('boots and changes only its reader row; then it takes the shard, hydrates, saves, retires, restores, and sends and applies a request beside one with a word it does not know', async () => {
    const pool = await make(db);
    const url = urlOf(rig, db);
    const before = await snapshotBut(pool, TEN.nodeId);
    lines.length = 0;

    const ten = started(url, TEN.nodeId);
    expect(await ten.provisionVerdict()).toEqual({ state: 'provisioned' });
    await untilReady(ten);
    expect(ten.servesData()).toBe(true);
    expect(lines).toContain(READABLE_LINE);
    expect(await snapshotBut(pool, TEN.nodeId)).toEqual(before);
    expect(await metaValue(pool, `schema_reader:${TEN.nodeId}`)).toBe(READER_ROW);
    expect(await shapeSchemas(pool)).toEqual([]);

    const claims = claimsOn(url);
    await pool.query(`UPDATE smdb_data.claim_clock SET up_ms = (SELECT max(expires_up_ms) + 1000 FROM smdb_data.shard_claims), ticked_at = now()`);
    const pair = await takeOne(claims, TEN, false);
    expect((await renew(claims, TEN, [pair])).rows).toEqual([expect.objectContaining({ shardId: 0, claim: pair.claim, mine: true })]);
    const token = tokenOf(TEN, pair);

    expect(await ten.hydrateGuild(G, token)).toEqual({
      ok: true, docs: [doc('a.json', '{"from":"old"}')], appendKeys: [{ module: 'm', filename: 's.jsonl' }],
    });
    expect(await ten.flushGuild(G, {
      upserts: [doc('a.json', '{"from":"ten"}'), doc('b.json', '{"b":1}')], deletes: [], appends: [{ key: { module: 'm', filename: 's.jsonl' }, chunk: 'two\n' }],
    }, token)).toEqual({ ok: true });
    expect(await docsOf(pool, G)).toEqual({ 'a.json': '{"from":"ten"}', 'b.json': '{"b":1}' });
    expect((await pool.query(`SELECT string_agg(chunk, '' ORDER BY seq) AS text FROM smdb_data.guild_append WHERE guild_id = $1`, [G])).rows[0].text).toBe('one\ntwo\n');

    expect((await ten.hydrateGuild(R, token)).ok).toBe(true);
    expect(await ten.flushGuild(R, { upserts: [doc('r.json', '{"r":1}')], deletes: [], appends: [] }, token)).toEqual({ ok: true });
    const retired = await ten.retireGuild(R, 'test', token);
    if (!retired.ok) throw new Error(`the retire answered ${JSON.stringify(retired)}`);
    expect(retired.moved).toBe(1);
    expect(await docsOf(pool, R)).toEqual({});
    expect(await ten.restoreGuild(R, retired.retiredAt, token, () => null, process.hrtime.bigint() + 40_000_000_000n))
      .toMatchObject({ ok: true, copied: 1, retiredAt: retired.retiredAt });
    expect(await docsOf(pool, R)).toEqual({ 'r.json': '{"r":1}' });

    // The tables that layout 12 changed take this version's own statements.
    expect((await pool.query(MODULE_STATUS_SQL, ['mod', OLD.nodeId, OLD.nodeName, 's2', 'applied', null, '2026-12-26T11:00:00.000Z', TEN.processId, 1])).rowCount).toBe(1);
    expect((await pool.query(MODULE_STATUS_SQL, ['mod', TEN.nodeId, TEN.nodeName, 's2', 'applied', null, '2026-12-26T11:00:00.000Z', TEN.processId, 2])).rowCount).toBe(1);

    const unknown = randomUUID();
    await pool.query(
      `INSERT INTO smdb_data.guild_requests (id, guild_id, shard_count, shard_id, for_process, op, body, requested_by, claim_by, answer_by)
       VALUES ($1, $2, 1, 0, $3, $4, 'kept', 'TWELVE', now() + interval '1 hour', now() + interval '1 hour')`, [unknown, G, TEN.processId, NEW_OP]);
    setBackendKind('postgres');
    setWebuiDataStoreUrl({ url });
    _setGuildRequestDeps({ nodeName: () => 'SENDER', nodeId: () => 'n-sender' });
    expect((await new WebuiDataReader().listGuilds()).sort()).toEqual([G, R]);
    const sweepPool = new Pool({ connectionString: url, max: 3 });
    sweepPool.on('error', () => undefined);
    ending.push(() => sweepPool.end());
    const sweep = new GuildRequestSweep({
      db: { query: (text, values, boundMs) => sweepPool.query({ text, values, query_timeout: boundMs } as never) },
      processId: () => TEN.processId,
      pairs: () => [pair],
      stoppedServing: () => false,
      isStopping: () => false,
      apply: async req => {
        const out = await ten.flushGuild(req.guildId, { upserts: [{ key: { module: req.module, filename: req.filename }, doc: req.contentJson ?? '{}' }], deletes: [], appends: [] }, token);
        return out.ok ? { ok: true } : { ok: false, code: 'backend-unavailable', error: out.reason };
      },
    });
    ending.push(async () => { sweep.stop(); });
    sweep.start();
    const plan = await planGuildChange(stoppedBot, G, 'write');
    expect(plan).toMatchObject({ kind: 'request', holder: { processId: TEN.processId, shardId: 0 } });
    expect(await sendGuildChange(stoppedBot, plan, { guildId: G, module: 'm', filename: 'c.json', op: 'write', contentJson: '{"c":1}' })).toMatchObject({ ok: true });
    expect((await docsOf(pool, G))['c.json']).toBe('{"c":1}');
    expect((await pool.query('SELECT op, state, body, reply FROM smdb_data.guild_requests WHERE id = $1', [unknown])).rows)
      .toEqual([{ op: NEW_OP, state: 'pending', body: 'kept', reply: null }]);
    expect(await claims.release({ me: TEN, reserved: [], handOvers: [], ttlMs: TIMINGS.ttlMs })).toEqual([expect.objectContaining({ shardId: 0 })]);
    expect(ten.servesData()).toBe(true);
  }, T);
});

describe('the version row and what the store holds', () => {
  it('a store whose only change is the row {"v":12,"reads":10} is served, and nothing in it changes', async () => {
    const pool = await newDatabase(rig, 'nb157_row10', 'store');
    await setVersion(pool, ROW_12);
    const before = await storeSnapshot(pool);
    expect(await boot(urlOf(rig, 'nb157_row10'))).toEqual({ state: 'provisioned' });
    expect(lines).toContain(READABLE_LINE);
    expect(await storeSnapshot(pool)).toEqual(before);
  }, T);

  it.each([
    ['nb157_row11', '{"v":12,"reads":11}', 11],
    ['nb157_alone', '{"v":12}', 12],
  ])('%s: the row %s is refused with the text whole, and nothing is written', async (db, row, reads) => {
    const pool = await newDatabase(rig, db, 'store');
    await setVersion(pool, row);
    const before = await storeSnapshot(pool);
    const reason = `the database holds schema version 12, which a bot can read from schema version ${reads} on, and this version of the bot uses 10; nothing was changed`;
    const backend = started(urlOf(rig, db), TEN.nodeId);
    expect(await backend.provisionVerdict()).toMatchObject({
      reason, fix: expect.stringContaining('update the bot, or restore a backup made with this version'),
    });
    expect(lines).toContain(`[PostgresBackend] schema-mismatch: ${reason}; refusing to serve`);
    expect(backend.servesData()).toBe(false);
    expect(await storeSnapshot(pool)).toEqual(before);
    expect(await shapeSchemas(pool)).toEqual([]);
  }, T);

  it('a change of a server that another machine runs is not sent into a version that this one cannot read', async () => {
    const db = 'nb157_send';
    const pool = await newDatabase(rig, db, 'store');
    const url = urlOf(rig, db);
    const claims = claimsOn(url);
    await renew(claims, OLD);
    await renew(claims, OLD, [await takeOne(claims, OLD, true)]);
    await setVersion(pool, '{"v":13,"reads":12}');
    setBackendKind('postgres');
    setWebuiDataStoreUrl({ url });
    _setGuildRequestDeps({ nodeName: () => 'SENDER', nodeId: () => 'n-sender' });
    const plan = await planGuildChange(stoppedBot, G, 'write');
    expect(await sendGuildChange(stoppedBot, plan, { guildId: G, module: 'm', filename: 'c.json', op: 'write', contentJson: '{}' })).toMatchObject({
      ok: false, error: expect.stringContaining('the database holds schema version 13, which a bot can read from schema version 12 on'),
    });
    expect((await pool.query('SELECT count(*)::int AS n FROM smdb_data.guild_requests')).rows[0].n).toBe(0);
  }, T);

  it('a layout 12 that also holds a unique index is refused with that difference alone, whatever its row says', async () => {
    const db = 'nb157_unique';
    const pool = await newDatabase(rig, db, 'store');
    await applyStep(pool);
    await pool.query('CREATE UNIQUE INDEX nb157_unique ON smdb_data.shared_modules (rev)');
    const before = await storeSnapshot(pool);
    expect(await boot(urlOf(rig, db))).toMatchObject({
      state: 'shape',
      reason: "the database's smdb_data differs from this bot's schema (version 10): smdb_data.nb157_unique (index) is not part of this bot's schema",
    });
    expect(await storeSnapshot(pool)).toEqual(before);
  }, T);

  it('a layout 12 that also holds a column of a domain is refused with that difference alone', async () => {
    const db = 'nb157_domain';
    const pool = await newDatabase(rig, db, 'store');
    await applyStep(pool);
    await pool.query('CREATE DOMAIN public.nb157_word AS text NOT NULL');
    await pool.query('ALTER TABLE smdb_data.shared_modules ADD COLUMN word public.nb157_word');
    const before = await storeSnapshot(pool);
    expect(await boot(urlOf(rig, db))).toMatchObject({
      state: 'shape',
      reason: "the database's smdb_data differs from this bot's schema (version 10): smdb_data.shared_modules has column word (public.nb157_word), which this bot's schema does not have",
    });
    expect(await storeSnapshot(pool)).toEqual(before);
  }, T);

  it('a role without INSERT on a table is told so of a layout that this version can read', async () => {
    const db = 'nb157_role';
    const pool = await newDatabase(rig, db, 'store');
    await applyStep(pool);
    await grantBot(pool, db);
    await pool.query(`REVOKE INSERT ON smdb_data.guild_data FROM ${BOT_ROLE}`);
    expect(await boot(botUrl(rig, db))).toMatchObject({
      state: 'shape',
      reason: `this bot's database role ${BOT_ROLE} lacks privileges on smdb_data, which can be read by this bot (version 10): this bot's database role ${BOT_ROLE} lacks INSERT on smdb_data.guild_data`,
    });
    await pool.query(`GRANT INSERT ON smdb_data.guild_data TO ${BOT_ROLE}`);
    expect(await boot(botUrl(rig, db))).toEqual({ state: 'provisioned' });
  }, T);
});

describe('the reader row', () => {
  const key = `schema_reader:${TEN.nodeId}`;
  const rowOf = async (pool: Pool) => (await pool.query('SELECT value, updated_at FROM smdb_data.meta WHERE key = $1', [key])).rows;

  it('a boot that serves writes it, a second attempt of the same process leaves it, one that finds another value corrects it, and other machines keep theirs', async () => {
    const db = 'nb157_reader';
    const pool = await newDatabase(rig, db, 'store');
    await pool.query(`INSERT INTO smdb_data.meta (key, value) VALUES ('schema_reader:n-other', '{"v":12}')`);
    const bootAsTen = async () => {
      expect(await started(urlOf(rig, db), TEN.nodeId).provisionVerdict()).toEqual({ state: 'provisioned' });
      await endWriters();
    };
    await bootAsTen();
    const first = await rowOf(pool);
    expect(first).toEqual([{ value: READER_ROW, updated_at: expect.any(Date) }]);
    await bootAsTen();
    expect(await rowOf(pool)).toEqual(first);
    await pool.query('UPDATE smdb_data.meta SET value = $2 WHERE key = $1', [key, '{"v":9}']);
    await bootAsTen();
    expect((await rowOf(pool)).map(r => r.value)).toEqual([READER_ROW]);
    expect(await metaValue(pool, 'schema_reader:n-other')).toBe('{"v":12}');
  }, T);

  it('version 12 takes the row of the process that served here last, and refuses one that a later process did not write', async () => {
    const db = 'nb157_served';
    const pool = await newDatabase(rig, db, 'store');
    const url = urlOf(rig, db);
    expect(await started(url, TEN.nodeId).provisionVerdict()).toEqual({ state: 'provisioned' });
    await endWriters();
    const bootAs12 = async () => {
      const before = await storeSnapshot(pool);
      const verdict = await asVersion12(async () => {
        const answer = await started(url, TEN.nodeId).provisionVerdict();
        await endWriters();
        return answer;
      });
      expect(await storeSnapshot(pool)).toEqual(before);
      return (verdict as { reason: string }).reason;
    };
    await renew(claimsOn(url), { ...TEN, processId: processId() });
    expect(await bootAs12()).not.toContain('schema_reader');
    await renew(claimsOn(url), TEN);
    expect(await bootAs12()).toContain('The schema_reader row of this machine in smdb_data.meta is not from the bot process that served here last');
  }, T);

  it('a new store holds it after its first boot', async () => {
    const pool = await newDatabase(rig, 'nb157_fresh', 'empty');
    expect(await started(urlOf(rig, 'nb157_fresh'), TEN.nodeId).provisionVerdict()).toEqual({ state: 'provisioned' });
    expect((await rowOf(pool)).map(r => r.value)).toEqual([READER_ROW]);
    expect(await metaValue(pool, 'schema_version')).toBe('{"v":10}');
  }, T);

  it('version 12 refuses a database of version 10 where this machine has none, although another machine has one, and changes nothing', async () => {
    const db = 'nb157_noreader';
    const pool = await newDatabase(rig, db, 'store');
    await pool.query(`INSERT INTO smdb_data.meta (key, value) VALUES ('schema_reader:n-other', '{"v":10}')`);
    const before = await storeSnapshot(pool);
    await asVersion12(async () => {
      expect(await started(urlOf(rig, db), TEN.nodeId).provisionVerdict()).toMatchObject({
        reason: "the database holds schema version 10 and this version of the bot uses 12. smdb_data.meta has no schema_reader row of this machine, so the bot can't confirm that the version before could be put back after the change, and nothing was changed. To change it: make a backup of the database, set the bot to Off, update it, set it to Running, then run smdb data change-schema --backup-made in its console",
      });
      await endWriters();
    });
    expect(await storeSnapshot(pool)).toEqual(before);
  }, T);
});

describe("P13: the move's check of its target", () => {
  const OLDER = 'the database holds schema version 10; the bot of the machine that runs it changes it to 12 when it starts, so restart the bot there';
  const storeIdOf = async (pool: Pool) => JSON.parse(await metaValue(pool, 'store_id')) as string;
  const reasonOf = (answer: Awaited<ReturnType<typeof checkMoveTarget>>) => (answer !== null && typeof answer === 'object' ? answer.reason : answer);

  /** The check's answer, with the target as it was before and no session or scratch schema of the check left there. */
  async function checked(db: string, pool: Pool): Promise<string | null> {
    const storeId = await storeIdOf(pool);
    const before = await storeSnapshot(pool);
    const answer = reasonOf(await checkMoveTarget(urlOf(rig, db), () => storeId));
    expect(await storeSnapshot(pool)).toEqual(before);
    await vi.waitFor(async () => {
      expect((await pool.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND application_name = 'smdb-move-check'`, [db])).rows[0].n).toBe(0);
    });
    return answer;
  }

  it('a newer target that this version can read is accepted', async () => {
    const pool = await newDatabase(rig, 'nb157_mnewer', 'store');
    await applyStep(pool);
    expect(await checked('nb157_mnewer', pool)).toBeNull();
  }, T);

  it('a newer target whose store id is not the one recorded is still refused', async () => {
    const pool = await newDatabase(rig, 'nb157_mother', 'store');
    await applyStep(pool);
    expect(reasonOf(await checkMoveTarget(urlOf(rig, 'nb157_mother'), () => 'store-x')))
      .toBe(`the configured database is not the one this deployment's data lives in (store ${await storeIdOf(pool)} vs recorded store-x)`);
  }, T);

  it('a target too new to read is refused', async () => {
    const pool = await newDatabase(rig, 'nb157_mtoonew', 'store');
    await setVersion(pool, '{"v":13,"reads":12}');
    expect(await checked('nb157_mtoonew', pool))
      .toBe('the database holds schema version 13, which a bot can read from schema version 12 on, and this version of the bot uses 10; nothing was changed');
  }, T);

  it('an older target is refused, naming the machine that changes it', async () => {
    const pool = await newDatabase(rig, 'nb157_molder', 'store');
    expect(await asVersion12(() => checked('nb157_molder', pool))).toBe(OLDER);
  }, T);

  it('a stopped process of version 12 stays off an older main, saying so once, and moves there once it was changed', async () => {
    const source = await newDatabase(rig, 'nb157_from', 'store');
    await applyStep(source);
    const target = await newDatabase(rig, 'nb157_to', 'store');
    const entry = urlOf(rig, 'nb157_to');
    const storeId = await storeIdOf(target);
    await asVersion12(async () => {
      const backend = started(urlOf(rig, 'nb157_from'));
      expect(await backend.provisionVerdict()).toEqual({ state: 'provisioned' });
      await untilReady(backend);
      backend.latch({ kind: 'tie', generation: 2 });
      const moved: string[] = [];
      const steps: MoveSteps = {
        checkTarget: to => checkMoveTarget(to, () => storeId),
        claims: async () => true,
        settleRetires: async () => true,
        moved: to => { moved.push(to); },
      };
      const refusal = `[Database] Not moving to ${showEntry(entry)}: ${OLDER}; this process keeps its unsaved changes and stays stopped`;
      expect(await backend.useDatabase(entry, steps)).toBe(false);
      expect(await backend.useDatabase(entry, steps)).toBe(false);
      expect(lines.filter(line => line.startsWith('[Database] Not moving to '))).toEqual([refusal]);
      expect(backend.latchReason()).not.toBeNull();
      expect(moved).toEqual([]);
      await applyStep(target);
      expect(await backend.useDatabase(entry, steps)).toBe(true);
      expect(moved).toEqual([entry]);
      expect(backend.servesData()).toBe(true);
      await endWriters();
    });
  }, T);
});
