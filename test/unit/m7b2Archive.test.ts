import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { syncBuiltinESMExports } from 'module';
import { Header, Pack, Parser, ReadEntry } from 'tar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// M7 tests 11 to 15 (decisions 11 and 13): GET /api/backups/:name/archive and POST /api/backups/restore-file mounted as
// server.ts mounts them, in front of a real BotManager (forkMock children), with snapshots taken by the real local
// take. A row can hold verifyTree to keep an export in flight.

const safety = vi.hoisted(() => ({ recordCrash: vi.fn(), isInSafeMode: () => false, getStatus: () => ({}), validateHealth: () => () => undefined }));
vi.mock('../../src/utils/updateSafety', () => ({ getSafetyManager: () => safety }));
vi.mock('child_process', async orig => {
  const actual = await orig<typeof import('child_process')>();
  const { fakeFork } = await import('../helpers/forkMock');
  const fork = vi.fn(() => fakeFork());
  return { ...actual, fork, default: { ...actual, fork } };
});
const h = vi.hoisted(() => ({ verifyHold: null as null | Promise<void>, afterVerify: null as null | (() => void) }));
vi.mock('../../src/bot/internalSetup/utils/backups/snapshotVerify', async orig => {
  const real = await orig<any>();
  return {
    ...real,
    verifyTree: async (...args: any[]) => {
      if (h.verifyHold) await h.verifyHold;
      const answer = await real.verifyTree(...args);
      h.afterVerify?.();
      return answer;
    },
  };
});

import { BotManager } from '../../src/webui/botManager';
import { createBackupRoutes } from '../../src/webui/routes/backups';
import { exportingNames } from '../../src/webui/backups/archive';
import { restoreSettled, _setRestoreTimingForTests } from '../../src/webui/backups/restore';
import { _resetRestoreStateForTests } from '../../src/webui/backups/restoreState';
import { prune } from '../../src/webui/backups/scheduler';
import { defaultState } from '../../src/webui/backups/state';
import { readRestoreJournal } from '../../src/bot/internalSetup/utils/backups/restoreJournal';
import { listSnapshots, readSnapshot, type Manifest } from '../../src/bot/internalSetup/utils/backups/snapshotList';
import { formatSnapshotName, importFolderName, parseWorkName } from '../../src/bot/internalSetup/utils/backups/snapshotNames';
import { _setTakeTimingForTests, takeSnapshotLocal } from '../../src/bot/internalSetup/utils/backups/snapshotTake';
import { releaseWriterLock, writerLockDepth, writerLockPath } from '../../src/bot/internalSetup/utils/writerLock';
import { dataPath } from '../../src/utils/dataRoot';
import { startApp } from '../helpers/configRig';
import { forks, forkStage } from '../helpers/forkMock';
import { exitChild, freshWriterLock, resetForks, tick } from '../helpers/nb10Rig';

const HOUR = 60 * 60 * 1000;
const seams = { pid: () => process.pid, alive: () => true, startOf: (pid: number) => `start-${pid}`, now: () => Date.now() };
const NAME = 'hourly-2026-11-13T04-00-00-000Z';
const OTHER = 'hourly-2026-11-13T05-00-00-000Z';
const BIG = crypto.randomBytes(3 * 1024 * 1024 + 17);
const FILES: Record<string, string | Buffer> = {
  '123/mod/a.json': '{"v":1}',
  '123/mod/deep/b.json': '{"b":2}',
  'global/mod/x.json': '{"x":1}',
  'global/big.bin': BIG,
};

let managers: BotManager[] = [];
let app: { url: string; close: () => Promise<void> } | null = null;

function fresh(): BotManager {
  const m = new BotManager();
  managers.push(m);
  return m;
}

function writeTree(files: Record<string, string | Buffer>): void {
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(dataPath(rel)), { recursive: true });
    fs.writeFileSync(dataPath(rel), body);
  }
}

function clearLive(): void {
  for (const e of fs.readdirSync(dataPath())) if (e !== '_snapshots') fs.rmSync(dataPath(e), { recursive: true, force: true });
}

async function snapshot(name: string, files: Record<string, string | Buffer> = FILES): Promise<Manifest> {
  clearLive();
  writeTree(files);
  expect(await takeSnapshotLocal({ name, kind: 'hourly' }, fresh())).toMatchObject({ ok: true });
  const entry = readSnapshot(name);
  if (entry.state !== 'complete') throw new Error(`${name} was not taken`);
  return entry.manifest;
}

async function serve(m: BotManager = fresh()): Promise<string> {
  app = await startApp(a => a.use('/api/backups', createBackupRoutes(m)));
  return app.url;
}

async function getArchive(url: string, name: string): Promise<{ status: number; type: string | null; bytes: Buffer }> {
  const res = await fetch(`${url}/api/backups/${encodeURIComponent(name)}/archive`);
  return { status: res.status, type: res.headers.get('content-type'), bytes: Buffer.from(await res.arrayBuffer()) };
}

async function postArchive(url: string, bytes: Buffer): Promise<{ status: number; body: any }> {
  const res = await fetch(`${url}/api/backups/restore-file`, { method: 'POST', headers: { 'content-type': 'application/gzip' }, body: new Uint8Array(bytes) });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch {}
  return { status: res.status, body };
}

type Item = { path: string; type: string; data: Buffer; linkpath?: string };

async function entriesOf(bytes: Buffer): Promise<Item[]> {
  const items: Item[] = [];
  const parser = new Parser({ strict: true });
  parser.on('entry', (e: ReadEntry) => {
    const chunks: Buffer[] = [];
    e.on('data', (c: Buffer) => chunks.push(c));
    e.on('end', () => items.push({ path: e.path, type: e.type, data: Buffer.concat(chunks), linkpath: e.linkpath }));
  });
  await new Promise<void>((resolve, reject) => {
    parser.on('end', () => resolve());
    parser.on('error', reject);
    parser.end(bytes);
  });
  return items;
}

type Spec = { path: string; type?: 'File' | 'Directory' | 'SymbolicLink'; body?: string | Buffer; linkpath?: string };

async function makeArchive(specs: Spec[]): Promise<Buffer> {
  const pack = new Pack({ gzip: true, portable: true, preservePaths: true, jobs: Infinity });
  const chunks: Buffer[] = [];
  pack.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<void>(resolve => pack.on('end', () => resolve()));
  for (const s of specs) {
    const body = typeof s.body === 'string' ? Buffer.from(s.body) : s.body;
    const type = s.type ?? (body ? 'File' : 'Directory');
    const entry = new ReadEntry(new Header({ path: s.path, type, size: body?.length ?? 0, mode: 0o644, linkpath: s.linkpath, mtime: new Date(0) }));
    pack.write(entry);
    if (body) entry.end(body);
    else entry.end();
  }
  pack.end();
  await done;
  return Buffer.concat(chunks);
}

const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');
const topOfSnapshots = () => fs.readdirSync(dataPath('_snapshots')).sort();

beforeEach(() => {
  for (const e of fs.readdirSync(dataPath())) fs.rmSync(dataPath(e), { recursive: true, force: true });
  resetForks();
  forkStage.stages = ['shared', 'guild'];
  freshWriterLock('webui');
  _setTakeTimingForTests({ pollMs: 5 }, seams);
  _setRestoreTimingForTests({ stopMs: 2000 });
  _resetRestoreStateForTests();
  h.verifyHold = null;
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  managers = [];
});

afterEach(async () => {
  h.verifyHold = null;
  h.afterVerify = null;
  await restoreSettled();
  await app?.close();
  app = null;
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const m of managers) m.cancelCrashRestart();
  for (const child of forks.children) if (child.exitCode === null && child.signalCode === null) exitChild(child, 0);
  while (writerLockDepth() > 0) releaseWriterLock();
  fs.rmSync(writerLockPath(), { force: true });
  _setTakeTimingForTests();
  _setRestoreTimingForTests();
  _resetRestoreStateForTests();
});

describe('GET /api/backups/:name/archive (decision 11)', () => {
  it('test 11: the archive holds the record and exactly the manifest\'s folders and files, each with its sha256', async () => {
    const manifest = await snapshot(NAME);
    const got = await getArchive(await serve(), NAME);
    expect(got.status).toBe(200);
    expect(got.type).toBe('application/gzip');
    const items = await entriesOf(got.bytes);
    expect(items.map(i => i.path).sort()).toEqual([
      `${NAME}/`, `${NAME}/manifest.json`, `${NAME}/data/`,
      ...manifest.dirs.map(d => `${NAME}/data/${d}/`),
      ...manifest.files.map(f => `${NAME}/data/${f.path}`),
    ].sort());
    expect(items.every(i => i.type === 'File' || i.type === 'Directory')).toBe(true);
    expect(manifest.files.length).toBe(4);
    for (const f of manifest.files) {
      const item = items.find(i => i.path === `${NAME}/data/${f.path}`)!;
      expect(sha(item.data)).toBe(f.sha256);
      expect(item.data.length).toBe(f.size);
    }
    expect(sha(items.find(i => i.path === `${NAME}/data/global/big.bin`)!.data)).toBe(sha(BIG));
    const record = items.find(i => i.path === `${NAME}/manifest.json`)!;
    expect(record.data.equals(fs.readFileSync(dataPath('_snapshots', NAME, 'manifest.json')))).toBe(true);
    expect(exportingNames()).toEqual([]);
  });

  it('test 12: a file changed after the take answers 409 naming it, and no tar bytes are sent', async () => {
    await snapshot(NAME);
    fs.writeFileSync(dataPath('_snapshots', NAME, 'data', '123', 'mod', 'a.json'), '{"v":9}');
    const url = await serve();
    const res = await fetch(`${url}/api/backups/${NAME}/archive`);
    expect(res.status).toBe(409);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toContain('123/mod/a.json (content)');
    expect(body.differences).toEqual([{ path: '123/mod/a.json', reason: 'content' }]);
    expect(exportingNames()).toEqual([]);
  });

  it('a file that changes after the check cuts the stream before the archive\'s end', async () => {
    await snapshot(NAME);
    h.afterVerify = () => fs.writeFileSync(dataPath('_snapshots', NAME, 'data', 'global', 'mod', 'x.json'), '{"x":9}');
    const url = await serve();
    const res = await fetch(`${url}/api/backups/${NAME}/archive`);
    expect(res.status).toBe(200);
    await expect(res.arrayBuffer()).rejects.toThrow();
    await vi.waitFor(() => expect(console.warn).toHaveBeenCalledWith(`[Backup] Sending ${NAME} as an archive stopped: data/global/mod/x.json changed after the check (content)`));
    expect(exportingNames()).toEqual([]);
  });

  it('answers 404 for a name that is no backup\'s and for one not taken', async () => {
    const url = await serve();
    for (const name of ['not-a-backup', '.restore-2026-11-13T04-00-00-000Z', NAME]) {
      const got = await getArchive(url, name);
      expect(got.status).toBe(404);
      expect(JSON.parse(got.bytes.toString('utf8'))).toEqual({ success: false, error: `No backup is named ${name}.` });
    }
  });

  it('test 13: a prune while an export of an hourly past 48 hours runs keeps it; after the export the prune removes it', async () => {
    const now = Date.now();
    const old = formatSnapshotName('hourly', now - 50 * HOUR);
    const newer = formatSnapshotName('hourly', now - HOUR);
    await snapshot(old, { 'global/a.json': '{"a":1}' });
    await snapshot(newer, { 'global/a.json': '{"a":2}' });
    let release: () => void = () => undefined;
    h.verifyHold = new Promise<void>(resolve => { release = resolve; });
    const url = await serve();
    const pending = getArchive(url, old);
    await vi.waitFor(() => expect(exportingNames()).toEqual([old]));
    await prune(Date.now(), await listSnapshots(), defaultState());
    expect(fs.existsSync(dataPath('_snapshots', old))).toBe(true);
    h.verifyHold = null;
    release();
    expect((await pending).status).toBe(200);
    expect(exportingNames()).toEqual([]);
    await prune(Date.now(), await listSnapshots(), defaultState());
    expect(fs.existsSync(dataPath('_snapshots', old))).toBe(false);
    expect(fs.existsSync(dataPath('_snapshots', newer))).toBe(true);
  });
});

describe('POST /api/backups/restore-file (decision 13)', () => {
  const recordOf = (manifest: Manifest) => JSON.stringify(manifest);

  it.each([
    ['a symbolic link', (m: Manifest) => [{ path: `${NAME}/` }, { path: `${NAME}/manifest.json`, body: recordOf(m) }, { path: `${NAME}/data/` }, { path: `${NAME}/data/link`, type: 'SymbolicLink' as const, linkpath: '../../x' }], 'is a symbolic link'],
    ['an absolute path', (m: Manifest) => [{ path: `/${NAME}/` }, { path: `/${NAME}/manifest.json`, body: recordOf(m) }], 'is an absolute path'],
    ['a ".." path', (m: Manifest) => [{ path: `${NAME}/` }, { path: `${NAME}/manifest.json`, body: recordOf(m) }, { path: `${NAME}/data/../../escaped.json`, body: '{}' }], 'holds ".."'],
    ['two top folders', (m: Manifest) => [{ path: `${NAME}/` }, { path: `${NAME}/manifest.json`, body: recordOf(m) }, { path: `${OTHER}/` }], `more than one top folder (${NAME} and ${OTHER})`],
  ])('test 14: refuses an archive holding %s, leaving no folder in _snapshots', async (_label, specsOf, words) => {
    const manifest = await snapshot(NAME);
    fs.rmSync(dataPath('_snapshots', NAME), { recursive: true, force: true });
    const before = topOfSnapshots();
    const res = await postArchive(await serve(), await makeArchive(specsOf(manifest)));
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toContain(words);
    expect(res.body.error).toContain('Nothing from the archive was kept.');
    expect(topOfSnapshots()).toEqual(before);
    expect(fs.existsSync(dataPath('escaped.json'))).toBe(false);
    expect(fs.existsSync(dataPath('_snapshots', 'escaped.json'))).toBe(false);
    expect(readRestoreJournal()).toEqual({ state: 'none' });
  });

  it('test 14: refuses an archive whose record names another folder, leaving no folder in _snapshots', async () => {
    await snapshot(NAME);
    const url = await serve();
    const items = await entriesOf((await getArchive(url, NAME)).bytes);
    const moved = await makeArchive(items.map(i => ({
      path: i.path.replace(NAME, OTHER), type: i.type as 'File' | 'Directory', body: i.type === 'File' ? i.data : undefined,
    })));
    const before = topOfSnapshots();
    const res = await postArchive(url, moved);
    expect(res.status).toBe(400);
    expect(res.body.error).toContain(`it names the backup "${NAME}"`);
    expect(topOfSnapshots()).toEqual(before);
    expect(topOfSnapshots().some(n => n.startsWith('.import-'))).toBe(false);
  });

  it('test 15: a valid archive adds the snapshot and starts its restore; a prune right after, and after the restore, keeps it', async () => {
    const now = Date.now();
    const old = formatSnapshotName('hourly', now - 50 * HOUR);
    const newer = formatSnapshotName('hourly', now - HOUR);
    const manifest = await snapshot(old);
    await snapshot(newer, { 'global/a.json': '{"a":2}' });
    const url = await serve();
    const archive = (await getArchive(url, old)).bytes;
    fs.rmSync(dataPath('_snapshots', old), { recursive: true, force: true });
    const res = await postArchive(url, archive);
    expect(res).toEqual({ status: 202, body: { success: true, state: 'started', name: old, imported: old, reused: false } });
    const placed = readSnapshot(old);
    expect(placed.state).toBe('complete');
    expect(placed.state === 'complete' && placed.manifest).toEqual(manifest);
    await prune(Date.now(), await listSnapshots(), defaultState());
    expect(fs.existsSync(dataPath('_snapshots', old))).toBe(true);
    await restoreSettled();
    const journal = readRestoreJournal();
    expect(journal.state === 'read' && [journal.journal.name, journal.journal.stage]).toEqual([old, 'placed']);
    await prune(Date.now(), await listSnapshots(), defaultState());
    expect(fs.existsSync(dataPath('_snapshots', old))).toBe(true);
    expect(fs.readFileSync(dataPath('global', 'big.bin')).equals(BIG)).toBe(true);
    expect(topOfSnapshots().some(n => n.startsWith('.import-'))).toBe(false);
  });

  it('uses the backup already on the bot when its record is the same, and refuses one whose record differs', async () => {
    await snapshot(NAME, { 'global/a.json': '{"a":1}' });
    const url = await serve();
    const archive = (await getArchive(url, NAME)).bytes;
    const res = await postArchive(url, archive);
    expect(res).toEqual({ status: 202, body: { success: true, state: 'started', name: NAME, imported: NAME, reused: true } });
    await restoreSettled();
    const differs = JSON.parse(fs.readFileSync(dataPath('_snapshots', NAME, 'manifest.json'), 'utf8'));
    differs.botVersion = 'other';
    fs.writeFileSync(dataPath('_snapshots', NAME, 'manifest.json'), JSON.stringify(differs));
    const again = await postArchive(url, archive);
    expect(again.status).toBe(409);
    expect(again.body.error).toContain(`A backup named ${NAME} is already on the bot and its record differs from the archive's.`);
  });

  it('refuses a body that is not a tar archive', async () => {
    const before = fs.existsSync(dataPath('_snapshots')) ? topOfSnapshots() : [];
    const res = await postArchive(await serve(), Buffer.from('not an archive at all'));
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('The archive is not a backup this bot can read');
    expect(topOfSnapshots()).toEqual(before);
  });
});

describe('the .import- work folders (decision 13)', () => {
  it('parse as work folders, and the prune removes one older than an hour and keeps a newer one', async () => {
    const now = Date.now();
    const stale = importFolderName(now - 2 * HOUR);
    const recent = importFolderName(now - 10 * 60 * 1000);
    expect(parseWorkName(stale)).toEqual({ work: 'import', time: now - 2 * HOUR });
    fs.mkdirSync(dataPath('_snapshots', stale, 'x'), { recursive: true });
    fs.mkdirSync(dataPath('_snapshots', recent), { recursive: true });
    await prune(now, await listSnapshots(), defaultState());
    await tick(1);
    expect(topOfSnapshots()).toEqual([recent]);
  });
});
