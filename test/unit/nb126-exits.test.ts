import fs from 'fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NB126: every exit of the web process (the signal handlers of src/webui/index.ts and src/index.ts, the container's
// restart and the server's restart in control.ts) waits for a rollback that began to replace files and for a start of
// the bot; and what POST /api/bot/shutdown answers. The handlers are the ones main() installs, over its BotManager.

const ctl = vi.hoisted(() => ({ order: [] as string[], manager: null as any, handlers: { SIGTERM: [], SIGINT: [] } as Record<string, Array<() => unknown>> }));
const safety = vi.hoisted(() => ({ recordCrash: () => undefined, isInSafeMode: () => false, getStatus: () => ({}), validateHealth: () => () => undefined }));
vi.mock('child_process', async orig => {
  const actual = await orig<typeof import('child_process')>();
  const { fakeFork } = await import('../helpers/forkMock');
  const fork = vi.fn(() => fakeFork());
  return { ...actual, fork, default: { ...actual, fork } };
});
vi.mock('tsconfig-paths', () => ({ register: () => undefined }));
vi.mock('dotenv/config', () => ({}));
vi.mock('../../src/webui/utils/logCapture', () => ({ initLogCapture: () => undefined, getWebuiLogs: () => [], clearWebuiLogs: () => undefined }));
vi.mock('../../src/utils/updateSafety', () => ({ getSafetyManager: () => safety }));
vi.mock('../../src/utils/envLoader', async orig => ({ ...(await orig<any>()), ensureDurableSessionSecret: () => undefined }));
vi.mock('../../src/webui/server', () => {
  const answer404 = (_req: any, res: any) => { res.statusCode = 404; res.end(); };
  return { createNetworkApp: async () => answer404, createSocketApp: () => answer404, createOwnerApi: () => answer404 };
});
vi.mock('../../src/webui/auth/sessionManager', async orig => ({ ...(await orig<any>()), stopSessionStore: () => undefined }));
vi.mock('../../src/webui/backups/scheduler', async orig => ({ ...(await orig<any>()), startScheduler: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/dataManager', async orig => ({
  ...(await orig<any>()),
  drainForExit: async () => { ctl.order.push('drain'); return { left: [] }; },
}));
vi.mock('../../src/webui/botManager', async orig => {
  const real = await orig<typeof import('../../src/webui/botManager')>();
  class KeptBotManager extends real.BotManager {
    constructor(...args: any[]) {
      super(...(args as [boolean?]));
      ctl.manager ??= this;
    }
  }
  return { ...real, BotManager: KeptBotManager };
});

import { BotManager } from '../../src/webui/botManager';
import { createControlRoutes } from '../../src/webui/routes/control';
import { setRollbackRunning } from '../../src/webui/utils/rollbackGate';
import { setSharedWriteGate } from '../../src/bot/internalSetup/utils/dataManager';
import { writerLockPath } from '../../src/bot/internalSetup/utils/writerLock';
import { forkLogin, forks } from '../helpers/forkMock';
import { exitChild, freshWriterLock, quiet, resetForks } from '../helpers/nb10Rig';
import { testSocketPath } from '../helpers/testSocket';
import { HEAVY_TEST_MS } from '../helpers/time.mjs';
import { gate } from './nb10PremiumRig';

const CUT = "[BotManager] Exiting while a rollback of the bot's files is still running, which cuts it: the folders it restores can hold files of both versions. The backup is unchanged; run the rollback again.";
const port = process.env.WEBUI_PORT;
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const child = () => forks.children.at(-1);

function post(manager: BotManager, route: string, body: object): { answer: null | { status: number; body: any }; done: Promise<unknown> } {
  const asked = { answer: null as null | { status: number; body: any }, done: Promise.resolve() as Promise<unknown> };
  let status = 200;
  const res = { status: (code: number) => { status = code; return res; }, json: (value: unknown) => { asked.answer = { status, body: value }; } };
  const layer = (createControlRoutes(manager).stack as any[]).find(l => l.route?.path === route && l.route.methods.post);
  asked.done = Promise.resolve(layer.route.stack[0].handle({ body }, res));
  return asked;
}

const EXITS: Array<[string, () => void]> = [
  ["SIGTERM in src/webui/index.ts", () => { ctl.handlers.SIGTERM[0](); }],
  ["SIGINT in src/webui/index.ts", () => { ctl.handlers.SIGINT[0](); }],
  ["SIGTERM in src/index.ts", () => { ctl.handlers.SIGTERM[1](); }],
  ["SIGINT in src/index.ts", () => { ctl.handlers.SIGINT[1](); }],
  ["the container's restart", () => { post(ctl.manager, '/shutdown', { emergency: true }); }],
  ["the server's restart", () => { post(ctl.manager, '/restart-server', {}); }],
];

function spies(): void {
  quiet();
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  vi.spyOn(process, 'exit').mockImplementation((() => { ctl.order.push('exit'); }) as unknown as typeof process.exit);
}

beforeAll(async () => {
  process.env.WEBUI_PORT = '0';
  process.env.SMDB_SOCKET = testSocketPath('nb126');
  for (const key of ['DISCORD_TOKEN', 'CLIENT_ID', 'GUILD_ID']) delete process.env[key];
  freshWriterLock('webui');
  spies();
  const realOn = process.on.bind(process);
  vi.spyOn(process, 'on').mockImplementation(((event: string, handler: (...a: any[]) => unknown) => {
    if (event !== 'SIGTERM' && event !== 'SIGINT') return realOn(event as any, handler);
    ctl.handlers[event].push(handler as () => unknown);
    return process;
  }) as typeof process.on);
  await import('../../src/index');
  await vi.waitFor(() => expect(ctl.handlers.SIGINT).toHaveLength(2), { timeout: 20_000, interval: 10 });
  await vi.waitFor(() => expect(fs.existsSync(writerLockPath())).toBe(false), { timeout: 20_000, interval: 10 });
  vi.restoreAllMocks();
}, HEAVY_TEST_MS);

beforeEach(() => {
  // One process has one exit; each case here needs its own.
  Object.assign(ctl.manager, { exiting: false, exitStop: null, buildRolledBack: false });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  resetForks();
  freshWriterLock('webui');
  spies();
  ctl.order.length = 0;
});

afterEach(async () => {
  for (const c of forks.children) if (c.exitCode === null) exitChild(c);
  await pass(20_000);
  setRollbackRunning(false);
  ctl.manager.rollbackFiles = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(() => {
  if (port === undefined) delete process.env.WEBUI_PORT;
  else process.env.WEBUI_PORT = port;
  delete process.env.SMDB_SOCKET;
  setSharedWriteGate(null);
  fs.rmSync(writerLockPath(), { force: true });
});

describe.each(EXITS)('%s', (_name, leave) => {
  it('waits for a rollback that replaces files, then goes on', async () => {
    const files = gate();
    const rollback = ctl.manager.runRollback(() => files.promise);
    await pass(100);
    leave();
    await pass(30_000);
    expect(ctl.order).toEqual([]);
    files.open();
    await pass(100);
    expect(ctl.order[0]).toBe('drain');
    expect(await rollback).toEqual({ ran: true, value: undefined });
    expect(console.error).not.toHaveBeenCalledWith(CUT);
  });

  it('during a start of the bot: waits for it to end, then stops the bot and waits for its process', async () => {
    forkLogin.on = false;
    forks.holdExit = true;
    const starting = ctl.manager.start();
    await pass(100);
    leave();
    await pass(1_000);
    expect(child().signals).toEqual([]);
    expect(ctl.order).toEqual([]);
    await pass(6_000);
    expect((await starting).success).toBe(true);
    expect(child().signals).toEqual(['SIGTERM']);
    expect(ctl.order).toEqual([]);
    exitChild(child());
    await pass(100);
    expect(ctl.order[0]).toBe('drain');
  });
});

it('a rollback still running 40 s after the exit began is cut, inside the 60 s docker waits, and the log says so', async () => {
  const files = gate();
  const rollback = ctl.manager.runRollback(() => files.promise);
  await pass(100);
  ctl.handlers.SIGTERM[1]();
  await pass(39_000);
  expect(ctl.order).toEqual([]);
  expect(console.error).not.toHaveBeenCalled();
  await pass(2_000);
  expect(console.error).toHaveBeenCalledWith(CUT);
  expect(ctl.order).toEqual(['drain', 'exit']);
  files.open();
  await rollback;
});

describe('POST /api/bot/shutdown answers what happened', () => {
  const manager = () => new BotManager();
  const stop = async (m: BotManager, ms: number) => {
    const asked = post(m, '/shutdown', {});
    await pass(ms);
    await asked.done;
    return asked.answer;
  };
  const NOT_ENDED = { status: 500, body: { success: false, error: "The bot was told to stop, but its process has not ended. Try again; if the process still does not end, restart the bot's container." } };

  it('the bot was stopped, and then it was not running', async () => {
    const m = manager();
    const starting = m.start();
    await pass(600);
    await starting;
    expect(await stop(m, 100)).toEqual({ status: 200, body: { success: true, message: 'The bot was stopped.' } });
    expect(await stop(m, 100)).toEqual({ status: 200, body: { success: true, message: 'The bot was not running, so there was nothing to stop.' } });
  });

  it('during a start: 409, and the bot goes on starting', async () => {
    forkLogin.on = false;
    const m = manager();
    const starting = m.start();
    await pass(100);
    expect(await stop(m, 100)).toEqual({ status: 409, body: { success: false, error: 'The bot is being started, so nothing was stopped. Try again once that has ended.' } });
    expect(child().signals).toEqual([]);
    await pass(6_000);
    expect((await starting).success).toBe(true);
  });

  it('a process that outlives its kill: 500, asked again too, until it has ended', async () => {
    const m = manager();
    const starting = m.start();
    await pass(600);
    await starting;
    forks.holdExit = true;
    expect(await stop(m, 46_000)).toEqual(NOT_ENDED);
    expect(await stop(m, 100)).toEqual(NOT_ENDED);
    exitChild(child());
    expect(await stop(m, 100)).toMatchObject({ status: 200 });
  });
});
