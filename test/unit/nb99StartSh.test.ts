import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, type TestContext } from 'vitest';
import { HEAVY_TEST_MS } from '../helpers/time.mjs';

// NB99 test 4: the image's compile step (the RUN lines of the Dockerfile) and start.sh, run by sh against a temporary
// tree whose /app and /data are folders of it. tsc is a stand-in that copies each .ts to its .js and fails on a file
// that holds TYPE_ERROR; the bot is a script that prints one line. sync and id are shell functions: sync prints its
// arguments and the marks that are there when it is called, and fails for a path that is missing or is NB105_FAIL.

const repo = path.resolve(__dirname, '..', '..');
const read = (name: string): string => fs.readFileSync(path.join(repo, name), 'utf8');
const SH = process.env.SMDB_TEST_SH || 'sh';
const NO_SH = spawnSync(SH, ['-c', 'exit 0']).status === 0 ? null : `start.sh was not run: ${SH} was not found on PATH`;
if (NO_SH) console.warn(`[nb99StartSh] ${NO_SH}`);

let root = '';
const app = (...p: string[]): string => path.join(root, 'app', ...p);
const data = (...p: string[]): string => path.join(root, 'data', ...p);
const here = (text: string): string => text.replace(/(?<![\w./-])\/(app|data)(?=[\s"'/;)]|$)/gm, (_all, name) => `${root}/${name}`);

function put(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** Every file under dir as path to content. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    out[path.relative(dir, full).replace(/\\/g, '/')] = fs.readFileSync(full, 'utf8');
  }
  return out;
}
const without = (files: Record<string, string>, ...names: string[]) => Object.fromEntries(Object.entries(files).filter(([k]) => !names.includes(k)));

const PRELUDE = `sync() {
  [ "$1" = -f ] && [ $# -gt 1 ] || { echo "SYNC OF EVERY DISK"; return 1; }
  shift
  r="$SMDB_GUARD_DIR/.."
  m=""
  [ ! -s "$r/data/applied-version.json" ] || m="$m applied"
  [ ! -s "$r/app/dist/.build-complete" ] || m="$m complete"
  echo "SYNC $*:$m"
  for p in "$@"; do [ -e "$p" ] && [ "$p" != "$NB105_FAIL" ] || { echo "sync: can't open '$p'"; return 1; }; done
}
id() { echo 1000; }
`;

function sh(script: string): { status: number | null; out: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, MSYS_NO_PATHCONV: '1', MSYS2_ARG_CONV_EXCL: '*', SMDB_GUARD_DIR: `${root}/app` };
  const run = spawnSync(SH, [script], { env, encoding: 'utf8', cwd: root });
  return { status: run.status, out: `${run.stdout}${run.stderr}` };
}

const FAKE_TSC = `#!/bin/sh
cd /app
echo "$*" >> /app/../tsc.log
[ -f /app/tsconfig.json ] || { echo "error TS5058: The specified path does not exist: 'tsconfig.json'."; exit 1; }
[ ! -f /app/../tsc-dies ] || exit 137
find build -type f -name "*.ts" | while read -r f; do
  t="dist/\${f#build/}"
  mkdir -p "$(dirname "$t")"
  cp "$f" "\${t%.ts}.js"
done
echo "record $(find build -type f -name '*.ts' | wc -l)" > dist/.tsbuildinfo
bad=$(grep -rl TYPE_ERROR build | sort)
[ -z "$bad" ] && exit 0
for f in $bad; do echo "$f(1,7): error TS2322: Type 'string' is not assignable to type 'number'."; done
exit 2
`;

/** The Dockerfile's RUN instruction that holds this text, as the shell gets it. */
function dockerRun(holds: string): string {
  const found = read('Dockerfile').replace(/\\\n/g, '').split('\n').filter(line => line.startsWith('RUN ') && line.includes(holds));
  expect(found).toHaveLength(1);
  return found[0].slice(4);
}

/** The image's compile step, then its metadata and build-info steps. */
function buildImage(): { status: number | null; out: string } {
  const steps = [dockerRun('/.bin/tsc'), dockerRun("writeFileSync('/app/image-version.json'"), dockerRun('build-info.js')];
  let out = '';
  for (const step of steps) {
    put(path.join(root, 'step.sh'), `${PRELUDE}${here(step)}\n`);
    const run = sh(path.join(root, 'step.sh'));
    out += run.out;
    if (run.status !== 0) return { status: run.status, out };
  }
  return { status: 0, out };
}

const start = () => sh(path.join(root, 'app', 'start.sh'));
const compiles = (): number => (fs.existsSync(path.join(root, 'tsc.log')) ? text(path.join(root, 'tsc.log')).trim().split('\n').length : 0);
const text = (file: string): string => fs.readFileSync(file, 'utf8');
const addModule = (name: string, code: string, extra: Record<string, string> = {}): void => {
  put(data('appstore-modules', name, 'module.json'), JSON.stringify({ name }));
  put(data('appstore-modules', name, 'index.ts'), code);
  for (const [file, text] of Object.entries(extra)) put(data('appstore-modules', name, file), text);
};

/** A tree as the image holds it, compiled by the image's own step. */
function image(): void {
  const built = buildImage();
  expect(built.out).not.toContain('error');
  expect(built.status).toBe(0);
  fs.rmSync(path.join(root, 'tsc.log'));
}

beforeEach((ctx: TestContext) => {
  if (NO_SH) ctx.skip(NO_SH);
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nb99-')).replace(/\\/g, '/');
  put(app('src', 'index.ts'), 'console.log(["BOT RAN", ...process.argv.slice(2)].join(" ")); process.exit(Number(process.env.NB99_EXIT || 0));\n');
  put(app('src', 'bot', 'modules', 'baked', 'index.ts'), 'exports.baked = 1;\n');
  put(app('src', 'bot', 'modules', 'baked', 'old.ts'), 'exports.old = 1;\n');
  put(app('src', 'bot', 'modules', 'baked', 'module.json'), '{"name":"baked"}');
  put(app('src', 'webui', 'public', 'index.html'), '<html></html>');
  put(app('package.json'), '{"version":"1.2.3"}');
  put(app('.build-meta.json'), '{"commit":"3f2b8c1aaaaaaaa","branch":"main"}');
  put(app('tsconfigprod.json'), '{"compilerOptions":{}}');
  put(app('custom-seed', 'README.md'), 'seed');
  put(app('custom-seed', 'modulesDev', '.gitkeep'), '');
  fs.mkdirSync(app('dist'));
  fs.mkdirSync(app('custom'));
  put(app('node_modules', '.bin', 'tsc'), here(FAKE_TSC));
  fs.chmodSync(app('node_modules', '.bin', 'tsc'), 0o755);
  put(app('safety-check.js'), here(read('safety-check.js')));
  put(app('start.sh'), here(read('start.sh')).replace('#!/bin/sh\n', `#!/bin/sh\n${PRELUDE}`));
});

afterEach(() => {
  delete process.env.NB99_EXIT;
  delete process.env.NB105_FAIL;
  if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  root = '';
});

describe("the image's compile step", () => {
  it('keeps the compile, its record, the assets and build-info.js in /app/dist-base, and leaves /app/dist empty', () => {
    const built = buildImage();
    expect(built.status).toBe(0);
    expect(compiles()).toBe(1);
    const base = tree(app('dist-base'));
    expect(Object.keys(base).sort()).toEqual([
      '.tsbuildinfo', 'bot/modules/baked/index.js', 'bot/modules/baked/module.json', 'bot/modules/baked/old.js',
      'index.js', 'webui/public/build-info.js', 'webui/public/index.html',
    ]);
    expect(base['webui/public/build-info.js']).toMatch(/^window\.BOT_BUILD = \{"version":"1\.2\.3","commit":"3f2b8c1aaaaaaaa",.*\};\n$/);
    expect(fs.readdirSync(app('dist'))).toEqual([]);
    expect(text(app('tsconfig.json'))).toBe(text(app('tsconfigprod.json')));
  }, HEAVY_TEST_MS);

  it('fails on a type error and prints it', () => {
    put(app('src', 'index.ts'), 'const TYPE_ERROR = 1;\n');
    const built = buildImage();
    expect(built.status).not.toBe(0);
    expect(built.out).toContain('build/index.ts(1,7): error TS2322');
  }, HEAVY_TEST_MS);

  it('stands after the updater is chosen and before the build metadata, whose change would repeat it', () => {
    const file = read('Dockerfile');
    const compile = file.indexOf('/.bin/tsc');
    expect(compile).toBeGreaterThan(file.indexOf('updater_local/*'));
    expect(compile).toBeLessThan(file.indexOf('COPY --chown=node:node .build-meta.json'));
    expect(compile).toBeLessThan(file.indexOf('ARG BUILD_DATE'));
  });
});

describe('start.sh in a new container', () => {
  it('with nothing merged starts the compile of the image and runs no compile', () => {
    image();
    const run = start();
    expect(run.out).toContain('BOT RAN\n');
    expect(run.status).toBe(0);
    expect(compiles()).toBe(0);
    expect(fs.existsSync(app('tsconfig.json'))).toBe(true);
    expect(tree(app('build'))).toEqual(tree(app('src')));
    expect(without(tree(app('dist')), '.build-complete')).toEqual(tree(app('dist-base')));
    expect(text(app('dist', '.build-complete'))).toBe('3f2b8c1aaaaaaaa');
    expect(tree(app('custom'))).toEqual(tree(app('custom-seed')));
    expect(fs.existsSync(data('applied-version.json'))).toBe(true);
    expect(fs.existsSync(data('build-safe-mode.json'))).toBe(false);
  }, HEAVY_TEST_MS);

  it('a second start of the same container stages nothing', () => {
    image();
    start();
    put(app('dist', 'kept.txt'), 'kept');
    const run = start();
    expect(run.out).toContain('BOT RAN\n');
    expect(fs.existsSync(app('dist', 'kept.txt'))).toBe(true);
  }, HEAVY_TEST_MS);

  it('a module folder is merged and compiled once, its assets beside it', () => {
    image();
    addModule('poll', 'exports.poll = 1;\n', { 'panels/view.json': '{"v":1}' });
    const run = start();
    expect(run.out).toContain('BOT RAN\n');
    expect(compiles()).toBe(1);
    expect(tree(app('dist', 'bot', 'modules', 'poll'))).toEqual({ 'index.js': 'exports.poll = 1;\n', 'module.json': '{"name":"poll"}', 'panels/view.json': '{"v":1}' });
    expect(fs.existsSync(app('dist', 'webui', 'public', 'build-info.js'))).toBe(true);
    expect(fs.existsSync(data('applied-version.json'))).toBe(true);
  }, HEAVY_TEST_MS);

  it('a custom file the seed does not hold is merged and compiled; one under bot/internalSetup is not', () => {
    image();
    put(app('custom', 'bot', 'internalSetup', 'x.ts'), 'exports.x = 1;\n');
    expect(start().out).toContain('BOT RAN\n');
    expect(compiles()).toBe(0);
    expect(fs.existsSync(app('build', 'bot', 'internalSetup'))).toBe(false);

    fs.rmSync(app('dist'), { recursive: true });
    put(app('custom', 'bot', 'a file.ts'), 'exports.mine = 1;\n');
    expect(start().out).toContain('BOT RAN\n');
    expect(compiles()).toBe(1);
    expect(text(app('dist', 'bot', 'a file.js'))).toBe('exports.mine = 1;\n');
    expect(fs.existsSync(app('dist', 'bot', 'internalSetup'))).toBe(false);
  }, HEAVY_TEST_MS);

  // The names of a rollback that was cut (NB126): copyOver in src/webui/routes/update.ts and in rollback.js.
  it('what a cut rollback left beside its place is neither merged nor compiled', () => {
    image();
    addModule('.poll.rollback-new', 'const TYPE_ERROR = 1;\n');
    addModule('.old.rollback-old', 'exports.old = 1;\n');
    put(app('custom', 'bot', '.extra.rollback-new', 'x.ts'), 'const TYPE_ERROR = 1;\n');
    put(app('custom', 'bot', '.a file.ts.rollback-new'), 'par');
    put(app('custom', '.bot.rollback-old', 'y.ts'), 'exports.y = 1;\n');
    const run = start();
    expect(run.out).not.toContain('BUILD FAILED');
    expect(run.out).toContain('BOT RAN\n');
    expect(compiles()).toBe(0);
    expect(tree(app('build'))).toEqual(tree(app('src')));
  }, HEAVY_TEST_MS);

  it("a module that replaces one of the image's leaves none of the compiled files it no longer has", () => {
    image();
    addModule('baked', 'exports.baked = 2;\n');
    expect(start().out).toContain('BOT RAN\n');
    expect(tree(app('dist', 'bot', 'modules', 'baked'))).toEqual({ 'index.js': 'exports.baked = 2;\n', 'module.json': '{"name":"baked"}' });
    expect(text(app('dist', 'index.js'))).toBe(text(app('dist-base', 'index.js')));
  }, HEAVY_TEST_MS);
});

describe('the waits for the disk', () => {
  /** The lines of a start's log about the disk, with /app and /data as the container names them. */
  const waits = (out: string): string[] => out.split('\n').map(l => l.replaceAll(root, '')).filter(l => /^SYNC|^sync:|Waiting for the disk|can't confirm|Refresh complete/.test(l));
  const BUILD = '[Build] Waiting for the disk to write /app/build, /app/dist and /data';
  const STAMP = '[Build] Waiting for the disk to write /data/applied-version.json.tmp';
  const MARKS = '[Build] Waiting for the disk to write /app/dist/.build-complete and /data';

  it('each is named in the log first, each path is there, and each mark is written after the sync of the build', () => {
    image();
    addModule('poll', 'exports.poll = 1;\n');
    const run = start();
    expect(run.out).toContain('BOT RAN\n');
    expect(waits(run.out)).toEqual([
      BUILD, 'SYNC /app/build /app/dist /data:',
      STAMP, 'SYNC /data/applied-version.json.tmp:',
      MARKS, 'SYNC /app/dist/.build-complete /data: applied complete',
      '[Build] Refresh complete',
    ]);
    expect(waits(start().out)).toEqual([]);
  }, HEAVY_TEST_MS);

  it('a build that left out what was added syncs /data before its mark, and no path that is not there', () => {
    image();
    start();
    fs.rmSync(app('dist', '.build-complete'));
    addModule('poll', 'const TYPE_ERROR = 1;\n');
    const run = start();
    expect(run.out).toContain('BOT RAN\n');
    expect(waits(run.out)).toEqual([
      BUILD, 'SYNC /app/build /app/dist /data:',
      MARKS, 'SYNC /app/dist/.build-complete /data: complete',
      '[Build] Refresh complete',
    ]);
  }, HEAVY_TEST_MS);

  it('a build whose sync fails starts the bot with neither mark, and the next start builds again', () => {
    image();
    process.env.NB105_FAIL = `${root}/app/dist`;
    const run = start();
    expect(run.out).toContain('BOT RAN\n');
    expect(run.status).toBe(0);
    expect(waits(run.out)).toEqual([
      BUILD, 'SYNC /app/build /app/dist /data:', "sync: can't open '/app/dist'",
      "[Build] can't confirm that this build is on disk, so it is not marked as complete: the bot starts with it, and the next start builds again",
    ]);
    expect(fs.existsSync(data('applied-version.json'))).toBe(false);
    expect(fs.existsSync(app('dist', '.build-complete'))).toBe(false);

    delete process.env.NB105_FAIL;
    expect(waits(start().out)).toContain('[Build] Refresh complete');
    expect(fs.existsSync(data('applied-version.json'))).toBe(true);
  }, HEAVY_TEST_MS);

  it.each([
    ['applied-version.json', 'data/applied-version.json.tmp', "[Build] can't confirm that /data/applied-version.json is on disk; if a power cut loses it, the next start builds again"],
    ['the marks', 'app/dist/.build-complete', "[Build] can't confirm that the marks of this build are on disk; if a power cut loses them, the next start builds again"],
  ])('a sync of %s that fails is said and does not end the start', (_what, file, line) => {
    image();
    process.env.NB105_FAIL = `${root}/${file}`;
    const run = start();
    expect(run.out).toContain('BOT RAN\n');
    expect(run.status).toBe(0);
    expect(waits(run.out).filter(l => l.includes("can't confirm"))).toEqual([line]);
    expect(fs.existsSync(data('applied-version.json'))).toBe(true);
    expect(text(app('dist', '.build-complete'))).toBe('3f2b8c1aaaaaaaa');
  }, HEAVY_TEST_MS);
});

describe('an App Store change that a stop cut off (NB131)', () => {
  const NOTE = '.module-change-ended-1-1-poll';
  const CHANGED = '[Build] an App Store module changed and no compile of it is on disk whole; rebuilding';
  const poll = (version: string) => ({ 'module.json': JSON.stringify({ name: 'poll', version }), 'index.ts': `exports.poll = "${version}";\n` });
  const putModule = (folder: string, version: string): void => {
    for (const [file, code] of Object.entries(poll(version))) put(data('appstore-modules', folder, file), code);
  };
  const list = (version: string | null): void => put(data('global', 'appstore', 'installed.json'), JSON.stringify({ modules: version === null ? {} : { poll: { name: 'poll', version } } }));
  const running = (): string | null => (fs.existsSync(app('dist', 'bot', 'modules', 'poll', 'index.js')) ? text(app('dist', 'bot', 'modules', 'poll', 'index.js')) : null);

  /** The image with poll 1.0.0 merged, listed and running. */
  function pollRuns(): void {
    image();
    for (const file of ['bot/internalSetup/utils/moduleSwap', 'bot/internalSetup/utils/moduleChangeNote', 'bot/internalSetup/utils/folderChain', 'utils/dataRoot']) {
      put(app('dist-base', `${file}.js`), ts.transpileModule(read(`src/${file}.ts`), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ESNext, esModuleInterop: true } }).outputText);
    }
    putModule('poll', '1.0.0');
    list('1.0.0');
    expect(start().out).toContain('BOT RAN\n');
    expect(running()).toBe(poll('1.0.0')['index.ts']);
  }

  it.each(['.module-change-open-1-1-poll', NOTE])('the note %s makes the next start build again, and the one after it reuses that build', name => {
    pollRuns();
    putModule('poll', '2.0.0');
    list('2.0.0');
    put(app('dist', name), '');
    const run = start();
    expect(run.out).toContain(CHANGED);
    expect(run.out).not.toContain('buildId mismatch');
    expect(run.out).toContain('BOT RAN\n');
    expect(running()).toBe(poll('2.0.0')['index.ts']);
    expect(fs.existsSync(app('dist', name))).toBe(false);
    expect(text(app('dist', '.build-complete'))).toBe('3f2b8c1aaaaaaaa');
    const compiled = compiles();
    expect(start().out).toContain('reusing existing');
    expect(compiles()).toBe(compiled);
  }, HEAVY_TEST_MS);

  it('the mark is off the disk before /app/dist is removed, and a sync that fails is said', () => {
    pollRuns();
    put(app('dist', NOTE), '');
    process.env.NB105_FAIL = `${root}/app/dist`;
    const out = start().out.replaceAll(root, '');
    expect(out).toContain('[Build] Waiting for the disk to write /app/dist\nSYNC /app/dist: applied\n');
    expect(out.indexOf('SYNC /app/dist: applied')).toBeLessThan(out.indexOf('[Build] Copying /app/src'));
    expect(out).toContain("[Build] can't confirm that the removal of /app/dist/.build-complete is on disk");
    expect(out).toContain('BOT RAN\n');
  }, HEAVY_TEST_MS);

  it.each([
    ['an update cut between its two moves goes back to the version the list names', '1.0.0', { '.poll.module-old': '1.0.0', '.poll.module-new': '2.0.0' }, '1.0.0'],
    ['an update cut before its list was saved goes back as well', '1.0.0', { '.poll.module-old': '1.0.0', poll: '2.0.0' }, '1.0.0'],
    ['an update cut after its list was saved keeps the new version', '2.0.0', { '.poll.module-old': '1.0.0', poll: '2.0.0' }, '2.0.0'],
    ['an install cut after its list was saved is finished', '1.0.0', { '.poll.module-new': '1.0.0' }, '1.0.0'],
    ['an uninstall cut after its list was saved is finished', null, { '.poll.module-old': '1.0.0' }, null],
  ])('%s, and that is what is built', (_what, version, folders, runs) => {
    pollRuns();
    fs.rmSync(data('appstore-modules', 'poll'), { recursive: true });
    for (const [folder, at] of Object.entries(folders)) putModule(folder, at as string);
    list(version);
    put(app('dist', '.module-change-open-1-1-poll'), '');
    const run = start();
    expect(run.out).toContain('BOT RAN\n');
    expect(run.out).not.toContain('BUILD FAILED');
    expect(running()).toBe(runs === null ? null : poll(runs)['index.ts']);
    expect(fs.readdirSync(data('appstore-modules'))).toEqual(runs === null ? [] : ['poll']);
  }, HEAVY_TEST_MS);

  it('a change that one start could not finish is finished and built by the next, and the one after it reuses that build', () => {
    pollRuns();
    fs.renameSync(data('appstore-modules', 'poll'), data('appstore-modules', '.poll.module-old'));
    put(app('dist', '.module-change-open-1-1-poll'), '');
    const swap = app('dist-base', 'bot', 'internalSetup', 'utils', 'moduleSwap.js');
    const whole = text(swap);
    put(swap, `require('fs').renameSync = () => { throw new Error('EIO'); };\n${whole}`);
    const cut = start();
    expect(cut.out).toContain('[AppStoreManager] A change of poll was cut off and could not be finished (EIO); the next start tries again');
    expect(cut.out).toContain('BOT RAN\n');
    expect(running()).toBeNull();
    put(swap, whole);
    expect(start().out).toContain(CHANGED);
    expect(running()).toBe(poll('1.0.0')['index.ts']);
    expect(start().out).toContain('reusing existing');
  }, HEAVY_TEST_MS);

  it('a step that cannot run is said, and the bot starts', () => {
    pollRuns();
    fs.rmSync(app('dist-base', 'bot', 'internalSetup'), { recursive: true });
    putModule('.poll.module-new', '2.0.0');
    const run = start();
    expect(run.out).toContain('[Build] The App Store change that was cut off could not be finished; the next start tries again');
    expect(run.out).toContain('BOT RAN\n');
    expect(running()).toBe(poll('1.0.0')['index.ts']);
  }, HEAVY_TEST_MS);
});

describe('a merge that does not compile', () => {
  it("leaves the marker with the first error line and starts the image's compile with no second one; the next start tries again", () => {
    image();
    addModule('poll', 'const TYPE_ERROR = 1;\n');
    addModule('zoo', 'const TYPE_ERROR = 2;\n');
    put(app('custom', 'mine.ts'), 'exports.mine = 1;\n');
    const run = start();
    expect(run.out).toContain('BOT RAN\n');
    expect(run.status).toBe(0);
    expect(compiles()).toBe(1);
    expect(JSON.parse(text(data('build-safe-mode.json')))).toEqual({
      reason: "build/bot/modules/poll/index.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      timestamp: expect.any(String),
    });
    expect(tree(app('build'))).toEqual(tree(app('src')));
    expect(without(tree(app('dist')), '.build-complete')).toEqual(tree(app('dist-base')));
    expect(fs.existsSync(data('applied-version.json'))).toBe(false);

    addModule('poll', 'exports.poll = 1;\n');
    addModule('zoo', 'exports.zoo = 1;\n');
    expect(start().out).toContain('BOT RAN\n');
    expect(fs.existsSync(app('dist', 'bot', 'modules', 'zoo', 'index.js'))).toBe(true);
    expect(fs.existsSync(app('dist', 'mine.js'))).toBe(true);
    expect(fs.existsSync(data('build-safe-mode.json'))).toBe(false);
  }, HEAVY_TEST_MS);

  // With set -f the glob of the module folders matches nothing, as it does when their folder cannot be listed.
  const MODULES_UNREAD = 'find() { case "$1" in */data/appstore-modules*) echo "$1"; return 1;; esac; command find "$@"; }\n';
  it.each([
    ['a custom folder that cannot be entered', '/app/custom could not be read', (dir: string) => `cd() { [ "$1" != "${dir}/app/custom" ] || return 1; command cd "$@"; }\n`],
    ['a custom folder that cannot be read whole', '/app/custom could not be read', () => 'find() { case "$(pwd)" in */app/custom) echo ./mine.ts; return 1;; esac; command find "$@"; }\n'],
    ['a folder of modules that cannot be listed', '/data/appstore-modules could not be read', () => `set -f\n${MODULES_UNREAD}`],
    ['a module folder that cannot be read whole', '/data/appstore-modules could not be read', () => MODULES_UNREAD],
  ])('%s leaves the marker, and the next start tries again', (_what, reason, fault) => {
    image();
    addModule('poll', 'exports.poll = 1;\n');
    put(app('custom', 'mine.ts'), 'exports.mine = 1;\n');
    const whole = text(app('start.sh'));
    fs.writeFileSync(app('start.sh'), whole.replace(PRELUDE, () => PRELUDE + fault(root)));
    const run = start();
    expect(run.out).toContain('BOT RAN\n');
    expect(run.status).toBe(0);
    expect(fs.existsSync(data('build-safe-mode.json'))).toBe(true);
    expect(JSON.parse(text(data('build-safe-mode.json'))).reason).toBe(`${root}${reason}`);
    expect(fs.existsSync(data('applied-version.json'))).toBe(false);
    expect(compiles()).toBe(0);
    expect(tree(app('build'))).toEqual(tree(app('src')));
    expect(without(tree(app('dist')), '.build-complete')).toEqual(tree(app('dist-base')));

    fs.writeFileSync(app('start.sh'), whole);
    expect(start().out).toContain('BOT RAN\n');
    expect(fs.existsSync(app('dist', 'mine.js'))).toBe(true);
    expect(fs.existsSync(app('dist', 'bot', 'modules', 'poll', 'index.js'))).toBe(true);
    expect(fs.existsSync(data('build-safe-mode.json'))).toBe(false);
  }, HEAVY_TEST_MS);

  it('a compiler that ends with no error line is named with its exit code', () => {
    image();
    addModule('poll', 'exports.poll = 1;\n');
    put(path.join(root, 'tsc-dies'), '');
    expect(start().out).toContain('BOT RAN\n');
    expect(JSON.parse(text(data('build-safe-mode.json'))).reason).toBe('The TypeScript compiler ended with code 137 and named no error');
  }, HEAVY_TEST_MS);
});

describe('with the real compiler and tsconfigprod.json', () => {
  it("the image's record is good in a new container: a merge compiles what it added and leaves the rest as the image wrote it", () => {
    put(app('node_modules', '.bin', 'tsc'), `#!/bin/sh\necho run >> "${root}/tsc.log"\nexec node "${path.join(repo, 'node_modules', 'typescript', 'bin', 'tsc').replace(/\\/g, '/')}" "$@"\n`);
    put(app('tsconfigprod.json'), read('tsconfigprod.json'));
    put(app('src', 'index.ts'), "import { old } from './bot/modules/baked/old';\nconsole.log('BOT RAN');\nexport const kept: number = old;\n");
    put(app('src', 'bot', 'modules', 'baked', 'index.ts'), 'export const baked: number = 1;\n');
    put(app('src', 'bot', 'modules', 'baked', 'old.ts'), 'export const old: number = 1;\n');
    image();
    expect(Object.keys(tree(app('dist-base')))).toContain('.tsbuildinfo');
    fs.appendFileSync(app('dist-base', 'index.js'), '// from the image\n');
    addModule('poll', "import { old } from '../baked/old';\nexport const poll: number = old;\n");
    expect(start().out).toContain('BOT RAN\n');
    expect(text(app('dist', 'bot', 'modules', 'poll', 'index.js'))).toContain('exports.poll');
    expect(text(app('dist', 'index.js'))).toContain('// from the image');

    addModule('poll', "export const poll: number = 'one';\n");
    fs.rmSync(app('dist'), { recursive: true });
    expect(start().out).toContain('BOT RAN\n');
    expect(JSON.parse(text(data('build-safe-mode.json'))).reason).toBe("build/bot/modules/poll/index.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.");
    expect(fs.existsSync(app('dist', 'bot', 'modules', 'poll'))).toBe(false);
  }, HEAVY_TEST_MS);
});

describe('the crash guard in start.sh', () => {
  it('a process that ends with a code is counted in /app, and three of them start the web panel alone', () => {
    image();
    process.env.NB99_EXIT = '3';
    for (let i = 0; i < 3; i++) expect(start().status).toBe(3);
    expect(JSON.parse(text(app('update-safety.json'))).crashHistory).toHaveLength(3);
    expect(fs.existsSync(data('update-safety.json'))).toBe(false);
    delete process.env.NB99_EXIT;
    expect(start().out).toContain('BOT RAN --safe-mode\n');
  }, HEAVY_TEST_MS);
});
