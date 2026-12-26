import fs from 'fs';
import path from 'path';
import { inspect } from 'util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A repository's token reaches git by environment only, and no error or log line holds it.

const h = vi.hoisted(() => ({
  calls: [] as { file: string; args: string[]; opts: any }[],
  shell: [] as string[],
  fail: null as ((args: string[]) => any) | null,
  hang: false,
  noFiles: false,
}));

vi.mock('child_process', async orig => {
  const real = await orig<any>();
  const answer = (args: string[], line: string) => {
    const error = h.fail?.(args);
    if (error) throw Object.assign(new Error(`Command failed: ${line}\n${error.stderr ?? ''}`), { ...error, stderr: Buffer.from(error.stderr ?? '') });
    return Buffer.from('');
  };
  const execFileSync = (file: string, args: string[], opts: any) => {
    h.calls.push({ file, args, opts });
    return answer(args, [file, ...args].join(' '));
  };
  const execSync = (cmd: string) => {
    h.shell.push(cmd);
    return answer(cmd.split(' ').slice(1), cmd);
  };
  const { asSpawn } = await import('../helpers/gitMock');
  const spawn = (file: string, args: string[], opts: any) => {
    h.calls.push({ file, args, opts });
    const { EventEmitter } = require('events');
    if (h.noFiles) {
      // What node's spawn answers for EMFILE and ENFILE: no pid, stdout or stderr, and the error in the next tick.
      const child = Object.assign(new EventEmitter(), { stdout: undefined, stderr: undefined, kill: () => false });
      process.nextTick(() => child.emit('error', Object.assign(new Error('spawn git EMFILE'), { code: 'EMFILE' })));
      return child;
    }
    if (h.hang) {
      const { PassThrough } = require('stream');
      return Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
    }
    return asSpawn(() => {
      const out = answer(args, [file, ...args].join(' '));
      if (args[0] === 'clone') require('fs').mkdirSync(args[args.length - 1], { recursive: true });
      if (args[0] === 'rev-parse') throw new Error('this git has no commit');
      return out;
    }, real.spawn)(file, args, opts);
  };
  return { ...real, execFileSync, execSync, spawn, default: { ...real, execFileSync, execSync, spawn } };
});

import { AppStoreManager, validateRepoUrl } from '../../src/bot/internalSetup/utils/appStoreManager';
import { dataPath } from '../../src/utils/dataRoot';

const TOKEN = 'github_pat_SECRET/value+1';
const BASIC = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
const URL_ = 'https://github.com/owner/private-modules';
const FORMS = [TOKEN, encodeURIComponent(TOKEN), BASIC];
const cache = (id: string) => dataPath('global', 'appstore', 'cache', id);
const repoOf = (token: string | null = TOKEN) => ({ id: 'r1', name: 'Private', url: URL_, branch: 'main', githubToken: token, enabled: true, lastRefreshed: null });
const clean = (text: string) => { for (const form of FORMS) expect(text).not.toContain(form); };
let printed: string[];

beforeEach(() => {
  h.calls = [];
  h.shell = [];
  h.fail = null;
  h.hang = false;
  h.noFiles = false;
  printed = [];
  fs.rmSync(dataPath('global', 'appstore'), { recursive: true, force: true });
  for (const m of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { printed.push(a.map(x => (typeof x === 'string' ? x : inspect(x, { depth: 5 }))).join(' ')); });
  }
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function onlyByEnv(token = BASIC): void {
  expect(h.shell).toEqual([]);
  expect(h.calls.length).toBeGreaterThan(0);
  for (const c of h.calls) {
    expect(c.file).toBe('git');
    clean(c.args.join(' '));
    expect(c.opts.shell).toBeFalsy();
    expect(c.opts.env.GIT_CONFIG_COUNT).toBe('1');
    expect(c.opts.env.GIT_CONFIG_KEY_0).toBe('http.https://github.com/.extraHeader');
    expect(c.opts.env.GIT_CONFIG_VALUE_0).toBe(`Authorization: Basic ${token}`);
  }
}

describe('a private repository', () => {
  it('is cloned with its token in the environment only', async () => {
    const m = new AppStoreManager();
    const repo = m.addRepository('Private', URL_, 'main', TOKEN);
    await m.refreshRepository(repo.id);
    onlyByEnv();
    expect(h.calls.map(c => c.args[0])).toEqual(['clone', 'rev-parse']);
    expect(h.calls[0].args).toContain(URL_);
  });

  it('has an old clone\'s address replaced by the one without a token before the fetch', async () => {
    const m = new AppStoreManager();
    const repo = m.addRepository('Private', URL_, 'main', TOKEN);
    fs.mkdirSync(path.join(cache(repo.id), '.git'), { recursive: true });
    await m.refreshRepository(repo.id);
    onlyByEnv();
    const ref = h.calls[3].args[2];
    expect(ref).toMatch(/^refs\/smdb\/\d+-\d+$/);
    expect(h.calls.map(c => c.args)).toEqual([
      ['remote', 'set-url', 'origin', URL_],
      ['fetch', '--no-tags', '--no-write-fetch-head', URL_, `+main:${ref}`],
      ['rev-parse', `${ref}^{commit}`],
      ['update-ref', '-d', ref],
      ['reset', '--hard', '0'.repeat(40)],
    ]);
  });

  function withOldClone() {
    const m = new AppStoreManager();
    const repo = m.addRepository('Private', URL_, 'main', TOKEN);
    fs.mkdirSync(path.join(cache(repo.id), '.git'), { recursive: true });
    const order: string[] = [];
    const found = { manifest: { name: 'demo-nb101' }, repoPath: cache(repo.id) };
    vi.spyOn(m as any, 'scanForModules').mockImplementation(() => { order.push(`scan after ${h.calls.length} git calls`); return [found]; });
    return { repo, order, found, check: () => (m as any).withAwaited(async (awaited: unknown) => (m as any).installChecks('demo-nb101', repo.id, awaited)) };
  }

  it('has an old clone\'s address replaced before an install reads the clone', async () => {
    const { repo, order, found, check } = withOldClone();
    expect(await check()).toBe(found);
    onlyByEnv();
    expect(h.calls.map(c => c.args)).toEqual([['remote', 'set-url', 'origin', URL_]]);
    expect(h.calls[0].opts.cwd).toBe(cache(repo.id));
    expect(order).toEqual(['scan after 1 git calls']);
  });

  it('is still installed from the clone when its address cannot be replaced, and the log holds no credential', async () => {
    const { found, check } = withOldClone();
    h.fail = args => (args[0] === 'remote' ? { status: 128, stderr: `fatal: https://x-access-token:${TOKEN}@github.com/ ${encodeURIComponent(TOKEN)} ${BASIC} locked` } : null);
    expect(await check()).toBe(found);
    expect(printed.join('\n')).toContain('git remote failed: fatal: ');
    clean(printed.join('\n'));
  });

  it('gives a failed clone\'s cause with no credential in the error or the log', async () => {
    const m = new AppStoreManager();
    const repo = m.addRepository('Private', URL_, 'main', TOKEN);
    h.fail = () => ({ status: 128, stderr: `Cloning into 'x'...\nfatal: unable to access 'https://x-access-token:${TOKEN}@github.com/owner/private-modules/': ${encodeURIComponent(TOKEN)} ${BASIC} refused` });
    const error: any = await m.refreshRepository(repo.id).then(() => null, e => e);
    expect(error.message).toContain('git clone failed: fatal: unable to access');
    clean(inspect(error, { depth: 5, showHidden: true }));
    clean(printed.join('\n'));
  });

  it('says that git did not answer in time', async () => {
    const m = new AppStoreManager();
    const repo = m.addRepository('Private', URL_, 'main', TOKEN);
    h.hang = true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const refresh = m.refreshRepository(repo.id).then(() => null, e => e);
    await vi.waitUntil(() => { vi.advanceTimersByTime(0); return h.calls.length > 0; });
    let error: any = 'open';
    void refresh.then(e => { error = e; });
    await vi.advanceTimersByTimeAsync(44_000);
    expect(error).toBe('open');
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await refresh).message).toBe('git clone failed: no answer within 45 s');
  });

  it('says that git could not be started for want of open files, and no timer of it is left', async () => {
    const m = new AppStoreManager();
    const repo = m.addRepository('Private', URL_, 'main', TOKEN);
    h.noFiles = true;
    const exits = process.listenerCount('exit');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await expect(m.refreshRepository(repo.id)).rejects.toThrow('git clone failed: spawn git EMFILE');
    expect(vi.getTimerCount()).toBe(0);
    expect(process.listenerCount('exit')).toBe(exits);
  });

  it('gives git no header when it has no token', async () => {
    await new AppStoreManager().testRepoAccess(repoOf(null));
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].opts.env.GIT_CONFIG_VALUE_0).toBeUndefined();
  });
});

describe('the access test', () => {
  it('asks for the branch', async () => {
    expect(await new AppStoreManager().testRepoAccess(repoOf())).toEqual({ ok: true });
    onlyByEnv();
    expect(h.calls[0].args).toEqual(['ls-remote', '--exit-code', URL_, 'refs/heads/main']);
  });

  it('refuses a branch the repository does not have', async () => {
    h.fail = () => ({ status: 2 });
    expect(await new AppStoreManager().testRepoAccess({ ...repoOf(), branch: 'mian' }))
      .toEqual({ ok: false, error: 'The repository has no branch named "mian": check the branch name' });
  });

  it('answers any other failure without the credential', async () => {
    h.fail = () => ({ status: 128, stderr: `fatal: https://${TOKEN}@github.com/ broke` });
    const answer = await new AppStoreManager().testRepoAccess(repoOf());
    expect(answer.ok).toBe(false);
    expect(answer.error).toContain('broke');
    clean(JSON.stringify(answer) + printed.join('\n'));
  });

  it('refuses an address that holds a token before git runs or anything is logged', async () => {
    const url = `https://${encodeURIComponent(TOKEN)}@github.com/owner/private-modules`;
    const answer = await new AppStoreManager().testRepoAccess({ ...repoOf(null), url });
    expect(answer.error).toBe('The repository address must not hold a user name or token: give the token in its own field');
    expect(h.calls).toEqual([]);
    clean(JSON.stringify(answer) + printed.join('\n'));
    expect(validateRepoUrl(url).valid).toBe(false);
  });
});
