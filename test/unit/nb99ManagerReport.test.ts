import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB99 test 3: what BotManager says of the bot, over a fake child, the real updateSafety on the test's data folder and a
// fake clock.

const h = vi.hoisted(() => ({ gate: { state: 'clear' } as any }));
vi.mock('child_process', async orig => {
  const actual = await orig<typeof import('child_process')>();
  const { fakeFork } = await import('../helpers/forkMock');
  const fork = vi.fn(() => fakeFork());
  return { ...actual, fork, default: { ...actual, fork } };
});
vi.mock('../../src/webui/backups/restoreState', async orig => ({ ...(await orig<any>()), restoreGate: () => h.gate }));

import { dataPath } from '../../src/utils/dataRoot';
import { crash, forkLogin, forks, forkStage } from '../helpers/forkMock';
import { BotManager } from '../../src/webui/botManager';
import { createUpdateRouter } from '../../src/webui/routes/update';
import { getSafetyManager } from '../../src/utils/updateSafety';

const { useAppRoot } = createRequire(import.meta.url)('../helpers/appRoot.cjs');
const MARKER = dataPath('build-safe-mode.json');
const appRoot = dataPath('app');
let restoreFs: () => void;
let bot: BotManager;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
  Object.assign(forks, { exitCode: 0, holdExit: false, onFork: null });
  forks.children.length = 0;
  forkLogin.on = true;
  forkStage.stages = ['shared', 'guild'];
  h.gate = { state: 'clear' };
  Object.assign(process.env, { DISCORD_TOKEN: 'token', CLIENT_ID: '1', GUILD_ID: '2' });
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  getSafetyManager().clearCrashHistoryAndSafeMode();
  fs.rmSync(MARKER, { force: true });
  fs.rmSync(appRoot, { recursive: true, force: true });
  restoreFs = useAppRoot(appRoot);
  bot = new BotManager();
});
afterEach(() => {
  restoreFs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const child = () => forks.children.at(-1);
const say = (state: string, more: object = {}): void => { child().emit('message', { type: 'discord:state', data: { state, ...more } }); };

async function start(): Promise<void> {
  const pending = bot.start();
  await vi.advanceTimersByTimeAsync(600);
  expect((await pending).success).toBe(true);
}

/** The child says `state` every 5 s for `ms`; every report given meanwhile. */
async function says(state: string, ms: number, more: object = {}): Promise<string[]> {
  const read: string[] = [];
  for (let t = 0; t < ms; t += 5_000) {
    say(state, more);
    read.push(bot.managerReport().state);
    await vi.advanceTimersByTimeAsync(5_000);
    read.push(bot.managerReport().state);
  }
  return read;
}

async function passedOn(more: object = {}): Promise<void> {
  await start();
  await says('online', 60_000, more);
  say('online', more);
  expect(bot.managerReport().state).toBe('online');
}

function crashWith(line: string): void {
  child().stderr.emit('data', Buffer.from(`/app/dist/index.js:12\n    throw new Error()\n    ^\n\n${line}\n    at Object.<anonymous> (/app/dist/index.js:12:5)\n\nNode.js v24.1.0\n`));
  crash(child());
}

function writeApp(files: string[]): void {
  for (const file of files) {
    fs.mkdirSync(path.join(appRoot, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(appRoot, file), 'x');
  }
}

describe('no bot process runs', () => {
  it('is starting before the first start has answered, and between a crash and the automatic start', async () => {
    expect(bot.managerReport()).toEqual({ state: 'starting' });
    await start();
    crashWith('Error: boom');
    expect(bot.managerReport()).toEqual({ state: 'starting' });
  });

  it('three crashes: held, with the count, the window and the last error line', async () => {
    await start();
    for (let i = 0; i < 3; i++) {
      crashWith(`TypeError: boom ${i}`);
      await vi.advanceTimersByTimeAsync(6_000);
    }
    const report = { state: 'held', detail: 'it crashed 3 times in 5 minutes. Last error: TypeError: boom 2' };
    expect(bot.managerReport()).toEqual(report);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(bot.managerReport()).toEqual(report);
  });

  it('five automatic starts used up by slow crashes: held', async () => {
    await start();
    for (let i = 0; i < 6; i++) {
      expect(bot.managerReport().state).toBe('starting');
      await vi.advanceTimersByTimeAsync(200_000);
      crashWith('Error: slow');
      await vi.advanceTimersByTimeAsync(6_000);
    }
    expect(bot.isInSafeMode()).toBe(false);
    expect(bot.managerReport()).toEqual({ state: 'held', detail: '5 automatic starts in a row ended in a crash within 10 minutes. Last error: Error: slow' });
  });

  it('missing credentials: waiting, with what to do', async () => {
    delete process.env.GUILD_ID;
    expect(bot.managerReport()).toEqual({ state: 'waiting', detail: 'GUILD_ID is not set. Press S Stop, then E Env, fill it in, then S Start.' });
    delete process.env.CLIENT_ID;
    delete process.env.DISCORD_TOKEN;
    await bot.start();
    expect(bot.managerReport()).toEqual({
      state: 'waiting', detail: 'DISCORD_TOKEN, CLIENT_ID and GUILD_ID are not set. Press S Stop, then E Env, fill them in, then S Start.',
    });
  });

  describe('60 reports with a /data/.env', () => {
    const file = dataPath('.env');
    const reports = (): string[] => {
      for (let i = 0; i < 60; i++) expect(bot.managerReport()).toEqual({ state: 'starting' });
      return [...vi.mocked(console.log).mock.calls, ...vi.mocked(console.error).mock.calls].map(String).filter(line => line.includes('[EnvLoader]'));
    };
    afterEach(() => {
      fs.rmSync(file, { recursive: true, force: true });
      delete process.env.NB99_PASSWORD;
    });

    it('print no [EnvLoader] line', () => {
      fs.writeFileSync(file, 'NB99_PASSWORD=made-up-value\n');
      expect(reports()).toEqual([]);
    });

    it('that cannot be read print its error once', () => {
      fs.mkdirSync(file);
      expect(reports()).toEqual([expect.stringMatching(/^\[EnvLoader\] Error loading \/data\/\.env:.*EISDIR/)]);
    });
  });

  it('a restore and a data migration keep it stopped: waiting', async () => {
    h.gate = { state: 'running' };
    expect(bot.managerReport()).toEqual({ state: 'waiting', detail: 'A backup restore is running' });
    h.gate = { state: 'clear' };
    bot.takeMigrationLock({ jobId: 'j', to: 'postgres' } as any);
    expect(bot.managerReport()).toEqual({ state: 'waiting', detail: 'A data migration is running' });
  });

  it('a stop from its own console: waiting; a restart from it: starting throughout', async () => {
    await start();
    forks.holdExit = true;
    const restart = bot.restart();
    await vi.advanceTimersByTimeAsync(100);
    const old = child();
    old.exitCode = 0;
    old.emit('exit', 0, null);
    expect(bot.managerReport()).toEqual({ state: 'starting' });
    await vi.advanceTimersByTimeAsync(600);
    await restart;
    expect(child()).not.toBe(old);
    expect(bot.managerReport()).toEqual({ state: 'starting' });
    forks.holdExit = false;
    const stop = bot.shutdown(false);
    await vi.advanceTimersByTimeAsync(100);
    await stop;
    expect(bot.managerReport()).toEqual({ state: 'waiting', detail: 'it was stopped from its own console or from Discord. Press R Restart to start it.' });
  });

  it.each([
    ['a stop from its own console, then a restore\'s: the console', 'stop', 'it was stopped from its own console or from Discord. Press R Restart to start it.'],
    ['a restart, then a restore\'s stop: the restore', 'restart', 'a backup restore stopped it and it was not started again. Press R Restart to start it.'],
  ] as const)('two stops of one process: %s', async (_what, first, detail) => {
    await start();
    forks.holdExit = true;
    const pending = [bot.shutdown(false, first), bot.shutdown(false, 'stop', 'restore')];
    child().exitCode = 0;
    child().emit('exit', 0, null);
    await Promise.all(pending);
    expect(bot.managerReport()).toEqual({ state: 'waiting', detail });
  });

  it.each([
    ['that succeeds', 200, false, 'custom/live.txt'],
    ['that fails', 500, false, 'custom'],
    ['that calls off the automatic start after a crash', 200, true, 'custom/live.txt'],
  ])('a rollback %s: waiting, with the rollback named', async (_what, status, crashed, live) => {
    writeApp([live]);
    const backup = dataPath('backups', 'backup-1');
    fs.mkdirSync(path.join(backup, 'custom'), { recursive: true });
    fs.writeFileSync(path.join(backup, 'metadata.json'), '{"timestamp":1}');
    await start();
    if (crashed) crashWith('Error: boom');
    const report = { state: 'waiting', detail: 'it is stopped for a rollback of its files, and the rollback does not start it again. Once the rollback has ended, press R Restart to start it.' };
    const answer = { status: 200, body: null as any };
    const res = { status: (code: number) => { answer.status = code; return res; }, json: (body: unknown) => { answer.body = body; } };
    const route = (createUpdateRouter(bot).stack as any[]).find(layer => layer.route?.path === '/rollback/:timestamp').route;
    const pending = route.stack[0].handle({ params: { timestamp: '1' } }, res);
    await vi.advanceTimersByTimeAsync(100);
    expect(bot.managerReport()).toEqual(report);
    await vi.advanceTimersByTimeAsync(2_000);
    await pending;
    expect(answer).toMatchObject({ status, body: { success: status === 200 } });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(bot.managerReport()).toEqual(report);
  });

  it('a process that ended by itself with no start due: held', async () => {
    await start();
    crash(child(), 0);
    expect(bot.managerReport()).toEqual({ state: 'held', detail: 'it does not run and no start is due' });
  });
});

describe('a bot process runs', () => {
  it('waiting with the reason while it has not opened its data files; starting before it says anything', async () => {
    forkStage.stages = [];
    await start();
    expect(bot.managerReport()).toEqual({ state: 'starting' });
    const stage = (data: object): void => { child().emit('message', { type: 'data:writer', data }); };
    stage({ stage: 'waiting', cause: 'EROFS' });
    expect(bot.managerReport()).toEqual({ state: 'waiting', detail: 'the data disk does not take writes (EROFS)' });
    stage({ stage: 'waiting', readCause: 'EACCES' });
    expect(bot.managerReport()).toEqual({ state: 'waiting', detail: 'it cannot tell which process holds its data files (EACCES)' });
    stage({ stage: 'waiting', holder: { role: 'import', pid: 7 } });
    expect(bot.managerReport()).toEqual({ state: 'waiting', detail: 'a data bundle import (pid 7) holds its data files' });
    stage({ stage: 'shared' });
    expect(bot.managerReport()).toEqual({ state: 'starting' });
    stage({ stage: 'deposed', holder: { role: 'import', pid: 7 } });
    expect(bot.managerReport()).toEqual({ state: 'waiting', detail: 'another process (a data bundle import, pid 7) took its data files' });
  });

  it('a refused token: waiting while the process stays (Postgres), held once it crashed itself out (files)', async () => {
    await start();
    say('waiting', { detail: 'Discord refused the bot token.' });
    expect(bot.managerReport()).toEqual({ state: 'waiting', detail: 'Discord refused the bot token.' });
    for (let i = 0; i < 3; i++) {
      crashWith('Error [TokenInvalid]: An invalid token was provided.');
      await vi.advanceTimersByTimeAsync(6_000);
    }
    expect(bot.managerReport().detail).toBe('it crashed 3 times in 5 minutes. Last error: Error [TokenInvalid]: An invalid token was provided.');
  });

  it('online is passed on once the process has said it for 60 s without a break', async () => {
    await start();
    const read = await says('online', 60_000);
    expect(new Set(read)).toEqual(new Set(['starting']));
    say('online');
    expect(bot.managerReport()).toEqual({ state: 'online' });
  });

  it('ready, then an exit within 60 s: never online', async () => {
    await start();
    expect(await says('online', 55_000)).not.toContain('online');
    crashWith('Error: boom');
    expect(bot.managerReport().state).toBe('starting');
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await says('online', 30_000)).not.toContain('online');
  });

  it('ready for 2 s and then never again: never online', async () => {
    await start();
    say('online');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await says('starting', 300_000)).not.toContain('online');
  });

  it('a break of its first minute starts the minute again', async () => {
    await start();
    await says('online', 50_000);
    say('starting');
    expect(await says('online', 60_000)).not.toContain('online');
    say('online');
    expect(bot.managerReport().state).toBe('online');
  });

  it('a silence of its first minute: does not answer after 30 s, and the minute starts again', async () => {
    await start();
    await says('online', 50_000);
    await vi.advanceTimersByTimeAsync(24_000);
    expect(bot.managerReport()).toEqual({ state: 'starting' });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(bot.managerReport()).toEqual({ state: 'waiting', detail: 'the bot process does not answer' });
    expect(await says('online', 55_000)).not.toContain('online');
  });

  it('passed on once, a loss of its shards for 20 s reads online throughout, and for 60 s starting', async () => {
    await passedOn({ detail: 'holds no shard' });
    expect(new Set(await says('starting', 20_000))).toEqual(new Set(['online']));
    expect(bot.managerReport()).toEqual({ state: 'online', detail: 'holds no shard' });
    say('online');
    expect(new Set(await says('starting', 55_000))).toEqual(new Set(['online']));
    await says('starting', 5_000);
    expect(bot.managerReport()).toEqual({ state: 'starting' });
    say('online');
    expect(bot.managerReport()).toEqual({ state: 'online' });
  });

  it('starting after waiting, or after a silence, does not read online', async () => {
    await passedOn();
    say('waiting', { detail: 'in maintenance' });
    expect(bot.managerReport()).toEqual({ state: 'waiting', detail: 'in maintenance' });
    say('starting');
    expect(bot.managerReport()).toEqual({ state: 'starting' });
    say('online');
    await vi.advanceTimersByTimeAsync(31_000);
    say('starting');
    expect(bot.managerReport()).toEqual({ state: 'starting' });
  });

  it('a new process starts from nothing, and a message that is no state changes nothing', async () => {
    await passedOn();
    say('fine');
    child().emit('message', { type: 'discord:state' });
    expect(bot.managerReport().state).toBe('online');
    crashWith('Error: boom');
    await vi.advanceTimersByTimeAsync(6_000);
    say('online');
    expect(bot.managerReport()).toEqual({ state: 'starting' });
  });
});

describe('what is left out', () => {
  const LEFT = { leftOut: { modules: ['poll'], partOf: ['quiz'] } };
  const REASON = 'build/bot/modules/poll/index.ts(12,5): error TS2322: no';

  it('names the modules after the state of the shards, and only while online', async () => {
    await passedOn({ detail: 'holds no shard: 2 held by other machines', ...LEFT });
    expect(bot.managerReport()).toEqual({ state: 'online', detail: 'holds no shard: 2 held by other machines. Left out: poll, part of quiz' });
    say('waiting', { detail: 'in maintenance', ...LEFT });
    expect(bot.managerReport()).toEqual({ state: 'waiting', detail: 'in maintenance' });
  });

  it('names the custom files last, with the first error line', async () => {
    fs.writeFileSync(MARKER, JSON.stringify({ reason: REASON }));
    writeApp(['custom/README.md', 'custom-seed/README.md', 'custom/bot/modules/mine/index.ts']);
    await passedOn(LEFT);
    expect(bot.managerReport().detail).toBe(`Left out: poll, part of quiz. The custom files are not applied: ${REASON}`);
  });

  it('says so when the custom files cannot be read', async () => {
    fs.writeFileSync(MARKER, JSON.stringify({ reason: REASON }));
    writeApp(['custom']);
    await passedOn();
    expect(bot.managerReport()).toEqual({ state: 'online', detail: "Can't confirm whether custom files are left out: /app/custom cannot be read (ENOTDIR)" });
  });

  it.each([
    ['only files the seed holds', true, ['custom/README.md', 'custom-seed/README.md']],
    ['only files start.sh never merges', true, ['custom/bot/internalSetup/a.ts']],
    ['only what a cut rollback left', true, ['custom/.a.ts.rollback-new', 'custom/bot/modules/.mine.rollback-old/index.ts']],
    ['an added file and no failed build', false, ['custom/a.ts']],
  ])('does not name the custom files with %s', async (_what, marker, files) => {
    if (marker) fs.writeFileSync(MARKER, JSON.stringify({ reason: REASON }));
    writeApp(files);
    await passedOn();
    expect(bot.managerReport()).toEqual({ state: 'online' });
  });
});
