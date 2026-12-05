import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyStore, FakeDb } from '../helpers/fakePg';
import { FakeHost, JOURNAL, MARKER, PG_URL, STORES, freshJsonBot, readJson, seedFile, serviceFor, useDatabaseUrl, wipeRoot, writeJson } from '../helpers/migrationRig';

// NB62: the migration into Postgres writes store_lineage, in the transaction that provisions the new store, holding the
// store ids this deployment served or minted and never the new one.

const G = '880000000000000001';

beforeEach(() => {
  useDatabaseUrl(PG_URL);
  delete process.env.BOT_MANAGER_UPDATE_TOKEN;
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

function pgBot(): FakeDb {
  wipeRoot();
  writeJson(MARKER, { live: 'postgres', storeId: 'store-p', flippedAt: 1 });
  const db = new FakeDb();
  const store = emptyStore('store-p');
  store.data.push({ guild_id: G, module: 'mod', filename: 'a.json', doc: '{"a":1}' });
  db.schemas.set('smdb_data', store);
  return db;
}

async function run(db: FakeDb, to: 'postgres' | 'file', extra = {}): Promise<any> {
  const service = serviceFor(db, new FakeHost(), extra);
  const answer = await service.post({ jobId: `job-nb62-${to}-${Math.random().toString(36).slice(2, 8)}`, to });
  await service.idle();
  return service.status().body.job ?? answer.body;
}

const lineageInsert = (s: string) => /^INSERT INTO smdb_data\.meta .*'store_lineage'/.test(s);

describe('store_lineage written by a migration into Postgres', () => {
  it('Postgres to JSON to Postgres: the new store names the first store and not itself, written inside the copy transaction', async () => {
    const db = pgBot();
    expect((await run(db, 'file')).state).toBe('done');
    expect(readJson(STORES).storeIds).toEqual(['store-p']);
    expect((await run(db, 'postgres')).state).toBe('done');
    const store = db.schemas.get('smdb_data')!;
    expect(store.storeId).not.toBe('store-p');
    expect(JSON.parse(store.lineage!)).toEqual(['store-p']);
    expect(readJson(STORES).storeIds).toEqual(['store-p', store.storeId]);
    expect(readJson(MARKER).storeId).toBe(store.storeId);

    const job = db.log.filter(e => e.app.startsWith('smdb-migrate:job-nb62-postgres')).map(e => e.sql);
    const at = job.findIndex(lineageInsert);
    expect(at).toBeGreaterThan(job.findIndex(s => /^INSERT INTO smdb_data\.meta .*'store_id'/.test(s)));
    expect(at).toBeGreaterThan(job.lastIndexOf('BEGIN'));
    expect(at).toBeLessThan(job.indexOf('COMMIT'));
  });

  it('a machine that followed a store carries that store\'s lineage into the next store', async () => {
    const db = pgBot();
    db.schemas.get('smdb_data')!.lineage = JSON.stringify(['store-0']);
    expect((await run(db, 'file')).state).toBe('done');
    expect(readJson(STORES).storeIds).toEqual(['store-0', 'store-p']);
    expect((await run(db, 'postgres')).state).toBe('done');
    const store = db.schemas.get('smdb_data')!;
    expect(JSON.parse(store.lineage!)).toEqual(['store-0', 'store-p']);
  });

  it('a store renamed aside by the migration passes its lineage to the new store', async () => {
    freshJsonBot();
    seedFile(`${G}/mod/a.json`, '{"a":1}');
    writeJson(STORES, { storeIds: ['store-k'] });
    writeJson(JOURNAL, { jobId: 'job-nb62-prev', to: 'file', stage: 'switching', result: 'done', startedAt: 1, finishedAt: 2 });
    const db = new FakeDb();
    db.schemas.set('smdb_data', { ...emptyStore('store-k'), lineage: JSON.stringify(['store-0']) });
    const job = await run(db, 'postgres');
    expect(job.state, JSON.stringify(job)).toBe('done');
    const store = db.schemas.get('smdb_data')!;
    expect(store.storeId).not.toBe('store-k');
    expect(JSON.parse(store.lineage!).sort()).toEqual(['store-0', 'store-k']);
  });

  it('a migration rolled back before its COMMIT leaves no lineage row', async () => {
    const db = pgBot();
    expect((await run(db, 'file')).state).toBe('done');
    const job = await run(db, 'postgres', { fault: (point: string) => { if (point === 'before-commit') throw new Error('stopped before the commit'); } });
    expect(job.state).not.toBe('done');
    expect(db.log.some(e => lineageInsert(e.sql))).toBe(true);
    expect(db.schemas.get('smdb_data')?.lineage).toBeUndefined();
  });
});
