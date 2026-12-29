// An App Store change on a bot that keeps its data in files moves a module's whole folder: the new one waits as
// .<name>.module-new, the previous one as .<name>.module-old, both beside the modules. A folder that is being copied or
// deleted is .<name>.module-part, which is never put in place, so the other two are whole whatever a list that a power cut
// brings back names. start.sh runs finishModuleSwaps from the image's compile before it builds, so this file imports
// Node's own modules only.

import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';

const LEFT = /^\.(.+)\.module-(?:new|old|part)$/;

export const newFolderOf = (root: string, module: string): string => path.join(root, `.${module}.module-new`);
export const oldFolderOf = (root: string, module: string): string => path.join(root, `.${module}.module-old`);
export const partFolderOf = (root: string, module: string): string => path.join(root, `.${module}.module-part`);
export const changeLeft = (root: string, module: string): boolean => fs.existsSync(newFolderOf(root, module)) || fs.existsSync(oldFolderOf(root, module));

/** Deletes the module's new or previous folder under the name that is never put in place. */
export function dropFolder(root: string, module: string, dir: string): void {
  if (!fs.existsSync(dir)) return;
  const part = partFolderOf(root, module);
  fs.rmSync(part, { recursive: true, force: true });
  try {
    fs.renameSync(dir, part);
  } catch {
    // Without module.json, what a cut leaves of it holds no version that a list can name.
    fs.rmSync(path.join(dir, 'module.json'), { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
    return;
  }
  fs.rmSync(part, { recursive: true, force: true });
}

function versionIn(dir: string): string | null {
  try {
    const version = JSON.parse(fs.readFileSync(path.join(dir, 'module.json'), 'utf8'))?.version;
    return typeof version === 'string' ? version : null;
  } catch {
    return null;
  }
}

/** The sha of a folder's file paths and bytes, as the list of installed modules keeps it; throws when one cannot be read. */
export function readFolderHash(dir: string): string {
  const hash = createHash('sha256');
  const walk = (current: string, rel: string): void => {
    const entries = fs.readdirSync(current, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full, relPath);
      } else {
        hash.update(`${relPath}\0`);
        hash.update(fs.readFileSync(full));
        hash.update('\0');
      }
    }
  };
  walk(dir, '');
  return hash.digest('hex');
}

/** readFolderHash, or null when a file cannot be read. */
export function hashFolder(dir: string): string | null {
  try {
    return readFolderHash(dir);
  } catch {
    return null;
  }
}

/** What the list of installed modules says of a module's files: two versions can have one number, so the sha decides first. */
export interface ListedFiles {
  version: string | null;
  filesSha?: string;
}

/** The versions the list of installed modules names; null when it cannot be read or is missing. */
function listedVersions(listFile: string): Map<string, ListedFiles> | null {
  try {
    const modules = JSON.parse(fs.readFileSync(listFile, 'utf8'))?.modules;
    if (!modules || typeof modules !== 'object' || Array.isArray(modules)) return null;
    return new Map(Object.entries<any>(modules).map(([name, entry]) => [name, {
      version: typeof entry?.version === 'string' ? entry.version : null,
      ...(typeof entry?.filesSha === 'string' ? { filesSha: entry.filesSha } : {}),
    }]));
  } catch {
    return null;
  }
}

/** The first of the folders that holds the listed files, else the first with the listed number. */
function listedAmong(dirs: string[], listed: ListedFiles): string | undefined {
  const exact = listed.filesSha === undefined ? undefined : dirs.find(dir => fs.existsSync(dir) && hashFolder(dir) === listed.filesSha);
  return exact ?? (listed.version === null ? undefined : dirs.find(dir => versionIn(dir) === listed.version));
}

/** The folder a cut change left that goes in place; null when none is known to be the listed version. */
function folderToPlace(root: string, module: string, listed: ListedFiles): string | null {
  const old = oldFolderOf(root, module);
  const found = listedAmong([newFolderOf(root, module), old], listed);
  // One without module.json is what a cut left of its deletion.
  return found ?? (!fs.existsSync(path.join(root, module)) && fs.existsSync(path.join(old, 'module.json')) ? old : null);
}

/** For a listed module with no folder in place: true while the next start can still put one there. */
export const changeToFinish = (root: string, module: string, listed: ListedFiles): boolean => folderToPlace(root, module, listed) !== null;

function finishOne(root: string, module: string, listed: Map<string, ListedFiles> | null, beforeMove: (module: string) => void): void {
  const live = path.join(root, module);
  const next = newFolderOf(root, module);
  const old = oldFolderOf(root, module);
  fs.rmSync(partFolderOf(root, module), { recursive: true, force: true });
  if (!changeLeft(root, module)) {
    console.log(`[AppStoreManager] A change of ${module} was cut off: the incomplete files left of it were deleted`);
    return;
  }
  if (listed && !listed.has(module)) {
    dropFolder(root, module, next);
    dropFolder(root, module, old);
    console.log(`[AppStoreManager] A change of ${module} was cut off: the list of installed modules does not name it, so the files left of it were deleted`);
    return;
  }
  const named = listed?.get(module) ?? { version: null };
  const { version } = named;
  if (version === null || listedAmong([live, next, old], named) !== live) {
    const from = folderToPlace(root, module, named);
    // No folder here is known to be the one the list names, so none is deleted.
    if (!from) {
      if (version !== null && !fs.existsSync(live)) {
        console.error(`[AppStoreManager] A change of ${module} was cut off, and none of the folders left of it holds version ${version}, which the list of installed modules names; they were kept, and this bot runs without ${module} until it is installed again from the App Store`);
      }
      return;
    }
    beforeMove(module);
    // The folder it replaces waits under the other name, where a list that a power cut brings back still finds it.
    const aside = from === old ? next : old;
    if (fs.existsSync(live)) {
      dropFolder(root, module, aside);
      fs.renameSync(live, aside);
    }
    fs.renameSync(from, live);
    console.log(`[AppStoreManager] A change of ${module} was cut off: its ${from === old ? 'previous' : 'new'} version was put in place`);
    if (version === null) return;
  }
  dropFolder(root, module, next);
  dropFolder(root, module, old);
}

/**
 * Finishes each change under `root` that a stop cut off. The list of installed modules decides: the folder of the
 * version it names goes in place, and what is left of a module it does not name is deleted. `beforeMove` runs before a
 * module's folder changes; one that throws leaves that module as it is. Answers the modules it finished.
 */
export function finishModuleSwaps(root: string, listFile: string, beforeMove: (module: string) => void): string[] {
  if (!fs.existsSync(root)) return [];
  const left = new Set<string>();
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const match = entry.isDirectory() ? LEFT.exec(entry.name) : null;
    if (match) left.add(match[1]);
  }
  if (left.size === 0) return [];
  const listed = listedVersions(listFile);
  const finished: string[] = [];
  for (const module of left) {
    try {
      finishOne(root, module, listed, beforeMove);
      finished.push(module);
    } catch (error) {
      console.error(`[AppStoreManager] A change of ${module} was cut off and could not be finished (${error instanceof Error ? error.message : String(error)}); the next start tries again`);
    }
  }
  return finished;
}
