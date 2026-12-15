import { execFileSync, spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { endTree } from '../helpers/endTree.mjs';
import { pastBudget, strykerClock } from '../mutation/control.mjs';
import { dryNotes, readCosts, readReach } from '../mutation/reach.mjs';
import { lockOf, setLines } from '../mutation/resume.mjs';
import { confirmed, endedByBound, type MutantRecord } from '../mutation/verdict.mjs';

// The command every mutant run executes (mutation/runner.mjs), against a
// stand-in for vitest that records how it was called and fails the tiers it is
// told to; and the time check of the run with no mutant after the reruns.

const root = path.resolve(__dirname, '..', '..');

interface Call { project: string; args: string[]; scale: string | null; mutant: string | null; include: string[] | null; coverage: string | null; pid: number }

// fail: the tiers, or the test files, whose runs fail; hang: the test files whose runs never end; slow: the test files
// (or 'related', a run of every related file) whose runs take 3 s before they end as they would; report: the test files
// a run with no mutant lists in its JSON report, one after another, each 10 ms with 10 ms between them.
function fakeVitest(fail: string[], hang: string[] = [], slow: string[] = [], report: string[] = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smdb-runner-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = path.join(dir, 'calls.jsonl');
  const script = path.join(dir, 'vitest.cjs');
  fs.writeFileSync(script, [
    "const fs = require('fs');",
    'const args = process.argv.slice(2);',
    "const project = args[args.indexOf('--project') + 1];",
    'const listed = process.env.SMDB_MUTATION_INCLUDE;',
    "const include = listed ? JSON.parse(fs.readFileSync(listed, 'utf8')) : null;",
    'const coverage = process.env.SMDB_MUTATION_COVERAGE ?? null;',
    `fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ project, args, scale: process.env.SMDB_TEST_TIME_SCALE ?? null, mutant: process.env.__STRYKER_ACTIVE_MUTANT__ ?? null, include, coverage, pid: process.pid }) + '\\n');`,
    `const report = ${JSON.stringify(report)};`,
    "const outputFile = (args.find(arg => arg.startsWith('--outputFile=')) ?? '').slice('--outputFile='.length);",
    "if (report.length > 0 && outputFile && process.env.__STRYKER_ACTIVE_MUTANT__ === 'none') {",
    '  const start = Date.now();',
    "  const testResults = report.map((name, i) => ({ name: require('path').join(process.cwd(), name), startTime: start + 20 * i + 10, endTime: start + 20 * i + 20, assertionResults: [{ status: 'passed', duration: 10 }] }));",
    '  fs.writeFileSync(outputFile, JSON.stringify({ startTime: start, testResults }));',
    '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * report.length + 20);',
    '}',
    `const fail = ${JSON.stringify(fail)};`,
    'const code = fail.includes(project) || (include ?? []).some(file => fail.includes(file)) ? 1 : 0;',
    `if ((include ?? []).some(file => ${JSON.stringify(hang)}.includes(file))) setInterval(() => {}, 1000);`,
    `else if ((include ?? ['related']).some(file => ${JSON.stringify(slow)}.includes(file))) setTimeout(() => process.exit(code), 3000);`,
    'else process.exit(code);',
    '',
  ].join('\n'));
  const out = path.join(dir, 'out');
  fs.mkdirSync(out);
  const read = (): Call[] => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Call) : []);
  return { script, out, read };
}

function runner(fake: { script: string; out: string }, pass: string, confirm: string, only: string[] = [], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [path.join(root, 'test', 'mutation', 'runner.mjs')], {
    encoding: 'utf8',
    env: {
      ...process.env, SMDB_MUTATION_VITEST: fake.script, SMDB_MUTATION_PASS: pass, SMDB_MUTATION_FILES: '["src/a.ts"]', SMDB_MUTATION_OUT: fake.out,
      SMDB_MUTATION_CONFIRM: confirm, SMDB_MUTATION_ONLY: JSON.stringify(only), SMDB_MUTATION_RUN: '', __STRYKER_ACTIVE_MUTANT__: '7', ...env,
    },
  });
}

// Every gate run here gets a stand-in for vitest that records each call and fails, and a bound on its time, so a check
// that broke and let the gate go on runs no real test.
function guarded(env: NodeJS.ProcessEnv = process.env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smdb-guard-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = path.join(dir, 'calls.jsonl');
  const script = path.join(dir, 'vitest.cjs');
  fs.writeFileSync(script, `require('fs').appendFileSync(${JSON.stringify(calls)}, 'called\\n');\nprocess.exit(1);\n`);
  return { env: { ...env, SMDB_MUTATION_VITEST: script, SMDB_STANDIN_CALLS: calls }, timeout: 300_000, called: () => fs.existsSync(calls) };
}

describe('a mutant run', () => {
  it('stops at the first failing test and tier, at vitest\'s own time limits, in an order no earlier run chose', () => {
    const fake = fakeVitest(['integration']);
    expect(runner(fake, 'b', '').status).toBe(1);
    const calls = fake.read();
    expect(calls.map(call => call.project)).toEqual(['integration']);
    expect(calls[0]).toMatchObject({ scale: '1', mutant: '7' });
    expect(calls[0].args).toEqual(expect.arrayContaining(['related', '../src/a.ts', '--bail=1', '--no-cache']));
  });

  it('gives every run with no mutant four times the time, as a rerun alone, and a mutant run of pass A or B the config\'s', () => {
    const dry = { __STRYKER_ACTIVE_MUTANT__: 'none', SMDB_MUTATION_FILES: '["test/mutation/control.mjs"]' };
    const sets = { ...dry, SMDB_MUTATION_SETS: JSON.stringify([{ files: ['unit/a.test.ts'], ms: 60_000 }]) };
    const runs: [string, string, string[], NodeJS.ProcessEnv, string[]][] = [
      ['pass A with no mutant', 'a', [], dry, ['fast']],
      ['pass B with no mutant', 'b', [], dry, ['integration', 'child']],
      ['alone-a', 'a', [], sets, ['fast']],
      ['named files with no mutant', 'b', ['child/c.test.ts'], dry, ['child']],
    ];
    for (const [what, pass, only, env, tiers] of runs) {
      const fake = fakeVitest([]);
      expect(runner(fake, pass, '', only, env).status, what).toBe(0);
      expect(fake.read().map(call => [call.project, call.scale]), what).toEqual(tiers.map(project => [project, '4']));
    }
    for (const pass of ['a', 'b']) {
      const fake = fakeVitest([]);
      expect(runner(fake, pass, '').status, pass).toBe(0);
      expect(fake.read().map(call => [call.mutant, call.scale]), pass).toEqual((pass === 'a' ? ['fast'] : ['integration', 'child']).map(() => ['7', '1']));
    }
  });

  it('refuses, before any mutant, a file that holds a way to /data as the pass copied it', () => {
    const fake = fakeVitest([]);
    // The id touched.mjs gives every run with no mutant.
    const run = runner(fake, 'a', '', [], { __STRYKER_ACTIVE_MUTANT__: 'none', SMDB_MUTATION_FILES: '["src/utils/dataRoot.ts"]' });
    expect(run.status).toBe(1);
    expect(fs.readFileSync(path.join(fake.out, 'dry-refused.txt'), 'utf8')).toMatch(/^src\/utils\/dataRoot\.ts: it reads DATA_DIR or holds a fixed root \('\/data' or '\/app', or a path under either\)/);
    expect(fake.read()).toEqual([]);
  });

  it('refuses, before any mutant, a file it cannot read, as it may hold such a way', () => {
    const fake = fakeVitest([]);
    // A dir in a file's place: every platform fails to read it as one.
    const run = runner(fake, 'a', '', [], { __STRYKER_ACTIVE_MUTANT__: undefined, SMDB_MUTATION_FILES: '["src/utils", "src/utils/dataRoot.ts"]' });
    expect(run.status).toBe(1);
    expect(fs.readFileSync(path.join(fake.out, 'dry-refused.txt'), 'utf8'))
      .toMatch(/^src\/utils\/dataRoot\.ts: it reads DATA_DIR .*; src\/utils: it could not be read, so it was not checked for a way to a fixed root\n$/);
    expect(fake.read()).toEqual([]);
  });

  it.runIf(process.platform === 'win32')('names a command line too long to start vitest in the run\'s log', () => {
    const fake = fakeVitest([]);
    const files: string[] = [];
    while (JSON.stringify(files).length < 32_500) files.push(`src/${'x'.repeat(40)}${files.length}.ts`);
    expect(runner(fake, 'a', '', [], { SMDB_MUTATION_FILES: JSON.stringify(files) }).status).toBe(1);
    expect(fs.readFileSync(path.join(fake.out, '7-fast.log'), 'utf8')).toMatch(/^runner\.mjs could not start vitest: /);
    expect(fake.read()).toEqual([]);
  });

  it('reruns pass A\'s tests with four times the time', () => {
    const fake = fakeVitest([]);
    expect(runner(fake, 'a', '1').status).toBe(0);
    const calls = fake.read();
    expect(calls.map(call => call.project)).toEqual(['fast']);
    expect(calls[0]).toMatchObject({ scale: '4', mutant: '7' });
    expect(calls[0].args).toEqual(expect.arrayContaining(['related', '--bail=1']));
  });

  it('reruns only the test files given, each in its tier, stopping at the first failure', () => {
    const only = ['integration/store.test.ts', 'child/nodeIdentity.test.ts', 'child/takeover.test.ts'];
    const failing = fakeVitest(['integration']);
    expect(runner(failing, 'b', '1', only).status).toBe(1);
    expect(failing.read().map(call => call.project)).toEqual(['integration']);

    const passing = fakeVitest([]);
    expect(runner(passing, 'b', '1', only).status).toBe(0);
    const calls = passing.read();
    expect(calls.map(call => [call.project, call.scale])).toEqual([['integration', '4'], ['child', '4']]);
    // The names reach vitest.config.ts in a file, never on the command line, where vitest takes every path holding one.
    expect(calls.map(call => [call.args[0], call.include])).toEqual([['run', ['integration/store.test.ts']], ['run', ['child/nodeIdentity.test.ts', 'child/takeover.test.ts']]]);
    for (const call of calls) expect(call.args.filter(arg => arg.endsWith('.test.ts'))).toEqual([]);
    for (const call of calls) expect(call.args).toContain('--bail=1');
  });

  it('runs the files given with no mutant together, one vitest run per tier, recording no reach', () => {
    const only = ['integration/store.test.ts', 'integration/vault.test.ts', 'child/nodeIdentity.test.ts', 'child/takeover.test.ts'];
    const dry = { __STRYKER_ACTIVE_MUTANT__: 'none', SMDB_MUTATION_FILES: '["test/mutation/control.mjs"]' };
    const passing = fakeVitest([]);
    expect(runner(passing, 'b', '1', only, dry).status).toBe(0);
    const calls = passing.read();
    expect(calls.map(call => [call.project, call.scale, call.include, call.coverage])).toEqual([
      ['integration', '4', [only[0], only[1]], null],
      ['child', '4', [only[2], only[3]], null],
    ]);
    expect(calls.map(call => call.args.find(arg => arg.startsWith('--outputFile=')))).toEqual(['dry-integration', 'dry-child'].map(name => `--outputFile=${path.join(passing.out, name)}.json`));

    const failing = fakeVitest(['integration/vault.test.ts']);
    expect(runner(failing, 'b', '1', only, dry).status).toBe(1);
    expect(failing.read().map(call => call.include)).toEqual([[only[0], only[1]]]);
  });

  it('runs, to check what a pass counted, each set given in a vitest run of its own, and passes whatever they do', () => {
    const sets = [['unit/a.test.ts'], ['unit/b.test.ts', 'unit/c.test.ts'], ['unit/c.test.ts']];
    const fake = fakeVitest(['unit/b.test.ts']);
    const run = runner(fake, 'a', '1', [], {
      __STRYKER_ACTIVE_MUTANT__: 'none', SMDB_MUTATION_SETS: JSON.stringify(sets.map(files => ({ files, ms: 60_000 }))), SMDB_MUTATION_FILES: '["test/mutation/control.mjs"]',
    });
    expect(run.status).toBe(0);
    const calls = fake.read();
    expect(calls.map(call => [call.project, call.scale, call.include, call.coverage, call.args[0]])).toEqual(sets.map(files => ['fast', '4', files, null, 'run']));
    const runs = JSON.parse(fs.readFileSync(path.join(fake.out, 'dry-alone.json'), 'utf8')) as { files: string[]; code: number; ms: number }[];
    expect(runs.map(({ files, code }) => [files, code])).toEqual([[sets[0], 0], [sets[1], 1], [sets[2], 0]]);
    for (const { ms } of runs) expect(ms).toBeGreaterThanOrEqual(0);
    expect(fs.existsSync(path.join(fake.out, 'dry-alone-1.log'))).toBe(true);
    expect(fs.existsSync(path.join(fake.out, 'dry-alone-1.include.json'))).toBe(true);
    expect(fs.existsSync(path.join(fake.out, 'dry-ms.txt'))).toBe(true);
    // And a line per finished set, which a resume reads (resume.mjs setLines).
    expect(setLines(fs.readFileSync(path.join(fake.out, 'checks.jsonl'), 'utf8'))).toEqual({ lines: runs.map(({ files, code, ms }) => ({ key: JSON.stringify(files), files, code, ms })), problem: '' });
  });

  it('starts no set once the gate that started the run is gone, so a killed gate leaves no set to run twice', () => {
    const sets = [{ files: ['unit/a.test.ts'], ms: 60_000 }];
    const gone = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
    const env = { __STRYKER_ACTIVE_MUTANT__: 'none', SMDB_MUTATION_SETS: JSON.stringify(sets), SMDB_MUTATION_FILES: '["test/mutation/control.mjs"]' };
    const dead = fakeVitest([]);
    expect(runner(dead, 'a', '', [], { ...env, SMDB_MUTATION_GATE_PID: gone.stdout }).status).toBe(1);
    expect(dead.read()).toEqual([]);
    expect(fs.existsSync(path.join(dead.out, 'checks.jsonl'))).toBe(false);
    const live = fakeVitest([]);
    expect(runner(live, 'a', '', [], { ...env, SMDB_MUTATION_GATE_PID: String(process.pid) }).status).toBe(0);
    expect(live.read()).toHaveLength(1);
    expect(fs.readdirSync(live.out).filter(name => /^runner-\d+\.json$/.test(name))).toEqual([]);
  });

  it('ends the set in flight once the gate is gone, with what it started, adds no line for it, and removes its runner file', { timeout: 60_000 }, async () => {
    const fake = fakeVitest([], ['unit/hang.test.ts']);
    const gate = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    onTestFinished(() => { gate.kill(); });
    const sets = [{ files: ['unit/hang.test.ts'], ms: 120_000 }, { files: ['unit/a.test.ts'], ms: 60_000 }];
    const child = spawn(process.execPath, [path.join(root, 'test', 'mutation', 'runner.mjs')], {
      stdio: 'ignore',
      env: {
        ...process.env, SMDB_MUTATION_VITEST: fake.script, SMDB_MUTATION_PASS: 'a', SMDB_MUTATION_FILES: '["test/mutation/control.mjs"]', SMDB_MUTATION_OUT: fake.out,
        SMDB_MUTATION_CONFIRM: '', SMDB_MUTATION_ONLY: '[]', SMDB_MUTATION_RUN: '', __STRYKER_ACTIVE_MUTANT__: 'none', SMDB_MUTATION_SETS: JSON.stringify(sets),
        SMDB_MUTATION_GATE_PID: String(gate.pid),
      },
    });
    const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
    onTestFinished(() => { if (child.exitCode === null && child.pid !== undefined) endTree(child.pid); });
    const until = Date.now() + 30_000;
    while (fake.read().length === 0 && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 100));
    expect(fake.read()).toHaveLength(1);
    const own = path.join(fake.out, `runner-${child.pid}.json`);
    expect(lockOf(fs.readFileSync(own, 'utf8'))?.pid).toBe(child.pid);
    gate.kill();
    const begun = Date.now();
    expect(await exited).toBe(1);
    expect(Date.now() - begun).toBeLessThan(10_000);
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const [hung] = fake.read();
    expect(alive(hung.pid)).toBe(false);
    expect(fake.read()).toHaveLength(1);
    expect(fs.existsSync(path.join(fake.out, 'checks.jsonl'))).toBe(false);
    expect(fs.existsSync(own)).toBe(false);
  });

  it('ends a set\'s run past its bound, with what it started, and counts it as failed', () => {
    const fake = fakeVitest([], ['unit/hang.test.ts']);
    const sets = [{ files: ['unit/hang.test.ts'], ms: 1500 }, { files: ['unit/a.test.ts'], ms: 60_000 }];
    const begun = Date.now();
    const run = runner(fake, 'a', '', [], { __STRYKER_ACTIVE_MUTANT__: 'none', SMDB_MUTATION_SETS: JSON.stringify(sets), SMDB_MUTATION_FILES: '["test/mutation/control.mjs"]' });
    expect(run.status).toBe(0);
    expect(Date.now() - begun).toBeLessThan(30_000);
    const runs = JSON.parse(fs.readFileSync(path.join(fake.out, 'dry-alone.json'), 'utf8')) as { files: string[]; code: number; ms: number }[];
    expect(runs.map(({ files, code }) => [files, code])).toEqual([[['unit/hang.test.ts'], 1], [['unit/a.test.ts'], 0]]);
    expect(runs[0].ms).toBeGreaterThanOrEqual(1400);
    expect(fs.readFileSync(path.join(fake.out, 'dry-alone-0.log'), 'utf8')).toMatch(/runner\.mjs ended vitest after 1500 ms, the bound on this run with no mutant/);
  });

  // Pass A's reach with what each file cost: mutant 7 reached the hung file, 8 the quick one, 9 the failing one, 6 the
  // slow one, and 5 every file. A 2 s start for the stand-in makes each bound 3 x 100 ms + 2000 ms.
  const costed = (out: string, costs: number[] | null = [100, 100, 100, 100]) => fs.writeFileSync(path.join(out, 'dry-reach.json'), JSON.stringify({
    files: ['unit/hang.test.ts', 'unit/a.test.ts', 'unit/fail.test.ts', 'unit/slow.test.ts'], unsure: [], reached: { 7: [0], 8: [1], 9: [2], 6: [3], 5: [0, 1, 2, 3] }, ...(costs ? { costs } : {}),
  }));
  const start = { SMDB_MUTATION_BOUND_START_MS: '2000' };
  const bound = (out: string, id: string) => path.join(out, `${id}-bound.json`);

  it('ends a pass A mutant run of named files at the bound their costs give, exits non-zero and marks it', { timeout: 120_000 }, () => {
    const fake = fakeVitest([], ['unit/hang.test.ts']);
    costed(fake.out);
    const begun = Date.now();
    expect(runner(fake, 'a', '', [], start).status).toBe(1);
    expect(Date.now() - begun).toBeLessThan(30_000);
    expect(fake.read().map(call => call.include)).toEqual([['unit/hang.test.ts']]);
    expect(JSON.parse(fs.readFileSync(bound(fake.out, '7'), 'utf8'))).toEqual({ ms: 2300, files: 1 });
    expect(fs.readFileSync(path.join(fake.out, '7-fast.log'), 'utf8')).toMatch(/runner\.mjs ended vitest after 2300 ms, the bound on this run\n/);
    // A slow run is ended the same way, though it would pass.
    const slow = fakeVitest([], [], ['unit/slow.test.ts']);
    costed(slow.out);
    expect(runner(slow, 'a', '', [], { ...start, __STRYKER_ACTIVE_MUTANT__: '6' }).status).toBe(1);
    expect(fs.existsSync(bound(slow.out, '6'))).toBe(true);
  });

  it('leaves a pass A mutant run that passes or fails within its bound its own exit, and no mark', () => {
    const fake = fakeVitest(['unit/fail.test.ts']);
    costed(fake.out);
    expect(runner(fake, 'a', '', [], { ...start, __STRYKER_ACTIVE_MUTANT__: '8' }).status).toBe(0);
    expect(runner(fake, 'a', '', [], { ...start, __STRYKER_ACTIVE_MUTANT__: '9' }).status).toBe(1);
    expect(fake.read().map(call => call.include)).toEqual([['unit/a.test.ts'], ['unit/fail.test.ts']]);
    expect(fs.readdirSync(fake.out).filter(name => name.endsWith('-bound.json'))).toEqual([]);
  });

  it('leaves a vitest that exited on its own as the bound fired its own exit, and no mark', { timeout: 120_000 }, () => {
    // A 300 ms bound, and the runner held 6 s after the start: the stand-in has exited when the bound's timer runs,
    // before the runner has seen the exit.
    const fake = fakeVitest(['unit/fail.test.ts']);
    costed(fake.out);
    const held = { SMDB_MUTATION_BOUND_START_MS: '0', SMDB_MUTATION_HOLD_MS: '6000' };
    expect(runner(fake, 'a', '', [], { ...held, __STRYKER_ACTIVE_MUTANT__: '9' }).status).toBe(1);
    expect(runner(fake, 'a', '', [], { ...held, __STRYKER_ACTIVE_MUTANT__: '8' }).status).toBe(0);
    expect(fake.read().map(call => call.include)).toEqual([['unit/fail.test.ts'], ['unit/a.test.ts']]);
    expect(fs.readdirSync(fake.out).filter(name => name.endsWith('-bound.json'))).toEqual([]);
    for (const id of ['9', '8']) expect(fs.readFileSync(path.join(fake.out, `${id}-fast.log`), 'utf8'), id).not.toMatch(/runner\.mjs ended vitest/);
  });

  // a2's dir: the links to the files each mutant's run in pass A took (7: the hung file, 6: the slow one, 9: the failing
  // one, 8: the quick one, 5: every file), and its own run with no mutant, which lists the four files.
  const FOUR = ['unit/hang.test.ts', 'unit/a.test.ts', 'unit/fail.test.ts', 'unit/slow.test.ts'];
  const a2Dir = (out: string) => {
    fs.writeFileSync(path.join(out, 'run-keys.json'), JSON.stringify({ 5: 'k5', 6: 'k6', 7: 'k7', 8: 'k8', 9: 'k9' }));
    fs.writeFileSync(path.join(out, 'taken.json'), JSON.stringify({ k5: FOUR, k6: [FOUR[3]], k7: [FOUR[0]], k8: [FOUR[1]], k9: [FOUR[2]] }));
  };
  const dryA2 = { __STRYKER_ACTIVE_MUTANT__: 'none', SMDB_MUTATION_FILES: '["test/mutation/control.mjs"]' };

  it("leaves, from a2's run with no mutant, what each of its files cost there", () => {
    const fake = fakeVitest([], [], [], FOUR);
    expect(runner(fake, 'a', '1', [], dryA2).status).toBe(0);
    const costs = readCosts(fake.out);
    expect(costs?.files).toEqual(FOUR);
    // Each file 10 ms with 10 ms gaps on both sides, the last to after the run: none less than 20 ms.
    for (const cost of costs?.costs ?? []) expect(cost).toBeGreaterThanOrEqual(20);
    expect(fake.read().map(call => [call.scale, call.include, call.coverage, call.args[0]])).toEqual([['4', null, null, 'related']]);
    // Only a run with no mutant leaves them; a run whose report gives no times leaves none.
    const quiet = fakeVitest([]);
    expect(runner(quiet, 'a', '1', [], dryA2).status).toBe(0);
    expect(readCosts(quiet.out)).toBeNull();
  });

  it('ends an a2 rerun of named files at four times what they cost there plus a minute, marks it, and counts it a confirmed timeout', { timeout: 120_000 }, () => {
    const fake = fakeVitest([], ['unit/hang.test.ts'], [], FOUR);
    a2Dir(fake.out);
    expect(runner(fake, 'a', '1', [], dryA2).status).toBe(0);
    const cost = readCosts(fake.out)?.costs?.[0] ?? NaN;
    expect(cost).toBeGreaterThanOrEqual(20);
    // A 2 s start for the stand-in, in place of the minute.
    const budget = 4 * cost + 2000;
    const begun = Date.now();
    expect(runner(fake, 'a', '1', [], start).status).toBe(1);
    expect(Date.now() - begun).toBeLessThan(30_000);
    expect(fake.read().map(call => [call.scale, call.include])).toEqual([['4', null], ['4', ['unit/hang.test.ts']]]);
    const mark = JSON.parse(fs.readFileSync(bound(fake.out, '7'), 'utf8'));
    expect(mark).toEqual({ ms: budget, files: 1 });
    expect(fs.readFileSync(path.join(fake.out, '7-fast.log'), 'utf8')).toMatch(new RegExp(`runner\\.mjs ended vitest after ${budget} ms, the bound on this run\\n`));
    // Stryker counts the exit as a kill; the gate reads the mark beside the a2 result as a timeout, which confirms it.
    const a2 = { id: '7', dir: 'a2', status: 'Killed', ...endedByBound('Killed', mark, true) };
    expect(a2.status).toBe('Timeout');
    const m: MutantRecord = { file: 'src/a.ts', location: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } }, mutator: 'x', original: 'a', replacement: 'b', gating: true,
      passes: { a: { id: '3', dir: 'a', status: 'Timeout' }, a2 } };
    expect(confirmed(m)).toEqual({ outcome: 'Timeout' });
    // One that passes or fails within its budget keeps its own exit and leaves no mark.
    expect(runner(fake, 'a', '1', [], { ...start, __STRYKER_ACTIVE_MUTANT__: '8' }).status).toBe(0);
    expect(fs.existsSync(bound(fake.out, '8'))).toBe(false);
  });

  it('bounds no run whose files have no cost, that takes every related file, or of pass B or b2', { timeout: 120_000 }, () => {
    const fake = fakeVitest([], [], ['unit/slow.test.ts', 'related']);
    const slow = { ...start, __STRYKER_ACTIVE_MUTANT__: '6' };
    costed(fake.out, null);
    expect(runner(fake, 'a', '', [], slow).status).toBe(0);
    costed(fake.out);
    expect(runner(fake, 'a', '', [], { ...start, __STRYKER_ACTIVE_MUTANT__: '5' }).status).toBe(0);
    // a2 takes the slow file its run in pass A took: with no costs of a2's own, Stryker's budget alone bounds it.
    a2Dir(fake.out);
    expect(runner(fake, 'a', '1', [], slow).status).toBe(0);
    // With a2's costs (a budget of 2 s and a few ms, under the slow file's 3 s), a rerun of every file of a2's run with no
    // mutant, or with no link to pass A's files, is not bounded.
    fs.writeFileSync(path.join(fake.out, 'dry-costs.json'), JSON.stringify({ files: FOUR, costs: [1, 1, 1, 1] }));
    fs.writeFileSync(path.join(fake.out, 'taken.json'), JSON.stringify({ k6: FOUR }));
    expect(runner(fake, 'a', '1', [], slow).status).toBe(0);
    fs.writeFileSync(path.join(fake.out, 'taken.json'), JSON.stringify({}));
    expect(runner(fake, 'a', '1', [], slow).status).toBe(0);
    expect(fake.read().map(call => [call.project, call.scale, call.include])).toEqual([
      ['fast', '1', ['unit/slow.test.ts']], ['fast', '1', null], ['fast', '4', ['unit/slow.test.ts']], ['fast', '4', FOUR], ['fast', '4', null],
    ]);
    expect(fs.readdirSync(fake.out).filter(name => name.endsWith('-bound.json'))).toEqual([]);
    // Pass B's run of the files that reached its mutant (6: the slow child file), and b2's rerun of that file, with costs
    // in their dir that would bound a pass A run of one file at 2300 ms.
    const passB = fakeVitest([], [], ['child/slow.test.ts']);
    fs.writeFileSync(path.join(passB.out, 'dry-reach.json'), JSON.stringify({
      files: ['integration/hang.test.ts', 'integration/a.test.ts', 'child/slow.test.ts'], unsure: [], reached: { 6: [2], 7: [0] }, costs: [100, 100, 100],
    }));
    fs.writeFileSync(path.join(passB.out, 'dry-costs.json'), JSON.stringify({ files: ['child/slow.test.ts'], costs: [100] }));
    for (const confirm of ['', '1']) {
      const begun = Date.now();
      expect(runner(passB, 'b', confirm, confirm ? ['child/slow.test.ts'] : [], slow).status, confirm).toBe(0);
      expect(Date.now() - begun, confirm).toBeGreaterThanOrEqual(2900);
    }
    expect(passB.read().map(call => [call.project, call.scale, call.include])).toEqual([['child', '1', ['child/slow.test.ts']], ['child', '4', ['child/slow.test.ts']]]);
    expect(fs.readdirSync(passB.out).filter(name => name.endsWith('-bound.json'))).toEqual([]);
  });

  it('gives no run the coverage dir the caller\'s shell set', () => {
    const fake = fakeVitest([]);
    for (const [pass, confirm] of [['a', ''], ['a', '1'], ['b', '']]) {
      expect(runner(fake, pass, confirm, [], { SMDB_MUTATION_COVERAGE: path.join(fake.out, 'shell'), SMDB_MUTATION_INCLUDE: path.join(fake.out, 'shell.json') }).status).toBe(0);
    }
    expect(fake.read().map(call => [call.coverage, call.include])).toEqual([[null, null], [null, null], [null, null], [null, null]]);
  });

  it('leaves the time of a run with no mutant, which the run after the reruns is held to, and only of one', () => {
    const fake = fakeVitest([]);
    expect(runner(fake, 'a', '1').status).toBe(0);
    expect(fs.existsSync(path.join(fake.out, 'dry-ms.txt'))).toBe(false);
    // By a monotonic clock: with the wall clock (Date.now, new Date()) jumping ten minutes further ahead at every read,
    // the first included, a time that ends on such a read, clamped at zero or made absolute, reads ten minutes or
    // more, while a monotonic one stays far below.
    const step = path.join(path.dirname(fake.out), 'step.cjs');
    fs.writeFileSync(step, [
      'const Wall = Date;',
      'let reads = 0;',
      'const read = () => Wall.now() + 600_000 * ++reads;',
      'globalThis.Date = class extends Wall { constructor(...args) { super(...(args.length > 0 ? args : [read()])); } static now() { return read(); } };',
      '',
    ].join('\n'));
    // A run with no mutant reads its files: one that exists and holds no way to a fixed root.
    const env = { __STRYKER_ACTIVE_MUTANT__: 'none', SMDB_MUTATION_FILES: '["test/mutation/control.mjs"]', NODE_OPTIONS: `--require "${step.split(path.sep).join('/')}"` };
    expect(runner(fake, 'a', '1', [], env).status).toBe(0);
    // Its tests see the id too.
    expect(fake.read().map(call => call.mutant)).toEqual(['7', 'none']);
    const took = fs.readFileSync(path.join(fake.out, 'dry-ms.txt'), 'utf8');
    expect(took).toMatch(/^\d+$/);
    expect(Number(took)).toBeLessThan(300_000);
  });
});

describe('a run with no mutant that fails beside other files', () => {
  interface DryCall { project: string; args: string[]; scale: string | null; mutant: string | null; include: string[] | null; coverage: string | null }
  interface Rerun { tier: string; file: string; name: string; code: number | null; ms: number; bound: number; end?: number; why?: string }
  const FLAKY = 'unit/flaky.test.ts';
  const BROKEN = 'unit/broken.test.ts';

  // A stand-in for vitest: a run of every related file (or of the whole child tier) lists `tiers[project]`, a run of
  // named files lists those. Each listed file fails when it is in `broken`, or in `flaky` and the run lists another
  // file; every failed file has a failed test. It writes its JSON report (each file 10 ms with 10 ms gaps, a flaky
  // file 300 ms when it runs alone), the unhandled errors runner.mjs asks for (`unhandled`, as unhandled.mjs writes
  // them, in a run of more than one file, which then exits 1 as vitest does; none at all with `writeUnhandled` false),
  // and, given a coverage dir, a record dir per file: a flaky file that failed leaves one with id 1 and a Node
  // start with no record (unsure), one that passed ids 1 and 2.
  function fakeDry({ tiers = { fast: ['unit/a.test.ts', FLAKY, 'unit/b.test.ts'] } as Record<string, string[]>, flaky = [FLAKY], broken = [] as string[], unhandled = [] as { file: string | null; message: string }[], writeUnhandled = true } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smdb-dryagain-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const calls = path.join(dir, 'calls.jsonl');
    const script = path.join(dir, 'vitest.cjs');
    fs.writeFileSync(script, [
      "const fs = require('fs');",
      "const path = require('path');",
      "const { createHash } = require('crypto');",
      'const args = process.argv.slice(2);',
      "const project = args[args.indexOf('--project') + 1];",
      "const include = process.env.SMDB_MUTATION_INCLUDE ? JSON.parse(fs.readFileSync(process.env.SMDB_MUTATION_INCLUDE, 'utf8')) : null;",
      'const coverage = process.env.SMDB_MUTATION_COVERAGE || null;',
      `fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ project, args, scale: process.env.SMDB_TEST_TIME_SCALE ?? null, mutant: process.env.__STRYKER_ACTIVE_MUTANT__ ?? null, include, coverage }) + '\\n');`,
      `const listed = include ?? (${JSON.stringify(tiers)}[project] || []);`,
      `const fails = file => ${JSON.stringify(broken)}.includes(file) || (${JSON.stringify(flaky)}.includes(file) && listed.length > 1);`,
      "const outputFile = (args.find(arg => arg.startsWith('--outputFile=')) ?? '').slice('--outputFile='.length);",
      'const start = Date.now();',
      'let at = start;',
      'const testResults = listed.map(file => {',
      `  const span = ${JSON.stringify(flaky)}.includes(file) && listed.length === 1 ? 300 : 10;`,
      '  const from = at + 10;',
      '  at = from + span;',
      "  const status = fails(file) ? 'failed' : 'passed';",
      "  return { name: path.join(process.cwd(), file), status, message: '', startTime: from, endTime: at, assertionResults: [{ status, duration: span, failureMessages: status === 'failed' ? [`AssertionError: ${file} timed out`] : [] }] };",
      '});',
      'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, at - start + 10);',
      'if (outputFile) fs.writeFileSync(outputFile, JSON.stringify({ startTime: start, testResults }));',
      `const errors = listed.length > 1 ? ${JSON.stringify(unhandled)} : [];`,
      `if (process.env.SMDB_MUTATION_UNHANDLED && ${JSON.stringify(writeUnhandled)}) fs.writeFileSync(process.env.SMDB_MUTATION_UNHANDLED, JSON.stringify(errors.map(e => ({ ...e, file: e.file && path.join(process.cwd(), e.file) }))));`,
      'if (coverage) listed.forEach(file => {',
      '  const abs = path.join(process.cwd(), file);',
      "  const key = createHash('sha256').update(path.resolve(abs)).digest('hex').slice(0, 32);",
      '  const dir = path.join(coverage, `${key}-${process.pid}`);',
      '  fs.mkdirSync(dir, { recursive: true });',
      `  const cut = ${JSON.stringify(flaky)}.includes(file) && fails(file);`,
      "  const lines = [{ role: 'file', file: abs, ranOther: false, late: false, pid: process.pid }, { id: '1' }, ...(cut ? [{ start: 't1', kind: 'node' }] : [{ id: '2' }])];",
      "  fs.writeFileSync(path.join(dir, `${process.pid}-a.jsonl`), lines.map(line => JSON.stringify(line) + '\\n').join(''));",
      '});',
      'process.exit(listed.some(fails) || errors.length > 0 ? 1 : 0);',
      '',
    ].join('\n'));
    const out = path.join(dir, 'out');
    fs.mkdirSync(out);
    const read = (): DryCall[] => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line) as DryCall) : []);
    const again = () => JSON.parse(fs.readFileSync(path.join(out, 'dry-again.json'), 'utf8')) as { passed: boolean | null; reruns: Rerun[] };
    return { script, out, read, again };
  }
  const dry = { __STRYKER_ACTIVE_MUTANT__: 'none', SMDB_MUTATION_FILES: '["test/mutation/control.mjs"]' };
  const whole = (call: DryCall) => !call.args.includes('--bail=1') && call.args.some(arg => /^--reporter=.*unhandled\.mjs$/.test(arg));

  it("passes when each file it failed in beside other files passes alone, names them, and takes each one's reach and cost from its run alone", () => {
    for (const confirm of ['', '1']) {
      const fake = fakeDry();
      const run = runner(fake, 'a', confirm, [], dry);
      expect(run.status, confirm).toBe(0);
      const calls = fake.read();
      const coverage = confirm ? null : path.join(fake.out, 'dry-coverage');
      // The whole run to its end, then the flaky file alone, both at scale 4; only pass A's own run records reach.
      expect(calls.map(call => [call.project, call.args[0], call.include, call.coverage, call.scale]), confirm).toEqual([['fast', 'related', null, coverage, '4'], ['fast', 'run', [FLAKY], coverage, '4']]);
      expect(whole(calls[0]), confirm).toBe(true);
      expect(calls[1].args, confirm).toContain(`--outputFile=${path.join(fake.out, 'dry-again-0')}.json`);
      const { passed, reruns } = fake.again();
      expect(passed, confirm).toBe(true);
      expect(reruns.map(({ tier, file, name, code }) => ({ tier, file, name, code })), confirm).toEqual([{ tier: 'fast', file: FLAKY, name: 'dry-again-0', code: 0 }]);
      expect(reruns[0].bound, confirm).toBe(4 * 390_000 + 60_000);
      // Its cost is its 300 ms alone, not the 10 ms it took where it failed.
      const costs = confirm ? readCosts(fake.out) : readReach(fake.out);
      expect(costs?.files, confirm).toEqual(['unit/a.test.ts', FLAKY, 'unit/b.test.ts']);
      expect(costs?.costs?.[1], confirm).toBeGreaterThanOrEqual(300);
      expect(costs?.costs?.[0], confirm).toBeLessThan(300);
      if (!confirm) {
        // Its reach is its run alone's, sure, with both ids, not the failed run's record, which was unsure.
        expect(readReach(fake.out), confirm).toMatchObject({ unsure: [], reached: { 1: [0, 1, 2], 2: [0, 1, 2] } });
      }
    }
    // Pass B: a flaky integration file reruns alone, and the child tier then runs; the run after b2 likewise.
    const tiers = { integration: ['integration/a.test.ts', 'integration/flaky.test.ts'], child: ['child/c.test.ts'] };
    const b = fakeDry({ tiers, flaky: ['integration/flaky.test.ts'] });
    expect(runner(b, 'b', '', [], dry).status).toBe(0);
    const coverage = path.join(b.out, 'dry-coverage');
    expect(b.read().map(call => [call.project, call.args[0], call.include, call.coverage])).toEqual([
      ['integration', 'related', null, coverage], ['integration', 'run', ['integration/flaky.test.ts'], coverage], ['child', 'run', null, coverage],
    ]);
    expect(readReach(b.out)).toMatchObject({ files: [...tiers.integration, ...tiers.child], unsure: [] });
    const control = fakeDry({ tiers, flaky: ['integration/flaky.test.ts'] });
    expect(runner(control, 'b', '1', tiers.integration, dry).status).toBe(0);
    expect(control.read().map(call => [call.project, call.include])).toEqual([['integration', tiers.integration], ['integration', ['integration/flaky.test.ts']]]);
    expect(control.again().passed).toBe(true);
  });

  it('fails as before when a file fails alone too, at the first, and when the failure is not only in files run beside others', () => {
    const fake = fakeDry({ tiers: { fast: [BROKEN, 'unit/a.test.ts', FLAKY] }, broken: [BROKEN] });
    expect(runner(fake, 'a', '', [], dry).status).toBe(1);
    // The broken file alone fails, so the flaky one is not rerun.
    expect(fake.read().map(call => call.include)).toEqual([null, [BROKEN]]);
    expect(fake.again()).toMatchObject({ passed: false, reruns: [{ file: BROKEN, code: 1 }] });
    // No time left in Stryker's bound: nothing reruns, and the record says why.
    const late = fakeDry();
    expect(runner(late, 'a', '', [], { ...dry, SMDB_MUTATION_DRY_MS: '60000' }).status).toBe(1);
    expect(late.read()).toHaveLength(1);
    expect(late.again()).toMatchObject({ passed: false, reruns: [{ file: FLAKY, code: null, why: expect.stringMatching(/^no time was left/) }] });
    // An unhandled error that names no file or a file outside the report, a report with no record of unhandled errors
    // beside it, a run of one file (b2's), and a failure with no report: no rerun.
    const cases: [string, ReturnType<typeof fakeDry>, string, string[]][] = [
      ['an unhandled error of no file', fakeDry({ unhandled: [{ file: null, message: 'late' }] }), '', []],
      ['an unhandled error of a file outside the report', fakeDry({ unhandled: [{ file: 'unit/other.test.ts', message: 'late' }] }), '', []],
      ['no record of unhandled errors', fakeDry({ writeUnhandled: false }), '', []],
      ['one file', fakeDry({ tiers: { child: ['child/c.test.ts'] }, broken: ['child/c.test.ts'] }), '1', ['child/c.test.ts']],
    ];
    for (const [what, stand, confirm, only] of cases) {
      expect(runner(stand, only.length > 0 ? 'b' : 'a', confirm, only, dry).status, what).toBe(1);
      expect(stand.read(), what).toHaveLength(1);
      expect(fs.existsSync(path.join(stand.out, 'dry-again.json')), what).toBe(false);
    }
    // The gate's lines then say what failed, the unhandled error and its file or "no file" included.
    const notes = (stand: ReturnType<typeof fakeDry>) => dryNotes(stand.out, 'r/a');
    expect(notes(cases[0][1])).toEqual(['the run with no mutant had an unhandled error in no file: late']);
    expect(notes(cases[1][1])).toEqual([`the run with no mutant had an unhandled error in ${path.join(root, 'test', 'unit', 'other.test.ts')}: late`]);
    expect(notes(fake)).toEqual([expect.stringMatching(/^unit\/broken\.test\.ts failed in it beside other files and failed alone too, so the run with no mutant failed: AssertionError: unit\/broken\.test\.ts timed out \(r\/a\/dry-again-0\.log\)$/)]);
    const quiet = fakeVitest(['fast']);
    expect(runner(quiet, 'a', '', [], dry).status).toBe(1);
    expect(quiet.read()).toHaveLength(1);
    // An unhandled error in a file whose tests passed reruns that file alone.
    const late2 = fakeDry({ flaky: [], unhandled: [{ file: 'unit/b.test.ts', message: 'late' }] });
    expect(runner(late2, 'a', '', [], dry).status).toBe(0);
    expect(late2.read().map(call => call.include)).toEqual([null, ['unit/b.test.ts']]);
  });

  it('fails a run with no mutant whose reruns passed when their record cannot be written, and says why', () => {
    const fake = fakeDry();
    // A dir in the record's place: the rename onto it fails on every platform.
    fs.mkdirSync(path.join(fake.out, 'dry-again.json'));
    expect(runner(fake, 'a', '', [], dry).status).toBe(1);
    expect(fake.read().map(call => call.include)).toEqual([null, [FLAKY]]);
    expect(fs.readFileSync(path.join(fake.out, 'dry-again-unwritten.txt'), 'utf8')).toMatch(/^dry-again\.json could not be written \(\w+\)\n$/);
    expect(fs.existsSync(path.join(fake.out, 'dry-again.json.tmp'))).toBe(false);
    expect(dryNotes(fake.out, 'r/a')).toEqual([
      expect.stringMatching(/^dry-again\.json could not be written \(\w+\), so the run with no mutant failed$/),
      expect.stringMatching(/^r\/a\/dry-again\.json cannot be read \(\w+\)$/),
    ]);
  });

  it('reruns no mutant run that fails, only a run with no mutant', () => {
    const fake = fakeDry();
    expect(runner(fake, 'a', '', [], dry).status).toBe(0);
    expect(fake.read()).toHaveLength(2);
    for (const [what, pass, confirm] of [['pass A', 'a', ''], ['a2', 'a', '1'], ['pass B', 'b', '']]) {
      const stand = fakeDry({ tiers: { fast: ['unit/a.test.ts', FLAKY], integration: ['integration/a.test.ts', 'integration/flaky.test.ts'] }, flaky: [FLAKY, 'integration/flaky.test.ts'] });
      expect(runner(stand, pass, confirm).status, what).toBe(1);
      const calls = stand.read();
      expect(calls.map(call => call.mutant), what).toEqual(['7']);
      expect(calls[0].args, what).toContain('--bail=1');
      expect(fs.existsSync(path.join(stand.out, 'dry-again.json')), what).toBe(false);
    }
  });

  it('bounds a rerun alone by its tier\'s limits at scale 4, and leaves room for one in each pass\'s run with no mutant', async () => {
    vi.stubEnv('SMDB_TEST_TIME_SCALE', '4');
    vi.resetModules();
    onTestFinished(() => { vi.unstubAllEnvs(); vi.resetModules(); });
    const config = (await import('../vitest.config')).default as { test: { hookTimeout: number; projects: { test: { name: string; testTimeout?: number } }[] } };
    const { aloneBoundMs, PASSES, setBoundMs } = await import('../mutation/passes.mjs');
    const child = config.test.projects.find(project => project.test.name === 'child')!.test.testTimeout!;
    expect(aloneBoundMs('fast')).toBe(setBoundMs(1));
    expect(aloneBoundMs('integration')).toBe(setBoundMs(1));
    expect(aloneBoundMs('child')).toBe(2 * config.test.hookTimeout + child + 60_000);
    expect(PASSES.a.dryRunTimeoutMinutes - 60).toBe(Math.ceil(setBoundMs(1) / 60_000));
    expect(PASSES.b.dryRunTimeoutMinutes - 180).toBe(Math.ceil(aloneBoundMs('child') / 60_000));
  });

  // vitest 5's own run, as runner.mjs starts a tier with no mutant: the JSON report beside unhandled.mjs.
  it("learns from unhandled.mjs the file of each unhandled error, which vitest's JSON report leaves out, and finds a nested hook's failure on its file", { timeout: 180_000 }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smdb-unhandled-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const fixtures: Record<string, string> = {
      'nested.test.mjs': "describe('store', () => {\n  beforeAll(() => { throw new Error('nested hook'); });\n  it('reads', () => {});\n});",
      'unhandled.test.mjs': "it('passes', () => { Promise.reject(new Error('late')); });",
      'ok.test.mjs': "it('ok', () => {});",
    };
    for (const [name, body] of Object.entries(fixtures)) fs.writeFileSync(path.join(dir, name), `${body}\n`);
    const [errors, report] = [path.join(dir, 'errors.json'), path.join(dir, 'report.json')];
    const vitest = path.join(root, 'test', 'node_modules', 'vitest', 'vitest.mjs');
    const run = spawnSync(process.execPath, [
      vitest, 'run', '--root', dir, '--globals', '--maxWorkers=1', '--reporter=json', `--reporter=${path.join(root, 'test', 'mutation', 'unhandled.mjs')}`, `--outputFile=${report}`,
    ], { cwd: dir, encoding: 'utf8', timeout: 150_000, env: { ...process.env, SMDB_MUTATION_UNHANDLED: errors } });
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(1);
    const lines = JSON.parse(fs.readFileSync(errors, 'utf8')) as { file: string | null; message: string }[];
    expect(lines.map(line => [path.basename(line.file ?? ''), line.message])).toEqual([['unhandled.test.mjs', 'late']]);
    const { testResults } = JSON.parse(fs.readFileSync(report, 'utf8')) as { testResults: { name: string; status: string }[] };
    expect(Object.fromEntries(testResults.map(file => [path.basename(file.name), file.status]))).toEqual({ 'nested.test.mjs': 'failed', 'ok.test.mjs': 'passed', 'unhandled.test.mjs': 'passed' });
  });
});

describe('a pass on some of the mutants Stryker made', () => {
  it('runs no test for a mutant the pass is not for, as its plan says, and every test when the plan is missing', () => {
    const fake = fakeVitest([]);
    const plan = path.join(fake.out, 'run-ids.json');
    fs.writeFileSync(plan, JSON.stringify(['3']));
    expect(runner(fake, 'b', '', [], { SMDB_MUTATION_RUN: plan }).status).toBe(0);
    expect(fake.read()).toEqual([]);
    expect(runner(fake, 'b', '', [], { SMDB_MUTATION_RUN: plan, __STRYKER_ACTIVE_MUTANT__: '3' }).status).toBe(0);
    expect(fake.read().map(call => call.mutant)).toEqual(['3', '3']);
    expect(runner(fake, 'b', '', [], { SMDB_MUTATION_RUN: path.join(fake.out, 'missing.json') }).status).toBe(0);
    expect(fake.read().map(call => call.mutant)).toEqual(['3', '3', '7', '7']);
  });

  it('learns from Stryker\'s plan which mutant ids those are, by file, mutator, replacement and place', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smdb-plan-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const targets = path.join(dir, 'targets.json');
    const run = path.join(dir, 'run-ids.json');
    fs.writeFileSync(targets, JSON.stringify(['src/a.ts|EqualityOperator|a >= 0|10:3-10:9']));
    vi.stubEnv('SMDB_MUTATION_TARGETS', targets);
    vi.stubEnv('SMDB_MUTATION_RUN', run);
    const { strykerPlugins } = await import('../mutation/targets.mjs');
    const Reporter = strykerPlugins[0].injectableClass as unknown as new () => { onMutationTestingPlanReady(event: unknown): void };
    // Stryker's plan holds 0-based places; its results, and so the targets, 1-based ones.
    const planned = (id: string, replacement: string, line: number) =>
      ({ plan: 'Run', mutant: { id, fileName: path.join(root, 'src', 'a.ts'), mutatorName: 'EqualityOperator', replacement, location: { start: { line, column: 2 }, end: { line, column: 8 } } } });
    new Reporter().onMutationTestingPlanReady({ mutantPlans: [planned('1', 'a >= 0', 9), planned('2', 'a <= 0', 9), planned('3', 'a >= 0', 10)] });
    expect(JSON.parse(fs.readFileSync(run, 'utf8'))).toEqual(['1']);
    // a2 finds by the key the files its mutant's run in pass A took.
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'run-keys.json'), 'utf8'))).toEqual({ 1: 'src/a.ts|EqualityOperator|a >= 0|10:3-10:9' });
  });

  it("leaves, in every pass, Stryker's own time for the run with no mutant, which each rerun's budget is built from", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smdb-timing-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { strykerPlugins } = await import('../mutation/targets.mjs');
    const Reporter = strykerPlugins[0].injectableClass as unknown as new () => { onDryRunCompleted(event: unknown): void };
    vi.stubEnv('SMDB_MUTATION_OUT', dir);
    new Reporter().onDryRunCompleted({ result: {}, timing: { net: 30_012, overhead: 41 }, capabilities: {} });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'dry-timing.json'), 'utf8'))).toEqual({ net: 30_012, overhead: 41 });
  });
});

describe('the run with no mutant after the reruns', () => {
  it('clears the reruns\' timeouts only when it fits in the budget Stryker gave each rerun', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smdb-budget-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const [reruns, out] = [path.join(dir, 'a2'), path.join(dir, 'control-a2')];
    fs.mkdirSync(reruns);
    fs.mkdirSync(out);
    const time = (where: string, ms: string) => fs.writeFileSync(path.join(where, 'dry-ms.txt'), ms);
    const stryker = (timing: unknown) => fs.writeFileSync(path.join(reruns, 'dry-timing.json'), JSON.stringify(timing));
    const budget = { timeoutFactor: 4, timeoutMS: 60_000 };
    // The budget as Stryker built it, from its own time for the reruns' run: 4 x 10 s + 60 s + its overhead.
    stryker({ net: 10_000, overhead: 0 });
    time(reruns, '10000');
    time(out, '100000');
    expect(pastBudget(reruns, out, budget)).toBe('');
    const past = 'it took 101 s, past the 100 s Stryker gave each rerun, so the machine was too slow then to tell a slow mutant from a slow run';
    time(out, '100600');
    expect(pastBudget(reruns, out, budget)).toBe(past);
    stryker({ net: 10_000, overhead: 700 });
    expect(pastBudget(reruns, out, budget)).toBe('');
    // Stryker's clock and the run's monotonic one a little apart (the shell and Node's start) is no step.
    stryker({ net: 10_400, overhead: 0 });
    time(reruns, '10000');
    time(out, '101500');
    expect(pastBudget(reruns, out, budget)).toBe('');
    // Stryker's process took in a clock step during the reruns' run (forward days, back seconds, or in its overhead).
    const stepped = "Stryker's own time for the reruns' run with no mutant does not match that run's monotonic time, so the clock of Stryker's process stepped and the budget it gave each rerun was not four times what they took";
    time(reruns, '30000');
    time(out, '30400');
    for (const timing of [{ net: 604_830_000, overhead: 0 }, { net: 1000, overhead: 0 }, { net: 30_000, overhead: 604_800_000 }, { net: 30_000, overhead: -5 }]) {
      stryker(timing);
      expect(pastBudget(reruns, out, budget), JSON.stringify(timing)).toBe(stepped);
    }
    // The margin is a second plus a tenth of the run, 4 s on 30 s, either way, and for the overhead.
    for (const [timing, why] of [
      [{ net: 34_000, overhead: 0 }, ''], [{ net: 26_000, overhead: 0 }, ''], [{ net: 30_000, overhead: 4000 }, ''],
      [{ net: 34_001, overhead: 0 }, stepped], [{ net: 25_999, overhead: 0 }, stepped], [{ net: 30_000, overhead: 4001 }, stepped],
    ] as const) {
      stryker(timing);
      expect(pastBudget(reruns, out, budget), JSON.stringify(timing)).toBe(why);
    }
    const unread = "its time, or the time of the reruns' own run with no mutant, could not be read";
    stryker({ net: 30_000, overhead: 0 });
    for (const text of ['soon', '']) {
      time(out, text);
      expect(pastBudget(reruns, out, budget), text).toBe(unread);
    }
    time(out, '1');
    for (const timing of [{ net: 30_000 }, { net: 'soon', overhead: 0 }, null]) {
      stryker(timing);
      expect(pastBudget(reruns, out, budget), JSON.stringify(timing)).toBe(unread);
    }
    fs.rmSync(path.join(reruns, 'dry-timing.json'));
    expect(pastBudget(reruns, out, budget)).toBe(unread);
  });

  it("reads Stryker's clock in pass B and each b2 pass when a run there timed out, since no run after them clears a timeout", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smdb-clock-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const time = (ms: string) => fs.writeFileSync(path.join(dir, 'dry-ms.txt'), ms);
    const stryker = (timing: unknown) => fs.writeFileSync(path.join(dir, 'dry-timing.json'), JSON.stringify(timing));
    time('120000');
    stryker({ net: 119_800, overhead: 3000 });
    expect(strykerClock(dir)).toEqual({ clock: '', net: 119_800, overhead: 3000 });
    // The clock stepped back 3 minutes during pass B's 2-minute run with no mutant: each budget, 2 x net + 60 s, is
    // below zero, so Node fires every run's timer at once. Forward days overflow it the same way.
    for (const timing of [{ net: -60_000, overhead: 0 }, { net: 1_100_000_000, overhead: 0 }, { net: 120_000, overhead: -1 }]) {
      stryker(timing);
      expect(strykerClock(dir).clock, JSON.stringify(timing)).toBe('stepped');
    }
    fs.rmSync(path.join(dir, 'dry-ms.txt'));
    expect(strykerClock(dir).clock).toBe('unread');
    const gate = fs.readFileSync(path.join(root, 'test', 'mutation', 'touched.mjs'), 'utf8');
    const check = "if ((name === 'b' || name === 'b2') && on.some(m => m.passes[name]?.status === 'Timeout')) {";
    expect(gate.split(check).length).toBe(2);
    expect(gate.indexOf(check)).toBeGreaterThan(gate.indexOf('async function passOn('));
    expect(gate.slice(gate.indexOf(check)).indexOf('throw new PassError(')).toBeLessThan(gate.slice(gate.indexOf(check)).indexOf('\n}\n'));
  });

});

describe('the tree fingerprint', () => {
  it('ends the gate NO RESULT, exit 2, when git cannot list the tree', () => {
    const guard = guarded({ ...process.env, GIT_DIR: path.join(os.tmpdir(), `smdb-no-git-${process.pid}`) });
    const run = spawnSync(process.execPath, [path.join(root, 'test', 'mutation', 'touched.mjs'), '--concurrency', '1'],
      { cwd: root, encoding: 'utf8', env: guard.env, timeout: guard.timeout });
    expect(guard.called()).toBe(false);
    expect(run.status).toBe(2);
    expect(run.stdout).toMatch(/^Verdict: NO RESULT \(the gate could not read the tree: /m);
  });

  // The gate copied to a root of its own.
  const copyGate = (copy: string) => {
    fs.cpSync(path.join(root, 'test', 'mutation'), path.join(copy, 'test', 'mutation'), { recursive: true, filter: source => path.basename(source) !== 'reports' });
  };
  // The copy's test/node_modules: a dir of its own, as the gate asks, holding a link to each of the suite's packages
  // (never a copy). The links go before the copy does, so nothing removes what they name.
  const linkPackages = (copy: string) => {
    const from = path.join(root, 'test', 'node_modules');
    const to = path.join(copy, 'test', 'node_modules');
    fs.mkdirSync(to, { recursive: true });
    const names = fs.readdirSync(from, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
    for (const name of names) fs.symlinkSync(path.join(from, name), path.join(to, name), 'junction');
    return () => { for (const name of names) fs.unlinkSync(path.join(to, name)); };
  };

  it('ends the gate NO RESULT, exit 2, when it cannot make .stryker-tmp, and says so', () => {
    // The gate copied to a root of its own, whose .stryker-tmp is a file; its packages are linked, never copied.
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'smdb-tmpdir-'));
    copyGate(copy);
    const unlink = linkPackages(copy);
    onTestFinished(() => {
      unlink();
      fs.rmSync(copy, { recursive: true, force: true });
    });
    fs.writeFileSync(path.join(copy, '.stryker-tmp'), '');
    const guard = guarded();
    const run = spawnSync(process.execPath, [path.join(copy, 'test', 'mutation', 'touched.mjs')], { cwd: copy, encoding: 'utf8', env: guard.env, timeout: guard.timeout });
    expect(guard.called()).toBe(false);
    expect(run.status, run.stderr).toBe(2);
    expect(run.stdout).toMatch(/^Verdict: NO RESULT \(the gate could not make \.stryker-tmp, where Stryker puts its sandboxes: /m);
  });

  it("ends the gate NO RESULT, exit 2, naming the path, in a checkout whose path Stryker reads as a glob", () => {
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'smdb-globroot-'));
    const copy = path.join(outer, 'bot [old]');
    copyGate(copy);
    const unlink = linkPackages(copy);
    onTestFinished(() => {
      unlink();
      fs.rmSync(outer, { recursive: true, force: true });
    });
    const guard = guarded();
    const run = spawnSync(process.execPath, [path.join(copy, 'test', 'mutation', 'touched.mjs')], { cwd: copy, encoding: 'utf8', env: guard.env, timeout: guard.timeout });
    expect(guard.called()).toBe(false);
    expect(run.status, run.stderr).toBe(2);
    expect(run.stdout).toMatch(/^Verdict: NO RESULT \(the checkout's path, .*\/bot \[old\], does not match itself read as a glob, as Stryker reads it: /m);
    expect(fs.existsSync(path.join(copy, '.stryker-tmp'))).toBe(false);
  });

  it('ends the gate NO RESULT, exit 2, naming the path, in a checkout whose path holds the text node_modules', () => {
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'smdb-nmroot-'));
    const copy = path.join(outer, 'node_modules_old', 'bot');
    copyGate(copy);
    const unlink = linkPackages(copy);
    onTestFinished(() => {
      unlink();
      fs.rmSync(outer, { recursive: true, force: true });
    });
    const guard = guarded();
    const run = spawnSync(process.execPath, [path.join(copy, 'test', 'mutation', 'touched.mjs')], { cwd: copy, encoding: 'utf8', env: guard.env, timeout: guard.timeout });
    expect(guard.called()).toBe(false);
    expect(run.status, run.stderr).toBe(2);
    expect(run.stdout).toMatch(/^Verdict: NO RESULT \(the checkout's path, .*\/node_modules_old\/bot, holds the text node_modules, as given or as its real path, /m);
    expect(fs.existsSync(path.join(copy, '.stryker-tmp'))).toBe(false);
  });

  it('refuses, exit 2, a --mutate file that exists but cannot be read, rather than crash', () => {
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'smdb-unread-'));
    copyGate(copy);
    const unlink = linkPackages(copy);
    const file = path.join(copy, 'src', 'x.ts');
    const user = os.userInfo().username;
    onTestFinished(() => {
      try {
        if (process.platform === 'win32') execFileSync('icacls', [file, '/remove:d', user], { stdio: 'ignore' });
        else fs.chmodSync(file, 0o644);
      } finally {
        unlink();
        fs.rmSync(copy, { recursive: true, force: true });
      }
    });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'export const x = 1;\n');
    // Read denied to this user: a deny-read ACL on Windows, mode 000 elsewhere (CI runs as a user, not root).
    if (process.platform === 'win32') execFileSync('icacls', [file, '/deny', `${user}:(RD)`], { stdio: 'ignore' });
    else fs.chmodSync(file, 0);
    expect(() => fs.readFileSync(file)).toThrow();
    // The bot root's rule, or git lists the packages through their links and the gate's tree print reads them all.
    fs.writeFileSync(path.join(copy, '.gitignore'), 'node_modules/\n');
    execFileSync('git', ['init', '-q'], { cwd: copy });
    expect(execFileSync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: copy, encoding: 'utf8' })).not.toContain('node_modules');
    const guard = guarded();
    const run = spawnSync(process.execPath, [path.join(copy, 'test', 'mutation', 'touched.mjs'), '--mutate', 'src/x.ts'], { cwd: copy, encoding: 'utf8', env: guard.env, timeout: guard.timeout });
    expect(guard.called()).toBe(false);
    expect(run.status, run.stderr).toBe(2);
    expect(run.stderr).toMatch(/^--mutate cannot take src\/x\.ts: it could not be read \(E[A-Z]+\)$/m);
    // The sandboxes' dir ignores itself from before the first tree print, which comes before this refusal.
    expect(fs.readFileSync(path.join(copy, '.stryker-tmp', '.gitignore'), 'utf8')).toBe('*\n');
  });

  it('ends the gate NO RESULT, exit 2, when test/node_modules is a link, before it loads a package through it, and says to remove the link first', () => {
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'smdb-linked-'));
    const packages = path.join(copy, 'test', 'node_modules');
    // To the suite's packages, and to a dir without them (the gate must not load through the link first).
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'smdb-nopackages-'));
    onTestFinished(() => {
      if (fs.lstatSync(packages, { throwIfNoEntry: false })) fs.unlinkSync(packages);
      for (const dir of [copy, empty]) fs.rmSync(dir, { recursive: true, force: true });
    });
    copyGate(copy);
    for (const target of [path.join(root, 'test', 'node_modules'), empty]) {
      fs.symlinkSync(target, packages, 'junction');
      const guard = guarded();
      const run = spawnSync(process.execPath, [path.join(copy, 'test', 'mutation', 'touched.mjs')], { cwd: copy, encoding: 'utf8', env: guard.env, timeout: guard.timeout });
      expect(guard.called()).toBe(false);
      expect(run.status, run.stderr).toBe(2);
      expect(run.stdout, target).toMatch(/^Verdict: NO RESULT \(test\/node_modules is a link, not a dir of this checkout's own, .*; first remove the link itself, never what it names, with node -e "require\('fs'\)\.rmSync\('test\/node_modules'\)" from the bot root \(it refuses a real dir\), then run npm run test:install: npm ci through the link would empty the other checkout's test\/node_modules\)$/m);
      fs.unlinkSync(packages);
    }
    // The way on the message gives removes the link and keeps what it named.
    fs.symlinkSync(empty, packages, 'junction');
    fs.writeFileSync(path.join(empty, 'kept'), '');
    fs.rmSync(packages);
    expect(fs.existsSync(packages)).toBe(false);
    expect(fs.readdirSync(empty)).toEqual(['kept']);
    expect(() => fs.rmSync(empty)).toThrow();
    expect(fs.readdirSync(empty)).toEqual(['kept']);
  });

  it('ends the gate NO RESULT, exit 2, on stdout with every other verdict, when the test packages are missing', () => {
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'smdb-noinstall-'));
    onTestFinished(() => fs.rmSync(copy, { recursive: true, force: true }));
    copyGate(copy);
    const guard = guarded();
    const run = spawnSync(process.execPath, [path.join(copy, 'test', 'mutation', 'touched.mjs')], { cwd: copy, encoding: 'utf8', env: guard.env, timeout: guard.timeout });
    expect(guard.called()).toBe(false);
    expect(run.status, run.stderr).toBe(2);
    expect(run.stdout).toMatch(/^Verdict: NO RESULT \(the gate could not load:.*; run npm run test:install, adding -- --include=dev where a config or NODE_ENV=production leaves dev packages out\)$/m);
  });

  it('is taken, in the gate, before it reads a file: the --mutate checks and the plan', () => {
    const gate = fs.readFileSync(path.join(root, 'test', 'mutation', 'touched.mjs'), 'utf8');
    const print = gate.indexOf('planned = treePrint(');
    expect(print).toBeGreaterThan(0);
    expect(print).toBeLessThan(gate.indexOf('opts.mutate = opts.mutate.map('));
    expect(print).toBeLessThan(gate.indexOf('planFromGit({'));
  });

  it('gives pass A every target of a file, gates by any of them, and runs only when one can gate (ranges.mjs)', () => {
    const gate = fs.readFileSync(path.join(root, 'test', 'mutation', 'touched.mjs'), 'utf8');
    expect(gate).toContain('gating: gatesIn(targets, file, location)');
    expect(gate).toContain('mutants = planA.map(m => recordOf(m.file, m.location, m.mutator, m.replacement));');
    expect(gate).toContain('const canGate = target => target.gating === null || target.gating.length > 0;');
    // One list: Stryker mutates, and every run is given, the files a target can gate in (each with all its targets),
    // never one where code was only taken out, so each run with no mutant checks every file Stryker made code in.
    expect(gate).toContain('const mutated = () => targets.filter(target => targets.some(other => other.file === target.file && canGate(other)));');
    expect(gate).toContain('const changedFiles = () => [...new Set(mutated().map(target => target.file))];');
    expect(gate).toContain('mutate: mutatePatterns(mutated())');
    // The run with no mutant after the reruns makes their spans, with their time limits, bound above their budget.
    expect(gate).toContain("const rerun = tier === 'a' ? PASSES.a2 : PASSES.b2;");
    expect(gate).toContain('await stryker({ dir, tier, mutate: [...new Set(on.map(spanOf))], only, alone: true, extra: { ...rerun, dryRunOnly: true, dryRunTimeoutMinutes: controlBoundMinutes(rerun, only.length) } });');
    expect(gate).toContain('if (rest.length > 0) await pass({ dir, tier, mutate: [...new Set(rest.map(spanOf))], only, keys: rest.map(recordKey), alone, extra });');
    // ... handed the very mutants the reruns ran on.
    expect(gate).toContain("await passOn('a2', 'a2', 'a', confirmA, PASSES.a2);");
    expect(gate).toContain("if (confirmA.some(credited)) await control('a2', 'a', confirmA, [], confirmA.some(m => outcome(m) === 'Timeout'));");
    expect(gate).toContain('for (const [killer, on] of killers) {');
    expect(gate).toContain("const killers = byKiller(confirmB);");
    expect(gate).toContain("if (confirmB.some(credited)) await control('b2', 'b', confirmB, [...killers.keys()]);");
    // ... and mutated with --mutate only where the tree lists a file under its own name.
    expect(gate).toContain('inTree ??= ownNames(root, planned.keys());');
    const guard = gate.indexOf('if (!targets.some(canGate)) await finish();');
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(gate.indexOf("await pass({ dir: dirA, tier: 'a'"));
  });
});

describe('the gate under an old node', () => {
  // The node on PATH may be older than 22.12 (the lane's Windows box has 20.16); CI's is not, and skips this.
  // No shell: one would split a checkout path that holds a space.
  const probe = spawnSync('node', ['-p', 'process.versions.node'], { encoding: 'utf8' });
  const version = probe.status === 0 ? probe.stdout.trim() : '';
  const [major, minor] = version.split('.').map(Number);
  it.runIf(version !== '' && (major < 22 || (major === 22 && minor < 12)))('stops, naming the version, when SMDB_TEST_NODE is old too, instead of relaunching again', () => {
    const guard = guarded({ ...process.env, SMDB_TEST_NODE: 'node', SMDB_MUTATION_RELAUNCHED: '' });
    const run = spawnSync('node', [path.join(root, 'test', 'mutation', 'touched.mjs'), '--help'], { encoding: 'utf8', timeout: 30_000, env: guard.env });
    expect(guard.called()).toBe(false);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain(`SMDB_TEST_NODE (node) runs v${version}`);
  });
});

describe('the test files a run names', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('are taken exactly, each in its tier, and leave no list for a vitest a test starts', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smdb-include-'));
    const listed = Symbol.for('smdb.mutationInclude');
    onTestFinished(() => {
      fs.rmSync(dir, { recursive: true, force: true });
      delete (globalThis as Record<PropertyKey, unknown>)[listed];
    });
    const list = path.join(dir, 'files.json');
    fs.writeFileSync(list, JSON.stringify(['unit/a.test.ts', 'unit/(x).test.ts', 'integration/s.test.ts', 'integration/mutationBite.test.ts', 'child/c.test.ts']));
    vi.stubEnv('SMDB_MUTATION_INCLUDE', list);
    vi.resetModules();
    type Projects = { test: { projects: { test: { name: string; include: string[] } }[] } };
    const includes = async () => Object.fromEntries(((await import('../vitest.config')).default as Projects).test.projects.map(p => [p.test.name, p.test.include]));
    expect(await includes()).toEqual({ fast: ['unit/a.test.ts', 'unit/\\(x\\).test.ts'], integration: ['integration/s.test.ts'], child: ['child/c.test.ts'], gate: ['integration/mutationBite.test.ts'] });
    expect(process.env.SMDB_MUTATION_INCLUDE).toBeUndefined();
    // vitest may load the config again for a project, in the same process.
    vi.resetModules();
    expect((await includes()).fast).toEqual(['unit/a.test.ts', 'unit/\\(x\\).test.ts']);
    delete (globalThis as Record<PropertyKey, unknown>)[listed];
    vi.resetModules();
    expect((await includes()).fast).toEqual(['**/*.test.ts']);
  });

  it('let vitest take only the listed file', { timeout: 180_000 }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smdb-include-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const list = path.join(dir, 'files.json');
    fs.writeFileSync(list, JSON.stringify(['unit/mutationVerdict.test.ts']));
    const vitest = path.join(root, 'test', 'node_modules', 'vitest', 'vitest.mjs');
    const env: NodeJS.ProcessEnv = { ...process.env, SMDB_MUTATION_INCLUDE: list };
    delete env.SMDB_MUTATION_COVERAGE;
    const run = spawnSync(process.execPath, [vitest, 'list', '--filesOnly', '--json', '--project', 'fast'], { cwd: path.join(root, 'test'), env, encoding: 'utf8', timeout: 150_000 });
    expect(run.status, `${run.stdout}${run.stderr}`).toBe(0);
    const files = (JSON.parse(run.stdout.slice(run.stdout.indexOf('['))) as { file: string }[]).map(entry => path.relative(path.join(root, 'test'), entry.file).split(path.sep).join('/'));
    expect(files).toEqual(['unit/mutationVerdict.test.ts']);
  });
});

describe('the time limits', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("give the config's test and hook limits and a child step's default bound four times their time in a rerun", async () => {
    vi.stubEnv('SMDB_TEST_TIME_SCALE', '4');
    vi.resetModules();
    const config = (await import('../vitest.config')).default as { test: { testTimeout: number; hookTimeout: number } };
    expect(config.test).toMatchObject({ testTimeout: 120_000, hookTimeout: 720_000 });
    expect((await import('../helpers/time.mjs')).STEP_MS).toBe(80_000);
  });

  it('let a hung child step fail by its own bound, and a one-file rerun that fails always leave its report', async () => {
    for (const scale of ['1', '4']) {
      vi.stubEnv('SMDB_TEST_TIME_SCALE', scale);
      vi.resetModules();
      const config = (await import('../vitest.config')).default as { test: { hookTimeout: number; projects: { test: { name: string; testTimeout?: number } }[] } };
      const { STEP_MS } = await import('../helpers/time.mjs');
      const child = config.test.projects.find(project => project.test.name === 'child')!.test;
      // A child test of up to 14 steps, each within its bound, ends before its own limit.
      expect(child.testTimeout, scale).toBe(15 * STEP_MS);
      if (scale === '4') {
        const { PASSES } = await import('../mutation/passes.mjs');
        expect(PASSES.b2.timeoutMS).toBeGreaterThan(child.testTimeout! + 3 * config.test.hookTimeout);
      }
    }
  });

  // mutation/README.md: a pass A rerun's budget (factor times T, the time pass
  // A's related tests take with no mutant, plus timeoutMS) fires before any
  // test's scaled limit whenever T is under 15 s.
  it('let a pass A rerun run past its whole budget before any one test times out, while those tests take under 15 s', async () => {
    vi.stubEnv('SMDB_TEST_TIME_SCALE', '4');
    vi.resetModules();
    const config = (await import('../vitest.config')).default as { test: { testTimeout: number } };
    const { PASSES } = await import('../mutation/passes.mjs');
    expect((config.test.testTimeout - PASSES.a2.timeoutMS) / PASSES.a2.timeoutFactor).toBe(15_000);
  });

  // mutation/README.md: a pass B run's budget (factor times T, its run with no
  // mutant, plus timeoutMS) fires before vitest's limit on a hook whenever T is
  // under a minute.
  it('let a pass B run past its whole budget before an afterAll times out, while its run with no mutant takes under a minute', async () => {
    vi.stubEnv('SMDB_TEST_TIME_SCALE', '1');
    vi.resetModules();
    const config = (await import('../vitest.config')).default as { test: { hookTimeout: number } };
    const { PASSES } = await import('../mutation/passes.mjs');
    expect((config.test.hookTimeout - PASSES.b.timeoutMS) / PASSES.b.timeoutFactor).toBe(60_000);
  });

  it('bound a run of a set with no mutant above a beforeAll, an afterAll and a test of each file at their limits with no mutant, and Stryker above every set', async () => {
    vi.stubEnv('SMDB_TEST_TIME_SCALE', '4');
    vi.resetModules();
    const config = (await import('../vitest.config')).default as { test: { testTimeout: number; hookTimeout: number } };
    const { ALONE_TIME_SCALE, setBoundMs, setsBoundMinutes } = await import('../mutation/passes.mjs');
    expect(ALONE_TIME_SCALE).toBe(4);
    expect(setBoundMs(1)).toBe(2 * config.test.hookTimeout + config.test.testTimeout + 60_000);
    expect(setBoundMs(3) - 60_000).toBe(3 * (setBoundMs(1) - 60_000));
    expect(setsBoundMinutes([{ ms: 90_000 }, { ms: 60_000 }])).toBe(8);
  });

  it('cap the bound on many sets at the largest whole minutes setTimeout can hold', async () => {
    const { MAX_BOUND_MINUTES, setsBoundMinutes } = await import('../mutation/passes.mjs');
    expect(MAX_BOUND_MINUTES).toBe(35_791);
    expect(MAX_BOUND_MINUTES * 60_000).toBeLessThanOrEqual(2_147_483_647);
    expect(setsBoundMinutes([{ ms: 1_388_310_000 }, { ms: 1_388_310_000 }])).toBe(MAX_BOUND_MINUTES);
  });

  it('cap one set\'s bound at the longest timer Node can hold', async () => {
    const { setBoundMs, TIMER_LIMIT_MS } = await import('../mutation/passes.mjs');
    expect(setBoundMs(1_377)).toBe(TIMER_LIMIT_MS);
    expect(setBoundMs(1_376)).toBe(1_376 * 4 * 390_000 + 60_000);
  });
});

describe('the Stryker options', () => {
  it('bound the run with no mutant after the reruns above the largest budget a rerun can have', async () => {
    const { controlBoundMinutes, PASSES } = await import('../mutation/passes.mjs');
    for (const name of ['a2', 'b2'] as const) {
      const rerun = PASSES[name];
      // Stryker's budget: timeoutFactor times a run with no mutant up to its bound, plus timeoutMS, plus its overhead.
      const largest = rerun.timeoutFactor * rerun.dryRunTimeoutMinutes * 60_000 + rerun.timeoutMS;
      expect(controlBoundMinutes(rerun) * 60_000 - largest, name).toBeGreaterThanOrEqual(5 * 60_000);
    }
    expect(controlBoundMinutes(PASSES.a2)).toBe(354);
    expect(controlBoundMinutes(PASSES.b2)).toBe(125);
    // control-b2 runs every file that failed in pass B, each of which could take a whole b2 budget.
    expect(controlBoundMinutes(PASSES.b2, 3)).toBe(365);
    expect(controlBoundMinutes(PASSES.a2, 0)).toBe(354);
    const { MAX_BOUND_MINUTES } = await import('../mutation/passes.mjs');
    expect(controlBoundMinutes(PASSES.a2, 1_000)).toBe(MAX_BOUND_MINUTES);
    // A run with no mutant of every related fast file took 27.9 minutes on a busy machine; 27 more hold one fast
    // file rerun alone at its whole bound.
    for (const name of ['a', 'a2'] as const) expect(PASSES[name].dryRunTimeoutMinutes, name).toBe(87);
  });

  it("bound pass B's own run with no mutant at three hours and a child file's rerun alone, and b2's, which the bound after the reruns is built from, at fifteen minutes", async () => {
    const { controlBoundMinutes, PASSES } = await import('../mutation/passes.mjs');
    expect(PASSES.b.dryRunTimeoutMinutes).toBe(225);
    expect(PASSES.b2.dryRunTimeoutMinutes).toBe(15);
    expect(PASSES.a.dryRunTimeoutMinutes).toBe(87);
    expect(PASSES.a2.dryRunTimeoutMinutes).toBe(87);
    // The run with no mutant after b2 runs every file that failed in pass B, bound per file as a b2 rerun is.
    expect(controlBoundMinutes(PASSES.b2, 2)).toBe(245);
    const gate = fs.readFileSync(path.join(root, 'test', 'mutation', 'touched.mjs'), 'utf8');
    expect(gate).toContain("const rerun = tier === 'a' ? PASSES.a2 : PASSES.b2;");
    expect(gate).not.toMatch(/controlBoundMinutes\(PASSES\.b\b/);
  });

  it('take nothing from a Stryker config file in the bot root, and never mutate in place', async () => {
    const { ConfigReader } = await import('../node_modules/@stryker-mutator/core/dist/src/config/config-reader.js');
    const { COMMON, PASSES } = await import('../mutation/passes.mjs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smdb-config-'));
    const cwd = process.cwd();
    onTestFinished(() => { process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true }); });
    fs.writeFileSync(path.join(dir, 'stryker.config.json'), JSON.stringify({ inPlace: true, buildCommand: 'npm run build', mutator: { excludedMutations: ['EqualityOperator'] } }));
    process.chdir(dir);
    const quiet = () => {};
    const log = { debug: quiet, info: quiet, warn: quiet, error: quiet, trace: quiet, fatal: quiet, isDebugEnabled: () => false, isTraceEnabled: () => false };
    for (const [name, pass] of Object.entries(PASSES)) {
      const options = await new ConfigReader(log as never, { validate() {} } as never).readConfig({ ...COMMON, ...pass, mutate: ['src/a.ts:1-2'] });
      expect(options.inPlace, name).toBe(false);
      expect(options.mutator?.excludedMutations ?? [], name).toEqual([]);
      expect(options.buildCommand, name).toBe('buildCommand' in pass ? pass.buildCommand : undefined);
    }
  });

  it('run pass B and the reruns one at a time, as their runs with no mutant are, since no rerun clears a hang there', async () => {
    const { PASSES } = await import('../mutation/passes.mjs');
    for (const name of ['a2', 'b', 'b2'] as const) expect(PASSES[name].concurrency, name).toBe(1);
    const gate = fs.readFileSync(path.join(root, 'test', 'mutation', 'touched.mjs'), 'utf8');
    expect(gate).toContain("await passOn('b', 'b', 'b', forB, PASSES.b);");
    expect(gate).toContain("await passOn('b2', `b2-${group}`, 'b', on, PASSES.b2, [killer]);");
  });
});

describe('a property under the gate', () => {
  it('draws from the one seed the gate sets for its run', { timeout: 180_000 }, () => {
    const vitest = path.join(root, 'test', 'node_modules', 'vitest', 'vitest.mjs');
    const run = spawnSync(process.execPath, [vitest, 'run', '--project', 'fast', 'unit/propertySeed.test.ts'], {
      cwd: path.join(root, 'test'), encoding: 'utf8', timeout: 150_000, env: { ...process.env, SMDB_TEST_SEED: '12345' },
    });
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    expect(run.stdout).toMatch(/1 passed/);
  });

  it('refuses a seed that is no integer, in the gate and in every test file, before the file makes its data root', { timeout: 180_000 }, () => {
    const env = { ...process.env, SMDB_TEST_SEED: '1.5' };
    const guard = guarded(env);
    const gate = spawnSync(process.execPath, [path.join(root, 'test', 'mutation', 'touched.mjs'), '--mutate', 'src/bot/internalSetup/fleet/nodeIdentity.ts:1-1'], { cwd: root, encoding: 'utf8', timeout: 60_000, env: guard.env });
    expect(guard.called()).toBe(false);
    expect(gate.status).toBe(2);
    expect(gate.stderr).toContain('SMDB_TEST_SEED must be an integer, not 1.5');
    const vitest = path.join(root, 'test', 'node_modules', 'vitest', 'vitest.mjs');
    // A temp dir of its own, so the refused file's leftovers, if any, are its alone.
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'smdb-seedtemp-'));
    onTestFinished(() => fs.rmSync(temp, { recursive: true, force: true }));
    const tests = spawnSync(process.execPath, [vitest, 'run', '--project', 'fast', 'unit/propertySeed.test.ts'],
      { cwd: path.join(root, 'test'), encoding: 'utf8', timeout: 150_000, env: { ...env, TEMP: temp, TMP: temp, TMPDIR: temp } });
    expect(tests.status).not.toBe(0);
    expect(`${tests.stdout}${tests.stderr}`).toContain('SMDB_TEST_SEED must be an integer, not 1.5');
    expect(fs.readdirSync(temp).filter(name => name.startsWith('smdb-test-'))).toEqual([]);
  });
});
