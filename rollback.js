#!/usr/bin/env node

/**
 * Rollback Script
 * Restores /app/custom and /data/appstore-modules from a backup snapshot
 * when the crash threshold is exceeded. Called by safety-check.js during
 * auto-recovery; also runnable from the CLI for manual snapshots / rollbacks.
 *
 * Backup layout (matches the Web-UI /api/update/backup route):
 *   /data/backups/backup-<timestamp>/
 *     custom/             (mirror of /app/custom)
 *     appstore-modules/   (mirror of /data/appstore-modules)
 *     metadata.json
 *
 * /app/src is image-baked (immutable) - image revert is its mechanism.
 * /app/build and /app/dist are ephemeral - rebuilt from src+custom by start.sh
 * on every buildId mismatch.
 */

const fs = require('fs');
const path = require('path');

const CUSTOM_PATH = '/app/custom';
const DATA_ROOT = process.env.DATA_DIR || '/data';
const APPSTORE_MODULES_PATH = path.join(DATA_ROOT, 'appstore-modules');
const INSTALLED_PATH = path.join(DATA_ROOT, 'global', 'appstore', 'installed.json');
const BUILD_PATH = '/app/build';
const DIST_PATH = '/app/dist';
const APPLIED_VERSION_PATH = path.join(DATA_ROOT, 'applied-version.json');
const BACKUPS_PATH = path.join(DATA_ROOT, 'backups');
const LOCK_PATH = path.join(BACKUPS_PATH, '.rollback.lock');
const LOCK_GUARD_PATH = `${LOCK_PATH}.takeover`;
const UNPARSABLE_STALE_MS = 10000;
const TAKEOVER_STALE_MS = 5000;

const MODULES_SKIPPED_TEXT = "[Rollback] The App Store modules in this backup were not restored: this bot keeps its modules in its database, or its data backend could not be read. An install from the App Store takes only the version each module's repository holds now.";
const RESTART_TEXT = "[Rollback] Restart the bot's container now, which builds the bot from the restored files: use Restart in the Bot Manager, or docker restart <container> on the server. Until then no smdb command works.";
// The text and the place are those of the web panel's rollback (src/webui/routes/update.ts).
const CONSOLE_PATH = '/app/dist/cli/smdb.js';
const CONSOLE_TEXT = "smdb: a rollback removed the bot's build, so no smdb command works until the bot's container restarts, which builds the bot from the restored files. Restart it in the Bot Manager, or with docker restart <container> on the server.";
const NOTHING_RESTORED_TEXT = '[Rollback] Nothing was restored: this backup holds only App Store modules, and this bot keeps its modules in its database, or its data backend could not be read.';

/**
 * One run of a process, so that a pid used again after a restart of the container is not taken for the old holder
 */
function processStart(pid) {
  try {
    let boot = '';
    try {
      boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf-8').trim();
    } catch {
      // the start time alone is compared
    }
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8');
    const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    return start ? `${boot}:${start}` : null;
  } catch {
    return null;
  }
}

function processEnded(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

/**
 * The lock file as a taker reads it: missing, stale with the text seen, held (holder null when it names none), or
 * unreadable
 */
function lockState() {
  let raw;
  let written;
  try {
    raw = fs.readFileSync(LOCK_PATH, 'utf-8');
    written = fs.statSync(LOCK_PATH).mtimeMs;
  } catch (error) {
    return error.code === 'ENOENT' ? { state: 'missing' } : { state: 'unreadable', errno: error.code };
  }
  let holder = null;
  try {
    holder = JSON.parse(raw);
  } catch {
    // a holder that has not written its text yet, or was cut while it did
  }
  if (!holder || !Number.isInteger(holder.pid) || holder.pid <= 0) {
    return Date.now() - written > UNPARSABLE_STALE_MS ? { state: 'stale', raw } : { state: 'held', holder: null };
  }
  if (holder.pid === process.pid || processEnded(holder.pid)) return { state: 'stale', raw };
  if (typeof holder.start === 'string') {
    const start = processStart(holder.pid);
    if (start !== null && start !== holder.start) return { state: 'stale', raw };
  }
  return { state: 'held', holder };
}

/**
 * Remove a stale lock file, only while it holds the text seen and while no other process does the same
 */
function removeStaleLock(seen) {
  try {
    fs.closeSync(fs.openSync(LOCK_GUARD_PATH, 'wx'));
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    try {
      if (Date.now() - fs.statSync(LOCK_GUARD_PATH).mtimeMs > TAKEOVER_STALE_MS) fs.unlinkSync(LOCK_GUARD_PATH);
    } catch {
      // its holder removed it
    }
    return;
  }
  try {
    const now = lockState();
    if (now.state === 'stale' && now.raw === seen) fs.rmSync(LOCK_PATH, { force: true });
  } finally {
    fs.rmSync(LOCK_GUARD_PATH, { force: true });
  }
}

function lockHolderText(holder) {
  if (holder && holder.role === 'rollback') return `Another rollback is running (process ${holder.pid})`;
  if (holder && holder.role === 'backup') return `A backup of the bot's files is being created or deleted (process ${holder.pid})`;
  return 'Another rollback or change of the backups may be beginning';
}

/**
 * Create the lock file, the one the web panel takes too (src/utils/backupsLock.ts, with ProcessLock's steps and fields).
 * Returns null when it is taken, else why not.
 */
function takeLock(role) {
  try {
    fs.mkdirSync(BACKUPS_PATH, { recursive: true });
    for (let attempt = 0; attempt < 3; attempt++) {
      let fd;
      try {
        fd = fs.openSync(LOCK_PATH, 'wx');
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const seen = lockState();
        if (seen.state === 'held') return { text: lockHolderText(seen.holder), next: 'Try again once it has ended.' };
        if (seen.state === 'unreadable') {
          return { text: `can't confirm that no other rollback runs: ${LOCK_PATH} could not be read (${seen.errno})`, next: 'Correct that, then try again.' };
        }
        if (seen.state === 'stale') removeStaleLock(seen.raw);
        continue;
      }
      try {
        try {
          fs.writeSync(fd, JSON.stringify({ pid: process.pid, start: processStart(process.pid), role, at: Date.now() }));
        } finally {
          fs.closeSync(fd);
        }
      } catch (error) {
        fs.rmSync(LOCK_PATH, { force: true });
        throw error;
      }
      return null;
    }
  } catch (error) {
    return {
      text: `${LOCK_PATH} could not be written (${error.code || error.message})`,
      next: 'Correct that, then try again.',
      full: error.code === 'ENOSPC' || error.code === 'EDQUOT'
    };
  }
  return { text: lockHolderText(null), next: 'Try again once it has ended.' };
}

function releaseLock() {
  try {
    fs.unlinkSync(LOCK_PATH);
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn(`[Rollback] Could not remove ${LOCK_PATH} (${error.code}); the next rollback removes it, since this process has ended by then`);
  }
}

/**
 * Run fn while no other process restores, creates or deletes a backup. `undone` is what the refusal says of the files.
 * fn gets a function that tries again for a lock the full disk had no room for, and refuses once another holds it.
 */
function withLock(role, undone, fn, deletes = false) {
  let refusal = null;
  const take = notDone => {
    refusal = takeLock(role);
    // A deletion is what makes room on a full disk, where the lock file cannot be written.
    if (refusal && !(deletes && refusal.full)) {
      throw Object.assign(new Error(`${refusal.text}, so ${notDone}. ${refusal.next}`), { refused: true });
    }
  };
  take(undone);
  try {
    return fn(notDone => { if (refusal) take(notDone); });
  } finally {
    if (!refusal) releaseLock();
  }
}

/**
 * The bot's data backend as the bot reads DATA_BACKEND: its environment, then /data/.env; empty or 'file' is 'file'.
 * null when it cannot be read (an unreadable .env, a value the bot refuses).
 */
function dataBackend() {
  let raw = process.env.DATA_BACKEND;
  if (raw === undefined || raw.trim() === '') {
    let text;
    try {
      text = fs.readFileSync(path.join(DATA_ROOT, '.env'), 'utf-8');
    } catch (error) {
      return error && error.code === 'ENOENT' ? 'file' : null;
    }
    try {
      raw = require('dotenv').parse(text).DATA_BACKEND;
    } catch {
      return null;
    }
  }
  const value = (raw || '').trim().toLowerCase();
  if (value === '' || value === 'file') return 'file';
  return value === 'postgres' ? 'postgres' : null;
}

/**
 * Copy directory recursively
 */
function copyDirectory(src, dest) {
  if (!fs.existsSync(src)) {
    throw new Error(`Source directory does not exist: ${src}`);
  }

  fs.mkdirSync(dest, { recursive: true });
  const entries = fs.readdirSync(src, { withFileTypes: true });

  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);

    if (entry.isDirectory()) {
      copyDirectory(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * A name an unfinished rollback left beside an entry the backup holds itself: a backup taken after it has such names too,
 * and they are not part of it. Where the entry is missing, the name can hold its only copy and stays.
 */
function isLeftover(name, held) {
  const own = /^\.(.*)\.rollback-(?:new|old)$/.exec(name);
  return own !== null && held.has(own[1]);
}

/**
 * The entry of a live folder that the folder itself opens under this name: on one that ignores case, File.ts for file.ts
 */
function entryNamed(dir, name, live) {
  const exact = live.get(name);
  if (exact) return exact;
  const statOf = entry => {
    try {
      return fs.lstatSync(path.join(dir, entry), { bigint: true });
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  };
  const own = statOf(name);
  if (!own) return undefined;
  const same = [...live.values()].filter(entry => {
    const stat = statOf(entry.name);
    return stat !== null && stat.dev === own.dev && stat.ino === own.ino;
  });
  if (same.length === 1) return same[0];
  const found = (same.length > 0 ? same : [...live.values()]).find(entry => entry.name.toLowerCase() === name.toLowerCase());
  if (!found) throw new Error(`${dir} opens a file under the name ${name} but lists none like it`);
  return found;
}

/**
 * Two entries of one backup folder whose names differ only in case, as paths below it; null when there are none
 */
function caseTwins(dir, below) {
  const seen = new Map();
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const own = `${below}/${entry.name}`;
    const twin = seen.get(entry.name.toLowerCase());
    if (twin !== undefined) return [twin, own];
    seen.set(entry.name.toLowerCase(), own);
    const inside = entry.isDirectory() ? caseTwins(path.join(dir, entry.name), own) : null;
    if (inside) return inside;
  }
  return null;
}

/**
 * Whether the folder opens a file under its name in the other case, tried with a file of its own
 */
function ignoresCase(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const probe = path.join(dir, '.case.rollback-new');
  fs.rmSync(probe, { recursive: true, force: true });
  fs.writeFileSync(probe, '');
  try {
    fs.lstatSync(path.join(dir, path.basename(probe).toUpperCase()));
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  } finally {
    fs.rmSync(probe, { force: true });
  }
}

/**
 * Refuse a backup folder with files the live folder cannot hold side by side
 */
function refuseCaseTwins(from, to) {
  const twins = fs.existsSync(from) ? caseTwins(from, path.basename(from)) : null;
  if (twins && ignoresCase(to)) {
    throw new Error(`The backup holds both ${twins[0]} and ${twins[1]}, and ${to} ignores upper and lower case, so it can hold only one of them. No file was changed. Rename or remove one of the two in the backup, then run the rollback again.`);
  }
}

/**
 * Copy every entry of a backup folder over the live one: each is made whole beside its place, then renamed into it. A
 * live entry whose name differs only in case, on a folder that ignores case, first gets the backup's name.
 * The names beside it are those of the web panel's rollback (src/webui/routes/update.ts).
 */
function copyOver(from, to) {
  fs.mkdirSync(to, { recursive: true });
  const live = new Map(fs.readdirSync(to, { withFileTypes: true }).map(entry => [entry.name, entry]));

  const entries = fs.readdirSync(from, { withFileTypes: true });
  const held = new Set(entries.map(entry => entry.name));
  const placed = new Map();

  for (const entry of entries) {
    if (isLeftover(entry.name, held)) continue;
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    const present = entryNamed(to, entry.name, live);
    if (present && present.name !== entry.name) {
      const twin = held.has(present.name) ? present.name : placed.get(present);
      if (twin !== undefined) throw new Error(`${to} ignores upper and lower case, and the backup holds both ${twin} and ${entry.name}`);
      fs.renameSync(path.join(to, present.name), target);
      live.delete(present.name);
    }
    live.set(entry.name, present || entry);
    placed.set(present || entry, entry.name);

    if (entry.isDirectory() && present && present.isDirectory()) {
      copyOver(source, target);
      continue;
    }

    const incoming = path.join(to, `.${entry.name}.rollback-new`);
    const outgoing = path.join(to, `.${entry.name}.rollback-old`);
    let aside = false;
    try {
      fs.rmSync(incoming, { recursive: true, force: true });
      if (entry.isDirectory()) copyDirectory(source, incoming);
      else fs.copyFileSync(source, incoming);
      // A folder and a file do not replace each other by a rename.
      const swap = present !== undefined && (entry.isDirectory() || present.isDirectory());
      if (swap) {
        fs.rmSync(outgoing, { recursive: true, force: true });
        fs.renameSync(target, outgoing);
        aside = true;
      }
      fs.renameSync(incoming, target);
      aside = false;
    } catch (error) {
      try {
        if (aside) fs.renameSync(outgoing, target);
        fs.rmSync(incoming, { recursive: true, force: true });
      } catch {
        // the copy's own error is the one to report
      }
      throw error;
    }
  }
}

/**
 * Remove from the live folder what the backup folder does not hold
 */
function removeOthers(from, to) {
  const held = new Map(fs.readdirSync(from, { withFileTypes: true }).map(entry => [entry.name, entry]));
  const live = new Map(fs.readdirSync(to, { withFileTypes: true }).map(entry => [entry.name, entry]));
  const kept = new Map();
  for (const entry of held.values()) {
    const own = isLeftover(entry.name, held) ? undefined : entryNamed(to, entry.name, live);
    if (own) kept.set(own.name, entry);
  }

  for (const entry of live.values()) {
    const target = path.join(to, entry.name);
    const source = kept.get(entry.name);
    if (!source) fs.rmSync(target, { recursive: true, force: true });
    else if (source.isDirectory() && entry.isDirectory()) removeOthers(path.join(from, source.name), target);
  }
}

/**
 * Before the App Store modules are replaced: the list of installed modules no longer says which files they have, so the
 * next update check reads the folders
 */
function forgetListedFiles() {
  const incoming = `${INSTALLED_PATH}.rollback-new`;
  try {
    if (!fs.existsSync(INSTALLED_PATH)) return;
    const list = JSON.parse(fs.readFileSync(INSTALLED_PATH, 'utf8'));
    for (const entry of Object.values(list?.modules ?? {})) delete entry?.filesSha;
    fs.writeFileSync(incoming, JSON.stringify(list, null, 2), { flush: true });
    fs.renameSync(incoming, INSTALLED_PATH);
  } catch (error) {
    fs.rmSync(incoming, { force: true });
    console.warn(`[Rollback] ${INSTALLED_PATH} could not be changed (${error.message}), so an App Store module this rollback puts back may not be offered an update until its files in the repository change`);
  }
}

/**
 * Remove the compiled bot. Its console's place gets a script that says so.
 */
function removeDist() {
  try {
    fs.rmSync(DIST_PATH, { recursive: true, force: true });
  } finally {
    try {
      fs.mkdirSync(path.posix.dirname(CONSOLE_PATH), { recursive: true });
      fs.writeFileSync(CONSOLE_PATH, `console.error(${JSON.stringify(CONSOLE_TEXT)});\nprocess.exitCode = 1;\n`);
    } catch (error) {
      console.warn(`[Rollback] smdb cannot say that the container has to restart: ${CONSOLE_PATH} could not be written (${error.message})`);
    }
  }
}

/**
 * The error of a rollback that failed after it changed files; the command line does not call it refused
 */
function unfinished(text) {
  return Object.assign(new Error(text), { unfinished: true });
}

/**
 * Restore a single subdir from backup into its target location.
 * Returns true if the subdir existed in the backup and was restored.
 */
function restoreSubdir(backupSubdir, targetDir, label) {
  if (!fs.existsSync(backupSubdir)) {
    console.log(`[Rollback] Backup has no ${label}/, skipping ${targetDir} restore`);
    return false;
  }

  console.log(`[Rollback] Restoring ${targetDir} from backup...`);
  try {
    copyOver(backupSubdir, targetDir);
  } catch (error) {
    throw unfinished(`The rollback did not finish: not every file of ${targetDir} could be replaced (${error.message}). ${targetDir} can now hold files of both versions. The backup is unchanged; run the rollback again to complete it.`);
  }
  try {
    removeOthers(backupSubdir, targetDir);
  } catch (error) {
    throw unfinished(`The rollback did not finish: ${targetDir} has every file of the backup, but not every file the backup does not hold could be removed from it (${error.message}). The backup is unchanged; run the rollback again to complete it.`);
  }
  return true;
}

/**
 * Perform rollback from a backup snapshot
 * @param {Object} snapshot - Snapshot info with path and version
 * @param {string} snapshot.path - Path to backup directory (/data/backups/backup-<ts>)
 * @param {string} [snapshot.version] - Version string for logging
 * @returns {boolean} false when nothing was restored
 */
function performRollback(snapshot) {
  if (!snapshot || !snapshot.path) {
    throw new Error('Invalid snapshot: missing path');
  }

  const restored = withLock('rollback', 'no file was changed', () => restoreSnapshot(snapshot));
  if (restored) console.log(RESTART_TEXT);
  return restored;
}

function restoreSnapshot(snapshot) {
  const backupPath = snapshot.path;
  const backupCustom = path.join(backupPath, 'custom');
  const backupAppstore = path.join(backupPath, 'appstore-modules');

  console.log(`[Rollback] Starting rollback to: ${snapshot.version || 'previous version'}`);
  console.log(`[Rollback] Backup path: ${backupPath}`);

  if (!fs.existsSync(backupPath)) {
    throw new Error(`Backup not found: ${backupPath}`);
  }

  for (const subdir of [backupCustom, backupAppstore]) {
    let stat = null;
    try {
      stat = fs.lstatSync(subdir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) {
      throw new Error(`Backup is corrupted (${path.basename(subdir)} is not a plain folder): ${backupPath}`);
    }
  }

  if (!fs.existsSync(backupCustom) && !fs.existsSync(backupAppstore)) {
    throw new Error(`Backup is corrupted (missing custom and appstore-modules): ${backupPath}`);
  }

  // Whoever creates a backup writes metadata.json last.
  if (!fs.existsSync(path.join(backupPath, 'metadata.json'))) {
    throw new Error(`Backup is not complete (missing metadata.json, which is written once every file is copied): ${backupPath}. No file was changed. Choose another backup (see: node rollback.js list)`);
  }

  // NB6 decision 32: a Postgres bot keeps its modules in the database; an unknown backend is treated the same way.
  const modulesInDatabase = fs.existsSync(backupAppstore) && dataBackend() !== 'file';
  if (modulesInDatabase && !fs.existsSync(backupCustom)) {
    console.error(NOTHING_RESTORED_TEXT);
    return false;
  }

  refuseCaseTwins(backupCustom, CUSTOM_PATH);
  if (!modulesInDatabase) refuseCaseTwins(backupAppstore, APPSTORE_MODULES_PATH);

  restoreSubdir(backupCustom, CUSTOM_PATH, 'custom');
  if (modulesInDatabase) {
    console.log(MODULES_SKIPPED_TEXT);
  } else {
    if (fs.existsSync(backupAppstore)) forgetListedFiles();
    restoreSubdir(backupAppstore, APPSTORE_MODULES_PATH, 'appstore-modules');
  }

  // Clear ephemeral build outputs and the applied-version marker so the next
  // boot's buildId compare in start.sh rebuilds /app/build and /app/dist from
  // the restored /app/custom + /app/src + /data/appstore-modules. The marker
  // goes first: without it a build that is only part removed is built again.
  console.log('[Rollback] Clearing /data/applied-version.json, /app/build, /app/dist (next boot rebuilds)');
  try {
    fs.rmSync(APPLIED_VERSION_PATH, { force: true });
  } catch (error) {
    throw unfinished(`The backup's files are restored, but ${APPLIED_VERSION_PATH} could not be removed (${error.message}), so a restarted container still starts the build from before. Run the rollback again to complete it.`);
  }
  try {
    fs.rmSync(BUILD_PATH, { recursive: true, force: true });
    removeDist();
  } catch (error) {
    throw unfinished(`The backup's files are restored, but the build from before could not be removed (${error.message}). The bot's container must be restarted, which builds the bot from the restored files.`);
  }

  // Update backup metadata
  const metadataPath = path.join(backupPath, 'metadata.json');
  if (fs.existsSync(metadataPath)) {
    try {
      const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf-8'));
      metadata.usedForRollback = true;
      metadata.rollbackTime = Date.now();
      fs.writeFileSync(metadataPath, JSON.stringify(metadata, null, 2));
    } catch (error) {
      console.warn('[Rollback] Failed to update backup metadata:', error.message);
    }
  }

  console.log('[Rollback] Rollback completed successfully');
  return true;
}

/**
 * List available backups: those whose creation ended
 * @returns {Array} Array of backup info objects
 */
function listBackups() {
  return backupFolders().filter(backup => fs.existsSync(path.join(backup.path, 'metadata.json')));
}

/** The folders of snapshots whose creation did not end: they hold no metadata.json and restore nothing. */
function unfinishedFolders() {
  if (!fs.existsSync(BACKUPS_PATH)) return [];
  return fs.readdirSync(BACKUPS_PATH, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.startsWith('backup-') && !fs.existsSync(path.join(BACKUPS_PATH, entry.name, 'metadata.json')))
    .map(entry => ({ name: entry.name, path: path.join(BACKUPS_PATH, entry.name) }));
}

function backupFolders() {
  const backups = [];

  if (!fs.existsSync(BACKUPS_PATH)) {
    return backups;
  }

  const entries = fs.readdirSync(BACKUPS_PATH, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!entry.name.startsWith('backup-')) continue;

    const backupPath = path.join(BACKUPS_PATH, entry.name);
    const metadataPath = path.join(backupPath, 'metadata.json');
    const customPath = path.join(backupPath, 'custom');
    const appstorePath = path.join(backupPath, 'appstore-modules');

    // Accept a backup as long as at least one of the two subdirs is present.
    if (!fs.existsSync(customPath) && !fs.existsSync(appstorePath)) continue;

    let metadata = {
      timestamp: parseInt(entry.name.replace('backup-', '')) || 0,
      version: 'unknown',
      description: 'Backup'
    };

    if (fs.existsSync(metadataPath)) {
      try {
        metadata = { ...metadata, ...JSON.parse(fs.readFileSync(metadataPath, 'utf-8')) };
      } catch (error) {
        // Use defaults
      }
    }

    backups.push({
      ...metadata,
      name: entry.name,
      path: backupPath
    });
  }

  // Sort by timestamp descending (newest first)
  backups.sort((a, b) => b.timestamp - a.timestamp);

  return backups;
}

/**
 * Get the most recent backup suitable for rollback
 * @returns {Object|null} Backup info or null if none available
 */
function getLatestBackup() {
  const backups = listBackups();
  return backups.length > 0 ? backups[0] : null;
}

/**
 * Create a rollback snapshot of the two mutable user-state dirs
 * (/app/custom + /data/appstore-modules).
 * @param {string} [description] - Optional description
 * @returns {Object} Snapshot info
 */
function createSnapshot(description = 'Manual snapshot') {
  return withLock('backup', 'no snapshot was created', () => {
    const timestamp = Date.now();
    const backupPath = path.join(BACKUPS_PATH, `backup-${timestamp}`);
    try {
      return writeSnapshot(description, timestamp, backupPath);
    } catch (error) {
      try {
        fs.rmSync(backupPath, { recursive: true, force: true });
      } catch (left) {
        console.warn(`[Rollback] The unfinished ${path.basename(backupPath)} could not be removed (${left.message}); delete ${backupPath} by hand, since it restores nothing`);
      }
      throw error;
    }
  });
}

function writeSnapshot(description, timestamp, backupPath) {
  const backupName = path.basename(backupPath);

  console.log(`[Rollback] Creating snapshot: ${backupName}`);

  fs.mkdirSync(BACKUPS_PATH, { recursive: true });
  fs.mkdirSync(backupPath, { recursive: true });

  if (fs.existsSync(CUSTOM_PATH)) {
    copyDirectory(CUSTOM_PATH, path.join(backupPath, 'custom'));
  }
  if (fs.existsSync(APPSTORE_MODULES_PATH)) {
    copyDirectory(APPSTORE_MODULES_PATH, path.join(backupPath, 'appstore-modules'));
  }

  // Read version from package.json
  let version = 'unknown';
  try {
    const packageJson = JSON.parse(fs.readFileSync('/app/package.json', 'utf-8'));
    version = packageJson.version || 'unknown';
  } catch (error) {
    // Ignore
  }

  const metadata = {
    timestamp,
    version,
    description,
    type: 'manual'
  };

  fs.writeFileSync(
    path.join(backupPath, 'metadata.json'),
    JSON.stringify(metadata, null, 2)
  );

  console.log(`[Rollback] Snapshot created: ${backupName}`);

  return {
    name: backupName,
    path: backupPath,
    ...metadata
  };
}

/**
 * Clean up old backups, keeping only the specified number, and the folders of snapshots that did not end
 * @param {number} keepCount - Number of backups to keep
 */
function cleanupOldBackups(keepCount = 5) {
  withLock('backup', 'no backup was removed', retake => removeOldBackups(keepCount, retake), true);
}

function removeOldBackups(keepCount, retake) {
  const toDelete = [...unfinishedFolders(), ...listBackups().slice(keepCount)];

  for (const backup of toDelete) {
    if (backup !== toDelete[0]) retake(`${backup.name} and any older backup were not removed`);
    console.log(`[Rollback] Removing old backup: ${backup.name}`);
    try {
      fs.rmSync(backup.path, { recursive: true, force: true });
    } catch (error) {
      console.warn(`[Rollback] Failed to remove backup ${backup.name}:`, error.message);
    }
  }
}

function describeBackup(backup) {
  return `${backup.name} - v${backup.version} (${new Date(backup.timestamp).toISOString()})`;
}

function main(args) {
  try {
    return runCommand(args);
  } catch (error) {
    if (!error.refused) throw error;
    console.error(`[Rollback] Refused: ${error.message}`);
    return 1;
  }
}

function runCommand(args) {
  const command = args[0];

  switch (command) {
    case 'list': {
      const backups = listBackups();
      if (backups.length === 0) {
        console.log('No backups available');
      } else {
        console.log('Available backups:');
        for (const backup of backups) {
          console.log(`  ${describeBackup(backup)}`);
        }
      }
      return 0;
    }

    case 'create': {
      const description = args.slice(1).join(' ') || 'Manual snapshot';
      createSnapshot(description);
      return 0;
    }

    case 'rollback': {
      const backupName = args[1];
      let chosen;
      if (backupName === undefined) {
        chosen = getLatestBackup();
        if (!chosen) {
          console.error('No backups available for rollback');
          return 1;
        }
      } else {
        if (backupName.trim() === '') {
          console.error(`Refused: '${backupName}' is not a backup name (see: node rollback.js list)`);
          return 2;
        }
        chosen = backupFolders().find(backup => backup.name === backupName);
        if (!chosen) {
          console.error(`Backup not found: ${backupName} (see: node rollback.js list)`);
          return 1;
        }
      }
      console.log(`[Rollback] Chosen backup: ${describeBackup(chosen)}`);
      try {
        if (!performRollback(chosen)) return 1;
      } catch (error) {
        console.error(`[Rollback] ${error.unfinished ? '' : 'Refused: '}${error.message}`);
        return 1;
      }
      return 0;
    }

    case 'cleanup': {
      const confirmed = args.includes('--yes');
      const keepText = args.slice(1).find(arg => arg !== '--yes');
      let keepCount = 5;
      if (keepText !== undefined) {
        if (!/^\d+$/.test(keepText) || Number(keepText) < 1) {
          console.error(`Refused: '${keepText}' is not a whole number of at least 1`);
          return 2;
        }
        keepCount = Number(keepText);
      }
      // Read before and after the folders: a snapshot begun or ended between the reads may be listed.
      const free = () => ['missing', 'stale'].includes(lockState().state);
      const freeBefore = free();
      const toDelete = listBackups().slice(keepCount);
      const unfinished = unfinishedFolders();
      const alone = free() && freeBefore;
      if (toDelete.length === 0 && unfinished.length === 0) {
        console.log(`Nothing to remove: ${keepCount} or fewer backups exist`);
        return 0;
      }
      const will = confirmed && alone ? 'will be' : 'would be';
      if (unfinished.length > 0) {
        console.log(alone
          ? `These snapshots did not end, so they restore nothing; they ${will} removed:`
          : `The backups may be in use now, so one of these snapshots may still be in the making. One that did not end restores nothing; they ${will} removed:`);
        for (const { name } of unfinished) console.log(`  ${name}`);
      }
      if (toDelete.length > 0) {
        console.log(`Keeping the newest ${keepCount}; these backups ${will} removed:`);
        for (const backup of toDelete) console.log(`  ${describeBackup(backup)}`);
      }
      if (!confirmed) {
        console.log('Nothing removed. Run again with --yes to remove them.');
        return 0;
      }
      cleanupOldBackups(keepCount);
      return 0;
    }

    default:
      console.log('Usage: node rollback.js <command> [args]');
      console.log('Commands:');
      console.log('  list                   - List available backups');
      console.log('  create [desc]          - Create a new snapshot');
      console.log('  rollback [name]        - Rollback to backup (latest if no name)');
      console.log('  cleanup [keep] [--yes] - List old backups beyond the newest keep (default 5) and snapshots that did not end; --yes removes them');
      return 0;
  }
}

module.exports = {
  performRollback,
  listBackups,
  getLatestBackup,
  createSnapshot,
  cleanupOldBackups,
  main
};

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
