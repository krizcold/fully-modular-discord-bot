import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Pool } from 'pg';
import { getContainerRuntimeClient } from 'testcontainers';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ClaimStore } from '../../src/bot/internalSetup/fleet/claimStore';
import { showEntry } from '../../src/utils/databaseAddress';
import { fakeTieFile } from '../helpers/nb103TieFile';
import { copyStore, entryOf, liveDocs, provision, setGeneration, sleep, startBot, waitFor, type BotRun } from '../helpers/nb5Pg';
import { TIMINGS } from '../helpers/pgClaimRig';
import { startPostgres } from '../helpers/postgres';
import { PG_READY_MS, TIME_SCALE } from '../helpers/time.mjs';

// NB103 section 9, I1 to I4 [pg]: A and W are two mains of one store at generation 1, W promoted from a copy of A and
// holding a document A lacks. The bot is on A with an unsaved change when the tie latches it; then A falls silent, and
// nothing may reach W until one database holds a higher generation. The bot's role is no superuser, as in production.

const STORE = 'store-nb103';
const G = '880000000000010301';
const P = { nodeId: 'node-a', claim: 40, processId: 'p-a', shardId: 0, shardCount: 1 };
const ROLE = 'smdb_nb103_bot';
const TABLES = ['meta', 'guild_ownership', 'shard_claims', 'guild_data', 'guild_append', 'guild_data_graveyard'];
let a: StartedPostgreSqlContainer;
let w: StartedPostgreSqlContainer;
let directA: Pool;
let directW: Pool;
let entryA: string;
let entryW: string;
let bot: BotRun | null = null;
let restarted: Pick<BotRun, 'chooser' | 'stop'> | null = null;
let aPaused = false;
let aGone = false;

const containerA = async () => (await getContainerRuntimeClient()).container.getById(a.getId());

async function pauseA(): Promise<void> {
  await (await containerA()).pause();
  aPaused = true;
}

async function unpauseA(): Promise<void> {
  if (!aPaused) return;
  await (await containerA()).unpause();
  aPaused = false;
}

beforeAll(async () => {
  [a, w] = await Promise.all([startPostgres(), startPostgres()]);
  entryA = entryOf(a, { user: ROLE, password: 'pw' });
  entryW = entryOf(w, { user: ROLE, password: 'pw' });
  directA = new Pool({ connectionString: entryOf(a), max: 4 });
  directW = new Pool({ connectionString: entryOf(w), max: 4 });
  for (const [pool, container] of [[directA, a], [directW, w]] as const) {
    pool.on('error', () => undefined);
    await pool.query(`CREATE ROLE ${ROLE} LOGIN PASSWORD 'pw'`);
    await pool.query(`GRANT CREATE ON DATABASE "${container.getDatabase()}" TO ${ROLE}`);
  }
}, 240_000 * TIME_SCALE);
afterAll(async () => {
  if (!aGone) await directA?.end();
  await directW?.end();
  await Promise.all([aGone ? undefined : a?.stop(), w?.stop()]);
});
beforeEach(async () => {
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  for (const pool of [directA, directW]) {
    await pool.query('DROP SCHEMA IF EXISTS smdb_data CASCADE');
    await pool.query('DROP SCHEMA IF EXISTS smdb_manager CASCADE');
  }
  await provision(entryA, directA, STORE);
  await provision(entryW, directW, STORE);
  await setGeneration(directA, 'node-a', 1);
  await directA.query(`INSERT INTO smdb_data.meta (key, value) VALUES ('shard_count', '{"count":1}') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  await directA.query(`INSERT INTO smdb_data.shard_claims (shard_count, shard_id, claim, holder_process, holder_node, holder_name, home_node, ttl_ms, expires_up_ms)
    VALUES (1, 0, $1, $2, $3, $3, $3, 3600000, 3600000)`, [P.claim, P.processId, P.nodeId]);
}, 2 * PG_READY_MS + 60_000 * TIME_SCALE);
afterEach(async () => {
  await unpauseA();
  if (!aGone) await directA.query(`ALTER ROLE ${ROLE} LOGIN`);
  await bot?.stop();
  await restarted?.stop();
  bot = null;
  restarted = null;
  vi.restoreAllMocks();
}, 120_000 * TIME_SCALE);

const docs = (pool: Pool) => liveDocs(pool, G);

/** Every row of W's store, so a write of any kind shows. */
async function rowsOfW(): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const table of TABLES) {
    out[table] = (await directW.query(`SELECT t::text AS line FROM smdb_data.${table} t ORDER BY 1`)).rows.map(r => r.line);
  }
  return out;
}

const save = () => bot!.ws.flushAllDirty().catch(() => undefined);

/** The bot on A with G loaded, W tied with A, the tie latched and a change made after it; answers W's rows as they are. */
async function tiedWithUnsavedChange(run: () => Promise<BotRun>): Promise<Record<string, string[]>> {
  bot = await run();
  expect(await bot.ws.hydrate(G, P)).toBe('ready');
  bot.ws.save(G, 'm', 'before.json', '"on-both"');
  await bot.ws.flushAllDirty();
  expect(await docs(directA)).toEqual({ 'before.json': '"on-both"' });
  await copyStore(directA, directW);
  await directW.query(`INSERT INTO smdb_data.guild_data (guild_id, module, filename, doc) VALUES ($1, 'm', 'only-w.json', '"w"')`, [G]);
  await setGeneration(directW, 'node-w', 1);
  const before = await rowsOfW();
  bot.list = [entryA, entryW];
  // The tie latches at its second sight; asking on each poll starts that pass 5 s after the first instead of 30 s.
  await waitFor(() => {
    if (bot!.backend.latchReason() !== null) return true;
    bot!.chooser.confirmNow();
    return false;
  }, 90_000 * TIME_SCALE);
  bot.ws.save(G, 'm', 'change.json', '"unsaved"');
  await save();
  expect((await docs(directA))['change.json']).toBeUndefined();
  expect(await rowsOfW()).toEqual(before);
  return before;
}

/** A pass has found A away and W accepting writes at 1, which today is enough to choose W. */
async function onlyWAnswers(state: 'failed' | 'refused'): Promise<void> {
  const at = (entry: string) => bot!.chooser.view().addresses.find(x => x.address === showEntry(entry));
  await waitFor(() => at(entryA)?.state === state && at(entryW)?.generation === 1, 60_000 * TIME_SCALE);
}

/** The bot keeps trying to save for `ms`, and neither moves nor changes a row of W. */
async function wUnchanged(before: Record<string, string[]>, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await save();
    expect(bot!.moved).toEqual([]);
    expect(await rowsOfW()).toEqual(before);
    await sleep(1_000);
  }
  expect(bot!.backend.latchReason()).not.toBeNull();
}

async function changeLands(pool: Pool): Promise<void> {
  await waitFor(async () => {
    await save();
    return (await docs(pool))['change.json'] === '"unsaved"' && bot!.ws.resaveGuilds().length === 0 && bot!.ws.dirtyGuildIds().length === 0;
  }, 90_000 * TIME_SCALE);
}

const LIMIT_MS = PG_READY_MS + 420_000 * TIME_SCALE;

describe('a tie outlives the silence of one side', () => {
  it.each([
    ['I1: with the container of A paused', 'failed', 'could not be checked (', pauseA, unpauseA],
    ["I2: with the bot's role on A set NOLOGIN", 'refused', "refuses the bot's login (SQLSTATE 28000)",
      async () => { await directA.query(`ALTER ROLE ${ROLE} NOLOGIN`); }, async () => { await directA.query(`ALTER ROLE ${ROLE} LOGIN`); }],
  ] as const)('%s W stays as it is for 30 s; A back and raised to 2, the change lands on A and W is still unchanged', async (_name, state, clause, away, back) => {
    const before = await tiedWithUnsavedChange(() => startBot([entryA], STORE));
    await away();
    await onlyWAnswers(state);
    await wUnchanged(before, 30_000 * TIME_SCALE);
    const reason = bot!.chooser.view().reason ?? '';
    expect(reason).toContain('The bot found two databases that accepted writes at main generation 1');
    expect(reason).toContain(`can't confirm which is the main: ${showEntry(entryA)} ${clause}`);

    await back();
    await setGeneration(directA, 'node-a', 2);
    await waitFor(() => bot!.moved.length > 0, 120_000 * TIME_SCALE);
    expect(bot!.moved).toEqual([entryA]);
    await changeLands(directA);
    expect(await docs(directA)).toEqual({ 'before.json': '"on-both"', 'change.json': '"unsaved"' });
    expect(await rowsOfW()).toEqual(before);
  }, LIMIT_MS);

  it('I3: the bot stopped and a second one started over the same file with A paused chooses nothing for 25 s; W raised to 2, it is ready on W', async () => {
    const tie = fakeTieFile();
    const before = await tiedWithUnsavedChange(() => startBot([entryA], STORE, undefined, undefined, undefined, tie.file));
    await bot!.stop();
    bot = null;
    await pauseA();

    let ready: BotRun | null = null;
    let failure: unknown = null;
    void startBot([entryA, entryW], STORE, undefined, undefined, undefined, tie.file, run => { restarted = run; })
      .then(run => { ready = run; }, error => { failure = error; });
    await waitFor(() => restarted !== null);
    const second = restarted!.chooser;
    await waitFor(() => second.view().addresses.length === 2, 60_000 * TIME_SCALE);
    const end = Date.now() + 25_000 * TIME_SCALE;
    while (Date.now() < end) {
      expect(second.chosen()).toBeNull();
      expect(ready).toBeNull();
      await sleep(1_000);
    }
    expect(second.view()).toMatchObject({ chosen: null, state: 'tie' });
    expect(second.view().reason).toContain(`${showEntry(entryA)} could not be checked (`);
    expect(await rowsOfW()).toEqual(before);

    await setGeneration(directW, 'node-w', 2);
    await waitFor(() => ready !== null || failure !== null, 120_000 * TIME_SCALE);
    expect(failure).toBeNull();
    expect(second.chosen()).toBe(entryW);
  }, LIMIT_MS);

  // Last, since it removes A's container.
  it('I4: with A removed for good, only a raise of W to 2 lets the process take its shard again on W, and the change lands there', async () => {
    const claimed: number[] = [];
    // Step (d) as shardClaims.ts moveClaims sends it: the real re-take on the target, then the new claim in the fence.
    const claims = async (entry: string): Promise<boolean> => {
      const store = new ClaimStore(entry, TIMINGS);
      try {
        const answer = await store.retake({
          me: { processId: P.processId, nodeId: P.nodeId, nodeName: P.nodeId }, shardCount: 1,
          pairs: [{ shardCount: 1, shardId: P.shardId, claim: P.claim }],
          guildIds: [{ shardId: P.shardId, guildIds: bot!.ws.guildsOfShard(P.shardId) }],
          generation: bot!.chooser.moveGeneration, ttlMs: TIMINGS.ttlMs,
        });
        for (const { pair } of answer.taken) {
          claimed.push(pair.claim);
          bot!.ws.replaceShardClaim(pair.shardId, pair.claim);
        }
        return answer.taken.length === 1;
      } finally {
        await store.end();
      }
    };
    const before = await tiedWithUnsavedChange(() => startBot([entryA], STORE, claims));
    await directA.end();
    aGone = true;
    await a.stop();
    await onlyWAnswers('failed');
    await wUnchanged(before, 15_000 * TIME_SCALE);

    await setGeneration(directW, 'node-w', 2);
    await waitFor(() => bot!.moved.length > 0, 120_000 * TIME_SCALE);
    expect(bot!.moved).toEqual([entryW]);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toBeGreaterThan(P.claim);
    const holder = await directW.query(`SELECT claim::text AS claim, holder_process FROM smdb_data.shard_claims`);
    expect(holder.rows).toEqual([{ claim: String(claimed[0]), holder_process: P.processId }]);
    await changeLands(directW);
    expect(await docs(directW)).toMatchObject({ 'before.json': '"on-both"', 'change.json': '"unsaved"' });
  }, LIMIT_MS);
});
