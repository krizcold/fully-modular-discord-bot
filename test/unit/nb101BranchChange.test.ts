import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppStoreManager } from '../../src/bot/internalSetup/utils/appStoreManager';
import { dataPath } from '../../src/utils/dataRoot';

// Real git on a local repository: a stored repository whose branch is changed refreshes to the new branch.

const URL_ = 'https://github.com/owner/branch-change';
const root = dataPath('nb101-git');
const origin = path.join(root, 'origin');
const oldGlobal = process.env.GIT_CONFIG_GLOBAL;

const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: origin, stdio: 'pipe' });

function commitVersion(version: string): void {
  const dir = path.join(origin, 'Modules', 'm');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'module.json'), JSON.stringify({ name: 'm', version, displayName: 'm', description: 'a module', author: 't', category: 'misc' }));
  git('add', '-A');
  git('commit', '-m', version);
}

beforeEach(() => {
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(dataPath('global', 'appstore'), { recursive: true, force: true });
  fs.mkdirSync(origin, { recursive: true });
  const config = path.join(root, 'gitconfig');
  fs.writeFileSync(config, `[url "file:///${origin.replace(/\\/g, '/').replace(/^\//, '')}"]\n\tinsteadOf = ${URL_}\n`);
  process.env.GIT_CONFIG_GLOBAL = config;
  git('init');
  git('checkout', '-b', 'main');
  commitVersion('1.0.0');
  git('checkout', '-b', 'next');
  commitVersion('2.0.0');
});
afterEach(() => {
  if (oldGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = oldGlobal;
  vi.restoreAllMocks();
});

describe('a stored repository', () => {
  it('is refreshed to its new branch, and to later commits of it', async () => {
    const m = new AppStoreManager();
    const repo = m.addRepository('Branches', URL_, 'main');
    const version = async () => (await m.refreshRepository(repo.id)).map(x => x.manifest.version);
    expect(await version()).toEqual(['1.0.0']);
    m.updateRepository(repo.id, { branch: 'next' });
    expect(await version()).toEqual(['2.0.0']);
    commitVersion('2.1.0');
    expect(await version()).toEqual(['2.1.0']);
  });
});
