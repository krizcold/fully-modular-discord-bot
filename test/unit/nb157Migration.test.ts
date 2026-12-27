import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _setSchemaSpec, type SchemaSpec } from '../../src/bot/internalSetup/utils/dataBackends/schemaSteps';
import { commandRefusal, ownerRefusal } from '../../src/bot/internalSetup/utils/dataBackends/storeShape';
import { emptyStore, FakeDb } from '../helpers/fakePg';
import { FakeHost, MARKER, PG_URL, serviceFor, snapshotRoot, useDatabaseUrl, why, wipeRoot, writeJson } from '../helpers/migrationRig';
import { LAYOUT_12, ROW_10, ROW_12 } from '../helpers/nb157Layout';

// NB157 piece 4: a move to JSON files refuses a source of another schema version (P14 has the same on real Postgres), and
// what the command prints of a refusal that lists more than its reason shows.

const G = '880000000000000001';

beforeEach(() => {
  useDatabaseUrl(PG_URL);
  delete process.env.BOT_MANAGER_UPDATE_TOKEN;
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => {
  _setSchemaSpec(null);
  vi.restoreAllMocks();
});

function pgBot(row: string | null): FakeDb {
  wipeRoot();
  writeJson(MARKER, { live: 'postgres', storeId: 'store-p', flippedAt: 1 });
  const db = new FakeDb();
  const store = { ...emptyStore('store-p'), schemaVersion: row };
  store.data.push({ guild_id: G, module: 'mod', filename: 'a.json', doc: '{"a":1}' });
  db.schemas.set('smdb_data', store);
  return db;
}

function files(): Record<string, string> {
  const all = snapshotRoot();
  delete all['.migration.json'];
  return all;
}

async function toFiles(db: FakeDb, spec: SchemaSpec | null) {
  _setSchemaSpec(spec);
  const service = serviceFor(db, new FakeHost());
  const answer = await service.post({ jobId: 'job-nb157-files', to: 'file' });
  expect(answer.body, why(answer)).toMatchObject({ success: true, state: 'started' });
  await service.idle();
  return service.status().body.job;
}

describe('NB157: a move to JSON files from a database of another schema version', () => {
  it.each<[string, string | null, SchemaSpec | null, string]>([
    ['an older one', ROW_10, LAYOUT_12, 'The database holds schema version 10 and this version of the bot uses 12; start the bot once in Running, which changes it, then run the migration again'],
    ['a newer one that this version can read', ROW_12, null, 'The database holds schema version 12 and this version of the bot uses 10; this version of the bot would leave out what version 12 added; update the bot first'],
    ['a newer one that it cannot read', '{"v":12}', null, 'The database holds schema version 12 and this version of the bot uses 10; this version of the bot would leave out what version 12 added; update the bot first'],
    ['an older one without a step from it', '{"v":8}', null, 'The database holds schema version 8, and this version of the bot, which uses 10, has no step from it; nothing was changed'],
    ['a row that is no version', '999', null, 'The database holds schema version 999, and this version of the bot reads only version 10'],
    ['no version row', null, null, "The database holds no schema_version row, so the bot can't confirm that it can read its data"],
  ])('%s: refused at the checks, with no file written and nothing sent that writes', async (_name, row, spec, text) => {
    const db = pgBot(row);
    const before = files();
    const job = await toFiles(db, spec);
    expect(job, why(job)).toMatchObject({ state: 'failed', stage: 'checking', error: text });
    expect(files()).toEqual(before);
    expect(db.log.map(e => e.sql).filter(sql => /^(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|LOCK)\b/.test(sql))).toEqual([]);
  });

  it('the bot\'s own version: done', async () => {
    const job = await toFiles(pgBot(ROW_12), LAYOUT_12);
    expect(job, why(job)).toMatchObject({ state: 'done' });
  });

  it('a version row that can\'t be read: refused, since the version is unknown', async () => {
    const db = pgBot(ROW_10);
    db.fail = sql => (/'schema_version'/.test(sql) ? new Error('read ECONNRESET') : undefined);
    const job = await toFiles(db, null);
    expect(job, why(job)).toMatchObject({ state: 'failed', stage: 'checking', error: "can't confirm the schema version of smdb_data at db.example:5432/smdb: read ECONNRESET" });
  });

  it('a database that is changed after the checks: refused before its data is read', async () => {
    const db = pgBot(ROW_10);
    // The copy of the rows that the open transaction reads is taken at its BEGIN, so the new row is answered here.
    const real = db.connect.bind(db);
    db.connect = ((app: string) => {
      const client = real(app);
      const query = client.query.bind(client);
      client.query = async (text: string, params?: unknown[]) => (/'schema_version'/.test(text) && db.log.some(e => /^LOCK TABLE/.test(e.sql))
        ? { rows: [{ value: ROW_12 }] } : query(text, params as never));
      return client;
    }) as typeof db.connect;
    const job = await toFiles(db, null);
    expect(job, why(job)).toMatchObject({ state: 'failed', stage: 'reading', error: expect.stringContaining('The database holds schema version 12') });
  });
});

describe('NB157: a refusal as the command prints it', () => {
  it('names no log and no gates, and hands over the differences that the reason only counts', () => {
    const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    const { line, lines } = commandRefusal(ownerRefusal('smdb_bot', names));
    expect(line).toContain('smdb_data.e and 2 more (listed above)');
    expect(line).toMatch(/ALTER TABLE smdb_data\.g OWNER TO smdb_bot, then run this command again$/);
    expect(line).not.toMatch(/log|Gates|restart/);
    expect(lines).toEqual(names.map(name => `this bot's database role smdb_bot does not own smdb_data.${name}`));
    expect(commandRefusal(ownerRefusal('smdb_bot', ['a'])).lines).toEqual([]);
  });
});
