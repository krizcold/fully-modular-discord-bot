import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { PostgresBackend, SCHEMA_READS_FROM, SCHEMA_STEPS, SCHEMA_VERSION } from '../../src/bot/internalSetup/utils/dataBackends/postgresBackend';
import { _setSchemaSpec, schemaSpec, versionRowText, type SchemaSpec } from '../../src/bot/internalSetup/utils/dataBackends/schemaSteps';
import { fixedChooser } from '../helpers/fixedDatabase';
import { LAYOUT_12, LAYOUT_13, layoutFile, type LayoutFile } from '../helpers/nb157Layout';
import { newDatabase, stopNb16Rig, urlOf, type Nb16Rig } from '../helpers/nb16Rig';
import { untilReady } from '../helpers/pgReady';
import { POSTGRES_IMAGE } from '../helpers/postgres';
import { PG_READY_MS, TIME_SCALE } from '../helpers/time.mjs';

// NB157 P16: a store of every layout that has a file is changed to the current one by the steps of the code, and every
// older version of the bot can then serve it. The product has one layout today, so the stand-ins 12 and 13 run it too.

/** Up before src loads: src/updater reads the manager's address once, when it is loaded. */
const manager = await vi.hoisted(async () => {
  const http = await import('http');
  const state = { asks: new Set<string>(), close: (): void => undefined };
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', chunk => { text += chunk; });
    req.on('end', () => {
      const { from, to, ask } = JSON.parse(text) as { from: number; to: number; ask: string };
      state.asks.add(ask);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, state: 'done', file: `pre-schema-${from}-to-${to}-2027-01-10T18-37-02-114Z.dump`, endedAgoMs: 0 }));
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

const PG_IMAGE = process.env.SMDB_TEST_PG_IMAGE || POSTGRES_IMAGE;
const T = 3 * PG_READY_MS + 120_000 * TIME_SCALE;
const NODE = 'n-main';

let rig: Nb16Rig;
let lines: string[];
const ending: Array<() => Promise<unknown>> = [];

beforeAll(async () => {
  const container = await new PostgreSqlContainer(PG_IMAGE).start();
  const admin = new Pool({ connectionString: container.getConnectionUri(), max: 4 });
  admin.on('error', () => undefined);
  rig = { container, admin, pools: new Map() };
}, PG_READY_MS + 240_000 * TIME_SCALE);
afterAll(async () => {
  manager.close();
  await stopNb16Rig(rig);
});
beforeEach(() => {
  lines = [];
  manager.asks.clear();
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
  }
});
afterEach(async () => {
  for (const end of ending.splice(0).reverse()) await end();
  _setSchemaSpec(null);
  vi.restoreAllMocks();
});

const FILES: LayoutFile[] = fs.readdirSync(path.resolve(__dirname, '../fixtures/schema'))
  .flatMap(name => (/^\d+\.json$/.test(name) ? [layoutFile(Number(name.slice(0, -'.json'.length)))] : []))
  .sort((a, b) => a.version - b.version);
const fileOf = (spec: SchemaSpec): LayoutFile => ({ version: spec.version, ddl: spec.ddl('smdb_data'), partitions: spec.partitions('smdb_data', true) });
const FILE_10 = layoutFile(10);

/** The bot of the version whose layout a file holds, without its steps: it reads what a newer one left. */
function readerOf(file: LayoutFile): SchemaSpec {
  const inSchema = (s: string, statements: string[]) => statements.map(text => text.replaceAll('smdb_data', s));
  return {
    version: file.version,
    readsFrom: SCHEMA_READS_FROM,
    steps: [],
    ddl: s => inSchema(s, file.ddl),
    seeds: s => inSchema(s, file.ddl.filter(text => text.startsWith('INSERT INTO '))),
    partitions: (s, ifNotExists) => inSchema(s, file.partitions).map(text => (ifNotExists ? text : text.replace('CREATE TABLE IF NOT EXISTS ', 'CREATE TABLE '))),
  };
}

/** A store as the version of the file made it, which served last on this machine and knows a newer layout. */
async function madeFrom(file: LayoutFile, db: string): Promise<Pool> {
  const pool = await newDatabase(rig, db, 'empty');
  for (const text of [...file.ddl, ...file.partitions]) await pool.query(text);
  const row = versionRowText({ v: file.version, reads: SCHEMA_READS_FROM });
  for (const [key, value] of [['schema_version', row], ['store_id', JSON.stringify(randomUUID())], [`schema_reader:${NODE}`, JSON.stringify({ v: file.version, process: 'p-before' })]]) {
    await pool.query('INSERT INTO smdb_data.meta (key, value) VALUES ($1, $2)', [key, value]);
  }
  await pool.query(`INSERT INTO smdb_data.guild_data (guild_id, module, filename, doc) VALUES ('880000000000000161', 'm', 'a.json', '{"a":1}')`);
  return pool;
}

/** One start of the version with this layout: it serves, or the case fails with its reason. */
async function start(spec: SchemaSpec, url: string): Promise<void> {
  const { askSchemaBackup } = await import('../../src/bot/internalSetup/utils/schemaBackup');
  _setSchemaSpec(spec);
  const backend = new PostgresBackend({ chooser: fixedChooser(url), nodeId: NODE, backup: askSchemaBackup });
  ending.push(() => backend.stop());
  backend.start();
  expect(await backend.provisionVerdict()).toEqual({ state: 'provisioned' });
  await untilReady(backend);
  expect(backend.servesData()).toBe(true);
  await backend.stop();
}

const PRODUCT = schemaSpec();
const worlds: Array<{ name: string; spec: SchemaSpec; files: LayoutFile[] }> = [
  { name: 'the product', spec: PRODUCT, files: FILES },
  { name: 'stand-in 12', spec: LAYOUT_12, files: [FILE_10, fileOf(LAYOUT_12)] },
  { name: 'stand-in 13', spec: LAYOUT_13, files: [FILE_10, fileOf(LAYOUT_12), fileOf(LAYOUT_13)] },
];

describe('P16: the files and the steps', () => {
  it('the product has a file of its current layout, and every file below it has a step', () => {
    expect(FILES.at(-1)?.version).toBe(SCHEMA_VERSION);
    expect(FILES.slice(0, -1).map(file => file.version).filter(v => !SCHEMA_STEPS.some(step => step.from === v))).toEqual([]);
  });
});

describe.each(worlds)('P16: $name', ({ spec, files }) => {
  it.each(files.map(file => [file.version, file] as const))(`a store made from the file of layout %i is changed to ${spec.version}, and every version from 10 on serves it`, async (from, file) => {
    const db = `nb157p16_${spec === PRODUCT ? 'p' : 's'}${spec.version}_${from}`;
    const pool = await madeFrom(file, db);
    const url = urlOf(rig, db);
    const older = from < spec.version;

    await start(spec, url);
    const row = async () => (await pool.query(`SELECT value FROM smdb_data.meta WHERE key = 'schema_version'`)).rows[0].value;
    const own = versionRowText({ v: spec.version, reads: spec.readsFrom });
    expect(await row()).toBe(own);
    expect(lines.includes(`[PostgresBackend] The database was changed from schema version ${from} to ${spec.version}`)).toBe(older);
    expect(manager.asks.size).toBe(older ? 1 : 0);

    // The exact comparison with the current layout, at a start that changes nothing.
    await start(spec, url);
    for (const reader of files.filter(f => f.version < spec.version)) {
      await start(readerOf(reader), url);
      expect(lines).toContain(`[PostgresBackend] The database holds schema version ${spec.version}, newer than this version's ${reader.version}, and this version can read it`);
    }
    expect(manager.asks.size).toBe(older ? 1 : 0);
    expect(await row()).toBe(own);
    expect((await pool.query('SELECT doc FROM smdb_data.guild_data')).rows).toEqual([{ doc: '{"a":1}' }]);
  }, T);
});
