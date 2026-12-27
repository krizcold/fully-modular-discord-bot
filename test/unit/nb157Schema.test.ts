import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PostgresBackend, inspectStore, provisionStoreInTransaction } from '../../src/bot/internalSetup/utils/dataBackends/postgresBackend';
import type { SchemaSpec, SchemaStep } from '../../src/bot/internalSetup/utils/dataBackends/schemaSteps';
import * as shape from '../../src/bot/internalSetup/utils/dataBackends/storeShape';
import type { Catalog, CatalogColumn, CatalogConstraint, CatalogRelation, Refusal } from '../../src/bot/internalSetup/utils/dataBackends/storeShape';
import { processId } from '../../src/bot/internalSetup/fleet/processId';
import { fixedChooser } from '../helpers/fixedDatabase';
import { LAYOUT_12, LAYOUT_13, NEW_OP, OPS_10, ROW_10, ROW_12, ROW_13, STEP_10_TO_12, STEP_12_TO_13 } from '../helpers/nb157Layout';

// NB157 sheet section 6, U1 to U6, the refusal texts of section 4 and the check of a store that uses them.

const steps = () => import('../../src/bot/internalSetup/utils/dataBackends/schemaSteps');

let restoreSpec: () => void = () => undefined;
async function runLayout(spec: SchemaSpec): Promise<void> {
  const { _setSchemaSpec } = await steps();
  _setSchemaSpec(spec);
  restoreSpec = () => _setSchemaSpec(null);
}

const backends: PostgresBackend[] = [];
afterEach(async () => {
  restoreSpec();
  restoreSpec = () => undefined;
  vi.restoreAllMocks();
  for (const backend of backends.splice(0)) await backend.stop();
});

describe('U1: parseVersionRow', () => {
  it.each([
    ['{"v":10}', { v: 10, reads: 10 }],
    ['{"v":12,"reads":10}', { v: 12, reads: 10 }],
    ['{"v":12,"reads":12}', { v: 12, reads: 12 }],
    ['{"reads":10,"v":13}', { v: 13, reads: 10 }],
    ['{"v":10,"other":"x"}', { v: 10, reads: 10 }],
  ])('%s', async (raw, row) => {
    expect((await steps()).parseVersionRow(raw)).toEqual(row);
  });

  it.each([
    '999', '{}', 'null', '[]', '[10]', '"10"', '', 'garbage', '{"v":10', '{"reads":10}',
    '{"v":12,"reads":13}', '{"v":10.5}', '{"v":12,"reads":9.5}', '{"v":"10"}', '{"v":null}', '{"v":1e999}',
    '{"v":12,"reads":"10"}', '{"v":12,"reads":null}',
  ])('%s is no version', async raw => {
    expect((await steps()).parseVersionRow(raw)).toBeNull();
  });
});

describe('U2: the text of the version row', () => {
  it('is {"v":10} at 10 and names reads at 12', async () => {
    const { versionRowText } = await steps();
    expect(versionRowText({ v: 10, reads: 10 })).toBe('{"v":10}');
    expect(versionRowText({ v: 12, reads: 10 })).toBe('{"v":12,"reads":10}');
    expect([ROW_10, ROW_12, ROW_13]).toEqual([versionRowText({ v: 10, reads: 10 }), versionRowText({ v: 12, reads: 10 }), versionRowText({ v: 13, reads: 10 })]);
  });

  it("the product's row is 10's, with no step", async () => {
    const { ownRow, schemaSpec, versionRowText } = await steps();
    const { version, readsFrom, steps: chain } = schemaSpec();
    expect({ version, readsFrom, chain }).toEqual({ version: 10, readsFrom: 10, chain: [] });
    expect(ownRow()).toEqual({ v: 10, reads: 10 });
    expect(versionRowText(ownRow())).toBe('{"v":10}');
  });

  it("a set layout gives its own row, and null gives the product's again", async () => {
    const { _setSchemaSpec, ownRow, schemaSpec } = await steps();
    await runLayout(LAYOUT_13);
    expect(schemaSpec()).toBe(LAYOUT_13);
    expect(ownRow()).toEqual({ v: 13, reads: 10 });
    _setSchemaSpec(null);
    expect(ownRow()).toEqual({ v: 10, reads: 10 });
  });

  async function versionWritten(): Promise<unknown> {
    const sent: Array<[string, unknown[] | undefined]> = [];
    await provisionStoreInTransaction({ query: async (text: string, params?: unknown[]) => { sent.push([text, params]); return { rows: [] }; } });
    return sent.find(([text]) => text.includes("'schema_version'"))?.[1]?.[0];
  }

  it('a new store of the product holds {"v":10}', async () => {
    expect(await versionWritten()).toBe('{"v":10}');
  });

  it('a new store of layout 12 holds {"v":12,"reads":10}', async () => {
    await runLayout(LAYOUT_12);
    expect(await versionWritten()).toBe('{"v":12,"reads":10}');
  });
});

describe('U3: missingSteps', () => {
  it('gives the chain from 10, 12 and 13 to 13', async () => {
    const { missingSteps } = await steps();
    await runLayout(LAYOUT_13);
    expect(missingSteps(10)).toEqual([STEP_10_TO_12, STEP_12_TO_13]);
    expect(missingSteps(12)).toEqual([STEP_12_TO_13]);
    expect(missingSteps(13)).toEqual([]);
  });

  it.each([8, 9, 11, 14])('gives null from %i, where no step starts', async v => {
    const { missingSteps } = await steps();
    await runLayout(LAYOUT_13);
    expect(missingSteps(v)).toBeNull();
  });

  it('gives null across a break, and the chain behind it', async () => {
    const { missingSteps } = await steps();
    const last: SchemaStep = { from: 13, to: 14, statements: () => [] };
    await runLayout({ ...LAYOUT_13, version: 14, steps: [STEP_10_TO_12, last] });
    expect(missingSteps(10)).toBeNull();
    expect(missingSteps(12)).toBeNull();
    expect(missingSteps(13)).toEqual([last]);
  });

  it('gives null when the chain ends before the version', async () => {
    const { missingSteps } = await steps();
    await runLayout({ ...LAYOUT_13, steps: [STEP_10_TO_12] });
    expect(missingSteps(10)).toBeNull();
  });

  it('the product has none', async () => {
    const { missingSteps } = await steps();
    expect(missingSteps(10)).toEqual([]);
    expect(missingSteps(8)).toBeNull();
    expect(missingSteps(11)).toBeNull();
  });
});

// ---- The catalogs of U4 to U6: some tables of layout 10, as Postgres prints them ----

const SEQUENCE = { increment: '1', min: '1', max: '9223372036854775807', cache: '1', cycle: false };

function rel(name: string, kind: CatalogRelation['kind'], extra: Partial<CatalogRelation> = {}): CatalogRelation {
  return {
    name, kind, persistence: 'p', isPartition: false, rls: false, forceRls: false,
    accessMethod: kind === 'r' || kind === 'm' ? 'heap' : null, partitionKey: null, bound: null, parent: null,
    inherits: [], indexDef: null, indexValid: null, indexTable: null, sequence: kind === 'S' ? { ...SEQUENCE } : null, ...extra,
  };
}

const idx = (name: string, table: string, indexDef: string): CatalogRelation => rel(name, 'i', { indexDef, indexValid: true, indexTable: table });

function col(table: string, name: string, type: string, notNull: boolean, extra: Partial<CatalogColumn> = {}): CatalogColumn {
  const long = type === 'text' || type === 'bytea';
  return {
    rel: table, name, type, notNull, defaultExpr: null, identity: '', generated: '', generatedExpr: null,
    collation: type === 'text' ? '"default"' : null, storage: long ? 'x' : 'p', notNullValidated: null, ...extra,
  };
}

const con = (table: string, name: string, type: string, def: string): CatalogConstraint => ({ rel: table, name, type, def, validated: true });

const words = (column: string, list: string[], op = '= ANY'): string => `CHECK ((${column} ${op} (ARRAY[${list.map(w => `'${w}'::text`).join(', ')}])))`;
const OPS = words('op', OPS_10);
const TIME = 'timestamp with time zone';

function layout10(): Catalog {
  return {
    relations: [
      rel('guild_data', 'p', { partitionKey: 'HASH (guild_id)' }),
      rel('guild_data_p00', 'r', { isPartition: true, parent: 'smdb_data.guild_data', bound: 'FOR VALUES WITH (modulus 32, remainder 0)' }),
      rel('guild_requests', 'r'),
      idx('guild_requests_pkey', 'guild_requests', 'CREATE UNIQUE INDEX guild_requests_pkey ON smdb_data.guild_requests USING btree (id)'),
      rel('shared_modules', 'r'),
      idx('shared_modules_pkey', 'shared_modules', 'CREATE UNIQUE INDEX shared_modules_pkey ON smdb_data.shared_modules USING btree (module)'),
      rel('shared_module_status', 'r'),
      idx('shared_module_status_pkey', 'shared_module_status', 'CREATE UNIQUE INDEX shared_module_status_pkey ON smdb_data.shared_module_status USING btree (module, node_id)'),
      rel('shared_rev_seq', 'S'),
    ],
    columns: [
      ...['guild_data', 'guild_data_p00'].flatMap(t => [col(t, 'guild_id', 'text', true), col(t, 'doc', 'text', true)]),
      col('guild_requests', 'id', 'uuid', true),
      col('guild_requests', 'op', 'text', true),
      col('guild_requests', 'state', 'text', true, { defaultExpr: "'pending'::text" }),
      col('guild_requests', 'done_at', TIME, false),
      col('shared_modules', 'module', 'text', true),
      col('shared_modules', 'rev', 'bigint', true),
      col('shared_modules', 'version', 'text', false),
      col('shared_modules', 'file_count', 'integer', true),
      col('shared_modules', 'updated_at', TIME, true, { defaultExpr: 'now()' }),
      col('shared_module_status', 'module', 'text', true),
      col('shared_module_status', 'node_id', 'text', true),
      col('shared_module_status', 'state', 'text', true),
      col('shared_module_status', 'seq', 'bigint', true),
    ],
    constraints: [
      con('guild_requests', 'guild_requests_pkey', 'p', 'PRIMARY KEY (id)'),
      con('guild_requests', 'guild_requests_op_check', 'c', OPS),
      con('guild_requests', 'guild_requests_state_check', 'c', words('state', ['pending', 'applying', 'done', 'expired'])),
      con('shared_modules', 'shared_modules_pkey', 'p', 'PRIMARY KEY (module)'),
      con('shared_module_status', 'shared_module_status_pkey', 'p', 'PRIMARY KEY (module, node_id)'),
      con('shared_module_status', 'shared_module_status_state_check', 'c', words('state', ['applied', 'failed'])),
    ],
    rules: [],
  };
}

const relOf = (c: Catalog, name: string) => c.relations.find(r => r.name === name)!;
const colOf = (c: Catalog, table: string, name: string) => c.columns.find(x => x.rel === table && x.name === name)!;
const conOf = (c: Catalog, name: string) => c.constraints.find(x => x.name === name)!;

interface Case {
  name: string;
  edit: (found: Catalog, reference: Catalog) => void;
  /** What today's exact comparison lists. */
  exact: string[];
  /** What the newer mode lists, where that is not the exact mode's list. */
  newer?: string[];
}

const notPart = (name: string, kind: string) => `smdb_data.${name} (${kind}) is not part of this bot's schema`;
const extraColumn = (table: string, name: string, type: string) => `smdb_data.${table} has column ${name} (${type}), which this bot's schema does not have`;
const otherCheck = (table: string, name: string, found: string, reference: string) => `smdb_data.${table} constraint ${name} is ${found}, where this bot's schema has ${reference}`;
const plainIndex = (name: string, table: string, columns: string) => idx(name, table, `CREATE INDEX ${name} ON smdb_data.${table} USING btree (${columns})`);

const LAYOUT_12_CHANGES: Case[] = [
  {
    name: 'two columns that allow NULL',
    edit: c => { c.columns.push(col('shared_module_status', 'running', 'text', false), col('shared_module_status', 'running_seq', 'bigint', false)); },
    exact: [extraColumn('shared_module_status', 'running', 'text'), extraColumn('shared_module_status', 'running_seq', 'bigint')],
  },
  {
    name: 'a NOT NULL column with a constant default',
    edit: c => { c.columns.push(col('shared_modules', 'pinned', 'boolean', true, { defaultExpr: 'false' })); },
    exact: [extraColumn('shared_modules', 'pinned', 'boolean')],
  },
  {
    name: 'an index on a small table',
    edit: c => { c.relations.push(plainIndex('shared_modules_rev_idx', 'shared_modules', 'rev, updated_at')); },
    exact: [notPart('shared_modules_rev_idx', 'index')],
  },
  {
    name: 'a sequence',
    edit: c => { c.relations.push(rel('module_notes_seq', 'S')); },
    exact: [notPart('module_notes_seq', 'sequence')],
  },
  {
    name: 'a table with its indexes and constraints',
    edit: c => {
      c.relations.push(
        rel('module_notes', 'r'),
        idx('module_notes_module_seq_key', 'module_notes', 'CREATE UNIQUE INDEX module_notes_module_seq_key ON smdb_data.module_notes USING btree (module, seq)'),
        idx('module_notes_pkey', 'module_notes', 'CREATE UNIQUE INDEX module_notes_pkey ON smdb_data.module_notes USING btree (id)'),
      );
      c.columns.push(
        col('module_notes', 'id', 'uuid', true), col('module_notes', 'module', 'text', true), col('module_notes', 'note', 'text', true),
        col('module_notes', 'state', 'text', true, { defaultExpr: "'open'::text" }),
        col('module_notes', 'seq', 'bigint', true, { defaultExpr: "nextval('smdb_data.module_notes_seq'::regclass)" }),
      );
      c.constraints.push(
        con('module_notes', 'module_notes_module_seq_key', 'u', 'UNIQUE (module, seq)'),
        con('module_notes', 'module_notes_pkey', 'p', 'PRIMARY KEY (id)'),
        con('module_notes', 'module_notes_state_check', 'c', words('state', ['open', 'closed'])),
      );
    },
    exact: [notPart('module_notes', 'table'), notPart('module_notes_module_seq_key', 'index'), notPart('module_notes_pkey', 'index')],
  },
  {
    name: 'one more word in a CHECK list',
    edit: c => { conOf(c, 'guild_requests_op_check').def = words('op', [...OPS_10, NEW_OP]); },
    exact: [otherCheck('guild_requests', 'guild_requests_op_check', words('op', [...OPS_10, NEW_OP]), OPS)],
  },
];

const CONSTANTS = [
  '0', '1.5', "'-1'::integer", 'true', 'false', "''::text", "'it''s nextval(1)'::text", "'a'::character varying(10)", "'{}'::text[]",
  "'2026-12-26 00:00:00+00'::timestamp with time zone", "E'a\\\\b'::text",
];

const OTHER_HARMLESS: Case[] = [
  {
    name: 'a CHECK list in another order, with a word that holds a quote, a comma and a bracket',
    edit: c => { conOf(c, 'guild_requests_op_check').def = words('op', ["it''s, [so]", ...OPS_10.slice().reverse()]); },
    exact: [otherCheck('guild_requests', 'guild_requests_op_check', words('op', ["it''s, [so]", ...OPS_10.slice().reverse()]), OPS)],
  },
  {
    name: 'indexes on integer, bigint, timestamptz and uuid columns',
    edit: c => {
      c.relations.push(
        plainIndex('i1', 'shared_modules', 'file_count'), plainIndex('i2', 'shared_modules', 'rev'),
        plainIndex('i3', 'guild_requests', 'done_at'), plainIndex('i4', 'guild_requests', 'id'),
      );
    },
    exact: ['i1', 'i2', 'i3', 'i4'].map(name => notPart(name, 'index')),
  },
  {
    name: 'an index on new boolean and bigint columns',
    edit: c => {
      c.columns.push(col('shared_modules', 'pinned', 'boolean', true, { defaultExpr: 'false' }), col('shared_modules', 'size', 'bigint', false));
      c.relations.push(plainIndex('shared_modules_pinned_idx', 'shared_modules', 'pinned, size'));
    },
    exact: [extraColumn('shared_modules', 'pinned', 'boolean'), extraColumn('shared_modules', 'size', 'bigint'), notPart('shared_modules_pinned_idx', 'index')],
  },
  {
    name: 'a new table with an index on a text column',
    edit: c => {
      c.relations.push(rel('links', 'r'), plainIndex('links_module_idx', 'links', 'module'));
      c.columns.push(col('links', 'module', 'text', true));
    },
    exact: [notPart('links', 'table'), notPart('links_module_idx', 'index')],
  },
  {
    name: 'a new column of guild_data and its partitions',
    edit: c => { for (const t of ['guild_data', 'guild_data_p00']) c.columns.push(col(t, 'size', 'bigint', false)); },
    exact: [extraColumn('guild_data', 'size', 'bigint'), extraColumn('guild_data_p00', 'size', 'bigint')],
  },
  {
    name: 'a new NOT NULL column with the same constant default on guild_data and its partitions',
    edit: c => { for (const t of ['guild_data', 'guild_data_p00']) c.columns.push(col(t, 'size', 'bigint', true, { defaultExpr: '0' })); },
    exact: [extraColumn('guild_data', 'size', 'bigint'), extraColumn('guild_data_p00', 'size', 'bigint')],
  },
  {
    name: 'every form of a constant default',
    edit: c => { CONSTANTS.forEach((defaultExpr, i) => c.columns.push(col('shared_modules', `c${i + 10}`, 'text', i % 2 === 0, { defaultExpr }))); },
    exact: CONSTANTS.map((_d, i) => extraColumn('shared_modules', `c${i + 10}`, 'text')),
  },
];

const badIndex = (name: string, def: string): Case => ({
  name,
  edit: c => { c.columns.push(col('shared_modules', 'body', 'bytea', false)); c.relations.push(idx('i', 'shared_modules', def)); },
  exact: [notPart('i', 'index'), extraColumn('shared_modules', 'body', 'bytea')],
  newer: [notPart('i', 'index')],
});

function newTable(name: string, extra: Partial<CatalogRelation>, constraint?: CatalogConstraint, kind: 'r' | 'p' = 'r'): Case {
  return {
    name,
    edit: c => {
      c.relations.push(rel('links', kind, extra));
      c.columns.push(col('links', 'module', 'text', true));
      if (constraint) c.constraints.push(constraint);
    },
    exact: [notPart('links', kind === 'p' ? 'partitioned table' : 'table')],
  };
}

const FEWER_OPS = words('op', OPS_10.slice(1));
const defaultOf = (name: string, defaultExpr: string, notNull: boolean): Case => ({
  name,
  edit: c => { c.columns.push(col('shared_modules', 'n', 'bigint', notNull, { defaultExpr })); },
  exact: [extraColumn('shared_modules', 'n', 'bigint')],
});

/** A new column of guild_data whose partition p00 holds it in another way. */
const ownWay = (name: string, parent: Partial<CatalogColumn>, partition: Partial<CatalogColumn>): Case => ({
  name,
  edit: c => { c.columns.push(col('guild_data', 'size', 'bigint', false, parent), col('guild_data_p00', 'size', 'bigint', false, partition)); },
  exact: [extraColumn('guild_data', 'size', 'bigint'), extraColumn('guild_data_p00', 'size', partition.type ?? 'bigint')],
  newer: [extraColumn('guild_data_p00', 'size', partition.type ?? 'bigint')],
});

const REFUSED: Case[] = [
  defaultOf('a column that allows NULL, with a default from a new sequence', "nextval('smdb_data.n_seq'::regclass)", false),
  defaultOf('a column that allows NULL, with a default that calls another function', '(random() * (10)::double precision)', false),
  defaultOf('a NOT NULL column with a default that calls a function', "nextval('smdb_data.n_seq'::regclass)", true),
  defaultOf('a default of two constants and a call between them', "('a'::text || pg_sleep(1) || 'b'::text)", false),
  {
    name: 'a column that allows NULL, of a domain',
    edit: c => { c.columns.push(col('shared_modules', 'word', 'public.word', false)); },
    exact: [extraColumn('shared_modules', 'word', 'public.word')],
  },
  ownWay('a partition whose new column is NOT NULL with a default of its own', {}, { notNull: true, defaultExpr: '0' }),
  ownWay('a partition whose new column has another default', { defaultExpr: '1' }, { defaultExpr: '0' }),
  ownWay('a partition whose new column has another type', {}, { type: 'integer' }),
  {
    name: 'a column that only a partition has',
    edit: c => { c.columns.push(col('guild_data_p00', 'size', 'bigint', false)); },
    exact: [extraColumn('guild_data_p00', 'size', 'bigint')],
  },
  badIndex('a unique index', 'CREATE UNIQUE INDEX i ON smdb_data.shared_modules USING btree (rev)'),
  badIndex('an index on a text column', 'CREATE INDEX i ON smdb_data.shared_modules USING btree (version)'),
  badIndex('an index on a bytea column', 'CREATE INDEX i ON smdb_data.shared_modules USING btree (body)'),
  badIndex('an index with a text column behind a bigint one', 'CREATE INDEX i ON smdb_data.shared_modules USING btree (rev, version)'),
  badIndex('an index with an expression', 'CREATE INDEX i ON smdb_data.shared_modules USING btree (((rev + 1)))'),
  badIndex('an index with a function', 'CREATE INDEX i ON smdb_data.shared_modules USING btree (abs(rev))'),
  badIndex('an index with a WHERE', 'CREATE INDEX i ON smdb_data.shared_modules USING btree (rev) WHERE (rev > 0)'),
  badIndex('an index with another order', 'CREATE INDEX i ON smdb_data.shared_modules USING btree (rev DESC)'),
  badIndex('an index with an INCLUDE', 'CREATE INDEX i ON smdb_data.shared_modules USING btree (rev) INCLUDE (version)'),
  badIndex('an index of another method', 'CREATE INDEX i ON smdb_data.shared_modules USING hash (rev)'),
  newTable('a new table with a foreign key', {}, con('links', 'links_module_fkey', 'f', 'FOREIGN KEY (module) REFERENCES smdb_data.shared_modules(module)')),
  newTable('a new table that is a partition', { isPartition: true, parent: 'smdb_data.guild_data', bound: 'FOR VALUES WITH (modulus 64, remainder 32)' }),
  newTable('a new table that inherits', { inherits: ['smdb_data.shared_modules'] }),
  newTable('a new partitioned table', { partitionKey: 'HASH (module)', accessMethod: null }, undefined, 'p'),
  {
    name: 'a trigger on a new table',
    edit: c => {
      c.relations.push(rel('links', 'r'));
      c.columns.push(col('links', 'module', 'text', true));
      c.rules.push({ rel: 'links', what: 'trigger', name: 't', def: 'CREATE TRIGGER t A' });
    },
    exact: [notPart('links', 'table')],
    newer: ["smdb_data.links has trigger t (CREATE TRIGGER t A), which this bot's schema does not have"],
  },
  {
    name: 'a new view',
    edit: c => { c.relations.push(rel('v', 'v')); },
    exact: [notPart('v', 'view')],
  },
  {
    name: 'a NOT NULL column without a default',
    edit: c => { c.columns.push(col('shared_modules', 'size', 'bigint', true)); },
    exact: [extraColumn('shared_modules', 'size', 'bigint')],
  },
  {
    name: 'a generated column',
    edit: c => { c.columns.push(col('shared_modules', 'next', 'bigint', false, { generated: 's', generatedExpr: '(rev + 1)' })); },
    exact: [extraColumn('shared_modules', 'next', 'bigint')],
  },
  {
    name: 'an identity column',
    edit: c => { c.columns.push(col('shared_modules', 'n', 'bigint', true, { identity: 'd' })); },
    exact: [extraColumn('shared_modules', 'n', 'bigint')],
  },
  {
    name: 'a CHECK on a new column',
    edit: c => {
      c.columns.push(col('shared_modules', 'size', 'bigint', false));
      c.constraints.push(con('shared_modules', 'shared_modules_size_check', 'c', 'CHECK ((size > 0))'));
    },
    exact: [extraColumn('shared_modules', 'size', 'bigint'), "smdb_data.shared_modules has constraint shared_modules_size_check (CHECK ((size > 0))), which this bot's schema does not have"],
    newer: ["smdb_data.shared_modules has constraint shared_modules_size_check (CHECK ((size > 0))), which this bot's schema does not have"],
  },
  {
    name: 'a foreign key on a table the bot knows',
    edit: c => { c.constraints.push(con('shared_module_status', 'f', 'f', 'FOREIGN KEY (module) REFERENCES smdb_data.shared_modules(module)')); },
    exact: ["smdb_data.shared_module_status has constraint f (FOREIGN KEY (module) REFERENCES smdb_data.shared_modules(module)), which this bot's schema does not have"],
  },
  {
    name: 'a missing constraint',
    edit: c => { c.constraints = c.constraints.filter(x => x.name !== 'shared_module_status_state_check'); },
    exact: [`smdb_data.shared_module_status lacks constraint shared_module_status_state_check (${words('state', ['applied', 'failed'])})`],
  },
  {
    name: 'a lost CHECK word',
    edit: c => { conOf(c, 'guild_requests_op_check').def = FEWER_OPS; },
    exact: [otherCheck('guild_requests', 'guild_requests_op_check', FEWER_OPS, OPS)],
  },
  {
    name: 'a CHECK word lost and another added',
    edit: c => { conOf(c, 'guild_requests_op_check').def = words('op', [...OPS_10.slice(1), NEW_OP]); },
    exact: [otherCheck('guild_requests', 'guild_requests_op_check', words('op', [...OPS_10.slice(1), NEW_OP]), OPS)],
  },
  {
    name: 'a longer CHECK list on another column',
    edit: c => { conOf(c, 'guild_requests_op_check').def = words('state', [...OPS_10, NEW_OP]); },
    exact: [otherCheck('guild_requests', 'guild_requests_op_check', words('state', [...OPS_10, NEW_OP]), OPS)],
  },
  {
    name: 'a longer CHECK list with a second condition',
    edit: c => { conOf(c, 'guild_requests_op_check').def = "CHECK (((op = ANY (ARRAY['a'::text, 'b'::text, 'c'::text])) AND (id IS NOT NULL)))"; },
    exact: [otherCheck('guild_requests', 'guild_requests_op_check', "CHECK (((op = ANY (ARRAY['a'::text, 'b'::text, 'c'::text])) AND (id IS NOT NULL)))", OPS)],
  },
  {
    name: 'a longer <> ALL list',
    edit: (c, ref) => {
      ref.constraints.push(con('shared_modules', 'shared_modules_module_check', 'c', words('module', ['a', 'b'], '<> ALL')));
      c.constraints.push(con('shared_modules', 'shared_modules_module_check', 'c', words('module', ['a', 'b', 'c'], '<> ALL')));
    },
    exact: [otherCheck('shared_modules', 'shared_modules_module_check', words('module', ['a', 'b', 'c'], '<> ALL'), words('module', ['a', 'b'], '<> ALL'))],
  },
  {
    name: 'a trigger',
    edit: c => { c.rules.push({ rel: 'shared_modules', what: 'trigger', name: 't', def: 'CREATE TRIGGER t A' }); },
    exact: ["smdb_data.shared_modules has trigger t (CREATE TRIGGER t A), which this bot's schema does not have"],
  },
  {
    name: 'a rule',
    edit: c => { c.rules.push({ rel: 'shared_modules', what: 'rule', name: 'r', def: 'CREATE RULE r A' }); },
    exact: ["smdb_data.shared_modules has rule r (CREATE RULE r A), which this bot's schema does not have"],
  },
  {
    name: 'a policy',
    edit: c => { c.rules.push({ rel: 'shared_modules', what: 'policy', name: 'p', def: 'AS PERMISSIVE FOR ALL' }); },
    exact: ["smdb_data.shared_modules has policy p (AS PERMISSIVE FOR ALL), which this bot's schema does not have"],
  },
  {
    name: 'another type',
    edit: c => { colOf(c, 'shared_modules', 'file_count').type = 'bigint'; },
    exact: ["smdb_data.shared_modules column file_count is bigint, where this bot's schema has integer"],
  },
  {
    name: 'NOT NULL added',
    edit: c => { colOf(c, 'shared_modules', 'version').notNull = true; },
    exact: ["smdb_data.shared_modules column version is NOT NULL, where this bot's schema allows NULL"],
  },
  {
    name: 'NOT NULL removed',
    edit: c => { colOf(c, 'shared_modules', 'rev').notNull = false; },
    exact: ["smdb_data.shared_modules column rev allows NULL, where this bot's schema has NOT NULL"],
  },
  {
    name: 'a default removed',
    edit: c => { colOf(c, 'shared_modules', 'updated_at').defaultExpr = null; },
    exact: ["smdb_data.shared_modules column updated_at has no default, where this bot's schema has default now()"],
  },
  {
    name: 'a missing column',
    edit: c => { c.columns = c.columns.filter(x => !(x.rel === 'shared_modules' && x.name === 'version')); },
    exact: ['smdb_data.shared_modules has no column version (text)'],
  },
  {
    name: 'a missing index',
    edit: c => { c.relations = c.relations.filter(r => r.name !== 'shared_modules_pkey'); },
    exact: ['smdb_data.shared_modules_pkey (index) is missing'],
  },
  {
    name: 'a changed index',
    edit: c => { relOf(c, 'shared_modules_pkey').indexDef = 'CREATE INDEX shared_modules_pkey ON smdb_data.shared_modules USING btree (rev)'; },
    exact: ["smdb_data.shared_modules_pkey is CREATE INDEX shared_modules_pkey ON smdb_data.shared_modules USING btree (rev), where this bot's schema has CREATE UNIQUE INDEX shared_modules_pkey ON smdb_data.shared_modules USING btree (module)"],
  },
];

const MISSING_TABLE: Case = {
  name: 'a missing sequence',
  edit: c => { c.relations = c.relations.filter(r => r.name !== 'shared_rev_seq'); },
  exact: ['smdb_data.shared_rev_seq (sequence) is missing'],
};

function listed(c: Pick<Case, 'edit'>, mode: 'provisioned' | 'unversioned' | 'newer'): string[] {
  const found = layout10();
  const reference = layout10();
  c.edit(found, reference);
  return shape.compareShapes(found, reference, mode).differences.map(d => d.text);
}

/** Every change of layout 12 at once. */
function layout12(): Catalog {
  const found = layout10();
  for (const c of LAYOUT_12_CHANGES) c.edit(found, layout10());
  return found;
}

describe('U4: the newer mode passes what a step may add', () => {
  it.each(LAYOUT_12_CHANGES)('$name', c => {
    expect(listed(c, 'newer')).toEqual([]);
  });

  it('the whole of layout 12', () => {
    expect(shape.compareShapes(layout12(), layout10(), 'newer').differences).toEqual([]);
  });

  it.each(OTHER_HARMLESS)('$name', c => {
    expect(listed(c, 'newer')).toEqual([]);
  });

  it('the same layout', () => {
    expect(listed({ edit: () => undefined }, 'newer')).toEqual([]);
  });
});

describe('U5: the newer mode reports what the version before cannot live with', () => {
  it.each([...REFUSED, MISSING_TABLE])('$name', c => {
    expect(listed(c, 'newer')).toEqual(c.newer ?? c.exact);
  });
});

describe('U6: the exact modes answer as before', () => {
  it.each([...LAYOUT_12_CHANGES, ...OTHER_HARMLESS, ...REFUSED])('$name', c => {
    expect(listed(c, 'provisioned')).toEqual(c.exact);
    expect(listed(c, 'unversioned')).toEqual(c.exact);
  });

  it('a missing sequence is listed in one mode and counted in the other', () => {
    expect(listed(MISSING_TABLE, 'provisioned')).toEqual(MISSING_TABLE.exact);
    expect(listed(MISSING_TABLE, 'unversioned')).toEqual([]);
  });
});

// ---- The refusal texts ----

const KEPT = 'Gates stay closed and nothing in the database was changed; ';
const BY_HAND = 'make a backup of the database, set the bot to Off, update it, set it to Running, then run smdb data change-schema --backup-made in its console';
const NO_READER = "the database holds schema version 10 and this version of the bot uses 12. smdb_data.meta has no schema_reader row of this machine, so the bot can't confirm that the version before could be put back after the change, and nothing was changed";
const STALE_READER = NO_READER.replace('smdb_data.meta has no schema_reader row of this machine', 'The schema_reader row of this machine in smdb_data.meta is not from the bot process that served here last');
const refusal = (reason: string, fix: string, lines: string[] = []): Refusal => ({ header: `schema-mismatch: ${reason}; refusing to serve`, lines, reason, fix });

describe('the refusals of a bot that uses schema version 12', () => {
  beforeEach(async () => { await runLayout(LAYOUT_12); });

  it('noStepRefusal', () => {
    expect(shape.noStepRefusal(8)).toEqual(refusal(
      'the database holds schema version 8, and this version of the bot, which uses 12, has no step from it; nothing was changed',
      `${KEPT}restore a backup made with this version, or run the version of the bot that made the database`,
    ));
  });

  it('noReaderRefusal, whose reason holds the way by hand and fits a report', () => {
    const reason = `${NO_READER}. To change it: ${BY_HAND}`;
    expect(shape.noReaderRefusal(10)).toEqual({
      header: `schema-mismatch: ${NO_READER}; refusing to serve`,
      lines: [],
      reason,
      fix: `${KEPT}change it by hand as said above, or run the version of the bot that uses schema version 10`,
    });
    expect(reason.length).toBeLessThanOrEqual(500);
  });

  it('ownerRefusal of two', () => {
    expect(shape.ownerRefusal('smdb_bot', ['claim_seq', 'meta'])).toEqual(refusal(
      "this bot's database role smdb_bot does not own smdb_data.claim_seq, smdb_data.meta, so it can't change them to schema version 12; nothing was changed",
      `${KEPT}as a superuser, or as their owner when it is a member of smdb_bot, run ALTER TABLE smdb_data.claim_seq OWNER TO smdb_bot; ALTER TABLE smdb_data.meta OWNER TO smdb_bot, then restart the bot`,
      ['smdb_data.claim_seq', 'smdb_data.meta'].map(name => `this bot's database role smdb_bot does not own ${name}`),
    ));
  });

  it('ownerRefusal of seven: five names in the reason, every one in the fix and the log', () => {
    const names = ['t1', 't2', 't3', 't4', 't5', 't6', 't7'];
    const { reason, fix, lines } = shape.ownerRefusal('smdb_bot', names);
    expect(reason).toBe("this bot's database role smdb_bot does not own smdb_data.t1, smdb_data.t2, smdb_data.t3, smdb_data.t4, smdb_data.t5 and 2 more (the bot's log lists them), so it can't change them to schema version 12; nothing was changed");
    expect(fix).toBe(`${KEPT}as a superuser, or as their owner when it is a member of smdb_bot, run ${names.map(n => `ALTER TABLE smdb_data.${n} OWNER TO smdb_bot`).join('; ')}, then restart the bot`);
    expect(lines).toEqual(names.map(n => `this bot's database role smdb_bot does not own smdb_data.${n}`));
  });

  it('ownerRefusal of a role that also lacks CREATE on the schema: the GRANT stands before the ALTERs', () => {
    expect(shape.ownerRefusal('smdb_bot', ['claim_seq', 'meta'], false)).toEqual(refusal(
      "this bot's database role smdb_bot does not own smdb_data.claim_seq, smdb_data.meta and lacks CREATE on the schema smdb_data, so it can't change them to schema version 12; nothing was changed",
      `${KEPT}as a superuser, or as the owner of smdb_data and its tables when it is a member of smdb_bot, run GRANT CREATE ON SCHEMA smdb_data TO smdb_bot; ALTER TABLE smdb_data.claim_seq OWNER TO smdb_bot; ALTER TABLE smdb_data.meta OWNER TO smdb_bot, then restart the bot`,
      ['does not own smdb_data.claim_seq', 'does not own smdb_data.meta', 'lacks CREATE on the schema smdb_data'].map(line => `this bot's database role smdb_bot ${line}`),
    ));
  });

  it('ownerRefusal of a role that lacks CREATE on the schema alone', () => {
    expect(shape.ownerRefusal('smdb_bot', [], false)).toEqual(refusal(
      "this bot's database role smdb_bot lacks CREATE on the schema smdb_data, so it can't change the database to schema version 12; nothing was changed",
      `${KEPT}as the owner of smdb_data or a superuser, run GRANT CREATE ON SCHEMA smdb_data TO smdb_bot, then restart the bot`,
      ["this bot's database role smdb_bot lacks CREATE on the schema smdb_data"],
    ));
  });

  it('noBackupRefusal', () => {
    expect(shape.noBackupRefusal(10)).toEqual(refusal(
      'the database holds schema version 10 and this version of the bot uses 12. This bot has no Bot Manager to make the backup that comes first, so nothing was changed',
      "Make a backup of the database with your own tool, run smdb data change-schema --backup-made in the bot's console, then restart the bot",
    ));
  });

  it.each([
    'SQLSTATE 42701: column "running" of relation "shared_module_status" already exists',
    'the version before could not read the result: smdb_data.i (index) is not part of this bot\'s schema',
    '10 tries failed, the last one because canceling statement due to lock timeout',
  ])('stepRefusal because %s', cause => {
    expect(shape.stepRefusal(12, cause, 10)).toEqual(refusal(
      `the change of the database to schema version 12 was rolled back (${cause}); it holds schema version 10 as before`,
      `${KEPT}correct what the message names, then restart the bot`,
    ));
  });
});

it('tooNewRefusal of a bot that uses schema version 10', () => {
  expect(shape.tooNewRefusal(13, 12)).toEqual(refusal(
    'the database holds schema version 13, which a bot can read from schema version 12 on, and this version of the bot uses 10; nothing was changed',
    `${KEPT}update the bot, or restore a backup made with this version`,
  ));
});

it('storeIdRefusal names a newer store as one that can be read, and one of its own version as one that matches', () => {
  expect(shape.storeIdRefusal('store-1', true).reason).toContain("the database's smdb_data can be read by this bot (version 10) but smdb_data.meta holds no store_id row");
  expect(shape.storeIdRefusal('store-1').reason).toContain("the database's smdb_data matches this bot's schema (version 10) but smdb_data.meta holds no store_id row");
});

// ---- The check of a store, on a client that answers from a script ----

type Row = Record<string, unknown>;

/** served: the process id that this machine's row of shard_nodes holds. */
interface Store { version: string; catalog?: Catalog; readerRow?: string; served?: string; lacksInsert?: string; noStoreId?: boolean; storeId?: string; lineage?: string; notOwned?: Row[]; noCreate?: boolean }

function catalogRows(sql: string, c: Catalog): Row[] | null {
  if (/pg_get_partkeydef/.test(sql)) {
    return c.relations.map(r => ({
      name: r.name, kind: r.kind, persistence: r.persistence, is_partition: r.isPartition, rls: r.rls, force_rls: r.forceRls,
      access_method: r.accessMethod, partition_key: r.partitionKey, bound: r.bound, parent: r.parent, inherits: r.inherits,
      index_def: r.indexDef, index_valid: r.indexValid, index_table: r.indexTable, seq_increment: r.sequence?.increment ?? null,
      seq_min: r.sequence?.min, seq_max: r.sequence?.max, seq_cache: r.sequence?.cache, seq_cycle: r.sequence?.cycle,
    }));
  }
  if (/format_type/.test(sql)) {
    return c.columns.map(x => ({
      rel: x.rel, name: x.name, type: x.type, not_null: x.notNull, default_expr: x.defaultExpr, identity: x.identity,
      generated: x.generated, generated_expr: x.generatedExpr, collation: x.collation, storage: x.storage, not_null_validated: x.notNullValidated,
    }));
  }
  if (/pg_get_constraintdef/.test(sql)) return c.constraints.map(k => ({ ...k }));
  if (/pg_get_triggerdef/.test(sql)) return c.rules.map(r => ({ ...r }));
  return null;
}

function foundRow(store: Store): Row {
  const relations = (store.catalog ?? layout10()).relations.map(r => {
    const table = r.kind === 'r' || r.kind === 'p' ? true : null;
    const sequence = r.kind === 'S' ? true : null;
    return {
      name: r.name, kind: r.kind, is_partition: r.isPartition, select: table, insert: r.name === store.lacksInsert ? false : table,
      update: table, delete: table, usage: sequence, update_seq: sequence,
    };
  });
  return {
    role: 'smdb_bot', db: 'smdb', db_create: true, schema_exists: true, schema_usage: true, schema_create: !store.noCreate, relations,
    meta: { kind: 'r', key_text: true, value_text: true, value_not_null: true, rls: false, unique_key: true, select: true },
  };
}

function scripted(store: Store) {
  const sent: Array<{ sql: string; params: unknown[] }> = [];
  const answer = (sql: string, params: unknown[]): Row[] => {
    if (/pg_try_advisory_xact_lock/.test(sql)) return [{ locked: true }];
    if (sql === 'SHOW server_version_num') return [{ server_version_num: '160004' }];
    if (sql === 'SHOW server_encoding') return [{ server_encoding: 'UTF8' }];
    if (/has_database_privilege/.test(sql)) return [foundRow(store)];
    const rows = catalogRows(sql, params[0] === 'smdb_data' ? store.catalog ?? layout10() : layout10());
    if (rows) return rows;
    if (/^SELECT\b/.test(sql) && JSON.stringify([sql, params]).includes('schema_reader')) {
      expect(params).toEqual(['schema_reader:node-a', 'node-a']);
      return [{ reader: store.readerRow ?? null, served: store.served ?? null }];
    }
    if (/key = 'schema_version'/.test(sql)) return [{ value: store.version }];
    if (/key = 'store_id'/.test(sql)) return store.noStoreId ? [] : [{ value: store.storeId ?? '"store-1"' }];
    if (/key = 'store_lineage'/.test(sql)) return store.lineage ? [{ value: store.lineage }] : [];
    if (/pg_has_role/.test(sql)) return store.notOwned ?? [];
    return [];
  };
  const client = {
    query: async (statement: string | { text: string; values?: unknown[] }, values?: unknown[]) => {
      const sql = (typeof statement === 'string' ? statement : statement.text).trim();
      const params = (typeof statement === 'string' ? values : statement.values) ?? [];
      sent.push({ sql, params });
      const rows = answer(sql, params);
      return { rows, rowCount: rows.length };
    },
    release: () => undefined,
  };
  return { client, sent, texts: () => sent.map(s => s.sql) };
}

const inspect = (store: Store) => {
  const run = scripted(store);
  return { ...run, verdict: inspectStore(run.client as unknown as Parameters<typeof inspectStore>[0]) };
};

describe('inspectStore of a bot that uses schema version 10', () => {
  it('a newer store that it can read and whose shape only grew matches, and says its version', async () => {
    expect(await inspect({ version: ROW_12, catalog: layout12() }).verdict).toEqual({ kind: 'matches', newer: 12 });
  });

  it('a newer store that says it can be read, but whose shape says no, is refused', async () => {
    const catalog = layout12();
    catalog.columns = catalog.columns.filter(c => !(c.rel === 'shared_modules' && c.name === 'version'));
    const reason = "the database's smdb_data differs from this bot's schema (version 10): smdb_data.shared_modules has no column version (text)";
    expect(await inspect({ version: ROW_12, catalog }).verdict).toMatchObject({ kind: 'refused', cause: 'shape', refusal: { reason } });
  });

  it('a newer store on which the role lacks a privilege', async () => {
    const lack = "this bot's database role smdb_bot lacks INSERT on smdb_data.shared_modules";
    expect(await inspect({ version: ROW_12, catalog: layout12(), lacksInsert: 'shared_modules' }).verdict).toMatchObject({
      kind: 'refused', cause: 'privileges', refusal: {
        header: "schema-mismatch: this bot's database role smdb_bot lacks 1 privilege(s) on smdb_data; smdb_data can be read by this bot (version 10); refusing to serve",
        reason: `this bot's database role smdb_bot lacks privileges on smdb_data, which can be read by this bot (version 10): ${lack}`,
      },
    });
  });

  it.each([ROW_10, '{"v":10,"reads":9}'])('a store that says %s is compared exactly', async version => {
    expect(await inspect({ version }).verdict).toEqual({ kind: 'matches' });
    expect(await inspect({ version, catalog: layout12() }).verdict).toMatchObject({ kind: 'refused', cause: 'shape' });
  });

  it.each(['{"v":13,"reads":12}', '{"v":11}', '999', '{}', '{"v":12,"reads":13}', '{"v":10.5}'])('a store that says %s is another version, and nothing is compared', async version => {
    const run = inspect({ version });
    expect(await run.verdict).toEqual({ kind: 'version', found: version });
    expect(run.texts().filter(sql => /SAVEPOINT/.test(sql))).toEqual([]);
  });

  it('an older store is older, and nothing is compared', async () => {
    const run = inspect({ version: '{"v":8}' });
    expect(await run.verdict).toEqual({ kind: 'older', v: 8, role: 'smdb_bot', creates: true });
    expect(run.texts().filter(sql => /SAVEPOINT/.test(sql))).toEqual([]);
  });
});

it('inspectStore of a bot that uses schema version 12: a store at 10 is older', async () => {
  await runLayout(LAYOUT_12);
  expect(await inspect({ version: ROW_10 }).verdict).toEqual({ kind: 'older', v: 10, role: 'smdb_bot', creates: true });
});

describe('the boot', () => {
  const quiet = () => { for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => undefined); };

  async function boot(store: Store) {
    quiet();
    const run = scripted(store);
    const backend = new PostgresBackend({ chooser: fixedChooser('postgres://nobody@127.0.0.1:9/none'), nodeId: 'node-a', markerStoreId: () => 'store-1' });
    backends.push(backend);
    (backend.getPool() as unknown as { connect: unknown }).connect = async () => run.client;
    await (backend as unknown as { provision(): Promise<void> }).provision();
    return { ...run, backend, verdict: await backend.provisionVerdict() };
  }

  const writes = (texts: string[]) => texts.filter(sql => /^(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP)\b/.test(sql));

  async function expectRefused(store: Store, reason: string, header = /^\[PostgresBackend\] schema-mismatch: the database holds schema version /) {
    const run = await boot(store);
    expect(run.verdict).toMatchObject({ state: 'shape', reason });
    expect(writes(run.texts())).toEqual([]);
    expect(run.texts().at(-1)).toBe('ROLLBACK');
    expect(run.backend.servesData()).toBe(false);
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(header));
  }

  it('a store at 8 is refused by a bot that has no step from it, and nothing is written', async () => {
    await expectRefused({ version: '{"v":8}' }, 'the database holds schema version 8, and this version of the bot, which uses 10, has no step from it; nothing was changed');
  });

  it("a store at 11, NB145's layout, has no step to 12", async () => {
    await runLayout(LAYOUT_12);
    await expectRefused({ version: '{"v":11}', readerRow: ROW_10 }, 'the database holds schema version 11, and this version of the bot, which uses 12, has no step from it; nothing was changed');
  });

  it('a store at 10 without the reader row of this machine is refused by a bot of 12, and nothing is written', async () => {
    await runLayout(LAYOUT_12);
    await expectRefused({ version: ROW_10 }, `${NO_READER}. To change it: ${BY_HAND}`);
  });

  const NO_MANAGER = 'the database holds schema version 10 and this version of the bot uses 12. This bot has no Bot Manager to make the backup that comes first, so nothing was changed';
  it.each([
    ['of the process that served here last', '{"v":10,"process":"p-1"}', 'p-1'],
    ['of a process that ended before it served, after another reader', '{"v":10,"process":"p-2","before":"p-1"}', 'p-1'],
    ['on a machine where no process has served', '{"v":10,"process":"p-1"}', undefined],
  ])('a store at 10 with a reader row %s passes that check of a bot of 12', async (_name, readerRow, served) => {
    await runLayout(LAYOUT_12);
    await expectRefused({ version: ROW_10, readerRow, served }, NO_MANAGER);
  });

  it.each([
    ['of an earlier process than the last one that served here', '{"v":10,"process":"p-1"}'],
    ['of two earlier processes', '{"v":10,"process":"p-1","before":"p-0"}'],
    ['that names no process', '{"v":10}'],
    ['that is no JSON', 'p-3'],
  ])('a store at 10 with a reader row %s is refused by a bot of 12, and nothing is written', async (_name, readerRow) => {
    await runLayout(LAYOUT_12);
    await expectRefused({ version: ROW_10, readerRow, served: 'p-3' }, `${STALE_READER}. To change it: ${BY_HAND}`);
    expect(`${STALE_READER}. To change it: ${BY_HAND}`.length).toBeLessThanOrEqual(500);
  });

  const READER = { version: ROW_10, readerRow: '{"v":10,"process":"p-1"}', served: 'p-1' };
  it('an older store without a store_id row, on a machine that records one, is refused before anything else is asked', async () => {
    await runLayout(LAYOUT_12);
    await expectRefused({ ...READER, noStoreId: true }, "the database's smdb_data holds schema version 10 but smdb_data.meta holds no store_id row, and this machine's /data/.backend.json records store store-1, so this bot can't confirm that this database holds that store", /schema-mismatch: the database's smdb_data holds schema version 10 but/);
  });

  it('an older store of another bot gives no verdict, and one that continues this machine\'s store passes', async () => {
    await runLayout(LAYOUT_12);
    await expect(boot({ ...READER, storeId: '"store-9"' })).rejects.toThrow('the database holds store "store-9", and this machine records store store-1; its schema version 10 was not changed');
    await expectRefused({ ...READER, storeId: '"store-9"', lineage: '["store-1"]' }, NO_MANAGER);
  });

  it('an older store with a table that the role does not own is refused, and nothing is written', async () => {
    await runLayout(LAYOUT_12);
    await expectRefused({ ...READER, notOwned: [{ name: 'meta' }] }, "this bot's database role smdb_bot does not own smdb_data.meta, so it can't change them to schema version 12; nothing was changed", /schema-mismatch: this bot's database role/);
  });

  it('an older store in a schema where the role cannot make a table is refused before a backup is asked, and one of its own version serves there', async () => {
    expect((await boot({ version: ROW_10, noCreate: true })).verdict).toEqual({ state: 'provisioned' });
    await runLayout(LAYOUT_12);
    await expectRefused({ ...READER, noCreate: true }, "this bot's database role smdb_bot lacks CREATE on the schema smdb_data, so it can't change the database to schema version 12; nothing was changed", /schema-mismatch: this bot's database role/);
  });

  it('a newer store without a store_id row, on a machine that records one, is refused as one that this bot can read', async () => {
    const run = await boot({ version: ROW_12, catalog: layout12(), noStoreId: true });
    expect(run.verdict).toMatchObject({ reason: shape.storeIdRefusal('store-1', true).reason });
    expect(writes(run.texts()).filter(sql => /smdb_data\b/.test(sql))).toEqual([]);
  });

  it.each([
    ['no row and no process that served', undefined, undefined, {}],
    ['the row of the process that served last', '{"v":10,"process":"p-1"}', 'p-1', { before: 'p-1' }],
    ['the row of a process that never served, which named the last one', '{"v":10,"process":"p-2","before":"p-1"}', 'p-1', { before: 'p-1' }],
    ['a row, after a process that wrote none', '{"v":10,"process":"p-1"}', 'p-3', {}],
    ['no row, after a process that wrote none', undefined, 'p-3', {}],
    ['its own row and heartbeat', JSON.stringify({ v: 10, process: processId() }), processId(), {}],
  ])('a serving start that finds %s names itself, and the process before it only when that one could read', async (_name, readerRow, served, before) => {
    const { sent, verdict } = await boot({ version: ROW_10, readerRow, served });
    expect(verdict).toEqual({ state: 'provisioned' });
    expect(sent.filter(s => /^INSERT INTO smdb_data\.meta AS m/.test(s.sql)).map(s => s.params))
      .toEqual([['schema_reader:node-a', JSON.stringify({ v: 10, process: processId(), ...before })]]);
  });

  it.each([
    ['its own version', { version: ROW_10 }],
    ['a newer version that it can read', { version: ROW_12, catalog: layout12() }],
  ])('a start on %s serves and writes the reader row of this machine before its COMMIT', async (_name, store) => {
    const { sent, texts, verdict } = await boot(store);
    expect(verdict).toEqual({ state: 'provisioned' });
    const rows = sent.filter(s => /^(INSERT|UPDATE)\b/.test(s.sql) && JSON.stringify([s.sql, s.params]).includes('schema_reader:'));
    expect(rows).toHaveLength(1);
    expect([rows[0].sql, ...rows[0].params].join(' ')).toContain('schema_reader:node-a');
    expect([rows[0].sql, ...rows[0].params].join(' ')).toContain(`{"v":10,"process":"${processId()}"}`);
    expect(texts().at(-1)).toBe('COMMIT');
  });
});
