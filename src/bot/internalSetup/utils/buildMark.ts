// The mark start.sh leaves in dist once a build is on the disk: its next start uses dist as it stands when the mark names
// the image's build. A compile of the running bot takes it off first and puts it back once its files are synced.

import fs from 'fs';
import path from 'path';
import { syncFile, syncFolder, syncWords } from './folderChain';

const SYNC_WAIT_MS = 60_000;

/** The marks this process took off and has not put back, by path, with their text. */
const taken = new Map<string, string>();

export const buildMarkOf = (dist: string): string => path.resolve(dist, '.build-complete');

export interface TakenMark {
  file: string;
  text: string;
  /** Why the removal cannot be confirmed as on disk; null when it is. */
  unsynced: string | null;
  /** The compile's first type error: a build of start.sh fails on it too. */
  typeError?: string;
}

export const errnoText = (error: any): string => String(error?.code ?? error?.message ?? error);

/** Null when `work` answers null within 60 s, else why the disk did not confirm it. `onLate` gets the answer still to come. */
export async function syncWithin(work: () => Promise<string | null>, onLate?: (answer: Promise<string | null>) => void): Promise<string | null> {
  let timer: NodeJS.Timeout | undefined;
  const done = Promise.resolve().then(work).catch((error: any) => (error?.stderr?.toString() || error?.message || String(error)).trim() as string);
  const late = new Promise<string>(resolve => {
    timer = setTimeout(() => {
      onLate?.(done);
      resolve(`the disk did not finish within ${SYNC_WAIT_MS / 1000} s`);
    }, SYNC_WAIT_MS);
  });
  const why = await Promise.race([done, late]);
  clearTimeout(timer);
  return why;
}

async function folderSynced(dir: string): Promise<string | null> {
  const answer = await syncFolder(dir);
  return answer.failed ? syncWords(answer.kind, answer.dir, answer.errno).why : null;
}

/** The text of the mark a compile took off the disk, for a reader that asks while it is away; null when it is not away. */
export const takenBuildMark = (file: string): string | null => taken.get(path.resolve(file)) ?? null;

/** The mark's text; null when there is none. Any other read error throws. */
export function readBuildMark(dist: string): string | null {
  try {
    return fs.readFileSync(buildMarkOf(dist), 'utf8');
  } catch (error: any) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

/** Takes the mark off and syncs its folder. Throws when it cannot be removed. */
export async function takeBuildMark(dist: string, text: string): Promise<TakenMark> {
  const file = buildMarkOf(dist);
  fs.rmSync(file);
  taken.set(file, text);
  const unsynced = await syncWithin(() => folderSynced(path.dirname(file)));
  if (unsynced !== null) {
    console.warn(`[Reloader] can't confirm that the removal of ${file} is on disk (${unsynced}); a power cut during this compile can leave incomplete files that the container's next start uses`);
  }
  return { file, text, unsynced };
}

/** Puts the mark back; the caller has synced everything it vouches for. False when it cannot be confirmed as on disk. */
export async function putBuildMarkBack(mark: TakenMark): Promise<boolean> {
  // Written in one synchronous step: a write that ended late could bring the mark back while the next compile writes.
  try {
    fs.writeFileSync(mark.file, mark.text);
  } catch (error) {
    try { fs.rmSync(mark.file, { force: true }); } catch { /* a cut text names no build, so the next start builds again */ }
    leaveBuildMarkOff(mark, `the write failed (${errnoText(error)})`);
    return false;
  }
  taken.delete(mark.file);
  const why = await syncWithin(async () => {
    const handle = await fs.promises.open(mark.file, 'r+');
    try {
      await syncFile(handle);
    } finally {
      await handle.close();
    }
    return folderSynced(path.dirname(mark.file));
  });
  if (why !== null) {
    console.warn(`[Reloader] can't confirm that ${mark.file} is on disk (${why}); if a power cut loses it, ${nextStart(mark)}`);
  }
  return why === null;
}

function nextStart(mark: TakenMark, unless: string | null = null): string {
  const text = `the container's next start builds again${unless === null ? '' : ` unless ${unless}`}`;
  if (mark.typeError === undefined) return text;
  return `${text}. That build fails while this error stands, and then leaves out /app/custom and, on a bot that keeps its data in JSON files, the App Store modules: ${mark.typeError}`;
}

/** `syncing`: the compiled files are still being synced, and the mark comes back if that ends well before another compile. */
export function leaveBuildMarkOff(mark: TakenMark, why: string, syncing = false): void {
  const unless = mark.unsynced !== null ? 'a power cut brings the file back' : syncing ? 'the disk finishes before another compile starts' : null;
  console.warn(`[Reloader] ${mark.file} was not written back: ${why}; ${nextStart(mark, unless)}`);
}
