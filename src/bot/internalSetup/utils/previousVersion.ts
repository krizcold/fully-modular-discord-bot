// On a bot that keeps its data in files, an update leaves the version it replaced here until the new one has loaded, so
// that a reload whose load fails can put it back. The web UI's process makes updates too; the bot's process loads them.

import fs from 'fs';
import path from 'path';
import { dataPath } from '../../../utils/dataRoot';
import type { InstalledModule } from './appStoreManager';

export interface PreviousVersion {
  /** The copy of the module's folder from before the update. */
  dir: string;
  /** Its entry in the list of installed modules. */
  entry: InstalledModule;
  /** `installedAt` of the entry that replaced it. */
  replacedBy: string;
  at: number;
}

const noteOf = (module: string): string => dataPath('global', 'appstore', 'cache', 'backups', `${module}.previous.json`);

function readNote(module: string): PreviousVersion | null {
  try {
    const note = JSON.parse(fs.readFileSync(noteOf(module), 'utf8'));
    return typeof note?.dir === 'string' && typeof note.at === 'number' && note.entry ? note : null;
  } catch {
    return null;
  }
}

export function dropPreviousVersion(module: string): void {
  const note = readNote(module);
  try {
    if (note) fs.rmSync(note.dir, { recursive: true, force: true });
    fs.rmSync(noteOf(module), { force: true });
  } catch (error) {
    console.warn(`[AppStoreManager] The copy of the version of ${module} from before its update could not be deleted (${error instanceof Error ? error.message : String(error)}); its next update or reload tries again`);
  }
}

/** Notes the version that an update replaced. When that one was itself an update that never loaded whole, the version from before it stays the one to go back to. */
export function keepPreviousVersion(module: string, dir: string, entry: InstalledModule, replacedBy: string): void {
  const waiting = readNote(module);
  if (waiting && waiting.replacedBy === entry.installedAt) {
    fs.writeFileSync(noteOf(module), JSON.stringify({ ...waiting, replacedBy }));
    fs.rmSync(dir, { recursive: true, force: true });
    return;
  }
  dropPreviousVersion(module);
  const note: PreviousVersion = { dir, entry, replacedBy, at: Date.now() };
  fs.writeFileSync(noteOf(module), JSON.stringify(note));
}

/** The version to go back to when the module's load fails now; null when no update waits for a load that succeeds. */
export function previousVersionOf(module: string): PreviousVersion | null {
  return readNote(module);
}

/** For a module that this process loaded whole at its start: an update made before the process began has had its load. */
export function loadedAtStart(module: string): void {
  const note = readNote(module);
  if (note && note.at < Date.now() - process.uptime() * 1000) dropPreviousVersion(module);
}
