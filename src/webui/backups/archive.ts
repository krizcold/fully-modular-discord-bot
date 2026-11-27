import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { Readable, Writable } from 'stream';
import { isDeepStrictEqual } from 'util';
import { Header, Pack, Parser, ReadEntry, type HeaderData, type WriteEntryTar } from 'tar';
import { containerPath, syncFile } from '../../bot/internalSetup/utils/folderChain';
import { fsyncDirs } from '../../bot/internalSetup/utils/backups/fsyncDirs';
import { readSnapshot, snapshotsRoot, type Manifest, type ManifestFile } from '../../bot/internalSetup/utils/backups/snapshotList';
import { deleteFolderName, importFolderName, parseSnapshotName } from '../../bot/internalSetup/utils/backups/snapshotNames';
import { countsDifferText, manifestFor, verifyTree, type VerifyAnswer } from '../../bot/internalSetup/utils/backups/snapshotVerify';
import { isJsonBot, postRestore, POSTGRES_TEXT, type PostAnswer, type RestoreHost } from './restore';
import { restoreGate } from './restoreState';

// M7 decisions 11 and 13: a snapshot sent as a gzip tar of `<name>/manifest.json` and the manifest's folders and files,
// and an archive of that shape read back into _snapshots, then restored.

const FREE_MARGIN_BYTES = 256 * 1024 * 1024;
const CHUNK = 1024 * 1024;
const NOT_KEPT = 'Nothing from the archive was kept.';
const RESTORE_RUNNING_TEXT = 'A restore is running; send the archive again once it has finished.';
const IMPORT_RUNNING_TEXT = 'Another archive is being read into the backups; send this one once it has finished.';

const errnoOf = (error: unknown): string => String((error as { code?: unknown } | null)?.code ?? 'EIO');
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const mib = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
const cp = containerPath;

type Refusal = { status: number; body: { success: false; error: string; [field: string]: unknown } };
const refusal = (status: number, error: string, extra: Record<string, unknown> = {}): Refusal => ({ status, body: { success: false, error, ...extra } });

function differenceWords(answer: Exclude<VerifyAnswer, { ok: true }>): string {
  const first = answer.differences[0];
  if (first) return `${answer.count} difference${answer.count === 1 ? '' : 's'}, first ${first.path} (${first.reason}).`;
  return countsDifferText(answer.counts);
}

async function freeBytes(dir: string): Promise<number | null> {
  try {
    const st = await fs.promises.statfs(dir);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The export
// ---------------------------------------------------------------------------------------------------------------

const exporting = new Map<string, number>();

/** The snapshots an export reads now; the prune keeps them. */
export function exportingNames(): string[] {
  return [...exporting.keys()];
}

function holdExport(name: string): () => void {
  exporting.set(name, (exporting.get(name) ?? 0) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const left = (exporting.get(name) ?? 1) - 1;
    if (left > 0) exporting.set(name, left);
    else exporting.delete(name);
  };
}

export type ExportStart = ({ ok: false } & Refusal) | { ok: true; name: string; manifest: Manifest; record: Buffer; release: () => void };

/**
 * Before the first byte: the snapshot is complete and its tree matches its manifest. The snapshot is held from the
 * prune from this call until `release`.
 */
export async function startExport(name: string): Promise<ExportStart> {
  if (parseSnapshotName(name) === null) return { ok: false, ...refusal(404, `No backup is named ${name}.`) };
  const release = holdExport(name);
  const fail = (answer: Refusal): ExportStart => {
    release();
    return { ok: false, ...answer };
  };
  const root = snapshotsRoot();
  try {
    const entry = readSnapshot(name, root);
    if (entry.state === 'damaged' && entry.cause === 'ENOENT' && !fs.existsSync(path.join(root, name))) return fail(refusal(404, `No backup is named ${name}.`));
    let manifest: Manifest;
    try {
      manifest = manifestFor(name, root);
    } catch (error) {
      return fail(refusal(409, `The backup ${name} cannot be sent: ${errorText(error)}`));
    }
    const record = await fs.promises.readFile(path.join(root, name, 'manifest.json'));
    const answer = await verifyTree(path.join(root, name, 'data'), manifest);
    if (!answer.ok) {
      return fail(refusal(409, `The backup ${name} differs from what was recorded when it was taken, so nothing was sent: ${differenceWords(answer)}`, {
        count: answer.count, differences: answer.differences, counts: answer.counts,
      }));
    }
    return { ok: true, name, manifest, record, release };
  } catch (error) {
    return fail(refusal(500, `The backup ${name} could not be read: ${errorText(error)}`));
  }
}

export type ExportEnd = { ok: true } | { ok: false; cause: string };

/**
 * Writes the archive to `out`, each file read and hashed again as it is sent. A file that differs from its manifest
 * entry destroys `out` before the archive's end, so the reader never gets a complete archive with a changed file.
 */
export async function writeArchive(start: Extract<ExportStart, { ok: true }>, out: Writable): Promise<ExportEnd> {
  const { name, manifest, record } = start;
  const folder = path.join(snapshotsRoot(), name);
  const mtime = new Date(manifest.takenAt);
  let current: WriteEntryTar | null = null;
  const pack = new Pack({ gzip: true, portable: true, onWriteEntry: entry => { current = entry as unknown as WriteEntryTar; } });
  let closed = false;
  let packError: string | null = null;
  const finished = new Promise<boolean>(resolve => {
    out.once('finish', () => resolve(true));
    out.once('close', () => {
      closed = true;
      resolve(false);
    });
  });
  pack.on('error', (error: unknown) => {
    packError = errorText(error);
    out.destroy();
  });
  pack.pipe(out);

  const waitFor = (emitter: ReadEntry | WriteEntryTar, event: 'drain' | 'end'): Promise<void> => new Promise(resolve => {
    if (closed) return resolve();
    const done = () => {
      emitter.off(event, done);
      out.off('close', done);
      resolve();
    };
    // Minipass calls a late 'end' listener at once, so the 'close' listener goes first for done to remove it.
    out.on('close', done);
    emitter.on(event, done);
  });
  // One entry at a time: Pack pipes its head entry only while fewer than `jobs` entries are queued.
  const begin = (header: HeaderData): { entry: ReadEntry; written: WriteEntryTar } => {
    current = null;
    const entry = new ReadEntry(new Header({ mode: 0o644, mtime, ...header }));
    pack.write(entry);
    const written = current as WriteEntryTar | null;
    if (!written) throw new Error(`the archive's entry ${header.path} was not added`);
    return { entry, written };
  };
  const smallEntry = async (header: HeaderData, body?: Buffer) => {
    const { entry, written } = begin(header);
    if (body) entry.end(body);
    else entry.end();
    await waitFor(written, 'end');
  };
  const folderEntry = (p: string) => smallEntry({ path: `${p}/`, type: 'Directory', mode: 0o755, size: 0 });

  const sendFile = async (file: ManifestFile): Promise<string | null> => {
    const shown = `data/${file.path}`;
    let handle: fs.promises.FileHandle;
    try {
      handle = await fs.promises.open(path.join(folder, 'data', file.path), 'r');
    } catch (error) {
      return `${shown} could not be opened (${errnoOf(error)})`;
    }
    try {
      const st = await handle.stat();
      if (!st.isFile() || st.size !== file.size) return `${shown} changed after the check (size)`;
      const { entry, written } = begin({ path: `${name}/data/${file.path}`, type: 'File', size: file.size });
      const hash = crypto.createHash('sha256');
      let read = 0;
      for (;;) {
        if (closed) return null;
        const buf = Buffer.allocUnsafe(Math.min(CHUNK, file.size - read + 1));
        const { bytesRead } = await handle.read(buf, 0, buf.length, null);
        if (bytesRead === 0) break;
        read += bytesRead;
        if (read > file.size) return `${shown} changed after the check (size)`;
        const chunk = buf.subarray(0, bytesRead);
        hash.update(chunk);
        if (!entry.write(chunk)) await waitFor(entry, 'drain');
      }
      if (read !== file.size) return `${shown} changed after the check (size)`;
      if (hash.digest('hex') !== file.sha256) return `${shown} changed after the check (content)`;
      entry.end();
      await waitFor(written, 'end');
      return null;
    } catch (error) {
      return `${shown} could not be read (${errnoOf(error)})`;
    } finally {
      await handle.close().catch(() => undefined);
    }
  };

  const cut = (cause: string): ExportEnd => {
    pack.unpipe(out);
    out.destroy();
    return { ok: false, cause };
  };

  await folderEntry(name);
  await smallEntry({ path: `${name}/manifest.json`, type: 'File', size: record.length }, record);
  await folderEntry(`${name}/data`);
  for (const dir of [...manifest.dirs].sort()) {
    if (closed) break;
    await folderEntry(`${name}/data/${dir}`);
  }
  for (const file of manifest.files) {
    if (closed) break;
    const cause = await sendFile(file);
    if (cause) return cut(cause);
    if (closed) break;
  }
  if (!closed) pack.end();
  if (await finished) return { ok: true };
  return { ok: false, cause: packError ?? 'the reader closed the connection before the end' };
}

// ---------------------------------------------------------------------------------------------------------------
// The import
// ---------------------------------------------------------------------------------------------------------------

let importing: string | null = null;

/** The `.import-<t>` folder the running import writes; the prune leaves it. */
export function importingFolder(): string | null {
  return importing;
}

const TYPE_WORDS: Record<string, string> = {
  SymbolicLink: 'a symbolic link', Link: 'a hard link', CharacterDevice: 'a device', BlockDevice: 'a device', FIFO: 'a pipe',
};

/** Why an entry cannot be in a backup archive: one top folder holding manifest.json and data/, plain files and folders only. */
function entryProblem(p: string, type: string, seen: { top: string | null }): string | null {
  const shown = JSON.stringify(p);
  const isDir = type === 'Directory';
  const isFile = type === 'File' || type === 'OldFile';
  const rel = isDir ? p.replace(/\/+$/, '') : p;
  if (rel.startsWith('/') || path.win32.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return `${shown} is an absolute path`;
  const parts = rel.split('/');
  if (parts.includes('..')) return `${shown} holds ".."`;
  if (rel === '' || rel.includes('\\') || rel.includes('\0') || parts.some(s => s === '' || s === '.')) return `${shown} is not a plain path`;
  if (!isDir && !isFile) return `${shown} is ${TYPE_WORDS[type] ?? `an entry of type ${type}`}, and a backup archive holds only files and folders`;
  if (seen.top === null) seen.top = parts[0];
  else if (parts[0] !== seen.top) return `it holds more than one top folder (${seen.top} and ${parts[0]})`;
  if (parts.length === 1 && !isDir) return `${shown} is a file outside the backup's folder`;
  const inside = parts.length === 1
    || (parts.length === 2 && ((parts[1] === 'manifest.json' && isFile) || (parts[1] === 'data' && isDir)))
    || (parts.length > 2 && parts[1] === 'data');
  return inside ? null : `${shown} is neither the backup's record (manifest.json) nor in its data folder`;
}

type Extracted = { ok: true; top: string | null } | ({ ok: false } & Refusal);

/** Reads the archive into `work` through node-tar's parser and filter; every refusal waits for the files in flight to close. */
function extract(input: Readable, work: string, budget: number, free: number | null): Promise<Extracted> {
  return new Promise(resolve => {
    const seen = { top: null as string | null };
    let bytes = 0;
    let end: Extracted | null = null;
    const open = new Set<fs.WriteStream>();
    const closing: Array<Promise<void>> = [];

    const settle = (answer: Extracted) => {
      if (end) return;
      end = answer;
      input.off('data', onData);
      input.resume();
      for (const ws of open) ws.destroy();
      void Promise.allSettled(closing).then(() => resolve(answer));
    };
    const bad = (cause: string) => settle({ ok: false, ...refusal(400, `The archive is not a backup this bot can read: ${cause}.`) });
    const writeFailed = (shown: string, error: unknown) => {
      const code = errnoOf(error);
      if (code === 'EEXIST' || code === 'ENOTDIR') bad(`${shown} appears twice in it`);
      else settle({ ok: false, ...refusal(500, `${shown} from the archive could not be written under ${cp(work)} (${code}).`) });
    };

    const parser = new Parser({
      strict: true,
      filter: (p, entry) => {
        if (end) return false;
        const e = entry as ReadEntry;
        const problem = entryProblem(p, e.type, seen);
        if (problem) {
          bad(problem);
          return false;
        }
        if (e.type !== 'Directory') {
          bytes += e.size;
          if (bytes > budget) {
            settle({ ok: false, ...refusal(409, `Not enough free disk space under /data for the archive: its files need more than ${mib(budget)}, the ${free === null ? 'unknown' : mib(free)} free less 256 MiB kept for the bot's own writes.`) });
            return false;
          }
        }
        return true;
      },
    });
    parser.on('ignoredEntry', (entry: ReadEntry) => {
      if (!end) bad(`${JSON.stringify(entry.path)} is an entry this bot does not read (${entry.type})`);
    });
    parser.on('error', (error: unknown) => {
      if (!end) bad(`it could not be read (${errorText(error)})`);
    });
    parser.on('entry', (entry: ReadEntry) => {
      if (end) {
        entry.resume();
        return;
      }
      const shown = JSON.stringify(entry.path);
      const target = path.join(work, ...entry.path.replace(/\/+$/, '').split('/'));
      try {
        if (entry.type === 'Directory') {
          fs.mkdirSync(target, { recursive: true });
          entry.resume();
          return;
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
      } catch (error) {
        entry.resume();
        writeFailed(shown, error);
        return;
      }
      const ws = fs.createWriteStream(target, { flags: 'wx' });
      open.add(ws);
      closing.push(new Promise(done => ws.once('close', () => {
        open.delete(ws);
        done();
      })));
      ws.on('error', error => writeFailed(shown, error));
      entry.pipe(ws);
    });
    parser.on('drain', () => {
      if (!end) input.resume();
    });
    parser.on('end', () => {
      void Promise.allSettled(closing).then(() => settle({ ok: true, top: seen.top }));
    });

    function onData(chunk: Buffer) {
      if (!parser.write(chunk)) input.pause();
    }
    input.on('data', onData);
    input.once('end', () => {
      if (!end) parser.end();
    });
    input.once('error', error => bad(`it stopped arriving before its end (${errnoOf(error)})`));
    input.once('close', () => {
      if (!input.readableEnded) bad('it stopped arriving before its end');
    });
  });
}

type Checked = { ok: true; name: string; manifest: Manifest } | ({ ok: false } & Refusal);

/** The archive's folder is a snapshot: a backup's name, its own manifest, and a tree that matches it, synced to disk. */
async function checkImport(work: string, top: string | null): Promise<Checked> {
  const names = await fs.promises.readdir(work);
  if (top === null || names.length !== 1 || names[0] !== top) return { ok: false, ...refusal(400, 'The archive is not a backup this bot can read: it holds no backup folder.') };
  const name = top;
  if (parseSnapshotName(name) === null) return { ok: false, ...refusal(400, `The archive is not a backup this bot can read: its folder is named ${JSON.stringify(name)}, which is not a backup's name.`) };
  const entry = readSnapshot(name, work);
  if (entry.state !== 'complete') return { ok: false, ...refusal(400, `The archive is not a backup this bot can read: its record (manifest.json) cannot be used (${entry.cause}).`) };
  let manifest: Manifest;
  try {
    manifest = manifestFor(name, work);
  } catch (error) {
    return { ok: false, ...refusal(400, `The archive is not a backup this bot can read. ${errorText(error)}`) };
  }
  const data = path.join(work, name, 'data');
  const answer = await verifyTree(data, manifest);
  if (!answer.ok) return { ok: false, ...refusal(400, `The archive's files differ from its record (manifest.json): ${differenceWords(answer)}`) };
  try {
    for (const file of manifest.files) {
      const handle = await fs.promises.open(path.join(data, file.path), 'r+');
      try {
        await syncFile(handle);
      } finally {
        await handle.close();
      }
    }
  } catch (error) {
    return { ok: false, ...refusal(500, `Can't confirm the archive's files are on disk: a file could not be synced (${errnoOf(error)}).`) };
  }
  const dirs = [...manifest.dirs].sort().reverse().map(d => path.join(data, d));
  const synced = await fsyncDirs([...dirs, data, path.join(work, name), work]);
  if (synced.failed) return { ok: false, ...refusal(500, `Can't confirm the archive's files are on disk: ${cp(synced.dir)} could not be synced (${synced.errno}).`) };
  return { ok: true, name, manifest };
}

/** Moves a placed snapshot aside and removes it; false when it stays in the list under its name. */
async function unplace(name: string): Promise<boolean> {
  const root = snapshotsRoot();
  const aside = deleteFolderName(name);
  try {
    fs.renameSync(path.join(root, name), path.join(root, aside));
  } catch {
    return false;
  }
  await fs.promises.rm(path.join(root, aside), { recursive: true, force: true }).catch(() => undefined);
  return true;
}

type Placed = { ok: true; reused: boolean } | ({ ok: false } & Refusal);

async function place(work: string, name: string, manifest: Manifest): Promise<Placed> {
  const root = snapshotsRoot();
  const target = path.join(root, name);
  if (fs.existsSync(target)) {
    const current = readSnapshot(name, root);
    if (current.state === 'complete' && isDeepStrictEqual(current.manifest, manifest)) return { ok: true, reused: true };
    return { ok: false, ...refusal(409, `A backup named ${name} is already on the bot and its record differs from the archive's.`) };
  }
  try {
    fs.renameSync(path.join(work, name), target);
  } catch (error) {
    return { ok: false, ...refusal(500, `The backup from the archive could not be moved into ${cp(root)} (${errnoOf(error)}).`) };
  }
  const synced = await fsyncDirs([root]);
  if (synced.failed) {
    let stays = '';
    try {
      fs.renameSync(target, path.join(work, name));
    } catch (error) {
      stays = ` It stays in the list as ${name} (moving it back failed: ${errnoOf(error)}).`;
    }
    return { ok: false, ...refusal(500, `Can't confirm the backup from the archive is on disk: ${cp(synced.dir)} could not be synced (${synced.errno}).${stays}`) };
  }
  return { ok: true, reused: false };
}

/**
 * POST /api/backups/restore-file: reads the archive into `.import-<t>`, checks it, renames its folder into _snapshots
 * (or uses the same backup already there) and starts its restore in the same request, so restore.json names it before
 * the prune can see it. Every refusal before the restore leaves nothing in _snapshots.
 */
export async function importArchive(host: RestoreHost, input: Readable): Promise<PostAnswer> {
  if (importing) return refusal(409, IMPORT_RUNNING_TEXT);
  if (!isJsonBot()) return refusal(409, POSTGRES_TEXT);
  if (restoreGate().state === 'running') return refusal(409, RESTORE_RUNNING_TEXT);
  const root = snapshotsRoot();
  const folder = importFolderName(Date.now());
  const work = path.join(root, folder);
  importing = folder;
  const fail = async (answer: Refusal): Promise<PostAnswer> => {
    let tail = ` ${NOT_KEPT}`;
    try {
      await fs.promises.rm(work, { recursive: true, force: true });
    } catch (error) {
      tail += ` The work folder ${cp(work)} could not be removed (${errnoOf(error)}); the backups' prune removes it once it is an hour old.`;
    }
    const error = `${answer.body.error}${tail}`;
    console.warn(`[Backup] Refused an archive: ${error}`);
    return { status: answer.status, body: { ...answer.body, error } };
  };
  try {
    try {
      await fs.promises.mkdir(root, { recursive: true });
      await fs.promises.mkdir(work);
    } catch (error) {
      return await fail(refusal(500, `The archive could not be read in: ${cp(work)} could not be made (${errnoOf(error)}).`));
    }
    const free = await freeBytes(root);
    if (free !== null && free <= FREE_MARGIN_BYTES) {
      return await fail(refusal(409, `Not enough free disk space under /data for the archive: ${mib(free)} free, and 256 MiB is kept free for the bot's own writes.`));
    }
    const read = await extract(input, work, free === null ? Infinity : free - FREE_MARGIN_BYTES, free);
    if (!read.ok) return await fail(read);
    const checked = await checkImport(work, read.top);
    if (!checked.ok) return await fail(checked);
    const { name, manifest } = checked;
    const placed = await place(work, name, manifest);
    if (!placed.ok) return await fail(placed);
    await fs.promises.rm(work, { recursive: true, force: true }).catch(() => undefined);
    console.log(`[Backup] Read ${name} from an archive: ${manifest.counts.files} files${placed.reused ? ' (the same backup was already on the bot)' : ''}`);

    const left = async (text: string): Promise<string> => {
      if (placed.reused) return text;
      return (await unplace(name)) ? `${text} The backup from the archive was not kept.` : `${text} The backup from the archive stays in the list as ${name}.`;
    };
    if (restoreGate().state === 'running') return refusal(409, await left(RESTORE_RUNNING_TEXT));
    let answer: PostAnswer;
    try {
      answer = await postRestore(host, name);
    } catch (error) {
      return refusal(500, `can't confirm whether the restore of ${name} started: ${errorText(error)}. The backup from the archive stays in the list as ${name}.`);
    }
    if (answer.status >= 300) return { status: answer.status, body: { ...answer.body, error: await left(String(answer.body.error ?? '')) } };
    return { status: answer.status, body: { ...answer.body, imported: name, reused: placed.reused } };
  } finally {
    importing = null;
  }
}
