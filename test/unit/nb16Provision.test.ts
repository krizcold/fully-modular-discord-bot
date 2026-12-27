import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { FenceToken } from '../../src/bot/internalSetup/utils/dataBackends/backend';
import * as pg from '../../src/bot/internalSetup/utils/dataBackends/postgresBackend';
import type { SchemaStep } from '../../src/bot/internalSetup/utils/dataBackends/schemaSteps';
import * as shape from '../../src/bot/internalSetup/utils/dataBackends/storeShape';
import { fixedChooser } from '../helpers/fixedDatabase';
import { LAYOUT_12, LAYOUT_13, layoutFile, type LayoutFile } from '../helpers/nb157Layout';

const { PostgresBackend } = pg;

// NB16 sheet section 8 items 2 and 12: provision() against a scripted client. The client answers the lock, the server
// version, the encoding, the found list, the version read, the store id read and the catalog reads of both schemas from
// a script; every other statement answers no row.

const backends: InstanceType<typeof PostgresBackend>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const backend of backends.splice(0)) await backend.stop();
});

type Row = Record<string, unknown>;
type Which = 'relations' | 'columns' | 'constraints' | 'rules';

interface Script {
  encoding?: string;
  found?: Row | ((call: number) => Row);
  version?: Row[];
  catalog?: (schema: string, which: Which) => Row[];
  fail?: (sql: string, index: number) => Error | undefined;
  storeId?: Row[];
  versionNum?: string;
  markerStoreId?: () => string | null;
}

const LOCK = /^SELECT pg_try_advisory_xact_lock\(hashtext\('smdb_data_bootstrap'\)\) AS locked$/;
const STORE_ID = /^SELECT 1 FROM ONLY smdb_data\.meta WHERE key = 'store_id'$/;
const FOUND = /has_database_privilege/;
const VERSION = /^SELECT value::text FROM ONLY smdb_data\.meta WHERE key = 'schema_version'/;
const SCRATCH = /^CREATE SCHEMA IF NOT EXISTS smdb_shape_[0-9a-f]{12}$/;

function whichCatalog(sql: string): Which | null {
  if (/pg_get_partkeydef/.test(sql)) return 'relations';
  if (/format_type/.test(sql)) return 'columns';
  if (/pg_get_constraintdef/.test(sql)) return 'constraints';
  if (/pg_get_triggerdef/.test(sql)) return 'rules';
  return null;
}

function scripted(script: Script) {
  const backend = new PostgresBackend({ chooser: fixedChooser('postgres://nobody@127.0.0.1:9/none'), markerStoreId: script.markerStoreId });
  backends.push(backend);
  const sent: string[] = [];
  const params: Array<unknown[] | undefined> = [];
  let foundCalls = 0;
  const client = {
    query: async (statement: string | { text: string; values?: unknown[] }, values?: unknown[]) => {
      const sql = (typeof statement === 'string' ? statement : statement.text).trim();
      const args = typeof statement === 'string' ? values : statement.values;
      sent.push(sql);
      params.push(args);
      const failure = script.fail?.(sql, sent.length - 1);
      if (failure) throw failure;
      if (LOCK.test(sql)) return { rows: [{ locked: true }], rowCount: 1 };
      if (sql === 'SHOW server_version_num') return { rows: [{ server_version_num: script.versionNum ?? '160004' }], rowCount: 1 };
      if (STORE_ID.test(sql)) {
        const rows = script.storeId ?? [{ '?column?': 1 }];
        return { rows, rowCount: rows.length };
      }
      if (sql === 'SHOW server_encoding') return { rows: [{ server_encoding: script.encoding ?? 'UTF8' }], rowCount: 1 };
      if (FOUND.test(sql)) {
        foundCalls += 1;
        const row = typeof script.found === 'function' ? script.found(foundCalls) : script.found ?? foundRow();
        return { rows: [row], rowCount: 1 };
      }
      if (VERSION.test(sql)) {
        const rows = script.version ?? [];
        return { rows, rowCount: rows.length };
      }
      const which = whichCatalog(sql);
      if (which) {
        const rows = script.catalog?.(String(args?.[0]), which) ?? [];
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => {},
  };
  const connect = vi.fn(async () => client);
  (backend.getPool() as unknown as { connect: unknown }).connect = connect;
  return { backend, sent, params };
}

const internals = (b: InstanceType<typeof PostgresBackend>) => b as unknown as { provision(): Promise<void>; provisioned: boolean; schemaMismatch: boolean };
function quiet() {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  return vi.spyOn(console, 'error').mockImplementation(() => {});
}

function fr(name: string, kind: string, extra: Row = {}): Row {
  const table = ['r', 'p', 'v', 'm', 'f'].includes(kind);
  const seq = kind === 'S';
  return {
    name, kind, is_partition: false,
    select: table ? true : null, insert: table ? true : null, update: table ? true : null, delete: table ? true : null,
    usage: seq ? true : null, update_seq: seq ? true : null, ...extra,
  };
}

const GOOD_META = { kind: 'r', key_text: true, value_text: true, value_not_null: true, rls: false, unique_key: true, select: true };

function foundRow(extra: Row = {}): Row {
  return {
    role: 'smdb_bot', db: 'smdb', db_create: true, schema_exists: true, schema_usage: true, schema_create: true,
    relations: [fr('meta', 'r'), fr('meta_pkey', 'i')], meta: GOOD_META, ...extra,
  };
}

const EMPTY_FOUND = { role: 'smdb_bot', db: 'smdb', db_create: true, schema_exists: false, schema_usage: null, schema_create: null, relations: [], meta: null };

function relRow(name: string, kind: string, extra: Row = {}): Row {
  return {
    name, kind, persistence: 'p', is_partition: false, rls: false, force_rls: false,
    access_method: kind === 'r' ? 'heap' : null, partition_key: null, bound: null, parent: null, inherits: [],
    index_def: null, index_valid: null, index_table: null, seq_increment: null, seq_min: null, seq_max: null,
    seq_cache: null, seq_cycle: null, ...extra,
  };
}

function colRow(rel: string, name: string, type: string, notNull: boolean, extra: Row = {}): Row {
  return {
    rel, name, type, not_null: notNull, default_expr: null, identity: '', generated: '', generated_expr: null,
    collation: type === 'text' ? '"default"' : null, storage: type === 'text' ? 'x' : 'p', not_null_validated: null, ...extra,
  };
}

const CURRENT = [{ value: JSON.stringify({ v: pg.SCHEMA_VERSION }) }];

/** The frozen schema statements without its seed rows, as the fresh path and the scratch send them. */
const frozenSchema = () => [...FROZEN.ddl, ...FROZEN.partitions].filter(s => !s.startsWith('INSERT')).map(s => s.trim());

const SEQ_PARAMS = { seq_increment: '1', seq_min: '1', seq_max: '9223372036854775807', seq_cache: '1', seq_cycle: false };
const PLAIN_TABLES = ['meta', 'guild_ownership', 'shard_claims', 'claim_clock', 'shard_nodes', 'reshard', 'identify_slots', 'guild_data_graveyard', 'guild_requests', 'shared_docs', 'shared_lines', 'shared_modules', 'shared_module_files', 'shared_module_status', 'shared_ops'];
const PARTITIONED = ['guild_data', 'guild_append'];
const SEQUENCES = ['claim_seq', 'guild_append_seq', 'shared_rev_seq'];
const partitionNames = (t: string) => Array.from({ length: 32 }, (_, i) => [`${t}_p${String(i).padStart(2, '0')}`, i] as const);

/** The relations the fresh path made, as a found list on real Postgres lists them, every privilege held. */
function madeFound(transform: (r: Row) => Row = r => r): Row {
  const relations = [
    ...PLAIN_TABLES.map(t => fr(t, 'r')),
    ...PARTITIONED.map(t => fr(t, 'p')),
    ...SEQUENCES.map(s => fr(s, 'S')),
    ...PARTITIONED.flatMap(t => partitionNames(t).map(([p]) => fr(p, 'r', { is_partition: true }))),
  ];
  return foundRow({ relations: relations.map(transform) });
}

/** Both schemas' relations: the reference the scratch gives and the store the fresh path made, alike. */
function madeCatalog(_schema: string, which: Which): Row[] {
  if (which !== 'relations') return [];
  return [
    ...PLAIN_TABLES.map(t => relRow(t, 'r')),
    ...PARTITIONED.map(t => relRow(t, 'p', { partition_key: 'HASH (guild_id)', access_method: null })),
    ...SEQUENCES.map(s => relRow(s, 'S', SEQ_PARAMS)),
    ...PARTITIONED.flatMap(t => partitionNames(t).map(([p, i]) => relRow(p, 'r', {
      is_partition: true, parent: `smdb_data.${t}`, bound: `FOR VALUES WITH (modulus 32, remainder ${i})`,
    }))),
  ];
}

describe('a provisioned store of the right shape', () => {
  it('sends BEGIN, READ COMMITTED, the lock, the server version, the SET LOCALs, the encoding, the found list, the version, the scratch, the store id read, the seed rows and COMMIT', async () => {
    quiet();
    const { backend, sent } = scripted({ version: CURRENT });
    await internals(backend).provision();
    expect(await backend.provisionVerdict()).toEqual({ state: 'provisioned' });
    expect(sent[0]).toBe('BEGIN');
    expect(sent[1]).toBe('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    expect(LOCK.test(sent[2])).toBe(true);
    expect(sent.slice(3, 8)).toEqual([
      'SHOW server_version_num',
      'SET LOCAL search_path = pg_catalog',
      'SET LOCAL quote_all_identifiers = off',
      'SET LOCAL default_table_access_method = heap',
      'SHOW server_encoding',
    ]);
    expect(FOUND.test(sent[8])).toBe(true);
    expect(VERSION.test(sent[9])).toBe(true);
    expect(sent[10]).toBe('SAVEPOINT shape');
    expect(SCRATCH.test(sent[11])).toBe(true);
    const scratch = sent[11].replace('CREATE SCHEMA IF NOT EXISTS ', '');
    const ddl = frozenSchema().slice(1).map(s => s.replaceAll('smdb_data', scratch));
    expect(sent.slice(12, 12 + ddl.length)).toEqual(ddl);
    expect(sent.filter(s => /^INSERT\b/.test(s) && s.includes(scratch))).toEqual([]);
    const catalog = ['relations', 'columns', 'constraints', 'rules'];
    expect(sent.slice(12 + ddl.length, 16 + ddl.length).map(whichCatalog)).toEqual(catalog);
    expect(sent.slice(16 + ddl.length, 18 + ddl.length)).toEqual(['ROLLBACK TO SAVEPOINT shape', 'RELEASE SAVEPOINT shape']);
    expect(sent.slice(18 + ddl.length, 22 + ddl.length).map(whichCatalog)).toEqual(catalog);
    expect(sent.slice(22 + ddl.length).map(s => s.split('(')[0].trim())).toEqual([
      "SELECT 1 FROM ONLY smdb_data.meta WHERE key = 'store_id'",
      'INSERT INTO smdb_data.claim_clock',
      'INSERT INTO smdb_data.reshard',
      'COMMIT',
    ]);
    expect(sent.filter(s => /^CREATE\b/.test(s) && /smdb_data/.test(s))).toEqual([]);
    expect(backend.servesData()).toBe(true);
  });

  it('writes no store id into the store it found (DL-2)', async () => {
    quiet();
    const { backend, sent } = scripted({ version: CURRENT });
    await internals(backend).provision();
    expect(sent.filter(s => /^INSERT INTO smdb_data\.meta/.test(s))).toEqual([]);
  });
});

describe('no privilege function is given a name', () => {
  const named = (sent: string[]) => sent.filter(s => /has_table_privilege\('|has_sequence_privilege\('|has_schema_privilege\('/.test(s));

  it("row 8's store: no meta, so decision 5's mode, and nothing names meta or the sequence", async () => {
    const errors = quiet();
    const { backend, sent } = scripted({
      found: foundRow({ relations: [fr('guild_data_graveyard', 'r'), fr('guild_data_graveyard_pkey', 'i'), fr('guild_graveyard_ttl_idx', 'i')], meta: null }),
      catalog: (schema, which) => {
        if (which === 'relations') return schema === 'smdb_data'
          ? [relRow('guild_data_graveyard', 'r')]
          : [relRow('guild_data_graveyard', 'r'), relRow('guild_append_seq', 'S', { seq_increment: '1', seq_min: '1', seq_max: '9', seq_cache: '1', seq_cycle: false })];
        if (which === 'columns') return [colRow('guild_data_graveyard', 'reason', 'text', schema !== 'smdb_data')];
        return [];
      },
    });
    await internals(backend).provision();
    const verdict = await backend.provisionVerdict();
    expect(verdict.state).toBe('shape');
    expect((verdict as { reason: string }).reason.startsWith("the database's smdb_data holds objects but no schema_version")).toBe(true);
    expect(named(sent)).toEqual([]);
    expect(sent.filter(s => /smdb_data\.meta\b/.test(s))).toEqual([]);
    const lines = errors.mock.calls.map(c => String(c[0]));
    expect(lines.some(l => l.includes('meta'))).toBe(false);
    expect(lines.some(l => l.includes('guild_append_seq'))).toBe(false);
  });

  it("row 35's store: meta reads this bot's version, guild_append_seq is absent and named missing, with no privilege line", async () => {
    const errors = quiet();
    const { backend, sent } = scripted({
      version: CURRENT,
      catalog: (schema, which) => {
        if (which !== 'relations') return [];
        const base = [relRow('meta', 'r')];
        return schema === 'smdb_data' ? base : [...base, relRow('guild_append_seq', 'S', { seq_increment: '1', seq_min: '1', seq_max: '9', seq_cache: '1', seq_cycle: false })];
      },
    });
    await internals(backend).provision();
    const verdict = await backend.provisionVerdict() as { state: string; reason: string };
    expect(verdict.state).toBe('shape');
    expect(verdict.reason).toBe(`the database's smdb_data differs from this bot's schema (version ${pg.SCHEMA_VERSION}): smdb_data.guild_append_seq (sequence) is missing`);
    expect(named(sent)).toEqual([]);
    expect(errors.mock.calls.map(c => String(c[0])).filter(l => /lacks/.test(l))).toEqual([]);
  });
});

describe('the encoding', () => {
  it.each(['LATIN1', 'SQL_ASCII'])('%s is refused right after SHOW, before anything of smdb_data is read', async encoding => {
    quiet();
    const { backend, sent } = scripted({ encoding });
    await internals(backend).provision();
    expect(sent.slice(-2)).toEqual(['SHOW server_encoding', 'ROLLBACK']);
    expect(sent.some(s => FOUND.test(s) || VERSION.test(s) || /SAVEPOINT/.test(s))).toBe(false);
    const refusal = shape.encodingRefusal(encoding);
    expect(await backend.provisionVerdict()).toEqual({ state: 'shape', reason: refusal.reason, fix: refusal.fix });
    expect(backend.servesData()).toBe(false);
  });

  // MB2: a lost connection is no answer, so under NB5's spoil rule nothing more is sent on that client.
  it('a throw of SHOW sends nothing more, rethrows and latches nothing', async () => {
    quiet();
    const { backend, sent } = scripted({ fail: sql => (sql === 'SHOW server_encoding' ? Object.assign(new Error('gone'), { code: '08006' }) : undefined) });
    await expect(internals(backend).provision()).rejects.toThrow('gone');
    expect(sent[sent.length - 1]).toBe('SHOW server_encoding');
    expect(sent).not.toContain('ROLLBACK');
    expect(internals(backend).schemaMismatch).toBe(false);
  });
});

describe('the privilege gate', () => {
  const gated: Array<[string, Row]> = [
    ['CREATE on the database, a store with objects', foundRow({ db_create: false })],
    ['CREATE on the database, an empty found list', { ...EMPTY_FOUND, db_create: false }],
    ['USAGE on the schema', foundRow({ schema_usage: false })],
    ['SELECT on meta', foundRow({ relations: [fr('meta', 'r', { select: false }), fr('meta_pkey', 'i')], meta: { ...GOOD_META, select: false } })],
    ['CREATE on an empty schema', foundRow({ relations: [], meta: null, schema_create: false })],
  ];

  it.each(gated)('%s: ROLLBACK right after the found list, the gate header', async (_name, row) => {
    const errors = quiet();
    const { backend, sent } = scripted({ found: row, version: CURRENT });
    await internals(backend).provision();
    expect(FOUND.test(sent[sent.length - 2])).toBe(true);
    expect(sent[sent.length - 1]).toBe('ROLLBACK');
    expect(sent.some(s => VERSION.test(s) || /SAVEPOINT/.test(s))).toBe(false);
    const verdict = await backend.provisionVerdict() as { state: string; reason: string };
    expect(verdict.state).toBe('shape');
    expect(verdict.reason).toMatch(/^this bot's database role smdb_bot lacks privileges it needs on /);
    expect(errors.mock.calls.map(c => String(c[0])).filter(l => l.startsWith('[PostgresBackend] schema difference: ')).length).toBeGreaterThan(0);
  });

  it('lists every false privilege of the found list', async () => {
    const errors = quiet();
    const row = foundRow({
      schema_usage: false,
      relations: [fr('meta', 'r', { select: false, delete: false }), fr('claim_seq', 'S', { update_seq: false }), fr('guild_data', 'p', { insert: false }), fr('foreign_x', 'r', { insert: false })],
      meta: { ...GOOD_META, select: false },
    });
    const { backend } = scripted({ found: row });
    await internals(backend).provision();
    expect(errors.mock.calls.map(c => String(c[0])).filter(l => l.startsWith('[PostgresBackend] schema difference: '))).toEqual([
      "[PostgresBackend] schema difference: this bot's database role smdb_bot lacks USAGE on schema smdb_data",
      "[PostgresBackend] schema difference: this bot's database role smdb_bot lacks UPDATE on sequence smdb_data.claim_seq",
      "[PostgresBackend] schema difference: this bot's database role smdb_bot lacks INSERT on smdb_data.guild_data",
      "[PostgresBackend] schema difference: this bot's database role smdb_bot lacks SELECT on smdb_data.meta",
      "[PostgresBackend] schema difference: this bot's database role smdb_bot lacks DELETE on smdb_data.meta",
    ]);
  });
});

describe('an empty smdb_data (the schema, its privileges, no relation)', () => {
  it('takes the fresh path', async () => {
    quiet();
    const { backend, sent } = scripted({ found: foundRow({ relations: [], meta: null }), version: CURRENT });
    await internals(backend).provision();
    expect(await backend.provisionVerdict()).toEqual({ state: 'provisioned' });
    expect(sent).toContain('CREATE SCHEMA IF NOT EXISTS smdb_data');
    expect(sent[sent.length - 1]).toBe('COMMIT');
  });
});

describe('a provisioned store of the right shape whose role lacks a privilege', () => {
  it('INSERT false on guild_data: the right-shape privilege header', async () => {
    quiet();
    const { backend, sent } = scripted({
      version: CURRENT,
      found: foundRow({ relations: [fr('meta', 'r'), fr('guild_data', 'p', { insert: false })] }),
      catalog: (_schema, which) => (which === 'relations' ? [relRow('meta', 'r'), relRow('guild_data', 'p', { partition_key: 'HASH (guild_id)' })] : []),
    });
    await internals(backend).provision();
    const verdict = await backend.provisionVerdict() as { state: string; reason: string; fix: string };
    expect(verdict.reason).toBe(`this bot's database role smdb_bot lacks privileges on smdb_data, which matches this bot's schema (version ${pg.SCHEMA_VERSION}): this bot's database role smdb_bot lacks INSERT on smdb_data.guild_data`);
    expect(verdict.fix).not.toContain('RENAME');
    expect(sent[sent.length - 1]).toBe('ROLLBACK');
  });
});

describe('a provisioned store with a difference', () => {
  it('rolls back after the catalog reads and sends nothing that writes smdb_data', async () => {
    quiet();
    const { backend, sent } = scripted({
      version: CURRENT,
      catalog: (schema, which) => (which === 'relations' && schema === 'smdb_data' ? [relRow('meta', 'r'), relRow('x', 'r')] : which === 'relations' ? [relRow('meta', 'r')] : []),
    });
    await internals(backend).provision();
    expect(sent.slice(-7, -5)).toEqual(['ROLLBACK TO SAVEPOINT shape', 'RELEASE SAVEPOINT shape']);
    expect(sent.slice(-5, -1).map(whichCatalog)).toEqual(['relations', 'columns', 'constraints', 'rules']);
    expect(sent.at(-1)).toBe('ROLLBACK');
    expect(sent.filter(s => /^(INSERT|CREATE|UPDATE|DELETE|ALTER)\b/.test(s) && /smdb_data\./.test(s))).toEqual([]);
    expect(await backend.provisionVerdict()).toEqual({
      state: 'shape',
      reason: `the database's smdb_data differs from this bot's schema (version ${pg.SCHEMA_VERSION}): smdb_data.x (table) is not part of this bot's schema`,
      fix: "Gates stay closed and nothing in the database was changed; point DATA_BACKEND_URL at a database whose smdb_data matches this bot's schema in the env editor of the bot manager (or /data/.env on a bot without a manager), or correct the differences above in the database and restart the bot",
    });
    expect(backend.servesData()).toBe(false);
  });
});

describe('no version, objects found', () => {
  it("is refused in decision 5's mode with nothing on smdb_data sent", async () => {
    quiet();
    const { backend, sent } = scripted({ version: [] });
    await internals(backend).provision();
    const verdict = await backend.provisionVerdict() as { state: string; reason: string };
    expect(verdict.reason.startsWith("the database's smdb_data holds objects but no schema_version")).toBe(true);
    expect(sent[sent.length - 1]).toBe('ROLLBACK');
    expect(sent.filter(s => /^(INSERT|CREATE|UPDATE|DELETE|ALTER)\b/.test(s) && /smdb_data\./.test(s))).toEqual([]);
  });
});

describe("meta's gate", () => {
  const causes: Array<[string, Row, string]> = [
    ['a view', { kind: 'v' }, 'smdb_data.meta is a view, not a table'],
    ['without key', { key_text: false }, 'smdb_data.meta has no text column key'],
    ['without value', { value_text: false }, 'smdb_data.meta has no text column value'],
    ['value nullable', { value_not_null: false }, 'smdb_data.meta column value allows NULL'],
    ['row level security on', { rls: true }, 'row level security on smdb_data.meta can hide rows'],
    ['no unique index on key', { unique_key: false }, 'smdb_data.meta has no unique index on key, so it can hold more than one schema_version'],
  ];

  it.each(causes)('%s: no version read, the "can\'t be read" header naming the cause', async (_name, facts, cause) => {
    const errors = quiet();
    const { backend, sent } = scripted({ found: foundRow({ meta: { ...GOOD_META, ...facts } }), version: CURRENT });
    await internals(backend).provision();
    expect(sent.some(s => VERSION.test(s))).toBe(false);
    const verdict = await backend.provisionVerdict() as { state: string; reason: string; fix: string };
    expect(verdict.state).toBe('shape');
    expect(verdict.reason.startsWith(`the database's smdb_data holds objects and its schema_version can't be read (${cause}), so this bot can't confirm`)).toBe(true);
    expect(verdict.fix).not.toContain('RENAME');
    expect(errors.mock.calls.map(c => String(c[0]))[0]).toBe(`[PostgresBackend] schema-mismatch: smdb_data holds 2 object(s) and its schema_version can't be read (${cause}), so this bot can't confirm what made them or that they are complete; refusing to serve`);
  });

  it.each([
    ['two rows', [...CURRENT, { value: '{"v":2}' }], 'smdb_data.meta holds 2 schema_version rows'],
    ['a NULL value', [{ value: null }], 'smdb_data.meta holds a schema_version row with no value'],
  ])('the version read answering %s', async (_name, rows, cause) => {
    quiet();
    const { backend } = scripted({ version: rows as Row[] });
    await internals(backend).provision();
    const verdict = await backend.provisionVerdict() as { state: string; reason: string };
    expect(verdict.state).toBe('shape');
    expect(verdict.reason).toContain(`its schema_version can't be read (${cause})`);
  });

  it('a schema_version row that is no version is the version mismatch, with no scratch', async () => {
    quiet();
    const { backend, sent } = scripted({ version: [{ value: '999' }] });
    await internals(backend).provision();
    expect(await backend.provisionVerdict()).toEqual({ state: 'mismatch', found: '999' });
    expect(sent.some(s => /SAVEPOINT|smdb_shape_/.test(s))).toBe(false);
    expect(sent[sent.length - 1]).toBe('ROLLBACK');
  });
});

describe('a fresh database', () => {
  it('makes the schema, compares it and re-reads the privileges before any row, between one BEGIN and one COMMIT', async () => {
    quiet();
    const { backend, sent } = scripted({ found: call => (call === 1 ? EMPTY_FOUND : madeFound()), version: CURRENT, catalog: madeCatalog });
    await internals(backend).provision();
    expect(await backend.provisionVerdict()).toEqual({ state: 'provisioned' });
    expect(sent.filter(s => s === 'BEGIN')).toHaveLength(1);
    expect(sent.filter(s => s === 'COMMIT')).toHaveLength(1);
    expect(sent.indexOf('BEGIN')).toBe(0);
    const at = sent.indexOf('SHOW server_encoding');
    expect(FOUND.test(sent[at + 1])).toBe(true);
    const own = frozenSchema();
    expect(sent.slice(at + 2, at + 2 + own.length)).toEqual(own);
    expect(sent[at + 2 + own.length]).toBe('SAVEPOINT shape');
    expect(SCRATCH.test(sent[at + 3 + own.length])).toBe(true);
    const read = sent.indexOf('RELEASE SAVEPOINT shape') + 1;
    expect(sent.slice(read, read + 4).map(whichCatalog)).toEqual(['relations', 'columns', 'constraints', 'rules']);
    const tail = sent.slice(read + 3);
    expect(tail.length).toBe(8);
    expect(FOUND.test(tail[1])).toBe(true);
    expect(tail.slice(2, 4)).toEqual(FROZEN.ddl.filter(s => s.startsWith('INSERT')).map(s => s.trim()));
    expect(tail[4]).toMatch(/^INSERT INTO smdb_data\.meta \(key, value\) VALUES \('schema_version', \$1\) ON CONFLICT \(key\) DO NOTHING$/);
    expect(VERSION.test(tail[5])).toBe(true);
    expect(tail[6]).toMatch(/^INSERT INTO smdb_data\.meta \(key, value\) VALUES \('store_id'/);
    expect(tail[7]).toBe('COMMIT');
  });

  it('R2-T2: the second found list lists the made tables with DELETE false: ROLLBACK, no row written, the fresh privilege texts', async () => {
    const errors = quiet();
    const noDelete = (r: Row) => (['r', 'p'].includes(String(r.kind)) ? { ...r, delete: false } : r);
    const { backend, sent } = scripted({
      found: call => (call === 1 ? EMPTY_FOUND : madeFound(noDelete)),
      version: CURRENT,
      catalog: madeCatalog,
    });
    await internals(backend).provision();
    const lines = ['claim_clock', 'guild_append', 'guild_data', 'guild_data_graveyard', 'guild_ownership', 'guild_requests', 'identify_slots', 'meta', 'reshard', 'shard_claims', 'shard_nodes', 'shared_docs', 'shared_lines', 'shared_module_files', 'shared_module_status', 'shared_modules', 'shared_ops']
      .map(t => `this bot's database role smdb_bot lacks DELETE on smdb_data.${t}`);
    expect(await backend.provisionVerdict()).toEqual({
      state: 'shape',
      reason: `this bot's database role smdb_bot lacked privileges on the schema it made in the database, so it was rolled back (default privileges or an event trigger take them from new tables): ${lines.slice(0, 5).join('; ')}; and 12 more (the bot's log lists them)`,
      fix: "Gates stay closed and nothing in the database was changed; as smdb_bot or a superuser, run ALTER DEFAULT PRIVILEGES FOR ROLE smdb_bot GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO smdb_bot; ALTER DEFAULT PRIVILEGES FOR ROLE smdb_bot GRANT USAGE, UPDATE ON SEQUENCES TO smdb_bot (SELECT * FROM pg_default_acl lists what is set), remove any event trigger that revokes privileges on new tables, and restart the bot",
    });
    expect(errors.mock.calls.map(c => String(c[0])).filter(l => l.startsWith('[PostgresBackend] schema'))).toEqual([
      "[PostgresBackend] schema-mismatch: this bot's database role smdb_bot lacked 17 privilege(s) on the schema it made in the database, so it was rolled back before it was committed (default privileges set with ALTER DEFAULT PRIVILEGES, or an event trigger, take them from new tables); refusing to serve",
      ...lines.map(l => `[PostgresBackend] schema difference: ${l}`),
    ]);
    expect(whichCatalog(sent[sent.length - 3])).toBe('rules');
    expect(sent.at(-1)).toBe('ROLLBACK');
    expect(FOUND.test(sent[sent.length - 2])).toBe(true);
    expect(sent.filter(s => /^INSERT\b/.test(s))).toEqual([]);
    expect(sent).not.toContain('COMMIT');
  });

  it('a difference in the new store: ROLLBACK, the fresh header, no second found list', async () => {
    quiet();
    const { backend, sent } = scripted({
      found: EMPTY_FOUND,
      version: CURRENT,
      catalog: (schema, which) => {
        if (which === 'relations') return [relRow('guild_data', 'p', { partition_key: 'HASH (guild_id)' })];
        return which === 'rules' && schema === 'smdb_data' ? [{ rel: 'guild_data', what: 'trigger', name: 't', def: 'CREATE TRIGGER t' }] : [];
      },
    });
    await internals(backend).provision();
    const verdict = await backend.provisionVerdict() as { state: string; reason: string };
    expect(verdict.reason).toBe("the schema this bot made in the database differed from this bot's schema and was rolled back (an event trigger or another program changes new tables): smdb_data.guild_data has trigger t (CREATE TRIGGER t), which this bot's schema does not have");
    expect(sent.filter(s => FOUND.test(s))).toHaveLength(1);
    expect(sent[sent.length - 1]).toBe('ROLLBACK');
    expect(sent).not.toContain('COMMIT');
  });

  it('a second found list with INSERT false on guild_data: ROLLBACK and the fresh privilege header', async () => {
    quiet();
    const { backend, sent } = scripted({
      found: call => (call === 1 ? EMPTY_FOUND : foundRow({ relations: [fr('meta', 'r'), fr('guild_data', 'p', { insert: false })] })),
      version: CURRENT,
      catalog: (_schema, which) => (which === 'relations' ? [relRow('meta', 'r'), relRow('guild_data', 'p', { partition_key: 'HASH (guild_id)' })] : []),
    });
    await internals(backend).provision();
    const verdict = await backend.provisionVerdict() as { state: string; reason: string };
    expect(verdict.reason).toBe("this bot's database role smdb_bot lacked privileges on the schema it made in the database, so it was rolled back (default privileges or an event trigger take them from new tables): this bot's database role smdb_bot lacks INSERT on smdb_data.guild_data");
    expect(sent[sent.length - 1]).toBe('ROLLBACK');
    expect(sent).not.toContain('COMMIT');
  });

  it('item 12: a throw at the 30th DDL statement rolls back, latches nothing, and the same backend provisions on its retry', async () => {
    quiet();
    let ddlSeen = 0;
    const { backend, sent } = scripted({
      found: EMPTY_FOUND,
      version: CURRENT,
      fail: sql => {
        if (!(/^CREATE (TABLE|INDEX|SEQUENCE|SCHEMA)/.test(sql) && /smdb_data/.test(sql))) return undefined;
        ddlSeen += 1;
        return ddlSeen === 30 ? Object.assign(new Error('connection lost'), { code: '08006' }) : undefined;
      },
    });
    await expect(internals(backend).provision()).rejects.toThrow('connection lost');
    expect(sent[sent.length - 1]).toMatch(/^CREATE /);
    expect(sent).not.toContain('ROLLBACK');
    expect(internals(backend).schemaMismatch).toBe(false);
    expect(internals(backend).provisioned).toBe(false);
    const firstAttempt = sent.length;
    await internals(backend).provision();
    expect(await backend.provisionVerdict()).toEqual({ state: 'provisioned' });
    const retry = sent.slice(firstAttempt);
    expect(retry[0]).toBe('BEGIN');
    expect(retry[1]).toBe('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    expect(LOCK.test(retry[2])).toBe(true);
    expect(retry.filter(s => s === 'BEGIN')).toHaveLength(1);
    expect(retry.filter(s => s === 'COMMIT')).toHaveLength(1);
    expect(retry).not.toContain('ROLLBACK');
  });
});

describe('checkShape on its own', () => {
  it('sends only its savepoints, the scratch and the catalog reads, and latches nothing', async () => {
    const sent: string[] = [];
    const client = {
      query: async (text: string) => {
        sent.push(text.trim());
        return { rows: [], rowCount: 0 };
      },
    };
    const result = await shape.checkShape(client, 'provisioned');
    expect(result.differences).toEqual([]);
    expect(sent.filter(s => /^(BEGIN|COMMIT|ROLLBACK)\b/.test(s) && !/SAVEPOINT/.test(s))).toEqual([]);
    expect(sent[0]).toBe('SAVEPOINT shape');
    expect(sent.slice(-6, -4)).toEqual(['ROLLBACK TO SAVEPOINT shape', 'RELEASE SAVEPOINT shape']);
    expect(sent.slice(-4).map(whichCatalog)).toEqual(['relations', 'columns', 'constraints', 'rules']);
    expect(sent.filter(s => /\b(FROM|INTO|UPDATE|TABLE)\s+(ONLY\s+)?smdb_data\./.test(s))).toEqual([]);
  });
});

describe('a throw at any statement of the check', () => {
  const failures: Array<[string, RegExp]> = [
    ['the found list', FOUND],
    ['the version read', VERSION],
    ['the savepoint', /^SAVEPOINT shape$/],
    ['a catalog read', /pg_get_constraintdef/],
    ['the store id read', STORE_ID],
    ['the claim_clock insert', /^INSERT INTO smdb_data\.claim_clock/],
    ['the COMMIT', /^COMMIT$/],
  ];

  // MB2: 57014 is the server's answer, so the transaction is rolled back on the client; 08006 with no server answer
  // spoils the lease under NB5's rule, so nothing more is sent and the client is destroyed.
  it.each(failures.flatMap(([name, at]) => [['57014', name, at], ['08006', name, at]] as Array<[string, string, RegExp]>))('%s at %s: ROLLBACK when answered, rethrow, no latch', async (code, _name, at) => {
    quiet();
    const failure = () => Object.assign(new Error(`failed ${code}`), code === '57014' ? { code, severity: 'ERROR' } : { code });
    const { backend, sent } = scripted({ version: CURRENT, fail: sql => (at.test(sql) ? failure() : undefined) });
    await expect(internals(backend).provision()).rejects.toThrow(`failed ${code}`);
    if (code === '57014') expect(sent[sent.length - 1]).toBe('ROLLBACK');
    else {
      expect(sent[sent.length - 1]).toMatch(at);
      expect(sent).not.toContain('ROLLBACK');
    }
    expect(internals(backend).schemaMismatch).toBe(false);
    expect(internals(backend).provisioned).toBe(false);
  });
});

const FIXTURES = path.join(__dirname, '..', 'fixtures', 'schema');
const fixtureFiles = (): Record<number, LayoutFile> => Object.fromEntries(fs.readdirSync(FIXTURES).map(name => {
  const n = /^(\d+)\.json$/.exec(name);
  if (!n) throw new Error(`test/fixtures/schema/${name} is no layout file`);
  return [Number(n[1]), layoutFile(Number(n[1]))];
}));

/** The current layout's file. A raised version without a file is told by the pin below, so the file of 10 stands in here. */
const FROZEN = fixtureFiles()[pg.SCHEMA_VERSION] ?? layoutFile(10);

// NB157 sheet section 5 (i): what pins the layout.
const FIRST_LAYOUT = 10;
/** Numbers that were pushed and taken back (11, with NB145): no step and no file uses one. */
const TAKEN_BACK = [11];
/** The sha256 of each layout that has a file, the current one too, as digestOf gives it. A new layout adds its line; no line changes. */
const PUSHED: Record<number, string> = {
  10: '952a20b932e9b669fa6da548c251450ab18fa1a525270c21999f3ad61939dea3',
};
const LAYOUT_CHANGED = 'the layout changed: raise SCHEMA_VERSION to a number that was never pushed, add the step and the file of the new version; never change the file of a version that was pushed';
/** Tables whose time grows with the bot, and their partitions: a step may only add columns to them. */
const LARGE = /^(guild_data|guild_append)(_p\d+)?$|^guild_data_graveyard$/;

interface Pin {
  version: number;
  steps: readonly SchemaStep[];
  ddl: string[];
  partitions: string[];
  files: Record<number, LayoutFile>;
  pushed: Record<number, string>;
}

const digestOf = (layout: Pick<LayoutFile, 'ddl' | 'partitions'>) =>
  createHash('sha256').update(JSON.stringify([...layout.ddl, ...layout.partitions])).digest('hex');

/** The parts of a list between the commas that stand outside every parenthesis. */
function parts(list: string): string[] {
  const out = [''];
  let depth = 0;
  for (const c of list) {
    if (c === '(') depth += 1;
    if (c === ')') depth -= 1;
    if (c === ',' && depth === 0) out.push('');
    else out[out.length - 1] += c;
  }
  return out.map(p => p.trim());
}

const CONSTANT = /\bDEFAULT\s+(''(::[\w ]+?)?|-?\d+(\.\d+)?|true|false)(?=\s+NOT NULL\b|$)/i;
/** A type that is a sequence, a default from it and NOT NULL in one word. */
const SERIAL = /^((?:BIG|SMALL)?SERIAL|SERIAL[248])\b/i;

/** Why a step may not hold this statement, or null. */
function statementFault(statement: string): string | null {
  // The text of a literal is no SQL: a word such as 'references' in a CHECK list counts for nothing.
  const sql = statement.replace(/'(?:[^']|'')*'/g, "''").replace(/\s+/g, ' ').trim();
  if (/;|--|\/\*/.test(sql)) return 'holds a comment or a second statement';
  if (/^CREATE SEQUENCE (IF NOT EXISTS )?smdb_data\.\w+\b/i.test(sql)) return null;
  if (/^CREATE TABLE (IF NOT EXISTS )?smdb_data\.\w+ ?\(.*\)$/i.test(sql)) {
    const word = /\b(REFERENCES|PARTITION|INHERITS)\b/i.exec(sql);
    return word ? `makes a table with ${word[1].toUpperCase()}` : null;
  }
  const index = /^CREATE INDEX (?:IF NOT EXISTS )?\w+ ON (?:ONLY )?smdb_data\.(\w+)/i.exec(sql);
  if (index) return LARGE.test(index[1]) ? `makes an index on ${index[1]}` : null;
  const alter = /^ALTER TABLE smdb_data\.(\w+) (.+)$/i.exec(sql);
  if (!alter) return 'is none of the statements that a step may hold';
  const [, table, list] = alter;
  const actions = parts(list);
  const dropped = /^DROP CONSTRAINT (\w+)$/i.exec(actions[0]);
  if (dropped) {
    const added = /^ADD CONSTRAINT (\w+) CHECK ?\(.*\)$/i.exec(actions[1] ?? '');
    if (actions.length !== 2 || !added || added[1] !== dropped[1]) return `drops constraint ${dropped[1]} without adding a CHECK of the same name`;
    return LARGE.test(table) ? `changes a CHECK of ${table}` : null;
  }
  for (const action of actions) {
    const column = /^ADD COLUMN (?:IF NOT EXISTS )?(\w+) (.+)$/i.exec(action);
    if (!column) return 'is none of the statements that a step may hold';
    const word = SERIAL.exec(column[2]) ?? /\b(CHECK|UNIQUE|REFERENCES|PRIMARY KEY|GENERATED)\b/i.exec(column[2]);
    if (word) return `adds column ${column[1]} with ${word[1].toUpperCase()}`;
    if (CONSTANT.test(column[2])) continue;
    if (/\bNOT NULL\b/i.test(column[2])) return `adds column ${column[1]} with NOT NULL and no constant DEFAULT`;
    if (/\bDEFAULT\b/i.test(column[2])) return `adds column ${column[1]} with a DEFAULT that is no constant`;
  }
  return null;
}

function pinFaults(pin: Pin): string[] {
  const out: string[] = [];
  const expected: number[] = [];
  for (let n = FIRST_LAYOUT; n <= pin.version; n++) if (!TAKEN_BACK.includes(n)) expected.push(n);
  if (TAKEN_BACK.includes(pin.version)) out.push(`SCHEMA_VERSION ${pin.version} was pushed and taken back`);
  for (const n of expected) if (!pin.files[n]) out.push(`test/fixtures/schema/${n}.json is missing`);
  for (const [key, file] of Object.entries(pin.files)) {
    const n = Number(key);
    if (TAKEN_BACK.includes(n)) out.push(`test/fixtures/schema/${n}.json uses a number that was pushed and taken back`);
    else if (!expected.includes(n)) out.push(`test/fixtures/schema/${n}.json is of no version from ${FIRST_LAYOUT} to ${pin.version}`);
    if (file.version !== n) out.push(`test/fixtures/schema/${n}.json says version ${file.version}`);
    if (!pin.pushed[n]) out.push(`the hash of test/fixtures/schema/${n}.json does not stand in this test`);
    if (pin.pushed[n] && digestOf(file) !== pin.pushed[n]) out.push(`test/fixtures/schema/${n}.json was changed after its version was pushed`);
  }
  const current = pin.files[pin.version];
  if (current && JSON.stringify([current.ddl, current.partitions]) !== JSON.stringify([pin.ddl, pin.partitions])) out.push(LAYOUT_CHANGED);
  const chain = pin.steps.flatMap((step, i) => (i === 0 ? [step.from, step.to] : [step.to]));
  for (const step of pin.steps) {
    for (const n of new Set([step.from, step.to])) if (TAKEN_BACK.includes(n)) out.push(`the step from ${step.from} to ${step.to} uses ${n}, which was pushed and taken back`);
  }
  const joined = pin.steps.every((step, i) => i === 0 || step.from === pin.steps[i - 1].to);
  if (!joined || JSON.stringify(pin.steps.length ? chain : [FIRST_LAYOUT]) !== JSON.stringify(expected)) {
    out.push(`the steps form no chain from ${FIRST_LAYOUT} to ${pin.version}`);
  }
  for (const step of pin.steps) {
    for (const statement of step.statements('smdb_data')) {
      const fault = statementFault(statement);
      if (fault) out.push(`the step from ${step.from} to ${step.to} ${fault}`);
    }
  }
  return out;
}

/** The pin with nothing wrong, of a stand-in layout. */
function standInPin(layout: typeof LAYOUT_12): Pin {
  const fileOf = (l: typeof LAYOUT_12): LayoutFile => ({ version: l.version, ddl: l.ddl('smdb_data'), partitions: l.partitions('smdb_data', true) });
  const files: Record<number, LayoutFile> = { 10: layoutFile(10), 12: fileOf(LAYOUT_12) };
  if (layout.version === 13) files[13] = fileOf(LAYOUT_13);
  const { ddl, partitions } = files[layout.version];
  const pushed = Object.fromEntries(Object.entries(files).map(([n, file]) => [n, digestOf(file)]));
  return { version: layout.version, steps: layout.steps, ddl, partitions, files, pushed: { ...pushed, 10: PUSHED[10] } };
}

describe('the pin of the layout (U10)', () => {
  it('the version, the steps and the files of the product stand together', async () => {
    const { schemaSpec } = await import('../../src/bot/internalSetup/utils/dataBackends/schemaSteps');
    const spec = schemaSpec();
    expect(spec.version).toBe(pg.SCHEMA_VERSION);
    expect(pinFaults({
      version: spec.version, steps: spec.steps, ddl: spec.ddl('smdb_data'), partitions: spec.partitions('smdb_data', true), files: fixtureFiles(), pushed: PUSHED,
    })).toEqual([]);
  });

  it('the statements that a boot sends are those of the file', () => {
    expect([...pg.provisionDdl('smdb_data'), ...pg.partitionDdl('smdb_data', true)], LAYOUT_CHANGED).toEqual([...FROZEN.ddl, ...FROZEN.partitions]);
  });

  it('the file of layout 10 is the layout that NB156 pinned', () => {
    const file = layoutFile(10);
    expect([file.version, file.ddl.length, file.partitions.length, digestOf(file)]).toEqual([10, 30, 64, PUSHED[10]]);
  });

  it.each([[12, LAYOUT_12], [13, LAYOUT_13]] as const)('the stand-in layout %i, with every kind of change that a step may make, passes', (_version, layout) => {
    expect(pinFaults(standInPin(layout))).toEqual([]);
  });

  const change = (edit: (pin: Pin) => void, layout = LAYOUT_12): string[] => {
    const pin = standInPin(layout);
    edit(pin);
    return pinFaults(pin);
  };

  it('a changed DDL or partition statement fails, with what to do', () => {
    expect(change(p => { p.ddl = p.ddl.map(s => s.replace('key        text PRIMARY KEY', 'key        varchar(64) PRIMARY KEY')); })).toEqual([LAYOUT_CHANGED]);
    expect(change(p => { p.ddl = [...p.ddl, 'CREATE SEQUENCE IF NOT EXISTS smdb_data.more']; })).toEqual([LAYOUT_CHANGED]);
    expect(change(p => { p.partitions = p.partitions.slice(1); })).toEqual([LAYOUT_CHANGED]);
  });

  it('a changed DDL whose file was changed with it fails', () => {
    expect(change(p => {
      p.ddl = [...p.ddl, 'CREATE SEQUENCE IF NOT EXISTS smdb_data.more'];
      p.files[12] = { ...p.files[12], ddl: p.ddl };
    })).toEqual(['test/fixtures/schema/12.json was changed after its version was pushed']);
  });

  it('a changed file of an older version fails, and so does one whose hash is not here', () => {
    expect(change(p => { p.files[10] = { ...p.files[10], ddl: p.files[10].ddl.slice(1) }; })).toEqual(['test/fixtures/schema/10.json was changed after its version was pushed']);
    expect(change(p => { delete p.pushed[10]; })).toEqual(['the hash of test/fixtures/schema/10.json does not stand in this test']);
  });

  it("a current version whose hash is not here fails, so that its DDL and its file can't change together later", () => {
    expect(change(p => { delete p.pushed[12]; })).toEqual(['the hash of test/fixtures/schema/12.json does not stand in this test']);
  });

  it('a missing file fails, of the current version or an older one, and so does a file that says another version', () => {
    expect(change(p => { delete p.files[12]; })).toEqual(['test/fixtures/schema/12.json is missing']);
    expect(change(p => { delete p.files[12]; }, LAYOUT_13)).toEqual(['test/fixtures/schema/12.json is missing']);
    expect(change(p => { p.files[12] = { ...p.files[12], version: 13 }; })).toEqual(['test/fixtures/schema/12.json says version 13']);
    expect(change(p => { p.files[14] = { ...p.files[12], version: 14 }; p.pushed[14] = p.pushed[12]; })).toEqual(['test/fixtures/schema/14.json is of no version from 10 to 12']);
  });

  it('11 was pushed and taken back: no version, file or step uses it', () => {
    expect(change(p => { p.files[11] = { ...p.files[12], version: 11 }; p.pushed[11] = digestOf(p.files[11]); })).toEqual(['test/fixtures/schema/11.json uses a number that was pushed and taken back']);
    const [first] = LAYOUT_12.steps;
    expect(change(p => { p.steps = [{ ...first, to: 11 }, { from: 11, to: 12, statements: () => [] }]; })).toEqual([
      'the step from 10 to 11 uses 11, which was pushed and taken back',
      'the step from 11 to 12 uses 11, which was pushed and taken back',
      'the steps form no chain from 10 to 12',
    ]);
    expect(change(p => { p.version = 11; p.steps = [{ ...first, to: 11 }]; p.files = { 10: p.files[10] }; })).toContain('SCHEMA_VERSION 11 was pushed and taken back');
  });

  it('the steps form one chain from 10 to the version', () => {
    const [to12, to13] = LAYOUT_13.steps;
    const NO_CHAIN = ['the steps form no chain from 10 to 13'];
    for (const steps of [[], [to12], [to13], [to13, to12], [to12, to13, to13], [{ ...to12, to: 13 }], [to12, { ...to13, from: 10 }]]) {
      expect(change(p => { p.steps = steps; }, LAYOUT_13)).toEqual(NO_CHAIN);
    }
  });

  const refused: Array<[string, string]> = [
    ["UPDATE smdb_data.meta SET value = ''", 'is none of the statements that a step may hold'],
    ['DELETE FROM smdb_data.shared_ops', 'is none of the statements that a step may hold'],
    ["INSERT INTO smdb_data.meta (key, value) VALUES ('a', 'b')", 'is none of the statements that a step may hold'],
    ['DROP TABLE smdb_data.shared_ops', 'is none of the statements that a step may hold'],
    ['DROP INDEX smdb_data.shared_lines_key_seq', 'is none of the statements that a step may hold'],
    ['CREATE VIEW smdb_data.v AS SELECT 1', 'is none of the statements that a step may hold'],
    ['CREATE UNLOGGED TABLE smdb_data.t (id integer)', 'is none of the statements that a step may hold'],
    ['CREATE TABLE smdb_data.t AS SELECT 1', 'is none of the statements that a step may hold'],
    ['CREATE TABLE public.t (id integer)', 'is none of the statements that a step may hold'],
    ['CREATE TABLE smdb_data.t (id integer); DELETE FROM smdb_data.shared_ops', 'holds a comment or a second statement'],
    ['CREATE TABLE smdb_data.t (id integer) -- (x)', 'holds a comment or a second statement'],
    ['CREATE TABLE smdb_data.t (module text REFERENCES smdb_data.shared_modules (module))', 'makes a table with REFERENCES'],
    ['CREATE TABLE smdb_data.guild_data_p32 PARTITION OF smdb_data.guild_data FOR VALUES WITH (MODULUS 64, REMAINDER 32)', 'is none of the statements that a step may hold'],
    ['CREATE TABLE smdb_data.t (id integer) PARTITION BY HASH (id)', 'makes a table with PARTITION'],
    ['CREATE TABLE smdb_data.t (id integer) INHERITS (smdb_data.shared_ops)', 'makes a table with INHERITS'],
    ['CREATE UNIQUE INDEX i ON smdb_data.shared_modules (rev)', 'is none of the statements that a step may hold'],
    ['CREATE INDEX CONCURRENTLY i ON smdb_data.shared_modules (rev)', 'is none of the statements that a step may hold'],
    ['CREATE INDEX i ON smdb_data.guild_data (updated_at)', 'makes an index on guild_data'],
    ['CREATE INDEX i ON smdb_data.guild_append (seq)', 'makes an index on guild_append'],
    ['CREATE INDEX i ON smdb_data.guild_append_p07 (seq)', 'makes an index on guild_append_p07'],
    ['CREATE INDEX i ON smdb_data.guild_data_graveyard (used_at)', 'makes an index on guild_data_graveyard'],
    ['ALTER TABLE smdb_data.shared_ops ADD COLUMN a integer CHECK (a > 0)', 'adds column a with CHECK'],
    ['ALTER TABLE smdb_data.shared_ops ADD COLUMN a integer UNIQUE', 'adds column a with UNIQUE'],
    ['ALTER TABLE smdb_data.shared_ops ADD COLUMN a text REFERENCES smdb_data.shared_modules (module)', 'adds column a with REFERENCES'],
    ['ALTER TABLE smdb_data.shared_ops ADD COLUMN a integer PRIMARY KEY', 'adds column a with PRIMARY KEY'],
    ['ALTER TABLE smdb_data.shared_ops ADD COLUMN a integer GENERATED ALWAYS AS IDENTITY', 'adds column a with GENERATED'],
    ['ALTER TABLE smdb_data.shared_ops ADD COLUMN a integer NOT NULL', 'adds column a with NOT NULL and no constant DEFAULT'],
    ['ALTER TABLE smdb_data.shared_ops ADD COLUMN a timestamptz NOT NULL DEFAULT now()', 'adds column a with NOT NULL and no constant DEFAULT'],
    ['ALTER TABLE smdb_data.shared_ops ADD COLUMN a integer NOT NULL DEFAULT 1 + random()::integer', 'adds column a with NOT NULL and no constant DEFAULT'],
    ["ALTER TABLE smdb_data.shared_ops ADD COLUMN a bigint DEFAULT nextval('smdb_data.module_notes_seq')", 'adds column a with a DEFAULT that is no constant'],
    ['ALTER TABLE smdb_data.shared_ops ADD COLUMN a timestamptz DEFAULT now()', 'adds column a with a DEFAULT that is no constant'],
    ['ALTER TABLE smdb_data.shared_ops ADD COLUMN a bigint DEFAULT 0::bigint', 'adds column a with a DEFAULT that is no constant'],
    ['ALTER TABLE smdb_data.shared_ops ADD COLUMN a bigserial', 'adds column a with BIGSERIAL'],
    ['ALTER TABLE smdb_data.shared_ops ADD COLUMN a SERIAL2', 'adds column a with SERIAL2'],
    ['ALTER TABLE smdb_data.shared_ops ADD COLUMN a integer, ADD COLUMN b integer NOT NULL', 'adds column b with NOT NULL and no constant DEFAULT'],
    ['ALTER TABLE smdb_data.shared_ops ADD COLUMN a integer, DROP COLUMN at', 'is none of the statements that a step may hold'],
    ['ALTER TABLE smdb_data.shared_ops DROP COLUMN at', 'is none of the statements that a step may hold'],
    ['ALTER TABLE smdb_data.shared_ops ALTER COLUMN at DROP NOT NULL', 'is none of the statements that a step may hold'],
    ['ALTER TABLE smdb_data.shared_ops ADD CONSTRAINT c CHECK (id IS NOT NULL)', 'is none of the statements that a step may hold'],
    ['ALTER TABLE smdb_data.guild_requests DROP CONSTRAINT guild_requests_op_check', 'drops constraint guild_requests_op_check without adding a CHECK of the same name'],
    ["ALTER TABLE smdb_data.guild_requests DROP CONSTRAINT guild_requests_op_check, ADD CONSTRAINT other CHECK (op IN ('write'))", 'drops constraint guild_requests_op_check without adding a CHECK of the same name'],
    ['ALTER TABLE smdb_data.guild_requests DROP CONSTRAINT guild_requests_op_check, ADD CONSTRAINT guild_requests_op_check UNIQUE (op)', 'drops constraint guild_requests_op_check without adding a CHECK of the same name'],
    ["ALTER TABLE smdb_data.guild_data_graveyard DROP CONSTRAINT guild_data_graveyard_kind_check, ADD CONSTRAINT guild_data_graveyard_kind_check CHECK (kind IN ('doc', 'append', 'more'))", 'changes a CHECK of guild_data_graveyard'],
  ];
  it.each(refused)('a step may not hold %s', (statement, fault) => {
    expect(change(p => { p.steps = [{ ...p.steps[0], statements: s => [...LAYOUT_12.steps[0].statements(s), statement] }]; })).toEqual([`the step from 10 to 12 ${fault}`]);
  });

  it.each([
    'ALTER TABLE smdb_data.guild_data ADD COLUMN size bigint',
    'ALTER TABLE smdb_data.guild_append ADD COLUMN size bigint NOT NULL DEFAULT 0',
    'ALTER TABLE smdb_data.shared_ops ADD COLUMN a integer DEFAULT 5, ADD COLUMN b boolean DEFAULT false NOT NULL',
    "ALTER TABLE smdb_data.guild_data_graveyard ADD COLUMN by_whom text NOT NULL DEFAULT 'references, unique; check'",
    "ALTER TABLE smdb_data.shared_ops ADD COLUMN a bigint NOT NULL DEFAULT '0'::bigint, ADD COLUMN serial text",
  ])('a step may hold %s', statement => {
    expect(change(p => { p.steps = [{ ...p.steps[0], statements: () => [statement] }]; })).toEqual([]);
  });

  it("provisionStoreInTransaction's statements are today's, text for text", async () => {
    const sent: string[] = [];
    await pg.provisionStoreInTransaction({ query: async (text: string) => { sent.push(text); return { rows: [] }; } });
    expect(sent.slice(0, -2), LAYOUT_CHANGED).toEqual(['CREATE SCHEMA smdb_data', ...FROZEN.ddl.slice(1), ...FROZEN.partitions.map(s => s.replace('CREATE TABLE IF NOT EXISTS ', 'CREATE TABLE '))]);
  });

  it('the DDL rendered for another schema names no smdb_data', () => {
    expect([...pg.provisionDdl('smdb_shape_x'), ...pg.partitionDdl('smdb_shape_x', true)].filter(s => s.includes('smdb_data'))).toEqual([]);
  });
});

const token: FenceToken = { nodeId: 'node-a', claim: 3, processId: 'process-a', shardId: 0, shardCount: 1 };
const RESTORE_ARGS = () => [() => null, process.hrtime.bigint() + 40_000_000_000n] as const;

describe('restoreGuild names the cause of the latch', () => {
  const latches: Array<[string, Script, string]> = [
    ['version', { version: [{ value: '999' }] }, 'the database holds schema version 999'],
    ['shape', { version: [] }, "the database's smdb_data differs from this bot's schema"],
    ['privileges', { found: foundRow({ schema_usage: false }) }, "this bot's database role lacks privileges on smdb_data"],
    ['encoding', { encoding: 'LATIN1' }, "the database's server_encoding is LATIN1, not UTF8"],
    ['server', { versionNum: '120017' }, 'the database server is PostgreSQL 12.17, older than 13'],
    ['identity', { version: CURRENT, storeId: [], markerStoreId: () => 'store-1' }, "the database's smdb_data.meta holds no store_id"],
    ['scratch', {
      version: CURRENT,
      fail: sql => (/^CREATE TABLE IF NOT EXISTS smdb_shape_[0-9a-f]{12}\.meta /.test(sql)
        ? Object.assign(new Error('permission denied for tablespace fast'), { severity: 'ERROR', code: '42501' })
        : undefined),
    }, 'the bot could not build its copy of its schema to compare with'],
  ];

  it.each(latches)('%s', async (_name, script, cause) => {
    const errors = quiet();
    const { backend } = scripted(script);
    await internals(backend).provision();
    errors.mockClear();
    expect(await backend.restoreGuild('1', 5, token, ...RESTORE_ARGS())).toEqual({ ok: false, reason: 'schema-mismatch' });
    expect(errors.mock.calls.map(c => String(c[0]))).toEqual([`[PostgresBackend] Refused restore for guild 1: ${cause}`]);
  });
});
