import { execFileSync, spawn, type ChildProcess } from 'child_process';
import path from 'path';

export interface GitRepo {
  url: string;
  githubToken?: string | null;
}

/** A failed git command: its cause without credentials, and git's exit status when it ended by itself. */
export class RepoGitError extends Error {
  constructor(message: string, readonly detail: string, readonly status: number | null) {
    super(message);
    this.name = 'RepoGitError';
  }
}

/** The user:password pair git sends for the repository's token. */
function credentialOf(token: string): string {
  return token.startsWith('ghp_') || token.startsWith('github_pat_') ? `x-access-token:${token}` : `${token}:`;
}

const basicOf = (token: string): string => Buffer.from(credentialOf(token)).toString('base64');

/**
 * The environment that hands git the token as a header for the repository's host only, so no command line or file holds
 * it, and that ends its search for a repository at cwd: in a damaged clone it would find and change one around it.
 */
function gitEnv(repo: GitRepo, cwd: string | undefined, config: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  if (cwd !== undefined) env.GIT_CEILING_DIRECTORIES = path.dirname(path.resolve(cwd));
  const entries = Object.entries(config);
  if (repo.githubToken) entries.unshift([`http.${new URL(repo.url).origin}/.extraHeader`, `Authorization: Basic ${basicOf(repo.githubToken)}`]);
  if (entries.length === 0) return env;
  env.GIT_CONFIG_COUNT = String(entries.length);
  entries.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

/** The text with the login of every address and the token in its three forms replaced by ***. */
export function withoutCredential(text: string, token: string | null | undefined): string {
  let out = text.replace(/\/\/[^/\s@]+@/g, '//***@');
  if (!token) return out;
  for (const form of [token, encodeURIComponent(token), basicOf(token)]) out = out.split(form).join('***');
  return out;
}

function gitError(repo: GitRepo, args: string[], timeout: number, error: any): RepoGitError {
  const stderr = String(error?.stderr ?? '').split(/\r?\n/).filter(line => line.trim() && !line.startsWith('Cloning into ')).join('\n');
  const said = error?.code === 'ETIMEDOUT'
    ? `no answer within ${timeout / 1000} s`
    : stderr || (typeof error?.status === 'number' ? `git ended with status ${error.status}` : String(error?.message ?? error));
  const detail = withoutCredential(said, repo.githubToken);
  return new RepoGitError(`git ${args[0]} failed: ${detail}`, detail, typeof error?.status === 'number' ? error.status : null);
}

/** Runs one local git command for the repository, without a shell; it blocks the event loop, so none that reaches the network. Throws RepoGitError. */
export function repoGit(repo: GitRepo, args: string[], options: { cwd?: string; timeout: number }): void {
  try {
    execFileSync('git', args, { cwd: options.cwd, timeout: options.timeout, stdio: 'pipe', env: gitEnv(repo, options.cwd) });
  } catch (error: any) {
    throw gitError(repo, args, options.timeout, error);
  }
}

const OUTPUT_KEPT = 64 * 1024;
/** How long a git that was told to end has before it is killed. */
const KILL_AFTER_MS = 5_000;
const LOCK_RETRY_MS = 250;
const LOCK_MET = /\.lock': File exists|could not lock config file [^\n]*: File exists/;

/** Ends git with the processes it started: its own process group on Linux, its process tree on Windows. */
function endGit(child: ChildProcess, signal: 'SIGTERM' | 'SIGKILL'): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => child.kill());
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

const running = new Set<ChildProcess>();
const endRunning = (): void => { for (const child of running) endGit(child, 'SIGTERM'); };

/** The last whole lines of an output, so a line that holds a credential is never kept in part. */
function keepLines(kept: string, chunk: string): string {
  const text = kept + chunk;
  if (text.length <= OUTPUT_KEPT) return text;
  const cut = text.slice(-OUTPUT_KEPT);
  const line = cut.indexOf('\n');
  return line < 0 ? '' : cut.slice(line + 1);
}

interface AwaitedOptions {
  cwd?: string;
  timeout: number;
  /** Git configuration for this command alone. */
  config?: Record<string, string>;
  /** Answers the output in full; without it, its last 64 KB. */
  whole?: boolean;
}

function gitOnce(repo: GitRepo, args: string[], { cwd, timeout, config, whole }: AwaitedOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd, env: gitEnv(repo, cwd, config), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32',
    });
    let stdout = '';
    let stderr = '';
    let late = false;
    let killer: NodeJS.Timeout | undefined;
    if (running.size === 0) process.on('exit', endRunning);
    running.add(child);
    const settle = (error: unknown): void => {
      clearTimeout(timer);
      clearTimeout(killer);
      running.delete(child);
      if (running.size === 0) process.off('exit', endRunning);
      if (late) reject({ code: 'ETIMEDOUT' });
      else if (error) reject(error);
      else resolve(stdout);
    };
    // A git that could not be started for want of file descriptors has no stdout and stderr, and says so in this event alone.
    child.on('error', settle);
    const timer = setTimeout(() => {
      late = true;
      endGit(child, 'SIGTERM');
      killer = setTimeout(() => {
        endGit(child, 'SIGKILL');
        child.stdout?.destroy();
        child.stderr?.destroy();
        settle(null);
      }, KILL_AFTER_MS);
    }, timeout);
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => { stdout = whole ? stdout + chunk : keepLines(stdout, chunk); });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr = keepLines(stderr, chunk); });
    child.on('close', (status, signal) => {
      settle(status === 0 ? null : { stderr, ...(status === null ? { message: `git was ended by ${signal}` } : { status }) });
    });
  });
}

/**
 * Runs one git command for the repository, without a shell and without blocking the event loop, and answers its output.
 * One that meets another git's lock file is tried again within the limit. Rejects with RepoGitError.
 */
export async function repoGitAwaited(repo: GitRepo, args: string[], options: AwaitedOptions): Promise<string> {
  const deadline = Date.now() + options.timeout;
  for (;;) {
    try {
      return await gitOnce(repo, args, { ...options, timeout: Math.max(1, deadline - Date.now()) });
    } catch (cause) {
      const error = gitError(repo, args, options.timeout, cause);
      if (!LOCK_MET.test(error.detail) || Date.now() + LOCK_RETRY_MS >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_MS));
    }
  }
}
