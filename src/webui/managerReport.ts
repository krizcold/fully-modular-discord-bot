// What the manager is told about this bot: the calls to the manager's hooks, the report of the bot's state on every change
// and every 60 s, and the parts BotManager.managerReport() works its answer out from.

import fs from 'fs';
import { request as httpRequest } from 'http';
import { request as httpsRequest } from 'https';
import { dataPath } from '../utils/dataRoot';
import { loadCredentials } from '../utils/envLoader';
import { IMAGE_CUSTOM_DIR, IMAGE_CUSTOM_SEED_DIR } from '../bot/internalSetup/utils/pathHelpers';
import { withoutCredential } from '../bot/internalSetup/utils/repoGit';
import type { DiscordState, LeftOut } from '../bot/internalSetup/fleet/discordState';
import type { BotManager } from './botManager';

export type ManagerReport = Pick<DiscordState, 'state' | 'detail'>;

const HOOK_TIMEOUT_MS = 5_000;
const LOOK_EVERY_MS = 1_000;
const REPORT_EVERY_MS = 60_000;
const DETAIL_MAX = 500;
const SILENT_MS = 30_000;
const ONLINE_AFTER_MS = 60_000;
const STAYS_ONLINE_MS = 60_000;

// ============================================================================
// THE MANAGER'S HOOKS
// ============================================================================

function hookOf(name: string): { url: URL; token: string } | null {
  const base = (process.env.BOT_MANAGER_INTERNAL_URL || '').trim();
  const botId = (process.env.BOT_ID || '').trim();
  const token = (process.env.BOT_MANAGER_UPDATE_TOKEN || '').trim();
  if (!base || !botId || !token) return null;
  try {
    return { url: new URL(`${base.replace(/\/$/, '')}/api/bots/${botId}/${name}`), token };
  } catch {
    return null;
  }
}

/** A POST to one of the manager's hooks: its status, or why no answer came within 5 s; null for a bot without a manager. */
export function postToManager(name: string, body?: object): Promise<{ status: number } | { error: string }> | null {
  const hook = hookOf(name);
  if (!hook) return null;
  const text = body ? JSON.stringify(body) : '';
  return new Promise(resolve => {
    const req = (hook.url.protocol === 'https:' ? httpsRequest : httpRequest)(
      hook.url,
      { method: 'POST', headers: { 'X-Bot-Token': hook.token, 'Content-Length': Buffer.byteLength(text), ...(body ? { 'Content-Type': 'application/json' } : {}) } },
      res => {
        clearTimeout(timer);
        res.resume();
        resolve({ status: res.statusCode || 0 });
      },
    );
    const timer = setTimeout(() => {
      resolve({ error: `no answer within ${HOOK_TIMEOUT_MS / 1000} s` });
      req.destroy();
    }, HOOK_TIMEOUT_MS);
    req.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve({ error: error.code ?? error.message });
    });
    req.end(text);
  });
}

// ============================================================================
// THE TEXT THAT LEAVES THE PROCESS
// ============================================================================

const SECRET_NAME = /TOKEN|SECRET|PASSW|CREDENTIAL|_KEY$/i;
const TOKEN_SHAPES = [
  /[\w-]{20,}\.[\w-]{6,}\.[\w-]{20,}/g,
  /\b(?:gh[pousr]_|github_pat_|sk_|rk_|whsec_)\w{10,}/g,
];

/** The values this process holds as secrets: the settings named as one, and the password of every address. */
function secretValues(): string[] {
  const found = new Set<string>();
  for (const [name, value] of [...Object.entries(process.env), ...Object.entries(loadCredentials({ quiet: true }))]) {
    if (typeof value !== 'string') continue;
    if (SECRET_NAME.test(name)) found.add(value.trim());
    for (const login of value.matchAll(/\/\/[^/\s:@]*:([^/\s@]+)@/g)) found.add(login[1]);
  }
  return [...found].filter(value => value.length >= 6);
}

/** A detail as it is sent: one line with no secret in it, 500 characters at most. */
export function detailToSend(detail: string): string {
  let text = detail;
  for (const secret of secretValues()) text = withoutCredential(text, secret);
  text = withoutCredential(text, null);
  for (const shape of TOKEN_SHAPES) text = text.replace(shape, '***');
  text = text.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  return text.length <= DETAIL_MAX ? text : `${text.slice(0, DETAIL_MAX - 3).replace(/[\ud800-\udbff]$/, '')}...`;
}

// ============================================================================
// THE PARTS OF THE REPORT
// ============================================================================

/** The states one bot process sent, read as the manager may be told them. Times are monotonic milliseconds. */
export class ChildStates {
  private last: { state: DiscordState; at: number } | null = null;
  private onlineSince: number | null = null;
  private onlinePassedOn = false;
  private lastOnline: DiscordState | null = null;
  /** When the starting state that follows an online one began. */
  private leftOnlineAt: number | null = null;

  note(state: DiscordState, now: number): void {
    const silent = this.last !== null && now - this.last.at > SILENT_MS;
    if (state.state === 'online') {
      if (this.onlineSince === null || silent) this.onlineSince = now;
      if (now - this.onlineSince >= ONLINE_AFTER_MS) this.onlinePassedOn = true;
      this.lastOnline = state;
      this.leftOnlineAt = null;
    } else {
      this.onlineSince = null;
      if (state.state !== 'starting' || silent) this.leftOnlineAt = null;
      else if (this.last?.state.state === 'online' && this.onlinePassedOn) this.leftOnlineAt = now;
    }
    this.last = { state, at: now };
  }

  read(now: number): DiscordState {
    if (!this.last) return { state: 'starting' };
    if (now - this.last.at > SILENT_MS) return { state: 'waiting', detail: 'the bot process does not answer' };
    const { state } = this.last;
    if (state.state === 'online') return this.onlinePassedOn ? state : { state: 'starting' };
    if (state.state === 'starting' && this.leftOnlineAt !== null && now - this.leftOnlineAt < STAYS_ONLINE_MS) return this.lastOnline!;
    return state;
  }
}

const STATES = new Set<unknown>(['starting', 'online', 'waiting', 'held']);
const names = (value: unknown): string[] => (Array.isArray(value) ? value.filter((name): name is string => typeof name === 'string') : []);

/** The body of a discord:state message, or null when it is not one. */
export function discordStateOf(data: any): DiscordState | null {
  if (!STATES.has(data?.state)) return null;
  return {
    state: data.state,
    ...(typeof data.detail === 'string' && data.detail ? { detail: data.detail } : {}),
    ...(data.leftOut ? { leftOut: { modules: names(data.leftOut.modules), partOf: names(data.leftOut.partOf), ...(data.leftOut.reasons ? { reasons: names(data.leftOut.reasons) } : {}) } } : {}),
  };
}

export function leftOutText(leftOut: LeftOut | undefined): string | null {
  const parts = [...(leftOut?.modules ?? []), ...(leftOut?.partOf ?? []).map(name => `part of ${name}`)];
  return parts.length > 0 ? [`Left out: ${parts.join(', ')}`, ...(leftOut?.reasons ?? [])].join('. ') : null;
}

/** What a cut rollback leaves beside an entry; start.sh leaves these names out too. */
const ROLLBACK_LEFT = /^\..*\.rollback-(new|old)$/;

/** Whether /app/custom holds a file the image's seed does not, outside bot/internalSetup, which start.sh never merges. */
function customAddsFile(rel = ''): boolean {
  for (const entry of fs.readdirSync(`${IMAGE_CUSTOM_DIR}${rel}`, { withFileTypes: true })) {
    if (ROLLBACK_LEFT.test(entry.name)) continue;
    const next = `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      if (next !== '/bot/internalSetup' && customAddsFile(next)) return true;
    } else if (entry.isFile() && !fs.existsSync(`${IMAGE_CUSTOM_SEED_DIR}${next}`)) {
      return true;
    }
  }
  return false;
}

/** The sentence about custom files that start.sh left out at this container's start; null when it left none out. */
export function customFilesText(): string | null {
  const marker = dataPath('build-safe-mode.json');
  if (!fs.existsSync(marker) || !fs.existsSync(IMAGE_CUSTOM_DIR)) return null;
  try {
    if (!customAddsFile()) return null;
  } catch (error) {
    return `Can't confirm whether custom files are left out: /app/custom cannot be read (${(error as NodeJS.ErrnoException).code ?? 'no error code'})`;
  }
  let reason: unknown;
  try {
    reason = JSON.parse(fs.readFileSync(marker, 'utf8')).reason;
  } catch { /* the marker is there; only its reason is lost */ }
  return `The custom files are not applied: ${typeof reason === 'string' && reason ? reason : 'the reason could not be read'}`;
}

/** The last line of a bot process's output, its warnings left out, that names an error, else the last line of its error output. */
export function lastErrorLine(output: string[]): string | null {
  const lines = output.filter(chunk => !/^(\[Standby\] )?\[WARN\] /.test(chunk)).flatMap(chunk => {
    const isError = chunk.startsWith('[ERROR] ');
    return (isError ? chunk.slice('[ERROR] '.length) : chunk).split(/\r?\n/).map(line => ({ line: line.trim(), isError }));
  }).filter(({ line }) => /\w/.test(line) && !/^at |^Node\.js v|^\[BotManager\]/.test(line));
  const named = lines.filter(({ line }) => /(Error|Exception)\b[^:]*: |\berror TS\d+: /.test(line));
  return (named.at(-1) ?? lines.filter(({ isError }) => isError).at(-1))?.line ?? null;
}

// ============================================================================
// THE SENDER
// ============================================================================

/** Sends the bot's state to the manager until the process exits; answers the function that stops it. */
export function startManagerReport(botManager: Pick<BotManager, 'managerReport' | 'isExiting'>): () => void {
  if (!hookOf('status')) return () => undefined;
  let sent: (ManagerReport & { at: number }) | null = null;
  let sending = false;
  const logged = new Set<string>();
  const logOnce = (key: string, line: string): void => {
    if (!logged.has(key)) console.warn(line);
    logged.add(key);
  };

  const look = async (): Promise<void> => {
    if (botManager.isExiting()) {
      clearInterval(timer);
      return;
    }
    if (sending) return;
    const { state, detail } = botManager.managerReport();
    if (sent && sent.state === state && sent.detail === detail && performance.now() - sent.at < REPORT_EVERY_MS) return;
    const report: ManagerReport = { state, ...(detail ? { detail: detailToSend(detail) } : {}) };
    sent = { state, detail, at: performance.now() };
    sending = true;
    try {
      const answer = await postToManager('status', report);
      if (!answer) return;
      if ('error' in answer) {
        logOnce('no answer', `[ManagerReport] The manager did not answer the report of the bot's state (${answer.error}); it is sent again every 60 s`);
        return;
      }
      logged.delete('no answer');
      if (answer.status < 200 || answer.status >= 300) {
        logOnce(String(answer.status), `[ManagerReport] The manager did not take the report of the bot's state (HTTP ${answer.status}); it is sent again every 60 s`);
      }
    } finally {
      sending = false;
    }
  };
  const run = (): void => {
    look().catch(error => logOnce('failed', `[ManagerReport] Could not report the bot's state to the manager: ${error instanceof Error ? error.message : String(error)}`));
  };
  const timer = setInterval(run, LOOK_EVERY_MS);
  timer.unref?.();
  run();
  return () => clearInterval(timer);
}
