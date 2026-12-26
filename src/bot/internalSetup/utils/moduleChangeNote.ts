// The note an App Store change leaves in dist from before it touches a compiled file until a compile has written the
// module's files again: while one is there, start.sh builds again although .build-complete names the image's build. Each
// change has a note of its own, so a compile removes only those of the changes that had ended when it began.

import fs from 'fs';
import path from 'path';
import { syncFolderSync, syncWords } from './folderChain';

const OPEN = '.module-change-open-';
const ENDED = '.module-change-ended-';

export interface ChangeNote {
  dist: string;
  id: string;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Null when dist holds no build: the container's next start builds without a note. Throws when the note cannot be written. */
export function openChangeNote(dist: string, module: string): ChangeNote | null {
  if (!fs.existsSync(path.join(dist, 'index.js'))) return null;
  const note: ChangeNote = { dist, id: `${process.pid}-${Date.now()}-${module}` };
  const file = path.join(dist, `${OPEN}${note.id}`);
  try {
    fs.writeFileSync(file, '');
  } catch (error) {
    try { fs.rmSync(file, { force: true }); } catch { /* one build too many at the next start */ }
    throw new Error(`the note of the change could not be written to ${dist} (${messageOf(error)})`);
  }
  const synced = syncFolderSync(dist);
  if (synced.failed) {
    console.warn(`[AppStoreManager] can't confirm that the note of the change of ${module} is on disk (${syncWords(synced.kind, synced.dir, synced.errno).why}); a power cut before the bot has compiled ${module} can leave it out of the container's next start`);
  }
  return note;
}

/** The files are in place and the next compile writes them to dist. */
export function endChangeNote(note: ChangeNote | null): void {
  if (!note) return;
  try {
    fs.renameSync(path.join(note.dist, `${OPEN}${note.id}`), path.join(note.dist, `${ENDED}${note.id}`));
  } catch (error) {
    console.warn(`[AppStoreManager] ${path.join(note.dist, `${OPEN}${note.id}`)} could not be renamed (${messageOf(error)}); the container's next start builds again`);
  }
}

function drop(file: string, tag: string): void {
  try {
    fs.rmSync(file, { force: true });
  } catch (error) {
    console.warn(`[${tag}] ${file} could not be removed (${messageOf(error)}); the container's next start builds again`);
  }
}

/** The files in dist are right as they stand. */
export function dropChangeNote(note: ChangeNote | null): void {
  if (note) drop(path.join(note.dist, `${OPEN}${note.id}`), 'AppStoreManager');
}

/** The notes of the changes that have ended: a compile that begins now writes their files. */
export function endedChangeNotes(dist: string): string[] {
  try {
    return fs.readdirSync(dist).filter(name => name.startsWith(ENDED)).map(name => path.join(dist, name));
  } catch {
    return [];
  }
}

export function dropCompiledNotes(files: string[]): void {
  for (const file of files) drop(file, 'Reloader');
}
