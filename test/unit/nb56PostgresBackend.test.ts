import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PostgresBackend } from '../../src/bot/internalSetup/utils/dataBackends/postgresBackend';
import type { DatabaseChooser } from '../../src/bot/internalSetup/utils/dataBackends/postgresBackend';

const A = 'postgres://bot@db1:5432/bot';
const W = 'postgres://bot@db2:5432/bot';
const FAKE_HOST = 'secret-db-host.nb56.invalid';
const CAUSE = { kind: 'replaced', machine: 'node-b', generation: 4 } as const;

const backends: PostgresBackend[] = [];

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
  for (const b of backends.splice(0)) await b.stop().catch(() => undefined);
  vi.restoreAllMocks();
});

function chooserOf(chosen: string | null): DatabaseChooser {
  return {
    chosen: () => chosen,
    awaitChoice: async () => chosen,
    lastPassLogin: () => 'unreachable',
    holdStarted() {},
    confirmNow() {},
    stop() {},
  };
}

function fakePool() {
  const emitter = new EventEmitter();
  const pool = {
    emitter,
    connect: vi.fn(async () => ({ query: async () => ({ rows: [], rowCount: 0 }), release() {}, end: async () => undefined })),
    query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    end: vi.fn(async () => undefined),
    on: (event: string, fn: (...args: unknown[]) => void) => { emitter.on(event, fn); return pool; },
  };
  return pool;
}

type Internals = { pool: unknown; makePool(config: unknown): unknown };
const internals = (b: PostgresBackend) => b as unknown as Internals;

describe('nb56: the guild-data pool idle client error', () => {
  it('logs only strings and never the client the error carries', async () => {
    const backend = new PostgresBackend({ chooser: chooserOf(A) });
    backends.push(backend);
    internals(backend).pool = fakePool();
    const built: Array<ReturnType<typeof fakePool>> = [];
    internals(backend).makePool = () => { const p = fakePool(); built.push(p); return p; };
    backend.latch(CAUSE);
    const steps = { checkTarget: async () => null, claims: async () => true, settleRetires: async () => true, moved: vi.fn() };
    expect(await backend.useDatabase(W, steps)).toBe(true);
    expect(built).toHaveLength(1);
    vi.mocked(console.error).mockClear();

    const error = Object.assign(new Error('terminating connection due to administrator command'), {
      client: { connectionParameters: { host: FAKE_HOST, user: 'bot', database: 'bot', port: 5432 }, host: FAKE_HOST },
    });
    built[0].emitter.emit('error', error);

    const calls = vi.mocked(console.error).mock.calls;
    const idle = calls.filter(c => String(c[0]).includes('Idle client error'));
    expect(idle).toHaveLength(1);
    for (const call of calls) {
      for (const arg of call) {
        expect(typeof arg).toBe('string');
        expect(String(arg)).not.toContain(FAKE_HOST);
      }
    }
  });

  it('names the code of a FATAL 57P01 in the outage line and still never the host', async () => {
    const backend = new PostgresBackend({ chooser: chooserOf(A) });
    backends.push(backend);
    internals(backend).pool = fakePool();
    const built: Array<ReturnType<typeof fakePool>> = [];
    internals(backend).makePool = () => { const p = fakePool(); built.push(p); return p; };
    backend.latch(CAUSE);
    const steps = { checkTarget: async () => null, claims: async () => true, settleRetires: async () => true, moved: vi.fn() };
    expect(await backend.useDatabase(W, steps)).toBe(true);
    vi.mocked(console.error).mockClear();

    const error = Object.assign(new Error('terminating connection due to administrator command'), {
      code: '57P01',
      severity: 'FATAL',
      client: { connectionParameters: { host: FAKE_HOST, user: 'bot', database: 'bot', port: 5432 }, host: FAKE_HOST },
    });
    built[0].emitter.emit('error', error);

    const calls = vi.mocked(console.error).mock.calls;
    const outage = calls.filter(c => String(c[0]).includes('entering outage'));
    expect(outage).toHaveLength(1);
    expect(String(outage[0][1])).toContain('(code 57P01)');
    for (const call of calls) {
      for (const arg of call) {
        expect(typeof arg).toBe('string');
        expect(String(arg)).not.toContain(FAKE_HOST);
      }
    }
  });
});
