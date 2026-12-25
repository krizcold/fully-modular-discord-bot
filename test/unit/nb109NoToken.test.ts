import fs from 'fs';
import { REST } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB109: a bot whose DISCORD_TOKEN is not set says so. The web UI process with no bot process, its own choice of the
// database over a scripted probe at generation 1, the real read of the switch notices through discord.js's own REST,
// and the routes' answers. No case may choose a database, open a pool or send a request, except NB129's: they choose one
// and read it through a scripted pool.

const safety = vi.hoisted(() => ({ recordCrash: vi.fn(), isInSafeMode: () => false, getStatus: () => ({}), validateHealth: () => () => undefined }));
const pools = vi.hoisted(() => ({
  made: 0,
  /** NB129: the scripted database; null for none, and every connect fails. */
  answer: null as null | ((sql: string) => Promise<{ rows: any[] }>),
  asked: [] as Array<{ sql: string; bound?: number }>,
  released: [] as unknown[],
}));
vi.mock('../../src/utils/updateSafety', () => ({ getSafetyManager: () => safety }));
vi.mock('pg', async orig => {
  const real = await orig<any>();
  class Pool {
    constructor() { pools.made++; }
    on() { return this; }
    async ask(sql: string, bound?: number) {
      if (!pools.answer) throw new Error('no database in this test');
      pools.asked.push({ sql, bound });
      return pools.answer(sql);
    }
    async connect() {
      if (!pools.answer) throw new Error('no database in this test');
      return { query: (config: any) => this.ask(config.text, config.query_timeout), release: (destroy: unknown) => { pools.released.push(destroy); } };
    }
    async query(sql: string) { return this.ask(sql); }
    async end() { return undefined; }
  }
  return { ...real, Pool, default: { ...(real.default ?? real), Pool } };
});

import { dataPath } from '../../src/utils/dataRoot';
import { parseAddressList } from '../../src/utils/databaseAddress';
import { _resetOwnerMessages, _setOwnerRestFactory, postInPlace, readNewestNotice, readNoticesIn } from '../../src/utils/ownerMessages';
import type { NoticeRead, ProbeAnswer } from '../../src/bot/internalSetup/utils/dataBackends/mainDatabase';
import { tieKeeper } from '../../src/bot/internalSetup/utils/dataBackends/tieRecord';
import { _resetRowQueue, rowQueue, useWebuiSessions } from '../../src/bot/internalSetup/utils/sharedStore';
import { readMarkerStoreId } from '../../src/bot/internalSetup/utils/dataBackends/recognitionGuard';
import { _resetSharedMirror } from '../../src/bot/internalSetup/utils/sharedMirror';
import type { Client } from '../../src/cli/client';
import { dispatch } from '../../src/cli/commands';
import { BotManager } from '../../src/webui/botManager';
import { createAppStoreRoutes } from '../../src/webui/routes/appstore';
import { createConfigRoutes } from '../../src/webui/routes/config';
import { createGraveyardRoutes } from '../../src/webui/routes/graveyard';
import { createManagedRoutes } from '../../src/webui/routes/managed';
import { createSetupRoutes } from '../../src/webui/routes/setup';
import { planGuildRequest } from '../../src/webui/utils/guildRequests';
import { _resetOwnerChannel, ownerChannelFile, ownerChannelState, ownerMessagesFile, readOwnerMessageKey } from '../../src/webui/utils/ownerChannel';
import { readServedGlobal, readServedGuild } from '../../src/webui/utils/servedRead';
import { _resetWebuiChoice, _setWebuiChoiceDeps, chooseNow, getWebuiDataReader, noRetryText, noTokenText, noteWebuiChild, resolveWebuiDatabase, setWebuiDataStoreUrl } from '../../src/webui/utils/webuiDataReader';
import { setBackendKind } from '../helpers/backendKind';
import { freshWriterLock } from '../helpers/nb10Rig';

const A = 'postgres://bot:pw@a.example:5432/bot';
const GUILD = '880000000000000109';
const OWNER_CHANNEL = '500000000000000109';
const KEYS = ['DISCORD_TOKEN', 'CLIENT_ID', 'GUILD_ID'] as const;
const EDITOR = 'in the env editor of the bot manager (or /data/.env on a bot without a manager), then start the bot';
const UNREAD = "can't confirm that a.example:5432/bot (generation 1) is still the main: the switch notices could not be read";
const WHY = `${UNREAD} (DISCORD_TOKEN is not set)`;
const SET_ALL = `Set DISCORD_TOKEN, CLIENT_ID and GUILD_ID ${EDITOR}.`;
const NOT_SET = { kind: 'failed', cause: 'DISCORD_TOKEN is not set', tokenMissing: true };

const saved = Object.fromEntries(KEYS.map(key => [key, process.env[key]]));
let manager: BotManager;
let requests: string[];

function credentials(token: string, client = '', guild = ''): void {
  process.env.DISCORD_TOKEN = token;
  process.env.CLIENT_ID = client;
  process.env.GUILD_ID = guild;
}

const database = (): ProbeAnswer => ({
  kind: 'answered', address: 'a.example:5432/bot', entry: A, inRecovery: false, readOnly: false, generation: 1, machine: 'M',
  since: null, sysid: '1', started: 's', storeId: null, ownerChannel: { kind: 'none' },
} as ProbeAnswer);

function choice(notice?: NoticeRead): void {
  _setWebuiChoiceDeps({
    entries: () => parseAddressList(A), probe: async () => [database()], markerStoreId: () => null, noticeCheckOff: () => false,
    ...(notice ? { readNotice: async () => notice } : {}),
  });
}

function discord(answer: () => Response): void {
  _setOwnerRestFactory(options => new REST({
    ...options, makeRequest: async (url: string) => { requests.push(url); return answer() as any; },
  } as any).setToken(process.env.DISCORD_TOKEN ?? '') as any);
}

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  pools.made = 0;
  requests = [];
  credentials('');
  freshWriterLock('webui');
  _resetRowQueue();
  _resetSharedMirror();
  _resetOwnerMessages();
  discord(() => new Response('{}', { status: 500 }));
  setBackendKind('postgres');
  setWebuiDataStoreUrl(null);
  _resetWebuiChoice();
  choice();
  manager = new BotManager();
});

afterEach(() => {
  useWebuiSessions(null);
  _setWebuiChoiceDeps(null);
  _resetWebuiChoice();
  _setOwnerRestFactory(null);
  _resetOwnerMessages();
  _resetRowQueue();
  _resetSharedMirror();
  setBackendKind(null);
  freshWriterLock('webui');
  fs.rmSync(dataPath('.env'), { recursive: true, force: true });
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  vi.restoreAllMocks();
});

async function route(router: any, at: string, req: { params?: object; query?: object; body?: object } = {}, method = 'get'): Promise<{ status: number; body: any }> {
  const layer = router.stack.find((l: any) => l.route?.path === at && l.route.methods[method]);
  let status = 200;
  let body: any;
  const res = { status(code: number) { status = code; return res; }, json(b: unknown) { body = b; return res; } };
  await layer.route.stack.at(-1).handle({ params: {}, body: {}, query: {}, ...req }, res);
  return { status, body };
}
const repos = () => route(createAppStoreRoutes(manager), '/repos');

/** Nothing is chosen or served: no database, no pool, no write queued. */
async function nothingServed(): Promise<void> {
  expect((await chooseNow()).resolution).not.toHaveProperty('entry');
  expect(pools.made).toBe(0);
  expect(rowQueue.keys()).toEqual([]);
}

describe('NB109: the read of the switch notices with no token set', () => {
  it.each([['empty', ''], ["the compose file's placeholder", 'REPLACE WITH YOUR DISCORD BOT TOKEN']])('%s: failed, with the token named and no request sent', async (_what, token) => {
    credentials(token);
    discord(() => new Response('{}', { status: 500 }));
    if (token) _setOwnerRestFactory(options => new REST({ ...options, makeRequest: async (url: string) => { requests.push(url); return new Response('{}') as any; } } as any).setToken('') as any);
    expect(await readNewestNotice()).toEqual(NOT_SET);
    expect(await readNewestNotice({ own: true })).toEqual(NOT_SET);
    expect(await readNoticesIn({ kind: 'dm' }, Date.now() + 5_000)).toMatchObject({ ok: false, failure: { cause: 'DISCORD_TOKEN is not set' } });
    expect(requests).toEqual([]);
  });

  it('a read whose time ran out is reported as a timeout', async () => {
    expect(await readNewestNotice({ own: true, budgetMs: 0 })).toEqual({ kind: 'failed', cause: 'a timeout' });
  });

  it('a /data/.env that cannot be read may hold a token, so it is not reported as not set', async () => {
    fs.mkdirSync(dataPath('.env'));
    const read = await readNewestNotice();
    expect(read).toEqual({ kind: 'failed', cause: 'the bot token could not be read from /data/.env' });
    expect(await readNoticesIn({ kind: 'dm' }, Date.now() + 5_000)).toMatchObject({ ok: false, failure: { cause: 'the bot token could not be read from /data/.env' } });
    expect(requests).toEqual([]);
    await nothingServed();
  });

  it.each([
    ['a code', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), 'a network error (ECONNRESET)'],
    ['a cause', new TypeError('fetch failed', { cause: new Error('socket hang up') }), 'a network error (fetch failed)'],
  ])('a post under way when the token was taken out fails on the network with %s: it may have been posted', async (_what, error, cause) => {
    credentials('token-a');
    let drop: ((e: Error) => void) | null = null;
    _setOwnerRestFactory(options => new REST({
      ...options,
      makeRequest: (url: string) => {
        requests.push(url);
        if (requests.length === 1) return new Promise((_, reject) => { drop = reject; });
        return Promise.resolve(new Response('{"message":"401: Unauthorized","code":0}', { status: 401, headers: { 'content-type': 'application/json' } }));
      },
    } as any).setToken(process.env.DISCORD_TOKEN ?? '') as any);
    const post = postInPlace({ kind: 'channel', id: OWNER_CHANNEL }, { content: 'hi' }, null, Date.now() + 5_000);
    await vi.waitFor(() => expect(drop).not.toBeNull());
    expect(await readNewestNotice()).toMatchObject({ kind: 'failed', tokenRefused: true });
    credentials('');
    expect(await readNewestNotice()).toEqual(NOT_SET);
    drop!(error);
    expect(await post).toEqual({ ok: false, failure: { cause, unconfirmed: true }, sent: true });
    expect(requests).toHaveLength(2);
    await nothingServed();
  });
});

describe('NB109: the answers while the choice waits for a token', () => {
  beforeEach(async () => {
    expect((await chooseNow()).resolution).toEqual({ refusal: `${WHY}; set DISCORD_TOKEN ${EDITOR}` });
  });
  afterEach(nothingServed);

  it('an App Store route names every missing value and the start', async () => {
    expect(await repos()).toEqual({ status: 503, body: { success: false, error: `Can't read the App Store's files from the database (${WHY}); nothing was changed. ${SET_ALL}` } });
  });

  it('with the other two set, only the token is named', async () => {
    credentials('', '1', '2');
    expect((await repos()).body.error).toBe(`Can't read the App Store's files from the database (${WHY}); nothing was changed. Set DISCORD_TOKEN ${EDITOR}.`);
  });

  it.each([
    ['all three', ['token', '1', '2'], 'Start the bot.'],
    ['only the token', ['token', '', ''], `Set CLIENT_ID and GUILD_ID ${EDITOR}.`],
  ] as Array<[string, [string, string, string], string]>)('%s set since the last check: the token is not called missing any more', async (_what, values, step) => {
    credentials(...values);
    expect((await repos()).body.error).toBe(`Can't read the App Store's files from the database (DISCORD_TOKEN was not set at the last check of the main database); nothing was changed. ${step}`);
  });

  it.each([
    ['saved', ['', '', ''], ['token', '1', '2'], 'Start the bot.'],
    ['taken out again', ['token', '1', '2'], ['', '', ''], SET_ALL],
  ] as Array<[string, [string, string, string], [string, string, string], string]>)('the token %s between the refusal and its answer', (_what, before, after, step) => {
    credentials(...before);
    const { refusal } = resolveWebuiDatabase() as { refusal: string };
    credentials(...after);
    expect(noTokenText(refusal, 'this file', 'nothing was changed'))
      .toBe(`Can't read this file from the database (DISCORD_TOKEN was not set at the last check of the main database); nothing was changed. ${step}`);
  });

  it.each([
    ['the token still missing',['', '', ''], `${WHY}; set DISCORD_TOKEN ${EDITOR}`],
    ['all three set since the last check', ['token', '1', '2'], 'DISCORD_TOKEN was not set at the last check of the main database; start the bot'],
    ['only the token set since the last check', ['token', '', ''], `DISCORD_TOKEN was not set at the last check of the main database; set CLIENT_ID and GUILD_ID ${EDITOR}`],
  ] as Array<[string, [string, string, string], string]>)('the owner channel setting, %s', async (_what, values, reason) => {
    _resetOwnerChannel();
    credentials(...values);
    const setup = createSetupRoutes(manager);
    expect.soft(await route(setup, '/owner-channel')).toMatchObject({ status: 200, body: { readable: false, reason } });
    expect.soft(await route(setup, '/owner-channel', { body: { channelId: OWNER_CHANNEL } }, 'put')).toEqual({
      status: 503, body: { success: false, error: `The setting is kept in the bot's main database, which the web panel cannot use now (${reason}); nothing was changed` },
    });
    expect(requests).toEqual([]);
    expect(pools.made).toBe(0);
    expect(fs.existsSync(ownerChannelFile())).toBe(false);
  });

  it('a save of a shared file runs nothing and names the same way out', async () => {
    let ran = 0;
    expect(await manager.runLocalOp('op', async () => { ran += 1; return { ok: true }; })).toEqual({
      ok: false, status: 503, code: 'backend-unavailable', error: `Can't read the shared files from the database (${WHY}); nothing was saved. ${SET_ALL}`,
    });
    expect(ran).toBe(0);
  });

  it('a shared file opened in the editor', async () => {
    expect(await readServedGlobal(manager, { rel: 'nb109/r.json', path: dataPath('global', 'nb109', 'r.json') })).toEqual({
      ok: false, status: 503, error: `Can't read this file from the database (${WHY}); nothing was changed. ${SET_ALL}`,
    });
  });

  it("a server's file, its file list and the graveyard list", async () => {
    const file = { guildId: GUILD, module: 'm', filename: 'a.json', path: dataPath(GUILD, 'm', 'a.json') };
    expect(await readServedGuild(manager, file)).toEqual({ ok: false, status: 503, error: `Can't read this file from the database (${WHY}); nothing was changed. ${SET_ALL}` });
    expect(await route(createConfigRoutes(manager), '/list', { query: { guildId: GUILD } }))
      .toEqual({ status: 503, body: { success: false, error: `Can't read this server's files from the database (${WHY}); nothing was changed. ${SET_ALL}` } });
    const graveyard = { status: 503, body: { success: false, code: 'no-token', error: `Can't read the graveyard list from the database (${WHY}); nothing was changed. ${SET_ALL}` } };
    expect(await route(createGraveyardRoutes(manager), '/')).toEqual(graveyard);
    expect(await route(createGraveyardRoutes(manager), '/', { query: { guildId: GUILD } })).toEqual(graveyard);
  });

  it('smdb graveyard restore prints the way out and no retry', async () => {
    const stderr: string[] = [];
    const asked: string[] = [];
    vi.spyOn(process, 'exit').mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string) => { stderr.push(String(chunk)); return true; }) as never);
    const client = {
      request: async (method: string, at: string) => {
        asked.push(`${method} ${at}`);
        const { status, body } = await route(createGraveyardRoutes(manager), '/', { query: { guildId: GUILD } });
        return { status, ok: status < 300, body };
      },
    } as unknown as Client;
    await expect(dispatch(client, ['graveyard', 'restore', GUILD], {})).rejects.toThrow('exit 1');
    expect(stderr.join('')).toBe(`smdb: Nothing was restored. Can't read the graveyard list from the database (${WHY}); nothing was changed. ${SET_ALL}\n`);
    expect(asked).toEqual([`GET /api/data/graveyard?guildId=${GUILD}`]);
  });

  it("the owner's request to a server's bot", async () => {
    const plan = await planGuildRequest(manager, GUILD, 'panel:list', 'owner');
    expect(plan).toMatchObject({ kind: 'refuse', answer: { status: 503, reply: { error: `Can't read which machine runs this server from the database (${WHY}); nothing was read. ${SET_ALL}` } } });
  });
});

describe('NB109: an owner message with no token set was not sent', () => {
  const clear = () => {
    _resetOwnerChannel();
    for (const at of [ownerChannelFile(), ownerMessagesFile()]) fs.rmSync(at, { force: true });
  };
  beforeEach(() => { setBackendKind('file'); clear(); });
  afterEach(clear);

  it('the post itself answers that it was not sent', async () => {
    expect(await postInPlace({ kind: 'channel', id: OWNER_CHANNEL }, { content: 'hi' }, null, Date.now() + 5_000))
      .toEqual({ ok: false, failure: { cause: 'DISCORD_TOKEN is not set', tokenMissing: true }, sent: false });
    expect(requests).toEqual([]);
  });

  it('the test post of the owner channel setting', async () => {
    expect(await route(createSetupRoutes(manager), '/owner-channel', { body: { channelId: OWNER_CHANNEL } }, 'put'))
      .toEqual({ status: 502, body: { success: false, error: 'The test message was not sent (DISCORD_TOKEN is not set); nothing was changed' } });
    expect(fs.existsSync(ownerChannelFile())).toBe(false);
    expect(ownerChannelState().lastRefusal).toBeNull();
    expect(requests).toEqual([]);
  });

  it.each([["the owner's DMs", null], ['the chosen channel', OWNER_CHANNEL]])('notify-owner to %s', async (_what, channelId) => {
    if (channelId) fs.writeFileSync(ownerChannelFile(), JSON.stringify({ channelId }));
    expect(await route(createManagedRoutes(manager), '/notify-owner', { body: { text: 'hi', key: 'nb109' } }, 'post'))
      .toEqual({ status: 502, body: { success: false, error: 'The message was not sent (DISCORD_TOKEN is not set); nothing was posted' } });
    expect(fs.existsSync(ownerMessagesFile())).toBe(false);
    expect(ownerChannelState().lastRefusal).toBeNull();
    expect(requests).toEqual([]);
  });

  describe('NB108: with a /data/.env that cannot be read, so no token is known', () => {
    const UNREAD_TOKEN = 'the bot token could not be read from /data/.env';
    beforeEach(() => { fs.mkdirSync(dataPath('.env')); });
    afterEach(() => {
      expect(ownerChannelState().lastRefusal).toBeNull();
      expect(requests).toEqual([]);
    });

    it.each([["the owner's DMs", null], ['the chosen channel', OWNER_CHANNEL]])('notify-owner to %s', async (_what, channelId) => {
      if (channelId) fs.writeFileSync(ownerChannelFile(), JSON.stringify({ channelId }));
      expect(await route(createManagedRoutes(manager), '/notify-owner', { body: { text: 'hi', key: 'nb108' } }, 'post'))
        .toEqual({ status: 502, body: { success: false, error: `The message was not sent (${UNREAD_TOKEN}); nothing was posted` } });
      expect(fs.existsSync(ownerMessagesFile())).toBe(false);
    });

    it('the switch notice', async () => {
      setBackendKind('postgres');
      expect(await route(createManagedRoutes(manager), '/switch-notice', { body: { machine: 'M', generation: 1, date: '2026-12-23T10:00:00.000Z' } }, 'post'))
        .toMatchObject({ status: 502, body: { success: false, error: expect.stringMatching(`^The switch notice to the bot's owner was not sent \\(${UNREAD_TOKEN}\\); nothing was posted\\.`) } });
    });

    it('the test post of the owner channel setting', async () => {
      expect(await route(createSetupRoutes(manager), '/owner-channel', { body: { channelId: OWNER_CHANNEL } }, 'put'))
        .toEqual({ status: 502, body: { success: false, error: `The test message was not sent (${UNREAD_TOKEN}); nothing was changed` } });
      expect(fs.existsSync(ownerChannelFile())).toBe(false);
    });
  });
});

describe('NB112: an owner message the library refused unsent for the refused token was not sent', () => {
  const REFUSED = 'Discord refused the bot token';
  const clear = () => {
    _resetOwnerChannel();
    for (const at of [ownerChannelFile(), ownerMessagesFile()]) fs.rmSync(at, { force: true });
  };
  /** The owner's DM is known, then a 401 made discord.js drop the token. */
  beforeEach(async () => {
    setBackendKind('file');
    clear();
    credentials('token-a');
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    let accepted = true;
    _setOwnerRestFactory(options => new REST({
      ...options,
      makeRequest: async (url: string) => {
        requests.push(url);
        if (!accepted) return json(401, { message: '401: Unauthorized', code: 0 }) as any;
        if (url.endsWith('/applications/@me')) return json(200, { owner: { id: 'owner' }, bot: { id: 'bot' } }) as any;
        return json(200, url.endsWith('/users/@me/channels') ? { id: 'dm' } : []) as any;
      },
    } as any).setToken('token-a') as any);
    expect(await readNewestNotice()).toEqual({ kind: 'none' });
    accepted = false;
    expect(await readNewestNotice()).toMatchObject({ kind: 'failed', status: 401, tokenRefused: true });
    requests = [];
  });
  afterEach(() => {
    expect(requests).toEqual([]);
    expect(ownerChannelState().lastRefusal).toBeNull();
    clear();
  });

  it.each([['the DM', { kind: 'dm' }], ['a channel', { kind: 'channel', id: OWNER_CHANNEL }]] as Array<[string, Parameters<typeof postInPlace>[0]]>)('the post itself to %s', async (_what, place) => {
    expect(await postInPlace(place, { content: 'hi' }, null, Date.now() + 5_000))
      .toEqual({ ok: false, failure: { cause: REFUSED, tokenRefused: true }, sent: false });
  });

  it('the test post of the owner channel setting', async () => {
    expect(await route(createSetupRoutes(manager), '/owner-channel', { body: { channelId: OWNER_CHANNEL } }, 'put'))
      .toEqual({ status: 502, body: { success: false, error: `The test message was not sent (${REFUSED}); nothing was changed` } });
    expect(fs.existsSync(ownerChannelFile())).toBe(false);
  });

  it.each([["the owner's DMs", null], ['the chosen channel', OWNER_CHANNEL]])('notify-owner to %s', async (_what, channelId) => {
    if (channelId) fs.writeFileSync(ownerChannelFile(), JSON.stringify({ channelId }));
    expect(await route(createManagedRoutes(manager), '/notify-owner', { body: { text: 'hi', key: 'nb112' } }, 'post'))
      .toEqual({ status: 502, body: { success: false, error: `The message was not sent (${REFUSED}); nothing was posted` } });
    expect(fs.existsSync(ownerMessagesFile())).toBe(false);
  });

  it('the switch notice, with the warning to keep the old main off', async () => {
    setBackendKind('postgres');
    expect(await route(createManagedRoutes(manager), '/switch-notice', { body: { machine: 'M', generation: 1, date: '2026-12-23T10:00:00.000Z' } }, 'post'))
      .toEqual({ status: 502, body: { success: false, error: `The switch notice to the bot's owner was not sent (${REFUSED}); nothing was posted. The next switch-notice call for generation 1 tries again once the bot token is corrected. A machine whose database was the main will not learn from Discord that it was replaced: keep it off, or rejoin it as a live copy, before it starts again.` } });
  });
});

describe('NB109: every other cause keeps its answer', () => {
  it('with all three values set, a timeout is not answered as a token that was missing', async () => {
    credentials('token', '1', '2');
    choice({ kind: 'failed', cause: 'a timeout' });
    await nothingServed();
    expect((await repos()).body.error).toBe(`Can't reach the database to read the App Store's files (data backend unreachable (${UNREAD} (a timeout))); nothing was changed. Try again in a moment.`);
    await nothingServed();
  });

  it.each([
    ['a timeout', { kind: 'failed', cause: 'a timeout' }, ''],
    ['a 5xx', { kind: 'failed', cause: 'HTTP 502 (Bad Gateway)', status: 502 }, ''],
    ['closed DMs', { kind: 'failed', cause: 'HTTP 403 (Cannot send messages to this user)', status: 403 }, "; fix the bot's DMs with its owner, or set DATA_NOTICE_CHECK=off to rely on the databases alone"],
    ['a refused token', { kind: 'failed', cause: 'Discord refused the bot token', status: 401, tokenRefused: true }, '; correct DISCORD_TOKEN in the env editor of the bot manager (or /data/.env on a bot without a manager), then restart the bot'],
  ] as Array<[string, NoticeRead & { kind: 'failed' }, string]>)('%s', async (_what, notice, tail) => {
    choice(notice);
    await nothingServed();
    const why = `data backend unreachable (${UNREAD} (${notice.cause})${tail})`;
    expect((await repos()).body.error).toBe(`Can't reach the database to read the App Store's files (${why}); nothing was changed. Try again in a moment.`);
    expect((await manager.runLocalOp('op', async () => ({ ok: true }))).error).toBe(`Can't reach the database to read the shared files (${why}); nothing was saved. Try again in a moment.`);
    expect((await route(createGraveyardRoutes(manager), '/')).body.error).toBe('Data backend unreachable; retry shortly');
    await nothingServed();
  });
});

describe('NB138: the answers while a tie on record keeps the choice from every database', () => {
  const B = 'postgres://bot:pw@b.example:5432/bot';
  const main = (host: string, entry: string) => ({ ...database(), address: `${host}:5432/bot`, entry, machine: host, sysid: host }) as ProbeAnswer;
  const silent = { kind: 'failed', address: 'b.example:5432/bot', entry: B, cause: 'a timeout', atLogin: true } as ProbeAnswer;
  const file = dataPath('.main-tie.json');
  let probed: ProbeAnswer[];
  const rules = (keeper: object) => _setWebuiChoiceDeps({ entries: () => parseAddressList(`${A},${B}`), probe: async () => probed, markerStoreId: () => null, noticeCheckOff: () => true, ...keeper });
  beforeEach(() => {
    credentials('token', '1', '2');
    probed = [main('a.example', A), silent];
  });
  afterEach(() => {
    fs.rmSync(file, { force: true });
    expect(pools.made).toBe(0);
  });

  it.each([
    ['the other database does not answer', /^The bot found two databases that accepted writes at main generation 1, .* delete \/data\/\.main-tie\.json, which the bot reads at every check$/, async () => {
      rules({});
      probed = [main('a.example', A), main('b.example', B)];
      await chooseNow();
      probed = [main('a.example', A), silent];
    }],
    ['the record cannot be read', /^\/data\/\.main-tie\.json cannot be read \(.* or delete it once only one database of this bot runs$/, async () => {
      fs.writeFileSync(file, '{ not json');
      rules({ keeper: tieKeeper() });
    }],
  ] as Array<[string, RegExp, () => Promise<void>]>)('%s: every place names the tie and its way out, and no retry', async (_what, form, arrange) => {
    await arrange();
    const { refusal } = (await chooseNow()).resolution as { refusal: string };
    expect(refusal).toMatch(form);
    const said = (what: string, nothing = 'nothing was changed') => `Can't read ${what} from the database; ${nothing}. ${refusal}.`;
    expect.soft(await repos()).toEqual({ status: 503, body: { success: false, error: said("the App Store's files") } });
    expect.soft((await manager.runLocalOp('op', async () => ({ ok: true }))).error).toBe(said('the shared files', 'nothing was saved'));
    expect.soft(await route(createConfigRoutes(manager), '/list', { query: { guildId: GUILD } })).toEqual({ status: 503, body: { success: false, error: said("this server's files") } });
    expect.soft(await route(createGraveyardRoutes(manager), '/')).toEqual({ status: 503, body: { success: false, code: 'tie', error: said('the graveyard list') } });
    const stderr: string[] = [];
    vi.spyOn(process, 'exit').mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string) => { stderr.push(String(chunk)); return true; }) as never);
    const client = { request: async () => ({ ok: false, ...await route(createGraveyardRoutes(manager), '/', { query: { guildId: GUILD } }) }) } as unknown as Client;
    await expect(dispatch(client, ['graveyard', 'restore', GUILD], {})).rejects.toThrow('exit 1');
    expect(stderr.join('')).toBe(`smdb: Nothing was restored. ${said('the graveyard list')}\n`);
  });
});

describe('NB129: a read of a database without the table it asks for', () => {
  const NEVER = 'the bot has not set up its database yet: it does that at its first start';
  const FOUND = /has_database_privilege/;
  const noTable = (name: string) => Object.assign(new Error(`relation "smdb_data.${name}" does not exist`), { code: '42P01' });
  const relation = (name: string) => ({ name, kind: 'r', is_partition: false });
  const holds = (relations: object[], schema = relations.length > 0) =>
    async () => ({ rows: [{ role: 'bot', db: 'botdb', db_create: true, schema_exists: schema, schema_usage: schema || null, schema_create: schema || null, relations, meta: null }] });
  const RAW = 'relation "smdb_data.shared_docs" does not exist';
  const rawRepos = { status: 503, body: { success: false, error: `Can't reach the database to read the App Store's files (${RAW}); nothing was changed. Try again in a moment.` } };
  const catalogs = () => pools.asked.filter(q => FOUND.test(q.sql)).length;
  const clearFiles = () => { for (const name of ['.backend.json', '.migration.json', '.stores.json']) fs.rmSync(dataPath(name), { force: true }); };

  /** Every smdb_data table is missing; the catalog query gets found's answer. */
  function world(found: () => Promise<{ rows: any[] }>): void {
    pools.answer = async sql => {
      if (FOUND.test(sql)) return found();
      const table = /smdb_data\.(\w+)/.exec(sql);
      throw noTable(table ? table[1] : 'unknown');
    };
  }

  async function consoleSays(args: string[], router: () => any, at: string, query: object = {}): Promise<{ out: string; err: string }> {
    const said = { out: '', err: '' };
    vi.spyOn(process, 'exit').mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => { said.out += String(chunk); return true; }) as never);
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string) => { said.err += String(chunk); return true; }) as never);
    const client = {
      request: async () => {
        const { status, body } = await route(router(), at, { query });
        return { status, ok: status < 300, body };
      },
    } as unknown as Client;
    await expect(dispatch(client, args, {})).rejects.toThrow('exit 1');
    return said;
  }
  const consoleRepos = async () => JSON.parse((await consoleSays(['appstore', 'repos'], () => createAppStoreRoutes(manager), '/repos')).out).error;

  beforeEach(async () => {
    clearFiles();
    credentials('token', '1', '2');
    pools.asked = [];
    pools.released = [];
    _setWebuiChoiceDeps({ entries: () => parseAddressList(A), probe: async () => [database()], markerStoreId: readMarkerStoreId, noticeCheckOff: () => true });
    expect((await chooseNow()).resolution).toHaveProperty('entry', A);
    world(holds([]));
  });
  afterEach(() => {
    pools.answer = null;
    clearFiles();
    expect(pools.asked.filter(q => !/^\s*(SELECT|WITH)\b/.test(q.sql))).toEqual([]);
    expect(rowQueue.keys()).toEqual([]);
  });

  it.each([['no smdb_data schema', false], ['an empty smdb_data schema', true]])('a bot that has never started (%s): a route and the console say to start it', async (_what, schema) => {
    world(holds([], schema));
    const text = `Can't read the App Store's files from the database (${NEVER}); nothing was changed. Start the bot.`;
    expect(await repos()).toEqual({ status: 503, body: { success: false, error: text } });
    expect(catalogs()).toBe(1);
    expect(await consoleRepos()).toBe(text);
  });

  it('the values a start needs are named with it, as they are when the answer is written', async () => {
    credentials('');
    expect((await repos()).body.error).toBe(`Can't read the App Store's files from the database (${NEVER}); nothing was changed. ${SET_ALL}`);
    credentials('', '1', '2');
    const error = await getWebuiDataReader().sharedSelect('SELECT 1 FROM smdb_data.shared_docs', [], 5000).catch((e: Error) => e) as Error;
    expect(error.message).toBe(`${NEVER}; set DISCORD_TOKEN ${EDITOR}`);
    expect(noRetryText(error.message, 'this file', 'nothing was changed')).toBe(`Can't read this file from the database (${NEVER}); nothing was changed. Set DISCORD_TOKEN ${EDITOR}.`);
    credentials('token', '1', '2');
    expect(noRetryText(error.message, 'this file', 'nothing was changed')).toBe(`Can't read this file from the database (${NEVER}); nothing was changed. Start the bot.`);
  });

  it('every other place that reads the store says the same', async () => {
    const says = (what: string, nothing = 'nothing was changed') => `Can't read ${what} from the database (${NEVER}); ${nothing}. Start the bot.`;
    let ran = 0;
    expect.soft(await manager.runLocalOp('op', async () => { ran += 1; return { ok: true }; })).toEqual({ ok: false, status: 503, code: 'backend-unavailable', error: says('the shared files', 'nothing was saved') });
    expect.soft(ran).toBe(0);
    expect.soft(await readServedGlobal(manager, { rel: 'nb129/r.json', path: dataPath('global', 'nb129', 'r.json') })).toEqual({ ok: false, status: 503, error: says('this file') });
    expect.soft(await readServedGuild(manager, { guildId: GUILD, module: 'm', filename: 'a.json', path: dataPath(GUILD, 'm', 'a.json') })).toEqual({ ok: false, status: 503, error: says('this file') });
    expect.soft(await route(createConfigRoutes(manager), '/list', { query: { guildId: GUILD } })).toEqual({ status: 503, body: { success: false, error: says("this server's files") } });
    const graveyard = { status: 503, body: { success: false, code: 'no-store', error: says('the graveyard list') } };
    expect.soft(await route(createGraveyardRoutes(manager), '/')).toEqual(graveyard);
    expect.soft(await route(createGraveyardRoutes(manager), '/', { query: { guildId: GUILD } })).toEqual(graveyard);
    expect.soft(await planGuildRequest(manager, GUILD, 'panel:list', 'owner')).toMatchObject({ kind: 'refuse', answer: { status: 503, reply: { error: says('which machine runs this server', 'nothing was read') } } });
    expect.soft((await consoleSays(['graveyard', 'restore', GUILD], () => createGraveyardRoutes(manager), '/', { guildId: GUILD })).err).toBe(`smdb: Nothing was restored. ${says('the graveyard list')}\n`);
  });

  it.each([
    ['no smdb_data schema', false, 'it has no smdb_data schema'],
    ['an empty smdb_data schema', true, 'its smdb_data schema holds no table'],
  ])('a marker that records a store and a database with none (%s): the boot\'s own reason and its way out', async (_what, schema, found) => {
    fs.writeFileSync(dataPath('.backend.json'), JSON.stringify({ live: 'postgres', storeId: 'store-a', flippedAt: 1 }));
    world(holds([], schema));
    const text = "Can't read the App Store's files from the database (this machine's /data/.backend.json records store store-a, but the configured database botdb holds no store "
      + `(${found}), so this bot made no store there); nothing was changed. Point DATA_BACKEND_URL, in the env editor of the bot manager (or /data/.env on a bot without a manager), at the database that holds store store-a, `
      + "or restore that store's backup into this database, then restart the bot; or, to start a new, empty store in this database, set storeId to null in /data/.backend.json and restart the bot (the old store's data is not in this database).";
    expect(await repos()).toEqual({ status: 503, body: { success: false, error: text } });
    expect(await consoleRepos()).toBe(text);
  });

  it.each([
    ['a schema with tables and one missing', [relation('meta'), relation('guild_data')]],
    ['a meta table with no store id', [relation('meta')]],
  ])('%s keeps the database\'s own error', async (_what, relations) => {
    world(holds(relations));
    expect(await repos()).toEqual(rawRepos);
    expect(catalogs()).toBe(1);
    expect(await consoleRepos()).toBe(rawRepos.body.error);
    expect(await route(createGraveyardRoutes(manager), '/', { query: { guildId: GUILD } })).toEqual({ status: 500, body: { success: false, error: 'relation "smdb_data.guild_data_graveyard" does not exist' } });
    expect((await route(createGraveyardRoutes(manager), '/')).body).toEqual({ success: false, error: 'Data backend unreachable; retry shortly' });
  });

  it.each([
    ['a refusal', Object.assign(new Error('canceling statement'), { code: '57014' }), undefined],
    ['no answer', new Error('Query read timeout'), true],
  ])('the catalog query fails with %s: the first error stands', async (_what, failure, destroyed) => {
    world(async () => { throw failure; });
    expect(await repos()).toEqual(rawRepos);
    expect(catalogs()).toBe(1);
    expect(pools.released).toEqual([destroyed]);
    expect(await consoleRepos()).toBe(rawRepos.body.error);
    pools.released = [];
    await expect(getWebuiDataReader().holderOf(GUILD)).rejects.toMatchObject({ code: '42P01' });
    expect(pools.released).toEqual([destroyed]);
  });

  it.each([
    ['a store list with no marker beside it', () => fs.writeFileSync(dataPath('.stores.json'), '[]')],
    ['a marker that cannot be parsed', () => fs.writeFileSync(dataPath('.backend.json'), '{')],
    ['a move to JSON that retired the store the marker names', () => {
      fs.writeFileSync(dataPath('.backend.json'), JSON.stringify({ live: 'postgres', storeId: 'store-a', flippedAt: 1 }));
      fs.writeFileSync(dataPath('.migration.json'), JSON.stringify({ jobId: 'j1', to: 'file', stage: 'switching', startedAt: 1, sourceStoreId: 'store-a' }));
    }],
  ])('files that say this machine had a store (%s): the first error stands', async (_what, write) => {
    write();
    expect(await repos()).toEqual(rawRepos);
    expect(catalogs()).toBe(1);
  });

  it('a bot process that runs has started, so the first error stands', async () => {
    setWebuiDataStoreUrl({ url: A });
    await expect(getWebuiDataReader().sharedSelect('SELECT 1 FROM smdb_data.shared_docs', [], 5000)).rejects.toThrow(RAW);
    expect(catalogs()).toBe(1);
  });

  it('a maintenance boot with no marker has started too, so the first error stands', async () => {
    noteWebuiChild('maintenance-boot');
    expect((await chooseNow()).resolution).toHaveProperty('entry', A);
    await expect(getWebuiDataReader().sharedSelect('SELECT 1 FROM smdb_data.shared_docs', [], 5000)).rejects.toMatchObject({ message: RAW, code: '42P01' });
    expect(catalogs()).toBe(1);
  });

  it('a marker that records a store: the first error while a bot process reports the database, the boot\'s reason in a maintenance boot', async () => {
    fs.writeFileSync(dataPath('.backend.json'), JSON.stringify({ live: 'postgres', storeId: 'store-a', flippedAt: 1 }));
    const read = () => getWebuiDataReader().sharedSelect('SELECT 1 FROM smdb_data.shared_docs', [], 5000);
    setWebuiDataStoreUrl({ url: A });
    await expect(read()).rejects.toMatchObject({ message: RAW, code: '42P01' });
    noteWebuiChild('maintenance-boot');
    expect((await chooseNow()).resolution).toHaveProperty('entry', A);
    await expect(read()).rejects.toThrow('so this bot made no store there');
  });

  it('a restore whose graveyard list cannot be read ends with the way out and no retry', async () => {
    vi.spyOn(manager, 'writerRoute').mockReturnValue({ route: 'child' });
    const write = vi.spyOn(manager, 'writeGuildData');
    expect(await route(createGraveyardRoutes(manager), '/restore', { body: { guildId: GUILD } }, 'post'))
      .toEqual({ status: 503, body: { success: false, error: `Can't read the graveyard list from the database (${NEVER}); nothing was restored. Start the bot.` } });
    expect(write).not.toHaveBeenCalled();
  });

  it("a server's file the bot does not hold, with no holder to be read, ends with the way out and no retry", async () => {
    vi.spyOn(manager, 'readGuildData').mockResolvedValue({ ok: false, code: 'not-held' });
    expect(await readServedGuild(manager, { guildId: GUILD, module: 'm', filename: 'a.json', path: dataPath(GUILD, 'm', 'a.json') }))
      .toEqual({ ok: false, status: 503, error: `Can't read which machine runs this server from the database (${NEVER}); nothing was changed. Start the bot.` });
  });

  it('a read that works, one that fails for another cause and the owner channel ask no second query', async () => {
    const reader = getWebuiDataReader();
    await expect(reader.ownerChannelRow()).resolves.toBeNull();
    expect(pools.asked).toHaveLength(1);
    pools.answer = async () => { throw Object.assign(new Error('permission denied for schema smdb_data'), { code: '42501' }); };
    await expect(reader.holderOf(GUILD)).rejects.toThrow('permission denied for schema smdb_data');
    expect(pools.asked).toHaveLength(2);
    pools.answer = async () => ({ rows: [] });
    expect(await reader.sharedSelect('SELECT 1 FROM smdb_data.shared_docs', [], 5000)).toEqual({ rows: [] });
    expect(await reader.listGraveyard()).toEqual([]);
    expect(await reader.holderOf(GUILD)).toMatchObject({ rows: [] });
    expect(await manager.storeDocsFirst()).toBeNull();
    expect(catalogs()).toBe(0);
  });

  it('the catalog query gets the time left of the read\'s bound', async () => {
    const found = holds([]);
    pools.answer = async sql => {
      if (FOUND.test(sql)) return found();
      await new Promise(resolve => setTimeout(resolve, 60));
      throw noTable('shared_docs');
    };
    const reader = getWebuiDataReader();
    for (const read of [() => reader.sharedSelect('SELECT 1 FROM smdb_data.shared_docs', [], 1000), () => reader.holderOf(GUILD, 1000)]) {
      pools.asked = [];
      await expect(read()).rejects.toThrow(NEVER);
      expect(pools.asked).toHaveLength(2);
      expect(pools.asked[1].bound).toBeLessThanOrEqual(960);
    }
  });

  it('an owner message key is still read as not posted yet', async () => {
    expect(await readOwnerMessageKey('nb129', 5000)).toBeNull();
    world(holds([relation('guild_data')]));
    expect(await readOwnerMessageKey('nb129', 5000)).toBeNull();
  });
});
