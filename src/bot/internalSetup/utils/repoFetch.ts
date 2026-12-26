import fs from 'fs';
import path from 'path';
import { realSeams } from './processLock';
import { repoGitAwaited, type GitRepo } from './repoGit';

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
  /** A first clone's own folder beside the cache folders; null for a fetch into the clone that is there. */
  cloneDir: string | null;
  /** The clone's folder was renamed to the repository's cache folder. */
  placed: boolean;
  /** The time of this refresh is in the repository list. */
  stamped: boolean;
  /** Called once by each caller when it is done with the result; the last call deletes a clone that was not placed. */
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

/**
 * Brings the branch's latest commit: into the clone at cacheDir, or as a new clone in a folder of its own beside it.
 * It changes nothing that a reader of cacheDir uses and needs no lock. Callers that ask for the same at the same time
 * share one run. It never rejects; a failure is in `got`.
 */
export async function fetchRepo(source: RepoSource, cacheDir: string, timeout: number): Promise<RepoFetch> {
  const cloned = fs.existsSync(path.join(cacheDir, '.git'));
  const key = JSON.stringify([cacheDir, source.url, source.branch, source.githubToken ?? null, cloned]);
  let entry = inFlight.get(key);
  if (!entry) {
    const cloneDir = cloned ? null : holdFolder(path.dirname(cacheDir), 'clone');
    const mine = { users: 0, run: undefined as unknown as Promise<RepoFetch> };
    mine.run = (cloneDir === null ? fetchInto(source, cacheDir, timeout) : clone(source, cloneDir, timeout))
      .then(commit => ({ commit }), error => ({ error }))
      .then(got => {
        inFlight.delete(key);
        const result: RepoFetch = {
          source, got, cloneDir, placed: false, stamped: false,
          release: async () => {
            if (--mine.users > 0 || cloneDir === null) return;
            if (!result.placed) await dropClone(cloneDir);
            forgetFolder(cloneDir);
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
