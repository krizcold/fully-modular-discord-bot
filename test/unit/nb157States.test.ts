import { afterEach, describe, expect, it, vi } from 'vitest';

import { DUMP, ENTRY, W1, WAITS, done, endBootRig, says, startBootRig, type BootRig, type RigOptions, type ScriptedStore } from '../helpers/nb157BootRig';
import { LAYOUT_12, LAYOUT_13, ROW_12, ROW_13 } from '../helpers/nb157Layout';

// NB157 U8: what the bot process says of itself while its database is changed and after it, and what the web UI is told.

const h = vi.hoisted(() => ({ identity: { ok: true } as { ok: true } | { ok: false; reason: string; pending: true } }));

vi.mock('../../src/bot/internalSetup/fleet/placement', async orig => ({
  ...(await orig<any>()), fetchGatewayInfoResult: async () => ({ info: { recommendedShards: 1, sessionStartLimit: null }, error: null }),
}));
vi.mock('../../src/bot/internalSetup/utils/dataBackends/recognitionGuard', async orig => ({ ...(await orig<any>()), verifyStoreIdentity: async () => h.identity }));

afterEach(async () => {
  h.identity = { ok: true };
  await endBootRig();
  vi.restoreAllMocks();
});

const MINUTE = 60_000;
const CHANGED = 'The database was changed from schema version 10 to 12 for this version';
const WITH_BACKUP = `${CHANGED}. The backup made before it is ${DUMP}`;
const NEWER = 'The database holds schema version 12, which this version of the bot can read (its own is 10)';
const CANT_CONFIRM = /still can't confirm that the database is its own/;

const start = (options: RigOptions = {}): Promise<BootRig> => startBootRig({ spec: LAYOUT_12, ...options });

describe('U8: a boot wait and the work', () => {
  it('a wait that stood for 40 s gives way to the work at once, and a wait after the work counts from 0', async () => {
    h.identity = { ok: false, reason: 'the store id is read again', pending: true };
    const rig = await start({ chosen: false });
    await rig.advance(40_000);
    expect(rig.state()).toEqual({ state: 'waiting', detail: 'the database does not answer' });

    rig.answer(says('running'));
    rig.choose();
    await rig.advance(2_000);
    expect(rig.state()).toEqual({ state: 'starting', detail: WAITS });
    await rig.advance(2 * MINUTE);
    expect(rig.state()).toEqual({ state: 'starting', detail: WAITS });
    expect(rig.sent.at(-1)).toEqual({ state: 'starting', detail: WAITS });

    rig.answer(done());
    expect(await rig.until(() => rig.store.meta.get('schema_version')?.value === ROW_12, 10_000)).toBe(true);
    await rig.advance(2_000);
    expect(rig.state()).toEqual({ state: 'starting' });
    await rig.advance(25_000);
    expect(rig.state()).toEqual({ state: 'starting' });
    await rig.advance(10_000);
    expect(rig.state()).toEqual({ state: 'waiting', detail: 'the database does not answer' });
  });

  it('a database that stops answering after the backup is told as such, not as a change under way', async () => {
    const rig = await start({ chosen: false });
    rig.answer(says('running'));
    rig.choose();
    await rig.advance(2_000);
    vi.spyOn(rig.store as unknown as { select: () => unknown }, 'select').mockImplementation(() => { throw new Error('connect ECONNREFUSED'); });
    rig.answer(done());
    await rig.advance(40_000);
    expect(rig.state()).toEqual({ state: 'waiting', detail: 'the database does not answer' });
    expect(rig.store.changes()).toEqual([]);
  });

  it('a wait for another machine is said as waiting at once', async () => {
    const rig = await start({ chosen: false });
    rig.answer(says('other-database'));
    rig.choose();
    await rig.advance(2_000);
    expect(rig.state()).toEqual({ state: 'waiting', detail: W1 });
  });
});

describe('U8: the web UI while the database is changed', () => {
  it('gets the text of the work in place of the address, and the address at the end', async () => {
    const rig = await start({ chosen: false });
    rig.answer(says('running'));
    rig.choose();
    await rig.advance(2_000);
    expect(rig.reports.at(-1)).toEqual({ url: null, choosing: true, reason: WAITS });
    await rig.advance(70_000);
    expect(rig.reports.at(-1)).toEqual({ url: null, choosing: true, reason: WAITS });
    expect(rig.lines().filter(line => CANT_CONFIRM.test(line))).toEqual([]);

    const during = rig.reports.length;
    rig.answer(done());
    expect(await rig.until(rig.served, 10_000)).toBe(true);
    await rig.advance(2_000);
    expect(rig.reports.at(-1)).toEqual({ url: ENTRY, tag: '5:M' });
    expect(rig.reports.slice(during).filter(report => report.url !== null)).toEqual([{ url: ENTRY, tag: '5:M' }]);
  });

  it('gets W1 the same way, and the address once another machine changed the database', async () => {
    const rig = await start({ chosen: false });
    rig.answer(says('other-database'));
    rig.choose();
    await rig.advance(MINUTE + 10_000);
    expect(rig.reports.at(-1)).toEqual({ url: null, choosing: true, reason: W1 });
    expect(rig.lines().filter(line => CANT_CONFIRM.test(line))).toEqual([]);
    rig.store.set('schema_version', ROW_12);
    expect(await rig.until(rig.served, 6_000)).toBe(true);
    await rig.advance(1_000);
    expect(rig.reports.at(-1)).toEqual({ url: ENTRY, tag: '5:M' });
  });

  it.each([
    ['the backup ends', done()],
    ['the dump fails', says('failed', { error: 'pg_dump ended with code 1' })],
  ])('a database that is replaced during the backup is not reported again when %s', async (_name, answer) => {
    const reason = 'db.example:5432 was replaced by N (generation 6)';
    const rig = await start({ chosen: false });
    rig.answer(says('running'));
    rig.choose();
    await rig.advance(2_000);
    rig.replaced(reason);
    const at = rig.reports.length;
    rig.answer(answer);
    await rig.advance(MINUTE);
    expect(rig.reports.at(-1)).toEqual({ url: null, choosing: true, reason });
    expect(rig.reports.slice(at)).toEqual([]);
    expect(rig.store.changes()).toEqual([]);
  });

  it('a bot that refused the database keeps its address with the reason, which answers a save', async () => {
    const reason = 'the database holds schema version 10 and this version of the bot uses 12. This bot has no Bot Manager to make the backup that comes first, so nothing was changed';
    const rig = await start({ manager: false });
    expect(await rig.until(() => rig.state().state === 'held', 10_000)).toBe(true);
    expect(rig.reports.at(-1)).toEqual({ url: ENTRY, tag: '5:M', reason });
  });

  it('a boot with no work reports the address and says so after a minute without a confirmed database, as before', async () => {
    h.identity = { ok: false, reason: 'the store id is read again', pending: true };
    const rig = await start({ version: ROW_12 });
    await rig.advance(70_000);
    expect(rig.reports).toEqual([{ url: null, choosing: true }, { url: ENTRY, tag: '5:M' }]);
    expect(rig.lines().filter(line => CANT_CONFIRM.test(line))).toHaveLength(1);
  });
});

describe('U8: what an online bot says of its database', () => {
  const change = (fields: object = {}) => (store: ScriptedStore, nodeId: string, agoMs = 5 * MINUTE) =>
    store.set('schema_change', JSON.stringify({ from: 10, to: 12, node: nodeId, backup: DUMP, ...fields }), agoMs);
  const online = async (options: RigOptions): Promise<BootRig> => {
    const rig = await start(options);
    await rig.connect();
    return rig;
  };

  it('the change that its own start made, with the backup', async () => {
    const rig = await start({ chosen: false });
    rig.answer(done());
    rig.choose();
    await rig.connect();
    expect(rig.state()).toEqual({ state: 'online', detail: WITH_BACKUP });
    expect(rig.sent.at(-1)).toEqual({ state: 'online', detail: WITH_BACKUP });
  });

  it('the change of a process before it, from the row, until an hour after the change', async () => {
    const rig = await online({ version: ROW_12, prepare: change() });
    expect(rig.state()).toEqual({ state: 'online', detail: WITH_BACKUP });
    await rig.advance(54 * MINUTE, 5_000);
    expect(rig.state()).toEqual({ state: 'online', detail: WITH_BACKUP });
    await rig.advance(2 * MINUTE, 5_000);
    expect(rig.state()).toEqual({ state: 'online' });
  });

  it('a change that names no backup, without the second sentence', async () => {
    expect((await online({ version: ROW_12, prepare: change({ backup: null }) })).state()).toEqual({ state: 'online', detail: CHANGED });
  });

  it.each<[string, RigOptions]>([
    ['a change that is 61 minutes old', { version: ROW_12, prepare: (store, nodeId) => change()(store, nodeId, 61 * MINUTE) }],
    ['a change that another machine made', { version: ROW_12, prepare: change({ node: 'node-of-another-machine' }) }],
    ['a change to another version than its own', { spec: LAYOUT_13, version: ROW_13, prepare: change() }],
    ['a row that is no change', { version: ROW_12, prepare: store => store.set('schema_change', 'garbage') }],
    ['no change', { version: ROW_12 }],
  ])('%s is not told', async (_name, options) => {
    expect((await online(options)).state()).toEqual({ state: 'online' });
  });

  it('a newer database that it can read, also beside the row of the change to it', async () => {
    expect((await online({ spec: undefined, version: ROW_12, prepare: change() })).state()).toEqual({ state: 'online', detail: NEWER });
  });

  it('a newer database, without such a row', async () => {
    expect((await online({ spec: undefined, version: ROW_12 })).state()).toEqual({ state: 'online', detail: NEWER });
  });

  it('a bot that holds no shard says both', async () => {
    const rig = await start({
      version: ROW_12, chosen: false, prepare: change(),
    });
    rig.shards.nodes.set('node-x', {
      nodeId: 'node-x', nodeName: 'X', processId: 'p-x', capacity: 1, takeoverSeconds: 30, fit: true, restartable: true, returns: true,
      seenAgoMs: 0, healthyForMs: null, seenAt: performance.now(), healthySince: performance.now(),
    } as unknown as Parameters<typeof rig.shards.nodes.set>[1]);
    rig.shards.rows.set('1:0', {
      shardCount: 1, shardId: 0, claim: 50, holderProcess: 'p-x', holderNode: 'node-x', holderName: 'X', homeNode: 'node-x',
      released: false, reserved: false, takenAt: 0, renewedAt: 0, ttlMs: 30_000, expiresUpMs: 1_000_000, extended: false,
    } as unknown as Parameters<typeof rig.shards.rows.set>[1]);
    rig.choose();
    await rig.connect(false);
    expect(rig.state()).toEqual({ state: 'online', detail: `holds no shard: 1 held by other machines. ${WITH_BACKUP}` });
  });
});
