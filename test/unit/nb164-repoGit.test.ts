import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// How an awaited git is started, ended and answered; the processes are stand-ins.

const h = vi.hoisted(() => ({ started: [] as { file: string; args: string[]; opts: any; child: any }[] }));

vi.mock('child_process', async orig => ({
  ...(await orig<object>()),
  spawn: (file: string, args: string[], opts: any) => {
    const child = Object.assign(new EventEmitter(), { pid: 4000 + h.started.length, stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => true) });
    h.started.push({ file, args, opts, child });
    return child;
  },
}));

import { repoGitAwaited, RepoGitError } from '../../src/bot/internalSetup/utils/repoGit';

const REPO = { url: 'https://github.com/owner/modules' };
const KEPT = 64 * 1024;
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const on = (value: 'win32' | 'linux') => Object.defineProperty(process, 'platform', { ...platform, value });
const turn = () => new Promise(resolve => setImmediate(resolve));
let killed: ReturnType<typeof vi.fn>;
let listeners: unknown[];

beforeEach(() => {
  h.started = [];
  killed = vi.fn(() => true);
  vi.spyOn(process, 'kill').mockImplementation(killed as never);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  listeners = process.listeners('exit');
  on('linux');
});
afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Starts one git; `ended` holds its answer or its error once there is one. */
function run(timeout = 10_000) {
  const ended: { out?: string; error?: RepoGitError } = {};
  void repoGitAwaited(REPO, ['fetch'], { timeout }).then(out => { ended.out = out; }, error => { ended.error = error; });
  return ended;
}
async function close(n: number, status: number | null, text: { out?: string; err?: string } = {}, signal: string | null = null): Promise<void> {
  const { child } = h.started[n];
  child.stdout.end(text.out ?? '');
  child.stderr.end(text.err ?? '');
  await turn();
  child.emit('close', status, signal);
  await turn();
}
const exitListeners = () => process.listeners('exit').filter(listener => !listeners.includes(listener));

describe('a git that failed', () => {
  it('is told by the lines it wrote, without the blank ones', async () => {
    const ended = run();
    await close(0, 128, { err: 'error: first\n   \nfatal: second\n\n' });
    expect(ended.error).toBeInstanceOf(RepoGitError);
    expect(ended.error).toMatchObject({ message: 'git fetch failed: error: first\nfatal: second', status: 128 });
  });

  it('is told by its status when it wrote nothing', async () => {
    const ended = run();
    await close(0, 3);
    expect(ended.error).toMatchObject({ message: 'git fetch failed: git ended with status 3', status: 3 });
  });

  it('is told by the signal that ended it, with no status', async () => {
    const ended = run();
    await close(0, null, {}, 'SIGKILL');
    expect(ended.error!.message).toBe('git fetch failed: git was ended by SIGKILL');
    expect(ended.error!.status).toBeNull();
  });

  it('is not tried again for a cause other than a lock', async () => {
    const ended = run();
    await close(0, 128, { err: 'fatal: no such branch\n' });
    expect(ended.error?.message).toBe('git fetch failed: fatal: no such branch');
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.started).toHaveLength(1);
  });
});

describe('a git that meets another one\'s lock', () => {
  const CONFIG = 'error: could not lock config file .git/config: File exists\n';

  it('on the config is tried again a quarter of a second later', async () => {
    const ended = run();
    await close(0, 255, { err: CONFIG });
    expect(ended).toEqual({});
    await vi.advanceTimersByTimeAsync(250);
    expect(h.started).toHaveLength(2);
    await close(1, 0, { out: 'done' });
    expect(ended).toEqual({ out: 'done' });
  });

  it('is not tried again when the next try would start at the limit, and the lock is told', async () => {
    const ended = run(1000);
    for (let n = 0; n < 4; n++) {
      expect(h.started).toHaveLength(n + 1);
      expect(ended).toEqual({});
      await close(n, 255, { err: CONFIG });
      if (n < 3) await vi.advanceTimersByTimeAsync(250);
    }
    expect(ended.error?.message).toBe('git fetch failed: error: could not lock config file .git/config: File exists');
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.started).toHaveLength(4);
  });
});

describe('the output of a git', () => {
  async function kept(out: string): Promise<string | undefined> {
    const ended = run();
    await close(0, 0, { out });
    return ended.out;
  }

  it('is answered whole up to 64 KB', async () => {
    const out = `first\n${'x'.repeat(KEPT - 6)}`;
    expect(await kept(out) === out).toBe(true);
  });

  it('over 64 KB is cut to its last whole lines', async () => {
    const line = `${'a'.repeat(99)}\n`;
    const out = await kept(line.repeat(1000));
    expect(out?.length).toBe(65_500);
    expect(out === line.repeat(655)).toBe(true);
  });

  it('over 64 KB keeps every line after a cut that falls on a line\'s end', async () => {
    const rest = 'b'.repeat(KEPT - 1);
    expect(await kept(`head\n${rest}`) === rest).toBe(true);
  });

  it('that is one line over 64 KB is dropped', async () => {
    expect((await kept('c'.repeat(KEPT + 1)))?.slice(0, 40)).toBe('');
  });
});

describe('the process of a git', () => {
  it.each([['linux', true], ['win32', false]] as const)('on %s has no input and no window, and its own group only where a group can be ended', async (os, detached) => {
    on(os);
    run();
    expect(h.started[0].opts).toMatchObject({ stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached });
    await close(0, 0);
  });

  it('that ends after its limit is told to end once, and its number is not killed later', async () => {
    const ended = run();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(killed.mock.calls).toEqual([[-4000, 'SIGTERM']]);
    await close(0, null, {}, 'SIGTERM');
    expect(ended.error?.message).toBe('git fetch failed: no answer within 10 s');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(killed.mock.calls).toEqual([[-4000, 'SIGTERM']]);
  });

  it('that does not end is killed 5 seconds after its limit, and the caller is answered then', async () => {
    const ended = run();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(ended).toEqual({});
    await vi.advanceTimersByTimeAsync(1);
    expect(killed.mock.calls).toEqual([[-4000, 'SIGTERM'], [-4000, 'SIGKILL']]);
    expect(ended.error?.message).toBe('git fetch failed: no answer within 10 s');
  });

  it('is ended by itself when its group cannot be', async () => {
    killed.mockImplementation(() => { throw new Error('ESRCH'); });
    run();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.started[0].child.kill.mock.calls).toEqual([['SIGTERM']]);
    await close(0, null, {}, 'SIGTERM');
  });

  it('is ended on Windows with the processes it started, without a window, and by itself when taskkill cannot start', async () => {
    on('win32');
    run();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(killed).not.toHaveBeenCalled();
    expect(h.started).toHaveLength(2);
    expect(h.started[1]).toMatchObject({ file: 'taskkill', args: ['/pid', '4000', '/T', '/F'], opts: { stdio: 'ignore', windowsHide: true } });
    const { child } = h.started[0];
    expect(child.kill).not.toHaveBeenCalled();
    h.started[1].child.emit('error', new Error('ENOENT'));
    expect(child.kill).toHaveBeenCalledTimes(1);
    await close(0, null, {}, 'SIGTERM');
  });

  it('is ended when the bot exits while it runs, and only then', async () => {
    run();
    const [onExit] = exitListeners();
    expect(onExit).toBeTypeOf('function');
    run();
    expect(exitListeners()).toEqual([onExit]);
    await close(0, 0);
    expect(exitListeners()).toEqual([onExit]);
    (onExit as () => void)();
    expect(killed.mock.calls).toEqual([[-4001, 'SIGTERM']]);
    await close(1, 0);
    expect(exitListeners()).toEqual([]);
  });
});
