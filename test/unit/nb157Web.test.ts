import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB157 U9: the web UI process and the schema version of the database it chooses. The version is read by the real probe
// pass over a scripted session that answers only the rows of smdb_data.meta its statement names, so a choice that never
// asks for the version finds none. The bot process is a BotManager's forked child, faked.

const safety = vi.hoisted(() => ({ recordCrash: vi.fn(), isInSafeMode: () => false, getStatus: () => ({}), validateHealth: () => () => undefined }));
vi.mock('child_process', async orig => {
  const actual = await orig<typeof import('child_process')>();
  const { fakeFork } = await import('../helpers/forkMock');
  const fork = vi.fn(() => fakeFork());
  return { ...actual, fork, default: { ...actual, fork } };
});
vi.mock('../../src/utils/updateSafety', () => ({ getSafetyManager: () => safety }));

import type { Client } from '../../src/cli/client';
import { dispatch } from '../../src/cli/commands';
import { BotManager } from '../../src/webui/botManager';
import { createConfigRoutes } from '../../src/webui/routes/config';
import { createGraveyardRoutes } from '../../src/webui/routes/graveyard';
import {
  CHOOSING_REFUSAL, WebuiDataReader, _resetWebuiChoice, _setWebuiChoiceDeps, chooseNow, noRetryText, resolveWebuiDatabase,
  setWebuiDataStoreUrl, unreachableText, webuiCommitCheck, webuiFirstCheck, webuiWriteTarget, type WebuiResolution,
} from '../../src/webui/utils/webuiDataReader';
import { probePass, type ProbeSession } from '../../src/bot/internalSetup/utils/dataBackends/mainDatabase';
import { setGuildDataBackend, writeRawAtomicTracked } from '../../src/bot/internalSetup/utils/dataManager';
import { _resetRowQueue, rowQueue, useWebuiSessions } from '../../src/bot/internalSetup/utils/sharedStore';
import { parseAddressList } from '../../src/utils/databaseAddress';
import { dataPath } from '../../src/utils/dataRoot';
import { setBackendKind } from '../helpers/backendKind';
import { LAYOUT_12 } from '../helpers/nb157Layout';
import { webuiSessions } from '../helpers/nb6WebuiSession';
import { BOT_DOWN, GUILD, fakeBot, heldRow, isInsert, nb7Rig, resetNb7, writeOf } from '../helpers/nb7Rig';
import { planGuildChange, planGuildRequest, runGuildRequest, sendGuildChange } from '../../src/webui/utils/guildRequests';
import { readServedGuild } from '../../src/webui/utils/servedRead';
import { forks, forkLogin, forkStage } from '../helpers/forkMock';
import { freshWriterLock } from '../helpers/nb10Rig';

const A = 'postgres://bot:pw@a.example:5432/bot';

const OLDER = 'the database holds schema version 10, and this version of the bot changes it to 12 at its next start in Running';
const TOO_NEW = 'the database holds schema version 13, which a bot can read from schema version 12 on, and this version of the bot uses 10; nothing was changed';
const NO_READS = 'the database holds schema version 12, which a bot can read from schema version 12 on, and this version of the bot uses 10; nothing was changed';
const BACKUP = 'it waits for the backup that is made before its database is changed to schema version 12';
const CHANGING = 'it changes its database to schema version 12';
const FAILED = 'the change of its database to schema version 12 failed (canceling statement due to lock timeout); try 3 of 10 follows';
const BY_HAND = 'make a backup of the database, set the bot to Off, update it, set it to Running, then run smdb data change-schema --backup-made in its console';
const W1 = `the database holds schema version 10 and this version of the bot uses 12. The bot of the machine whose Bot Manager runs that database changes it: update the bot there first, then this one. When no Bot Manager runs it: ${BY_HAND}`;
const W2 = `no backup of the database could be made (the disk is full), so it was not changed. It holds schema version 10 and this version of the bot uses 12. When the Bot Manager can't make one: ${BY_HAND}`;

/** The schema_version row of the database at A; null for a meta without one. */
let version: string | null;
let probes: number;

function session(): ProbeSession {
  return {
    connect: async () => undefined,
    query: async (text: string) => {
      if (text.includes('pg_is_in_recovery')) return { rows: [{ rec: false, ro: 'off', started: '2026-12-26 10:00:00+00', sysid: '7311' }] };
      if (!text.includes('smdb_data.meta')) return { rows: [] };
      const meta = [{ key: 'store_id', value: '"store-1"' }, ...(version === null ? [] : [{ key: 'schema_version', value: version }])];
      return { rows: meta.filter(row => text.includes(`'${row.key}'`)) };
    },
    end: async () => undefined,
  };
}

/** Runs the code as the stand-in version of the bot whose layout is 12. */
async function asVersion12(): Promise<void> {
  const { _setSchemaSpec } = await import('../../src/bot/internalSetup/utils/dataBackends/schemaSteps');
  _setSchemaSpec(LAYOUT_12);
  restoreSpec = () => _setSchemaSpec(null);
}
let restoreSpec: () => void = () => undefined;

let manager: BotManager;

beforeEach(() => {
  forks.children.length = 0;
  forks.exitCode = 0;
  forks.holdExit = false;
  forkLogin.on = true;
  forkStage.stages = ['shared', 'guild'];
  version = '{"v":10}';
  probes = 0;
  process.env.DISCORD_TOKEN = 'token';
  process.env.CLIENT_ID = '1';
  process.env.GUILD_ID = '2';
  _resetWebuiChoice();
  setWebuiDataStoreUrl(null);
  _setWebuiChoiceDeps({
    entries: () => parseAddressList(A),
    probe: entries => { probes++; return probePass(entries, { session }); },
    readNotice: async () => ({ kind: 'none' }),
    markerStoreId: () => 'store-1',
    noticeCheckOff: () => false,
  });
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  manager = new BotManager();
});
afterEach(async () => {
  await manager.shutdown(true).catch(() => undefined);
  restoreSpec();
  restoreSpec = () => undefined;
  _setWebuiChoiceDeps(null);
  setWebuiDataStoreUrl(null);
  vi.restoreAllMocks();
});

const noBot = async () => undefined;
const maintenanceBoot = async () => {
  await manager.start();
  forks.children[0].emit('message', { type: 'maintenance:mode', data: { mode: 'login-refused', boot: true } });
};
const reporting = async (data: object) => {
  await manager.start();
  forks.children[0].emit('message', { type: 'data:store', data });
};

/** The web UI's answer once its own choice, if the case takes one, has ended. */
async function settled(): Promise<WebuiResolution> {
  resolveWebuiDatabase();
  await vi.waitFor(() => expect(resolveWebuiDatabase()).not.toEqual({ refusal: CHOOSING_REFUSAL }));
  return resolveWebuiDatabase();
}

/** Every door of the web UI refuses with the reason: its reads, its two write checks and a choice made now. */
async function expectRefused(reason: string): Promise<void> {
  expect(await settled()).toEqual({ refusal: reason });
  await expect(new WebuiDataReader().listGuilds()).rejects.toThrow(`data backend unreachable (${reason})`);
  expect(webuiFirstCheck()).toEqual({ refusal: reason, held: false });
  expect(await webuiWriteTarget()).toEqual({ refusal: reason, held: false });
  expect((await chooseNow()).resolution).toEqual({ refusal: reason });
}

describe.each([['no bot process', noBot], ['a bot process in a maintenance boot', maintenanceBoot]])('U9: with %s', (_name, child) => {
  it('a database of a version newer than the bot can read is refused for reads and writes', async () => {
    version = '{"v":13,"reads":12}';
    await child();
    await expectRefused(TOO_NEW);
  });

  it('a newer version that names no reader is read only by itself', async () => {
    version = '{"v":12}';
    await child();
    await expectRefused(NO_READS);
  });

  it('an older database that the bot changes at its next start is refused for reads and writes', async () => {
    await asVersion12();
    await child();
    await expectRefused(OLDER);
  });

  it('a newer database that this version can read is used', async () => {
    version = '{"v":12,"reads":10}';
    await child();
    expect(await settled()).toEqual({ entry: A, tag: '0' });
    expect(webuiFirstCheck()).toBeNull();
    expect(await webuiWriteTarget()).toMatchObject({ entry: A, tag: '0' });
  });

  it("the bot's own version is used, and so is a database without a version row", async () => {
    await child();
    expect(await settled()).toEqual({ entry: A, tag: '0' });
    version = null;
    _resetWebuiChoice();
    expect(await settled()).toEqual({ entry: A, tag: '0' });
  });
});

describe('U9: versions no step starts from, and a row that is no version', () => {
  it('an older version without a step is not promised a change', async () => {
    version = '{"v":8}';
    await expectRefused('the database holds schema version 8, and this version of the bot, which uses 10, has no step from it; nothing was changed');
  });

  it("the layout that was taken back (11) is refused by the version that uses 12, with no step from it", async () => {
    version = '{"v":11}';
    await asVersion12();
    await expectRefused('the database holds schema version 11, and this version of the bot, which uses 12, has no step from it; nothing was changed');
  });

  it.each(['999', '{"v":"x"}', '{}', 'not json', '{"v":12,"reads":13}'])('%s is refused with what the row holds', async raw => {
    version = raw;
    await expectRefused(`the database holds schema version ${raw}, and this bot reads only version 10`);
  });
});

describe('U9: while a bot process runs', () => {
  it.each([BACKUP, CHANGING])('its report of the work is the answer to every read and write, and no choice is made: %s', async text => {
    await reporting({ url: null, choosing: true, reason: text });
    expect(resolveWebuiDatabase()).toEqual({ refusal: text });
    await expect(new WebuiDataReader().listGuilds()).rejects.toThrow(`data backend unreachable (${text})`);
    expect(webuiFirstCheck()).toEqual({ refusal: text, held: false });
    expect(await webuiWriteTarget()).toEqual({ refusal: text, held: false });
    expect(webuiCommitCheck(A, 0)).toEqual({ refusal: text, held: false });
    expect(probes).toBe(0);
  });

  it('a save finds the database that the bot process reported at a version this code cannot use', async () => {
    version = '{"v":13,"reads":12}';
    await reporting({ url: A, tag: '0' });
    expect(await webuiWriteTarget()).toEqual({ refusal: TOO_NEW, held: false });
    version = '{"v":12,"reads":10}';
    expect(await webuiWriteTarget()).toMatchObject({ entry: A, tag: '0' });
  });

  it('a save into the older database that the bot process reported is refused', async () => {
    await asVersion12();
    await reporting({ url: A, tag: '0' });
    expect(await webuiWriteTarget()).toEqual({ refusal: OLDER, held: false });
  });

  it('a save into the older database that the bot process refused gets its reason, and no promise of a change', async () => {
    const reason = 'the database holds schema version 10 and this version of the bot uses 12. This bot has no Bot Manager to make the backup that comes first, so nothing was changed';
    await asVersion12();
    await reporting({ url: A, tag: '0', reason });
    expect(await webuiWriteTarget()).toEqual({ refusal: reason, held: false });
    expect(resolveWebuiDatabase()).toEqual({ entry: A, tag: '0' });
    version = '{"v":12,"reads":10}';
    expect(await webuiWriteTarget()).toMatchObject({ entry: A, tag: '0' });
  });

  it('a save for which another older database is chosen now is not told the refusal of the one that the bot process uses', async () => {
    await asVersion12();
    await reporting({ url: `${A}-before`, tag: '0', reason: 'the bot refused that one' });
    expect(await webuiWriteTarget()).toEqual({ refusal: OLDER, held: false });
  });

  it('a refusal for another cause than the version keeps the version in its text, so a save is not told to try again', async () => {
    const reason = "this bot's database role smdb_bot lacks privileges it needs on database bot, so the schema itself was not compared: CREATE on database bot";
    await asVersion12();
    await reporting({ url: A, tag: '0', reason });
    const refusal = `the database holds schema version 10, and the bot refused it: ${reason}`;
    expect(await webuiWriteTarget()).toEqual({ refusal, held: false });
    expect(unreachableText(new Error(`data backend unreachable (${refusal})`), "this server's files"))
      .toBe(`Can't read this server's files from the database; nothing was changed. ${refusal.replace(/^t/, 'T')}.`);
    expect(noRetryText(refusal, 'the shared files', 'nothing was saved')).toBe(`Can't read the shared files from the database; nothing was saved. ${refusal.replace(/^t/, 'T')}.`);
  });
});

describe('U9: a change of a server that another machine runs', () => {
  let rig: ReturnType<typeof nb7Rig>;
  beforeEach(() => {
    rig = nb7Rig();
    rig.holder = () => ({ rows: [heldRow({ schema_version: version })] });
    rig.script[rig.url] = () => Object.assign(new Error('scripted'), { code: '42501' });
  });
  afterEach(() => {
    resetNb7();
    setBackendKind(null);
  });

  const REFUSED = `This web panel can't use the bot's database, so nothing was saved: ${TOO_NEW}.`;

  it.each([
    ["this machine's bot answers not-held", { write: () => ({ ok: false, code: 'not-held' }) }],
    ["this machine's bot is down", { route: BOT_DOWN }],
  ])('sends no request into a version this code cannot use when %s', async (_name, opts) => {
    version = '{"v":13,"reads":12}';
    const { bot } = fakeBot(opts);
    expect(await sendGuildChange(bot, await planGuildChange(bot, GUILD, 'write'), writeOf()))
      .toEqual({ ok: false, code: 'backend-unavailable', error: REFUSED, servedBy: 'BRAVO', sender: true });
    expect(rig.connects).toEqual([]);
  });

  it('sends none into an older database that the bot changes at its next start', async () => {
    await asVersion12();
    const { bot } = fakeBot({ route: BOT_DOWN });
    expect((await sendGuildChange(bot, await planGuildChange(bot, GUILD, 'write'), writeOf())).error).toContain(OLDER);
    expect(rig.connects).toEqual([]);
  });

  it.each(['owner', 'member'] as const)('a panel action of the %s is not sent either', async audience => {
    version = '{"v":13,"reads":12}';
    const { bot } = fakeBot({ route: BOT_DOWN });
    const answer = await runGuildRequest(await planGuildRequest(bot, GUILD, 'panel:button', audience), {}, async () => BOT_DOWN);
    expect(answer.status).toBe(503);
    expect(answer.reply).toMatchObject({
      success: false, code: 'backend-unavailable',
      error: audience === 'owner' ? `This web panel can't use the bot's database, so nothing was run: ${TOO_NEW}.` : 'The bot cannot be reached right now; nothing was run. Try again in a moment.',
    });
    expect(rig.connects).toEqual([]);
  });

  it.each([['its own version', '{"v":10}'], ['a newer one that it can read', '{"v":12,"reads":10}'], ['no version row', null]])('sends the request into %s', async (_name, raw) => {
    version = raw;
    const { bot } = fakeBot({ route: BOT_DOWN });
    await sendGuildChange(bot, await planGuildChange(bot, GUILD, 'write'), writeOf());
    expect(rig.statements.filter(isInsert)).toHaveLength(1);
  });
});

describe('U9: a change of a server that no machine runs', () => {
  const RUN_BY_HAND = 'the database holds schema version 10 and the backup was not made: run smdb data change-schema --backup-made';
  const NO_ROW = { holder_process: null, holder_node: null, holder_name: null, claim: null, released: null, reserved: null, ttl_ms: null, expires_up_ms: null, renewed_ago_ms: null, node_process_id: null, node_takeover_seconds: null, node_seen_ago_ms: null };
  let rig: ReturnType<typeof nb7Rig>;
  let row: Record<string, unknown>;
  beforeEach(() => {
    rig = nb7Rig();
    row = NO_ROW;
    rig.holder = () => ({ rows: [heldRow({ ...row, schema_version: version })] });
  });
  afterEach(() => {
    resetNb7();
    setBackendKind(null);
  });
  const refusedByBot = async () => {
    await asVersion12();
    await reporting({ url: rig.url, reason: RUN_BY_HAND });
  };
  const newer = async () => { version = '{"v":13,"reads":12}'; };
  const routes = [
    ["this machine's bot answers not-held", { write: () => ({ ok: false, code: 'not-held' }) }],
    ["this machine's bot is down", { route: BOT_DOWN }],
  ] as const;

  it.each(routes)('a save names what the bot process says about the version, and no wait for a machine, when %s', async (_name, opts) => {
    await refusedByBot();
    const { bot } = fakeBot(opts);
    expect(await sendGuildChange(bot, await planGuildChange(bot, GUILD, 'write'), writeOf()))
      .toEqual({ ok: false, code: 'backend-unavailable', error: `This web panel can't use the bot's database, so nothing was saved: ${RUN_BY_HAND}.`, sender: true });
    expect(rig.connects).toEqual([]);
  });

  it.each([['expired', { expires_up_ms: '100' }], ['kept for a restart', { released: true }]])('a row that is %s does not hide the version either', async (_name, over) => {
    await newer();
    row = over;
    const { bot } = fakeBot({ route: BOT_DOWN });
    expect((await sendGuildChange(bot, await planGuildChange(bot, GUILD, 'restore-graveyard'), writeOf())).error)
      .toBe(`This web panel can't use the bot's database, so nothing was restored: ${TOO_NEW}.`);
  });

  it.each(['owner', 'member'] as const)('a panel action of the %s: the reason for the owner alone', async audience => {
    await refusedByBot();
    const { bot } = fakeBot({ route: BOT_DOWN });
    const answer = await runGuildRequest(await planGuildRequest(bot, GUILD, 'panel:button', audience), {}, async () => BOT_DOWN);
    expect(answer).toMatchObject({ status: 503, reply: {
      success: false, code: 'backend-unavailable',
      error: audience === 'owner' ? `This web panel can't use the bot's database, so nothing was run: ${RUN_BY_HAND}.` : 'The bot cannot be reached right now; nothing was run. Try again in a moment.',
    } });
  });

  it.each([['its own version', '{"v":10}'], ['a newer one that it can read', '{"v":12,"reads":10}'], ['no version row', null]])('with %s the answer is still about the machine', async (_name, raw) => {
    version = raw;
    const { bot } = fakeBot({ route: BOT_DOWN });
    expect(await sendGuildChange(bot, await planGuildChange(bot, GUILD, 'write'), writeOf())).toMatchObject({ code: 'no-holder', error: expect.stringMatching(/^No machine runs this server's shard/) });
  });

  it('a bot without a stored shard count is answered about the count', async () => {
    rig.holder = () => ({ rows: [] });
    const { bot } = fakeBot({ route: BOT_DOWN });
    expect(await sendGuildChange(bot, await planGuildChange(bot, GUILD, 'write'), writeOf())).toMatchObject({ code: 'no-holder' });
  });
});

describe('U9: the answer of a route whose read the version refuses', () => {
  beforeEach(() => { setBackendKind('postgres'); });
  afterEach(() => { setBackendKind(null); });

  async function route(router: any, at: string, query: object = {}): Promise<{ status: number; body: unknown }> {
    const layer = router.stack.find((l: any) => l.route?.path === at && l.route.methods.get);
    let status = 200;
    let body: unknown;
    const res = { status(code: number) { status = code; return res; }, json(b: unknown) { body = b; return res; } };
    await layer.route.stack.at(-1).handle({ params: {}, body: {}, query }, res);
    return { status, body };
  }

  const REASON_TOO_NEW = 'The database holds schema version 13, which a bot can read from schema version 12 on, and this version of the bot uses 10.';
  const REASON_OLDER = 'The database holds schema version 10, and this version of the bot changes it to 12 at its next start in Running.';
  const REASON_NO_STEP = 'The database holds schema version 8, and this version of the bot, which uses 10, has no step from it.';
  const says = (what: string, reason: string) => `Can't read ${what} from the database; nothing was changed. ${reason}`;

  it.each([
    ['too new', '{"v":13,"reads":12}', noBot, REASON_TOO_NEW],
    ['older, with a step', '{"v":10}', asVersion12, REASON_OLDER],
    ['older, without a step', '{"v":8}', noBot, REASON_NO_STEP],
  ])('a database that is %s: the reason, and no retry', async (_name, raw, before, reason) => {
    version = raw;
    await before();
    await settled();
    expect(await route(createConfigRoutes(manager), '/list', { guildId: GUILD })).toEqual({ status: 503, body: { success: false, error: says("this server's files", reason) } });
    const graveyard = { status: 503, body: { success: false, code: 'version', error: says('the graveyard list', reason) } };
    expect(await route(createGraveyardRoutes(manager), '/')).toEqual(graveyard);
    expect(await route(createGraveyardRoutes(manager), '/', { guildId: GUILD })).toEqual(graveyard);
  });

  const upper = (text: string) => `${text[0].toUpperCase()}${text.slice(1)}.`;
  it.each([
    ['waits for the backup', BACKUP, 'The bot waits for the backup that is made before its database is changed to schema version 12.'],
    ['changes the database', CHANGING, 'The bot changes its database to schema version 12.'],
    ['had a try that failed', FAILED, upper(FAILED)],
    ['waits for another machine', W1, upper(W1)],
    ['gets no backup', W2, upper(W2)],
  ])('a bot process that %s: what it does, and no retry', async (_name, text, answer) => {
    await reporting({ url: null, choosing: true, reason: text });
    expect(await route(createConfigRoutes(manager), '/list', { guildId: GUILD })).toEqual({ status: 503, body: { success: false, error: says("this server's files", answer) } });
    const graveyard = { status: 503, body: { success: false, code: 'version', error: says('the graveyard list', answer) } };
    expect(await route(createGraveyardRoutes(manager), '/')).toEqual(graveyard);
    expect(await route(createGraveyardRoutes(manager), '/', { guildId: GUILD })).toEqual(graveyard);
  });

  it('smdb graveyard restore prints the reason and no retry', async () => {
    version = '{"v":13,"reads":12}';
    await settled();
    const stderr: string[] = [];
    vi.spyOn(process, 'exit').mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string) => { stderr.push(String(chunk)); return true; }) as never);
    const client = {
      request: async () => {
        const { status, body } = await route(createGraveyardRoutes(manager), '/', { guildId: GUILD });
        return { status, ok: status < 300, body };
      },
    } as unknown as Client;
    await expect(dispatch(client, ['graveyard', 'restore', GUILD], {})).rejects.toThrow('exit 1');
    expect(stderr.join('')).toBe(`smdb: Nothing was restored. ${says('the graveyard list', REASON_TOO_NEW)}\n`);
  });
});

describe('U9: the data of a server while the start waits for its database', () => {
  const upper = (text: string) => `${text[0].toUpperCase()}${text.slice(1)}.`;
  const WORK: Array<[string, string, string]> = [
    ['W1', W1, upper(W1)],
    ['W2', W2, upper(W2)],
    ['its backup', BACKUP, 'The bot waits for the backup that is made before its database is changed to schema version 12.'],
    ['the change', CHANGING, 'The bot changes its database to schema version 12.'],
  ];
  const target = { guildId: GUILD, module: 'm', filename: 'a.json', path: dataPath(GUILD, 'm', 'a.json') };

  beforeEach(() => {
    setBackendKind('postgres');
    forkStage.stages = ['shared'];
  });
  afterEach(() => { setBackendKind(null); });

  const waiting = async (reason?: string) => {
    await reporting({ url: null, choosing: true, ...(reason === undefined ? {} : { reason }) });
    await manager.whenStage('shared');
  };
  async function restore(): Promise<{ status: number; body: any }> {
    const router = createGraveyardRoutes(manager) as any;
    const layer = router.stack.find((l: any) => l.route?.path === '/restore');
    let status = 200;
    let body: any;
    const res = { status(code: number) { status = code; return res; }, json(b: unknown) { body = b; return res; } };
    await layer.route.stack.at(-1).handle({ params: {}, body: { guildId: GUILD }, query: {} }, res);
    return { status, body };
  }

  it.each(WORK)('%s: a read, a save, a graveyard restore and a panel request give the reason and no retry', async (_name, text, reason) => {
    await waiting(text);
    const says = (nothing: string) => `Can't read this server's data from the database; ${nothing}. ${reason}`;
    expect(await readServedGuild(manager, target)).toEqual({ ok: false, status: 503, error: says('nothing was changed') });
    expect(await sendGuildChange(manager, await planGuildChange(manager, GUILD, 'write'), writeOf()))
      .toEqual({ ok: false, status: 503, code: 'starting', error: says('nothing was saved') });
    expect(await restore()).toEqual({ status: 503, body: { success: false, error: says('nothing was restored') } });
    expect(await manager.getPanelList()).toEqual({ success: false, error: `The bot is starting and cannot take requests yet; nothing was sent to it. ${reason}` });
  });

  it.each([['no reason', undefined], ['another reason', 'choosing the main database']])('a start that reports %s keeps the text with the retry', async (_name, reason) => {
    await waiting(reason);
    const starting = 'The bot is starting and has not opened its data files yet; nothing was saved. Try again in a moment.';
    expect(await readServedGuild(manager, target)).toEqual({ ok: false, status: 503, error: starting });
    expect((await planGuildChange(manager, GUILD, 'write')).reply).toMatchObject({ code: 'starting', error: starting });
    expect((await manager.getPanelList()).error).toBe('The bot is starting and cannot take requests yet; nothing was sent to it. Try again in a moment.');
  });
});

describe('U9: a save of the web UI', () => {
  const CATEGORY = 'nb157web';
  const KEY = `global/${CATEGORY}/t.json`;
  const FILE = dataPath('global', CATEGORY, 't.json');
  let s: ReturnType<typeof webuiSessions>;

  beforeEach(() => {
    _resetRowQueue();
    fs.rmSync(dataPath('global', CATEGORY), { recursive: true, force: true });
    fs.rmSync(dataPath('.shared-mirror.json'), { force: true });
    setBackendKind('postgres');
    setGuildDataBackend(null);
    s = webuiSessions();
    useWebuiSessions({
      target: webuiWriteTarget, commitCheck: webuiCommitCheck, select: async () => ({ rows: [] }), tag: () => null, session: s.session,
    });
  });
  afterEach(() => {
    useWebuiSessions(null);
    _resetRowQueue();
    setBackendKind(null);
  });

  it('into a version it cannot read opens no session and stays queued with the reason', async () => {
    version = '{"v":13,"reads":12}';
    await settled();
    expect(writeRawAtomicTracked(FILE, '{"a":1}')).toEqual({ accepted: true });
    await vi.waitFor(() => expect(rowQueue.entryOf(KEY)?.triesFailed).not.toBe(0));
    expect(s.rows.docs.has(KEY)).toBe(false);
    expect(s.sessions()).toBe(0);
    expect(rowQueue.entryOf(KEY)).toMatchObject({ state: 'queued', cause: `the web panel cannot use the bot's main database now: ${TOO_NEW}` });
  });

  it.each([
    ['an older one that the bot changes at its next start', '{"v":10}', asVersion12, OLDER],
    ['one it cannot read', '{"v":13,"reads":12}', noBot, TOO_NEW.replace('; nothing was changed', '')],
  ])('into a database replaced by %s: the answer gives the reason and no retry', async (_name, raw, before, reason) => {
    freshWriterLock('webui');
    await before();
    version = before === asVersion12 ? '{"v":12,"reads":10}' : '{"v":10}';
    expect(await settled()).toMatchObject({ entry: A });
    version = raw;
    const reply = await manager.runLocalOp('write', async () => {
      expect(writeRawAtomicTracked(FILE, '{"a":1}')).toEqual({ accepted: true });
      await vi.waitFor(() => expect(rowQueue.entryOf(KEY)?.triesFailed).toBeGreaterThanOrEqual(1));
      return { ok: true, result: 1 };
    });
    freshWriterLock('webui');
    expect(reply).toEqual({
      ok: false, status: 503, code: 'disk',
      error: `The database did not take the write of t.json, so your change was not saved. The web panel cannot use the bot's main database now: ${reason}.`,
    });
  });

  it('into a newer version it can read is stored', async () => {
    version = '{"v":12,"reads":10}';
    await settled();
    expect(writeRawAtomicTracked(FILE, '{"a":1}')).toEqual({ accepted: true });
    await vi.waitFor(() => expect(rowQueue.entryOf(KEY)).toBeUndefined());
    expect(s.rows.docs.get(KEY)?.body.toString()).toBe('{"a":1}');
  });
});
