import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dataPath } from '../../src/utils/dataRoot';
import { getFlushFailures, getPending, MKDIR_RETRY_MS, setGuildViewCache } from '../../src/bot/internalSetup/utils/dataBackends/fileBackend';
import * as dm from '../../src/bot/internalSetup/utils/dataManager';
import { setBackendKind } from '../helpers/backendKind';
import { REAL_FS } from '../helpers/forwardingFs';
import { WAIT_MS } from '../helpers/time.mjs';

vi.mock('fs', async orig => (await import('../helpers/forwardingFs')).forwardingFs(await orig<any>()));

// NB67: a delete that lands removes the folders it emptied; a write accepted into such a folder at the same time is
// never refused, lost or failed because of that removal.

const real = (fs as any)[REAL_FS] as typeof fs;
let guilds = 9_467_000_000;
let errors: string[];
// Every gate a test holds, opened after it so a failed row never leaves a flush waiting.
let gates: Array<() => void> = [];

beforeEach(() => {
  errors = [];
  gates = [];
  setBackendKind('file');
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')); });
});

afterEach(async () => {
  for (const open of gates) open();
  vi.restoreAllMocks();
  await dm.flushAll();
  setGuildViewCache(false);
});

function guild(cache: boolean, files: Record<string, string>) {
  setGuildViewCache(cache);
  const guildId = String(++guilds);
  const p = (rel = '') => path.resolve(rel ? dataPath(guildId, ...rel.split('/')) : dataPath(guildId));
  for (const [key, text] of Object.entries(files)) {
    real.mkdirSync(path.dirname(p(key)), { recursive: true });
    real.writeFileSync(p(key), text);
  }
  return { guildId, p };
}

async function until(what: string, cond: () => boolean): Promise<void> {
  for (const end = Date.now() + WAIT_MS; Date.now() < end;) {
    if (cond()) return;
    await new Promise(resolve => { setImmediate(resolve); });
  }
  throw new Error(`[Test] never reached: ${what}`);
}

const under = (folder: string, p: unknown) => {
  const abs = path.resolve(String(p));
  return abs === folder || abs.startsWith(folder + path.sep);
};

const eperm = (p: unknown) => Object.assign(new Error(`EPERM: operation not permitted, '${String(p)}'`), { code: 'EPERM' });

// holdRmdir, deletePending and the fs.promises.mkdir hook fail the first three tests (five rows for each cache value) on c10c874; the fixed cleanup removes
// folders with fs.rmdirSync, so they cannot fire there and those rows check removedFirst.
/** The first async rmdir of folder waits for release(); 'after' runs the removal first, as one done but not yet answered. */
function holdRmdir(folder: string, mode: 'before' | 'after') {
  const realRmdir = fs.promises.rmdir.bind(fs.promises);
  const h = { held: false, release: () => undefined as void, finished: Promise.resolve() };
  let done = false;
  let finish!: () => void;
  h.finished = new Promise<void>(resolve => { finish = resolve; });
  const gate = new Promise<void>(resolve => { h.release = resolve; });
  gates.push(() => h.release());
  vi.spyOn(fs.promises, 'rmdir').mockImplementation((async (p: fs.PathLike, ...rest: never[]) => {
    if (done || h.held || path.resolve(String(p)) !== folder) return realRmdir(p, ...rest);
    h.held = true;
    try {
      if (mode === 'after') await realRmdir(p, ...rest);
      await gate;
      if (mode === 'before') await realRmdir(p, ...rest);
    } finally {
      h.held = false;
      done = true;
      finish();
    }
  }) as typeof fs.promises.rmdir);
  return h;
}

/** Windows' delete-pending state of folder while on(): it reads as absent, and making or listing it fails EPERM. */
function deletePending(folder: string, on: () => boolean): void {
  vi.spyOn(fs, 'existsSync').mockImplementation(((p: fs.PathLike) => (on() && under(folder, p) ? false : real.existsSync(p))) as typeof fs.existsSync);
  vi.spyOn(fs, 'mkdirSync').mockImplementation(((p: fs.PathLike, o?: never) => {
    if (on() && under(folder, p)) throw eperm(p);
    return real.mkdirSync(p, o);
  }) as typeof fs.mkdirSync);
  vi.spyOn(fs, 'readdirSync').mockImplementation(((p: fs.PathLike, o?: never) => {
    if (on() && under(folder, p)) throw eperm(p);
    return real.readdirSync(p, o);
  }) as typeof fs.readdirSync);
}

/** Every folder fs.rmdirSync was asked to remove, and the ones it removed. */
function rmdirSyncs() {
  const r = { tried: [] as string[], removed: [] as string[] };
  vi.spyOn(fs, 'rmdirSync').mockImplementation(((q: fs.PathLike, o?: never) => {
    const abs = path.resolve(String(q));
    r.tried.push(abs);
    real.rmdirSync(q, o);
    r.removed.push(abs);
  }) as typeof fs.rmdirSync);
  return r;
}

/** Read at the moment a write is accepted: folder was removed by the cleanup and is gone from the disk. */
const removedBefore = (r: { removed: string[] }, folder: string) => r.removed.includes(folder) && !real.existsSync(folder);

/** fs.mkdirSync of folder, or of a path under it, fails EPERM for its first `times` calls; n counts those calls. */
function mkdirEperm(folder: string, times: number) {
  const calls = { n: 0 };
  vi.spyOn(fs, 'mkdirSync').mockImplementation(((q: fs.PathLike, o?: never) => {
    if (under(folder, q) && calls.n++ < times) throw eperm(q);
    return real.mkdirSync(q, o);
  }) as typeof fs.mkdirSync);
  return calls;
}

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;

/** Runs fn with process.platform reading as platform, which ensureDirectory reads at each call. */
function onPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  Object.defineProperty(process, 'platform', { ...realPlatform, value: platform });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', realPlatform);
  }
}

/** The first async call of fn on target waits for go(); a save's open of its temp file counts as an open of target. */
function holdAt(fn: 'open' | 'unlink', target: string) {
  const original = (fs.promises[fn] as (...a: unknown[]) => Promise<unknown>).bind(fs.promises);
  let go!: () => void;
  const gate = new Promise<void>(resolve => { go = resolve; });
  gates.push(() => go());
  const h = { waiting: false, go: () => go() };
  vi.spyOn(fs.promises, fn).mockImplementation((async (q: fs.PathLike, ...rest: unknown[]) => {
    const abs = path.resolve(String(q));
    if (abs === target || (abs.startsWith(`${target}.`) && abs.endsWith('.tmp'))) {
      h.waiting = true;
      await gate;
    }
    return original(q, ...rest);
  }) as never);
  return h;
}

const flushFailed = () => errors.filter(line => line.includes('Flush failed'));

type Write = { op: 'append' | 'save'; options: dm.DataOptions; name: string; at: string };

const fileOf = (op: Write['op'], base: string) => `${base}.${op === 'append' ? 'jsonl' : 'json'}`;
const accepted = (op: Write['op']) => (op === 'append' ? 'appended' : 'saved');
const an = (op: Write['op']) => (op === 'append' ? 'an append' : 'a save');

function write(w: Write): string {
  return w.op === 'append' ? dm.appendDataTracked(w.name, w.options, '1\n').outcome : dm.saveDataTracked(w.name, w.options, 1).outcome;
}

async function landed(w: Write, failures: number): Promise<void> {
  await dm.flushAll();
  expect(real.readFileSync(w.at, 'utf8')).toBe(w.op === 'append' ? '1\n' : '1');
  expect(getFlushFailures()).toBe(failures);
  expect(flushFailed()).toEqual([]);
}

describe.each([false, true])('a write into a folder a landed delete emptied, view cache %s', cache => {
  for (const op of ['append', 'save'] as const) {
    it(`${an(op)} accepted right after the delete lands is saved, its emptied module folder removed first (c10c874 met it delete-pending)`, async () => {
      const { guildId, p } = guild(cache, { 'm/k1.json': '{}' });
      const options = { guildId, category: 'm' };
      const k1 = p('m/k1.json');
      const h = holdRmdir(p('m'), 'before');
      deletePending(p('m'), () => h.held);
      const removals = rmdirSyncs();
      const failures = getFlushFailures();
      expect(dm.deleteDataTracked('k1.json', options).outcome).toBe('deleted');
      await until('the delete landed or its folder removal started', () => h.held || getPending(k1) === undefined);
      const w: Write = { op, options, name: fileOf(op, 'k2'), at: p(`m/${fileOf(op, 'k2')}`) };
      const removedFirst = removedBefore(removals, p('m'));
      expect(write(w)).toBe(accepted(op));
      h.release();
      await landed(w, failures);
      expect(real.existsSync(k1)).toBe(false);
      expect(removedFirst, 'the emptied folder was removed before the write was accepted').toBe(true);
    });
  }

  it('an append accepted right after the delete lands is saved, m above the emptied sub-folder removed first (c10c874 met m delete-pending)', async () => {
    const { guildId, p } = guild(cache, { 'm/a/x.json': '{}' });
    const h = holdRmdir(p('m'), 'before');
    deletePending(p('m'), () => h.held);
    const removals = rmdirSyncs();
    const failures = getFlushFailures();
    expect(dm.deleteDataTracked('m/a/x.json', { guildId }).outcome).toBe('deleted');
    await until('the delete landed or the removal of m started', () => h.held || getPending(p('m/a/x.json')) === undefined);
    expect(real.existsSync(p('m/a'))).toBe(false);
    const w: Write = { op: 'append', options: { guildId, category: 'm' }, name: 'b.jsonl', at: p('m/b.jsonl') };
    const removedFirst = removedBefore(removals, p('m'));
    expect(write(w)).toBe('appended');
    h.release();
    await landed(w, failures);
    expect(removedFirst, 'm was removed before the write was accepted').toBe(true);
  });

  for (const op of ['append', 'save'] as const) {
    it(`${an(op)} accepted right after the delete lands is saved, its emptied folder removed first (c10c874 removed it under the flush)`, async () => {
      const { guildId, p } = guild(cache, { 'm/k1.json': '{}' });
      const options = { guildId, category: 'm' };
      const folder = p('m');
      const h = holdRmdir(folder, 'before');
      const realMkdir = fs.promises.mkdir.bind(fs.promises);
      vi.spyOn(fs.promises, 'mkdir').mockImplementation((async (q: fs.PathLike, o?: never) => {
        const made = await realMkdir(q, o);
        if (h.held && path.resolve(String(q)) === folder) {
          h.release();
          await h.finished;
        }
        return made;
      }) as typeof fs.promises.mkdir);
      const removals = rmdirSyncs();
      const failures = getFlushFailures();
      expect(dm.deleteDataTracked('k1.json', options).outcome).toBe('deleted');
      await until('the delete landed or its folder removal started', () => h.held || getPending(p('m/k1.json')) === undefined);
      const w: Write = { op, options, name: fileOf(op, 'k2'), at: p(`m/${fileOf(op, 'k2')}`) };
      const removedFirst = removedBefore(removals, folder);
      expect(write(w)).toBe(accepted(op));
      h.release();
      await landed(w, failures);
      expect(removedFirst, 'the emptied folder was removed before the write was accepted').toBe(true);
    });
  }

  for (const op of ['append', 'save'] as const) {
    it(`${an(op)} queued in the folder when the delete lands keeps the folder, and lands with no failed try`, async () => {
      const { guildId, p } = guild(cache, { 'm/k1.json': '{}' });
      const options = { guildId, category: 'm' };
      const k1 = p('m/k1.json');
      const w: Write = { op, options, name: fileOf(op, 'k2'), at: p(`m/${fileOf(op, 'k2')}`) };
      const unlink = holdAt('unlink', k1);
      const open = holdAt('open', w.at);
      const failures = getFlushFailures();
      expect(dm.deleteDataTracked('k1.json', options).outcome).toBe('deleted');
      await until('the unlink started', () => unlink.waiting);
      expect(write(w)).toBe(accepted(op));
      await until('the write reached its open', () => open.waiting);
      unlink.go();
      await until('the delete landed', () => getPending(k1) === undefined);
      expect(real.existsSync(p('m'))).toBe(true);
      open.go();
      await landed(w, failures);
      expect(real.existsSync(k1)).toBe(false);
    });
  }

  for (const op of ['append', 'save'] as const) {
    it(`${an(op)} queued in m/b when the delete of m/a/x.json lands keeps m, and no removal of m is tried`, async () => {
      const { guildId, p } = guild(cache, { 'm/a/x.json': '{}' });
      const x = p('m/a/x.json');
      const name = fileOf(op, 'm/b/y');
      const w: Write = { op, options: { guildId }, name, at: p(name) };
      const unlink = holdAt('unlink', x);
      const open = holdAt('open', w.at);
      const removals = rmdirSyncs();
      const failures = getFlushFailures();
      expect(dm.deleteDataTracked('m/a/x.json', { guildId }).outcome).toBe('deleted');
      await until('the unlink started', () => unlink.waiting);
      expect(write(w)).toBe(accepted(op));
      await until('the write reached its open', () => open.waiting);
      unlink.go();
      await until('the delete landed', () => getPending(x) === undefined);
      expect(real.existsSync(p('m/a'))).toBe(false);
      expect(real.existsSync(p('m/b'))).toBe(true);
      expect(removals.tried).not.toContain(p('m'));
      open.go();
      await landed(w, failures);
    });
  }

  it("a write queued in the sibling folder 'mm' leaves the emptied 'm' to be removed", async () => {
    const { guildId, p } = guild(cache, { 'm/k1.json': '{}' });
    const k3 = p('mm/k3.jsonl');
    const open = holdAt('open', k3);
    const failures = getFlushFailures();
    const other = { guildId, category: 'mm' };
    expect(dm.appendDataTracked('k3.jsonl', other, '1\n').outcome).toBe('appended');
    await until('the append reached its open', () => open.waiting);
    expect(dm.deleteDataTracked('k1.json', { guildId, category: 'm' }).outcome).toBe('deleted');
    await until('the delete landed', () => getPending(p('m/k1.json')) === undefined);
    expect(real.existsSync(p('m'))).toBe(false);
    open.go();
    await landed({ op: 'append', options: other, name: 'k3.jsonl', at: k3 }, failures);
  });

  for (const op of ['append', 'save'] as const) {
    it(`${an(op)} into the removed folder while mkdir still fails EPERM for a moment on Windows is accepted and lands`, async () => {
      const { guildId, p } = guild(cache, { 'm/k1.json': '{}' });
      const options = { guildId, category: 'm' };
      const failures = getFlushFailures();
      expect(dm.deleteDataTracked('k1.json', options).outcome).toBe('deleted');
      await until('the delete landed', () => getPending(p('m/k1.json')) === undefined);
      expect(real.existsSync(p('m'))).toBe(false);
      const mkdirs = mkdirEperm(p('m'), 2);
      const w: Write = { op, options, name: fileOf(op, 'k2'), at: p(`m/${fileOf(op, 'k2')}`) };
      expect(onPlatform('win32', () => write(w))).toBe(accepted(op));
      expect(mkdirs.n).toBe(3);
      await landed(w, failures);
    });

    for (const [platform, calls] of [['win32', 1 + MKDIR_RETRY_MS.length], ['linux', 1]] as const) {
      it(`${an(op)} into a folder whose mkdir keeps failing EPERM on ${platform} is refused after ${calls} mkdir calls, and nothing is saved`, async () => {
        const { guildId, p } = guild(cache, { 'm/k1.json': '{}' });
        const options = { guildId, category: 'm' };
        const failures = getFlushFailures();
        expect(dm.deleteDataTracked('k1.json', options).outcome).toBe('deleted');
        await until('the delete landed', () => getPending(p('m/k1.json')) === undefined);
        const mkdirs = mkdirEperm(p('m'), Infinity);
        const name = fileOf(op, 'k2');
        const at = p(`m/${name}`);
        const reply = onPlatform(platform, () => (op === 'append' ? dm.appendDataTracked(name, options, '1\n') : dm.saveDataTracked(name, options, 1)));
        expect(reply).toMatchObject({ outcome: 'refused', cause: 'io' });
        expect(mkdirs.n, platform === 'win32' ? 'one mkdir, then one per wait in MKDIR_RETRY_MS' : 'no retry off Windows').toBe(calls);
        expect(errors.some(line => line.startsWith(`[DataManager] Error ${op === 'append' ? 'appending' : 'saving'} ${name}`))).toBe(true);
        await dm.flushAll();
        expect(getPending(at)).toBeUndefined();
        expect(real.existsSync(at)).toBe(false);
        expect(getFlushFailures()).toBe(failures);
      });
    }
  }
});

const CREATED = '[DataManager] Created directory: ';

/** The folders the "Created directory" lines printed so far name, as absolute paths. */
function createdLines(): string[] {
  return vi.mocked(console.log).mock.calls
    .map(args => args.map(String).join(' '))
    .filter(line => line.startsWith(CREATED))
    .map(line => path.resolve(line.slice(CREATED.length)));
}

describe.each([false, true])('the "Created directory" line of a write, view cache %s', cache => {
  it('a write into a module folder that does not exist prints the line once for that folder', async () => {
    const { guildId, p } = guild(cache, { 'other/x.json': '{}' });
    const folder = p('m');
    expect(real.existsSync(folder)).toBe(false);
    const failures = getFlushFailures();
    const w: Write = { op: 'save', options: { guildId, category: 'm' }, name: 'k.json', at: p('m/k.json') };
    expect(write(w)).toBe('saved');
    await landed(w, failures);
    expect(createdLines().filter(made => made === folder)).toEqual([folder]);
  });

  it('a write whose folder another party makes between the exists check and the mkdir prints no line and is accepted', async () => {
    const { guildId, p } = guild(cache, { 'other/x.json': '{}' });
    const folder = p('m');
    real.mkdirSync(folder, { recursive: true });
    let misread = false;
    vi.spyOn(fs, 'existsSync').mockImplementation(((q: fs.PathLike) => {
      if (!misread && path.resolve(String(q)) === folder) {
        misread = true;
        return false;
      }
      return real.existsSync(q);
    }) as typeof fs.existsSync);
    const mkdirs: Array<string | undefined> = [];
    vi.spyOn(fs, 'mkdirSync').mockImplementation(((q: fs.PathLike, o?: never) => {
      const made = real.mkdirSync(q, o) as string | undefined;
      if (path.resolve(String(q)) === folder) mkdirs.push(made);
      return made;
    }) as typeof fs.mkdirSync);
    const failures = getFlushFailures();
    const w: Write = { op: 'save', options: { guildId, category: 'm' }, name: 'k.json', at: p('m/k.json') };
    expect(write(w)).toBe('saved');
    expect(misread, 'ensureDirectory read the folder as absent').toBe(true);
    expect(mkdirs, 'mkdirSync made nothing').toEqual([undefined]);
    await landed(w, failures);
    expect(createdLines().filter(made => made === folder)).toEqual([]);
  });
});
