import { execFileSync } from 'child_process';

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

/** The environment that hands git the token as a header for the repository's host only, so no command line or file holds it. */
function gitEnv(repo: GitRepo): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  if (!repo.githubToken) return env;
  return {
    ...env,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${new URL(repo.url).origin}/.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basicOf(repo.githubToken)}`,
  };
}

/** The text with the login of every address and the token in its three forms replaced by ***. */
export function withoutCredential(text: string, token: string | null | undefined): string {
  let out = text.replace(/\/\/[^/\s@]+@/g, '//***@');
  if (!token) return out;
  for (const form of [token, encodeURIComponent(token), basicOf(token)]) out = out.split(form).join('***');
  return out;
}

/** Runs one git command for the repository, without a shell. Throws RepoGitError. */
export function repoGit(repo: GitRepo, args: string[], options: { cwd?: string; timeout: number }): void {
  try {
    execFileSync('git', args, { cwd: options.cwd, timeout: options.timeout, stdio: 'pipe', env: gitEnv(repo) });
  } catch (error: any) {
    const stderr = String(error?.stderr ?? '').split(/\r?\n/).filter(line => line.trim() && !line.startsWith('Cloning into ')).join('\n');
    const said = error?.code === 'ETIMEDOUT'
      ? `no answer within ${options.timeout / 1000} s`
      : stderr || (typeof error?.status === 'number' ? `git ended with status ${error.status}` : String(error?.message ?? error));
    const detail = withoutCredential(said, repo.githubToken);
    throw new RepoGitError(`git ${args[0]} failed: ${detail}`, detail, typeof error?.status === 'number' ? error.status : null);
  }
}
