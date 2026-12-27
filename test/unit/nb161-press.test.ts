import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB161, P1 and P2: AppStoreManager.updateAllModules on a Postgres bot stores every update of a press first, then
// applies them together. The real publish over scripted clients and the real apply with the fake loader, as
// rg5UpdateShared.test.ts has them.

const h = vi.hoisted(() => ({ dirs: { source: '', build: '', dist: '', dev: '' }, manager: null as unknown }));

vi.mock('child_process', async orig => {
  const real = await orig<any>();
  const execSync = (cmd: string) => {
    if (cmd.startsWith('git rev-parse HEAD')) return Buffer.from('a'.repeat(40));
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
import { AppStoreManager, stagedHeld } from '../../src/bot/internalSetup/utils/appStoreManager';
import * as moduleApply from '../../src/bot/internalSetup/utils/moduleApply';
import { triggerAllModuleUpdates as fromBotApi } from '../../src/bot/internalSetup/utils/botManagerAPI';
import { triggerAllModuleUpdates as fromManaged } from '../../updaters/updater_managed';
import { triggerAllModuleUpdates as fromLocal } from '../../updaters/updater_local';
import { applyRig, fakeLoader, moduleShaOfFiles } from '../helpers/nb6ApplyRig';
import { pgError } from '../helpers/sharedRows';

const rig = applyRig();
const REPO = 'r1';
const STORE = dataPath('global', 'appstore');
const NAMES = ['a', 'b', 'c'];
const filesOf = (name: string, version: string, extra: Record<string, string> = {}) => ({ 'module.json': JSON.stringify({ name, version }), 'index.js': `exports.v = '${version}';\n`, ...extra });
const TWO = (name: string) => moduleShaOfFiles(filesOf(name, '2.0.0'));

function clone(modules: Record<string, Record<string, string>>): void {
  const dir = path.join(STORE, 'cache', REPO);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  for (const [name, files] of Object.entries(modules)) rig.writeTree(path.join(dir, 'Modules', name), files);
}
const all = (version: string, changed: Record<string, Record<string, string>> = {}) => Object.fromEntries(NAMES.map(name => [name, changed[name] ?? filesOf(name, version)]));

let m: AppStoreManager;
beforeEach(async () => {
  await rig.setup();
  h.dirs = { source: rig.state.source, build: rig.state.build, dist: rig.state.dist, dev: path.join(rig.state.root, 'modulesDev') };
  fs.rmSync(dataPath('global'), { recursive: true, force: true });
  fs.mkdirSync(STORE, { recursive: true });
  fs.writeFileSync(path.join(STORE, 'repos.json'), JSON.stringify({ repositories: [{ id: REPO, name: 'Repo', url: 'https://github.com/example/r', branch: 'main', enabled: true }] }));
  clone(all('1.0.0'));
  m = new AppStoreManager();
  h.manager = m;
  for (const name of NAMES) await m.installModule(name, REPO);
  clone(all('2.0.0'));
  fakeLoader.compileCalls = 0;
  fakeLoader.loads = [];
});
afterEach(async () => {
  await rig.teardown();
});

const incoming = () => fs.readdirSync(rig.state.source).filter(name => name.startsWith('.incoming-'));
const inPlace = () => NAMES.map(name => JSON.parse(rig.live(name)!['module.json']).version);
const stored = () => NAMES.map(name => rig.state.rows.modules.get(name)?.sha === TWO(name));

describe('P1: a press that updates three modules', () => {
  it('stores all of them before the first swap, compiles once, and each update has its answer; no staged folder is left', async () => {
    const seen: unknown[] = [];
    const result = await m.updateAllModules(false, names => { seen.push({ names, stored: stored(), inPlace: inPlace(), compiles: fakeLoader.compileCalls }); });
    expect(seen).toEqual([{ names: NAMES, stored: [true, true, true], inPlace: ['1.0.0', '1.0.0', '1.0.0'], compiles: 0 }]);
    expect(fakeLoader.compileCalls).toBe(1);
    expect(inPlace()).toEqual(['2.0.0', '2.0.0', '2.0.0']);
    const applied = { outcome: 'applied', reason: null, error: null, loaded: true, text: null };
    expect(result).toMatchObject({ success: true, failed: [], skipped: [] });
    expect(result.updated).toEqual(NAMES.map(name => ({
      moduleName: name, oldVersion: '1.0.0', newVersion: '2.0.0', applied,
      published: expect.objectContaining({ module: name, to: TWO(name), staged: null, applied }),
    })));
    expect(incoming()).toEqual([]);
    expect(stagedHeld().size).toBe(0);
    expect((await m.checkAllModulesForUpdates()).updatesAvailable).toBe(0);
  });

  it.each([['the bot', fromBotApi], ['updater_managed', fromManaged], ['updater_local', fromLocal]])('%s hands the names on', async (_what, trigger) => {
    const seen: string[][] = [];
    expect((await trigger(names => { seen.push(names); })).totalUpdated).toBe(3);
    expect(seen).toEqual([NAMES]);
  });

  it('one publish is refused: it says so, and the other two are applied together', async () => {
    rig.state.rows.fault = (sql, params) => (sql.startsWith('DELETE FROM smdb_data.shared_module_files') && params?.[0] === 'b' ? pgError('53100', 'No space left on device') : undefined);
    const names: string[][] = [];
    const result = await m.updateAllModules(false, n => { names.push(n); });
    expect(result.failed).toEqual([{ moduleName: 'b', error: expect.stringMatching(/^b was not updated: .*No space left on device/) }]);
    expect(result.updated.map(u => [u.moduleName, u.applied?.outcome])).toEqual([['a', 'applied'], ['c', 'applied']]);
    expect(names).toEqual([['a', 'c']]);
    expect(fakeLoader.compileCalls).toBe(1);
    expect(inPlace()).toEqual(['2.0.0', '1.0.0', '2.0.0']);
    expect(incoming()).toEqual([]);
  });

  it('one load throws: that update is saved and not applied yet, and has its text', async () => {
    fakeLoader.duringLoad = module => { if (module === 'b') throw new Error('the load threw'); };
    const { updated } = await m.updateAllModules();
    expect(updated.map(u => u.applied?.outcome)).toEqual(['applied', 'deferred', 'applied']);
    expect(updated[1].applied?.text).toBe("b 2.0.0 is saved for every machine, but this machine could not apply it yet (the load threw); it applies the database's current version of b after the bot's next start.");
    expect(incoming()).toEqual([]);
  });

  it('the common apply itself throws: every stored update has an answer, and no folder is held', async () => {
    const { updated } = await m.updateAllModules(false, () => { throw new Error('no panel'); });
    expect(updated.map(u => u.applied?.text)).toEqual(NAMES.map(name => `${name} 2.0.0 is saved for every machine, but this machine could not apply it yet (no panel); it tries again at the next pass.`));
    expect(incoming()).toEqual([]);
    expect(stagedHeld().size).toBe(0);
  });

  it('one update offered: applied inside updateModule as before, with nothing said of a common compile', async () => {
    clone(all('1.0.0', { b: filesOf('b', '2.0.0') }));
    const names: string[][] = [];
    const seen: Array<string | undefined> = [];
    const update = m.updateModule.bind(m);
    vi.spyOn(m, 'updateModule').mockImplementation(async (name, later) => {
      const out = await update(name, later);
      seen.push(out.applied?.outcome);
      return out;
    });
    await m.updateAllModules(false, n => { names.push(n); });
    expect(seen).toEqual(['applied']);
    expect(names).toEqual([]);
    expect(rig.state.lines.some(l => l.includes('together'))).toBe(false);
  });
});

describe('another change of a stored module before the common run', () => {
  /** Runs `then` once the update of `after` is stored. */
  const onceStored = (after: string, then: () => Promise<unknown>) => {
    const update = m.updateModule.bind(m);
    vi.spyOn(m, 'updateModule').mockImplementation(async (name, later) => {
      const out = await update(name, later);
      if (name === after) await then();
      return out;
    });
  };

  it('uninstalled between two stores: it is not put back, and the others are applied', async () => {
    onceStored('a', () => m.uninstallModule('a'));
    const { updated } = await m.updateAllModules();
    expect(updated.map(u => [u.moduleName, u.applied?.outcome])).toEqual([['a', 'deferred'], ['b', 'applied'], ['c', 'applied']]);
    expect(updated[0].applied?.text).toBe('a 2.0.0 was updated. It was uninstalled meanwhile, so this machine does not load it.');
    expect(rig.live('a')).toBeNull();
    expect(rig.entry('a')).toBeUndefined();
    expect(fakeLoader.loads.map(l => l.module)).toEqual(['b', 'c']);
  });

  it('another version stored since: it is left to the pass, which applies that one', async () => {
    const three = filesOf('a', '3.0.0');
    let entry: unknown;
    onceStored('c', async () => {
      await rig.publish('a', three, '3.0.0');
      entry = rig.entry('a');
    });
    const { updated } = await m.updateAllModules();
    expect(updated.map(u => u.applied?.outcome)).toEqual(['deferred', 'applied', 'applied']);
    expect(updated[0].applied?.text).toBe("a 2.0.0 was updated. This machine applies the database's current version of a at its next pass (the database's version changed while it was being applied).");
    expect(inPlace()).toEqual(['1.0.0', '2.0.0', '2.0.0']);
    expect(rig.entry('a')).toEqual(entry);
    await moduleApply.modulePassStep({ tag0: '1:ALPHA' });
    expect(rig.live('a')).toEqual(three);
  });
});

describe('P2: a pass between two publishes of the press', () => {
  it('leaves the stored module alone, and the press applies it with the others', async () => {
    const update = m.updateModule.bind(m);
    const after: unknown[] = [];
    vi.spyOn(m, 'updateModule').mockImplementation(async (name, later) => {
      const out = await update(name, later);
      await moduleApply.modulePassStep({ tag0: '1:ALPHA' });
      after.push([out.success, inPlace(), fakeLoader.compileCalls]);
      return out;
    });
    const { updated } = await m.updateAllModules();
    expect(after).toEqual(NAMES.map(() => [true, ['1.0.0', '1.0.0', '1.0.0'], 0]));
    expect(updated.map(u => u.applied?.outcome)).toEqual(['applied', 'applied', 'applied']);
    expect(fakeLoader.compileCalls).toBe(1);
  });
});
