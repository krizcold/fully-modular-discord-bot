import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB157 U11: `smdb data change-schema` from its argv to its exit code, over a fake pg Client. Each address of
// DATA_BACKEND_URL is a host whose rows are nb157BootRig's scripted store; the clock is vitest's. Point 6 of later.md, the
// premium settings' answer, stands at the end.

const net = vi.hoisted(() => ({ open: null as null | ((config: any) => Promise<any>) }));
const premium = vi.hoisted(() => ({ refresh: { ok: true } as object, journal: { ok: true } as object }));

vi.mock('pg', async orig => {
  const real = await orig<any>();
  class Client {
    private session: any = null;
    connection = { stream: { destroy: () => this.session?.destroy() } };
    constructor(private readonly config: any) {}
    on() { return this; }
    once() { return this; }
    removeListener() { return this; }
    async connect() { this.session = await net.open!(this.config); }
    query(statement: any, values?: unknown[]) { return this.session.query(statement, values); }
    async end() { await this.session?.end(); }
  }
  return { ...real, Client, default: { ...(real.default ?? real), Client } };
});
vi.mock('../../src/bot/internalSetup/utils/sharedMirror', async orig => ({ ...(await orig<any>()), refreshShared: async () => premium.refresh }));
vi.mock('../../src/bot/internalSetup/utils/premiumManager', async orig => ({
  ...(await orig<any>()),
  getPremiumManager: () => ({ readSharedJournal: async () => premium.journal, unreadableText: () => null, heldEventsText: () => null }),
}));

import { parseArgs, unknownFlags } from '../../src/cli/args';
import { dispatch } from '../../src/cli/commands';
import { EXIT_ERR, EXIT_OK, EXIT_USAGE } from '../../src/cli/output';
import { getNodeId } from '../../src/bot/internalSetup/fleet/nodeIdentity';
import { _setSchemaSpec } from '../../src/bot/internalSetup/utils/dataBackends/schemaSteps';
import { applySharedOp } from '../../src/bot/internalSetup/utils/sharedOps';
import { setBackendKind } from '../helpers/backendKind';
import { useTestConfirmWindow } from '../helpers/gateWindow';
import { ScriptedStore, serverError } from '../helpers/nb157BootRig';
import { LAYOUT_12, ROW_12 } from '../helpers/nb157Layout';

useTestConfirmWindow();

const STORE = 'store-1';
const ROW_10 = '{"v":10}';
const A = 'postgres://bot:secret-pw@a.example:5432/bot';
const B = 'postgres://bot:secret-pw@b.example:5432/bot';
const MARKER = path.join(process.env.DATA_DIR!, '.backend.json');
const JOURNAL = path.join(process.env.DATA_DIR!, '.migration.json');
const GUILD_FOLDER = path.join(process.env.DATA_DIR!, '880000000000000157');
const MINUTE = 60_000;
const LOCK_TIMEOUT = 'canceling statement due to lock timeout';

const VERSIONS = 'the database holds schema version 10 and this version of the bot uses 12';
const BACKUP_FIRST = 'make a backup of the database first, then run it again with --backup-made';
const CHANGED = 'changed from schema version 10 to 12. A bot that waits for this goes on by itself; restart one that stopped trying\n';
const ALREADY = 'already at schema version 12\n';
const CANT_CONFIRM = "smdb: can't confirm whether the change was made; run it again to see which version the database holds\n";
const rolledBack = (cause: string) => `the change of the database to schema version 12 was rolled back (${cause}); it holds schema version 10 as before`;

const lostConnection = () => Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' });
const isServerError = (error: unknown) => /^[0-9A-Z]{5}$/.test(String((error as { code?: unknown }).code));

interface Sent { session: number; at: number; sql: string }

/** One database server: what it holds, what it answers, and every statement it was sent. */
class Host {
  readonly store = new ScriptedStore();
  readonly sent: Sent[] = [];
  opened = 0;
  closed = 0;
  copy = false;
  connectError: Error | null = null;
  release = '160004';
  /** Tables of smdb_data that belong to another role. */
  notOwned: string[] = [];
  /** Fields of the found list that differ from a healthy store's. */
  found: object = {};
  /** Until when, on the test's clock, another process holds the bootstrap lock. */
  lockedUntil = -Infinity;
  /** A table that something else makes beside the first step. */
  stray = false;
  /** What a COMMIT meets; `landed` keeps its transaction although the answer is lost. */
  commit: (() => 'hang' | 'rolled-back' | { error: Error; landed: boolean } | undefined) | null = null;

  constructor(name: string, row: string | null = ROW_10, storeId: string | null = STORE) {
    if (row !== null) this.store.set('schema_version', row);
    if (storeId !== null) this.store.set('store_id', JSON.stringify(storeId));
    hosts.set(name, this);
  }

  async open() {
    if (this.connectError) throw this.connectError;
    this.opened += 1;
    const session = this.opened;
    const { query } = await (this.store.pool() as { connect(): Promise<{ query: (sql: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number }> }> }).connect();
    let gone = false;
    let aborted = false;
    let stepped = false;
    const leave = async () => {
      if (gone) return;
      gone = true;
      this.closed += 1;
      await query('ROLLBACK');
    };
    const answer = async (sql: string, values: unknown[]): Promise<{ rows: any[]; rowCount?: number; command?: string }> => {
      if (/^COMMIT\b/.test(sql)) {
        const met = this.commit?.();
        if (met === 'hang') return new Promise(() => undefined);
        await query(met === 'rolled-back' || (met && !met.landed) ? 'ROLLBACK' : 'COMMIT');
        if (met && met !== 'rolled-back') throw met.error;
        return { rows: [], command: met ? 'ROLLBACK' : 'COMMIT' };
      }
      if (this.copy && isWrite(sql)) throw serverError('25006', 'cannot execute this statement in a read-only transaction');
      if (/pg_is_in_recovery/.test(sql)) {
        return { rows: [{ rec: this.copy, in_recovery: this.copy, pg_is_in_recovery: this.copy, ro: this.copy ? 'on' : 'off', started: '2026-12-26 10:00:00+00', sysid: '7311' }] };
      }
      if (/\bpg_advisory_xact_lock\(/.test(sql)) return { rows: [{}] };
      if (/\bpg_try_advisory_xact_lock\(/.test(sql)) return { rows: [{ locked: performance.now() >= this.lockedUntil }] };
      if (/^SHOW server_version_num$/.test(sql)) return { rows: [{ server_version_num: this.release }] };
      if (/pg_has_role\(/.test(sql)) return { rows: this.notOwned.map(name => ({ name })) };
      if (/has_database_privilege\(/.test(sql)) return { rows: [{ ...(await query(sql, values)).rows[0], ...this.found }] };
      if (/^(ALTER|CREATE)\b.*\bsmdb_data\./.test(sql)) stepped = true;
      if (this.stray && stepped && /relkind::text AS kind/.test(sql) && values[0] === 'smdb_data') return { rows: [{ name: 'stray', kind: 'r' }] };
      return query(sql, values);
    };
    return {
      destroy: () => { void leave(); },
      end: leave,
      query: async (statement: string | { text: string; values?: unknown[] }, given?: unknown[]) => {
        const sql = (typeof statement === 'string' ? statement : statement.text).replace(/\s+/g, ' ').trim();
        const values = (typeof statement === 'string' ? given : statement.values ?? given) ?? [];
        this.sent.push({ session, at: performance.now(), sql });
        if (gone) throw new Error('Client has encountered a connection error and is not queryable');
        if (/^ROLLBACK\b/.test(sql)) aborted = false;
        if (aborted) throw serverError('25P02', 'current transaction is aborted, commands ignored until end of transaction block');
        try {
          return await answer(sql, values);
        } catch (error) {
          if (isServerError(error)) aborted = true;
          else await leave();
          throw error;
        }
      },
    };
  }

  version(): string | undefined {
    return this.store.meta.get('schema_version')?.value;
  }

  /** The statements that write, those on the bot's rolled-back copy of its schema left out. */
  writes(): string[] {
    return this.sent.map(s => s.sql).filter(sql => isWrite(sql) && !sql.includes('smdb_shape_'));
  }

  /** The first step statement of each transaction that ran one, with the moment its transaction ended. */
  tries(): Array<{ from: number; to: number; session: number }> {
    const out: Array<{ from: number; to: number; session: number }> = [];
    let open = false;
    for (const { sql, at, session } of this.sent) {
      if (/^BEGIN\b/.test(sql)) open = false;
      else if (/^ALTER TABLE smdb_data\./.test(sql) && !open) {
        out.push({ from: at, to: at, session });
        open = true;
      } else if (open) out[out.length - 1].to = at;
    }
    return out;
  }
}

const isWrite = (sql: string): boolean => !/^(SELECT|SHOW|BEGIN|START TRANSACTION|SET|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/.test(sql);
const hosts = new Map<string, Host>();
const everyStatement = () => [...hosts.values()].flatMap(host => host.sent);

class Exit extends Error {
  constructor(readonly code: number | undefined) { super(`exit ${code}`); }
}

interface Ran {
  code: number | undefined | 'none';
  out: string;
  err: string;
  /** The command's last message on stderr, from its "smdb: " on. */
  said: string;
}

const turns = async (n: number) => {
  for (let i = 0; i < n; i++) await new Promise<void>(resolve => { setImmediate(resolve); });
};

function capture(opts: { tty: boolean }) {
  const got = { out: '', err: '' };
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: unknown) => { got.out += String(s); return true; }) as never);
  vi.spyOn(process.stderr, 'write').mockImplementation(((s: unknown) => { got.err += String(s); return true; }) as never);
  for (const level of ['log', 'info'] as const) vi.spyOn(console, level).mockImplementation((...args) => { got.out += `${args.map(String).join(' ')}\n`; });
  for (const level of ['warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { got.err += `${args.map(String).join(' ')}\n`; });
  const before = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { value: opts.tty, configurable: true, writable: true });
  ends.push(() => {
    if (before) Object.defineProperty(process.stdout, 'isTTY', before);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
  });
  return got;
}
const ran = (code: Ran['code'], got: { out: string; err: string }): Ran => ({ code, ...got, said: got.err.slice(Math.max(0, got.err.lastIndexOf('smdb: '))) });
let ends: Array<() => void> = [];

/** The command as smdb.ts runs it: the parsed argv, the flag check, the dispatch. The clock runs until it exits. */
async function run(argv: string[], opts: { tty?: boolean; withinMs?: number } = {}): Promise<Ran> {
  const got = capture({ tty: opts.tty ?? true });
  const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Exit(code); }) as never);
  const { positionals, flags } = parseArgs(argv);
  const unknown = unknownFlags(flags);
  let code: Ran['code'] = 'none';
  let thrown: unknown;
  let ended = false;
  if (unknown.length > 0) {
    code = EXIT_USAGE;
    got.err += `smdb: unknown flag: ${unknown.map(flag => `--${flag}`).join(', ')} (try 'smdb --help')\n`;
  } else {
    const client = { request: async (method: string, at: string) => { throw new Error(`the command asked the bot: ${method} ${at}`); } };
    void dispatch(client as never, positionals, flags).catch(error => {
      if (error instanceof Exit) code = error.code;
      else thrown = error;
    }).finally(() => { ended = true; });
    await turns(20);
    for (let left = opts.withinMs ?? MINUTE; !ended && left > 0; left -= 250) {
      await vi.advanceTimersByTimeAsync(250);
      await turns(5);
    }
  }
  const result = ran(code, { ...got });
  for (const end of ends.splice(0)) end();
  exit.mockRestore();
  for (const spy of [process.stdout.write, process.stderr.write, console.log, console.info, console.warn, console.error]) vi.mocked(spy as () => void).mockRestore();
  if (thrown) throw thrown;
  expect(result.out + result.err).not.toContain('secret-pw');
  return result;
}

const ASK = ['data', 'change-schema'];
const CHANGE = [...ASK, '--backup-made'];

/** A refusal: its reason word for word at the head of the message, then what to do; no word of a bot's gates. */
function expectRefusal(r: Ran, reason: string, ...next: string[]): void {
  expect({ code: r.code, out: r.out, said: r.said.slice(0, `smdb: ${reason}`.length) }).toEqual({ code: EXIT_ERR, out: '', said: `smdb: ${reason}` });
  for (const text of next) expect(r.said).toContain(text);
  expect(r.said).not.toContain('Gates stay closed');
}
function expectUnchanged(...list: Host[]): void {
  for (const host of list) {
    expect(host.version()).toBe(ROW_10);
    expect(host.store.meta.has('schema_change')).toBe(false);
    expect(host.closed).toBe(host.opened);
  }
}

const record = (marker: object | null) => {
  if (marker === null) fs.rmSync(MARKER, { force: true });
  else fs.writeFileSync(MARKER, JSON.stringify(marker));
};

beforeEach(() => {
  hosts.clear();
  net.open = async config => {
    const host = hosts.get(String(config.host).split('.')[0]);
    if (!host) throw Object.assign(new Error('connect ECONNREFUSED 10.0.0.9:5432'), { code: 'ECONNREFUSED' });
    return host.open();
  };
  fs.rmSync(JOURNAL, { force: true });
  fs.rmSync(GUILD_FOLDER, { recursive: true, force: true });
  record({ live: 'postgres', storeId: STORE, flippedAt: 1 });
  vi.stubEnv('DATA_BACKEND_URL', A);
  setBackendKind('postgres');
  _setSchemaSpec(LAYOUT_12);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] });
  vi.spyOn(Math, 'random').mockReturnValue(0.999);
});
afterEach(() => {
  for (const end of ends.splice(0)) end();
  _setSchemaSpec(null);
  setBackendKind(null);
  fs.rmSync(JOURNAL, { force: true });
  fs.rmSync(GUILD_FOLDER, { recursive: true, force: true });
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('U11: without --backup-made', () => {
  it('says which versions it found, asks for a backup and the flag, and sends no statement that writes', async () => {
    const a = new Host('a');
    const r = await run(ASK);
    expectRefusal(r, VERSIONS);
    expect(r.said.endsWith(`${BACKUP_FIRST}\n`)).toBe(true);
    expect(a.sent.length).toBeGreaterThan(0);
    expect(a.sent.map(s => s.sql).filter(isWrite)).toEqual([]);
    expectUnchanged(a);
  });

  it('reads in a transaction in which the server refuses every write', async () => {
    const a = new Host('a');
    await run(ASK);
    expect(a.sent.map(s => s.sql).filter(sql => /^BEGIN\b/.test(sql))).toEqual([expect.stringMatching(/\bREAD ONLY$/)]);
  });

  it('a value given to the flag is not the word that a backup stands', async () => {
    const a = new Host('a');
    const r = await run([...ASK, '--backup-made=false']);
    expect(r.code).toBe(EXIT_ERR);
    expect(r.said.endsWith(`${BACKUP_FIRST}\n`)).toBe(true);
    expect(a.sent.map(s => s.sql).filter(isWrite)).toEqual([]);
    expectUnchanged(a);
  });

  it('a database that is at the version already needs no backup', async () => {
    const a = new Host('a', ROW_12);
    expect(await run(ASK)).toMatchObject({ code: EXIT_OK, out: ALREADY });
    expect(a.writes()).toEqual([]);
  });

  it.each([
    ['no step leads from its version', (a: Host) => a.store.set('schema_version', '{"v":8}'), 'the database holds schema version 8, and this version of the bot, which uses 12, has no step from it; nothing was changed'],
    ['the role does not own a table', (a: Host) => { a.notOwned = ['guild_data']; }, "this bot's database role smdb_bot does not own smdb_data.guild_data, so it can't change them to schema version 12; nothing was changed"],
  ])('no backup is asked for in vain when %s', async (_name, prepare, reason) => {
    const a = new Host('a');
    prepare(a);
    const r = await run(ASK);
    expectRefusal(r, reason);
    expect(r.said).not.toContain(BACKUP_FIRST);
    expect(a.sent.map(s => s.sql).filter(isWrite)).toEqual([]);
  });
});

describe('U11: the change', () => {
  it('changes the database once, records that a person made the backup, and exits 0', async () => {
    const a = new Host('a');
    const reader = `schema_reader:${getNodeId()}`;
    const r = await run(CHANGE);
    expect(r).toMatchObject({ code: EXIT_OK, out: CHANGED });
    expect(a.version()).toBe(ROW_12);
    expect(a.tries()).toHaveLength(1);
    expect(a.sent.filter(s => s.sql === 'COMMIT')).toHaveLength(1);
    const row = a.store.meta.get('schema_change');
    expect(JSON.parse(row?.value ?? 'null')).toMatchObject({ from: 10, to: 12, node: getNodeId(), backup: null });
    expect(Math.abs(a.store.now() - row!.at)).toBeLessThan(MINUTE);
    expect(a.store.meta.has(reader)).toBe(false);
    expect(a.closed).toBe(a.opened);
  });

  it('the record says what the person ran and when, also when the change came minutes later', async () => {
    const a = new Host('a');
    const began = Date.now();
    let fails = 5;
    a.store.onStep = () => (fails-- > 0 ? serverError('55P03', LOCK_TIMEOUT) : undefined);
    expect((await run(CHANGE, { withinMs: 5 * MINUTE })).code).toBe(EXIT_OK);
    const { said } = JSON.parse(a.store.meta.get('schema_change')!.value);
    expect(said).toEqual({ by: 'smdb data change-schema --backup-made', at: expect.any(String) });
    expect(Date.parse(said.at) - began).toBeLessThan(1_000);
    expect(Date.now() - began).toBeGreaterThan(20_000);
  });

  it('holds the bootstrap lock before it reads the version and sets the bounds of a try before the first step', async () => {
    const a = new Host('a');
    expect((await run(CHANGE)).code).toBe(EXIT_OK);
    const { session } = a.tries()[0];
    const texts = a.sent.filter(s => s.session === session).map(s => s.sql);
    const from = texts.map((sql, i) => ({ sql, i })).filter(({ sql }) => /^BEGIN\b/.test(sql)).map(({ i }) => i).filter(i => i < texts.findIndex(sql => /^ALTER TABLE smdb_data\./.test(sql))).at(-1)!;
    const before = texts.slice(from, texts.findIndex(sql => /^ALTER TABLE smdb_data\./.test(sql)));
    const lock = before.findIndex(sql => /advisory_xact_lock\(hashtext\('smdb_data_bootstrap'\)\)/.test(sql));
    expect(lock).toBeGreaterThan(0);
    expect(before.findIndex(sql => sql.includes("'schema_version'"))).toBeGreaterThan(lock);
    expect(before).toEqual(expect.arrayContaining([`SET LOCAL lock_timeout = '2s'`, `SET LOCAL idle_in_transaction_session_timeout = '2s'`]));
  });

  it("leaves this machine's reader row as the bot wrote it", async () => {
    const a = new Host('a');
    const reader = `schema_reader:${getNodeId()}`;
    a.store.set(reader, '{"v":10,"process":"p-0"}');
    expect((await run(CHANGE)).code).toBe(EXIT_OK);
    expect(a.store.meta.get(reader)?.value).toBe('{"v":10,"process":"p-0"}');
  });

  it('prints one JSON object under --json and when stdout is no terminal, and its line on stderr', async () => {
    for (const [argv, tty] of [[[...CHANGE, '--json'], true], [CHANGE, false]] as const) {
      new Host('a');
      const r = await run([...argv], { tty });
      expect({ code: r.code, err: r.err }).toEqual({ code: EXIT_OK, err: `smdb: ${CHANGED}` });
      expect(JSON.parse(r.out)).toEqual({ changed: true, from: 10, to: 12 });
      const again = await run([...argv], { tty });
      expect({ code: again.code, err: again.err }).toEqual({ code: EXIT_OK, err: `smdb: ${ALREADY}` });
      expect(JSON.parse(again.out)).toEqual({ changed: false, from: 12, to: 12 });
    }
  });

  it('what the shared code logs does not stand before the JSON object', async () => {
    new Host('a');
    const open = net.open!;
    net.open = async config => {
      console.log('[EnvLoader] a line of the shared code');
      return open(config);
    };
    const r = await run([...CHANGE, '--json']);
    expect(JSON.parse(r.out)).toEqual({ changed: true, from: 10, to: 12 });
    expect(r.err).toContain('[EnvLoader] a line of the shared code');
  });

  it('gives a store without a store id one, on a machine that records none', async () => {
    record({ live: 'postgres', storeId: null, flippedAt: 1 });
    const a = new Host('a', ROW_10, null);
    expect(await run(CHANGE)).toMatchObject({ code: EXIT_OK, out: CHANGED });
    expect(JSON.parse(a.store.meta.get('store_id')?.value ?? 'null')).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("changes a store that a migration made from this machine's", async () => {
    const a = new Host('a', ROW_10, 'store-2');
    a.store.set('store_lineage', JSON.stringify([STORE]));
    expect(await run(CHANGE)).toMatchObject({ code: EXIT_OK, out: CHANGED });
    expect(a.version()).toBe(ROW_12);
  });
});

describe('U11: nothing to change', () => {
  it('a database at the version already: says so, exits 0, and writes nothing', async () => {
    const a = new Host('a', ROW_12);
    expect(await run(CHANGE)).toMatchObject({ code: EXIT_OK, out: ALREADY });
    expect(a.writes()).toEqual([]);
    expect(a.version()).toBe(ROW_12);
  });

  it('a newer database that this version can read: names its version', async () => {
    const a = new Host('a', '{"v":13,"reads":10}');
    const r = await run(CHANGE);
    expect(r).toMatchObject({ code: EXIT_OK, out: 'The database holds schema version 13, which this version of the bot can read (its own is 12)\n' });
    expect(a.writes()).toEqual([]);
  });
});

describe('U11: a refusal', () => {
  const RESTORE = 'restore a backup made with this version, or run the version of the bot that made the database';
  const TABLES = ['guild_data', 'meta'];
  it.each<[string, (a: Host) => void, string, string[]]>([
    ['no step from its version', a => a.store.set('schema_version', '{"v":8}'),
      'the database holds schema version 8, and this version of the bot, which uses 12, has no step from it; nothing was changed', [RESTORE]],
    ['the layout that was taken back', a => a.store.set('schema_version', '{"v":11}'),
      'the database holds schema version 11, and this version of the bot, which uses 12, has no step from it; nothing was changed', [RESTORE]],
    ['a newer version that this one cannot read', a => a.store.set('schema_version', '{"v":14,"reads":13}'),
      'the database holds schema version 14, which a bot can read from schema version 13 on, and this version of the bot uses 12; nothing was changed',
      ['update the bot, or restore a backup made with this version']],
    ['a version row that is none', a => a.store.set('schema_version', '999'), 'the database holds schema version 999, and this bot reads only version 12', ['nothing was changed']],
    ['tables that the role does not own', a => { a.notOwned = TABLES; },
      "this bot's database role smdb_bot does not own smdb_data.guild_data, smdb_data.meta, so it can't change them to schema version 12; nothing was changed",
      TABLES.map(name => `ALTER TABLE smdb_data.${name} OWNER TO smdb_bot`)],
    ['a role without CREATE on the schema', a => { a.found = { schema_create: false }; },
      "this bot's database role smdb_bot lacks CREATE on the schema smdb_data, so it can't change the database to schema version 12; nothing was changed",
      ['GRANT CREATE ON SCHEMA smdb_data TO smdb_bot']],
    ['no store id, while this machine records one', a => { a.store.meta.delete('store_id'); },
      "the database's smdb_data holds schema version 10 but smdb_data.meta holds no store_id row, and this machine's /data/.backend.json records store store-1, so this bot can't confirm that this database holds that store",
      [`INSERT INTO smdb_data.meta (key, value) VALUES ('store_id', '"store-1"')`]],
    ['a server that is too old', a => { a.release = '120017'; },
      'the database server is PostgreSQL 12.17, and this bot needs PostgreSQL 13 or later; smdb_data was not read', ['upgrade the server to PostgreSQL 13 or later']],
  ])('%s: the reason whole and what to do, exit 1, nothing written', async (_name, prepare, reason, next) => {
    const a = new Host('a');
    prepare(a);
    const held = a.version();
    const r = await run(CHANGE);
    expectRefusal(r, reason, ...next);
    expect(a.writes()).toEqual([]);
    expect(a.version()).toBe(held);
    expect(a.closed).toBe(a.opened);
  });

  it('a step that the server refuses for good is not repeated', async () => {
    const a = new Host('a');
    a.store.onStep = () => serverError('42P07', 'relation "module_notes" already exists');
    const r = await run(CHANGE);
    expectRefusal(r, rolledBack('SQLSTATE 42P07: relation "module_notes" already exists'), 'correct what the message names');
    expect(a.tries()).toHaveLength(1);
    expectUnchanged(a);
  });

  it('a result that differs from a new store is rolled back, with the difference', async () => {
    const a = new Host('a');
    a.stray = true;
    const r = await run(CHANGE);
    expect(r).toMatchObject({ code: EXIT_ERR, out: '' });
    expect(r.said).toMatch(/^smdb: the change of the database to schema version 12 was rolled back \(the result differs from a new store: .*smdb_data\.stray\b.*\); it holds schema version 10 as before/);
    expect(a.tries()).toHaveLength(1);
    expect(a.sent.some(s => s.sql === 'COMMIT')).toBe(false);
    expectUnchanged(a);
  });
});

describe('U11: tries', () => {
  it('ends after the tenth try with the last cause, exit 1', async () => {
    const a = new Host('a');
    a.store.onStep = () => serverError('55P03', LOCK_TIMEOUT);
    const r = await run(CHANGE, { withinMs: 8 * MINUTE });
    expectRefusal(r, rolledBack(`10 tries failed, the last one because ${LOCK_TIMEOUT}`), 'correct what the message names');
    expect(a.tries()).toHaveLength(10);
    expectUnchanged(a);
  });

  it.each([
    ['a lock that was not given', () => serverError('55P03', LOCK_TIMEOUT)],
    ['a full disk', () => serverError('53100', 'could not extend file: No space left on device')],
    ['a connection that ended', lostConnection],
  ])('goes on after %s, each time at least 3.2 s later, and then changes the database', async (_name, failure) => {
    vi.mocked(Math.random).mockReturnValue(0);
    const a = new Host('a');
    let fails = 3;
    a.store.onStep = () => (fails-- > 0 ? failure() : undefined);
    const r = await run(CHANGE, { withinMs: 3 * MINUTE });
    expect(r).toMatchObject({ code: EXIT_OK, out: CHANGED });
    expect(a.version()).toBe(ROW_12);
    const tries = a.tries();
    expect(tries).toHaveLength(4);
    tries.slice(1).forEach((next, i) => { expect(next.from - tries[i].to).toBeGreaterThanOrEqual(3_200); });
    expect(a.closed).toBe(a.opened);
  });

  it('a COMMIT that the server refused is a failed try, not a change', async () => {
    const a = new Host('a');
    let fails = 1;
    a.commit = () => (fails-- > 0 ? { error: serverError('40001', 'could not serialize access'), landed: false } : undefined);
    expect(await run(CHANGE)).toMatchObject({ code: EXIT_OK, out: CHANGED });
    expect(a.tries()).toHaveLength(2);
  });

  it('a COMMIT answered with ROLLBACK is never told as a change', async () => {
    const a = new Host('a');
    a.commit = () => 'rolled-back';
    const r = await run(CHANGE, { withinMs: 8 * MINUTE });
    expect(r).toMatchObject({ code: EXIT_ERR, out: '' });
    expect(r.said).toContain('it holds schema version 10 as before');
    expectUnchanged(a);
  });

  it('finds between two tries that a bot changed the database', async () => {
    const a = new Host('a');
    a.store.onStep = () => serverError('55P03', LOCK_TIMEOUT);
    setTimeout(() => {
      a.store.onStep = null;
      a.store.set('schema_version', ROW_12);
    }, 2_000);
    vi.mocked(Math.random).mockReturnValue(0);
    expect(await run(CHANGE)).toMatchObject({ code: EXIT_OK, out: ALREADY });
    expect(a.tries()).toHaveLength(1);
  });
});

describe('U11: another process holds the bootstrap lock', () => {
  const HOLDER = "another bot process's schema check or a data migration";

  it('waits for it, says so once, and then changes the database in its first try', async () => {
    const a = new Host('a');
    a.lockedUntil = performance.now() + 20_000;
    const r = await run(CHANGE);
    expect(r).toMatchObject({ code: EXIT_OK, out: CHANGED, err: `[Data] Waiting for the bootstrap lock, held by ${HOLDER}\n` });
    expect(a.tries()).toHaveLength(1);
  });

  it('gives up after 300 s and names what holds it', async () => {
    const a = new Host('a');
    a.lockedUntil = Infinity;
    const r = await run(CHANGE, { withinMs: 6 * MINUTE });
    expectRefusal(r, `the database a.example:5432/bot could not be checked (the bootstrap lock stayed held for 300 s by ${HOLDER}); nothing was changed`);
    expect(a.writes()).toEqual([]);
    expectUnchanged(a);
  });
});

describe("U11: can't confirm", () => {
  it.each<[string, () => ReturnType<NonNullable<Host['commit']>>, string]>([
    ['is lost and it landed', () => ({ error: lostConnection(), landed: true }), ROW_12],
    ['is lost and it did not land', () => ({ error: lostConnection(), landed: false }), ROW_10],
    ['is the end of the session by the server', () => ({ error: Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01', severity: 'FATAL' }), landed: false }), ROW_10],
    ['never comes', () => 'hang', ROW_10],
  ])('the answer to COMMIT %s: says so, exits 1, and sends no second COMMIT', async (_name, commit, holds) => {
    const a = new Host('a');
    a.commit = commit;
    const r = await run(CHANGE, { withinMs: 5 * MINUTE });
    expect({ code: r.code, out: r.out, said: r.said }).toEqual({ code: EXIT_ERR, out: '', said: CANT_CONFIRM });
    expect(a.sent.filter(s => s.sql === 'COMMIT')).toHaveLength(1);
    expect(a.closed).toBe(a.opened);
    expect(a.version()).toBe(holds);
    a.commit = null;
    expect(await run(CHANGE)).toMatchObject({ code: EXIT_OK, out: holds === ROW_12 ? ALREADY : CHANGED });
  });
});

describe('U11: which database', () => {
  const refusedList = (r: Ran, reason: string) => expectRefusal(r, reason, 'nothing was changed');

  it('one that does not answer', async () => {
    refusedList(await run(CHANGE), 'No database in DATA_BACKEND_URL answers (a.example:5432/bot: unreachable (ECONNREFUSED))');
  });

  it('one that refuses the login, as in maintenance', async () => {
    new Host('a').connectError = Object.assign(new Error('role "bot" is not permitted to log in'), { code: '28000', severity: 'FATAL' });
    refusedList(await run(CHANGE), "Every database in DATA_BACKEND_URL that answers refuses the bot's login (SQLSTATE 28000); the Bot Manager blocks the login during maintenance");
  });

  it('a list with a copy first: the one that accepts writes is changed, and the copy is sent no change', async () => {
    vi.stubEnv('DATA_BACKEND_URL', `${A},${B}`);
    const a = new Host('a');
    a.copy = true;
    const b = new Host('b');
    expect(await run(CHANGE)).toMatchObject({ code: EXIT_OK, out: CHANGED });
    expect(b.version()).toBe(ROW_12);
    expect(a.sent.map(s => s.sql).filter(isWrite)).toEqual([]);
    expectUnchanged(a);
  });

  it('a list with no database that accepts writes', async () => {
    vi.stubEnv('DATA_BACKEND_URL', `${A},${B}`);
    const both = [new Host('a'), new Host('b')];
    for (const host of both) host.copy = true;
    refusedList(await run(CHANGE), 'No address in DATA_BACKEND_URL reaches a database that accepts writes at main generation 0: a.example:5432/bot is a live copy, b.example:5432/bot is a live copy');
    expect(everyStatement().map(s => s.sql).filter(isWrite)).toEqual([]);
    expectUnchanged(...both);
  });

  it("another bot's store", async () => {
    const a = new Host('a', ROW_10, 'store-2');
    refusedList(await run(CHANGE), "No database in DATA_BACKEND_URL can be used (a.example:5432/bot: another bot's store (store-2))");
    expect(a.sent.map(s => s.sql).filter(isWrite)).toEqual([]);
    expectUnchanged(a);
  });

  it("a list whose accepting database holds another bot's store, beside a copy of this one", async () => {
    vi.stubEnv('DATA_BACKEND_URL', `${A},${B}`);
    const a = new Host('a');
    a.copy = true;
    const b = new Host('b', ROW_10, 'store-2');
    const r = await run(CHANGE);
    expect(r).toMatchObject({ code: EXIT_ERR, out: '' });
    expect(r.said).toContain('nothing was changed');
    expect(r.err).toMatch(/b\.example:5432\/bot\b.*another bot's store \(store-2\)/);
    expect(everyStatement().map(s => s.sql).filter(isWrite)).toEqual([]);
    expectUnchanged(a, b);
  });

  it('a database without a store: refused, and none is made', async () => {
    const a = new Host('a', null, null);
    a.found = { schema_exists: false, schema_usage: null, schema_create: null, relations: [], meta: null };
    const r = await run(CHANGE);
    expect(r).toMatchObject({ code: EXIT_ERR, out: '' });
    expect(r.said).toMatch(/holds no store|holds no tables/);
    expect(a.writes()).toEqual([]);
    expect(a.store.meta.size).toBe(0);
  });

  it.each<[string, () => void, string]>([
    ['the marker is gone beside a migration', () => {
      record(null);
      fs.writeFileSync(JOURNAL, JSON.stringify({ jobId: 'job-1', to: 'postgres', stage: 'env', result: 'done', startedAt: 1 }));
    }, `can't confirm which store holds the data: ${MARKER} is missing beside ${JOURNAL}`],
    ['the marker names files and server folders stand in /data', () => {
      record({ live: 'file', storeId: null, flippedAt: 1 });
      fs.mkdirSync(GUILD_FOLDER, { recursive: true });
      fs.writeFileSync(path.join(GUILD_FOLDER, 'a.json'), '{}');
    }, 'guild data lives in files under '],
    ['the marker names Postgres and DATA_BACKEND is file', () => { setBackendKind('file'); },
      "this deployment's data lives in postgres but DATA_BACKEND is file; set DATA_BACKEND back to postgres"],
  ])("a bot whose start refuses before it opens a database (%s): its reason, and no connection, also to another bot's store", async (_name, prepare, reason) => {
    prepare();
    const marker = () => (fs.existsSync(MARKER) ? fs.readFileSync(MARKER, 'utf8') : null);
    const before = marker();
    const a = new Host('a', ROW_10, 'store-2');
    refusedList(await run(CHANGE), reason);
    refusedList(await run(ASK), reason);
    expect(a.opened).toBe(0);
    expectUnchanged(a);
    expect(marker()).toBe(before);
  });

  it('a bot on JSON files, also with an address set: opens no connection', async () => {
    record({ live: 'file', storeId: null, flippedAt: 1 });
    setBackendKind('file');
    const a = new Host('a');
    expectRefusal(await run(CHANGE), 'this bot keeps its data in files, so it has no database to change');
    expectRefusal(await run(ASK), 'this bot keeps its data in files, so it has no database to change');
    expect(a.opened).toBe(0);
  });

  it('no address', async () => {
    vi.stubEnv('DATA_BACKEND_URL', '');
    refusedList(await run(CHANGE), 'DATA_BACKEND_URL is not set');
  });
});

describe('U11: the command line', () => {
  it('takes no arguments', async () => {
    const a = new Host('a');
    const r = await run([...CHANGE, 'extra']);
    expect({ code: r.code, said: r.said }).toEqual({ code: EXIT_USAGE, said: 'smdb: data change-schema takes no arguments\n' });
    expect(a.opened).toBe(0);
  });

  /** smdb.ts itself, whose main() runs when it is imported; its first exit is the command's. */
  async function smdb(argv: string[]): Promise<Ran> {
    vi.useRealTimers();
    vi.resetModules();
    const got = capture({ tty: true });
    const before = process.argv;
    ends.push(() => { process.argv = before; });
    process.argv = [before[0], 'smdb', ...argv];
    let result: Ran | undefined;
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      if (result) return;
      result = ran(code, { ...got });
      throw new Exit(code);
    }) as never);
    await import('../../src/cli/smdb');
    await vi.waitFor(() => expect(result).toBeDefined());
    await turns(5);
    return result!;
  }

  it('an unknown flag is refused before anything is opened', async () => {
    const a = new Host('a');
    const r = await smdb([...ASK, '--backup-mad']);
    expect({ code: r.code, said: r.said }).toEqual({ code: EXIT_USAGE, said: "smdb: unknown flag: --backup-mad (try 'smdb --help')\n" });
    expect(a.opened).toBe(0);
  });

  it('smdb knows --backup-made and reaches the command', async () => {
    record({ live: 'file', storeId: null, flippedAt: 1 });
    setBackendKind('file');
    const r = await smdb(CHANGE);
    expectRefusal(r, 'this bot keeps its data in files, so it has no database to change');
  });

  it('the help lists the command under Data', async () => {
    const lines = (await smdb(['--help'])).out.split('\n');
    const data = lines.slice(lines.findIndex(line => line.startsWith('Data:')), lines.findIndex(line => line.startsWith('Backups:'))).join('\n');
    expect(data).toContain('data provision');
    expect(data).toMatch(/\bdata change-schema \[?--backup-made\b/);
  });
});

describe('later.md point 6: the premium settings of a database whose version the bot cannot use', () => {
  const NO_STEP = 'the database holds schema version 8, and this version of the bot, which uses 10, has no step from it';
  const TOO_NEW = 'the database holds schema version 13, which a bot can read from schema version 12 on, and this version of the bot uses 10';
  const OLDER = 'the database holds schema version 10, and this version of the bot changes it to 12 at its next start in Running';
  const upper = (text: string) => `${text[0].toUpperCase()}${text.slice(1)}.`;
  const setTier = () => applySharedOp({ op: 'premium.setTier', args: { args: [] } });

  beforeEach(() => {
    vi.useRealTimers();
    for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
    premium.refresh = { ok: true };
    premium.journal = { ok: true };
  });

  const CAUSES: Array<[string, string, string]> = [
    ['no step from it', `${NO_STEP}; nothing was changed`, upper(NO_STEP)],
    ['too new', `${TOO_NEW}; nothing was changed`, upper(TOO_NEW)],
    ['older', OLDER, upper(OLDER)],
    ['waiting for its backup', 'it waits for the backup that is made before its database is changed to schema version 12', 'The bot waits for the backup that is made before its database is changed to schema version 12.'],
    ['being changed', 'it changes its database to schema version 12', 'The bot changes its database to schema version 12.'],
  ];
  it.each(CAUSES)('%s: the answer gives that reason and no retry', async (_name, cause, answer) => {
    const expected = { ok: false, code: 'failed', refreshFailed: true, error: `Can't read the current premium settings from the database; nothing was saved. ${answer}` };
    premium.refresh = { ok: false, cause: `data backend unreachable (${cause})` };
    expect(await setTier()).toEqual(expected);
    premium.refresh = { ok: false, cause };
    expect(await setTier()).toEqual(expected);
    premium.refresh = { ok: true };
    premium.journal = { ok: false, cause };
    expect(await setTier()).toEqual(expected);
  });

  it('a database that does not answer keeps its text, with the retry', async () => {
    premium.refresh = { ok: false, cause: 'connect ECONNREFUSED 10.0.0.1:5432' };
    expect(await setTier()).toMatchObject({ error: "Can't reach the database to read the current premium settings (connect ECONNREFUSED 10.0.0.1:5432); nothing was saved. Try again in a moment." });
  });
});
