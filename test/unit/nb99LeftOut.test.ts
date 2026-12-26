import fs from 'fs';
import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// NB99 test 3, the modules left out: the real loader, registry and reload marks over module folders of the test.

const dirs = vi.hoisted(() => ({ modules: '' }));
vi.mock('../../src/bot/internalSetup/utils/pathHelpers', async orig => ({
  ...(await orig<any>()), getModulesDir: () => dirs.modules, getSourceModulesDir: () => dirs.modules,
}));

import { dataPath } from '../../src/utils/dataRoot';
import { filesThatDidNotLoad, ModuleLoader } from '../../src/bot/internalSetup/utils/moduleLoader';
import { getModuleRegistry } from '../../src/bot/internalSetup/utils/moduleRegistry';
import { leftOutModules, markReloading, unmarkReloading } from '../../src/bot/internalSetup/utils/moduleReloader';

const INSTALLED = dataPath('global', 'appstore', 'installed.json');
const GOOD = 'module.exports = { default: { name: "x", id: "x" } };';
const BAD = 'throw new Error("boom\\nat a line");';
let round = 0;

function install(...names: string[]): void {
  fs.mkdirSync(path.dirname(INSTALLED), { recursive: true });
  fs.writeFileSync(INSTALLED, JSON.stringify({ modules: Object.fromEntries(names.map(name => [name, { installedVersion: '1.0.0' }])) }));
}

function write(name: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries({ 'module.json': JSON.stringify({ name }), ...files })) {
    const target = path.join(dirs.modules, name, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}

async function load(name: string, manifest: object = {}): Promise<void> {
  const loader = new ModuleLoader();
  getModuleRegistry().register(await loader.loadModule({ name, version: '1.0.0', ...manifest } as any, path.join(dirs.modules, name)));
}

beforeEach(() => {
  dirs.modules = dataPath(`modules-${++round}`);
  fs.rmSync(INSTALLED, { force: true });
  for (const module of getModuleRegistry().getAllModules()) getModuleRegistry().unregister(module.manifest.name);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('the modules left out', () => {
  it('none on a bot with no installed list and modules that load whole', async () => {
    write('good', { 'commands/a.js': GOOD, 'panels/a.js': GOOD });
    await load('good');
    expect(leftOutModules()).toEqual({ modules: [], partOf: [] });
  });

  it('an installed module the registry does not hold is named whole', async () => {
    write('good', { 'commands/a.js': GOOD });
    await load('good');
    install('good', 'poll');
    expect(leftOutModules()).toEqual({ modules: ['poll'], partOf: [] });
  });

  it.each([
    ['a command', 'commands/a.js', {}],
    ['an event handler', 'events/clientReady/a.js', {}],
    ['a panel', 'panels/a.js', {}],
    ['an export', 'api.js', { exports: { api: './api.js#api', more: './api.js#more' } }],
    ['the hooks', 'hooks.js', {}],
  ])('a registered module of which %s threw at its import is named in part', async (_what, file, manifest) => {
    write('quiz', { [file]: BAD });
    install('quiz');
    await load('quiz', manifest);
    expect(leftOutModules()).toEqual({ modules: [], partOf: ['quiz'] });
    expect(filesThatDidNotLoad('quiz')).toEqual([{ file, error: 'boom' }]);
  });

  it('a later load of the module starts its list again', async () => {
    write('quiz', { 'panels/a.js': BAD });
    await load('quiz');
    fs.rmSync(path.join(dirs.modules, 'quiz', 'panels'), { recursive: true });
    await load('quiz');
    expect(leftOutModules().partOf).toEqual([]);
  });

  it('a disabled module and one being reloaded are not named', async () => {
    write('off', { 'module.json': JSON.stringify({ name: 'off', enabled: false }) });
    fs.mkdirSync(path.join(dirs.modules, 'away.disabled'), { recursive: true });
    write('quiz', { 'panels/a.js': BAD });
    await load('quiz');
    install('off', 'away', 'poll', 'quiz');
    markReloading('poll');
    markReloading('quiz');
    try {
      expect(leftOutModules()).toEqual({ modules: [], partOf: [] });
    } finally {
      unmarkReloading('poll');
      unmarkReloading('quiz');
    }
    expect(leftOutModules()).toEqual({ modules: ['poll'], partOf: ['quiz'] });
  });
});
