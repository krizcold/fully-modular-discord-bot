import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// L5 run A, chunk rg2: the App Store's config files on a JSON bot through the real AppStoreManager: a repos.json
// that cannot be read, and addRepositoryAwaited's path on a bot whose docs are files.

vi.mock('fs', async orig => (await import('../helpers/forwardingFs')).forwardingFs(await orig<any>()));

vi.mock('child_process', async orig => {
  const real = await orig<any>();
  const execSync = (cmd: string) => {
    throw new Error(`unexpected command in test: ${cmd.split(' ').slice(0, 2).join(' ')}`);
  };
  const { asExecFile, asSpawn } = await import('../helpers/gitMock');
  const execFileSync = asExecFile(execSync);
  const spawn = asSpawn(execSync, real.spawn);
  return { ...real, execFileSync, spawn, default: { ...real, execFileSync, spawn } };
});

vi.mock('../../src/utils/autoSnapshot', () => ({ takeAutoSnapshot: () => undefined }));

vi.mock('../../src/bot/internalSetup/utils/pathHelpers', async orig => {
  const real = await orig<any>();
  const root = process.env.DATA_DIR as string;
  return {
    ...real,
    getModulesDir: () => path.join(root, 'runtime-modules'),
    getSourceModulesDir: () => path.join(root, 'appstore-modules'),
    getBuildModulesDir: () => path.join(root, 'build-modules'),
    getModulesDevDir: () => path.join(root, 'modulesDev'),
  };
});

import fs from 'fs';
import { dataPath } from '../../src/utils/dataRoot';
import { AppStoreManager, isSharedStoreDoc, storeMutex } from '../../src/bot/internalSetup/utils/appStoreManager';

const STORE = dataPath('global', 'appstore');
const REPOS = path.join(STORE, 'repos.json');
const BLOCKED = 'The repository list (repos.json) could not be read, so nothing was changed.';
let errors: string[];

beforeEach(() => {
  fs.rmSync(dataPath('global'), { recursive: true, force: true });
  fs.mkdirSync(STORE, { recursive: true });
  errors = [];
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')); });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const asideLine = (cause: string) => `[AppStoreManager] repos.json could not be read (${cause}); App Store changes are blocked until it reads again`;

describe('a repos.json that cannot be read blocks App Store changes and lists no repository', () => {
  it('a read error other than a missing file: no repository, the cause logged as the error message, an add refused', () => {
    fs.mkdirSync(REPOS);
    let cause = '';
    try { fs.readFileSync(REPOS); } catch (error) { cause = (error as Error).message; }
    expect(cause).not.toBe('');
    const m = new AppStoreManager();
    expect(m.getRepositories()).toEqual([]);
    expect(errors).toContain(asideLine(cause));
    expect(() => m.addRepository('New', 'https://github.com/example/new', 'main')).toThrow(BLOCKED);
    expect(fs.statSync(REPOS).isDirectory()).toBe(true);
  });

  it('a read that throws a value with no message: the cause logged as that value, no repository', () => {
    fs.writeFileSync(REPOS, JSON.stringify({ repositories: [{ id: 'r1', name: 'Repo', url: 'https://github.com/example/r', branch: 'main', enabled: true }] }, null, 2));
    const read = fs.readFileSync;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (typeof p === 'string' && path.resolve(p) === path.resolve(REPOS)) throw undefined;
      return (read as any)(p, ...rest);
    }) as typeof fs.readFileSync);
    const m = new AppStoreManager();
    expect(m.getRepositories()).toEqual([]);
    expect(errors).toContain(asideLine('undefined'));
    expect(() => m.addRepository('New', 'https://github.com/example/new', 'main')).toThrow(BLOCKED);
  });

  it('JSON whose shape is not a repository list: no repository, logged as an unexpected shape', () => {
    fs.writeFileSync(REPOS, JSON.stringify({ repositories: [{ name: 'no id' }] }));
    const m = new AppStoreManager();
    expect(m.getRepositories()).toEqual([]);
    expect(errors).toContain(asideLine('its JSON does not have the expected shape'));
    expect(() => m.addRepository('New', 'https://github.com/example/new', 'main')).toThrow(BLOCKED);
  });

  it.each([
    ['a token without its quotes, which the parse error quotes', '{"repositories": [{"id": "r1", "githubToken": TOKEN}]}', 'it is not valid JSON', true],
    ['damage right after a token, which the parse error places', '{\n  "repositories": [\n    {"id": "r1", "githubToken": "TOKEN" x}\n  ]\n}', 'it is not valid JSON (line 3, column 49)', false],
  ])('bytes that are not JSON, %s: no line and no reply holds a piece of the token', async (_what, shape, cause, quoted) => {
    const token = 'ghp_Zq7Wk2Xv9';
    const text = shape.replace('TOKEN', token);
    const pieces = Array.from({ length: token.length - 5 }, (_, i) => token.slice(i, i + 6));
    let raw = '';
    try { JSON.parse(text); } catch (error) { raw = (error as Error).message; }
    expect(pieces.some(piece => raw.includes(piece))).toBe(quoted);
    fs.writeFileSync(REPOS, text);
    vi.mocked(console.warn).mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')); });

    const m = new AppStoreManager();
    expect(m.getRepositories()).toEqual([]);
    expect(errors).toContain(asideLine(cause));
    const replies: string[] = [];
    for (const ask of [
      () => m.getRepository('r1'),
      () => m.addRepository('New', 'https://github.com/example/new', 'main'),
      () => m.refreshRepository('r1'),
    ]) {
      try { await ask(); } catch (error) { replies.push(String(error)); }
    }
    expect(replies).toHaveLength(3);
    expect(replies[0]).toContain(`could not be read: ${cause}.`);
    const said = [...errors, ...replies].join('\n');
    expect(pieces.filter(piece => said.includes(piece))).toEqual([]);
  });

  it('a parse that throws a value with no message: logged as not valid JSON, no repository', () => {
    const marker = 'rg2-parse-throws-nothing';
    fs.writeFileSync(REPOS, JSON.stringify({ repositories: [{ id: marker, name: 'Repo', url: 'https://github.com/example/r', branch: 'main', enabled: true }] }));
    const parse = JSON.parse;
    vi.spyOn(JSON, 'parse').mockImplementation(((text: string, reviver?: any) => {
      if (typeof text === 'string' && text.includes(marker)) throw undefined;
      return parse(text, reviver);
    }) as typeof JSON.parse);
    const m = new AppStoreManager();
    expect(m.getRepositories()).toEqual([]);
    expect(errors).toContain(asideLine('it is not valid JSON'));
  });
});

describe('a repository looked up in a repos.json that cannot be read', () => {
  const unread = (cause: string) => `The repository list (repos.json) could not be read: ${cause}. Nothing is known about repository r1 or its modules.`;
  const listInstalled = () => fs.writeFileSync(path.join(STORE, 'installed.json'), JSON.stringify({
    modules: Object.fromEntries(['alpha', 'beta'].map(name => [name, { name, version: '1.0.0', installedFrom: 'r1', installedAt: '2026-12-28T00:00:00.000Z' }])),
  }));

  it.each([
    ['text around a token that is not JSON, without the text', '{"githubToken": ghp_secret1}', 'it is not valid JSON'],
    ['JSON of another shape', '{"repositories": {}}', 'its JSON does not have the expected shape'],
  ])('is not said to be missing: the cause is %s', (_what, text, cause) => {
    fs.writeFileSync(REPOS, text);
    let said = '';
    try { new AppStoreManager().getRepository('r1'); } catch (error) { said = (error as Error).message; }
    expect(said).toBe(unread(cause));
  });

  it('is not said to be missing when the file cannot be opened: the cause is the read error', () => {
    fs.mkdirSync(REPOS);
    expect(() => new AppStoreManager().getRepository('r1')).toThrow(/^The repository list \(repos\.json\) could not be read: EISDIR: /);
  });

  it('is found again once a failed read has passed, although the file did not change', () => {
    const repo = { id: 'r1', name: 'Repo', url: 'https://github.com/example/r', branch: 'main', enabled: true };
    fs.writeFileSync(REPOS, JSON.stringify({ repositories: [repo] }));
    const m = new AppStoreManager();
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(REPOS, later, later);
    const read = fs.readFileSync;
    let failing = true;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (failing && typeof p === 'string' && path.resolve(p) === path.resolve(REPOS)) throw new Error('EMFILE: too many open files');
      return (read as any)(p, ...rest);
    }) as typeof fs.readFileSync);
    expect(() => m.getRepository('r1')).toThrow(unread('EMFILE: too many open files'));
    failing = false;
    expect(m.getRepository('r1')).toEqual(repo);
    expect(errors.filter(line => line === asideLine('EMFILE: too many open files'))).toHaveLength(1);
  });

  it('is missing when the list was read and lacks it', () => {
    fs.writeFileSync(REPOS, JSON.stringify({ repositories: [] }));
    expect(new AppStoreManager().getRepository('r1')).toBeNull();
  });

  it('a refresh, an update and the checks for updates say that the list could not be read', async () => {
    listInstalled();
    fs.writeFileSync(REPOS, '[]');
    const said = unread('its JSON does not have the expected shape');
    const m = new AppStoreManager();
    await expect(m.refreshRepository('r1')).rejects.toThrow(said);
    expect(await m.updateModule('alpha')).toEqual({ success: false, error: said });
    expect(await m.checkAllModulesForUpdates()).toMatchObject({
      hasErrors: true, checked: 0, updates: [], errors: [{ moduleName: 'alpha', error: said }, { moduleName: 'beta', error: said }],
    });
    errors = [];
    expect(await m.checkModuleForUpdate('alpha')).toBeNull();
    expect(errors).toEqual([`[AppStoreManager] Failed to check update for alpha: Error: ${said}`]);
    expect(fs.readFileSync(REPOS, 'utf8')).toBe('[]');
  });

  it('a refresh, an update and the checks for updates still say not found when the list was read and lacks it', async () => {
    listInstalled();
    fs.writeFileSync(REPOS, JSON.stringify({ repositories: [] }));
    const said = 'Repository r1 not found';
    const m = new AppStoreManager();
    await expect(m.refreshRepository('r1')).rejects.toThrow(/^Repository r1 not found$/);
    expect(await m.updateModule('alpha')).toEqual({ success: false, error: said });
    expect((await m.checkAllModulesForUpdates()).errors).toEqual([{ moduleName: 'alpha', error: said }, { moduleName: 'beta', error: said }]);
    errors = [];
    expect(await m.checkModuleForUpdate('alpha')).toBeNull();
    expect(errors).toEqual(['[AppStoreManager] Repository r1 not found for module alpha']);
  });
});

describe('addRepositoryAwaited on a bot whose App Store docs are files', () => {
  it('writes repos.json before it returns, without waiting for the store mutex a Postgres section holds', async () => {
    expect(isSharedStoreDoc(REPOS)).toBe(false);
    const m = new AppStoreManager();
    const hold = await storeMutex.acquire(1_000);
    expect(hold).not.toBeNull();
    let pending: Promise<unknown> | null = null;
    try {
      pending = m.addRepositoryAwaited('New', 'https://github.com/example/new', 'dev');
      const onDisk = JSON.parse(fs.readFileSync(REPOS, 'utf8'));
      expect(onDisk.repositories.map((r: { name: string; branch: string }) => `${r.name}:${r.branch}`)).toContain('New:dev');
    } finally {
      hold!.release();
    }
    const repo = await pending;
    expect(repo).toMatchObject({ name: 'New', url: 'https://github.com/example/new', branch: 'dev', enabled: true });
  });
});
