import fs from 'fs';
import path from 'path';
import { realSeams } from './processLock';
import { repoGitAwaited, RepoGitError, type GitRepo } from './repoGit';

/** What a fetch asks for: a result is used only while the stored repository still has the same address, branch and token. */
export interface RepoSource extends GitRepo {
  id: string;
  branch: string;
}

/** What one fetch or first clone brought, shared by every caller that joined it. */
export interface RepoFetch {
  source: RepoSource;
  /** The commit it brought, or why it brought none. */
  got: { commit: string } | { error: unknown };
  /** A new clone's own folder beside the cache folders; null for a fetch into the clone that is there. */
  cloneDir: string | null;
  /** The folderId of the damaged clone whose place the new one takes; null when there was none. */
  replaces: string | null;
  /** The folderId of the clone that has the commit: the one fetched into, or the new one once it is placed. */
  into: string | null;
  /** It was fetched again because the other process had replaced the clone; that is done once. */
  again: boolean;
  /** Nothing was fetched: the clone on which a git command had failed was checked and is not damaged. */
  onlyChecked?: boolean;
  /** The clone's folder was renamed to the repository's cache folder. */
  placed: boolean;
  /** The time of this refresh is in the repository list. */
  stamped: boolean;
  /** The folder the damaged clone was moved to when the new one was placed. */
  replacedDir: string | null;
  /** Called once by each caller when it is done with the result; the last call deletes a clone that was not placed and one that was replaced. */
  release(): Promise<void>;
}

/** Past every limit of a clone or a copy and of the waits before it is placed, for a pid that another process has by now. */
const LEFT_STALE_MS = 10 * 60_000;

let counter = 0;
const ownFolders = new Set<string>();

/** A new name for a folder this process fills; one that is there was left by an earlier process with this pid. forgetFolder ends the hold. */
export function holdFolder(root: string, kind: 'clone' | 'copy'): string {
  let dir: string;
  do dir = path.join(root, `.${kind}-${process.pid}-${++counter}`); while (fs.existsSync(dir));
  ownFolders.add(path.resolve(dir));
  return dir;
}

export function forgetFolder(dir: string): void {
  ownFolders.delete(path.resolve(dir));
}

/** The folders under root whose process ended, or let go of them, before they were put in place. */
export function leftFolders(root: string, kind: 'clone' | 'copy'): string[] {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).filter(name => {
    const pid = Number(new RegExp(`^\\.${kind}-(\\d+)-\\d+$`).exec(name)?.[1]);
    const dir = path.join(root, name);
    if (!pid || ownFolders.has(path.resolve(dir))) return false;
    if (pid === process.pid || !realSeams.alive(pid)) return true;
    const made = fs.statSync(dir, { throwIfNoEntry: false })?.mtimeMs;
    return made !== undefined && Date.now() - made > LEFT_STALE_MS;
  }).map(name => path.join(root, name));
}

const inFlight = new Map<string, { users: number; run: Promise<RepoFetch> }>();

async function dropClone(dir: string): Promise<void> {
  try {
    await fs.promises.rm(dir, { recursive: true, force: true });
  } catch (error) {
    console.error(`[AppStoreManager] Could not delete the unused clone at ${dir}; the next first download of a repository tries again:`, error);
  }
}

async function clone(source: RepoSource, cloneDir: string, timeout: number): Promise<string> {
  for (const dir of leftFolders(path.dirname(cloneDir), 'clone')) await dropClone(dir);
  await repoGitAwaited(source, ['clone', '--depth', '1', '--branch', source.branch, source.url, cloneDir], { timeout });
  return (await repoGitAwaited(source, ['rev-parse', 'HEAD'], { cwd: cloneDir, timeout })).trim();
}

/** The commit goes under a ref of this fetch alone, so a fetch of the other process at the same time cannot replace it. */
async function fetchInto(source: RepoSource, cacheDir: string, timeout: number): Promise<string> {
  const options = { cwd: cacheDir, timeout };
  const ref = `refs/smdb/${process.pid}-${++counter}`;
  await repoGitAwaited(source, ['fetch', '--no-tags', '--no-write-fetch-head', source.url, `+${source.branch}:${ref}`], options);
  const commit = (await repoGitAwaited(source, ['rev-parse', `${ref}^{commit}`], options)).trim();
  await repoGitAwaited(source, ['update-ref', '-d', ref], options).catch(error => {
    console.warn(`[AppStoreManager] Could not delete ${ref} in the local copy of repository ${source.id}:`, error);
  });
  return commit;
}

/** Tells one folder from another that took its name. */
export function folderId(dir: string): string | null {
  const stat = fs.statSync(dir, { bigint: true, throwIfNoEntry: false });
  return stat ? `${stat.dev}:${stat.ino}` : null;
}

/** Whether git finds the clone itself damaged, by the exit status of local commands; a check that was cut answers false. */
async function isDamaged(source: RepoSource, cacheDir: string, timeout: number): Promise<boolean> {
  const known = path.join(cacheDir, '.git', `smdb-objects-${process.pid}-${++counter}`);
  // Another owner of the folder is not damage.
  const config = { 'safe.directory': '*', 'fsck.skipList': known };
  const look = (...args: string[]) => repoGitAwaited(source, args, { cwd: cacheDir, timeout, config, whole: true });
  try {
    // An empty config file is valid to fsck, and every change of the address fails on it.
    await look('config', '--local', '--get', 'remote.origin.url');
    // fsck also fails on whole objects whose content git finds irregular, unless they are listed.
    const names = (await look('cat-file', '--batch-all-objects', '--batch-check=%(objectname)')).split('\n');
    fs.writeFileSync(known, names.filter(name => /^[0-9a-f]{40,64}$/.test(name)).map(name => `${name}\n`).join(''));
    await look('fsck', '--no-progress', '--no-dangling');
    return false;
  } catch (error) {
    return error instanceof RepoGitError && error.status !== null;
  } finally {
    try {
      fs.rmSync(known, { force: true });
    } catch { /* git does not read it */ }
  }
}

/** A git command on a clone that failed. */
export interface CloneFailure {
  error: unknown;
  /** The folderId of that clone; for a reset, of the clone that has the commit. */
  folder: string | null;
  /** The `again` of the fetch before it. */
  again?: boolean;
}

/** Without `failed` the clone at cacheDir is fetched into first. */
async function bring(source: RepoSource, cacheDir: string, timeout: number, failed?: CloneFailure): Promise<Pick<RepoFetch, 'got' | 'cloneDir' | 'replaces' | 'into' | 'again' | 'onlyChecked'>> {
  const asked = failed;
  let replaces: string | null = null;
  let again = failed?.again ?? false;
  if (fs.existsSync(path.join(cacheDir, '.git'))) {
    for (;;) {
      if (!failed) {
        const folder = folderId(cacheDir);
        try {
          return { got: { commit: await fetchInto(source, cacheDir, timeout) }, cloneDir: null, replaces: null, into: folder, again };
        } catch (error) {
          failed = { error, folder };
        }
      }
      replaces = folderId(cacheDir);
      const damaged = replaces !== null && await isDamaged(source, cacheDir, timeout);
      const now = folderId(cacheDir);
      if (!again && now !== null && now !== failed.folder && !(damaged && now === replaces)) {
        // The other process replaced the clone that failed; the one that is there now gets a fetch of its own.
        failed = undefined;
        again = true;
        continue;
      }
      if (damaged) break;
      return { got: { error: failed.error }, cloneDir: null, replaces: null, into: null, again, onlyChecked: failed === asked };
    }
  }
  const cloneDir = holdFolder(path.dirname(cacheDir), 'clone');
  try {
    return { got: { commit: await clone(source, cloneDir, timeout) }, cloneDir, replaces, into: null, again };
  } catch (error) {
    if (replaces === null) return { got: { error }, cloneDir, replaces, into: null, again };
    const cause = error instanceof Error ? error.message : String(error);
    return { got: { error: new Error(`The local copy of repository ${source.id} is damaged, and it could not be downloaded again: ${cause}`) }, cloneDir, replaces, into: null, again };
  }
}

/**
 * Brings the branch's latest commit: into the clone at cacheDir, or as a new clone in a folder of its own beside it when
 * there is none or git finds it damaged. It changes nothing that a reader of cacheDir uses and needs no lock. Callers
 * that ask for the same at the same time share one run. It never rejects; a failure is in `got`. With `failed`
 * the clone is only checked, and `got` is that error when it is not damaged. A clone that the other process put in the
 * place of the one that failed is fetched into.
 */
export async function fetchRepo(source: RepoSource, cacheDir: string, timeout: number, failed?: CloneFailure): Promise<RepoFetch> {
  const cloned = fs.existsSync(path.join(cacheDir, '.git'));
  const key = JSON.stringify([cacheDir, source.url, source.branch, source.githubToken ?? null, cloned, cloned && failed !== undefined]);
  let entry = inFlight.get(key);
  if (!entry) {
    const mine = { users: 0, run: undefined as unknown as Promise<RepoFetch> };
    mine.run = bring(source, cacheDir, timeout, failed)
      .catch(error => ({ got: { error }, cloneDir: null, replaces: null, into: null, again: false }))
      .then(brought => {
        inFlight.delete(key);
        const result: RepoFetch = {
          source, ...brought, placed: false, stamped: false, replacedDir: null,
          release: async () => {
            if (--mine.users > 0) return;
            for (const dir of [result.placed ? null : result.cloneDir, result.replacedDir]) {
              if (dir === null) continue;
              await dropClone(dir);
              forgetFolder(dir);
            }
            if (result.cloneDir !== null) forgetFolder(result.cloneDir);
          },
        };
        return result;
      });
    inFlight.set(key, mine);
    entry = mine;
  }
  entry.users++;
  return entry.run;
}

/** Under the store lock: whether the clone it brought may go to cacheDir, where there is none or still the damaged one. */
export function canPlace(fetched: RepoFetch, cacheDir: string): boolean {
  return !fs.existsSync(path.join(cacheDir, '.git')) || (fetched.replaces !== null && fetched.replaces === folderId(cacheDir));
}

/** Under the store lock: the clone it brought goes to cacheDir; a damaged one is moved aside first, and back when that fails. */
export function placeClone(fetched: RepoFetch, cacheDir: string): void {
  if (!fs.existsSync(path.join(cacheDir, '.git'))) {
    fs.rmSync(cacheDir, { recursive: true, force: true });
    fs.renameSync(fetched.cloneDir!, cacheDir);
    fetched.placed = true;
    fetched.into = folderId(cacheDir);
    return;
  }
  const aside = holdFolder(path.dirname(cacheDir), 'clone');
  try {
    fs.renameSync(cacheDir, aside);
    try {
      fs.renameSync(fetched.cloneDir!, cacheDir);
    } catch (error) {
      fs.renameSync(aside, cacheDir);
      throw error;
    }
  } catch (error) {
    forgetFolder(aside);
    throw error;
  }
  fetched.placed = true;
  fetched.into = folderId(cacheDir);
  fetched.replacedDir = aside;
  console.warn(`[AppStoreManager] The local copy of repository ${fetched.source.id} was damaged and was downloaded again.`);
}

const GIT_LOCK_STALE_MS = 60_000;

/**
 * Under the store lock: deletes the lock files a git left that was killed. One of a git that still runs is younger than
 * its time limit.
 */
export function dropLeftGitLocks(cacheDir: string): void {
  const walk = (dir: string, deep: boolean): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (deep || entry.name === 'refs') walk(file, true);
        continue;
      }
      if (!entry.name.endsWith('.lock') || entry.name === 'gc.pid.lock') continue;
      try {
        if (Date.now() - fs.statSync(file).mtimeMs > GIT_LOCK_STALE_MS) fs.unlinkSync(file);
      } catch { /* its git removed it, or the git command that meets it says so */ }
    }
  };
  walk(path.join(cacheDir, '.git'), false);
}
