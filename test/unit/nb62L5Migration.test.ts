import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import { emptyStore, FakeDb } from '../helpers/fakePg';
import { FakeHost, MARKER, PG_URL, STORES, seedFile, serviceFor, useDatabaseUrl, wipeRoot, writeJson } from '../helpers/migrationRig';

// NB62 L5: the refusal when the source's lineage cannot be read at the move to JSON files, and the marker's store id
// in the new store's lineage when /data/.stores.json does not list it.

const G = '880000000000000002';

beforeEach(() => {
  useDatabaseUrl(PG_URL);
  delete process.env.BOT_MANAGER_UPDATE_TOKEN;
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

async function run(db: FakeDb, to: 'postgres' | 'file'): Promise<any> {
  const service = serviceFor(db, new FakeHost());
  const answer = await service.post({ jobId: `job-nb62l5-${to}-${Math.random().toString(36).slice(2, 8)}`, to });
  await service.idle();
  return service.status().body.job ?? answer.body;
}

describe('store lineage in the migration', () => {
  it('refuses the move to JSON files when the source lineage cannot be read', async () => {
    wipeRoot();
    writeJson(MARKER, { live: 'postgres', storeId: 'store-p', flippedAt: 1 });
    const db = new FakeDb();
    db.schemas.set('smdb_data', emptyStore('store-p'));
    db.fail = sql => (/WHERE key = 'store_lineage'/.test(sql) ? new Error('lineage read broke') : undefined);
    const job = await run(db, 'file');
    expect(job.state).not.toBe('done');
    expect(job.error).toBe("can't confirm the store lineage of smdb_data at db.example:5432/smdb: lineage read broke");
  });

  it('puts the marker\'s store id in the new lineage when /data/.stores.json does not list it', async () => {
    wipeRoot();
    writeJson(MARKER, { live: 'file', storeId: 'store-m', flippedAt: 1 });
    seedFile(`${G}/mod/a.json`, '{"a":1}');
    expect(fs.existsSync(STORES)).toBe(false);
    const db = new FakeDb();
    const job = await run(db, 'postgres');
    expect(job.state, JSON.stringify(job)).toBe('done');
    const store = db.schemas.get('smdb_data')!;
    expect(JSON.parse(store.lineage!)).toEqual(['store-m']);
  });
});
