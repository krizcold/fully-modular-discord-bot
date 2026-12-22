import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB99 test 1: the 60 s timer that ends safe mode belongs to one bot process. BotManager over a fake child, the real
// updateSafety on the test's data folder, fake timers and clock.

vi.mock('child_process', async orig => {
  const actual = await orig<typeof import('child_process')>();
  const { fakeFork } = await import('../helpers/forkMock');
  const fork = vi.fn(() => fakeFork());
  return { ...actual, fork, default: { ...actual, fork } };
});

import { dataPath } from '../../src/utils/dataRoot';
import { crash, forkLogin, forks, forkStage } from '../helpers/forkMock';
import { BotManager } from '../../src/webui/botManager';
import { getSafetyManager } from '../../src/utils/updateSafety';

const FILE = dataPath('update-safety.json');
const stableAt = (): number | null => getSafetyManager().getStatus().lastSuccessfulStart;
let before: number | null = null;
const savedSafeMode = (): boolean => JSON.parse(fs.readFileSync(FILE, 'utf8')).safeMode;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  forks.children.length = 0;
  forks.exitCode = 0;
  forks.holdExit = false;
  forks.onFork = null;
  forkLogin.on = true;
  forkStage.stages = ['shared', 'guild'];
  process.env.DISCORD_TOKEN = 'token';
  process.env.CLIENT_ID = '1';
  process.env.GUILD_ID = '2';
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  getSafetyManager().clearCrashHistoryAndSafeMode();
  before = stableAt();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(FILE, { force: true });
  fs.rmSync(dataPath('crash-logs'), { recursive: true, force: true });
});

async function started(bot: BotManager): Promise<void> {
  const pending = bot.start();
  await vi.advanceTimersByTimeAsync(600);
  expect((await pending).success).toBe(true);
}

/** Three crashes a few seconds apart, the second and third of a process the manager started by itself. */
async function crashThrice(bot: BotManager): Promise<void> {
  await started(bot);
  for (let i = 0; i < 2; i++) {
    crash(forks.children[i]);
    await vi.advanceTimersByTimeAsync(5_700);
  }
  expect(forks.children).toHaveLength(3);
  crash(forks.children[2]);
  expect(bot.isInSafeMode()).toBe(true);
}

describe('the 60 s timer of a bot process', () => {
  it('three crashes inside 60 s: safe mode is still on after the 60 s of each process', async () => {
    const bot = new BotManager();
    await crashThrice(bot);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(bot.isInSafeMode()).toBe(true);
    expect(savedSafeMode()).toBe(true);
    expect(stableAt()).toBe(before);
  });

  it('a process that lives 60 s ends safe mode, after a start by hand', async () => {
    for (let i = 0; i < 3; i++) getSafetyManager().recordCrash(1, null);
    const bot = new BotManager(true);
    await started(bot);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(bot.isInSafeMode()).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(bot.isInSafeMode()).toBe(false);
    expect(savedSafeMode()).toBe(false);
  });

  it('counts from the moment the process opened its data files, once', async () => {
    const validate = vi.spyOn(getSafetyManager(), 'validateHealth');
    forkStage.stages = [];
    const bot = new BotManager();
    const pending = bot.start();
    await vi.advanceTimersByTimeAsync(6_000);
    await pending;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(validate).not.toHaveBeenCalled();
    const child = forks.children[0];
    for (const stage of ['shared', 'shared', 'guild']) child.emit('message', { type: 'data:writer', data: { stage } });
    expect(validate).toHaveBeenCalledTimes(1);
    expect(validate).toHaveBeenCalledWith(60_000, expect.any(Function));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(stableAt()).toBe(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(stableAt()).toBe(Date.now());
  });

  it('a process that outlives its kill does not count as stable once it is given up', async () => {
    const bot = new BotManager();
    await started(bot);
    forks.holdExit = true;
    const stopping = bot.shutdown(false);
    await vi.advanceTimersByTimeAsync(55_000);
    await stopping;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stableAt()).toBe(before);
  });
});
