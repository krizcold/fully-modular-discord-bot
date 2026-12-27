/**
 * smdb verb registry. Each verb maps 1:1 onto an existing bot web-panel route; the
 * CLI holds no business logic. Uncurated or future routes are reachable via `api`.
 * The exceptions are `bundle`, which calls the same dataInterchange primitives as
 * src/tools/dataBundle.ts so export/import round-trips run from one entry point, and
 * `data provision` and `data change-schema`, which open their own connection to DATA_BACKEND_URL.
 */

import * as path from 'path';
import type { Readable, Writable } from 'stream';
import { Client, CliResponse, MIN_REQUEST_MS, RequestTimeoutError, StreamCutError, UnreachableError } from './client';
import { emit, envelope, printJson, fail, table, jsonMode, EXIT_OK, EXIT_ERR, EXIT_TIMEOUT, EXIT_USAGE } from './output';
import { flagStr, flagInt } from './args';
import { waitForEvent, pollUntil } from './waiter';
import { DATA_ROOT } from '../utils/dataRoot';
import { bundleRefusal, importBundle, readBundle, writeBundle } from '../bot/internalSetup/utils/dataInterchange';
import { FolderSyncError, setDiskRole } from '../bot/internalSetup/utils/folderChain';
import { restoreNoAnswerEnding } from '../bot/internalSetup/utils/dataManager';
import { changeSchema, provisionEmptyStore } from '../bot/internalSetup/utils/storeProvision';
import { loadCredentials } from '../utils/envLoader';

export interface CliIo {
  stdin: Readable;
  stdout: Writable;
}

interface Ctx {
  client: Client;
  args: string[];
  flags: Record<string, string | boolean>;
  io: CliIo;
}

const DEFAULT_WAIT_MS = 120_000;
const RESTORE_LIST_MS = 10_000;
/** The route answers a restore by its plan's deadline, 90 s after the plan starts; 10 s cover the rest. */
const RESTORE_POST_MS = 100_000;

/** A restore's ok lines on stdout, then its warning on stderr. */
function printRestored(guildId: string, b: unknown): void {
  const answer = b as {
    success?: unknown; retiredAt?: unknown; reason?: unknown; copied?: unknown; keptUntil?: unknown; warning?: unknown;
    replaced?: { retiredAt?: unknown; moved?: unknown; reason?: unknown } | null;
  };
  if (answer?.success !== true || typeof answer.retiredAt !== 'number') return;
  const x = answer.retiredAt;
  const iso = (ms: number) => new Date(ms).toISOString();
  const kept = typeof answer.keptUntil === 'number' ? answer.keptUntil : null;
  const copied = typeof answer.copied === 'number' ? `; ${answer.copied} row(s) copied` : '';
  const until = kept === null ? '' : `; entry ${x} stays in the graveyard until ${iso(kept)}`;
  process.stdout.write(`restored server ${guildId} from the entry deleted at ${iso(x)} (retiredAt ${x}, reason ${String(answer.reason ?? '')})${copied}${until}\n`);
  const replaced = answer.replaced;
  if (replaced === null) {
    process.stdout.write('the server had no data, so nothing was moved to the graveyard\n');
  } else if (replaced && typeof replaced.retiredAt === 'number') {
    const r = replaced.retiredAt;
    const reason = typeof replaced.reason === 'string' ? `reason ${replaced.reason}` : 'listed with an empty reason: its note could not be written; see the bot log';
    const rows = typeof replaced.moved === 'number' ? `, ${replaced.moved} row(s)` : '';
    process.stdout.write(`the data it replaced is entry ${r} (deleted at ${iso(r)}, ${reason}${rows}); to put it back, run: smdb graveyard restore ${guildId} ${r} --replace\n`);
  }
  if (kept !== null) {
    process.stdout.write(`A module that kept this server's data in memory from before the restore may save it again over the restored data; until ${iso(kept)}, run: smdb graveyard restore ${guildId} ${x} --replace to put the restored version back (what the module saved moves to a new entry).\n`);
  }
  if (typeof answer.warning === 'string') process.stderr.write(`smdb: warning: ${answer.warning}\n`);
}

function need(ctx: Ctx, idx: number, label: string): string {
  const v = ctx.args[idx];
  if (!v) fail(`missing argument: ${label}`, EXIT_USAGE);
  return v as string;
}

function timeoutMs(ctx: Ctx, fallback: number): number {
  const secs = flagInt(ctx.flags, 'timeout', 0);
  return secs > 0 ? secs * 1000 : fallback;
}

/** The most a body read with --stdin may hold. */
export const STDIN_BODY_MAX = 64 * 1024;

/** All of stdin as text, refused past `max` bytes. */
export function readStdinText(stream: Readable, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    stream.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      size += buf.length;
      if (size > max) {
        stream.removeAllListeners('data');
        stream.pause();
        reject(new Error(`the body on stdin is larger than ${Math.round(max / 1024)} KiB`));
        return;
      }
      chunks.push(buf);
    });
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

/** The request body: `--body '<json>'`, or with `--stdin` one JSON body read from stdin, which keeps it out of argv. */
async function parseBody(ctx: Ctx, required: boolean): Promise<unknown> {
  const raw = flagStr(ctx.flags, 'body');
  if (ctx.flags.stdin === true) {
    if (raw !== undefined) fail('give the body with --body or with --stdin, not both', EXIT_USAGE);
    let text: string;
    try {
      text = await readStdinText(ctx.io.stdin, STDIN_BODY_MAX);
    } catch (error) {
      return fail(`--stdin: ${error instanceof Error ? error.message : String(error)}`, EXIT_USAGE);
    }
    if (text.trim() === '') return fail('--stdin: no body came on stdin', EXIT_USAGE);
    try {
      return JSON.parse(text);
    } catch {
      return fail('--stdin: the body must be valid JSON', EXIT_USAGE);
    }
  }
  if (raw === undefined) {
    if (required) fail('--body <json> or --stdin is required', EXIT_USAGE);
    return undefined;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return fail('--body must be valid JSON', EXIT_USAGE);
  }
}

const READ_MS = 30_000;
const WRITE_MS = 60_000;
/** A repository add or refresh runs git steps of up to 45 s each in the bot. */
const REPO_GIT_MS = 150_000;
/** An archive's first byte waits for the bot to check every file of the snapshot. */
const ARCHIVE_IDLE_MS = 10 * 60_000;

/** One request printed as the envelope; no whole answer is status null, a passed limit exits with the timeout code. */
async function enveloped(ctx: Ctx, method: string, path: string, fallbackMs: number, body?: unknown): Promise<void> {
  let res: CliResponse;
  try {
    res = await ctx.client.request(method, path, { body, timeoutMs: timeoutMs(ctx, fallbackMs) });
  } catch (error) {
    return noAnswer(error);
  }
  envelope(res);
}

function noAnswer(error: unknown): never {
  if (error instanceof UnreachableError) return fail(error.message, EXIT_ERR);
  const why = `no whole answer came (${error instanceof Error ? error.message : String(error)}); can't confirm what the bot did`;
  return envelope(null, { why, code: error instanceof RequestTimeoutError ? EXIT_TIMEOUT : EXIT_ERR });
}

function parseJsonFlag(ctx: Ctx, name: string): unknown {
  const raw = flagStr(ctx.flags, name);
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return fail(`--${name} must be valid JSON`, EXIT_USAGE);
  }
}

/** Common panel context flags shared by execute/button/dropdown/modal. */
function panelContext(ctx: Ctx): Record<string, unknown> {
  const c: Record<string, unknown> = { userId: flagStr(ctx.flags, 'user') || 'web-ui-owner' };
  const guild = flagStr(ctx.flags, 'guild');
  const channel = flagStr(ctx.flags, 'channel');
  if (guild) c.guildId = guild;
  if (channel) c.channelId = channel;
  return c;
}

async function simple(ctx: Ctx, method: string, path: string, body?: unknown, human?: (b: unknown) => void): Promise<void> {
  const res = await ctx.client.request(method, path, { body });
  emit(res, ctx.flags, human);
}

interface InstalledAnswer {
  modules?: Array<Record<string, unknown>>;
  moduleFailures?: Array<{ module: string; version: string; machine: string; error: string; waiting?: boolean }>;
  moduleFailuresUnread?: string;
}

/** The installed table, then each machine where a module failed to load or is not loaded yet, as the App Store list names them. */
function installedHuman(b: unknown): void {
  const answer = b as InstalledAnswer;
  const rows = (answer.modules || []).map(m => ({ ...m, loaded: typeof m.loaded === 'boolean' ? m.loaded : "can't confirm" }));
  table(rows, ['name', 'version', 'loaded']);
  if (typeof answer.moduleFailuresUnread === 'string') {
    process.stdout.write(`Can't read which machines failed to load a module (${answer.moduleFailuresUnread}).\n`);
  }
  for (const f of answer.moduleFailures || []) {
    const how = f.waiting ? `is not loaded on ${f.machine} yet` : `failed to load on ${f.machine}`;
    process.stdout.write(`${f.module} ${f.version} ${how}${f.error ? `: ${f.error}` : ''}\n`);
  }
}

interface BackupsAnswer {
  snapshots?: Record<string, unknown>[];
  alerts?: Record<string, { text?: unknown } | undefined>;
  restore?: { line?: unknown } | null;
  notes?: unknown[];
}

/** The backups table, then the standing alerts, the restore's line and the notes, as the backups section shows them. */
function backupsHuman(b: unknown): void {
  const answer = (b || {}) as BackupsAnswer;
  table(answer.snapshots || [], ['name', 'kind', 'takenAt', 'files', 'bytes', 'test']);
  const lines: unknown[] = [
    ...['snapshot-failed', 'test-failed'].map(key => answer.alerts?.[key]?.text),
    answer.restore?.line,
    ...(answer.notes || []),
  ];
  for (const line of lines) if (typeof line === 'string' && line !== '') process.stdout.write(`${line}\n`);
}

/** Query-string builder that only emits present keys. */
function qs(pairs: Record<string, string | undefined>): string {
  const parts = Object.entries(pairs).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${encodeURIComponent(v as string)}`);
  return parts.length ? '?' + parts.join('&') : '';
}

/** A fleet state the child could not answer is a failure. */
export function asFleetStateFailure(res: CliResponse): CliResponse {
  const b = res.body as { reachable?: unknown } | null;
  if (b && typeof b === 'object' && b.reachable === false) return { ...res, body: { ...b, success: false } };
  return res;
}

type Handler = (ctx: Ctx) => Promise<void>;

const HANDLERS: Record<string, Handler> = {
  // --- control (mounted at /api/bot) ---
  status: (c) => simple(c, 'GET', '/api/bot/status'),
  start: (c) => simple(c, 'POST', '/api/bot/start'),
  restart: (c) => simple(c, 'POST', '/api/bot/restart'),
  shutdown: (c) => simple(c, 'POST', '/api/bot/shutdown', { emergency: Boolean(c.flags.emergency) }),
  'restart-server': (c) => simple(c, 'POST', '/api/bot/restart-server'),
  'logs': (c) => {
    if (c.flags.follow) return streamWsLogs(c);
    const base = c.flags.webui ? '/api/bot/logs/webui' : '/api/bot/logs';
    return simple(c, 'GET', `${base}?limit=${flagInt(c.flags, 'limit', 100)}`);
  },
  'logs clear': (c) => simple(c, 'POST', '/api/bot/logs/clear'),

  // --- setup ---
  'setup status': (c) => simple(c, 'GET', '/api/setup/status'),
  'credentials set': async (c) => simple(c, 'POST', '/api/setup/credentials', await parseBody(c, true)),
  'deployment-mode': (c) => simple(c, 'GET', '/api/setup/deployment-mode'),

  // --- config + data (mounted at /api/config) ---
  'config list': (c) => simple(c, 'GET', `/api/config/list${qs({ guildId: flagStr(c.flags, 'guild') })}`),
  'config get': (c) => simple(c, 'GET', `/api/config/get${qs({ file: flagStr(c.flags, 'file'), guildId: flagStr(c.flags, 'guild') })}`),
  'config update': async (c) => simple(c, 'POST', '/api/config/update', await parseBody(c, true)),
  'config backups': (c) => simple(c, 'GET', `/api/config/backups${qs({ file: flagStr(c.flags, 'file'), guildId: flagStr(c.flags, 'guild'), category: flagStr(c.flags, 'category') })}`),
  'config restore': async (c) => simple(c, 'POST', '/api/config/restore', await parseBody(c, true)),
  'data get': (c) => simple(c, 'GET', `/api/config/data/get${qs({ file: need(c, 0, 'file'), guildId: flagStr(c.flags, 'guild') })}`),
  'data migrate': (c) => dataMigrate(c),
  'data provision': (c) => dataProvision(c),
  'data change-schema': (c) => dataChangeSchema(c),
  'data update': async (c) => simple(c, 'POST', '/api/config/data/update', await parseBody(c, true)),

  // --- appstore ---
  'appstore bundle': (c) => simple(c, 'GET', '/api/appstore/bundle'),
  'appstore repos': (c) => simple(c, 'GET', '/api/appstore/repos'),
  'appstore modules': (c) => simple(c, 'GET', '/api/appstore/modules'),
  'appstore module': (c) => simple(c, 'GET', `/api/appstore/modules/${encodeURIComponent(need(c, 0, 'name'))}`),
  'appstore installed': (c) => simple(c, 'GET', '/api/appstore/installed', undefined, installedHuman),
  'appstore queue': (c) => simple(c, 'GET', '/api/appstore/install-queue'),
  'appstore install': (c) => {
    const name = need(c, 0, 'name');
    const repoId = flagStr(c.flags, 'repo');
    if (!repoId) fail('--repo <id> is required', EXIT_USAGE);
    const path = `/api/appstore/modules/${encodeURIComponent(name)}/install`;
    return installLifecycle(c, name, () => c.client.request('POST', path, { body: { repoId } }));
  },
  'appstore uninstall': (c) => {
    const name = need(c, 0, 'name');
    const path = `/api/appstore/modules/${encodeURIComponent(name)}`;
    return installLifecycle(c, name, () => c.client.request('DELETE', path));
  },
  'appstore repo-add': async (c) => enveloped(c, 'POST', '/api/appstore/repos', REPO_GIT_MS, await parseBody(c, true)),
  'appstore repo-set': async (c) => {
    const id = need(c, 0, 'repoId');
    return enveloped(c, 'PUT', `/api/appstore/repos/${encodeURIComponent(id)}`, WRITE_MS, await parseBody(c, true));
  },
  'appstore repo-remove': (c) => enveloped(c, 'DELETE', `/api/appstore/repos/${encodeURIComponent(need(c, 0, 'repoId'))}`, WRITE_MS),
  'appstore repo-refresh': (c) => enveloped(c, 'POST', `/api/appstore/repos/${encodeURIComponent(need(c, 0, 'repoId'))}/refresh`, REPO_GIT_MS),
  'appstore credentials': (c) => enveloped(c, 'GET', '/api/appstore/credentials', READ_MS),
  'appstore credentials-set': async (c) => {
    const name = need(c, 0, 'module');
    return enveloped(c, 'PATCH', `/api/appstore/credentials/${encodeURIComponent(name)}`, WRITE_MS, await parseBody(c, true));
  },
  'appstore credentials-clear': (c) => enveloped(c, 'DELETE', `/api/appstore/credentials/${encodeURIComponent(need(c, 0, 'module'))}`, WRITE_MS),
  'premium tiers': (c) => simple(c, 'GET', '/api/appstore/premium/tiers'),

  // --- files that hold keys ---
  'keyfiles list': (c) => enveloped(c, 'GET', '/api/keyfiles', READ_MS),
  'keyfiles get': (c) => enveloped(c, 'GET', `/api/keyfiles/file${qs({ path: need(c, 0, 'path') })}`, READ_MS),
  'keyfiles put': async (c) => enveloped(c, 'PUT', '/api/keyfiles/file', WRITE_MS, await parseBody(c, true)),

  // --- panels (headless interaction surface) ---
  'panels list': (c) => {
    const guildId = flagStr(c.flags, 'guild');
    return simple(c, 'GET', guildId ? `/api/panels/list?guildId=${encodeURIComponent(guildId)}` : '/api/panels/list');
  },
  'panels exec': (c) => simple(c, 'POST', '/api/panels/execute', { panelId: need(c, 0, 'panelId'), ...panelContext(c) }),
  'panels press': (c) =>
    simple(c, 'POST', '/api/panels/button', { panelId: need(c, 0, 'panelId'), buttonId: need(c, 1, 'buttonId'), ...panelContext(c) }),
  'panels select': (c) =>
    simple(c, 'POST', '/api/panels/dropdown', {
      panelId: need(c, 0, 'panelId'),
      dropdownId: need(c, 1, 'dropdownId'),
      values: (flagStr(c.flags, 'values') || '').split(',').filter(Boolean),
      ...panelContext(c),
    }),
  'panels modal': (c) =>
    simple(c, 'POST', '/api/panels/modal', {
      panelId: need(c, 0, 'panelId'),
      modalId: need(c, 1, 'modalId'),
      fields: parseJsonFlag(c, 'fields') || {},
      ...panelContext(c),
    }),

  // --- command invocation (console-exclusive synthetic dispatch) ---
  'cmd invoke': (c) => cmdInvoke(c),

  // --- devmodules ---
  'devmodules list': (c) => simple(c, 'GET', '/api/devmodules/list'),
  'devmodules reload': (c) => simple(c, 'POST', `/api/devmodules/${encodeURIComponent(need(c, 0, 'name'))}/reload`),
  'devmodules reload-all': (c) => simple(c, 'POST', '/api/devmodules/reload-all'),

  // --- update ---
  'update status': (c) => simple(c, 'GET', '/api/update/status'),
  'update check': (c) => simple(c, 'POST', '/api/update/check'),
  'update trigger': (c) => simple(c, 'POST', '/api/update/trigger'),
  'update check-all': (c) => simple(c, 'POST', '/api/update/check-all'),
  'update module': (c) => simple(c, 'POST', `/api/update/modules/${encodeURIComponent(need(c, 0, 'name'))}`),
  'update all-modules': (c) => simple(c, 'POST', '/api/update/modules'),
  'update loaded-modules': (c) => simple(c, 'GET', '/api/update/loaded-modules'),
  'update backups': (c) => simple(c, 'GET', '/api/update/backups'),

  // --- usage ---
  'usage global': (c) => simple(c, 'GET', '/api/usage/global'),
  'usage guilds': (c) => simple(c, 'GET', '/api/usage/guilds'),
  'usage guild': (c) => simple(c, 'GET', `/api/usage/guild/${encodeURIComponent(need(c, 0, 'guildId'))}`),

  // --- fleet ---
  'fleet state': async (c) => {
    const res = await c.client.request('GET', '/api/fleet/state', {});
    emit(asFleetStateFailure(res), c.flags);
  },

  // --- data bundle round-trip (local disk, same primitives as tools/dataBundle) ---
  'bundle export': (c) => bundleExport(c),
  'bundle import': (c) => bundleImport(c),

  // --- graveyard (retired guild namespaces, spec 4.4) ---
  'graveyard list': (c) =>
    simple(c, 'GET', '/api/data/graveyard', undefined, (b) =>
      table(((b as { entries?: Record<string, unknown>[] }).entries) || [], ['guildId', 'retiredAt', 'reason', 'rows', 'backend']),
    ),
  'graveyard restore': async (c) => {
    const guildId = need(c, 0, 'guildId');
    if (!/^\d+$/.test(guildId)) fail('Invalid guild ID format', EXIT_USAGE);
    const raw = flagStr(c.flags, 'retired-at') ?? c.args[1];
    const body: Record<string, unknown> = { guildId };
    let retiredAt: number | undefined;
    if (raw !== undefined) {
      retiredAt = /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isSafeInteger(retiredAt)) fail('retiredAt must be a whole number of milliseconds', EXIT_USAGE);
      body.retiredAt = retiredAt;
    }
    if (c.flags.replace !== undefined && c.flags.replace !== true) fail('replace must be true or false', EXIT_USAGE);
    const replace = c.flags.replace === true;
    if (replace) body.replace = true;
    // N, the guild's newest entry before the request: the cut answer names what a replace would add after it.
    let n: number | undefined;
    let namesWayOut = false;
    try {
      const list = await c.client.request('GET', `/api/data/graveyard${qs({ guildId })}`, { timeoutMs: RESTORE_LIST_MS });
      const listed = list.body as { success?: unknown; entries?: Array<{ guildId?: unknown; retiredAt?: unknown }>; error?: unknown; code?: unknown } | null;
      if (!list.ok || listed?.success !== true || !Array.isArray(listed.entries)) {
        namesWayOut = ['no-token', 'no-store', 'tie', 'version'].includes(String(listed?.code));
        throw new Error(typeof listed?.error === 'string' ? listed.error : `HTTP ${list.status}`);
      }
      for (const entry of listed.entries) {
        if (entry.guildId === guildId && typeof entry.retiredAt === 'number' && (n === undefined || entry.retiredAt > n)) n = entry.retiredAt;
      }
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      fail(namesWayOut ? `Nothing was restored. ${cause}` : `the graveyard list could not be read (${cause}); nothing was restored; try again in a moment`, EXIT_ERR);
    }
    let res: CliResponse;
    try {
      res = await c.client.request('POST', '/api/data/graveyard/restore', { body, timeoutMs: RESTORE_POST_MS });
    } catch {
      // No whole answer: the restore may have run.
      fail(`can't confirm whether server ${guildId} was restored: the web UI did not answer. ${restoreNoAnswerEnding(guildId, retiredAt ?? n, n, replace)}`, EXIT_ERR);
    }
    emit(res, c.flags, (b) => printRestored(guildId, b));
  },

  // --- the bot's own JSON backups (NB8) ---
  'backups list': (c) => simple(c, 'GET', '/api/backups', undefined, backupsHuman),
  'backups restore': (c) => backupsRestore(c),
  'backups export': (c) => backupsExport(c),
  'backups restore-file': (c) => backupsRestoreFile(c),
  'backups settings': async (c) => simple(c, 'PUT', '/api/backups/settings', await parseBody(c, true)),

  // --- misc + cross-cutting ---
  health: (c) => simple(c, 'GET', '/api/health'),
  api: async (c) => {
    const method = need(c, 0, 'METHOD').toUpperCase();
    const p = need(c, 1, 'path');
    const res: CliResponse = await c.client.request(method, p, { body: await parseBody(c, false) });
    emit(res, c.flags);
  },
  events: async (c) => {
    const filter = flagStr(c.flags, 'filter');
    const tmo = timeoutMs(c, 0);
    const conn = c.client.openWs(
      (msg) => {
        if (filter && !msg.type.startsWith(filter)) return;
        process.stdout.write(`${JSON.stringify(msg)}\n`);
      },
      undefined,
      (error) => fail(error.message, EXIT_ERR),
    );
    if (tmo > 0) setTimeout(() => { conn.close(); process.exit(EXIT_OK); }, tmo);
  },
  wait: async (c) => {
    const p = flagStr(c.flags, 'get');
    const expr = flagStr(c.flags, 'until');
    if (!p || !expr) fail('wait requires --get <path> and --until <expr>', EXIT_USAGE);
    const result = await pollUntil(c.client, {
      path: p as string,
      expr: expr as string,
      intervalMs: flagInt(c.flags, 'interval', 1000),
      timeoutMs: timeoutMs(c, 60_000),
    });
    printJson(result.body);
    process.exit(result.ok ? EXIT_OK : EXIT_TIMEOUT);
  },
};

/** Install/uninstall: fire-and-report, or block on the appstore queue completion event. */
async function installLifecycle(ctx: Ctx, moduleName: string, trigger: () => Promise<CliResponse>): Promise<void> {
  if (!ctx.flags.wait) {
    const res = await trigger();
    emit(res, ctx.flags);
  }
  try {
    const outcome = await waitForEvent(
      ctx.client,
      {
        successTypes: ['appstore:install:completed', 'appstore:uninstall:completed'],
        failTypes: ['appstore:install:failed', 'appstore:uninstall:failed', 'appstore:install:cancelled', 'appstore:uninstall:cancelled'],
        matchName: moduleName,
        timeoutMs: timeoutMs(ctx, DEFAULT_WAIT_MS),
      },
      async () => {
        const res = await trigger();
        const b = res.body as { success?: boolean; error?: string } | null;
        if (!res.ok || (b && b.success === false)) throw new Error(b?.error || `HTTP ${res.status}`);
      },
    );
    if (jsonMode(ctx.flags)) printJson({ success: outcome.ok, event: outcome.event });
    else process.stdout.write(`${outcome.event.type}\n`);
    process.exit(outcome.ok ? EXIT_OK : EXIT_ERR);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err), EXIT_ERR);
  }
}

/** Live bot logs via the /ws bot:log channel. */
function streamWsLogs(ctx: Ctx): Promise<void> {
  return new Promise(() => {
    ctx.client.openWs(
      (msg) => {
        if (msg.type !== 'bot:log') return;
        const d = msg.data as { line?: string };
        process.stdout.write(`${d.line ?? JSON.stringify(msg.data)}\n`);
      },
      undefined,
      (error) => fail(error.message, EXIT_ERR),
    );
  });
}

/** POST /api/commands/invoke, with optional client-side repeat loop for kill drills. */
async function cmdInvoke(ctx: Ctx): Promise<void> {
  const command = need(ctx, 0, 'command');
  const body = {
    command,
    guildId: flagStr(ctx.flags, 'guild'),
    channelId: flagStr(ctx.flags, 'channel'),
    userId: flagStr(ctx.flags, 'user'),
    options: parseJsonFlag(ctx, 'options') || {},
    force: Boolean(ctx.flags.force),
  };
  const repeatRaw = flagStr(ctx.flags, 'repeat');
  const repeat = repeatRaw === 'forever' ? Infinity : flagInt(ctx.flags, 'repeat', 1);
  const intervalMs = flagInt(ctx.flags, 'interval', 0);

  if (repeat <= 1 && repeatRaw !== 'forever') {
    return simple(ctx, 'POST', '/api/commands/invoke', body);
  }
  const counts = { ok: 0, failed: 0, unconfirmed: 0 };
  for (let i = 0; i < repeat; i++) {
    try {
      const res = await ctx.client.request('POST', '/api/commands/invoke', { body });
      counts[classifyInvokeAnswer(res.status, res.body)]++;
    } catch (error) {
      counts[classifyInvokeError(error)]++;
    }
    if (intervalMs > 0 && i < repeat - 1) await new Promise((r) => setTimeout(r, intervalMs));
  }
  printJson({ command, repeated: counts.ok + counts.failed + counts.unconfirmed, ...counts });
  process.exit(counts.failed > 0 || counts.unconfirmed > 0 ? EXIT_ERR : EXIT_OK);
}

/** NB15 decision 19 and the oracle's rule: the codes that prove nothing ran. */
export const DEFINITE_CODES = ['not-taken', 'no-holder', 'backend-unavailable', 'invalid', 'not-allowed', 'member-panel-off', 'not-ready', 'insecure-transport', 'not-held'];
const UNKNOWN_TRUTHS = ['pending', 'held', 'unavailable'];

/**
 * One invoke answer: 'ok' for a 2xx without success false; 'failed' only for an answer that proves the outcome;
 * 'unconfirmed' for everything else.
 */
export function classifyInvokeAnswer(status: number, body: unknown): 'ok' | 'failed' | 'unconfirmed' {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (status >= 200 && status < 300 && b.success !== false) return 'ok';
  if (b.code === 'no-answer' || b.noAnswer !== undefined || b.pending === true) return 'unconfirmed';
  if (typeof b.truth === 'string' && UNKNOWN_TRUTHS.includes(b.truth)) return 'unconfirmed';
  if (b.ran === false) return 'failed';
  if (typeof b.code === 'string' && DEFINITE_CODES.includes(b.code)) return 'failed';
  if (b.ran === true) return typeof b.truth === 'string' ? 'failed' : 'unconfirmed';
  if (status === 400 || status === 413 || status === 429) return 'failed';
  return 'unconfirmed';
}

/** A request that threw: no listener at the socket (no file, or refused) proves nothing ran; any other throw does not. */
export function classifyInvokeError(error: unknown): 'failed' | 'unconfirmed' {
  const code = (error as { code?: unknown })?.code;
  return code === 'ECONNREFUSED' || code === 'ENOENT' ? 'failed' : 'unconfirmed';
}

async function bundleExport(ctx: Ctx): Promise<void> {
  const guildId = need(ctx, 0, 'guildId');
  const file = need(ctx, 1, 'file');
  const panel = await ctx.client.panelAnswers();
  const refusal = bundleRefusal(guildId, panel.bot, panel.migration, panel.restoring);
  if (refusal) fail(`bundle export refused: ${refusal}`, EXIT_ERR);
  let summary;
  try {
    summary = await writeBundle(guildId, file);
  } catch (error) {
    fail(`bundle export failed, nothing written to ${file}: ${error instanceof Error ? error.message : String(error)}`, EXIT_ERR);
  }
  printJson({ guildId, file, source: path.join(DATA_ROOT, guildId), ...summary });
  process.exit(EXIT_OK);
}

async function bundleImport(ctx: Ctx): Promise<void> {
  const file = need(ctx, 0, 'file');
  let guildId: string;
  const gen = readBundle(file);
  try {
    const first = await gen.next();
    if (first.done) fail('bundle is empty; nothing to import', EXIT_ERR);
    guildId = (first.value as { guildId: string }).guildId;
  } catch (error) {
    fail(`bundle import refused: ${error instanceof Error ? error.message : String(error)}`, EXIT_ERR);
  } finally {
    await gen.return(undefined);
  }
  const panel = await ctx.client.panelAnswers();
  const refusal = bundleRefusal(guildId!, panel.bot, panel.migration, panel.restoring);
  if (refusal) fail(`bundle import refused: ${refusal}`, EXIT_ERR);
  setDiskRole('a data bundle import');
  let result;
  try {
    result = await importBundle(file);
  } catch (error) {
    if (error instanceof FolderSyncError) {
      if (jsonMode(ctx.flags)) printJson({ success: false, error: `bundle import can't be confirmed: ${error.message}`, ...(error.replaced ? { replaced: error.replaced } : {}) });
      fail(`bundle import can't be confirmed: ${error.message}`, EXIT_ERR);
    }
    fail(`bundle import failed: ${error instanceof Error ? error.message : String(error)}`, EXIT_ERR);
  }
  printJson(result);
  process.exit(EXIT_OK);
}

type MigrateClient = Pick<Client, 'request'>;

const MIGRATE_STATUS_CMD = 'smdb api GET /api/data/migrate';
const MIGRATE_REQUEST_MS = 30_000;

async function migrateBotRuns(client: MigrateClient): Promise<'yes' | 'no' | 'unknown'> {
  try {
    const res = await client.request('GET', '/api/bot/status', { timeoutMs: 5000 });
    const running = res.status === 200 && res.body && typeof res.body === 'object' ? (res.body as { status?: { running?: unknown } }).status?.running : undefined;
    return running === true ? 'yes' : running === false ? 'no' : 'unknown';
  } catch {
    return 'unknown';
  }
}

export function migrateNextStep(bot: 'yes' | 'no' | 'unknown'): string {
  if (bot === 'no') return 'the bot is stopped: start it (smdb start)';
  if (bot === 'yes') return 'the bot runs; restart it if it runs in maintenance';
  return "can't confirm whether the bot runs: start the bot if it is stopped (smdb start)";
}

/**
 * `data migrate --to postgres|file`: asks the panel to migrate to DATA_BACKEND_URL (no URL is sent) and follows the
 * job the answer names until it ends. Exits 0 only when the migration is done.
 */
export async function runMigrate(client: MigrateClient, to: 'postgres' | 'file', opts: { intervalMs: number; timeoutMs: number }): Promise<{ code: number; message: string; body?: unknown }> {
  const cantConfirmStart = `can't confirm whether the migration started; check with: ${MIGRATE_STATUS_CMD}`;
  let posted: CliResponse;
  try {
    posted = await client.request('POST', '/api/data/migrate', { body: { to }, timeoutMs: MIGRATE_REQUEST_MS });
  } catch (error) {
    return { code: EXIT_ERR, message: `${cantConfirmStart} (${error instanceof Error ? error.message : String(error)})` };
  }
  if (posted.status >= 500 && !(posted.body && typeof posted.body === 'object' && (posted.body as { success?: unknown }).success === false)) {
    return { code: EXIT_ERR, message: `${cantConfirmStart} (HTTP ${posted.status})`, body: posted.body };
  }
  const answer = (posted.body && typeof posted.body === 'object' ? posted.body : {}) as Record<string, unknown>;
  const jobId = typeof answer.jobId === 'string' ? answer.jobId : null;
  if (jobId && answer.to !== undefined && answer.to !== to) {
    return { code: EXIT_ERR, message: `migration ${jobId} (--to ${String(answer.to)}) is not a migration to ${to}; not following it${answer.error ? `: ${String(answer.error)}` : ''}`, body: answer };
  }
  if (answer.success !== true || !jobId) {
    return { code: EXIT_ERR, message: `migration refused: ${String(answer.error ?? `HTTP ${posted.status}`)}`, body: answer };
  }
  const done = async () => `migration ${jobId} is done; ${migrateNextStep(await migrateBotRuns(client))}`;
  if (answer.state === 'done') return { code: EXIT_OK, message: await done(), body: answer };
  if (answer.state === 'failed' || answer.state === 'interrupted') {
    return { code: EXIT_ERR, message: `migration ${jobId} ${String(answer.state)} at ${String(answer.stage ?? 'an unknown stage')}: ${String(answer.error ?? '')}`, body: answer };
  }
  const cantConfirm = `can't confirm the outcome of migration ${jobId}`;
  const deadline = Date.now() + opts.timeoutMs;
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, opts.intervalMs));
    let res: CliResponse;
    try {
      res = await client.request('GET', '/api/data/migrate', { timeoutMs: MIGRATE_REQUEST_MS });
    } catch (error) {
      if (Date.now() >= deadline) {
        return { code: EXIT_TIMEOUT, message: `${cantConfirm}; the last status request failed (${error instanceof Error ? error.message : String(error)}); check with: ${MIGRATE_STATUS_CMD}` };
      }
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      if (Date.now() >= deadline) return { code: EXIT_TIMEOUT, message: `${cantConfirm}; the last status request failed (HTTP ${res.status}); check with: ${MIGRATE_STATUS_CMD}`, body: res.body };
      continue;
    }
    const body = (res.body && typeof res.body === 'object' ? res.body : {}) as { success?: unknown; error?: unknown; job?: Record<string, unknown> | null };
    if (body.success !== true) return { code: EXIT_ERR, message: `${cantConfirm}: ${String(body.error ?? `HTTP ${res.status}`)}`, body };
    const job = body.job;
    if (job && job.jobId !== jobId && job.state !== 'running') {
      return { code: EXIT_ERR, message: `${cantConfirm}; the status names migration ${String(job.jobId)} instead; check with: ${MIGRATE_STATUS_CMD}`, body };
    }
    if (!job || job.jobId !== jobId) {
      if (Date.now() >= deadline) return { code: EXIT_TIMEOUT, message: `${cantConfirm}; no status of it came back in time`, body };
      continue;
    }
    if (job.to !== to) return { code: EXIT_ERR, message: `migration ${jobId} is a migration to ${String(job.to)}, not ${to}`, body };
    if (job.state === 'done') return { code: EXIT_OK, message: await done(), body };
    if (job.state === 'failed' || job.state === 'interrupted') {
      return { code: EXIT_ERR, message: `migration ${jobId} ${String(job.state)} at ${String(job.stage)}: ${String(job.error ?? '')}`, body };
    }
    if (Date.now() >= deadline) return { code: EXIT_TIMEOUT, message: `migration ${jobId} still runs; follow it with: smdb api GET /api/data/migrate`, body };
  }
}

async function dataMigrate(ctx: Ctx): Promise<void> {
  const to = flagStr(ctx.flags, 'to');
  if (to !== 'postgres' && to !== 'file') fail('data migrate needs --to postgres or --to file', EXIT_USAGE);
  process.exitCode = EXIT_ERR;
  const result = await runMigrate(ctx.client, to as 'postgres' | 'file', { intervalMs: 2000, timeoutMs: timeoutMs(ctx, 6 * 60 * 60_000) });
  printJson(result.body ?? {});
  process.stderr.write(`smdb: ${result.message}\n`);
  process.exit(result.code);
}

/** `data provision`: the store id and the layout version on stdout, one line each, or one JSON object in JSON mode. */
async function dataProvision(ctx: Ctx): Promise<void> {
  if (ctx.args.length > 0) fail('data provision takes no arguments', EXIT_USAGE);
  const outcome = await provisionEmptyStore(loadCredentials().DATA_BACKEND_URL ?? '');
  if (outcome.state !== 'created') fail(outcome.line, EXIT_ERR);
  if (jsonMode(ctx.flags)) printJson({ storeId: outcome.storeId, layoutVersion: outcome.version });
  else process.stdout.write(`store id: ${outcome.storeId}\nlayout version: ${outcome.version}\n`);
  process.exit(EXIT_OK);
}

/** `data change-schema [--backup-made]`: what became of the database on stdout, or in JSON mode one object there and the line on stderr; every refusal on stderr. */
async function dataChangeSchema(ctx: Ctx): Promise<void> {
  if (ctx.args.length > 0) fail('data change-schema takes no arguments', EXIT_USAGE);
  const { log } = console;
  let outcome: Awaited<ReturnType<typeof changeSchema>>;
  // What the shared code logs would stand before the JSON object.
  console.log = console.error;
  try {
    outcome = await changeSchema(ctx.flags['backup-made'] === true);
  } finally {
    console.log = log;
  }
  if (!('from' in outcome)) {
    for (const line of outcome.lines ?? []) process.stderr.write(`${line}\n`);
    return fail(outcome.line, EXIT_ERR);
  }
  if (jsonMode(ctx.flags)) {
    printJson({ changed: outcome.state === 'changed', from: outcome.from, to: outcome.to });
    process.stderr.write(`smdb: ${outcome.line}\n`);
  } else process.stdout.write(`${outcome.line}\n`);
  process.exit(EXIT_OK);
}

const BACKUPS_STATUS_CMD = 'smdb api GET /api/backups';
const RESTORE_WAIT_MS = 2 * 60 * 60_000;

function waitWords(ms: number): string {
  const s = Math.round(ms / 1000);
  const [n, unit] = s % 3600 === 0 ? [s / 3600, 'hour'] : s % 60 === 0 ? [s / 60, 'minute'] : [s, 'second'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}

/**
 * `backups restore <name>` (decisions 13 and 61): posts, then polls GET /api/backups every 2 s until a latch stands, or
 * no restore runs and the record has a result or stopped part way. Prints the restore's record and its line; exits 0
 * only when the restore is done.
 */
async function backupsRestore(ctx: Ctx): Promise<void> {
  const name = need(ctx, 0, 'name');
  if (ctx.flags['no-wait'] === true) return backupsRestoreNoWait(ctx, name);
  const waitMs = timeoutMs(ctx, RESTORE_WAIT_MS);
  const deadline = Date.now() + waitMs;
  let posted: CliResponse;
  try {
    posted = await ctx.client.request('POST', '/api/backups/restore', { body: { name }, timeoutMs: Math.max(MIN_REQUEST_MS, deadline - Date.now()) });
  } catch (error) {
    return fail(`can't confirm whether the restore of ${name} started (${error instanceof Error ? error.message : String(error)}); check with: ${BACKUPS_STATUS_CMD}`, EXIT_ERR);
  }
  const answer = (posted.body && typeof posted.body === 'object' ? posted.body : {}) as { success?: unknown; error?: unknown; state?: unknown; name?: unknown; note?: unknown };
  if (!posted.ok || answer.success !== true) {
    printJson(posted.body);
    return fail(typeof answer.error === 'string' ? answer.error : `HTTP ${posted.status}`, EXIT_ERR);
  }
  if (answer.state === 'running' && answer.name !== name) {
    printJson(posted.body);
    return fail(typeof answer.note === 'string' ? answer.note : `a restore of ${String(answer.name)} is already running`, EXIT_ERR);
  }
  const ended = 'data && data.restore && (data.restore.latch || (!data.restore.running && (data.restore.result || data.restore.state === "stuck" || data.restore.state === "unfinished" || data.restore.state === "unknown")))';
  let result: { ok: boolean; body: unknown; timedOut?: boolean };
  try {
    result = await pollUntil(ctx.client, { path: '/api/backups', expr: ended, intervalMs: 2000, timeoutMs: Math.max(0, deadline - Date.now()), requestMinMs: MIN_REQUEST_MS });
  } catch (error) {
    return fail(`can't confirm the outcome of the restore of ${name}: the status request failed (${error instanceof Error ? error.message : String(error)}); check with: ${BACKUPS_STATUS_CMD}`, EXIT_ERR);
  }
  const restore = ((result.body as { restore?: unknown } | null)?.restore ?? null) as { name?: unknown; stage?: unknown; state?: unknown; result?: unknown; latch?: unknown; line?: unknown } | null;
  printJson(restore);
  if (!result.ok) {
    const why = result.timedOut ? 'the status request had no answer' : `its record says ${String(restore?.stage ?? 'nothing')}`;
    return fail(`can't confirm the outcome of the restore of ${name} within ${waitWords(waitMs)}; ${why}; check with: ${BACKUPS_STATUS_CMD}`, EXIT_TIMEOUT);
  }
  if (restore?.state === 'unknown') return fail(String(restore.line ?? ''), EXIT_ERR);
  if (!restore?.latch && restore?.name !== name) {
    return fail(`can't confirm that the restore of ${name} ran: the restore record names ${String(restore?.name)}; check with: ${BACKUPS_STATUS_CMD}`, EXIT_ERR);
  }
  process.stderr.write(`smdb: ${String(restore.line ?? '')}\n`);
  process.exit(!restore.latch && restore.result === 'done' ? EXIT_OK : EXIT_ERR);
}

/** `backups restore <name> --no-wait`: the POST's own answer as the envelope; a restore of another backup is not done. */
async function backupsRestoreNoWait(ctx: Ctx, name: string): Promise<void> {
  let posted: CliResponse;
  try {
    posted = await ctx.client.request('POST', '/api/backups/restore', { body: { name }, timeoutMs: timeoutMs(ctx, RESTORE_POST_MS) });
  } catch (error) {
    return noAnswer(error);
  }
  const answer = (posted.body && typeof posted.body === 'object' ? posted.body : {}) as { state?: unknown; name?: unknown; note?: unknown };
  if (answer.state === 'running' && answer.name !== name) {
    return envelope(posted, { why: typeof answer.note === 'string' ? answer.note : `a restore of ${String(answer.name)} is already running`, code: EXIT_ERR });
  }
  envelope(posted);
}

/**
 * `backups export <name>`: the snapshot's archive on stdout; at the end one JSON line on stderr, `{"sha256","bytes"}`
 * of the bytes written. A refusal writes nothing to stdout and its envelope on stderr; a cut archive exits 1.
 */
async function backupsExport(ctx: Ctx): Promise<void> {
  const name = need(ctx, 0, 'name');
  let got;
  try {
    got = await ctx.client.download(`/api/backups/${encodeURIComponent(name)}/archive`, ctx.io.stdout, { timeoutMs: timeoutMs(ctx, ARCHIVE_IDLE_MS) });
  } catch (error) {
    if (error instanceof StreamCutError) {
      process.stderr.write(`smdb: ${error.message} after ${error.bytes} bytes; what was written is not a whole archive\n`);
      process.stderr.write(JSON.stringify({ status: null, body: null, bytes: error.bytes }) + '\n');
      process.exit(error.timedOut ? EXIT_TIMEOUT : EXIT_ERR);
    }
    process.stderr.write(`smdb: no answer came (${error instanceof Error ? error.message : String(error)}); nothing was written\n`);
    process.stderr.write(JSON.stringify({ status: null, body: null, bytes: 0 }) + '\n');
    process.exit(error instanceof RequestTimeoutError ? EXIT_TIMEOUT : EXIT_ERR);
  }
  if (got.kind === 'answer') {
    const error = (got.body as { error?: unknown } | null)?.error;
    process.stderr.write(`smdb: the backup ${name} was not sent: ${typeof error === 'string' ? error : `HTTP ${got.status}`}\n`);
    process.stderr.write(JSON.stringify({ status: got.status, body: got.body }) + '\n');
    process.exit(EXIT_ERR);
  }
  process.stderr.write(JSON.stringify({ sha256: got.sha256, bytes: got.bytes }) + '\n');
  process.exit(EXIT_OK);
}

/** `backups restore-file`: posts the archive read raw from stdin; the bot checks it, adds it and starts its restore. */
async function backupsRestoreFile(ctx: Ctx): Promise<void> {
  if ((ctx.io.stdin as { isTTY?: boolean }).isTTY) fail('backups restore-file reads the archive from stdin: smdb backups restore-file < <name>.tar.gz', EXIT_USAGE);
  let res: CliResponse;
  try {
    res = await ctx.client.request('POST', '/api/backups/restore-file', { stream: ctx.io.stdin, contentType: 'application/gzip', timeoutMs: timeoutMs(ctx, ARCHIVE_IDLE_MS) });
  } catch (error) {
    return noAnswer(error);
  }
  envelope(res);
}

export async function dispatch(
  client: Client,
  positionals: string[],
  flags: Record<string, string | boolean>,
  io: CliIo = { stdin: process.stdin, stdout: process.stdout },
): Promise<void> {
  const two = positionals.slice(0, 2).join(' ');
  const one = positionals[0] || '';
  const handler = HANDLERS[two] || HANDLERS[one];
  if (!handler) fail(`unknown command: ${positionals.join(' ') || '(none)'} (try 'smdb --help')`, EXIT_USAGE);
  const consumed = HANDLERS[two] ? 2 : 1;
  await handler({ client, args: positionals.slice(consumed), flags, io });
}
