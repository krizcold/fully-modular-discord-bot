import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import { GenericContainer, Network, Wait, type StartedNetwork, type StartedTestContainer } from 'testcontainers';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { PostgresBackend } from '../../src/bot/internalSetup/utils/dataBackends/postgresBackend';
import { _setSchemaSpec, type SchemaSpec } from '../../src/bot/internalSetup/utils/dataBackends/schemaSteps';
import { setBackendKind } from '../helpers/backendKind';
import { fixedChooser } from '../helpers/fixedDatabase';
import { FakeHost, freshJsonBot, JOURNAL, MARKER, readJson, root, snapshotRoot, useDatabaseUrl, why } from '../helpers/migrationRig';
import { LAYOUT_12, ROW_10, ROW_12 } from '../helpers/nb157Layout';
import { emptySessions, makeTemplate, newDatabase, poolOf, shapeSchemas, stopNb16Rig, storeSnapshot, urlOf, type Nb16Rig } from '../helpers/nb16Rig';
import { seedShared, sharedFiles, sharedOpts } from '../helpers/nb6MigrateRig';
import { realService } from '../helpers/pgMigrationRig';
import { POSTGRES_IMAGE } from '../helpers/postgres';
import { PG_READY_MS, TIME_SCALE } from '../helpers/time.mjs';

// NB157 P14 and P15 on real Postgres: a migration away from a database of another schema version, and
// `smdb data change-schema` through the command line's own parser and dispatcher beside the product's own start.

// The product's start is read up to the data layer's verdict: Discord then refuses the token, so no shard is taken.
vi.mock('../../src/bot/internalSetup/fleet/placement', async orig => ({ ...(await orig<any>()), fetchGatewayInfoResult: async () => ({ info: null, error: 'HTTP 401' }) }));
vi.mock('../../src/bot/internalSetup/ingest/ingestService', () => ({
  getIngestService: () => ({ setShardPlan: () => undefined, isStarted: () => false, getClient: () => null, setIdentifyThrottler: () => undefined }),
}));

const PG_IMAGE = process.env.SMDB_TEST_PG_IMAGE || POSTGRES_IMAGE;
const T = 3 * PG_READY_MS + 240_000 * TIME_SCALE;
const G = '880000000000000181';

const BY_HAND = 'make a backup of the database, set the bot to Off, update it, set it to Running, then run smdb data change-schema --backup-made in its console';
const VERSIONS = 'the database holds schema version 10 and this version of the bot uses 12';
const W1 = `${VERSIONS}. The bot of the machine whose Bot Manager runs that database changes it: update the bot there first, then this one. When no Bot Manager runs it: ${BY_HAND}`;
const NO_SPACE = 'there is not enough free disk space for a dump';
const W2 = `no backup of the database could be made (${NO_SPACE}), so it was not changed. It holds schema version 10 and this version of the bot uses 12. When the Bot Manager can't make one: ${BY_HAND}`;
const NO_MANAGER = `${VERSIONS}. This bot has no Bot Manager to make the backup that comes first, so nothing was changed`;
const NO_READER = `${VERSIONS}. smdb_data.meta has no schema_reader row of this machine, so the bot can't confirm that the version before could be put back after the change, and nothing was changed. To change it: ${BY_HAND}`;

const CHANGED = 'changed from schema version 10 to 12. A bot that waits for this goes on by itself; restart one that stopped trying';
const ALREADY = 'already at schema version 12';
const BACKUP_FIRST = /make a backup of the database first, then run it again with --backup-made\.?$/;
const NOTE = 'The database was changed from schema version 10 to 12 for this version';

const OLDER_SOURCE = 'The database holds schema version 10 and this version of the bot uses 12; start the bot once in Running, which changes it, then run the migration again';
const NEWER_SOURCE = 'The database holds schema version 12 and this version of the bot uses 10; this version of the bot would leave out what version 12 added; update the bot first';

/** The bot looks at its database every 5 s; the rest is for the check of the store that follows. */
const SERVES_WITHIN_MS = 5_000 + 1_000 * TIME_SCALE;

const MANAGER_ENV = ['BOT_MANAGER_INTERNAL_URL', 'BOT_ID', 'BOT_MANAGER_UPDATE_TOKEN'] as const;

let rig: Nb16Rig;
const ending: Array<() => Promise<unknown>> = [];

async function startServer(container: Nb16Rig['container']): Promise<Nb16Rig> {
  const admin = new Pool({ connectionString: container.getConnectionUri(), max: 4 });
  admin.on('error', () => undefined);
  const made: Nb16Rig = { container, admin, pools: new Map() };
  await makeTemplate(made);
  return made;
}

beforeAll(async () => {
  rig = await startServer(await new PostgreSqlContainer(PG_IMAGE).start());
}, PG_READY_MS + 240_000 * TIME_SCALE);
afterAll(async () => { await stopNb16Rig(rig); });
beforeEach(() => {
  for (const name of MANAGER_ENV) delete process.env[name];
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(async () => {
  await endAll();
  _setSchemaSpec(null);
  delete process.env.DATA_BACKEND_URL;
  for (const name of MANAGER_ENV) delete process.env[name];
  vi.restoreAllMocks();
});

async function endAll(): Promise<void> {
  for (const end of ending.splice(0).reverse()) await end();
}

/** Runs a part of a case as the version of the bot that has this layout; null is the product's own, 10. */
async function as<X>(spec: SchemaSpec | null, run: () => Promise<X>): Promise<X> {
  _setSchemaSpec(spec);
  try {
    return await run();
  } finally {
    _setSchemaSpec(null);
  }
}

const metaValue = async (pool: Pool, key: string): Promise<string | undefined> => (await pool.query('SELECT value FROM smdb_data.meta WHERE key = $1', [key])).rows[0]?.value;
const versionRow = (pool: Pool) => metaValue(pool, 'schema_version');

/** PostgreSQL 18 also keeps relallfrozen by itself, which the rig's own list does not name. */
async function snapshot(pool: Pool): Promise<unknown> {
  return JSON.parse(JSON.stringify(await storeSnapshot(pool)).replace(/\\"relallfrozen\\": -?\d+, /g, ''));
}

// ---------------------------------------------------------------------------------------------------------------------

describe('P14: a migration and the schema version', () => {
  let jobs = 0;
  /** One migration by the bot's own service, with every session of the test on that database ended before it. */
  async function migrate(db: string, to: 'postgres' | 'file', spec: SchemaSpec | null): Promise<any> {
    await emptySessions(rig, db);
    useDatabaseUrl(urlOf(rig, db));
    return as(spec, async () => {
      const service = realService(new FakeHost(), sharedOpts);
      const answer = await service.post({ jobId: `job-nb157-p14-${++jobs}`, to });
      expect(answer.body, why(answer)).toMatchObject({ success: true, state: 'started' });
      await service.idle();
      return service.status().body.job;
    });
  }

  /** A bot of this version whose data a migration of its own moved into the database. */
  async function movedToPostgres(db: string, spec: SchemaSpec | null): Promise<void> {
    await newDatabase(rig, db, 'empty');
    freshJsonBot();
    seedShared(G);
    const job = await migrate(db, 'postgres', spec);
    expect(job, why(job)).toMatchObject({ state: 'done' });
    expect(readJson(MARKER)).toMatchObject({ live: 'postgres' });
  }

  /** Every file under /data but the journal, which holds the refusal itself. */
  function files(): Record<string, string> {
    const all = snapshotRoot();
    delete all[path.basename(JOURNAL)];
    return all;
  }

  it.each([
    ['10 by a bot that uses 12', 'nb157d_older', null, ROW_10, LAYOUT_12, OLDER_SOURCE],
    ['12 by a bot that uses 10', 'nb157d_newer', LAYOUT_12, ROW_12, null, NEWER_SOURCE],
  ])('to JSON files from a database of version %s: refused before a file is written and before the source changes', async (_name, db, maker, row, mover, text) => {
    await movedToPostgres(db, maker);
    const pool = poolOf(rig, db);
    expect(await versionRow(pool)).toBe(row);
    if (maker) await pool.query('UPDATE smdb_data.shared_modules SET pinned = true');
    const store = await snapshot(pool);
    const data = files();

    const job = await migrate(db, 'file', mover);

    expect(job, why(job)).toMatchObject({ state: 'failed', stage: 'checking', error: text });
    expect(files()).toEqual(data);
    expect(await snapshot(poolOf(rig, db))).toEqual(store);
  }, T);

  it('to JSON files from a database of the bot\'s own version 12: done, with every file as it was', async () => {
    const db = 'nb157d_same';
    await movedToPostgres(db, LAYOUT_12);
    const job = await migrate(db, 'file', LAYOUT_12);
    expect(job, why(job)).toMatchObject({ state: 'done' });
    expect(readJson(MARKER)).toMatchObject({ live: 'file' });
    for (const [file, bytes] of Object.entries(sharedFiles())) expect(fs.readFileSync(file).equals(bytes), file).toBe(true);
    expect(fs.readFileSync(path.join(root, G, 'm', 'a.json'), 'utf8')).toBe('{"g":1}');
  }, T);

  it.each([
    ['10', 'nb157d_to10', null, ROW_10],
    ['12', 'nb157d_to12', LAYOUT_12, ROW_12],
  ])('to Postgres by a bot that uses %s: the new store holds its version row, and that bot serves it unchanged', async (_name, db, spec, row) => {
    await movedToPostgres(db, spec);
    const pool = poolOf(rig, db);
    expect(await versionRow(pool)).toBe(row);
    await as(spec, async () => {
      const backend = new PostgresBackend({ chooser: fixedChooser(urlOf(rig, db)), nodeId: 'n-main' });
      ending.push(() => backend.stop());
      backend.start();
      expect(await backend.provisionVerdict()).toEqual({ state: 'provisioned' });
      await endAll();
    });
    expect(await versionRow(pool)).toBe(row);
    expect(await metaValue(pool, 'schema_change')).toBeUndefined();
  }, T);
});

// ---------------------------------------------------------------------------------------------------------------------

describe('P15: smdb data change-schema beside the bot', () => {
  interface Asked { path: string; body: { ask?: string } }
  const manager = { asked: [] as Asked[], answer: {} as Record<string, unknown>, url: '', server: null as http.Server | null };

  beforeAll(async () => {
    const server = http.createServer((req, res) => {
      let text = '';
      req.on('data', chunk => { text += chunk; });
      req.on('end', () => {
        const known = String(req.url).endsWith('/schema-backup');
        if (known) manager.asked.push({ path: String(req.url), body: JSON.parse(text || '{}') });
        res.writeHead(known ? 200 : 404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(known ? { success: true, ...manager.answer } : { success: false, error: 'Not found' }));
      });
    });
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => resolve()); });
    manager.server = server;
    manager.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => { manager.server?.close(); });
  beforeEach(() => { manager.asked.length = 0; });

  /** Read by src/updater when a bot process starts. */
  function withManager(answer: Record<string, unknown>): void {
    manager.answer = answer;
    process.env.BOT_MANAGER_INTERNAL_URL = manager.url;
    process.env.BOT_ID = 'bot-157';
    process.env.BOT_MANAGER_UPDATE_TOKEN = 'nb157-token';
  }

  // The bot and the command, each on modules of its own as two processes have them, with one /data between them.

  interface Product {
    status(): { state: string; refusalReason: string | null; work: { state: string; text: string } | null };
    /** What the bot reports once it is online without a shard. */
    online(): { state: string; detail?: string };
  }

  async function productStart(address: string, spec: SchemaSpec | null): Promise<Product> {
    vi.resetModules();
    const steps = await import('../../src/bot/internalSetup/utils/dataBackends/schemaSteps');
    const { initDataBackendLayer, getDataBootStatus } = await import('../../src/bot/internalSetup/utils/dataBackends/boot');
    const { getGuildDataBackend } = await import('../../src/bot/internalSetup/utils/dataManager');
    const state = await import('../../src/bot/internalSetup/fleet/discordState');
    const { bootShards } = await import('../../src/bot/internalSetup/fleet/shardBoot');
    steps._setSchemaSpec(spec);
    setBackendKind('postgres');
    process.env.DATA_BACKEND_URL = address;
    initDataBackendLayer();
    const backend = getGuildDataBackend() as unknown as PostgresBackend;
    void bootShards().catch(() => undefined);
    ending.push(async () => {
      await backend.stop();
      state._resetDiscordState();
    });
    return {
      status: getDataBootStatus,
      online: () => {
        state.noteTokenRefused(false);
        state.noteEmptyPlan();
        state.noteBootEnded();
        return state.discordState();
      },
    };
  }

  async function untilState(product: Product, state: 'serving' | 'refused'): Promise<void> {
    await vi.waitFor(() => { expect(product.status().state).toMatch(/^(serving|refused)$/); }, { timeout: PG_READY_MS, interval: 50 });
    expect(product.status()).toMatchObject({ state });
  }

  interface Ran { code: number | undefined; out: string; err: string }
  class Exit extends Error {
    constructor(readonly code: number | undefined) { super(`exit ${code}`); }
  }

  /** `smdb <argv>` as src/cli/smdb.ts runs it, on a terminal, by a version of the bot with this layout. */
  async function smdbOf(spec: SchemaSpec): Promise<(...argv: string[]) => Promise<Ran>> {
    vi.resetModules();
    const steps = await import('../../src/bot/internalSetup/utils/dataBackends/schemaSteps');
    const { dispatch } = await import('../../src/cli/commands');
    const { parseArgs, unknownFlags } = await import('../../src/cli/args');
    const { fail, EXIT_USAGE } = await import('../../src/cli/output');
    steps._setSchemaSpec(spec);
    const client = { request: async () => { throw new Error('the command asked the web UI'); } } as unknown as Parameters<typeof dispatch>[0];
    return async (...argv) => {
      const ran: Ran = { code: undefined, out: '', err: '' };
      const spies = [
        vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Exit(code); }) as never),
        vi.spyOn(process.stdout, 'write').mockImplementation(((text: unknown) => { ran.out += String(text); return true; }) as never),
        vi.spyOn(process.stderr, 'write').mockImplementation(((text: unknown) => { ran.err += String(text); return true; }) as never),
      ];
      const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true, writable: true });
      try {
        const { positionals, flags } = parseArgs(argv);
        const unknown = unknownFlags(flags);
        if (unknown.length > 0) fail(`unknown flag: ${unknown.map(f => `--${f}`).join(', ')}`, EXIT_USAGE);
        await dispatch(client, positionals, flags);
      } catch (error) {
        if (!(error instanceof Exit)) throw error;
        ran.code = error.code;
      } finally {
        for (const spy of spies) spy.mockRestore();
        if (tty) Object.defineProperty(process.stdout, 'isTTY', tty);
        else delete (process.stdout as { isTTY?: boolean }).isTTY;
      }
      return ran;
    };
  }

  const COMMAND = ['data', 'change-schema'];
  const BACKUP_MADE = [...COMMAND, '--backup-made'];

  const KEPT = ['guild_data', 'guild_append', 'shared_docs', 'shared_modules'];
  /** The rows of the server's data and the shared data, without the columns that layout 12 adds. */
  async function dataRows(pool: Pool): Promise<Record<string, unknown[]>> {
    const out: Record<string, unknown[]> = {};
    for (const table of KEPT) out[table] = (await pool.query(`SELECT to_jsonb(x) - 'pinned' AS r FROM smdb_data.${table} x ORDER BY 1`)).rows.map(r => r.r);
    return out;
  }

  interface Made { pool: Pool; url: string; nodeId: string; rows: Record<string, unknown[]> }
  /** A store with rows that this machine's bot of version 10 served and ended, and that machine's /data. */
  async function servedBy10(server: Nb16Rig, db: string): Promise<Made> {
    const pool = await newDatabase(server, db, 'store');
    const url = urlOf(server, db);
    await pool.query(`INSERT INTO smdb_data.guild_data (guild_id, module, filename, doc) VALUES ($1, 'm', 'a.json', '{"from":"ten"}')`, [G]);
    await pool.query(`INSERT INTO smdb_data.guild_append (guild_id, module, filename, chunk) VALUES ($1, 'm', 's.jsonl', E'one\\n')`, [G]);
    await pool.query(`INSERT INTO smdb_data.shared_docs (key, body, sha, rev, updated_by) VALUES ('global/m/d.json', '{}', 's1', 1, 'OLD')`);
    await pool.query(`INSERT INTO smdb_data.shared_modules (module, sha, rev, file_count, bytes, updated_by) VALUES ('mod', 's1', 1, 1, 1, 'OLD')`);
    for (const name of fs.readdirSync(root)) fs.rmSync(path.join(root, name), { recursive: true, force: true });
    fs.writeFileSync(MARKER, JSON.stringify({ live: 'postgres', storeId: null, flippedAt: 1 }));
    await untilState(await productStart(url, null), 'serving');
    await endAll();
    expect(await versionRow(pool)).toBe(ROW_10);
    expect(readJson(MARKER).storeId).toBe(JSON.parse(String(await metaValue(pool, 'store_id'))));
    const { nodeId } = readJson(path.join(root, 'global', 'fleet', 'node.json')) as { nodeId: string };
    expect(await metaValue(pool, `schema_reader:${nodeId}`)).toMatch(/^\{"v":10,/);
    return { pool, url, nodeId, rows: await dataRows(pool) };
  }

  /** The command said that it changed the store, and it did: the version, the record of a person's backup, every row. */
  async function expectChanged(made: Made, ran: Ran): Promise<void> {
    expect(ran.code, why(ran)).toBe(0);
    expect(ran.out).toContain(CHANGED);
    expect(await versionRow(made.pool)).toBe(ROW_12);
    expect(JSON.parse(String(await metaValue(made.pool, 'schema_change')))).toMatchObject({ from: 10, to: 12, node: made.nodeId, backup: null });
    expect(await dataRows(made.pool)).toEqual(made.rows);
    expect(await shapeSchemas(made.pool)).toEqual([]);
  }

  async function untilWaiting(bot: Product, text: string): Promise<void> {
    await vi.waitFor(() => { expect(bot.status()).toMatchObject({ state: 'starting', work: { state: 'waiting', text } }); }, { timeout: PG_READY_MS, interval: 50 });
  }

  async function servesInTime(bot: Product, ran: Ran, since: number, name: string): Promise<void> {
    expect(ran.code, why(ran)).toBe(0);
    await untilState(bot, 'serving');
    const took = Math.round(performance.now() - since);
    process.stdout.write(`[P15] ${name}: the bot served ${took} ms after the command ended\n`);
    expect(took).toBeLessThan(SERVES_WITHIN_MS);
  }

  /** The bot says that its database was changed, and names no backup, since a person made it. */
  async function expectNote(bot: Product): Promise<void> {
    await vi.waitFor(() => { expect(bot.online()).toMatchObject({ state: 'online', detail: expect.stringContaining(NOTE) }); }, { timeout: 30_000 * TIME_SCALE, interval: 100 });
    expect(bot.online().detail).not.toContain('The backup made before it');
  }

  it.each([
    ['W1', 'nb157d_w1', { state: 'other-database' }, W1],
    ['W2', 'nb157d_w2', { state: 'refused', reason: NO_SPACE }, W2],
  ])('a bot that waits in %s: without the flag nothing changes; with it the store is changed and the bot serves without a restart', async (name, db, answer, text) => {
    const made = await servedBy10(rig, db);
    const smdb = await smdbOf(LAYOUT_12);
    withManager(answer);
    const bot = await productStart(made.url, LAYOUT_12);
    await untilWaiting(bot, text);
    const before = await snapshot(made.pool);

    const asked = await smdb(...COMMAND);
    const said = `${asked.out}${asked.err}`.trim();
    expect(said).toMatch(BACKUP_FIRST);
    expect(said).toContain('schema version 10');
    expect(said).toMatch(/\b12\b/);
    expect(asked.code).not.toBe(0);
    expect(await snapshot(made.pool)).toEqual(before);
    expect(bot.status()).toMatchObject({ state: 'starting', work: { state: 'waiting', text } });

    const ran = await smdb(...BACKUP_MADE);
    const ended = performance.now();
    await servesInTime(bot, ran, ended, name);
    await expectChanged(made, ran);
    await expectNote(bot);
    expect(new Set(manager.asked.map(a => a.body.ask)).size).toBe(1);

    const change = async () => (await made.pool.query(`SELECT key, value, updated_at FROM smdb_data.meta WHERE key IN ('schema_version', 'schema_change') ORDER BY key`)).rows;
    const first = await change();
    const again = await smdb(...BACKUP_MADE);
    expect(again, why(again)).toMatchObject({ code: 0, out: expect.stringContaining(ALREADY) });
    expect(await change()).toEqual(first);
    expect(bot.status().state).toBe('serving');
  }, T);

  it('a bot with no manager: refused; the command changes the store, and the next start serves', async () => {
    const made = await servedBy10(rig, 'nb157d_alone');
    const smdb = await smdbOf(LAYOUT_12);
    const bot = await productStart(made.url, LAYOUT_12);
    await untilState(bot, 'refused');
    expect(bot.status().refusalReason).toBe(NO_MANAGER);

    await expectChanged(made, await smdb(...BACKUP_MADE));
    expect(bot.status().state).toBe('refused');
    await endAll();
    const next = await productStart(made.url, LAYOUT_12);
    await untilState(next, 'serving');
    await expectNote(next);
    expect(manager.asked).toEqual([]);
  }, T);

  it('no schema_reader row of this machine: the bot refuses and asks for no backup; the command does not need the row, and the next start serves', async () => {
    const made = await servedBy10(rig, 'nb157d_noreader');
    await made.pool.query(`DELETE FROM smdb_data.meta WHERE key LIKE 'schema\\_reader:%'`);
    const smdb = await smdbOf(LAYOUT_12);
    withManager({ state: 'refused', reason: NO_SPACE });
    const bot = await productStart(made.url, LAYOUT_12);
    await untilState(bot, 'refused');
    expect(bot.status().refusalReason).toBe(NO_READER);

    await expectChanged(made, await smdb(...BACKUP_MADE));
    await endAll();
    const next = await productStart(made.url, LAYOUT_12);
    await untilState(next, 'serving');
    await expectNote(next);
    expect(await metaValue(made.pool, `schema_reader:${made.nodeId}`)).toMatch(/^\{"v":12,/);
    expect(manager.asked).toEqual([]);
  }, T);

  it("another bot's store: refused when it is the only address, and left as it was when this machine's store stands behind it in the list", async () => {
    const theirs = await newDatabase(rig, 'nb157d_theirs', 'store');
    await theirs.query(`UPDATE smdb_data.meta SET value = '"store-theirs"' WHERE key = 'store_id'`);
    const theirUrl = urlOf(rig, 'nb157d_theirs');
    const made = await servedBy10(rig, 'nb157d_mine');
    const before = await snapshot(theirs);
    const mine = await snapshot(made.pool);
    const smdb = await smdbOf(LAYOUT_12);

    process.env.DATA_BACKEND_URL = theirUrl;
    const refused = await smdb(...BACKUP_MADE);
    expect(refused.code, why(refused)).toBe(1);
    expect(refused.err).toContain('store-theirs');
    expect(refused.out).not.toContain(CHANGED);
    expect(await snapshot(theirs)).toEqual(before);
    expect(await snapshot(made.pool)).toEqual(mine);

    process.env.DATA_BACKEND_URL = `${theirUrl},${made.url}`;
    await expectChanged(made, await smdb(...BACKUP_MADE));
    expect(await snapshot(theirs)).toEqual(before);
  }, T);

  describe('a list with one main and one copy', () => {
    let network: StartedNetwork;
    let main: Nb16Rig;
    let copy: StartedTestContainer;

    beforeAll(async () => {
      network = await new Network().start();
      const primary = await new PostgreSqlContainer(PG_IMAGE).withNetwork(network).withNetworkAliases('primary').start();
      // md5 also takes the SCRAM passwords of PostgreSQL 14 and later; 13 stores an MD5 one.
      await primary.exec(['sh', '-c', 'echo "host replication all all md5" >> "$PGDATA/pg_hba.conf"']);
      main = await startServer(primary);
      await main.admin.query('SELECT pg_reload_conf()');
      copy = await new GenericContainer(PG_IMAGE)
        .withNetwork(network)
        .withEnvironment({ PGPASSWORD: primary.getPassword(), POSTGRES_PASSWORD: primary.getPassword() })
        .withExposedPorts(5432)
        .withEntrypoint(['sh', '-c'])
        .withCommand([`mkdir -p "$PGDATA"; until pg_basebackup -h primary -p 5432 -U ${primary.getUsername()} -D "$PGDATA" -R -X stream -c fast; do sleep 1; done; exec docker-entrypoint.sh postgres`])
        .withWaitStrategy(Wait.forLogMessage(/ready to accept read[- ]only connections/))
        .withStartupTimeout(120_000 * TIME_SCALE)
        .start();
    }, PG_READY_MS + 240_000 * TIME_SCALE);
    afterAll(async () => {
      await copy?.stop();
      await stopNb16Rig(main);
      await network?.stop();
    });

    it('changes the main although the copy stands first; the copy follows, and the waiting bot serves without a restart', async () => {
      const db = 'nb157d_list';
      const made = await servedBy10(main, db);
      const address = new URL(made.url);
      address.hostname = copy.getHost();
      address.port = String(copy.getMappedPort(5432));
      const copyPool = new Pool({ connectionString: address.toString(), max: 2 });
      copyPool.on('error', () => undefined);
      ending.push(() => copyPool.end());
      const onCopy = async (expected: string) => vi.waitFor(async () => { expect(await versionRow(copyPool)).toBe(expected); }, { timeout: 60_000 * TIME_SCALE, interval: 200 });
      await onCopy(ROW_10);
      const smdb = await smdbOf(LAYOUT_12);
      withManager({ state: 'other-database' });
      const bot = await productStart(`${address.toString()},${made.url}`, LAYOUT_12);
      await untilWaiting(bot, W1);

      const ran = await smdb(...BACKUP_MADE);
      const ended = performance.now();
      await servesInTime(bot, ran, ended, 'a main and a copy');
      await expectChanged(made, ran);
      await expectNote(bot);

      await onCopy(ROW_12);
      expect((await copyPool.query('SELECT pg_is_in_recovery() AS copy')).rows).toEqual([{ copy: true }]);
      expect(await metaValue(copyPool, 'schema_change')).toBe(await metaValue(made.pool, 'schema_change'));
      expect(await dataRows(copyPool)).toEqual(made.rows);
      expect((await copyPool.query('SELECT module, pinned FROM smdb_data.shared_modules')).rows).toEqual([{ module: 'mod', pinned: false }]);
    }, T);
  });
});
