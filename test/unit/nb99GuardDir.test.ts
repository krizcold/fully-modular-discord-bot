import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DATA_ROOT, dataPath } from '../../src/utils/dataRoot';

// NB99 test 2: the crash guard's file is in the folder SMDB_GUARD_DIR names, for its three users: safety-check.js, the
// crash recorder of start.sh and updateSafety.ts. The two scripts run from a copy whose /data is the test's data root.

const repo = path.resolve(__dirname, '..', '..');
const root = DATA_ROOT.replace(/\\/g, '/');
const atRoot = (text: string): string => text.replace(/\/data(?=["'/])/g, root);
const read = (name: string): string => fs.readFileSync(path.join(repo, name), 'utf8');

const guardDir = dataPath('nb99-guard');
const guardFile = path.join(guardDir, 'update-safety.json');
const rootFile = dataPath('update-safety.json');
const json = (file: string): any => JSON.parse(fs.readFileSync(file, 'utf8'));
const crashes = (n: number): object => ({ crashHistory: Array.from({ length: n }, () => ({ timestamp: Date.now(), exitCode: 1, signal: null })) });

function run(args: string[], guard: string | null): number | null {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.SMDB_GUARD_DIR;
  if (guard !== null) env.SMDB_GUARD_DIR = guard;
  const out = spawnSync(process.execPath, args, { env, encoding: 'utf8' });
  expect(out.stderr).toBe('');
  return out.status;
}

function safetyCheck(guard: string | null): number | null {
  const script = dataPath('nb99-safety-check.js');
  fs.writeFileSync(script, atRoot(read('safety-check.js')));
  return run([script], guard);
}

function recordCrash(guard: string | null): number | null {
  const js = /RECORD_CRASH_JS='\n([\s\S]*?)\n'\n/.exec(read('start.sh'))?.[1];
  expect(js).toBeTruthy();
  return run(['-e', atRoot(js!), '7'], guard);
}

async function freshSafety(guard: string | null) {
  if (guard === null) delete process.env.SMDB_GUARD_DIR;
  else process.env.SMDB_GUARD_DIR = guard;
  vi.resetModules();
  return (await import('../../src/utils/updateSafety')).getSafetyManager();
}

beforeEach(() => {
  fs.mkdirSync(guardDir, { recursive: true });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  delete process.env.SMDB_GUARD_DIR;
  vi.restoreAllMocks();
  fs.rmSync(guardDir, { recursive: true, force: true });
  fs.rmSync(rootFile, { force: true });
});

describe('the crash guard with SMDB_GUARD_DIR set', () => {
  it('safety-check.js: an empty folder answers 0 while the data root holds a file that says safe mode', () => {
    fs.writeFileSync(rootFile, JSON.stringify({ safeMode: true }));
    expect(safetyCheck(guardDir)).toBe(0);
    expect(json(guardFile).safeMode).toBe(false);
    expect(json(rootFile)).toEqual({ safeMode: true });
  });

  it('safety-check.js: safe mode in the folder answers 2, and so do three crashes', () => {
    fs.writeFileSync(guardFile, JSON.stringify({ safeMode: true }));
    expect(safetyCheck(guardDir)).toBe(2);
    fs.writeFileSync(guardFile, JSON.stringify(crashes(2)));
    expect(safetyCheck(guardDir)).toBe(0);
    fs.writeFileSync(guardFile, JSON.stringify(crashes(3)));
    expect(safetyCheck(guardDir)).toBe(2);
    expect(json(guardFile).safeMode).toBe(true);
    expect(fs.existsSync(rootFile)).toBe(false);
  });

  it("start.sh's crash recorder adds the crash to the file there", () => {
    fs.writeFileSync(guardFile, JSON.stringify(crashes(1)));
    expect(recordCrash(guardDir)).toBe(0);
    expect(json(guardFile).crashHistory.map((c: any) => c.exitCode)).toEqual([1, 7]);
    expect(fs.existsSync(rootFile)).toBe(false);
  });

  it('updateSafety.ts reads and writes the file there', async () => {
    fs.writeFileSync(guardFile, JSON.stringify(crashes(2)));
    const safety = await freshSafety(guardDir);
    safety.recordCrash(1, null);
    expect(safety.isInSafeMode()).toBe(true);
    expect(json(guardFile)).toMatchObject({ safeMode: true, crashCount: 1 });
    expect(fs.existsSync(rootFile)).toBe(false);
  });
});

describe('the crash guard with SMDB_GUARD_DIR unset', () => {
  it('keeps the file in the data root for its three users', async () => {
    expect(recordCrash(null)).toBe(0);
    expect(recordCrash(null)).toBe(0);
    (await freshSafety(null)).recordCrash(1, null);
    expect(json(rootFile).crashHistory).toHaveLength(3);
    expect(safetyCheck(null)).toBe(2);
    expect(fs.readdirSync(guardDir)).toEqual([]);
  });
});

describe('the image', () => {
  it('keeps the file in /app, which a new container starts without', () => {
    expect(read('Dockerfile').split('\n')).toContain('ENV SMDB_GUARD_DIR=/app');
    for (const name of ['docker-compose.yml', 'docker-compose.standalone.yml', 'docker-compose.remote.yml']) {
      expect(read(name)).not.toMatch(/target: \/app\s*$|:\/app\s*$/m);
    }
  });
});
