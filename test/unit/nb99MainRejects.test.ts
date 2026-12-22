import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dataPath } from '../../src/utils/dataRoot';
import { FakeChannel, gatewayAnswer, lineLog, markDone, standbyEnv, standbyStore } from '../helpers/standbyRig';

// NB99 test 7: src/bot/index.ts, whose main() (runBot() in a promoted reshard standby) is a stand-in that rejects, over
// the real stop of dataManager.ts and the real file writes. The stop runs once per module instance, so each test loads
// the entry afresh. The standby promoted before its reshard is done runs standbyMain() over a claims store in memory.

const h = vi.hoisted(() => ({ main: null as null | (() => Promise<void>) }));
vi.mock('tsconfig-paths', () => ({ register: () => undefined }));
vi.mock('dotenv/config', () => ({}));
vi.mock('../../src/bot/internalSetup/clientInitializer', () => ({ main: () => h.main!(), runBot: () => h.main!() }));
vi.mock('../../src/bot/internalSetup/utils/writerLock', async orig => ({
  ...(await orig<any>()),
  configureWriterLock: () => undefined,
  takeWriterLockForBoot: async () => undefined,
  releaseWriterLockAtExit: () => undefined,
}));

const EVENTS = ['SIGTERM', 'SIGINT', 'uncaughtException', 'exit', 'message', 'disconnect'];
const STANDBY = { SMDB_RESHARD_STANDBY: 'a1', SMDB_RESHARD_COUNT: '1' };
const emitter = process as unknown as { listeners(event: string): Function[]; off(event: string, listener: Function): void };
const role = process.env.BOT_PROCESS_ROLE;
const send = process.send;
const boom = new Error('nb99: main rejected');
let before: Record<string, Function[]>;
let exits: Array<{ code: number | undefined; file: string | null }>;
let errors: unknown[][];
let file = '';
let files = 0;

beforeEach(() => {
  vi.resetModules();
  before = Object.fromEntries(EVENTS.map(e => [e, emitter.listeners(e)]));
  file = dataPath('global', `nb99m${++files}`, 'doc.json');
  exits = [];
  errors = [];
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exits.push({ code, file: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null });
  }) as typeof process.exit);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args); });
});

afterEach(() => {
  for (const e of EVENTS) for (const l of emitter.listeners(e)) if (!before[e].includes(l)) emitter.off(e, l);
  vi.restoreAllMocks();
  process.send = send;
  for (const name of Object.keys(STANDBY)) delete process.env[name];
  if (role === undefined) delete process.env.BOT_PROCESS_ROLE;
  else process.env.BOT_PROCESS_ROLE = role;
});

const LINE = '[Main] The bot process stops: its start failed:';

/** The bot process, until its main() or its runBot() was called. */
async function enter(how: 'main' | 'promoted' | 'promoted early'): Promise<void> {
  const start = h.main!;
  let called = false;
  h.main = () => { called = true; return start(); };
  if (how === 'promoted early') {
    const { getIngestService } = await import('../../src/bot/internalSetup/ingest/ingestService');
    getIngestService().start = async () => '';
    getIngestService().close = async () => undefined;
    (await import('../../src/bot/internalSetup/utils/dataManager')).installStopHandler();
    const { standbyMain } = await import('../../src/bot/internalSetup/fleet/standbyBoot');
    const store = standbyStore();
    const channel = new FakeChannel();
    await standbyMain({ env: standbyEnv(), storeFactory: () => store, channel, gateway: async () => gatewayAnswer(900), log: lineLog().log });
    channel.deliver({ type: 'reshard:promoted' });
    expect(called).toBe(false);
    markDone(store);
  } else if (how === 'promoted') {
    Object.assign(process.env, STANDBY);
    process.send = (() => true) as typeof process.send;
    const { getIngestService } = await import('../../src/bot/internalSetup/ingest/ingestService');
    let loggedIn = false;
    getIngestService().start = async () => { loggedIn = true; return ''; };
    getIngestService().close = async () => undefined;
    await import('../../src/bot/index');
    await vi.waitFor(() => expect(loggedIn).toBe(true));
    process.emit('message' as any, { type: 'reshard:promoted' } as any);
  } else {
    await import('../../src/bot/index');
  }
  await vi.waitFor(() => expect(called).toBe(true), { timeout: 5_000 });
}

describe.each([
  ['a main() that rejects', 'main'],
  ['a promoted standby whose runBot() rejects', 'promoted'],
  ['a standby promoted before the reshard is done, whose runBot() rejects', 'promoted early'],
] as const)('%s', (_what, how) => {
  it('ends the process with code 1 after a queued write is stored', async () => {
    const { enqueueWrite } = await import('../../src/bot/internalSetup/utils/dataBackends/fileBackend');
    h.main = async () => {
      enqueueWrite(file, '{"v":1}');
      throw boom;
    };
    await enter(how);
    await vi.waitFor(() => expect(exits).not.toEqual([]));
    expect(exits).toEqual([{ code: 1, file: '{"v":1}' }]);
    expect(errors).toContainEqual([LINE, boom]);
  });

  it('is only logged once a stop has begun, and the stop keeps its exit code', async () => {
    const dm = await import('../../src/bot/internalSetup/utils/dataManager');
    let reject: (error: Error) => void = () => undefined;
    h.main = () => new Promise<void>((_resolve, fail) => { reject = fail; });
    await enter(how);
    let release: () => void = () => undefined;
    dm.addStopStep(() => new Promise<void>(resolve => { release = resolve; }));
    const main = vi.waitFor(() => { reject(boom); expect(errors).toContainEqual(['[Main] The start of the bot process failed during its stop:', boom]); });
    const stopping = dm.beginStop();
    await main;
    expect(errors).not.toContainEqual([LINE, boom]);
    expect(exits).toEqual([]);
    release();
    await stopping;
    expect(exits.map(e => e.code)).toEqual([0]);
  });
});

describe('the exit code of a stop', () => {
  it('is the one of the first beginStop', async () => {
    const dm = await import('../../src/bot/internalSetup/utils/dataManager');
    dm.installStopHandler();
    const first = dm.beginStop(dm.EXIT_DEPOSED);
    void dm.beginStop(1);
    await first;
    expect(exits.map(e => e.code)).toEqual([75]);
  });
});
