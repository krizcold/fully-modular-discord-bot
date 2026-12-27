import fs from 'fs';
import { pgConfig } from '../../src/utils/databaseAddress';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MARKER, readJson, wipeRoot, writeJson } from '../helpers/migrationRig';

// NB62: verifyStoreIdentity follows a store whose lineage holds the marker's id, writing the new id into the marker
// with the strict write, and the boot serves only once the marker holds it.

const h = vi.hoisted(() => ({
  storeId: 'S2' as string | null,
  lineage: { storeId: 'S2' as string | null, lineage: ['S0', 'S1'] as string[] },
  failWrite: false,
  verdict: { state: 'provisioned' } as any,
  released: 0,
}));

vi.mock('../../src/bot/internalSetup/utils/atomicWrite', async importOriginal => {
  const real = await importOriginal<typeof import('../../src/bot/internalSetup/utils/atomicWrite')>();
  return {
    ...real,
    atomicWriteFileSync: (file: string, ...rest: any[]) => {
      if (h.failWrite && String(file).endsWith('.backend.json')) throw new Error('EIO: i/o error');
      return (real.atomicWriteFileSync as any)(file, ...rest);
    },
  };
});

vi.mock('../../src/utils/envLoader', async importOriginal => ({
  ...(await importOriginal<object>()),
  loadCredentials: () => ({ DATA_BACKEND_URL: 'postgres://nobody@127.0.0.1:9/none' }),
  resolveDataBackend: () => 'postgres',
}));

vi.mock('../../src/bot/internalSetup/utils/dataBackends/postgresBackend', async importOriginal => ({
  ...(await importOriginal<object>()),
  readStoreId: async () => h.storeId,
  readStoreLineage: async () => h.lineage,
  PostgresBackend: class {
    start() {}
    stop() { return Promise.resolve(); }
    provisionVerdict() { return Promise.resolve(h.verdict); }
    onHoldChanged() {}
    onSchemaWork() {}
    setMoveSteps() {}
    chosenEntry() { return 'postgresql://u:p@db:5432/bot'; }
  },
}));

vi.mock('../../src/bot/internalSetup/utils/dataBackends/mainDatabase', async importOriginal => ({
  ...(await importOriginal<object>()),
  MainChooser: class {
    chosen() { return 'postgresql://u:p@db:5432/bot'; }
    awaitChoice() { return Promise.resolve('postgresql://u:p@db:5432/bot'); }
    lastPassLogin() { return 'unreachable'; }
    holdStarted() {}
    confirmNow() {}
    stop() {}
    attach() {}
    view() {
      return { chosen: 'db:5432/bot', generation: 0, machine: null, state: 'main', reason: null, addresses: [], checkedAgoMs: null };
    }
  },
}));

vi.mock('../../src/bot/internalSetup/utils/dataBackends/workingSet', async importOriginal => ({
  ...(await importOriginal<object>()),
  initWorkingSet: () => ({}),
}));

vi.mock('../../src/bot/internalSetup/utils/dataBackends/dataReadiness', async importOriginal => ({
  ...(await importOriginal<object>()),
  initDataReadiness: () => ({ release() { h.released++; }, stop() {} }),
  getDataReadiness: () => ({ causeOf: () => 'loading' }),
}));

vi.mock('../../src/bot/internalSetup/utils/dataManager', async importOriginal => ({
  ...(await importOriginal<object>()),
  setGuildDataBackend: () => {},
  closeGuildWrites: () => {},
  noteGuildDataServing: () => {},
}));

const CONFIG = pgConfig('postgres://u:p@db.example:5432/smdb');
const FOLLOW = "[Data] The database holds store S2, which a migration made from this machine's store S0; this machine now records store S2";
const REFUSED = "the configured database is not the one this deployment's data lives in (store S2 vs recorded S0)";
let logs: string[];

beforeEach(() => {
  vi.resetModules();
  wipeRoot();
  Object.assign(h, { storeId: 'S2', lineage: { storeId: 'S2', lineage: ['S0', 'S1'] }, failWrite: false, verdict: { state: 'provisioned' }, released: 0 });
  writeJson(MARKER, { live: 'postgres', storeId: 'S0', flippedAt: 7, migration: 'job-old-0001' });
  logs = [];
  const capture = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
  vi.spyOn(console, 'log').mockImplementation(capture);
  vi.spyOn(console, 'warn').mockImplementation(capture);
  vi.spyOn(console, 'error').mockImplementation(capture);
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function verify(adopt: boolean) {
  const { verifyStoreIdentity } = await import('../../src/bot/internalSetup/utils/dataBackends/recognitionGuard');
  return verifyStoreIdentity(CONFIG, adopt);
}

describe('verifyStoreIdentity and a store lineage', () => {
  it('waits for provisioning before it adopts a lineage-linked store', async () => {
    expect(await verify(false)).toMatchObject({ ok: false, pending: true });
    expect(readJson(MARKER).storeId).toBe('S0');
  });

  it('accepts a store whose lineage holds the marker\'s id and writes the new id, keeping the rest of the marker', async () => {
    expect(await verify(true)).toEqual({ ok: true });
    expect(readJson(MARKER)).toEqual({ live: 'postgres', storeId: 'S2', flippedAt: 7, migration: 'job-old-0001' });
    expect(logs).toContain(FOLLOW);
  });

  it('a failed marker write answers pending and leaves the marker on the old id', async () => {
    h.failWrite = true;
    const v = await verify(true);
    expect(v).toMatchObject({ ok: false, pending: true });
    expect((v as { reason: string }).reason).toBe(
      "the database holds store S2, which a migration made from this machine's store S0, but /data/.backend.json could not be written (EIO: i/o error); the store id is adopted once it can");
    expect(readJson(MARKER).storeId).toBe('S0');
    expect(logs).not.toContain(FOLLOW);
  });

  it('refuses a store whose lineage does not hold the marker\'s id, as today', async () => {
    h.lineage = { storeId: 'S2', lineage: ['S9'] };
    expect(await verify(true)).toEqual({ ok: false, reason: REFUSED });
    h.lineage = { storeId: 'S2', lineage: [] };
    expect(await verify(true)).toEqual({ ok: false, reason: REFUSED });
    expect(readJson(MARKER).storeId).toBe('S0');
  });

  it('answers pending when the lineage read finds another store than the id read did', async () => {
    h.lineage = { storeId: 'S3', lineage: ['S0'] };
    expect(await verify(true)).toMatchObject({ ok: false, pending: true });
    expect(readJson(MARKER).storeId).toBe('S0');
  });
});

async function boot() {
  const mod = await import('../../src/bot/internalSetup/utils/dataBackends/boot');
  mod.initDataBackendLayer();
  await new Promise(resolve => { setTimeout(resolve, 20); });
  return mod;
}

describe('the boot and a lineage-linked store', () => {
  // A fleet member never migrated: its marker names no migration, and it holds no journal.
  beforeEach(() => writeJson(MARKER, { live: 'postgres', storeId: 'S0', flippedAt: 7 }));

  it('serves once the marker holds the new id', async () => {
    const mod = await boot();
    expect(mod.getDataBootStatus().state).toBe('serving');
    expect(h.released).toBe(1);
    expect(readJson(MARKER).storeId).toBe('S2');
  });

  it('keeps the gates closed while the marker write fails', async () => {
    h.failWrite = true;
    const mod = await boot();
    expect(mod.getDataBootStatus().state).toBe('starting');
    expect(h.released).toBe(0);
    expect(JSON.parse(fs.readFileSync(MARKER, 'utf-8')).storeId).toBe('S0');
  });
});
