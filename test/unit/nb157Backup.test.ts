import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  BY_HAND, CHANGES, DATABASE, DUMP, OID, SERVER, TOKEN, W1, W2_NO_ROUTE, WAITS, done, endBootRig, errorOfW2, says, serverError, startBootRig, w2,
  type BootRig, type ManagerAnswer, type RigOptions,
} from '../helpers/nb157BootRig';
import { LAYOUT_12, ROW_12 } from '../helpers/nb157Layout';
import { detailToSend } from '../../src/webui/managerReport';

// NB157 U7: a bot of schema version 12 on a store at 10, and what each answer of its manager (contract.md) makes it do.

vi.mock('../../src/bot/internalSetup/fleet/placement', async orig => ({
  ...(await orig<any>()), fetchGatewayInfoResult: async () => ({ info: { recommendedShards: 1, sessionStartLimit: null }, error: null }),
}));
vi.mock('../../src/bot/internalSetup/utils/dataBackends/recognitionGuard', async orig => ({ ...(await orig<any>()), verifyStoreIdentity: async () => ({ ok: true }) }));

afterEach(async () => {
  await endBootRig();
  vi.restoreAllMocks();
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const LOCK_TIMEOUT = 'canceling statement due to lock timeout';
const HELD_NO_MANAGER = 'the database holds schema version 10 and this version of the bot uses 12. This bot has no Bot Manager to make the backup that comes first, so nothing was changed';

const start = (options: RigOptions = {}): Promise<BootRig> => startBootRig({ spec: LAYOUT_12, ...options });
/** The rig with its first request answered by `answer`. */
async function answered(answer: ManagerAnswer, options: RigOptions = {}): Promise<BootRig> {
  const rig = await start({ ...options, chosen: false });
  rig.answer(answer);
  rig.choose();
  await rig.advance(1_500);
  return rig;
}

const gaps = (rig: BootRig): number[] => rig.asks.slice(1).map((ask, i) => ask.at - rig.asks[i].at);
const ids = (rig: BootRig): string[] => [...new Set(rig.asks.map(ask => ask.body.ask))];
function expectGap(gap: number, ms: number, slack = 1_000): void {
  expect(gap).toBeGreaterThanOrEqual(ms - 50);
  expect(gap).toBeLessThanOrEqual(ms + slack);
}
function expectUnchanged(rig: BootRig): void {
  expect(rig.store.changes()).toEqual([]);
  expect(rig.store.meta.get('schema_version')?.value).toBe('{"v":10}');
  expect(rig.served()).toBe(false);
}
/** What the web UI was told of the work, repeats left out. */
const told = (rig: BootRig): string[] => rig.reports.map(r => r.reason).filter((r): r is string => r !== undefined).filter((r, i, all) => r !== all[i - 1]);

describe('U7: the request', () => {
  it('askSchemaBackup posts from, to, the database and an id of its own to the schema-backup hook', async () => {
    const rig = await start({ chosen: false });
    rig.answer(done());
    const file = path.resolve(__dirname, '../../src/bot/internalSetup/utils/schemaBackup.ts');
    const { askSchemaBackup } = await import(/* @vite-ignore */ file) as { askSchemaBackup: (request: { from: number; to: number; database: string }) => unknown };
    void askSchemaBackup({ from: 10, to: 12, database: DATABASE });
    expect(await rig.until(() => rig.asks.length > 0, 5_000)).toBe(true);
    const [{ method, url, token, body }] = rig.asks;
    expect({ method, url, token }).toEqual({ method: 'POST', url: '/api/bots/bot-7/schema-backup', token: TOKEN });
    expect(body).toEqual({ from: 10, to: 12, database: DATABASE, ask:expect.stringMatching(/^[a-z0-9-]{8,64}$/) });
  });

  it('the boot sends the same request, and holds no session of the database while it waits', async () => {
    const rig = await answered(says('running'));
    expect(rig.asks).toHaveLength(1);
    const [{ method, url, token, body }] = rig.asks;
    expect({ method, url, token }).toEqual({ method: 'POST', url: '/api/bots/bot-7/schema-backup', token: TOKEN });
    expect(body).toEqual({ from: 10, to: 12, database: DATABASE, ask:expect.stringMatching(/^[a-z0-9-]{8,64}$/) });
    expect(rig.store.out).toBe(0);
    expect(rig.store.texts().filter(sql => /^(COMMIT|ROLLBACK)$/.test(sql))).toEqual(['ROLLBACK']);
  });

  it('names another database on the same server by its own OID, so a manager that runs the other one makes no backup of it', async () => {
    const rig = await start({ chosen: false });
    rig.store.oid = '20480';
    rig.answer(({ database }) => {
      if (!/^\d+\|\d+$/.test(database)) return { status: 400, body: { success: false, error: 'database is not <digits>|<digits>' } };
      return database === `${SERVER}|${OID}` ? done() : says('other-database');
    });
    rig.choose();
    await rig.advance(MINUTE);
    expect(rig.asks.map(ask => ask.body.database)).toEqual([`${SERVER}|20480`]);
    expect(rig.state()).toEqual({ state: 'waiting', detail: W1 });
    expectUnchanged(rig);
  });
});

describe('U7: running, then done', () => {
  it('waits as starting, repeats the same request every 5 s, changes nothing, then changes the database once and serves', async () => {
    const rig = await answered(says('running'));
    await rig.advance(2 * MINUTE);
    expect(rig.state()).toEqual({ state: 'starting', detail: WAITS });
    expect(rig.asks.length).toBeGreaterThanOrEqual(23);
    for (const gap of gaps(rig)) expectGap(gap, 5_000, 600);
    expect(new Set(rig.asks.map(ask => JSON.stringify(ask.body))).size).toBe(1);
    expectUnchanged(rig);

    rig.answer(done());
    expect(await rig.until(rig.served, 10_000)).toBe(true);
    expect(rig.store.meta.get('schema_version')?.value).toBe(ROW_12);
    expect(JSON.parse(rig.store.meta.get('schema_change')?.value ?? 'null')).toEqual({ from: 10, to: 12, node: rig.nodeId, backup: DUMP });
    expect(rig.store.texts().filter(sql => /^UPDATE smdb_data\.meta/.test(sql))).toHaveLength(1);
    const count = rig.asks.length;
    await rig.advance(MINUTE);
    expect(rig.asks).toHaveLength(count);
    expect(ids(rig)).toHaveLength(1);
  });

  it('says that it changes the database while a step runs', async () => {
    const rig = await start({ chosen: false });
    let finish = () => undefined as void;
    rig.store.onStep = () => new Promise<void>(resolve => { finish = resolve; });
    rig.answer(done());
    rig.choose();
    expect(await rig.until(() => rig.store.changes().length > 0, 5_000)).toBe(true);
    await rig.advance(1_500);
    expect(rig.state()).toEqual({ state: 'starting', detail: CHANGES });
    expect(rig.served()).toBe(false);
    rig.store.onStep = null;
    finish();
    expect(await rig.until(rig.served, 5_000)).toBe(true);
  });

  it('logs the backup, the change and its end', async () => {
    const rig = await answered(done());
    expect(await rig.until(rig.served, 10_000)).toBe(true);
    const lines = rig.lines().filter(line => /\[PostgresBackend\].*(backup|changed)/.test(line));
    expect(lines).toEqual([
      '[PostgresBackend] The database holds schema version 10 and this version of the bot uses 12: the backup is made first',
      `[PostgresBackend] The backup ${DUMP} is made; changing the database to schema version 12`,
      '[PostgresBackend] The database was changed from schema version 10 to 12',
    ]);
  });
});

describe('U7: a try that fails', () => {
  it('names the failure and the next try, asks for no second backup, and is held after the tenth', async () => {
    const rig = await start({ chosen: false });
    rig.store.onStep = () => serverError('55P03', LOCK_TIMEOUT);
    rig.answer(done());
    rig.choose();
    const reason = `the change of the database to schema version 12 was rolled back (10 tries failed, the last one because ${LOCK_TIMEOUT}); it holds schema version 10 as before`;
    expect(await rig.until(() => rig.state().state === 'held', 8 * MINUTE)).toBe(true);
    expect(rig.state()).toEqual({ state: 'held', detail: reason });
    const failed = (n: number) => `the change of its database to schema version 12 failed (${LOCK_TIMEOUT}); try ${n} of 10 follows`;
    const tries = [2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(told(rig).filter(text => text.includes(' failed ('))).toEqual(tries.map(failed));
    expect(rig.seen).toEqual(expect.arrayContaining(tries.slice(2).map(n => ({ state: 'starting', detail: failed(n) }))));
    expect(rig.lines().filter(line => /follows$/.test(line)))
      .toEqual(tries.map(n => `[PostgresBackend] The change to schema version 12 failed (${LOCK_TIMEOUT}) and was rolled back; try ${n} of 10 follows`));
    expect(rig.store.changes()).toHaveLength(10);
    expect(rig.store.meta.get('schema_version')?.value).toBe('{"v":10}');
    expect(rig.asks).toHaveLength(1);
  });
});

describe('U7: the locks of a try', () => {
  it('each try sets the wait for a lock and the time the server keeps its idle session to 2 s before its first step', async () => {
    const rig = await start({ chosen: false });
    let fails = 1;
    rig.store.onStep = () => (fails-- > 0 ? serverError('55P03', LOCK_TIMEOUT) : undefined);
    rig.answer(done());
    rig.choose();
    expect(await rig.until(rig.served, MINUTE)).toBe(true);
    const tries = rig.store.texts().join('\n').split(/^BEGIN$/m).filter(text => /^ALTER TABLE smdb_data\./m.test(text));
    expect(tries).toHaveLength(2);
    for (const text of tries) {
      const before = text.slice(0, text.search(/^ALTER TABLE smdb_data\./m)).split('\n').filter(sql => !/statement_timeout/.test(sql));
      expect(before.filter(sql => /_timeout/.test(sql))).toEqual([`SET LOCAL lock_timeout = '2s'`, `SET LOCAL idle_in_transaction_session_timeout = '2s'`]);
    }
  });
});

describe('U7: the wait between two tries', () => {
  const ended = () => Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' });
  it.each([
    ['a lock that was not given', 'step', () => serverError('55P03', LOCK_TIMEOUT)],
    ['a connection that ended', 'step', ended],
    ['a COMMIT whose answer was lost', 'commit', ended],
  ])('is long enough for a claim renewal of another machine, however short the usual wait is, after %s', async (_name, at, failure) => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const rig = await start({ chosen: false });
    let fails = 3;
    let begun = 0;
    const tries: Array<{ from: number; to: number }> = [];
    rig.store.onStep = () => {
      if (tries.length === begun) tries.push({ from: performance.now(), to: performance.now() });
      if (at !== 'step' || fails <= 0) return undefined;
      fails -= 1;
      begun = tries.length;
      return failure();
    };
    rig.store.onCommit = () => {
      if (tries.length === begun) return undefined;
      begun = tries.length;
      tries[begun - 1].to = performance.now();
      if (at !== 'commit' || fails <= 0) return undefined;
      fails -= 1;
      return failure();
    };
    rig.answer(done());
    rig.choose();
    expect(await rig.until(rig.served, MINUTE)).toBe(true);
    expect(fails).toBe(0);
    expect(tries).toHaveLength(4);
    tries.slice(1).forEach((next, i) => { expect(next.from - tries[i].to).toBeGreaterThanOrEqual(3_200); });
  });
});

describe('U7: the age of the backup', () => {
  it('a clock that is set an hour ahead does not make the backup old', async () => {
    const rig = await start({ chosen: false });
    let fails = 4;
    rig.store.onStep = () => (fails-- > 0 ? serverError('55P03', LOCK_TIMEOUT) : undefined);
    rig.answer(done());
    rig.choose();
    expect(await rig.until(() => rig.store.changes().length === 1, 5_000)).toBe(true);
    vi.setSystemTime(Date.now() + HOUR);
    expect(await rig.until(rig.served, MINUTE)).toBe(true);
    expect(rig.asks).toHaveLength(1);
  });

  it('a backup that ended 9 minutes and 50 seconds ago serves for 10 s more, on a clock that is set an hour back; then another is asked for', async () => {
    const rig = await start({ chosen: false });
    rig.store.onStep = () => serverError('55P03', LOCK_TIMEOUT);
    rig.answer(done(590_000));
    rig.choose();
    expect(await rig.until(() => rig.store.changes().length === 1, 5_000)).toBe(true);
    vi.setSystemTime(Date.now() - HOUR);
    rig.answer(says('running'));
    expect(await rig.until(() => rig.asks.length > 1, 2 * MINUTE)).toBe(true);
    const old = rig.asks[0].at + 10_000;
    expect(rig.asks[1].at).toBeGreaterThanOrEqual(old - 50);
    expect(rig.asks[1].body).toEqual({ from: 10, to: 12, database: DATABASE, ask:expect.stringMatching(/^[a-z0-9-]{8,64}$/) });
    expect(rig.asks[1].body.ask).not.toBe(rig.asks[0].body.ask);
    await rig.advance(MINUTE);
    const at = rig.store.changes().map(change => change.at);
    expect(at.length).toBeGreaterThan(1);
    expect(at.filter(ms => ms > old + 50)).toEqual([]);
    await rig.advance(2_000);
    expect(rig.state()).toEqual({ state: 'starting', detail: WAITS });
  });

  it('a database server that restarted after the dump is not the one that was dumped: nothing changes before a backup of it', async () => {
    const rig = await answered(says('running'));
    rig.store.server = '1798300999000000';
    rig.answer(done());
    const restarted = `1798300999000000|${OID}`;
    expect(await rig.until(() => rig.asks.some(ask => ask.body.database === restarted), 2 * MINUTE)).toBe(true);
    const asked = rig.asks.find(ask => ask.body.database === restarted)!;
    expect(rig.store.changes().filter(change => change.at < asked.at)).toEqual([]);
    expect(asked.body.ask).not.toBe(rig.asks[0].body.ask);
    expect(await rig.until(rig.served, 10_000)).toBe(true);
  });

  it('another database on the same server is not the one that was dumped: nothing changes before a further backup', async () => {
    const rig = await answered(says('running'));
    rig.store.oid = '20480';
    rig.answer(done());
    expect(await rig.until(() => ids(rig).length > 1, 2 * MINUTE)).toBe(true);
    const second = rig.asks.find(ask => ask.body.ask !== rig.asks[0].body.ask)!;
    expect(second.body.database).toBe(`${SERVER}|20480`);
    expect(rig.store.changes().filter(change => change.at < second.at)).toEqual([]);
    expect(await rig.until(rig.served, 10_000)).toBe(true);
  });

  it('a bot that waits after a failed dump asks again when another database stands in its place', async () => {
    const rig = await answered(says('failed', { error: 'pg_dump ended with code 1' }));
    rig.store.oid = '20480';
    rig.answer(done());
    expect(await rig.until(rig.served, 20_000)).toBe(true);
    expect(ids(rig)).toHaveLength(2);
  });
});

describe('U7: the manager does not run this database', () => {
  it('waits with W1, looks at the database every 5 s, and serves within 5 s of its change', async () => {
    const rig = await answered(says('other-database'));
    expect(rig.state()).toEqual({ state: 'waiting', detail: W1 });
    const from = performance.now();
    await rig.advance(MINUTE);
    const looks = rig.store.versionReads().filter(at => at > from);
    expect(looks.length).toBeGreaterThanOrEqual(10);
    looks.slice(1).forEach((at, i) => expect(at - looks[i]).toBeLessThanOrEqual(5_600));
    expect(rig.state()).toEqual({ state: 'waiting', detail: W1 });
    expectUnchanged(rig);

    rig.store.set('schema_version', ROW_12);
    expect(await rig.until(rig.served, 6_000)).toBe(true);
    expect(rig.store.changes()).toEqual([]);
  });
});

describe('U7: no backup could be made', () => {
  it('refused: waits with W2 and its reason, repeats the same request every 30 s, and goes on once a backup is made', async () => {
    const reason = 'the disk of the backups has 12 MB free and the last dump took 40 MB';
    const rig = await answered(says('refused', { reason }));
    expect(rig.state()).toEqual({ state: 'waiting', detail: w2(reason) });
    await rig.advance(2 * MINUTE);
    expect(rig.asks.length).toBeGreaterThanOrEqual(4);
    for (const gap of gaps(rig)) expectGap(gap, 30_000);
    expect(ids(rig)).toHaveLength(1);
    expectUnchanged(rig);

    rig.answer(says('running'));
    const count = rig.asks.length;
    expect(await rig.until(() => rig.asks.length > count, 32_000)).toBe(true);
    await rig.advance(2_000);
    expect(rig.state()).toEqual({ state: 'starting', detail: WAITS });
    rig.answer(done());
    expect(await rig.until(rig.served, 10_000)).toBe(true);
    expect(rig.store.meta.get('schema_version')?.value).toBe(ROW_12);
  });

  it('404: names the manager as too old, and asks again every 30 s', async () => {
    const rig = await answered({ status: 404, body: { success: false, error: 'Not found' } });
    expect(rig.state()).toEqual({ state: 'waiting', detail: W2_NO_ROUTE });
    await rig.advance(MINUTE + 5_000);
    expect(rig.asks.length).toBeGreaterThanOrEqual(3);
    for (const gap of gaps(rig)) expectGap(gap, 30_000);
    expectUnchanged(rig);
  });

  it('failed: waits with W2 and the error, asks again only after an hour, with a new id, and looks at the database meanwhile', async () => {
    const error = 'pg_dump ended with code 1';
    const rig = await answered(says('failed', { error }));
    expect(rig.state()).toEqual({ state: 'waiting', detail: w2(error) });
    await rig.advance(HOUR - 10_000, 2_500);
    expect(rig.asks).toHaveLength(1);
    expect(rig.state()).toEqual({ state: 'waiting', detail: w2(error) });
    expect(rig.store.versionReads().length).toBeGreaterThanOrEqual(600);
    expectUnchanged(rig);

    rig.answer(done());
    expect(await rig.until(() => rig.asks.length > 1, 30_000)).toBe(true);
    expectGap(gaps(rig)[0], HOUR, 5_600);
    expect(ids(rig)).toHaveLength(2);
    expect(await rig.until(rig.served, 10_000)).toBe(true);
  });

  it.each([
    ['refused', says('refused', { reason: 'no backup is made while the notice stands' })],
    ['failed', says('failed', { error: 'pg_dump ended with code 1' })],
  ])('%s: serves within 5 s when the command changed the database', async (_name, answer) => {
    const rig = await answered(answer);
    expect(rig.state().state).toBe('waiting');
    await rig.advance(7_000);
    rig.store.set('schema_version', ROW_12);
    expect(await rig.until(rig.served, 6_000)).toBe(true);
    expect(rig.store.changes()).toEqual([]);
    expect(rig.asks).toHaveLength(1);
  });
});

describe('U7: no answer that can be used', () => {
  const UNUSABLE: Array<[string, ManagerAnswer]> = [
    ['a state it does not know', says('queued')],
    ['a body that is no JSON', { body: '<html>Bad gateway</html>' }],
    ['a failure of the manager', { status: 500, body: { success: false, error: 'EIO' } }],
    ['done without the file', says('done', { endedAgoMs: 0 })],
    ['done without the age of the dump', says('done', { file: DUMP })],
  ];
  it.each(UNUSABLE)('%s: repeats the same request every 5 s, says W2 after 2 minutes, then asks every 30 s', async (_name, answer) => {
    const rig = await answered(answer);
    await rig.advance(110_000 - 1_500);
    expect(rig.seen.map(state => state.state)).not.toContain('waiting');
    expect(rig.seen.map(state => state.state)).not.toContain('held');
    expect(rig.asks.length).toBeGreaterThanOrEqual(20);
    for (const gap of gaps(rig)) expectGap(gap, 5_000, 600);
    await rig.advance(20_000);
    const { state, detail } = rig.state();
    expect(state).toBe('waiting');
    expect(errorOfW2(detail)).toMatch(/\S/);
    const count = rig.asks.length;
    await rig.advance(65_000);
    expect(rig.asks.length - count).toBeGreaterThanOrEqual(2);
    expect(rig.asks.length - count).toBeLessThanOrEqual(3);
    expect(ids(rig)).toHaveLength(1);
    expectUnchanged(rig);
  });

  it('2 minutes of silence after a running backup: W2 names the Bot Manager, counted from its last answer', async () => {
    const rig = await answered(says('running'));
    await rig.advance(MINUTE);
    rig.answer('silence');
    await rig.advance(110_000);
    expect(rig.state()).toEqual({ state: 'starting', detail: WAITS });
    await rig.advance(40_000);
    const { state, detail } = rig.state();
    expect(state).toBe('waiting');
    expect(errorOfW2(detail)).toMatch(/\bmanager\b/i);
    expect(ids(rig)).toHaveLength(1);
    expectUnchanged(rig);

    rig.answer(done());
    expect(await rig.until(rig.served, 3 * MINUTE)).toBe(true);
  });
});

describe('U7: a bot without a manager', () => {
  it.each([
    ['no id and no token', { botId: '', token: '' }],
    ['no token', { botId: 'bot-7', token: '' }],
    ['no id', { botId: '', token: TOKEN }],
  ])('%s: is held with the reason, and asks nobody', async (_name, manager) => {
    const rig = await start({ manager });
    expect(await rig.until(() => rig.state().state === 'held', 10_000)).toBe(true);
    expect(rig.state()).toEqual({ state: 'held', detail: HELD_NO_MANAGER });
    expect(rig.lines()).toContain("[Data] Make a backup of the database with your own tool, run smdb data change-schema --backup-made in the bot's console, then restart the bot");
    expect(rig.asks).toEqual([]);
    expectUnchanged(rig);
  });
});

describe('U7: the length of the texts', () => {
  const LONG = `the dump failed: ${'x'.repeat(400)}`;
  it.each([
    ['refused', says('refused', { reason: LONG })],
    ['failed', says('failed', { error: LONG })],
  ])('W2 of a %s backup with the longest error holds 150 characters of it and the whole way by hand', async (_name, answer) => {
    const detail = (await answered(answer)).state().detail ?? '';
    const error = errorOfW2(detail) ?? '';
    expect(error.length).toBeLessThanOrEqual(150);
    expect(error.slice(0, 140)).toBe(LONG.slice(0, 140));
    expect(detail.endsWith(BY_HAND)).toBe(true);
    expect(detail.length).toBeLessThan(500);
    expect(detailToSend(detail)).toBe(detail);
  });

  it('W1 reaches the manager whole', async () => {
    const detail = (await answered(says('other-database'))).state().detail ?? '';
    expect(detail).toBe(W1);
    expect(detail.length).toBeLessThan(500);
    expect(detailToSend(detail)).toBe(detail);
  });
});
