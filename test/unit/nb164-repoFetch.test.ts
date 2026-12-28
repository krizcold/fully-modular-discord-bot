import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What a fetch of a module repository leaves on the disk and in the log; git itself is answered here.

const h = vi.hoisted(() => ({
  calls: [] as { token: string | null; args: string[] }[],
  answer: (async () => '') as (args: string[]) => Promise<string>,
}));

vi.mock('../../src/bot/internalSetup/utils/repoGit', async orig => ({
  ...(await orig<object>()),
  repoGitAwaited: (repo: { githubToken?: string | null }, args: string[]) => {
    h.calls.push({ token: repo.githubToken ?? null, args });
    return h.answer(args);
  },
}));

import { realSeams } from '../../src/bot/internalSetup/utils/processLock';
import { dropLeftGitLocks, fetchRepo, forgetFolder, holdFolder, leftFolders, type RepoSource } from '../../src/bot/internalSetup/utils/repoFetch';
import { dataPath } from '../../src/utils/dataRoot';

const ROOT = dataPath('nb164-cache');
const CLONE = path.join(ROOT, 'store');
const NOW = 1_800_000_000_000;
const LIVE_PID = 987_654;
const source = (change: Partial<RepoSource> = {}): RepoSource => ({ id: 'store', url: 'https://github.com/owner/modules', branch: 'main', githubToken: null, ...change });
const fetched = () => h.calls.filter(call => call.args[0] === 'fetch');
const refOf = (args: string[]) => args.at(-1)!.split(':').at(-1)!;
const commitOf = (got: unknown) => (got as { commit: string }).commit;
let errors: unknown[][];
let warnings: unknown[][];

beforeEach(() => {
  h.calls = [];
  h.answer = async () => '';
  errors = [];
  warnings = [];
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errors.push(a); });
  vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => { warnings.push(a); });
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(ROOT, { recursive: true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

/** Every clone makes its folder, as git does. */
function gitClones(): void {
  h.answer = async args => {
    if (args[0] === 'clone') fs.mkdirSync(path.join(args.at(-1)!, '.git'), { recursive: true });
    return args[0] === 'rev-parse' ? 'c1\n' : '';
  };
}

/** The clock stands at NOW; the file's or folder's last change was `ms` before it. */
function madeBefore(file: string, ms: number): void {
  fs.utimesSync(file, new Date(NOW - ms), new Date(NOW - ms));
}

describe('the folders that a process left behind', () => {
  it('are none where there is no cache folder yet', () => {
    expect(leftFolders(path.join(ROOT, 'missing'), 'clone')).toEqual([]);
  });

  it('do not include one this process is filling until it lets go of it', () => {
    const dir = holdFolder(ROOT, 'clone');
    fs.mkdirSync(dir);
    expect(leftFolders(ROOT, 'clone')).toEqual([]);
    forgetFolder(dir);
    expect(leftFolders(ROOT, 'clone')).toEqual([dir]);
  });

  it('do not include a repository\'s own clone or a folder of the other kind', () => {
    vi.spyOn(realSeams, 'alive').mockReturnValue(false);
    const left = path.join(ROOT, `.clone-${LIVE_PID}-1`);
    for (const dir of [CLONE, left, path.join(ROOT, `.copy-${LIVE_PID}-1`)]) fs.mkdirSync(dir);
    expect(leftFolders(ROOT, 'clone')).toEqual([left]);
  });

  it('include one of a live process only when it is older than 10 minutes', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    vi.spyOn(realSeams, 'alive').mockReturnValue(true);
    const atLimit = path.join(ROOT, `.clone-${LIVE_PID}-1`);
    const older = path.join(ROOT, `.clone-${LIVE_PID}-2`);
    for (const dir of [atLimit, older]) fs.mkdirSync(dir);
    madeBefore(atLimit, 600_000);
    madeBefore(older, 601_000);
    expect(leftFolders(ROOT, 'clone')).toEqual([older]);
  });

  it('do not include one that its live process removes during the look', () => {
    const dir = path.join(ROOT, `.clone-${LIVE_PID}-1`);
    fs.mkdirSync(dir);
    vi.spyOn(realSeams, 'alive').mockImplementation(() => { fs.rmSync(dir, { recursive: true }); return true; });
    expect(leftFolders(ROOT, 'clone')).toEqual([]);
  });
});

describe('a new clone that is not used', () => {
  it('stays until the last of its callers is done with it', async () => {
    gitClones();
    const [one, two] = await Promise.all([fetchRepo(source(), CLONE, 1000), fetchRepo(source(), CLONE, 1000)]);
    expect(two.cloneDir).toBe(one.cloneDir);
    await one.release();
    expect(fs.existsSync(one.cloneDir!)).toBe(true);
    await two.release();
    expect(fs.existsSync(one.cloneDir!)).toBe(false);
    expect(errors).toEqual([]);
  });

  it('of which git made no folder leaves no line in the log', async () => {
    h.answer = async () => { throw new Error('refused'); };
    const result = await fetchRepo(source(), CLONE, 1000);
    expect(result.got).toEqual({ error: new Error('refused') });
    await result.release();
    expect(errors).toEqual([]);
  });

  it('and cannot be deleted is named in the log and tried again at the next first download', async () => {
    gitClones();
    const result = await fetchRepo(source(), CLONE, 1000);
    const busy = Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
    vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(busy);
    await result.release();
    expect(errors).toEqual([[`[AppStoreManager] Could not delete the unused clone at ${result.cloneDir}; the next first download of a repository tries again:`, busy]]);
    expect(fs.existsSync(result.cloneDir!)).toBe(true);
    const next = await fetchRepo(source(), CLONE, 1000);
    expect(fs.existsSync(result.cloneDir!)).toBe(false);
    await next.release();
  });
});

describe('a fetch into the clone that is there', () => {
  beforeEach(() => fs.mkdirSync(path.join(CLONE, '.git'), { recursive: true }));

  it('has a ref of its own, also when a folder is named between two of them', async () => {
    const one = fetchRepo(source(), CLONE, 1000);
    forgetFolder(holdFolder(ROOT, 'copy'));
    const two = fetchRepo(source({ branch: 'next' }), CLONE, 1000);
    await Promise.all([one, two]);
    const refs = fetched().map(call => refOf(call.args));
    expect(refs).toHaveLength(2);
    expect(refs[0]).not.toBe(refs[1]);
  });

  it('is not shared with a fetch of another repository at the same time', async () => {
    const other = path.join(ROOT, 'other');
    fs.mkdirSync(path.join(other, '.git'), { recursive: true });
    const commits = new Map<string, string>();
    h.answer = async args => {
      if (args[0] === 'fetch') commits.set(refOf(args), args.at(-2)!);
      return args[0] === 'rev-parse' ? `commit of ${commits.get(args[1].replace('^{commit}', ''))}\n` : '';
    };
    const [one, two] = await Promise.all([
      fetchRepo(source({ url: 'https://github.com/owner/one' }), CLONE, 1000),
      fetchRepo(source({ id: 'other', url: 'https://github.com/owner/two' }), other, 1000),
    ]);
    expect(commitOf(one.got)).toBe('commit of https://github.com/owner/one');
    expect(commitOf(two.got)).toBe('commit of https://github.com/owner/two');
  });

  it('is not shared with one that has another token', async () => {
    await Promise.all([fetchRepo(source({ githubToken: 'old' }), CLONE, 1000), fetchRepo(source({ githubToken: 'new' }), CLONE, 1000)]);
    expect(fetched().map(call => call.token)).toEqual(['old', 'new']);
  });

  it('whose ref cannot be deleted still brings its commit, and the log names the ref', async () => {
    const locked = new Error('locked');
    h.answer = async args => {
      if (args[0] === 'update-ref') throw locked;
      return args[0] === 'rev-parse' ? 'c2\n' : '';
    };
    const result = await fetchRepo(source(), CLONE, 1000);
    expect(result.got).toEqual({ commit: 'c2' });
    expect(warnings).toEqual([[`[AppStoreManager] Could not delete ${refOf(fetched()[0].args)} in the local copy of repository store:`, locked]]);
  });
});

it('of the files in a clone only the lock files a killed git left on its index and refs for over a minute are deleted', () => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  const git = path.join(CLONE, '.git');
  const put = (name: string, age: number) => {
    const file = path.join(git, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    madeBefore(file, age);
  };
  const left = ['index.lock', 'refs/packed.lock', 'refs/heads/main.lock', 'refs/remotes/origin/main.lock'];
  const kept = ['HEAD', 'gc.pid.lock', 'objects/pack/pack.lock', 'refs/heads/main'];
  for (const name of [...left, ...kept]) put(name, 300_000);
  put('config.lock', 60_000);
  dropLeftGitLocks(CLONE);
  const there = (name: string) => fs.existsSync(path.join(git, name));
  expect(left.filter(there)).toEqual([]);
  expect([...kept, 'config.lock'].filter(name => !there(name))).toEqual([]);
});
