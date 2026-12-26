import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

const repo = path.resolve(__dirname, '..', '..');
const startSh = fs.readFileSync(path.join(repo, 'start.sh'), 'utf8');

describe('start.sh rebuild completion', () => {
  it('drops the applied stamp before the rebuild touches dist', () => {
    const branch = startSh.indexOf('rebuilding /app/build and /app/dist');
    const drop = startSh.indexOf('rm -f /data/applied-version.json', branch);
    const stage = startSh.indexOf('stage_image', branch);
    expect(branch).toBeGreaterThan(0);
    expect(drop).toBeGreaterThan(branch);
    expect(drop).toBeLessThan(stage);
  });

  it('syncs dist, writes the stamp through a temp file, and writes the marker in dist last', () => {
    const info = startSh.lastIndexOf('stage_image');
    const sync = startSh.indexOf('sync -f /app/build /app/dist /data;', info);
    const tmp = startSh.indexOf('/data/applied-version.json.tmp', info);
    const mv = startSh.indexOf('mv /data/applied-version.json.tmp /data/applied-version.json', info);
    const marker = startSh.indexOf('/app/dist/.build-complete', mv);
    expect(info).toBeGreaterThan(0);
    expect(sync).toBeGreaterThan(info);
    expect(tmp).toBeGreaterThan(sync);
    expect(mv).toBeGreaterThan(tmp);
    expect(marker).toBeGreaterThan(mv);
    expect(startSh.indexOf('sync -f /app/dist/.build-complete /data', marker)).toBeGreaterThan(marker);
  });

  it('reuses dist only with the marker for this buildId, a non-empty index.js and no note of a module that changed', () => {
    const cond = startSh.split('\n').find(l => l.startsWith('if ') && l.includes('[ "$IMAGE_BUILD_ID" != "$APPLIED_BUILD_ID" ]')) ?? '';
    expect(cond).toContain('[ "$MODULE_CHANGE" -eq 1 ] || ');
    expect(cond).toContain('[ ! -s /app/dist/index.js ]');
    expect(cond).toContain('$BUILD_COMPLETE_ID');
    expect(startSh).toContain('the previous build is not on disk whole; rebuilding');
  });
});

describe('sync as a program', () => {
  // The program and its arguments on one line of a shell script, or in one call of a script; a function of the name is none.
  const SHELL = /(?:^|[;&|(!]|\b(?:if|then|else|do|while|until|exec|RUN)\s)\s*(?:\/(?:usr\/)?bin\/)?sync(?![\w(.-])([^;&|)]*)/g;
  const CALL = /\b(?:exec|execFile|spawn)(?:Sync|Async)?\s*\(\s*(['"`])(?:\/(?:usr\/)?bin\/)?sync(?![\w.-])([^'"`]*)\1(\s*,\s*\[[^\]]*\])?/g;
  const namesPath = (args: string): boolean => args.split(/[\s,[\]'"`]+/).some(word => word !== '' && !word.startsWith('-'));
  const inShell = (text: string): string[] => text.split('\n').filter(l => !l.trim().startsWith('#')).flatMap(l => [...l.matchAll(SHELL)].map(m => m[1]));
  const inScript = (text: string): string[] => [...text.matchAll(CALL)].map(m => m[2] + (m[3] ?? ''));

  function files(entry: string): string[] {
    const full = path.join(repo, entry);
    if (!fs.statSync(full).isDirectory()) return [entry];
    return fs.readdirSync(full).filter(name => name !== 'node_modules').flatMap(name => files(`${entry}/${name}`));
  }

  it('is found with and without a path', () => {
    expect(inShell('sync\n  sync -f\nif sync; then\nsync() { :; }\n# sync\nsync -f /app/dist || exit 1\nRUN sync').map(namesPath)).toEqual([false, false, false, true, false]);
    expect(inScript("exec('sync'); execAsync('sync -f', {}); spawn('sync', ['-f']); spawnSync('sync', ['-f', dir]); exec(\"sync -d dist\")").map(namesPath)).toEqual([false, false, false, true, true]);
  });

  it('is never run without a path, which would wait for every disk of the machine', () => {
    const uses = ['start.sh', 'setup.sh', 'smdb.sh', 'Dockerfile', 'rollback.js', 'safety-check.js', 'scripts', 'updaters', 'src']
      .flatMap(files)
      .filter(f => /(?:\.(?:sh|js|cjs|mjs|ts)|Dockerfile)$/.test(f))
      .flatMap(f => {
        const text = fs.readFileSync(path.join(repo, f), 'utf8');
        return (/\.sh$|Dockerfile$/.test(f) ? inShell(text) : inScript(text)).map(args => ({ f, args }));
      });
    expect(uses.filter(u => !namesPath(u.args))).toEqual([]);
    expect(uses.map(u => u.f)).toEqual(['start.sh', 'start.sh', 'start.sh', 'start.sh', 'src/bot/internalSetup/utils/moduleReloader.ts']);
  });
});

describe('the compose overlay description', () => {
  it('says when /app/custom is applied', () => {
    const compose = fs.readFileSync(path.join(repo, 'docker-compose.yml'), 'utf8');
    expect(compose).toContain('Applied when the container is rebuilt: a new image or a recreate; a plain restart keeps the previous build');
  });
});
