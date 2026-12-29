import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComponentType } from 'discord.js';

// NB150: the process answers presses while git waits for the network, and what a fetch brought is used only for the
// repository it was fetched for. The git on the PATH is slowGit.ts's; the repositories are local.

const h = vi.hoisted(() => ({ stamps: [] as unknown[][], reloads: [] as string[][], snapshots: [] as string[] }));

vi.mock('../../src/utils/autoSnapshot', () => ({ takeAutoSnapshot: (operation: string) => { h.snapshots.push(operation); } }));
vi.mock('../../src/bot/internalSetup/utils/pathHelpers', async orig => {
  const real = await orig<any>();
  const root = process.env.DATA_DIR as string;
  return {
    ...real,
    getModulesDir: () => path.join(root, 'dist', 'bot', 'modules'),
    getSourceModulesDir: () => path.join(root, 'appstore-modules'),
    getBuildModulesDir: () => path.join(root, 'build-modules'),
    getModulesDevDir: () => path.join(root, 'modulesDev'),
  };
});
vi.mock('../../src/bot/internalSetup/utils/moduleReloader', () => ({
  reloadModules: async (_client: unknown, modules: string[]) => {
    h.reloads.push([...modules]);
    return { success: true, reloaded: [...modules], failed: [], totalDuration: 1 };
  },
}));
vi.mock('../../src/bot/internalSetup/utils/panel/persistentPanelStorage', async orig => ({
  ...(await orig<object>()),
  updatePersistentPanelState: async (...args: unknown[]) => { h.stamps.push(args); return true; },
}));
vi.mock('../../src/bot/internalSetup/utils/panel/persistentPanelResponse', async orig => ({
  ...(await orig<object>()),
  updatePanelDynamic: async () => true,
}));

import { dataPath } from '../../src/utils/dataRoot';
import { AppStoreManager, getAppStoreManager } from '../../src/bot/internalSetup/utils/appStoreManager';
import { repoGitAwaited } from '../../src/bot/internalSetup/utils/repoGit';
import updateManagerPanel from '../../src/bot/internalSetup/panels/updateManager';
import buttonEvent from '../../src/bot/internalSetup/events/interactionCreate/buttonHandler';
import { registerPanelButtonHandler } from '../../src/bot/internalSetup/utils/panel/panelButtonHandler';
import { rawButton, rig, textOf } from '../helpers/gateRig';
import { SlowGit, type LocalRepo } from '../helpers/slowGit';
import { HEAVY_TEST_MS } from '../helpers/time.mjs';

vi.setConfig({ testTimeout: HEAVY_TEST_MS });

const STORE = dataPath('global', 'appstore');
const CACHE = path.join(STORE, 'cache');
const LOCK = path.join(CACHE, '.store.lock');
const SOURCE = dataPath('appstore-modules');
const REPO_ID = 'official-modules';
const CLONE = path.join(CACHE, REPO_ID);
const URL_A = 'https://github.com/krizcold/discord-bot-modules';
const TOKEN = 'github_pat_SECRET+value1';

let git: SlowGit;
let origin: LocalRepo;
let errors: string[];
let round = 0;
const root = dataPath('nb150-git');

beforeAll(() => { git = new SlowGit(root); });
afterAll(() => { git.restore(); });
beforeEach(() => {
  errors = [];
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errors.push(a.map(String).join(' ')); });
  for (const dir of [STORE, SOURCE, dataPath('build-modules'), dataPath('dist')]) fs.rmSync(dir, { recursive: true, force: true });
  h.stamps = [];
  h.reloads = [];
  h.snapshots = [];
  git.delay({});
  git.forget();
  round += 1;
  origin = git.repo(`${URL_A}-${round}`);
  origin.commit({ alpha: '1.0.0', beta: '1.0.0' });
  fs.mkdirSync(STORE, { recursive: true });
  fs.writeFileSync(path.join(STORE, 'repos.json'), JSON.stringify({
    repositories: [{ id: REPO_ID, name: 'Store', url: `${URL_A}-${round}`, branch: 'main', githubToken: null, enabled: true, lastRefreshed: null }],
  }));
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const head = () => git.run(CLONE, 'rev-parse', 'HEAD');
const started = (verb: string, count = 1) => vi.waitUntil(() => git.calls(verb).length >= count);
const versions = (modules: { manifest: { name: string; version: string } }[]) => Object.fromEntries(modules.map(m => [m.manifest.name, m.manifest.version]));
const endedPid = () => spawnSync(process.execPath, ['-e', ''], { env: { ...process.env, NODE_OPTIONS: '' } }).pid;
const clones = () => fs.readdirSync(CACHE).filter(name => name.startsWith('.clone-'));
const listed = () => JSON.parse(fs.readFileSync(path.join(STORE, 'installed.json'), 'utf8')).modules;

/** A timer that ticks every 50 ms; longest answers the longest wait between two ticks from `from` to `to`. */
function ticker() {
  const ticks = [Date.now()];
  const timer = setInterval(() => ticks.push(Date.now()), 50);
  return {
    stop: () => clearInterval(timer),
    longest: (from: number, to: number) => {
      const inside = [from, ...ticks.filter(t => t > from && t < to), to];
      return Math.max(...inside.slice(1).map((t, i) => t - inside[i]));
    },
  };
}
/** The longest wait while each network git ran; a git's first moments, before it logs, are the caller's start of it. */
function longestDuring(ticks: ReturnType<typeof ticker>, verb: string): number {
  const ends = git.calls(verb, 'end');
  const starts = git.calls(verb);
  expect(starts.length).toBeGreaterThan(0);
  expect(ends).toHaveLength(starts.length);
  return Math.max(...starts.map((s, i) => ticks.longest(s.at, ends[i].at)));
}

describe('the bot answers while modules are fetched', () => {
  function pressRig() {
    const r = rig();
    const client = r.client as any;
    client.buttonHandlers = new Map();
    registerPanelButtonHandler(client, async (context: any, buttonId: string) => (
      context.panelId === 'update_manager' ? updateManagerPanel.handleButton!({ ...context, client }, buttonId) : { content: 'Other view' } as never
    ), new Map());
    let id = 0;
    const press = async (customId: string) => {
      const raw = { ...rawButton(`nb150-${++id}`), data: { custom_id: customId, component_type: ComponentType.Button } };
      const at = Date.now();
      const { error } = await r.emit(raw, i => buttonEvent(client, i));
      expect(error).toBeUndefined();
      return Date.now() - at;
    };
    return { ...r, press };
  }

  it('Update Modules is answered at once with the working view, and another press during each fetch within a second', async () => {
    const m = getAppStoreManager();
    await m.installModule('alpha', REPO_ID);
    await m.installModule('beta', REPO_ID);
    origin.commit({ alpha: '2.0.0', beta: '2.0.0' });
    git.forget();
    git.delay({ fetch: 4000 });
    const { press, wire } = pressRig();
    const ticks = ticker();

    expect(await press('panel_update_manager_btn_update_modules')).toBeLessThan(1000);
    expect(JSON.stringify(wire)).toContain('Updating modules via hot-reload...');
    for (const fetches of [1, 2]) {
      await started('fetch', fetches);
      expect(await press('panel_other_btn_go')).toBeLessThan(1000);
      expect(git.calls('fetch', 'end')).toHaveLength(fetches - 1);
    }
    expect(wire.map(textOf).filter(t => t === 'Other view')).toHaveLength(2);
    await vi.waitUntil(() => h.stamps.length > 0, { timeout: HEAVY_TEST_MS });
    ticks.stop();
    expect(longestDuring(ticks, 'fetch')).toBeLessThan(500);
    expect(h.stamps[0][1]).toBe('modules_updated');
    expect(h.reloads).toEqual([['alpha', 'beta']]);
    expect(listed()).toMatchObject({ alpha: { version: '2.0.0', commitHash: head() }, beta: { version: '2.0.0' } });
  });

  it('an update of several modules lets the process go between two modules', async () => {
    const m = new AppStoreManager();
    await m.installModule('alpha', REPO_ID);
    await m.installModule('beta', REPO_ID);
    origin.commit({ alpha: '2.0.0', beta: '2.0.0' });
    const order: string[] = [];
    vi.spyOn(m, 'updateModule').mockImplementation(async name => {
      order.push(name);
      setImmediate(() => order.push(`turn after ${name}`));
      return { success: true, newVersion: '2.0.0' };
    });
    await m.updateAllModules();
    expect(order).toEqual(['alpha', 'turn after alpha', 'beta', 'turn after beta']);
  });

  it('a first clone and the access test of a repository hold nothing up either', async () => {
    git.delay({ clone: 4000, 'ls-remote': 4000 });
    const m = new AppStoreManager();
    const ticks = ticker();
    const [modules, access] = await Promise.all([m.refreshRepository(REPO_ID), m.testRepoAccess(m.getRepository(REPO_ID)!)]);
    ticks.stop();
    expect(versions(modules)).toEqual({ alpha: '1.0.0', beta: '1.0.0' });
    expect(access).toEqual({ ok: true });
    expect(longestDuring(ticks, 'clone')).toBeLessThan(500);
    expect(longestDuring(ticks, 'ls-remote')).toBeLessThan(500);
  });
});

describe('two refreshes at once', () => {
  it('share one clone, then one fetch, and both have the modules', async () => {
    git.delay({ clone: 1000, fetch: 1000 });
    const m = new AppStoreManager();
    const other = new AppStoreManager();
    const both = async () => (await Promise.all([m.refreshRepository(REPO_ID), other.refreshRepository(REPO_ID)])).map(versions);
    expect(await both()).toEqual([{ alpha: '1.0.0', beta: '1.0.0' }, { alpha: '1.0.0', beta: '1.0.0' }]);
    expect(git.calls('clone')).toHaveLength(1);
    expect(git.calls('fetch')).toHaveLength(0);
    expect(clones()).toEqual([]);
    const commit = origin.commit({ alpha: '1.1.0' });
    expect(await both()).toEqual([{ alpha: '1.1.0' }, { alpha: '1.1.0' }]);
    expect(git.calls('fetch')).toHaveLength(1);
    expect(head()).toBe(commit);
  });

  it('a clone the other process put in place first stays, and is brought to the commit', async () => {
    const m = new AppStoreManager();
    git.delay({ clone: 1500 });
    const refresh = m.refreshRepository(REPO_ID);
    await started('clone');
    git.run(CACHE, 'clone', '-q', '--depth', '1', '--branch', 'main', `${URL_A}-${round}`, CLONE);
    fs.writeFileSync(path.join(CLONE, '.git', 'placed-by-the-other'), '');
    expect(versions(await refresh)).toEqual({ alpha: '1.0.0', beta: '1.0.0' });
    expect(fs.existsSync(path.join(CLONE, '.git', 'placed-by-the-other'))).toBe(true);
    expect(clones()).toEqual([]);
  });

  it('a fetch of the other process at the same time does not change which commit is used', async () => {
    const m = new AppStoreManager();
    await m.refreshRepository(REPO_ID);
    const commit = origin.commit({ alpha: '1.1.0' });
    origin.commit({ alpha: '9.0.0' }, 'next');
    git.delay({ 'rev-parse': 1000 });
    const refresh = m.refreshRepository(REPO_ID);
    await started('rev-parse', 2);
    git.run(CLONE, 'fetch', '-q', `${URL_A}-${round}`, 'next');
    expect(versions(await refresh)).toEqual({ alpha: '1.1.0' });
    expect(head()).toBe(commit);
  });
});

describe('a fetch that fails or is cut', () => {
  it('ends at its limit with the text of before, its git ended and the cache as it was', async () => {
    const m = new AppStoreManager();
    await m.refreshRepository(REPO_ID);
    const before = head();
    origin.commit({ alpha: '1.1.0' });
    git.delay({ fetch: 600_000 });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const refresh = m.refreshRepository(REPO_ID).then(() => null, e => e);
    while (git.calls('fetch').length === 0) await new Promise(resolve => setImmediate(resolve));
    vi.advanceTimersByTime(45_000);
    expect((await refresh).message).toBe('git fetch failed: no answer within 45 s');
    vi.useRealTimers();
    const [{ pid }] = git.calls('fetch');
    await vi.waitUntil(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, { timeout: 15_000, interval: 100 });
    expect(head()).toBe(before);
    expect(versions(m.getCachedModules())).toEqual({ alpha: '1.0.0', beta: '1.0.0' });
    git.delay({});
    expect(versions(await m.refreshRepository(REPO_ID))).toEqual({ alpha: '1.1.0' });
  });

  it('the half clone of a process that ended is removed at the next try, and a live one\'s stays', async () => {
    const half = path.join(CACHE, `.clone-${endedPid()}-1`);
    const live = path.join(CACHE, `.clone-${process.ppid}-1`);
    const earlier = path.join(CACHE, `.clone-${process.pid}-0`);
    for (const dir of [half, live, earlier]) fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    expect(versions(await new AppStoreManager().refreshRepository(REPO_ID))).toEqual({ alpha: '1.0.0', beta: '1.0.0' });
    expect(clones()).toEqual([path.basename(live)]);
  });

  it('a half clone with the very name the next clone would take, left by an earlier process with this pid, does not stop it', async () => {
    const m = new AppStoreManager();
    await m.refreshRepository(REPO_ID);
    const [, pid, last] = /^\.clone-(\d+)-(\d+)$/.exec(path.basename(git.calls('clone')[0].args.at(-1)!))!;
    expect(Number(pid)).toBe(process.pid);
    fs.rmSync(CLONE, { recursive: true, force: true });
    const left = path.join(CACHE, `.clone-${pid}-${Number(last) + 1}`);
    fs.mkdirSync(path.join(left, '.git'), { recursive: true });
    fs.writeFileSync(path.join(left, '.git', 'half'), 'half');
    expect(versions(await m.refreshRepository(REPO_ID))).toEqual({ alpha: '1.0.0', beta: '1.0.0' });
    expect(clones()).toEqual([]);
  });

  it('a repository whose branch field names a tag is refreshed like its first clone', async () => {
    const m = new AppStoreManager();
    const commit = origin.commit({ alpha: '1.1.0' });
    git.run(origin.dir, 'tag', '-a', '-m', 'release', 'v1.1');
    origin.commit({ alpha: '9.0.0' });
    m.updateRepository(REPO_ID, { branch: 'v1.1' });
    for (const verb of ['clone', 'fetch']) {
      expect(versions(await m.refreshRepository(REPO_ID))).toEqual({ alpha: '1.1.0' });
      expect(git.calls(verb)).toHaveLength(1);
      expect(head()).toBe(commit);
    }
  });

  it('a clone that ends at its limit leaves no folder', async () => {
    const m = new AppStoreManager();
    git.delay({ clone: 600_000 });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const refresh = m.refreshRepository(REPO_ID).then(() => null, e => e);
    while (git.calls('clone').length === 0 || clones().length === 0) await new Promise(resolve => setImmediate(resolve));
    vi.advanceTimersByTime(45_000);
    expect((await refresh).message).toBe('git clone failed: no answer within 45 s');
    expect(clones()).toEqual([]);
    expect(fs.existsSync(CLONE)).toBe(false);
  });

  it('the lock file of a git that was killed is removed once no git can hold it', async () => {
    const m = new AppStoreManager();
    await m.refreshRepository(REPO_ID);
    origin.commit({ alpha: '1.1.0' });
    const lock = path.join(CLONE, '.git', 'index.lock');
    fs.writeFileSync(lock, '');
    await expect(m.refreshRepository(REPO_ID)).rejects.toThrow('git reset failed: ');
    const old = new Date(Date.now() - 5 * 60_000);
    fs.utimesSync(lock, old, old);
    expect(versions(await m.refreshRepository(REPO_ID))).toEqual({ alpha: '1.1.0' });
  });

  it('a git that meets the lock file of another waits for it within its limit', async () => {
    await new AppStoreManager().refreshRepository(REPO_ID);
    const lock = path.join(CLONE, '.git', 'refs', 'heads', 'kept.lock');
    const write = (timeout: number) => repoGitAwaited({ url: `${URL_A}-${round}` }, ['update-ref', 'refs/heads/kept', 'HEAD'], { cwd: CLONE, timeout });
    fs.writeFileSync(lock, '');
    await expect(write(1500)).rejects.toThrow('git update-ref failed: ');
    const tries = git.calls('update-ref').length;
    const written = write(30_000);
    await started('update-ref', tries + 2);
    fs.rmSync(lock);
    await written;
    expect(git.run(CLONE, 'rev-parse', 'refs/heads/kept')).toBe(head());
  });
});

describe('a clone that is damaged on disk', () => {
  const MENDED = `[AppStoreManager] The local copy of repository ${REPO_ID} was damaged and was downloaded again.`;
  const mended = () => vi.mocked(console.warn).mock.calls.filter(call => call[0] === MENDED).length;
  const id = () => fs.statSync(CLONE, { bigint: true }).ino;
  const empty = (...name: string[]) => {
    const file = path.join(CLONE, '.git', ...name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
  };
  const emptyObject = (sha: string) => empty('objects', sha.slice(0, 2), sha.slice(2));
  const objectOf = (name: string) => git.run(origin.dir, 'rev-parse', name);
  const inPlace = () => JSON.parse(fs.readFileSync(path.join(SOURCE, 'alpha', 'module.json'), 'utf8')).version;

  /** A clone at 1.0.0 with alpha installed, and a newer commit in the repository. */
  async function older() {
    const m = new AppStoreManager();
    await m.installModule('alpha', REPO_ID);
    const commit = origin.commit({ alpha: '2.0.0' });
    git.forget();
    return { m, commit };
  }

  it.each([
    ['file of the new commit', 'fetch', () => emptyObject(objectOf('main'))],
    ['file of one of its files', 'reset', () => emptyObject(objectOf('main:Modules/alpha/index.ts'))],
    ['branch file', 'fetch', () => empty('refs', 'heads', 'main')],
    ['index', 'fetch', () => empty('index')],
    ['config', 'remote', () => empty('config')],
  ])('by an empty %s is downloaded again by the update that meets it, where git %s fails', async (_what, verb, damage) => {
    const { m, commit } = await older();
    damage();
    expect(await m.updateModule('alpha')).toEqual({ success: true, newVersion: '2.0.0' });
    expect(git.calls().map(call => call.verb).filter((_v, i, all) => all[i + 1] === 'config')).toEqual([verb]);
    expect(git.calls('clone')).toHaveLength(1);
    expect(inPlace()).toBe('2.0.0');
    expect(listed().alpha).toMatchObject({ version: '2.0.0', commitHash: commit });
    expect(head()).toBe(commit);
    git.run(CLONE, 'fsck');
    expect(clones()).toEqual([]);
    expect(mended()).toBe(1);
    expect(errors).toEqual([]);
  });

  it('by an empty HEAD is downloaded again, and a repository around it is not touched', async () => {
    const { m, commit } = await older();
    git.run(STORE, 'init', '-q');
    fs.writeFileSync(path.join(STORE, 'mine.txt'), 'committed');
    git.run(STORE, 'add', 'mine.txt');
    git.run(STORE, 'commit', '-q', '-m', 'mine');
    git.run(STORE, 'remote', 'add', 'origin', 'https://example.com/mine');
    fs.writeFileSync(path.join(STORE, 'mine.txt'), 'changed');
    const outer = git.run(STORE, 'rev-parse', 'HEAD');
    empty('HEAD');
    expect(versions(await m.refreshRepository(REPO_ID))).toEqual({ alpha: '2.0.0' });
    expect(head()).toBe(commit);
    expect(mended()).toBe(1);
    expect(git.run(STORE, 'rev-parse', 'HEAD')).toBe(outer);
    expect(git.run(STORE, 'for-each-ref', 'refs/smdb')).toBe('');
    expect(git.run(STORE, 'remote', 'get-url', 'origin')).toBe('https://example.com/mine');
    expect(fs.readFileSync(path.join(STORE, 'mine.txt'), 'utf8')).toBe('changed');
  });

  it('without its pack gets the modules too', async () => {
    const { m, commit } = await older();
    const packs = path.join(CLONE, '.git', 'objects', 'pack');
    for (const name of fs.readdirSync(packs).filter(n => n.endsWith('.pack'))) fs.rmSync(path.join(packs, name), { force: true });
    expect(versions(await m.refreshRepository(REPO_ID))).toEqual({ alpha: '2.0.0' });
    expect(head()).toBe(commit);
    expect(clones()).toEqual([]);
  });

  it('stays when it cannot be downloaded again, and the answer says both', async () => {
    const { m } = await older();
    emptyObject(objectOf('main'));
    const was = id();
    fs.rmSync(origin.dir, { recursive: true, force: true });
    const answer = await m.updateModule('alpha');
    expect(answer.success).toBe(false);
    expect(answer.error).toMatch(new RegExp(`^The local copy of repository ${REPO_ID} is damaged, and it could not be downloaded again: git clone failed: fatal: `));
    expect(id()).toBe(was);
    expect(versions(m.getCachedModules())).toEqual({ alpha: '1.0.0', beta: '1.0.0' });
    expect(inPlace()).toBe('1.0.0');
    expect(listed().alpha.version).toBe('1.0.0');
    expect(clones()).toEqual([]);
    expect(mended()).toBe(0);
  });

  it('is back in its place when the new one cannot be put there', async () => {
    const { m } = await older();
    emptyObject(objectOf('main'));
    const was = id();
    const real = fs.renameSync;
    let moves = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.resolve(String(to)) === path.resolve(CLONE) && ++moves === 1) throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' });
      real(from, to);
    });
    await expect(m.refreshRepository(REPO_ID)).rejects.toThrow('EIO: i/o error, rename');
    expect(id()).toBe(was);
    expect(clones()).toEqual([]);
    expect(mended()).toBe(0);
    expect(versions(await m.refreshRepository(REPO_ID))).toEqual({ alpha: '2.0.0' });
  });

  it('is replaced once for two callers, and the process answers while it is checked', async () => {
    const { m, commit } = await older();
    emptyObject(objectOf('main'));
    git.delay({ fsck: 1000, clone: 1000 });
    const ticks = ticker();
    const both = await Promise.all([m.refreshRepository(REPO_ID), new AppStoreManager().refreshRepository(REPO_ID)]);
    ticks.stop();
    expect(both.map(versions)).toEqual([{ alpha: '2.0.0' }, { alpha: '2.0.0' }]);
    expect(longestDuring(ticks, 'fsck')).toBeLessThan(500);
    expect(git.calls('clone')).toHaveLength(1);
    expect(mended()).toBe(1);
    expect(head()).toBe(commit);
    expect(clones()).toEqual([]);
  });

  it('and that the other process replaced first is not replaced again', async () => {
    const { m, commit } = await older();
    emptyObject(objectOf('main'));
    git.delay({ clone: 1500 });
    const refresh = m.refreshRepository(REPO_ID);
    await started('clone');
    fs.renameSync(CLONE, dataPath(`nb153-old-${round}`));
    git.run(CACHE, 'clone', '-q', '--depth', '1', '--branch', 'main', `${URL_A}-${round}`, CLONE);
    const theirs = id();
    expect(versions(await refresh)).toEqual({ alpha: '2.0.0' });
    expect(id()).toBe(theirs);
    expect(head()).toBe(commit);
    expect(clones()).toEqual([]);
    expect(mended()).toBe(0);
    fs.rmSync(dataPath(`nb153-old-${round}`), { recursive: true, force: true });
  });

  it.each([
    ['fetch', 'main'],
    ['reset', 'main:Modules/alpha/index.ts'],
  ])('and that the other process replaced between the failed git %s and the check: the new one is fetched into', async (verb, damaged) => {
    const { m, commit } = await older();
    emptyObject(objectOf(damaged));
    const old = dataPath(`nb153-old-${round}`);
    const real = fs.statSync;
    let theirs: bigint | null = null;
    let swapping = false;
    vi.spyOn(fs, 'statSync').mockImplementation(((file: fs.PathLike, options?: any) => {
      if (!swapping && path.resolve(String(file)) === path.resolve(CLONE) && git.calls(verb).length > 0 && !fs.existsSync(LOCK)) {
        swapping = true;
        fs.renameSync(CLONE, old);
        git.run(CACHE, 'clone', '-q', '--depth', '1', '--branch', 'main', `${URL_A}-${round}`, CLONE);
        theirs = real(CLONE, { bigint: true }).ino;
      }
      return real(file, options);
    }) as typeof fs.statSync);
    expect(versions(await m.refreshRepository(REPO_ID))).toEqual({ alpha: '2.0.0' });
    expect(theirs).not.toBeNull();
    expect(id()).toBe(theirs);
    expect(head()).toBe(commit);
    expect(git.calls('fetch')).toHaveLength(2);
    expect(git.calls('clone')).toHaveLength(0);
    expect(mended()).toBe(0);
    expect(clones()).toEqual([]);
    fs.rmSync(old, { recursive: true, force: true });
  });

  it('is not called damaged when the check is cut:the first failure is told', async () => {
    const { m } = await older();
    emptyObject(objectOf('main'));
    const was = id();
    git.delay({ fsck: 600_000 });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const refresh = m.refreshRepository(REPO_ID).then(() => null, e => e);
    while (git.calls('fsck').length === 0) await new Promise(resolve => setImmediate(resolve));
    vi.advanceTimersByTime(45_000);
    expect((await refresh).message).toMatch(/^git fetch failed: /);
    expect(git.calls('clone')).toHaveLength(0);
    expect(id()).toBe(was);
  });

  const cloneHere = (dir: string) => {
    git.run(CACHE, 'clone', '-q', '--depth', '1', '--branch', 'main', `${URL_A}-${round}`, dir);
    return dir;
  };
  const sideDir = (name: string) => dataPath(`nb155-${name}-${round}`);
  /** Puts the next of these clones in the clone's place, as the other process does, at the first look for it once `due` answers true. */
  function replaceWhen(due: () => boolean, next: string[]): { placed: bigint[] } {
    const real = fs.existsSync;
    const placed: bigint[] = [];
    let busy = false;
    vi.spyOn(fs, 'existsSync').mockImplementation(file => {
      if (!busy && placed.length < next.length && path.resolve(String(file)) === path.join(path.resolve(CLONE), '.git')) {
        busy = true;
        if (due()) {
          fs.renameSync(CLONE, sideDir(`old${placed.length}`));
          fs.renameSync(next[placed.length], CLONE);
          placed.push(id());
        }
        busy = false;
      }
      return real(file);
    });
    return { placed };
  }
  const fetchEnded = (count: number) => git.calls('update-ref', 'end').length >= count;
  const dropSides = () => {
    for (const name of fs.readdirSync(dataPath()).filter(n => n.startsWith('nb155-'))) fs.rmSync(dataPath(name), { recursive: true, force: true });
  };

  describe('and met by an install', () => {
    const beta = () => JSON.parse(fs.readFileSync(path.join(SOURCE, 'beta', 'module.json'), 'utf8')).version;
    const ADDRESS = `[AppStoreManager] Could not reset the address in the local copy of repository ${REPO_ID}; the next refresh or install tries again:`;

    /** A clone at 1.0.0 with alpha installed, whose files of beta are not the commit's, and beta 2.0.0 in the repository. */
    async function spoiled() {
      const { m } = await older();
      const commit = origin.commit({ alpha: '2.0.0', beta: '2.0.0' });
      fs.writeFileSync(path.join(CLONE, 'Modules', 'beta', 'index.ts'), '');
      return { m, commit };
    }

    it.each(['config', 'HEAD'])('by an empty %s is downloaded again before the module is copied', async file => {
      const { m, commit } = await spoiled();
      empty(file);
      expect(await m.installModule('beta', REPO_ID)).toBe(true);
      expect(beta()).toBe('2.0.0');
      expect(fs.readFileSync(path.join(SOURCE, 'beta', 'index.ts'), 'utf8').trim()).toBe("export const version = '2.0.0';");
      expect(listed().beta).toMatchObject({ version: '2.0.0', commitHash: commit });
      expect(head()).toBe(commit);
      expect(git.calls('clone')).toHaveLength(1);
      expect(mended()).toBe(1);
      expect(errors).toEqual([]);
      expect(clones()).toEqual([]);
    });

    it.each([
      ['whose address cannot be reset', 'beta', () => empty('config')],
      ['whose fetch for a module it does not have fails', 'gamma', () => empty('index')],
    ])('%s installs nothing when it cannot be downloaded again, and the answer says both', async (_what, name, damage) => {
      const { m } = await spoiled();
      damage();
      const was = id();
      const before = listed();
      fs.rmSync(origin.dir, { recursive: true, force: true });
      await expect(m.installModule(name, REPO_ID)).rejects.toThrow(new RegExp(`^The local copy of repository ${REPO_ID} is damaged, and it could not be downloaded again: git clone failed: fatal: `));
      expect(fs.readdirSync(SOURCE)).toEqual(['alpha']);
      expect(listed()).toEqual(before);
      expect(h.snapshots).toEqual(['install alpha']);
      expect(id()).toBe(was);
      expect(clones()).toEqual([]);
      expect(mended()).toBe(0);
    });

    it('is not damaged when only its config is locked: the module is installed from it, with one line in the log', async () => {
      const { m } = await older();
      const was = id();
      const commit = head();
      fs.writeFileSync(path.join(CLONE, '.git', 'config.lock'), '');
      expect(await m.installModule('beta', REPO_ID)).toBe(true);
      expect(beta()).toBe('1.0.0');
      expect(listed().beta).toMatchObject({ version: '1.0.0', commitHash: commit });
      expect(git.calls('fsck')).toHaveLength(1);
      expect([...git.calls('clone'), ...git.calls('fetch')]).toEqual([]);
      expect(id()).toBe(was);
      expect(errors).toHaveLength(1);
      expect(errors[0].startsWith(`${ADDRESS} RepoGitError: git remote failed: `)).toBe(true);
    });

    describe('is not damaged, its config was locked, and the module is only in the newer commit:', () => {
      async function locked(minutesOld: number) {
        const { m } = await older();
        const was = id();
        const commit = origin.commit({ alpha: '2.0.0', gamma: '1.0.0', delta: '1.0.0' });
        const lock = path.join(CLONE, '.git', 'config.lock');
        fs.writeFileSync(lock, '');
        const at = new Date(Date.now() - minutesOld * 60_000);
        fs.utimesSync(lock, at, at);
        return { m, was, commit, lock };
      }
      const fetchedOnce = (was: bigint, commit: string) => {
        expect(git.calls('fsck')).toHaveLength(1);
        expect(git.calls('fetch')).toHaveLength(1);
        expect(git.calls('clone')).toHaveLength(0);
        expect(id()).toBe(was);
        expect(head()).toBe(commit);
        expect(errors.filter(line => !line.startsWith(ADDRESS))).toEqual([]);
      };

      it('a lock that a killed git left is removed, and the module is installed after one fetch', async () => {
        const { m, was, commit } = await locked(5);
        expect(await m.installModule('gamma', REPO_ID)).toBe(true);
        expect(listed().gamma).toMatchObject({ version: '1.0.0', commitHash: commit });
        fetchedOnce(was, commit);
        expect(errors).toHaveLength(1);
      });

      it('a lock that is gone after the check does not stop the fetch', async () => {
        const { m, was, commit, lock } = await locked(0);
        git.delay({ fsck: 1000 });
        const install = m.installModule('gamma', REPO_ID);
        await started('fsck');
        fs.rmSync(lock);
        expect(await install).toBe(true);
        expect(listed().gamma).toMatchObject({ version: '1.0.0', commitHash: commit });
        fetchedOnce(was, commit);
      });

      it('two installs that share the check are both made', async () => {
        const { m, was, commit } = await locked(5);
        git.delay({ fsck: 3000, fetch: 1000 });
        const both = [m.installModule('gamma', REPO_ID), new AppStoreManager().installModule('delta', REPO_ID)];
        expect(await Promise.all(both)).toEqual([true, true]);
        expect(listed()).toMatchObject({ gamma: { commitHash: commit }, delta: { commitHash: commit } });
        expect(git.calls('fsck')).toHaveLength(1);
        expect(git.calls('clone')).toHaveLength(0);
        expect(id()).toBe(was);
      });

      it('a lock that stays is met by the fetch too, and nothing is installed', async () => {
        const { m, was } = await locked(0);
        await expect(m.installModule('gamma', REPO_ID)).rejects.toThrow(/^Repository Store could not be read, so nothing is known about module gamma and it was not installed: git remote failed: .*config/);
        expect(git.calls('fetch')).toHaveLength(0);
        expect(git.calls('clone')).toHaveLength(0);
        expect(fs.readdirSync(SOURCE)).toEqual(['alpha']);
        expect(id()).toBe(was);
      });
    });

    it('is not downloaded again when the other process replaced it before the check', async () => {
      const { m } = await spoiled();
      const other = replaceWhen(() => git.calls('remote', 'end').length > 0, [cloneHere(sideDir('whole'))]);
      empty('config');
      expect(await m.installModule('beta', REPO_ID)).toBe(true);
      expect(beta()).toBe('2.0.0');
      expect([id()]).toEqual(other.placed);
      expect(git.calls('clone')).toHaveLength(0);
      expect(mended()).toBe(0);
      expect(errors).toEqual([]);
      dropSides();
    });

    it('is downloaded again when the one the other process put there before the check is damaged too', async () => {
      const { m, commit } = await spoiled();
      const theirs = cloneHere(sideDir('damaged'));
      const file = objectOf('main:Modules/beta/index.ts');
      for (const name of fs.readdirSync(path.join(theirs, '.git', 'objects', 'pack'))) fs.rmSync(path.join(theirs, '.git', 'objects', 'pack', name), { force: true });
      fs.cpSync(path.join(origin.dir, '.git', 'objects'), path.join(theirs, '.git', 'objects'), { recursive: true });
      fs.rmSync(path.join(theirs, '.git', 'objects', file.slice(0, 2), file.slice(2)), { force: true });
      fs.writeFileSync(path.join(theirs, '.git', 'objects', file.slice(0, 2), file.slice(2)), '');
      fs.writeFileSync(path.join(theirs, 'Modules', 'beta', 'index.ts'), '');
      const other = replaceWhen(() => git.calls('remote', 'end').length > 0, [theirs]);
      empty('config');
      expect(await m.installModule('beta', REPO_ID)).toBe(true);
      expect(other.placed).toHaveLength(1);
      expect(fs.readFileSync(path.join(SOURCE, 'beta', 'index.ts'), 'utf8').trim()).toBe("export const version = '2.0.0';");
      expect(head()).toBe(commit);
      expect(git.calls('clone')).toHaveLength(1);
      expect(mended()).toBe(1);
      dropSides();
    });
  });

  describe('and replaced by the other process between the fetch and the reset', () => {
    /** Clones of before the newest commit, each for the other process to put in place. */
    async function olderWith(...names: string[]) {
      const m = new AppStoreManager();
      await m.installModule('alpha', REPO_ID);
      const sides = names.map(name => cloneHere(sideDir(name)));
      const commit = origin.commit({ alpha: '2.0.0' });
      git.forget();
      return { m, commit, sides };
    }

    it('the one that is there gets a fetch and a reset of its own', async () => {
      const { m, commit, sides } = await olderWith('one');
      const other = replaceWhen(() => fetchEnded(1), sides);
      expect(await m.updateModule('alpha')).toEqual({ success: true, newVersion: '2.0.0' });
      expect([id()]).toEqual(other.placed);
      expect(head()).toBe(commit);
      expect(git.calls('fetch')).toHaveLength(2);
      expect(git.calls('clone')).toHaveLength(0);
      expect(errors).toEqual([]);
      dropSides();
    });

    it('and again after the second fetch: the failure is told and there is no third', async () => {
      const { m, sides } = await olderWith('one', 'two', 'three');
      const other = replaceWhen(() => fetchEnded(other.placed.length + 1), sides);
      await expect(m.refreshRepository(REPO_ID)).rejects.toThrow('git reset failed: ');
      expect(other.placed).toHaveLength(2);
      expect([id()]).toEqual(other.placed.slice(1));
      expect(git.calls('fetch')).toHaveLength(2);
      expect(git.calls('clone')).toHaveLength(0);
      expect(inPlace()).toBe('1.0.0');
      dropSides();
    });

    it('or a new clone replaced while the module is copied from it: the one that is there is fetched into', async () => {
      const { m, commit, sides } = await olderWith('one');
      fs.rmSync(CLONE, { recursive: true, force: true });
      const other = replaceWhen(() => fs.readdirSync(CACHE).some(name => name.startsWith('.copy-')), sides);
      expect(await m.updateModule('alpha')).toEqual({ success: true, newVersion: '2.0.0' });
      expect([id()]).toEqual(other.placed);
      expect(head()).toBe(commit);
      expect(git.calls('clone')).toHaveLength(1);
      expect(git.calls('fetch')).toHaveLength(1);
      dropSides();
    });
  });
});

describe('a clone that is whole is kept when git fails on it', () => {
  async function failing(change: (m: AppStoreManager) => void): Promise<string> {
    const m = new AppStoreManager();
    await m.refreshRepository(REPO_ID);
    const was = fs.statSync(CLONE, { bigint: true }).ino;
    git.forget();
    change(m);
    const error = await m.refreshRepository(REPO_ID).then(() => null, e => e);
    expect(git.calls('fsck')).toHaveLength(1);
    expect(git.calls('clone')).toHaveLength(0);
    expect(fs.statSync(CLONE, { bigint: true }).ino).toBe(was);
    expect(fs.readdirSync(path.join(CLONE, '.git')).filter(name => name.startsWith('smdb-'))).toEqual([]);
    return error.message;
  }

  it('because the repository does not answer', async () => {
    expect(await failing(() => fs.rmSync(origin.dir, { recursive: true, force: true }))).toMatch(/^git fetch failed: fatal: /);
  });

  it('because the branch is gone', async () => {
    expect(await failing(m => { m.updateRepository(REPO_ID, { branch: 'gone' }); })).toMatch(/^git fetch failed: fatal: couldn't find remote ref/);
  });

  it('because of another git\'s lock', async () => {
    expect(await failing(() => fs.writeFileSync(path.join(CLONE, '.git', 'index.lock'), ''))).toMatch(/^git reset failed: /);
  });

  it('and git finds the content of one of its files irregular', async () => {
    fs.writeFileSync(path.join(origin.dir, '.gitmodules'), '[submodule "a"]\n\tpath = a\n\turl = -a\n');
    origin.commit({ alpha: '1.0.0' });
    expect(await failing(() => {
      expect(() => git.run(CLONE, 'fsck')).toThrow('gitmodulesUrl');
      fs.rmSync(origin.dir, { recursive: true, force: true });
    })).toMatch(/^git fetch failed: fatal: /);
  });

  it('and the irregular one is among the first of more than 1,600 objects', async () => {
    const blobId = (text: string) => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex');
    let modules = '';
    for (let i = 0; !blobId(modules).startsWith('000'); i++) modules = `# ${i}\n[submodule "a"]\n\tpath = a\n\turl = -a\n`;
    fs.writeFileSync(path.join(origin.dir, '.gitmodules'), modules);
    fs.mkdirSync(path.join(origin.dir, 'files'));
    for (let i = 0; i < 1800; i++) fs.writeFileSync(path.join(origin.dir, 'files', `${i}.txt`), `${i}\n`);
    origin.commit({ alpha: '1.0.0' });
    expect(await failing(() => {
      const names = git.run(CLONE, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)').split('\n');
      const at = names.indexOf(blobId(modules));
      expect(at).toBeGreaterThanOrEqual(0);
      expect(names.length - at).toBeGreaterThan(1600);
      expect(() => git.run(CLONE, 'fsck')).toThrow('gitmodulesUrl');
      fs.rmSync(origin.dir, { recursive: true, force: true });
    })).toMatch(/^git fetch failed: fatal: /);
  });

  it('and its folder has another owner', async () => {
    try {
      expect(await failing(() => { process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = '1'; })).toContain('dubious ownership');
    } finally {
      delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
    }
  });
});

describe('a change of the store during a fetch', () => {
  /** A refresh that is waiting for its fetch, with the store lock free. */
  async function during() {
    const m = new AppStoreManager();
    await m.refreshRepository(REPO_ID);
    git.forget();
    git.delay({ fetch: 1500 });
    const refresh = m.refreshRepository(REPO_ID);
    await started('fetch');
    expect(fs.existsSync(LOCK)).toBe(false);
    return { m, refresh, other: new AppStoreManager() };
  }

  it('is made at once and kept', async () => {
    const { m, refresh, other } = await during();
    const added = other.addRepository('Extra', 'https://github.com/example/extra', 'main');
    expect(git.calls('fetch', 'end')).toHaveLength(0);
    await refresh;
    expect(m.getRepositories().map(r => r.id)).toEqual([REPO_ID, added.id]);
    expect(m.getRepository(REPO_ID)!.lastRefreshed).not.toBeNull();
  });

  it('of the address: the clone gets the new one\'s modules and never the old one\'s new commit', async () => {
    const moved = git.repo(`https://github.com/other/moved-${round}`);
    const commit = moved.commit({ gamma: '3.0.0' });
    const { m, refresh, other } = await during();
    expect(other.updateRepository(REPO_ID, { url: `https://github.com/other/moved-${round}` })).toBe(true);
    expect(versions(await refresh)).toEqual({ gamma: '3.0.0' });
    expect(head()).toBe(commit);
    expect(git.calls('fetch')).toHaveLength(2);
    expect(versions(m.getCachedModules())).toEqual({ gamma: '3.0.0' });
  });

  it.each([['branch', { branch: 'next' }], ['token', { githubToken: TOKEN }]])('of the %s: it is fetched again', async (_what, change) => {
    origin.commit({ alpha: '9.0.0' }, 'next');
    const { refresh, other } = await during();
    other.updateRepository(REPO_ID, change);
    expect(versions(await refresh)).toEqual('branch' in change ? { alpha: '9.0.0' } : { alpha: '1.0.0', beta: '1.0.0' });
    expect(git.calls('fetch')).toHaveLength(2);
  });

  it('that comes with every fetch ends the refresh after five', async () => {
    const { m, refresh, other } = await during();
    git.delay({ fetch: 300 });
    for (let i = 1; i <= 5; i++) {
      await started('fetch', i);
      other.updateRepository(REPO_ID, { githubToken: `t${i}` });
    }
    await vi.waitUntil(() => git.calls('fetch', 'end').length === 5);
    await expect(refresh).rejects.toThrow(`Repository ${REPO_ID} changed while it was being fetched, so nothing was changed. Try again.`);
    expect(m.getRepository(REPO_ID)!.githubToken).toBe('t5');
  });

  it('that removes the repository: the refresh says so and leaves no clone', async () => {
    const { refresh, other } = await during();
    other.removeRepository(REPO_ID);
    fs.mkdirSync(CLONE, { recursive: true });
    await expect(refresh).rejects.toThrow(`Repository ${REPO_ID} not found`);
    expect(fs.existsSync(CLONE)).toBe(false);
  });

  it('that uninstalls the module: its update does not bring it back', async () => {
    const m = new AppStoreManager();
    await m.installModule('alpha', REPO_ID);
    origin.commit({ alpha: '2.0.0' });
    git.delay({ fetch: 1500 });
    const update = m.updateModule('alpha');
    await started('fetch');
    expect(await m.updateModule('alpha')).toEqual({ success: false, error: 'Update already in progress for alpha' });
    await new AppStoreManager().uninstallModule('alpha');
    expect(await update).toEqual({ success: false, error: 'Module alpha is not installed' });
    expect(fs.existsSync(path.join(SOURCE, 'alpha'))).toBe(false);
    expect(m.isUpdateInProgress('alpha')).toBe(false);
  });
});

describe('the copy of a module that is installed or updated', () => {
  const inClone = (name: string) => path.join(CLONE, 'Modules', name, 'index.ts');
  const incoming = () => [...fs.readdirSync(SOURCE), ...fs.readdirSync(CACHE)].filter(name => /^\.(?!store\.lock)/.test(name));
  /** Each file copied with the lock free, and what `then` does after the first. */
  function onCopy(then: (from: string, to: string) => Promise<void> | void): string[] {
    const copied: string[] = [];
    const real = fs.promises.copyFile;
    vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to) => {
      await real(from, to);
      expect(fs.existsSync(LOCK)).toBe(false);
      copied.push(path.basename(String(from)));
      if (copied.length === 1) await then(String(from), String(to));
    });
    return copied;
  }

  it('waits for the disk with the lock free: another change of the store is made meanwhile', async () => {
    const m = new AppStoreManager();
    let added = '';
    const copied = onCopy(async () => {
      await sleep(100);
      added = new AppStoreManager().addRepository('Extra', 'https://github.com/example/extra', 'main').id;
    });
    await m.installModule('alpha', REPO_ID);
    expect(copied.sort()).toEqual(['index.ts', 'module.json']);
    expect(m.getRepositories().map(r => r.id)).toEqual([REPO_ID, added]);
    expect(fs.readdirSync(SOURCE)).toEqual(['alpha']);
  });

  it('is made again when the clone changed under it, so the module is one commit whole', async () => {
    const m = new AppStoreManager();
    await m.installModule('alpha', REPO_ID);
    const commit = origin.commit({ alpha: '2.0.0' });
    const copied = onCopy((from, to) => { fs.writeFileSync(to, 'of another commit'); });
    expect(await m.updateModule('alpha')).toEqual({ success: true, newVersion: '2.0.0' });
    expect(copied).toHaveLength(4);
    expect(fs.readFileSync(path.join(SOURCE, 'alpha', 'index.ts'), 'utf8')).toBe(fs.readFileSync(inClone('alpha'), 'utf8'));
    expect(listed().alpha).toMatchObject({ version: '2.0.0', commitHash: commit });
    expect(incoming()).toEqual([]);
  });

  it('that never matches the clone ends the install of a listed module with no files, and the list still names it', async () => {
    const m = new AppStoreManager();
    await m.installModule('alpha', REPO_ID);
    fs.rmSync(path.join(SOURCE, 'alpha'), { recursive: true });
    const before = listed();
    const real = fs.promises.copyFile;
    vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (from, to) => {
      await real(from, to);
      fs.writeFileSync(String(to), 'of another commit');
    });
    await expect(m.installModule('alpha', REPO_ID)).rejects.toThrow('The files of alpha in the local copy of its repository changed while they were being copied, so nothing was changed. Try again.');
    expect(listed()).toEqual(before);
    expect(incoming()).toEqual([]);
    vi.mocked(fs.promises.copyFile).mockRestore();
    expect(await m.installModule('alpha', REPO_ID)).toBe(true);
    expect(listed().alpha.version).toBe('1.0.0');
  });

  it('that cannot be made leaves the version that is in place and no files', async () => {
    const m = new AppStoreManager();
    await m.installModule('alpha', REPO_ID);
    origin.commit({ alpha: '2.0.0' });
    vi.spyOn(fs.promises, 'copyFile').mockRejectedValue(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }));
    expect(await m.updateModule('alpha')).toEqual({ success: false, error: 'Install failed: ENOSPC: no space left on device' });
    expect(JSON.parse(fs.readFileSync(path.join(SOURCE, 'alpha', 'module.json'), 'utf8')).version).toBe('1.0.0');
    expect(listed().alpha.version).toBe('1.0.0');
    expect(incoming()).toEqual([]);
  });

  it('that a process left behind is deleted by the next install; a live one keeps its own for 10 minutes', async () => {
    const m = new AppStoreManager();
    const live = `.copy-${process.ppid}-1`;
    const late = `.copy-${process.ppid}-2`;
    for (const name of [`.copy-${endedPid()}-1`, `.copy-${process.pid}-0`, live, late]) fs.mkdirSync(path.join(CACHE, name), { recursive: true });
    const old = new Date(Date.now() - 11 * 60_000);
    fs.utimesSync(path.join(CACHE, late), old, old);
    await m.installModule('alpha', REPO_ID);
    expect(incoming()).toEqual([live]);
  });

  it('comes after the snapshot of before the change, which is taken once', async () => {
    const m = new AppStoreManager();
    const seen: string[][] = [];
    onCopy(() => { seen.push([...h.snapshots]); });
    await m.installModule('alpha', REPO_ID);
    expect(h.snapshots).toEqual(['install alpha']);
    vi.mocked(fs.promises.copyFile).mockRestore();
    origin.commit({ alpha: '2.0.0' });
    onCopy(() => { seen.push([...h.snapshots]); });
    await m.updateModule('alpha');
    expect(h.snapshots).toEqual(['install alpha', 'update alpha']);
    expect(seen).toEqual([['install alpha'], ['install alpha', 'update alpha']]);
  });

  it('that is on another disk than the modules is copied over', async () => {
    const real = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.basename(String(from)).startsWith('.copy-')) throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
      real(from, to);
    });
    await new AppStoreManager().installModule('alpha', REPO_ID);
    expect(fs.readdirSync(path.join(SOURCE, 'alpha')).sort()).toEqual(['index.ts', 'module.json']);
    expect(incoming()).toEqual([]);
  });
});

it('a failed fetch is an update\'s answer in the text of before', async () => {
  const m = new AppStoreManager();
  await m.installModule('alpha', REPO_ID);
  fs.rmSync(origin.dir, { recursive: true, force: true });
  const answer = await m.updateModule('alpha');
  expect(answer.success).toBe(false);
  expect(answer.error).toMatch(/^git fetch failed: fatal: /);
  expect((await m.checkAllModulesForUpdates()).errors[0].error).toMatch(/^Failed to refresh repository: git fetch failed: fatal: /);
  expect(errors.some(line => line.startsWith(`[AppStoreManager] Failed to refresh repository ${REPO_ID}:`))).toBe(true);
  await sleep(50);
});

it('the token is in no argument of a clone, a fetch or an access test, and git has it from its environment', async () => {
  const m = new AppStoreManager();
  m.updateRepository(REPO_ID, { githubToken: TOKEN });
  await m.refreshRepository(REPO_ID);
  await m.refreshRepository(REPO_ID);
  await m.testRepoAccess(m.getRepository(REPO_ID)!);
  const basic = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
  expect(new Set(git.calls().map(call => call.verb))).toEqual(new Set(['clone', 'rev-parse', 'remote', 'fetch', 'update-ref', 'reset', 'ls-remote']));
  for (const call of git.calls()) {
    for (const form of [TOKEN, encodeURIComponent(TOKEN), basic]) expect(call.args.join(' ')).not.toContain(form);
    if (['clone', 'fetch', 'ls-remote'].includes(call.verb)) expect(call.header).toBe(`Authorization: Basic ${basic}`);
  }
});
