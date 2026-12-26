import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// A git on the PATH that waits before it does the real git's work, so a test sees what the process does meanwhile. No
// network: each store address is a local repository, by the git configuration's insteadOf.

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'slowGit.cjs');

export interface GitCall {
  what: 'start' | 'end';
  verb: string;
  args: string[];
  pid: number;
  at: number;
  header: string | null;
}

export class SlowGit {
  private readonly real: string;
  private readonly plan: string;
  private readonly log: string;
  private readonly config: string;
  private readonly saved: Record<string, string | undefined>;

  constructor(private readonly root: string) {
    this.real = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim();
    this.plan = path.join(root, 'plan.json');
    this.log = path.join(root, 'log.jsonl');
    this.config = path.join(root, 'gitconfig');
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(this.config, '');
    this.saved = { PATH: process.env.PATH, NODE_OPTIONS: process.env.NODE_OPTIONS, SMDB_SLOW_GIT: undefined, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };
    if (process.platform === 'win32') {
      fs.copyFileSync(process.execPath, path.join(bin, 'git.exe'));
      process.env.NODE_OPTIONS = `--require "${SCRIPT.replace(/\\/g, '/')}"`;
    } else {
      fs.writeFileSync(path.join(bin, 'git'), `#!${process.execPath}\nrequire(${JSON.stringify(SCRIPT)});\n`, { mode: 0o755 });
    }
    process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
    process.env.SMDB_SLOW_GIT = this.plan;
    // GitHub's runners trust every folder's owner in the system configuration.
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    process.env.GIT_CONFIG_GLOBAL = this.config;
    this.delay({});
  }

  /** How long each git command waits before it does its work, by its first word; it applies to a git that starts from now on. */
  delay(delayMs: Record<string, number>): void {
    fs.writeFileSync(this.plan, JSON.stringify({ real: this.real, log: this.log, delayMs }));
  }

  /** A new local repository that answers at the address. */
  repo(url: string): LocalRepo {
    const dir = path.join(this.root, `origin-${fs.readdirSync(this.root).length}`);
    fs.mkdirSync(dir);
    fs.appendFileSync(this.config, `[url "file:///${dir.replace(/\\/g, '/').replace(/^\//, '')}"]\n\tinsteadOf = ${url}\n`);
    return new LocalRepo((...args) => this.run(dir, ...args), dir);
  }

  /** The real git, at once and not logged. */
  run(cwd: string, ...args: string[]): string {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.NODE_OPTIONS;
    return execFileSync(this.real, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe', encoding: 'utf8', env }).trim();
  }

  calls(verb?: string, what: GitCall['what'] = 'start'): GitCall[] {
    if (!fs.existsSync(this.log)) return [];
    const all = fs.readFileSync(this.log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as GitCall);
    return all.filter(call => call.what === what && (verb === undefined || call.verb === verb));
  }

  forget(): void {
    fs.rmSync(this.log, { force: true });
  }

  restore(): void {
    for (const [key, value] of Object.entries(this.saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}

export class LocalRepo {
  constructor(private readonly git: (...args: string[]) => string, readonly dir: string) {
    this.git('init', '-q');
    this.git('checkout', '-q', '-b', 'main');
  }

  /** Commits these modules as the branch's whole content; answers the commit. */
  commit(modules: Record<string, string>, branch = 'main'): string {
    if (branch !== 'main') this.git('checkout', '-q', '-B', branch);
    fs.rmSync(path.join(this.dir, 'Modules'), { recursive: true, force: true });
    for (const [name, version] of Object.entries(modules)) {
      const dir = path.join(this.dir, 'Modules', name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'module.json'), JSON.stringify({ name, version, displayName: name, description: 'a module', author: 't', category: 'misc' }));
      fs.writeFileSync(path.join(dir, 'index.ts'), `export const version = '${version}';\n`);
    }
    this.git('add', '-A');
    this.git('commit', '-q', '-m', 'modules');
    const commit = this.git('rev-parse', 'HEAD');
    if (branch !== 'main') this.git('checkout', '-q', 'main');
    return commit;
  }
}
