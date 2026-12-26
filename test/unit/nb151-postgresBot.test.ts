import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB151 on a Postgres bot: an update to other files under the same number, or to a lower number, through the real
// AppStoreManager, the real publish over scripted clients and the real apply with the fake loader, as rg5 drives them.

const h = vi.hoisted(() => ({ dirs: { source: '', build: '', dist: '', dev: '' }, head: '', manager: null as unknown }));

vi.mock('child_process', async orig => {
  const real = await orig<any>();
  const execSync = (cmd: string) => {
    if (cmd.startsWith('git rev-parse HEAD')) return Buffer.from(h.head);
    if (cmd.startsWith('git remote set-url') || cmd.startsWith('git fetch')) return Buffer.from('');
    throw new Error(`unexpected command in test: ${cmd.split(' ').slice(0, 2).join(' ')}`);
  };
  const { asExecFile, asSpawn } = await import('../helpers/gitMock');
  const execFileSync = asExecFile(execSync);
  const spawn = asSpawn(execSync, real.spawn);
  return { ...real, execFileSync, spawn, default: { ...real, execFileSync, spawn } };
});
vi.mock('../../src/utils/autoSnapshot', () => ({ takeAutoSnapshot: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/pathHelpers', async orig => ({
  ...(await orig<any>()),
  getSourceModulesDir: () => h.dirs.source,
  getBuildModulesDir: () => h.dirs.build,
  getModulesDir: () => h.dirs.dist,
  getModulesDevDir: () => h.dirs.dev,
}));
vi.mock('../../src/bot/internalSetup/utils/moduleReloader', async orig => {
  const real = await orig<any>();
  const { reloaderMock } = await import('../helpers/nb6FakeLoader');
  return { ...real, ...reloaderMock };
});
vi.mock('../../src/bot/internalSetup/utils/appStoreManager', async orig => ({ ...(await orig<any>()), getAppStoreManager: () => h.manager }));

import fs from 'fs';
import { dataPath } from '../../src/utils/dataRoot';
import { AppStoreManager } from '../../src/bot/internalSetup/utils/appStoreManager';
import { recoverModuleApplies } from '../../src/bot/internalSetup/utils/moduleApply';
import { _resetModuleCrashes } from '../../src/bot/internalSetup/utils/moduleCrashes';
import { triggerAllModuleUpdates, triggerModuleUpdate } from '../../src/updater';
import { applyRig, fakeLoader, moduleShaOfFiles, reloaderFakes } from '../helpers/nb6ApplyRig';

const rig = applyRig();
const REPO = 'r1';
const STORE = dataPath('global', 'appstore');
const INSTALLED = 'global/appstore/installed.json';
const A = 'b111216'.padEnd(40, '0');
const B = '5c81bf7'.padEnd(40, '0');
const C = 'c0c0c0c'.padEnd(40, '0');
const manifest = (version: string) => ({ 'module.json': JSON.stringify({ name: 'm', version }) });
const OLD = { ...manifest('1.0.0'), 'commands/a.js': 'exports.v = 1;\n', 'commands/dropped.js': 'exports.v = 1;\n' };
const SAME = { ...manifest('1.0.0'), 'commands/a.js': 'exports.v = 2;\n' };
const LOWER = { ...manifest('0.9.0'), 'commands/a.js': 'exports.v = 2;\n' };
const FAILING = { ...SAME, 'fail.txt': 'boom' };
const CHANGE = '1.0.0 (b111216 to 5c81bf7)';
const KEPT = { 'global/m/stats.json': '{"n":7}', 'global/appstore/component-config.json': '{"m:command:a":false}', 'global/appstore/credentials/m.json': '{"KEY":"made-up"}' };

function push(files: Record<string, string>, head: string): void {
  const dir = path.join(STORE, 'cache', REPO);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  rig.writeTree(path.join(dir, 'Modules', 'm'), files);
  h.head = head;
}
const listed = () => JSON.parse(rig.state.rows.docs.get(INSTALLED)!.body.toString('utf8')).modules.m;
const offered = async () => {
  const check = await m.checkAllModulesForUpdates();
  expect(check.errors).toEqual([]);
  return check.updatesAvailable;
};

let m: AppStoreManager;
beforeEach(async () => {
  await rig.setup();
  h.dirs = { source: rig.state.source, build: rig.state.build, dist: rig.state.dist, dev: path.join(rig.state.root, 'modulesDev') };
  fs.mkdirSync(STORE, { recursive: true });
  fs.writeFileSync(path.join(STORE, 'repos.json'), JSON.stringify({ repositories: [{ id: REPO, name: 'Repo', url: 'https://github.com/example/r', branch: 'main', enabled: true }] }, null, 2));
  push(OLD, A);
  m = new AppStoreManager();
  h.manager = m;
  await m.installModule('m', REPO);
  expect(rig.live('m')).toEqual(OLD);
  for (const [key, body] of Object.entries(KEPT)) rig.state.rows.put(key, body);
});
afterEach(() => rig.teardown());

describe.each([
  ['the update of all modules', async () => (await triggerAllModuleUpdates()).updated[0]],
  ['the update of one module', () => triggerModuleUpdate('m')],
] as const)('%s', (_way, update) => {
  it.each([
    ['other files under the same number', SAME, '1.0.0', CHANGE],
    ['a lower number', LOWER, '0.9.0', undefined],
  ])('%s: offered, stored, replaced and loaded, the data kept, and nothing offered after it', async (_what, files, version, change) => {
    push(files, B);
    expect(await offered()).toBe(1);
    const logged = vi.spyOn(console, 'log');
    const result = await update();
    expect(result).toMatchObject({ moduleName: 'm', oldVersion: '1.0.0', newVersion: version, applied: { outcome: 'applied', loaded: true } });
    expect(result.change).toBe(change);
    expect(logged.mock.calls.flat().filter(line => String(line).startsWith('[AppStoreManager] Stored the update of m'))).toEqual(change ? [`[AppStoreManager] Stored the update of m: ${change}`] : []);
    expect(rig.live('m')).toEqual(files);
    expect(fakeLoader.loads.at(-1)).toEqual({ module: 'm', sha: moduleShaOfFiles(files) });
    expect(rig.state.rows.modules.get('m')).toMatchObject({ sha: moduleShaOfFiles(files), version });
    expect(listed()).toMatchObject({ version, commitHash: B });
    for (const [key, body] of Object.entries(KEPT)) expect(rig.state.rows.docs.get(key)?.body.toString('utf8')).toBe(body);
    expect(await offered()).toBe(0);
    expect(await triggerModuleUpdate('m')).toMatchObject({ success: true, upToDate: true });
  });
});

it('the same files with another commit: not offered, and nothing is stored', async () => {
  push(OLD, B);
  expect(await offered()).toBe(0);
  const before = rig.state.rows.docs.get(INSTALLED)!.sha;
  expect(await triggerModuleUpdate('m')).toMatchObject({ success: true, upToDate: true });
  expect(rig.state.rows.docs.get(INSTALLED)!.sha).toBe(before);
  expect(listed().commitHash).toBe(A);
});

it('files that fail to load under the same number: the files from before are back, no pass and no check tries them again, and the next change is offered', async () => {
  push(FAILING, B);
  expect(await triggerModuleUpdate('m')).toMatchObject({ success: true, change: CHANGE, applied: { outcome: 'failed', error: 'boom' } });
  expect(rig.live('m')).toEqual(OLD);
  expect(rig.entry('m')).toMatchObject({ sha: moduleShaOfFiles(OLD), failedSha: moduleShaOfFiles(FAILING) });
  const loads = fakeLoader.loads.length;
  await rig.pass();
  expect(await offered()).toBe(0);
  expect((await triggerAllModuleUpdates()).updated).toEqual([]);
  expect(fakeLoader.loads).toHaveLength(loads);
  push(SAME, C);
  expect(await offered()).toBe(1);
  expect(await triggerModuleUpdate('m')).toMatchObject({ success: true, change: '1.0.0 (5c81bf7 to c0c0c0c)', applied: { outcome: 'applied' } });
  expect(rig.live('m')).toEqual(SAME);
});

it('a version that waits for the restart is not offered again while the files from before are in place', async () => {
  vi.spyOn(reloaderFakes, 'loadModuleUnmarked').mockResolvedValueOnce({ success: false, moduleName: 'm', error: 'needs an intent', refused: 'intent' });
  push(SAME, B);
  expect(await triggerModuleUpdate('m')).toMatchObject({ success: true, applied: { reason: 'waiting' } });
  expect(rig.live('m')).toEqual(OLD);
  expect(await offered()).toBe(0);
});

it('another machine stored other files under the same number: the pass of this one takes them', async () => {
  const sha = await rig.publish('m', SAME, '1.0.0');
  expect(rig.live('m')).toEqual(OLD);
  await rig.pass();
  expect(rig.live('m')).toEqual(SAME);
  expect(rig.entry('m')).toMatchObject({ sha });
});

it('a list from before that names no files: compared with the folder in place, updated, and settled after it', async () => {
  const { filesSha: _gone, ...rest } = listed();
  const body = JSON.stringify({ modules: { m: rest } });
  rig.state.rows.put(INSTALLED, body);
  fs.writeFileSync(path.join(STORE, 'installed.json'), body);
  push(OLD, B);
  expect(await offered()).toBe(0);
  push(SAME, B);
  expect(await offered()).toBe(1);
  expect(await triggerModuleUpdate('m')).toMatchObject({ success: true, applied: { outcome: 'applied' } });
  expect(await offered()).toBe(0);
});

it('the process ends while it loads the new files: the next start puts the old ones back whole, and its pass applies the new ones', async () => {
  push(SAME, B);
  fakeLoader.duringLoad = () => { throw new Error('the process ended'); };
  await m.updateModule('m');
  fakeLoader.duringLoad = null;
  expect(rig.entry('m')?.applying).toMatchObject({ from: moduleShaOfFiles(OLD), to: moduleShaOfFiles(SAME) });
  _resetModuleCrashes();
  recoverModuleApplies();
  expect(rig.live('m')).toEqual(OLD);
  expect(rig.entry('m')).toMatchObject({ sha: moduleShaOfFiles(OLD) });
  await rig.pass();
  expect(rig.live('m')).toEqual(SAME);
  expect(rig.entry('m')).toMatchObject({ sha: moduleShaOfFiles(SAME) });
  expect(listed()).toMatchObject({ commitHash: B });
});
