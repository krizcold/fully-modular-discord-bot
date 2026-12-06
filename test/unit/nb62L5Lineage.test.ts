import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClientConfig } from 'pg';

// NB62 L5: readStoreLineage against a scripted client, so the query text, the row handling and the end of the client
// are each asserted.

const LINEAGE_SQL = `SELECT key, value FROM smdb_data.meta WHERE key IN ('store_id', 'store_lineage')`;

const h = vi.hoisted(() => ({
  rows: [] as Array<{ key: string; value: string }>,
  error: null as unknown,
  queries: [] as string[],
  ended: 0,
}));

vi.mock('../../src/bot/internalSetup/utils/pgClient', async importOriginal => {
  const real = await importOriginal<typeof import('../../src/bot/internalSetup/utils/pgClient')>();
  return {
    ...real,
    shortLivedClient: (_config: ClientConfig) => ({
      connect: async () => undefined,
      query: async (text: string) => {
        h.queries.push(text);
        if (text !== LINEAGE_SQL) throw new Error(`unexpected query: ${text}`);
        if (h.error) throw h.error;
        return { rows: h.rows, rowCount: h.rows.length };
      },
      end: async () => { h.ended++; },
      on() {},
    }),
  };
});

import { PostgresUnreachableError, readStoreLineage } from '../../src/bot/internalSetup/utils/dataBackends/postgresBackend';

const CONFIG: ClientConfig = { host: 'db.internal', port: 5432, database: 'smdb', user: 'bot' };
const pgError = (code: string) => Object.assign(new Error(`pg error ${code}`), { code });

beforeEach(() => {
  Object.assign(h, { rows: [], error: null, queries: [], ended: 0 });
});

describe('readStoreLineage', () => {
  it('reads both rows with the one query and ends the client', async () => {
    h.rows = [{ key: 'store_id', value: '"S2"' }, { key: 'store_lineage', value: '["S0","S1"]' }];
    expect(await readStoreLineage(CONFIG)).toEqual({ storeId: 'S2', lineage: ['S0', 'S1'] });
    expect(h.queries).toEqual([LINEAGE_SQL]);
    expect(h.ended).toBe(1);
  });

  it('reads the rows in either order', async () => {
    h.rows = [{ key: 'store_lineage', value: '["S0"]' }, { key: 'store_id', value: '"S2"' }];
    expect(await readStoreLineage(CONFIG)).toEqual({ storeId: 'S2', lineage: ['S0'] });
  });

  it('answers an empty lineage when the store has no lineage row', async () => {
    h.rows = [{ key: 'store_id', value: '"S2"' }];
    expect(await readStoreLineage(CONFIG)).toEqual({ storeId: 'S2', lineage: [] });
  });

  it('answers a null store id for a value that is not JSON or not a string', async () => {
    h.rows = [{ key: 'store_id', value: 'not json' }, { key: 'store_lineage', value: '["S0"]' }];
    expect(await readStoreLineage(CONFIG)).toEqual({ storeId: null, lineage: ['S0'] });
    h.rows = [{ key: 'store_id', value: '42' }];
    expect(await readStoreLineage(CONFIG)).toEqual({ storeId: null, lineage: [] });
  });

  it('ignores a row of another key', async () => {
    h.rows = [{ key: 'other', value: '"X"' }, { key: '', value: '"Y"' }];
    expect(await readStoreLineage(CONFIG)).toEqual({ storeId: null, lineage: [] });
    h.rows = [{ key: 'store_id', value: '"S2"' }, { key: 'other', value: '"X"' }];
    expect(await readStoreLineage(CONFIG)).toEqual({ storeId: 'S2', lineage: [] });
  });

  it('answers no store and an empty lineage when smdb_data.meta does not exist', async () => {
    h.error = pgError('42P01');
    expect(await readStoreLineage(CONFIG)).toEqual({ storeId: null, lineage: [] });
    h.error = pgError('3F000');
    expect(await readStoreLineage(CONFIG)).toEqual({ storeId: null, lineage: [] });
    expect(h.ended).toBe(2);
  });

  it('throws PostgresUnreachableError naming the lineage read for any other error, and still ends the client', async () => {
    const cause = pgError('57P01');
    h.error = cause;
    const error = await readStoreLineage(CONFIG).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(PostgresUnreachableError);
    expect((error as Error).message).toBe('store_lineage read failed');
    expect((error as Error).cause).toBe(cause);
    expect(h.ended).toBe(1);
  });
});
