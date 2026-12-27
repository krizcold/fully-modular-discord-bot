import { EventEmitter } from 'events';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import { Status } from 'discord.js';
import { vi } from 'vitest';

import type { DiscordState } from '../../src/bot/internalSetup/fleet/discordState';
import type { SchemaSpec } from '../../src/bot/internalSetup/utils/dataBackends/schemaSteps';
import { setBackendKind } from './backendKind';
import { MemClaimStore } from './fakeClaimStore';

// NB157 U7 and U8: the real data boot (boot.ts, PostgresBackend, bootShards, discordState) on a store that answers from
// a script, and a real local HTTP server in the manager's place. The clock is vitest's; network answers take real time,
// so every step of the clock waits until the requests under way have their answers.

export const ENTRY = 'postgres://bot:pw@db.example:5432/bot';
export const STORE = 'store-1';
export const SERVER = '1798300000123456';
export const OID = '16384';
/** The database as the request to the manager names it. */
export const DATABASE = `${SERVER}|${OID}`;
export const DUMP = 'pre-schema-10-to-12-2026-12-26T18-37-02-114Z.dump';
export const TOKEN = 'update-token-1';

export const WAITS = 'it waits for the backup that is made before its database is changed to schema version 12';
export const CHANGES = 'it changes its database to schema version 12';
export const BY_HAND = 'make a backup of the database, set the bot to Off, update it, set it to Running, then run smdb data change-schema --backup-made in its console';
const VERSIONS = 'the database holds schema version 10 and this version of the bot uses 12';
export const W1 = `${VERSIONS}. The bot of the machine whose Bot Manager runs that database changes it: update the bot there first, then this one. When no Bot Manager runs it: ${BY_HAND}`;
const W2_HEAD = 'no backup of the database could be made (';
const W2_TAIL = '), so it was not changed. It holds schema version 10 and this version of the bot uses 12. ';
export const w2 = (error: string): string => `${W2_HEAD}${error}${W2_TAIL}When the Bot Manager can't make one: ${BY_HAND}`;
export const W2_NO_ROUTE = `${W2_HEAD}this machine's Bot Manager does not know this request${W2_TAIL}Update the Bot Manager first, then the bot`;

/** The error a W2 text names; null when the rest of the text is not W2, word for word. */
export function errorOfW2(text: string | undefined): string | null {
  const [head, tail] = w2('\n').split('\n');
  return text?.startsWith(head) && text.endsWith(tail) ? text.slice(head.length, text.length - tail.length) : null;
}

type Row = Record<string, unknown>;
interface MetaRow { value: string; at: number }

export const serverError = (code: string, message: string): Error => Object.assign(new Error(message), { code, severity: 'ERROR' });

const cut = (text: string, isCut: (rest: string) => number): string[] => {
  const parts = [''];
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'") quoted = !quoted;
    if (!quoted && c === '(') depth += 1;
    if (!quoted && c === ')') depth -= 1;
    const length = !quoted && depth === 0 ? isCut(text.slice(i)) : 0;
    if (length > 0) {
      parts.push('');
      i += length - 1;
    } else parts[parts.length - 1] += c;
  }
  return parts;
};

/**
 * The store: its meta rows by transaction, and the statements of the boot's check, each logged with its time. A SELECT
 * from meta is read as SQL (its columns, its keys, a comparison of updated_at with the server's clock), so a test does
 * not fix how the bot asks for a row's age.
 */
export class ScriptedStore {
  meta = new Map<string, MetaRow>();
  server = SERVER;
  oid = OID;
  /** What a statement of a step (an ALTER of smdb_data) meets: an error, or a promise the statement waits for. */
  onStep: (() => Error | Promise<void> | undefined) | null = null;
  /** What a COMMIT meets: an error, and then nothing of its transaction stays. */
  onCommit: (() => Error | undefined) | null = null;
  readonly log: Array<{ at: number; sql: string }> = [];
  /** Clients that are checked out. */
  out = 0;

  now(): number {
    return Date.UTC(2026, 11, 26, 18, 0, 0) + performance.now();
  }

  set(key: string, value: string, agoMs = 0): void {
    this.meta.set(key, { value, at: this.now() - agoMs });
  }

  texts(): string[] {
    return this.log.map(entry => entry.sql);
  }

  /** The statements that change the schema or a row that exists (a boot's seed rows and scratch schema are left out). */
  changes(): Array<{ at: number; sql: string }> {
    return this.log.filter(({ sql }) => /^(ALTER|UPDATE|DELETE|DROP)\b/.test(sql) || /^CREATE\b.*smdb_data\b/.test(sql) || /^INSERT\b.*schema_change/.test(sql));
  }

  versionReads(): number[] {
    return this.log.filter(({ sql }) => /^SELECT\b/.test(sql) && sql.includes("'schema_version'")).map(entry => entry.at);
  }

  pool(): object {
    const pool = Object.assign(new EventEmitter(), {
      connect: async () => {
        this.out += 1;
        let gone = false;
        const client = this.client();
        return Object.assign(new EventEmitter(), {
          query: client,
          end: async () => undefined,
          release: () => {
            if (!gone) this.out -= 1;
            gone = true;
          },
        });
      },
      query: this.client(),
      end: async () => undefined,
    });
    return pool;
  }

  private client() {
    let before: Map<string, MetaRow> | null = null;
    return async (statement: string | { text: string; values?: unknown[] }, values?: unknown[]) => {
      const sql = (typeof statement === 'string' ? statement : statement.text).replace(/\s+/g, ' ').trim();
      const params = (typeof statement === 'string' ? values : statement.values) ?? [];
      this.log.push({ at: performance.now(), sql: [sql, ...params.filter(p => p === 'schema_change' || p === 'schema_version').map(p => `/* '${p}' */`)].join(' ') });
      if (/^BEGIN\b/.test(sql)) before = new Map(this.meta);
      else if (/^COMMIT\b/.test(sql)) {
        const lost = this.onCommit?.();
        if (lost && before) this.meta = before;
        before = null;
        if (lost) throw lost;
      } else if (/^ROLLBACK$/.test(sql)) {
        if (before) this.meta = before;
        before = null;
      } else if (/^ALTER TABLE smdb_data\./.test(sql)) {
        const met = this.onStep?.();
        if (met instanceof Error) throw met;
        await met;
      } else if (/^UPDATE smdb_data\.meta\b/.test(sql)) return this.update(sql, params);
      else if (/^INSERT INTO smdb_data\.meta\b/.test(sql)) return this.insert(sql, params);
      const rows = /^SELECT\b/.test(sql) ? this.select(sql, params) : /^SHOW\b/.test(sql) ? [{ server_version_num: '160004', server_encoding: 'UTF8' }] : [];
      return { rows, rowCount: rows.length };
    };
  }

  private update(sql: string, params: unknown[]) {
    const [set, where] = sql.split(/ WHERE /);
    const key = this.keysOf(where, params)[0];
    const value = this.scalar(/SET value = ('[^']*'|\$\d+)/.exec(set)?.[1], params);
    const old = /(?:^|AND )\s*value = ('[^']*'|\$\d+)/.exec(where);
    const row = this.meta.get(key);
    if (!row || (old && row.value !== this.scalar(old[1], params))) return { rows: [], rowCount: 0 };
    this.meta.set(key, { value, at: this.now() });
    return { rows: [{ key, value }], rowCount: 1 };
  }

  private insert(sql: string, params: unknown[]) {
    const found = /VALUES \(('[^']*'|\$\d+), ('[^']*'|\$\d+)/.exec(sql);
    if (!found) throw new Error(`nb157BootRig has no answer for: ${sql}`);
    const key = this.scalar(found[1], params);
    if (this.meta.has(key) && !/DO UPDATE/.test(sql)) return { rows: [], rowCount: 0 };
    this.set(key, this.scalar(found[2], params));
    return { rows: [{ key }], rowCount: 1 };
  }

  private scalar(token: string | undefined, params: unknown[]): string {
    if (token === undefined) throw new Error('nb157BootRig could not read a value of a statement on meta');
    return token.startsWith('$') ? String(params[Number(token.slice(1)) - 1]) : token.slice(1, -1);
  }

  private keysOf(where: string, params: unknown[]): string[] {
    const list = /key (?:=|IN) ?(?:ANY ?)?(\([^)]*\)|'[^']*'|\$\d+)/.exec(where)?.[1] ?? '';
    return [...list.matchAll(/'[^']*'|\$\d+/g)].flatMap(m => {
      const param = m[0].startsWith('$') ? params[Number(m[0].slice(1)) - 1] : m[0].slice(1, -1);
      return Array.isArray(param) ? param.map(String) : [String(param)];
    });
  }

  private select(sql: string, params: unknown[]): Row[] {
    if (/pg_try_advisory_xact_lock/.test(sql)) return [{ locked: true }];
    if (/has_database_privilege/.test(sql)) return [foundRow()];
    const [head, tail] = cut(sql.slice('SELECT '.length), rest => (/^ FROM /.test(rest) ? ' FROM '.length : 0));
    const items = cut(head, rest => (rest.startsWith(',') ? 1 : 0)).map(text => {
      const [, expr, alias] = /^(.*?)(?: AS (\w+))?$/.exec(text.trim())!;
      return { expr, name: alias ?? (/^(?:\w+\.)?(\w+)(?:::\w+)*$/.exec(expr)?.[1] ?? '?column?') };
    });
    const rowOf = (row: (MetaRow & { key: string }) | null): Row => Object.fromEntries(items.map(({ expr, name }) => [name, this.value(expr, row, params)]));
    if (tail === undefined) return [rowOf(null)];
    if (/^pg_database\b/.test(tail)) return [{ oid: this.oid }];
    if (/^(ONLY )?smdb_data\.shard_nodes\b/.test(tail)) return [{ process_id: 'p-1' }];
    if (!/^(ONLY )?smdb_data\.meta\b/.test(tail)) return [];
    const where = tail.split(/ WHERE /)[1] ?? '';
    const tests = cut(where, rest => (/^ AND /.test(rest) ? ' AND '.length : 0)).filter(test => /updated_at/.test(test) && /[<>]/.test(test));
    return this.keysOf(where, params).filter(key => this.meta.has(key)).map(key => ({ key, ...this.meta.get(key)! }))
      .filter(row => tests.every(test => this.value(test, row, params) === true)).map(rowOf);
  }

  private value(expr: string, row: (MetaRow & { key: string }) | null, params: unknown[]): unknown {
    const joined = cut(expr, rest => (rest.startsWith(' || ') ? ' || '.length : 0));
    if (joined.length > 1) return joined.map(part => String(this.value(part, row, params))).join('');
    if (/^'[^']*'$/.test(expr)) return expr.slice(1, -1);
    if (/^\(SELECT /.test(expr)) return Object.values(this.select(expr.slice(1, -1), params)[0] ?? { none: null })[0];
    if (/pg_postmaster_start_time/.test(expr)) return this.server;
    if (/pg_is_in_recovery/.test(expr)) return false;
    if (/^1$/.test(expr)) return 1;
    const plain = expr.replace(/::[a-z]+( precision)?/g, '').replace(/^\w+\.(?=\w+$)/, '');
    if (row && plain === 'value') return row.value;
    if (row && plain === 'key') return row.key;
    const units: Record<string, number> = { second: 1000, minute: 60_000, hour: 3_600_000 };
    const sum = plain
      .replace(/extract ?\(epoch from /gi, '(0.001*')
      .replace(/interval '(\d+) (second|minute|hour)s?'/gi, (_all, n: string, unit: string) => String(Number(n) * units[unit.toLowerCase()]))
      .replace(/(?:\w+\.)?updated_at/g, String(row?.at))
      .replace(/(now|clock_timestamp|statement_timestamp|transaction_timestamp)\(\)/g, String(this.now()));
    if (!/^[\d.\s()+\-*/<>=]+$/.test(sum)) throw new Error(`nb157BootRig has no answer for the column: ${expr}`);
    const result = Function(`return (${sum});`)() as number | boolean;
    if (typeof result === 'boolean' || /extract/i.test(expr)) return result;
    return new Date(result);
  }
}

function foundRow(): Row {
  const table = { select: true, insert: true, update: true, delete: true, usage: null, update_seq: null, is_partition: false };
  return {
    role: 'smdb_bot', db: 'smdb', db_create: true, schema_exists: true, schema_usage: true, schema_create: true,
    relations: [{ ...table, name: 'meta', kind: 'r' }],
    meta: { kind: 'r', key_text: true, value_text: true, value_not_null: true, rls: false, unique_key: true, select: true },
  };
}

export interface Ask { at: number; method: string; url: string; token: unknown; body: { from: number; to: number; database: string; ask: string } }
/** An answer's status and body, or 'silence' for none. */
export type ManagerAnswer = { status?: number; body: unknown } | 'silence';
export const says = (state: string, fields: object = {}): ManagerAnswer => ({ body: { success: true, state, ...fields } });
export const done = (endedAgoMs = 0): ManagerAnswer => says('done', { file: DUMP, endedAgoMs });

export interface BootRig {
  store: ScriptedStore;
  asks: Ask[];
  /** What the manager answers from now on, the same to every request or by its body. */
  answer: (next: ManagerAnswer | ((body: Ask['body']) => ManagerAnswer)) => void;
  advance: (ms: number, sliceMs?: number) => Promise<void>;
  /** Advances until the condition holds; false when `ms` passed first. */
  until: (cond: () => boolean, ms: number, sliceMs?: number) => Promise<boolean>;
  /** The state of the bot process now. */
  state: () => DiscordState;
  /** The states it sent to the web UI process. */
  sent: DiscordState[];
  /** The state right after each slice of the clock, repeats left out. */
  seen: DiscordState[];
  /** What the web UI was told about the store. */
  reports: Array<{ url: string | null; choosing?: true; reason?: string }>;
  /** Every line of the log. */
  lines: () => string[];
  /** The bot chose its database. */
  choose: () => void;
  /** The chooser finds that another machine's database replaced it: the latch and its report, as its step makes them. */
  replaced: (reason: string) => void;
  shards: MemClaimStore;
  nodeId: string;
  /** The bot connected its shard to Discord; `shardReady` false leaves it without one. */
  connect: (shardReady?: boolean) => Promise<void>;
  served: () => boolean;
}

let cleanups: Array<() => unknown> = [];

/** Ends what startBootRig began. */
export async function endBootRig(): Promise<void> {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}

const turn = () => new Promise<void>(resolve => { setImmediate(resolve); });

export interface RigOptions {
  /** The layout of this version of the bot; the product's own without it. */
  spec?: SchemaSpec;
  version?: string;
  manager?: boolean | { botId: string; token: string };
  chosen?: boolean;
  /** Writes further rows into the store before the boot. */
  prepare?: (store: ScriptedStore, nodeId: string) => void;
}

/** The test file mocks placement's fetchGatewayInfoResult and recognitionGuard's verifyStoreIdentity. */
export async function startBootRig(options: RigOptions = {}): Promise<BootRig> {
  const asks: Ask[] = [];
  let answerTo = (_body: Ask['body']): ManagerAnswer => says('running');
  let silent = 0;
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', chunk => { text += chunk; });
    req.on('end', () => {
      asks.push({ at: sentAt[asks.length], method: req.method ?? '', url: req.url ?? '', token: req.headers['x-bot-token'], body: text ? JSON.parse(text) : null });
      const next = answerTo(asks[asks.length - 1].body);
      if (next === 'silence') {
        silent += 1;
        res.on('close', () => { silent -= 1; });
        return;
      }
      res.writeHead(next.status ?? 200, { 'Content-Type': 'application/json' });
      res.end(typeof next.body === 'string' ? next.body : JSON.stringify(next.body));
    });
  });
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
  cleanups.push(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));

  const manager = options.manager === false ? { botId: '', token: '' } : typeof options.manager === 'object' ? options.manager : { botId: 'bot-7', token: TOKEN };
  vi.stubEnv('BOT_ID', manager.botId);
  vi.stubEnv('BOT_MANAGER_UPDATE_TOKEN', manager.token);
  vi.stubEnv('BOT_MANAGER_INTERNAL_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  vi.stubEnv('DISCORD_TOKEN', 'test-token');
  cleanups.push(() => vi.unstubAllEnvs());

  const sentAt: number[] = [];
  let open = 0;
  const request = http.request;
  http.request = ((...args: Parameters<typeof request>) => {
    sentAt.push(performance.now());
    open += 1;
    const req = request(...args);
    req.on('close', () => { open -= 1; });
    return req;
  }) as typeof request;
  cleanups.push(() => { http.request = request; });

  const hadSend = process.send;
  const reports: BootRig['reports'] = [];
  const states: DiscordState[] = [];
  process.send = ((message: { type?: string; data?: unknown }, ...rest: unknown[]) => {
    if (message?.type === 'data:store') reports.push(message.data as BootRig['reports'][number]);
    if (message?.type === 'discord:state') states.push(message.data as DiscordState);
    const callback = rest.find(arg => typeof arg === 'function') as (() => void) | undefined;
    callback?.();
    return true;
  }) as typeof process.send;
  cleanups.push(() => { process.send = hadSend; });

  const logs = (['log', 'warn', 'error'] as const).map(level => vi.spyOn(console, level).mockImplementation(() => undefined));
  setBackendKind('postgres');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] });
  cleanups.push(() => { vi.useRealTimers(); });
  vi.spyOn(Math, 'random').mockReturnValue(0.999);

  vi.resetModules();
  const { DATA_ROOT } = await import('../../src/utils/dataRoot');
  fs.mkdirSync(DATA_ROOT, { recursive: true });
  fs.writeFileSync(path.join(DATA_ROOT, '.backend.json'), JSON.stringify({ live: 'postgres', storeId: STORE, flippedAt: 1 }));
  const { getNodeId } = await import('../../src/bot/internalSetup/fleet/nodeIdentity');
  const { _setSchemaSpec } = await import('../../src/bot/internalSetup/utils/dataBackends/schemaSteps');
  const { PostgresBackend } = await import('../../src/bot/internalSetup/utils/dataBackends/postgresBackend');
  const boot = await import('../../src/bot/internalSetup/utils/dataBackends/boot');
  const shardBoot = await import('../../src/bot/internalSetup/fleet/shardBoot');
  const discord = await import('../../src/bot/internalSetup/fleet/discordState');
  const { getGuildDataBackend } = await import('../../src/bot/internalSetup/utils/dataManager');

  const nodeId = getNodeId();
  const store = new ScriptedStore();
  store.set('schema_version', options.version ?? '{"v":10}');
  store.set('store_id', JSON.stringify(STORE));
  store.set(`schema_reader:${nodeId}`, '{"v":10,"process":"p-1"}');
  options.prepare?.(store, nodeId);
  if (options.spec) _setSchemaSpec(options.spec);
  vi.spyOn(PostgresBackend.prototype as unknown as { makePool: () => object }, 'makePool').mockImplementation(() => store.pool());

  let choose!: (entry: string | null) => void;
  const choice = new Promise<string | null>(resolve => { choose = resolve; });
  const chosen = { entry: null as string | null };
  let hooks: { report: (report: { url: null; choosing: true; reason: string }) => void };
  const chooser = {
    chosen: () => chosen.entry, awaitChoice: () => choice, view: () => ({ generation: 5, machine: 'M' }), attach: (_backend: unknown, given: typeof hooks) => { hooks = given; },
    holdStarted: () => undefined, confirmNow: () => undefined, lastPassLogin: () => 'unreachable', exitDrainBegan: () => undefined, heldFiles: () => [],
    moveGeneration: 5, moveMachine: 'M', stop: () => undefined,
  };
  const chooseEntry = () => { choose(ENTRY); };
  const shards = new MemClaimStore(() => performance.now());
  shardBoot._setClaimStoreFactory(() => shards);

  discord.startDiscordState();
  const backend = boot._startPostgresRuntime(chooser as unknown as Parameters<typeof boot._startPostgresRuntime>[0]);
  cleanups.push(async () => {
    discord._resetDiscordState();
    shardBoot.getShardClaims()?.beginStop();
    choose(null);
    await (getGuildDataBackend() as { stop?: () => Promise<void> }).stop?.();
  });
  if (options.chosen !== false) chooseEntry();
  let booted = false;
  void shardBoot.bootShards().then(() => { booted = true; }, error => { process.stderr.write(`${error?.stack}\n`); });

  const seen: DiscordState[] = [];
  const busy = () => open > silent || process.getActiveResourcesInfo().some(kind => kind.startsWith('FSReq'));
  const settle = async (turns = 12): Promise<void> => {
    for (let quiet = 0, i = 0; quiet < turns && i < 200_000; i++) {
      await turn();
      quiet = busy() ? 0 : quiet + 1;
    }
    await vi.advanceTimersByTimeAsync(0);
    const state = discord.discordState();
    if (JSON.stringify(seen.at(-1)) !== JSON.stringify(state)) seen.push(state);
  };
  const until: BootRig['until'] = async (cond, ms, sliceMs = 250) => {
    for (let left = ms; ; left -= sliceMs) {
      if (cond()) return true;
      if (left <= 0) return false;
      await vi.advanceTimersByTimeAsync(Math.min(sliceMs, left));
      await settle();
    }
  };
  await settle(60);

  return {
    store, asks, seen, reports, shards, nodeId, until,
    answer: next => { answerTo = typeof next === 'function' ? next : () => next; },
    advance: async (ms, sliceMs) => { await until(() => false, ms, sliceMs); },
    state: () => discord.discordState(),
    sent: states,
    lines: () => logs.flatMap(spy => spy.mock.calls.map(call => call.map(String).join(' '))),
    choose: chooseEntry,
    replaced: reason => {
      backend.latch({ kind: 'replaced', machine: 'N', generation: 6 });
      hooks.report({ url: null, choosing: true, reason });
    },
    served: () => boot.getDataBootStatus().state === 'serving',
    connect: async (shardReady = true) => {
      if (!(await until(() => booted, 60_000))) throw new Error('the shard boot did not end');
      const client = Object.assign(new EventEmitter(), {
        options: { intents: 1 }, isReady: () => true, guilds: { cache: new Map() }, ws: { shards: new Map(shardReady ? [[0, { id: 0, status: Status.Ready }]] : []) },
      });
      discord.noteClient(client as unknown as Parameters<typeof discord.noteClient>[0]);
      discord.noteBootEnded();
      await settle();
    },
  };
}
