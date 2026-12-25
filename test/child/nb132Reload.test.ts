import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runScenario } from '../helpers/child';

// NB132: a module whose files changed on the disk runs its new code after a hot load, on the compiled dist under Node's
// own require, where require.cache answers an import (vitest answers `import` itself).

interface Answers {
  command: string | null;
  helper: string | null;
  json: string | null;
  event: string[];
  panel: string | null;
  export: string | null;
  hookSharesState: boolean;
}
interface Step {
  load: { success: boolean; error: string | null; notRunning: boolean };
  answers: Answers;
  trace: string[];
  failures: string[];
}
interface Bulk {
  load: { success: boolean; reloaded: string[]; failed: unknown[] };
  a: Answers;
  b: Answers;
  oneHelper: boolean;
  trace: string[];
}

const all = (version: string): Answers => ({ command: version, helper: version, json: version, event: [version], panel: version, export: version, hookSharesState: true });
const NOTHING: Answers = { command: null, helper: null, json: null, event: [], panel: null, export: null, hookSharesState: false };
const OK = { success: true, error: null, notRunning: false };

describe('NB132: a hot load under Node', () => {
  let steps: Record<string, Step>;
  let bulk: Record<string, Bulk>;
  let dataDir = '';
  beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smdb-child-'));
    const { result } = await runScenario<any>('nb132Reload.cjs', [], dataDir);
    steps = result;
    bulk = result;
  });
  afterAll(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  it('the first load: every part answers version one, from one helper', () => {
    expect(steps.first).toEqual({ load: OK, answers: all('one'), trace: ['a import one', 'a onLoad one'], failures: [] });
  });

  it('files that became version two: every part answers two, and onUnload of one ran once, before any code of two', () => {
    expect(steps.updated).toEqual({ load: OK, answers: all('two'), trace: ['a onUnload one', 'a import two', 'a onLoad two'], failures: [] });
  });

  it('a version whose command throws at its import: that file alone is missing, and no part of the version before answers', () => {
    expect(steps.importThrows.load).toEqual(OK);
    expect(steps.importThrows.failures).toEqual(['ask.js']);
    expect(steps.importThrows.answers).toEqual({ ...NOTHING, event: ['three'], panel: 'three', export: 'three' });
  });

  it('the previous version after it answers as itself', () => {
    expect(steps.backAfterImport).toEqual({ load: OK, answers: all('two'), trace: ['a onUnload three', 'a import two', 'a onLoad two'], failures: [] });
  });

  it('a version whose load throws: the answer says that the module does not run, and nothing of either version answers', () => {
    expect(steps.loadThrows.load).toEqual({ success: false, error: expect.stringMatching(/^ENOTDIR/), notRunning: true });
    expect(steps.loadThrows.answers).toEqual(NOTHING);
    expect(steps.loadThrows.trace).toEqual(['a onUnload two', 'a import four']);
  });

  it('the previous version after a load that threw is not made of the files that load left', () => {
    expect(steps.backAfterLoad).toEqual({ load: OK, answers: all('two'), trace: ['a import two', 'a onLoad two'], failures: [] });
  });

  it('a reload whose load throws answers that the module does not run now, why, and what starts it again', () => {
    expect(steps.reloadThrows.load.success).toBe(false);
    expect(steps.reloadThrows.load.error).toMatch(/^a does not run now, because it failed to load \(ENOTDIR.*\)\. Reload it, update it or restart the bot to try again\.$/);
    expect(steps.reloadThrows.answers).toEqual(NOTHING);
  });

  it('an import without extension whose file became a folder, and a file again: every part answers its own version', () => {
    expect(steps.helperFile).toEqual({ load: OK, answers: all('one'), trace: ['c import one', 'c onLoad one'], failures: [] });
    expect(steps.helperFolder).toEqual({ load: OK, answers: all('two'), trace: ['c onUnload one', 'c import two', 'c onLoad two'], failures: [] });
    expect(steps.helperFileAgain).toEqual({ load: OK, answers: all('three'), trace: ['c onUnload two', 'c import three', 'c onLoad three'], failures: [] });
  });

  it('two modules at once, one importing a file of the other: both answer the new version from one helper', () => {
    for (const version of ['six', 'seven']) {
      const run = bulk[`bulk-${version}`];
      expect(run.load).toEqual({ success: true, reloaded: ['b', 'a'], failed: [] });
      expect(run.a).toEqual(all(version));
      expect(run.b).toEqual({ ...all(version), hookSharesState: false });
      expect(run.oneHelper).toBe(true);
      expect(run.trace.filter(line => line === `a import ${version}`)).toHaveLength(1);
    }
    expect(bulk['bulk-seven'].trace.slice(0, 2)).toEqual(['b onUnload six', 'a onUnload six']);
  });
});
