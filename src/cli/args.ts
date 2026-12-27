/**
 * Minimal argv parser: splits positionals from flags. Boolean flags never consume
 * the next token; every other `--flag` takes the following token as its value
 * unless written as `--flag=value`.
 */

const BOOLEAN_FLAGS = new Set(['json', 'wait', 'follow', 'help', 'emergency', 'force', 'webui', 'scan', 'replace', 'stdin', 'no-wait', 'backup-made']);

const VALUE_FLAGS = new Set([
  'body', 'timeout', 'limit', 'file', 'guild', 'category', 'repo', 'user', 'channel', 'values', 'fields', 'options',
  'repeat', 'interval', 'retired-at', 'filter', 'get', 'until', 'to',
]);

/** The flags no verb reads, in the order given. */
export function unknownFlags(flags: Record<string, string | boolean>): string[] {
  return Object.keys(flags).filter((name) => !BOOLEAN_FLAGS.has(name) && !VALUE_FLAGS.has(name));
}

export interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '-h') {
      flags.help = true;
      continue;
    }
    if (!tok.startsWith('--')) {
      positionals.push(tok);
      continue;
    }
    const eq = tok.indexOf('=');
    if (eq >= 0) {
      flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      continue;
    }
    const name = tok.slice(2);
    if (BOOLEAN_FLAGS.has(name)) {
      flags[name] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[name] = next;
      i++;
    } else {
      flags[name] = true;
    }
  }
  return { positionals, flags };
}

export function flagStr(flags: Record<string, string | boolean>, name: string): string | undefined {
  const v = flags[name];
  return typeof v === 'string' ? v : undefined;
}

export function flagInt(flags: Record<string, string | boolean>, name: string, fallback: number): number {
  const v = flagStr(flags, name);
  if (v === undefined) return fallback;
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
}
