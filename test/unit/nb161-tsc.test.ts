import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// NB161, J7: several changes applied together with the project's own tsc over production's three module trees and
// tsconfigprod.json's incremental record, as nb45ReinstallEmit.test.ts runs it.

vi.mock('../../src/bot/internalSetup/utils/moduleReloader', async orig => {
  const real = await orig<any>();
  const { reloaderMock } = await import('../helpers/nb6FakeLoader');
  return { ...real, ...reloaderMock };
});

import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';
import { spawnSync } from 'child_process';
import { applyRig, fakeLoader, reloaderFakes } from '../helpers/nb6ApplyRig';
import { applyModuleChanges, type ModuleChange } from '../../src/bot/internalSetup/utils/moduleApply';
import { parseDiagnostics } from '../../src/bot/internalSetup/utils/moduleReloader';

const rig = applyRig();
const fakes = { ...reloaderFakes };
const PROD_TSCONFIG = {
  compilerOptions: {
    target: 'ES2020', module: 'CommonJS', rootDir: './build', outDir: 'dist', strict: true, skipLibCheck: true,
    incremental: true, tsBuildInfoFile: './dist/.tsbuildinfo', types: [],
  },
  include: ['./build/**/*.ts'],
};

beforeEach(async () => {
  await rig.setup();
  fs.writeFileSync(path.join(rig.state.root, 'tsconfig.json'), JSON.stringify(PROD_TSCONFIG));
  const tsc = createRequire(__filename).resolve('typescript/bin/tsc');
  reloaderFakes.recompileTypeScript = async () => {
    fakeLoader.compileCalls += 1;
    const run = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.json', '--pretty', 'false'], { cwd: rig.state.root, encoding: 'utf8' });
    const diagnostics = parseDiagnostics(run.stdout, rig.state.root);
    return { success: run.status === 0, duration: 0, diagnostics, ...(run.status === 0 ? {} : { error: run.stdout + run.stderr }) };
  };
});
afterEach(async () => {
  Object.assign(reloaderFakes, fakes);
  await rig.teardown();
});

const A = (version: string, fields: string, extra = '') => ({ 'module.json': JSON.stringify({ name: 'a', version }), 'types.ts': `export interface Shape { ${fields} }\n`, 'same.ts': 'export const same = 1;\n', 'index.ts': `export const v = '${version}';\n${extra}` });
const B = (version: string, value: string) => ({ 'module.json': JSON.stringify({ name: 'b', version }), 'index.ts': `import type { Shape } from '../a/types';\nexport const shape: Shape = ${value};\n` });

async function change(module: string, files: Record<string, string>, version: string): Promise<ModuleChange> {
  return { module, to: await rig.publish(module, files, version), source: 'rows', displaced: 'backups', reason: 'update', tag: '1:ALPHA', version, updatedBy: 'ALPHA/p' };
}
const outcomes = async (changes: ModuleChange[]) => (await applyModuleChanges(changes)).map(r => (r.status === 'fulfilled' ? r.value.outcome : 'rejected'));
const emitted = () => ['a', 'b'].map(name => Object.keys(rig.dist(name) ?? {}).sort());

it('J7: a module that uses a type of another, both updated: one compile and both dist folders whole; with that other one broken, it is judged by the second compile', async () => {
  await rig.inPlace('a', A('1.0.0', 'one: number;'));
  await rig.inPlace('b', B('1.0.0', '{ one: 1 }'));
  // same.ts never changes: the compiler writes it again only when its record went with the folder.
  const whole = [['index.js', 'same.js', 'types.js'], ['index.js']];
  expect(emitted()).toEqual(whole);

  const both = [await change('a', A('2.0.0', 'two: number;'), '2.0.0'), await change('b', B('2.0.0', '{ two: 2 }'), '2.0.0')];
  fakeLoader.compileCalls = 0;
  expect(await outcomes(both)).toEqual(['applied', 'applied']);
  expect(fakeLoader.compileCalls).toBe(1);
  expect(emitted()).toEqual(whole);
  expect(rig.dist('b')!['index.js']).toContain('two: 2');

  const broken = [await change('a', A('3.0.0', 'three: number;', 'const bad: number = "x";\n'), '3.0.0'), await change('b', B('3.0.0', '{ three: 3 }'), '3.0.0')];
  fakeLoader.loads = [];
  expect(await outcomes(broken)).toEqual(['failed', 'failed']);
  expect(emitted()).toEqual(whole);
  expect(rig.dist('a')!['index.js']).toContain('2.0.0');
  expect(rig.dist('b')!['index.js']).toContain('two: 2');
  expect(fakeLoader.loads.map(l => l.sha)).toEqual([both[0].to, both[1].to]);
});
