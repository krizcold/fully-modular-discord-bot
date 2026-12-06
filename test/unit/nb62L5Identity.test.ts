import { pgConfig } from '../../src/utils/databaseAddress';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MARKER, readJson, wipeRoot, writeJson } from '../helpers/migrationRig';

// NB62 L5: the exact pending reasons of verifyStoreIdentity when a lineage-linked store is not followed yet.

const h = vi.hoisted(() => ({
  storeId: 'S2' as string | null,
  lineage: { storeId: 'S2' as string | null, lineage: ['S0'] as string[] },
}));

vi.mock('../../src/utils/envLoader', async importOriginal => ({
  ...(await importOriginal<object>()),
  loadCredentials: () => ({ DATA_BACKEND_URL: 'postgres://nobody@127.0.0.1:9/none' }),
  resolveDataBackend: () => 'postgres',
}));

vi.mock('../../src/bot/internalSetup/utils/dataBackends/postgresBackend', async importOriginal => ({
  ...(await importOriginal<object>()),
  readStoreId: async () => h.storeId,
  readStoreLineage: async () => h.lineage,
}));

const CONFIG = pgConfig('postgres://u:p@db.example:5432/smdb');

beforeEach(() => {
  vi.resetModules();
  wipeRoot();
  Object.assign(h, { storeId: 'S2', lineage: { storeId: 'S2', lineage: ['S0'] } });
  writeJson(MARKER, { live: 'postgres', storeId: 'S0', flippedAt: 7 });
});

async function verify(adopt: boolean) {
  const { verifyStoreIdentity } = await import('../../src/bot/internalSetup/utils/dataBackends/recognitionGuard');
  return verifyStoreIdentity(CONFIG, adopt);
}

describe('verifyStoreIdentity pending reasons', () => {
  it('names the second read when it finds another store id', async () => {
    h.lineage = { storeId: 'S3', lineage: ['S0'] };
    expect(await verify(true)).toEqual({ ok: false, reason: 'the store id changed between two reads; it is read again', pending: true });
    expect(readJson(MARKER).storeId).toBe('S0');
  });

  it('names the store it would follow while provisioning has not passed', async () => {
    expect(await verify(false)).toEqual({
      ok: false,
      reason: "the database holds store S2, which a migration made from this machine's store S0; the store id is adopted once provisioning passes",
      pending: true,
    });
    expect(readJson(MARKER).storeId).toBe('S0');
  });
});
