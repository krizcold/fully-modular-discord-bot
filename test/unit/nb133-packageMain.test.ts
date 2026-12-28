import fs from 'fs';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { foldersOnOldMain, ModuleLoader } from '../../src/bot/internalSetup/utils/moduleLoader';
import { dropModuleFiles, foldersWithOldMain } from '../../src/bot/internalSetup/utils/moduleFileCache';

// NB133: Node keeps each package.json it read, or found missing, for the life of the process, so a folder of a module
// whose `main` changed still resolves by the old one. The folders are read with Node's own require.

let root = '';
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
};
const main = (folder: string, file: string | null) => (file === null
  ? fs.rmSync(path.join(root, folder, 'package.json'), { force: true })
  : write(`${folder}/package.json`, JSON.stringify({ main: file })));

/** One load as the loader does it: what `require` of the folder gives, and the folders named after it. */
function load(folder?: string): [unknown, string[]] {
  dropModuleFiles(root);
  const required = folder === undefined ? undefined : createRequire(path.join(root, 'index.js'))(`./${folder}`);
  return [required, foldersWithOldMain(root)];
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nb133-main-')));
  for (const name of ['one', 'two', 'index']) write(`lib/${name}.js`, `module.exports = '${name}';\n`);
  main('lib', 'one.js');
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

it('a main that changed: Node keeps the old one, and every load names the folder until the main is the old one again', () => {
  expect(load('lib')).toEqual(['one', []]);
  expect(load('lib')).toEqual(['one', []]);
  main('lib', './two');
  expect(load('lib')).toEqual(['one', ['lib']]);
  expect(load('lib')).toEqual(['one', ['lib']]);
  main('lib', 'one.js');
  expect(load('lib')).toEqual(['one', []]);
});

it('a package.json that was taken away, and one that was added, are named too', () => {
  write('bare/index.js', "module.exports = 'index';\n");
  write('bare/two.js', "module.exports = 'two';\n");
  expect(load('lib')).toEqual(['one', []]);
  expect(load('bare')).toEqual(['index', []]);
  main('lib', null);
  main('bare', 'two.js');
  expect(load('bare')).toEqual(['index', ['bare', 'lib']]);
});

it('a package.json Node had not read, or that changed in another field: nothing is named', () => {
  expect(load()).toEqual([undefined, []]);
  main('lib', 'two.js');
  expect(load('lib')).toEqual(['two', []]);
  write('lib/package.json', JSON.stringify({ main: 'two.js', version: '2.0.0' }));
  expect(load('lib')).toEqual(['two', []]);
});

it('a package.json with no main, to which one is added, is named', () => {
  write('bare/index.js', "module.exports = 'index';\n");
  write('bare/two.js', "module.exports = 'two';\n");
  write('bare/package.json', '{}');
  expect(load('bare')).toEqual(['index', []]);
  main('bare', 'two.js');
  expect(load('bare')).toEqual(['index', ['bare']]);
});

it('an empty main is no main: a folder that gets one is not named, also beside a file with its name', () => {
  write('bare/index.js', "module.exports = 'index';\n");
  write('bare.js', "module.exports = 'the file';\n");
  write('bare/package.json', '{}');
  expect(load()).toEqual([undefined, []]);
  main('bare', '');
  expect(load()).toEqual([undefined, []]);
});

it('a main that changed to one Node resolves to the same file: nothing is named', () => {
  write('bare/index.js', "module.exports = 'index';\n");
  write('lib/sub/index.js', "module.exports = 'sub';\n");
  main('lib', 'sub/index.js');
  expect(load('bare')).toEqual(['index', []]);
  expect(load('lib')).toEqual(['sub', []]);
  main('bare', 'not-there.js');
  main('lib', './sub');
  expect(load('bare')).toEqual(['index', []]);
  expect(load('lib')).toEqual(['sub', []]);
});

it('a folder in a folder is named by its path in the module', () => {
  for (const name of ['one', 'two']) write(`lib/deep/${name}.js`, `module.exports = '${name}';\n`);
  main('lib/deep', 'one.js');
  expect(load('lib/deep')).toEqual(['one', []]);
  main('lib/deep', 'two.js');
  expect(load('lib/deep')).toEqual(['one', ['lib/deep']]);
});

it('a module folder that cannot be read is said, and nothing is named', () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const gone = path.join(root, 'gone');
  expect(foldersWithOldMain(gone)).toEqual([]);
  expect(error.mock.calls).toEqual([[`[ModuleLoader] Could not check the package.json files in ${gone}:`, expect.objectContaining({ code: 'ENOENT' })]]);
});

it('to check a folder no code requires does not make Node keep its package.json', () => {
  write('bare/index.js', "module.exports = 'index';\n");
  write('bare/two.js', "module.exports = 'two';\n");
  load();
  load();
  main('lib', 'two.js');
  main('bare', 'two.js');
  const required = createRequire(path.join(root, 'index.js'));
  expect([required('./lib'), required('./bare')]).toEqual(['two', 'two']);
});

it('the loader notes the folders of a load that throws as well', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const loadModule = () => new ModuleLoader().loadModule({ name: 'm' } as any, root);
  write('panels', 'not a folder');
  await expect(loadModule()).rejects.toThrow(/ENOTDIR/);
  createRequire(path.join(root, 'index.js'))('./lib');
  fs.rmSync(path.join(root, 'panels'));
  main('lib', 'two.js');
  dropModuleFiles(root);
  await loadModule();
  expect(foldersOnOldMain('m')).toEqual(['lib']);
});
