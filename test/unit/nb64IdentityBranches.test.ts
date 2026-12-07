import fs from 'fs';
import { pgConfig } from '../../src/utils/databaseAddress';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MARKER, readJson, wipeRoot, writeJson } from '../helpers/migrationRig';

const h = vi.hoisted(() => ({ storeId: null as string | null }));

vi.mock('../../src/utils/envLoader', async importOriginal => ({
  ...(await importOriginal<object>()),
  loadCredentials: () => ({ DATA_BACKEND_URL: 'postgres://nobody@127.0.0.1:9/none' }),
  resolveDataBackend: () => 'postgres',
}));

vi.mock('../../src/bot/internalSetup/utils/dataBackends/postgresBackend', async importOriginal => ({
  ...(await importOriginal<object>()),
  readStoreId: async () => h.storeId,
  readStoreLineage: async () => ({ storeId: h.storeId, lineage: [] }),
}));

const CONFIG = pgConfig('postgres://u:p@db.example:5432/smdb');

beforeEach(() => {
  vi.resetModules();
  wipeRoot();
  h.storeId = null;
});

async function verify(adopt: boolean) {
  const { verifyStoreIdentity } = await import('../../src/bot/internalSetup/utils/dataBackends/recognitionGuard');
  return verifyStoreIdentity(CONFIG, adopt);
}

describe('verifyStoreIdentity when a store id is missing on either side, or both sides record the same one', () => {
  it('waits for a postgres store that carries no store id yet, naming why, and keeps the marker', async () => {
    writeJson(MARKER, { live: 'postgres', storeId: 'S0', flippedAt: 7 });
    expect(await verify(true)).toEqual({
      ok: false,
      reason: 'the marker records data living in postgres but the configured database carries no store identity',
      pending: true,
    });
    expect(readJson(MARKER)).toEqual({ live: 'postgres', storeId: 'S0', flippedAt: 7 });
  });

  it('accepts a database with no store id when the marker records data in files, and keeps the marker', async () => {
    writeJson(MARKER, { live: 'file', storeId: 'S0', flippedAt: 7 });
    expect(await verify(false)).toEqual({ ok: true });
    expect(readJson(MARKER)).toEqual({ live: 'file', storeId: 'S0', flippedAt: 7 });
  });

  it('accepts a database with no store id when the postgres marker records none either, and keeps the marker', async () => {
    writeJson(MARKER, { live: 'postgres', storeId: null, flippedAt: 7 });
    expect(await verify(false)).toEqual({ ok: true });
    expect(await verify(true)).toEqual({ ok: true });
    expect(readJson(MARKER)).toEqual({ live: 'postgres', storeId: null, flippedAt: 7 });
  });

  it('accepts a database with no store id on a fresh machine and writes no marker', async () => {
    expect(await verify(false)).toEqual({ ok: true });
    expect(await verify(true)).toEqual({ ok: true });
    expect(fs.existsSync(MARKER)).toBe(false);
  });

  it('accepts the store the marker already records without waiting for provisioning', async () => {
    h.storeId = 'S0';
    writeJson(MARKER, { live: 'postgres', storeId: 'S0', flippedAt: 7 });
    expect(await verify(false)).toEqual({ ok: true });
    expect(readJson(MARKER)).toEqual({ live: 'postgres', storeId: 'S0', flippedAt: 7 });
  });

  it('adopts the store id into a marker that holds none once provisioning passes', async () => {
    h.storeId = 'S5';
    writeJson(MARKER, { live: 'postgres', storeId: null, flippedAt: 7 });
    expect(await verify(false)).toEqual({ ok: false, reason: 'the store id is adopted once provisioning passes', pending: true });
    expect(readJson(MARKER).storeId).toBeNull();
    expect(await verify(true)).toEqual({ ok: true });
    expect(readJson(MARKER)).toEqual({ live: 'postgres', storeId: 'S5', flippedAt: 7 });
  });
});
