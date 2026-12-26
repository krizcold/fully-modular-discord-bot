import type { SchemaSpec, SchemaStep } from '../../src/bot/internalSetup/utils/dataBackends/schemaSteps';
import { readSourceText } from './sourceText';

// NB157 sheet section 6: the stand-in layouts 12 and 13, which the product does not have. Both start from the file of
// layout 10, so a later layout of the product does not change them. The changes of layout 12, one of each kind:
//   shared_module_status  running text, running_seq bigint (the row's seq that running was written with)
//   shared_modules        pinned boolean NOT NULL DEFAULT false, index shared_modules_rev_idx (rev, updated_at)
//   module_notes          a table, with the sequence module_notes_seq
//   guild_requests        op also takes 'module:note'
// Layout 13 adds shared_docs.note text.

export interface LayoutFile { version: number; ddl: string[]; partitions: string[] }

/** test/fixtures/schema/<version>.json: a pushed layout, rendered for smdb_data. */
export function layoutFile(version: number): LayoutFile {
  return JSON.parse(readSourceText(__dirname, `../fixtures/schema/${version}.json`)) as LayoutFile;
}

export const ROW_10 = '{"v":10}';
export const ROW_12 = '{"v":12,"reads":10}';
export const ROW_13 = '{"v":13,"reads":10}';

/** The word that only layout 12 allows in guild_requests.op. */
export const NEW_OP = 'module:note';

const BASE = layoutFile(10);
const renderedFor = (s: string, statements: string[]): string[] => statements.map(text => text.replaceAll('smdb_data', s));

function replaced(text: string, from: string, to: string): string {
  if (text.split(from).length !== 2) throw new Error(`the layout does not hold this text once: ${from}`);
  return text.replace(from, () => to);
}

function changed(ddl: string[], table: string, from: string, to: string): string[] {
  const at = ddl.findIndex(text => text.startsWith(`CREATE TABLE IF NOT EXISTS smdb_data.${table} (`));
  if (at < 0) throw new Error(`the layout has no table ${table}`);
  return ddl.map((text, i) => (i === at ? replaced(text, from, to) : text));
}

const NOTES_COLUMNS = (s: string): string => `(
    id     uuid   PRIMARY KEY,
    module text   NOT NULL,
    note   text   NOT NULL,
    state  text   NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'closed')),
    seq    bigint NOT NULL DEFAULT nextval('${s}.module_notes_seq'),
    UNIQUE (module, seq)
  )`;

function opWords(): string[] {
  const table = BASE.ddl.find(text => text.startsWith('CREATE TABLE IF NOT EXISTS smdb_data.guild_requests ('));
  const list = /CHECK \(op IN \(([^)]*)\)\)/.exec(table ?? '');
  if (!list) throw new Error('layout 10 has no CHECK list on guild_requests.op');
  return [...list[1].matchAll(/'([^']*)'/g)].map(m => m[1]);
}

/** The words that layout 10 allows in guild_requests.op. */
export const OPS_10 = opWords();

function ddl12(): string[] {
  let ddl = BASE.ddl;
  ddl = changed(ddl, 'shared_module_status', '    seq         bigint      NOT NULL,\n', '    seq         bigint      NOT NULL,\n    running     text,\n    running_seq bigint,\n');
  ddl = changed(ddl, 'shared_modules', '    updated_by  text        NOT NULL\n', '    updated_by  text        NOT NULL,\n    pinned      boolean     NOT NULL DEFAULT false\n');
  ddl = changed(ddl, 'guild_requests', "'guild:membership'))", `'guild:membership','${NEW_OP}'))`);
  return [
    ...ddl,
    'CREATE INDEX IF NOT EXISTS shared_modules_rev_idx ON smdb_data.shared_modules (rev, updated_at)',
    'CREATE SEQUENCE IF NOT EXISTS smdb_data.module_notes_seq',
    `CREATE TABLE IF NOT EXISTS smdb_data.module_notes ${NOTES_COLUMNS('smdb_data')}`,
  ];
}

const DDL_12 = ddl12();
const DDL_13 = changed(DDL_12, 'shared_docs', '    updated_by  text        NOT NULL\n', '    updated_by  text        NOT NULL,\n    note        text\n');

export const STEP_10_TO_12: SchemaStep = {
  from: 10,
  to: 12,
  statements: (s: string) => [
    `ALTER TABLE ${s}.shared_module_status ADD COLUMN running text, ADD COLUMN running_seq bigint`,
    `ALTER TABLE ${s}.shared_modules ADD COLUMN pinned boolean NOT NULL DEFAULT false`,
    `CREATE INDEX shared_modules_rev_idx ON ${s}.shared_modules (rev, updated_at)`,
    `CREATE SEQUENCE ${s}.module_notes_seq`,
    `CREATE TABLE ${s}.module_notes ${NOTES_COLUMNS(s)}`,
    `ALTER TABLE ${s}.guild_requests DROP CONSTRAINT guild_requests_op_check, ADD CONSTRAINT guild_requests_op_check CHECK (op IN (${[...OPS_10, NEW_OP].map(op => `'${op}'`).join(', ')}))`,
  ],
};

export const STEP_12_TO_13: SchemaStep = {
  from: 12,
  to: 13,
  statements: (s: string) => [`ALTER TABLE ${s}.shared_docs ADD COLUMN note text`],
};

function standIn(version: number, ddl: string[], steps: readonly SchemaStep[]): SchemaSpec {
  return {
    version,
    readsFrom: 10,
    steps,
    ddl: s => renderedFor(s, ddl),
    seeds: s => renderedFor(s, ddl.filter(text => text.startsWith('INSERT INTO '))),
    partitions: (s, ifNotExists) => renderedFor(s, BASE.partitions).map(text => (ifNotExists ? text : replaced(text, 'CREATE TABLE IF NOT EXISTS ', 'CREATE TABLE '))),
  };
}

export const LAYOUT_12: SchemaSpec = standIn(12, DDL_12, [STEP_10_TO_12]);
export const LAYOUT_13: SchemaSpec = standIn(13, DDL_13, [STEP_10_TO_12, STEP_12_TO_13]);
