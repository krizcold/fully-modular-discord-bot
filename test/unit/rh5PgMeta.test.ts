import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClientConfig } from 'pg';

const made: ClientConfig[] = [];
const STORED = '"store-7"';
let stored = STORED;

vi.mock('../../src/bot/internalSetup/utils/pgClient', async importOriginal => {
  const real = await importOriginal<typeof import('../../src/bot/internalSetup/utils/pgClient')>();
  return {
    ...real,
    shortLivedClient: (config: ClientConfig) => {
      made.push(config);
      return {
        connect: async () => undefined,
        query: async (text: string) => {
          if (/pg_is_in_recovery/.test(text)) return { rows: [{ in_recovery: false }], rowCount: 1 };
          if (/key = 'store_id'/.test(text)) return { rows: [{ value: stored }],rowCount: 1 };
          return { rows: [], rowCount: 0 };
        },
        end: async () => undefined,
        on() {},
      };
    },
  };
});

import { readStoreId } from '../../src/bot/internalSetup/utils/dataBackends/postgresBackend';
import { DAMAGED, expectNodeQuotesToken, tokenPieces } from '../helpers/damagedJson';

beforeEach(() => {
  made.length = 0;
  stored = STORED;
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('readStoreId', () => {
  it('reads the store id from the database it was given, with a bounded connect and statement time', async () => {
    await expect(readStoreId({ host: 'db.internal', port: 5433, database: 'smdb', user: 'bot' })).resolves.toBe('store-7');
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ host: 'db.internal', port: 5433, database: 'smdb', user: 'bot', keepAlive: true });
    expect(made[0].connectionTimeoutMillis).toBeGreaterThan(0);
    expect(made[0].statement_timeout).toBeGreaterThan(0);
  });

  it('NB172: a row damaged right after a token: the error says it is not valid JSON and holds no piece of the token', async () => {
    expectNodeQuotesToken();
    stored = DAMAGED;
    const error = await readStoreId({ host: 'db.internal' }).then(() => null, (e: Error) => e);
    expect(error?.message).toBe('its store_id row cannot be read (it is not valid JSON)');
    expect(tokenPieces(`${error?.message} ${error?.stack}`)).toEqual([]);
  });
});
