import fs from 'fs';
import { REST } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB107: a boot whose read of the switch notices Discord refuses for the token reports the refused token. The real
// bootShards over the real data layer and chooser, with discord.js's own REST answering from a script, one database
// that answers at generation 2, and process.send captured.

const h = vi.hoisted(() => ({ gateway: null as any }));

vi.mock('../../src/bot/internalSetup/fleet/placement', async orig => ({ ...(await orig<any>()), fetchGatewayInfoResult: async () => h.gateway }));
vi.mock('../../src/bot/internalSetup/fleet/nodeIdentity', async orig => ({
  ...(await orig<any>()), getNodeId: () => 'node-a', getNodeName: () => 'A', getAppVersion: () => '1.0.0',
}));
vi.mock('../../src/bot/internalSetup/ingest/ingestService', () => ({
  getIngestService: () => ({ setShardPlan: () => undefined, isStarted: () => false, getClient: () => null, setIdentifyThrottler: () => undefined }),
}));
vi.mock('../../src/bot/internalSetup/utils/dataBackends/fileBackend', async orig => ({ ...(await orig<any>()), cleanOrphanTmpFiles: async () => undefined }));
vi.mock('../../src/utils/envLoader', async orig => ({ ...(await orig<any>()), resolveDataBackend: () => 'postgres' }));

const A = 'postgresql://u:p@a:5432/bot';
const TOKEN = 'Discord refused the bot token. Press S Stop, then E Env, correct DISCORD_TOKEN, then S Start.';
const UNREAD = "can't confirm that a:5432/bot (generation 2) is still the main: the switch notices could not be read";
const DM_TAIL = "; fix the bot's DMs with its owner, or set DATA_NOTICE_CHECK=off to rely on the databases alone";
const REFUSED = `${UNREAD} (Discord refused the bot token); correct DISCORD_TOKEN in the env editor of the bot manager (or /data/.env on a bot without a manager), then restart the bot`;
const NO_TOKEN = `${UNREAD} (DISCORD_TOKEN is not set); set DISCORD_TOKEN in the env editor of the bot manager (or /data/.env on a bot without a manager), then start the bot`;

type Answer = (url: string) => Response;
const json = (status: number, body: unknown, statusText = '') =>
  new Response(JSON.stringify(body), { status, statusText, headers: { 'content-type': 'application/json' } });
const unauthorized: Answer = () => json(401, { message: '401: Unauthorized', code: 0 });
const reset = () => new TypeError('terminated', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
/** A 401 whose connection is cut before its body arrives. */
const cutUnauthorized: Answer = () =>
  new Response(new ReadableStream({ pull: controller => controller.error(reset()) }), { status: 401, headers: { 'content-type': 'application/json' } });

const savedSend = process.send;
const savedToken = process.env.DISCORD_TOKEN;
let sent: any[] = [];
let lines: string[] = [];
let requests: string[] = [];
let stop: () => void = () => undefined;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] });
  vi.resetModules();
  h.gateway = { info: null, error: 'HTTP 401' };
  sent = [];
  lines = [];
  requests = [];
  process.send = ((message: any) => {
    if (message?.type === 'discord:state') sent.push(message.data);
    return true;
  }) as any;
  process.env.DISCORD_TOKEN = 'not-a-token';
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
  }
});
afterEach(() => {
  stop();
  stop = () => undefined;
  process.send = savedSend;
  if (savedToken === undefined) delete process.env.DISCORD_TOKEN;
  else process.env.DISCORD_TOKEN = savedToken;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Real turns, so the REST reads its answers while no fake time passes. */
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await new Promise(resolve => setImmediate(resolve));
}
async function pass(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 1_000) {
    await vi.advanceTimersByTimeAsync(Math.min(1_000, left));
    await settle();
  }
}

async function boot(answer: Answer, token = 'not-a-token') {
  const messages = await import('../../src/utils/ownerMessages');
  messages._setOwnerRestFactory(options => new REST({
    ...options, makeRequest: async (url: string) => { requests.push(url); return answer(url) as any; },
  } as any).setToken(token) as any);
  const data = await import('../../src/bot/internalSetup/utils/dataBackends/boot');
  const { MainChooser } = await import('../../src/bot/internalSetup/utils/dataBackends/mainDatabase');
  const { parseAddressList } = await import('../../src/utils/databaseAddress');
  const state = await import('../../src/bot/internalSetup/fleet/discordState');
  const { bootShards } = await import('../../src/bot/internalSetup/fleet/shardBoot');
  let database: any = {
    kind: 'answered', address: 'a:5432/bot', entry: A, inRecovery: false, readOnly: false, generation: 2, machine: 'M',
    since: null, sysid: '1', started: 's', storeId: 'S',
  };
  const chooser = new MainChooser({
    ...data.mainChooserDeps(), entries: () => parseAddressList(A), probe: async () => [database], markerStoreId: () => 'S', noticeCheckOff: () => false,
  });
  data._startPostgresRuntime(chooser);
  state.startDiscordState();
  let booted = false;
  void bootShards().then(() => { booted = true; });
  stop = () => { chooser.stop(); state._resetDiscordState(); };
  await settle();
  return {
    setDatabase: (next: any) => { database = next; },
    /** The boot still waits: no database is chosen, the data layer does not serve, no shard is taken. */
    waits: () => ({ chosen: chooser.chosen(), data: data.getDataBootStatus().state, booted }),
    waitReason: () => data.getDataBootStatus().waitReason,
  };
}

const WAITS = { chosen: null, data: 'starting', booted: false };
const last = () => sent.at(-1);
const waitLines = () => lines.filter(line => line.startsWith("[Database] can't confirm"));

describe('NB107: a token Discord refuses at the read of the switch notices', () => {
  it('the 401 is reported as the refused token, and the boot waits', async () => {
    const b = await boot(unauthorized);
    await pass(2_000);
    expect(requests).toHaveLength(1);
    expect(last()).toEqual({ state: 'waiting', detail: TOKEN });
    expect(b.waitReason()).toBe(REFUSED);
    expect(b.waits()).toEqual(WAITS);
  });

  it("the library's missing-token error after the 401 is reported the same, and logged as the same cause", async () => {
    const b = await boot(unauthorized);
    await pass(240_000);
    // discord.js dropped the token at the 401, so no later read reaches Discord.
    expect(requests).toHaveLength(1);
    expect(last()).toEqual({ state: 'waiting', detail: TOKEN });
    expect(b.waitReason()).toBe(REFUSED);
    expect(waitLines()).toEqual([`[Database] ${REFUSED}; waiting`]);
    expect(lines.join('\n')).not.toMatch(/Expected token|DATA_NOTICE_CHECK|DMs|message to the owner/);
    expect(b.waits()).toEqual(WAITS);
  });

  it('NB112: a 401 whose body could not be read is reported as the refused token from the next read on', async () => {
    const b = await boot(cutUnauthorized);
    await pass(2_000);
    const cut = `${UNREAD} (a network error (terminated))`;
    expect(b.waitReason()).toBe(cut);
    await pass(240_000);
    expect(requests).toHaveLength(1);
    expect(last()).toEqual({ state: 'waiting', detail: TOKEN });
    expect(b.waitReason()).toBe(REFUSED);
    expect(waitLines()).toEqual([`[Database] ${cut}; waiting`, `[Database] ${REFUSED}; waiting`]);
    expect(lines.filter(line => line.includes('message to the owner'))).toEqual(['[Database] The message to the owner could not be sent (Discord refused the bot token)']);
    expect(lines.join('\n')).not.toMatch(/Expected token|DATA_NOTICE_CHECK|DMs/);
    expect(b.waits()).toEqual(WAITS);
  });

  it('a wait for another cause after it is reported as that cause', async () => {
    const b = await boot(unauthorized);
    await pass(40_000);
    b.setDatabase({ kind: 'failed', address: 'a:5432/bot', entry: A, cause: 'unreachable' });
    await pass(12_000);
    expect(last()).toEqual({ state: 'waiting', detail: 'it waits for its database: No database in DATA_BACKEND_URL answers (a:5432/bot: unreachable)' });
    expect(b.waits()).toEqual(WAITS);
  });

  it('a database the data layer refuses after it is reported as that refusal', async () => {
    let accepted = false;
    const b = await boot(url => {
      if (!accepted) return unauthorized(url);
      if (url.endsWith('/applications/@me')) return json(200, { owner: { id: 'owner' }, bot: { id: 'bot-b' } });
      return json(200, url.endsWith('/users/@me/channels') ? { id: 'dm-b' } : []);
    });
    const { PostgresBackend } = await import('../../src/bot/internalSetup/utils/dataBackends/postgresBackend');
    const guard = await import('../../src/bot/internalSetup/utils/dataBackends/recognitionGuard');
    vi.spyOn(PostgresBackend.prototype as any, 'makePool').mockReturnValue({ on: () => undefined, connect: async () => { throw new Error('unreachable'); }, end: async () => undefined });
    vi.spyOn(guard, 'verifyStoreIdentity').mockResolvedValue({ ok: false, reason: 'another store' });
    await pass(2_000);
    expect(last()).toEqual({ state: 'waiting', detail: TOKEN });
    accepted = true;
    process.env.DISCORD_TOKEN = 'token-b';
    await pass(12_000);
    expect(b.waits()).toEqual({ chosen: A, data: 'refused', booted: true });
    expect(last()).toEqual({ state: 'held', detail: 'another store' });
  });
});

describe('NB107: every other failure of that read keeps its text', () => {
  const fail = (error: Error): Answer => () => { throw error; };
  const closedDms: Answer = url => (url.endsWith('/users/@me/channels')
    ? json(403, { message: 'Cannot send messages to this user', code: 50007 })
    : json(200, { owner: { id: '300000000000000001' }, bot: { id: '200000000000000001' } }));

  it.each([
    ['a 500', () => json(500, {}, 'Internal Server Error'), 'not-a-token', `${UNREAD} (HTTP 500 (Internal Server Error))`],
    ['a timeout', fail(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })), 'not-a-token', `${UNREAD} (a timeout)`],
    ['a network error', fail(new TypeError('fetch failed')), 'not-a-token', `${UNREAD} (a network error (fetch failed))`],
    ['a refused DM channel', closedDms, 'not-a-token', `${UNREAD} (HTTP 403 (Cannot send messages to this user))${DM_TAIL}`],
    ['a missing token no 401 came before', unauthorized, '', NO_TOKEN],
  ] as Array<[string, Answer, string, string]>)('%s', async (_what, answer, token, reason) => {
    h.gateway = { info: { recommendedShards: 1, sessionStartLimit: null }, error: null };
    process.env.DISCORD_TOKEN = token;
    const b = await boot(answer, token);
    await pass(25_000);
    expect(sent.every(s => s.state === 'starting')).toBe(true);
    await pass(12_000);
    expect(b.waitReason()).toBe(reason);
    expect(last()).toEqual({ state: 'waiting', detail: `it waits for its database: ${reason}` });
    expect(waitLines()).toEqual([`[Database] ${reason}; waiting`]);
    expect(b.waits()).toEqual(WAITS);
  });
});

describe('NB107: a corrected token in a process that stays', () => {
  const tokenOf = (init: any) => String(new Headers(init.headers).get('authorization')).replace('Bot ', '');
  const NOTICE = { id: '1', author: { id: 'bot-b' }, embeds: [{ title: 'Main database moved', timestamp: 'd', fields: [{ name: 'Generation', value: '3' }, { name: 'Machine', value: 'M' }] }] };
  /** Discord as the bot of each token sees it: its own user and its own DM channel, a 401 for any other token. */
  const discord = (bots: Record<string, string>) => (url: string, token: string): Response => {
    const bot = bots[token];
    if (!bot) return json(401, { message: '401: Unauthorized', code: 0 });
    if (url.endsWith('/applications/@me')) return json(200, { owner: { id: 'owner' }, bot: { id: bot } });
    if (url.endsWith('/users/@me/channels')) return json(200, { id: `dm-${bot}` });
    if (!url.includes(`/channels/dm-${bot}/`)) return json(403, { message: 'Missing Access', code: 50001 });
    return json(200, url.includes('/pins') ? { items: [] } : [NOTICE]);
  };

  async function load(answer: (url: string, token: string, signal: AbortSignal) => Response | Promise<Response>) {
    const messages = await import('../../src/utils/ownerMessages');
    const env = await import('../../src/utils/envLoader');
    messages._setOwnerRestFactory(options => new REST({
      ...options, makeRequest: async (url: string, init: any) => { requests.push(tokenOf(init)); return answer(url, tokenOf(init), init.signal) as any; },
    } as any).setToken(env.loadCredentials({ quiet: true }).DISCORD_TOKEN ?? '') as any);
    return { messages, env };
  }
  const REFUSED_READ = { kind: 'failed', cause: 'Discord refused the bot token', tokenRefused: true };
  const READ = { kind: 'notice', generation: 3, machine: 'M', date: 'd', machines: ['M'] };

  it('a token saved to /data/.env after the 401 is used by the next read; until then no request goes out', async () => {
    delete process.env.DISCORD_TOKEN;
    const { messages, env } = await load(discord({ 'token-b': 'bot-b' }));
    const { dataPath } = await import('../../src/utils/dataRoot');
    try {
      expect(env.saveCredentials({ DISCORD_TOKEN: 'token-a' })).toEqual({ success: true });
      expect(await messages.readNewestNotice()).toEqual({ ...REFUSED_READ, status: 401 });
      expect(await messages.readNewestNotice()).toEqual(REFUSED_READ);
      expect(requests).toEqual(['token-a']);
      expect(env.saveCredentials({ DISCORD_TOKEN: 'token-b' })).toEqual({ success: true });
      expect(await messages.readNewestNotice({ own: true })).toEqual(READ);
    } finally {
      fs.rmSync(dataPath('.env'), { force: true });
    }
  });

  it('NB112: a token corrected after a 401 whose body could not be read is used by the next read', async () => {
    process.env.DISCORD_TOKEN = 'token-a';
    const { messages } = await load((url, token) => (token === 'token-a' ? cutUnauthorized(url) : discord({ 'token-b': 'bot-b' })(url, token)));
    expect(await messages.readNewestNotice()).toEqual({ kind: 'failed', cause: 'a network error (terminated)' });
    expect(await messages.readNewestNotice()).toEqual(REFUSED_READ);
    expect(await messages.readNewestNotice({ own: true })).toEqual(REFUSED_READ);
    expect(await messages.readNewestNotice({ budgetMs: 0 })).toEqual({ kind: 'failed', cause: 'a timeout' });
    expect(requests).toEqual(['token-a']);
    process.env.DISCORD_TOKEN = 'token-b';
    expect(await messages.readNewestNotice()).toEqual(READ);
  });

  it('NB112: with no token set nothing is sent and the token is reported as not set', async () => {
    process.env.DISCORD_TOKEN = '';
    const { messages } = await load(cutUnauthorized);
    for (let i = 0; i < 2; i++) {
      expect(await messages.readNewestNotice()).toEqual({ kind: 'failed', cause: 'DISCORD_TOKEN is not set', tokenMissing: true });
    }
    expect(requests).toEqual([]);
  });

  it.each([
    ['a code', () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); }],
    ['a cause', () => { throw new Error('socket hang up', { cause: new Error('closed') }); }],
    ['an answer cut inside its JSON', () => new Response('{"owner":', { status: 200, headers: { 'content-type': 'application/json' } })],
  ] as Array<[string, () => Response]>)('NB112: a network failure with %s does not mark a configured token', async (_what, answer) => {
    process.env.DISCORD_TOKEN = 'token-a';
    const { messages } = await load(answer);
    for (let i = 0; i < 2; i++) {
      const read = await messages.readNewestNotice();
      expect(read).toEqual({ kind: 'failed', cause: expect.stringMatching(/^a network error \(/) });
    }
    expect(requests).toEqual(['token-a', 'token-a']);
  });

  it.each(['read', 'post'])('NB112: a %s whose time ran out behind another request of its route is a timeout and does not mark the token', async what => {
    process.env.DISCORD_TOKEN = 'token-b';
    let release: ((r: Response) => void) | null = null;
    let hold = false;
    let down = false;
    const { messages } = await load((url, token) => {
      if (down) throw new TypeError('fetch failed');
      if (hold) return new Promise<Response>(resolve => { release = resolve; });
      return discord({ 'token-b': 'bot-b' })(url, token);
    });
    expect(await messages.readNewestNotice()).toEqual(READ);
    const ask = (budgetMs: number): Promise<unknown> => (what === 'read'
      ? messages.readNewestNotice({ own: true, budgetMs })
      : messages.postInPlace({ kind: 'dm' }, {}, null, Date.now() + budgetMs));
    hold = true;
    const before = requests.length;
    const first = ask(60_000);
    await settle();
    expect(release).not.toBeNull();
    expect(await ask(50)).toEqual(what === 'read'
      ? { kind: 'failed', cause: 'a timeout' }
      : { ok: false, failure: { cause: 'a timeout', timeout: true, budgetEnded: true }, sent: true });
    expect(requests).toHaveLength(before + 1);
    hold = false;
    release!(json(200, []));
    await first;
    down = true;
    expect(await messages.readNewestNotice()).toEqual({ kind: 'failed', cause: 'a network error (fetch failed)' });
  });

  it('NB112: a network failure with a code that arrives after the time ran out keeps its own cause', async () => {
    process.env.DISCORD_TOKEN = 'token-a';
    const { messages } = await load((_url, _token, signal) => new Promise<Response>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })));
    }));
    expect(await messages.readNewestNotice({ budgetMs: 50 })).toEqual({ kind: 'failed', cause: 'a network error (ECONNRESET)' });
    expect(requests).toEqual(['token-a']);
  });

  it('NB112: a read refused unsent while another read takes up the corrected token still carries the mark', async () => {
    process.env.DISCORD_TOKEN = 'token-a';
    const { messages } = await load(discord({ 'token-b': 'bot-b' }));
    expect(await messages.readNewestNotice()).toEqual({ ...REFUSED_READ, status: 401 });
    const old = messages.readNewestNotice();
    process.env.DISCORD_TOKEN = 'token-b';
    const next = messages.readNewestNotice({ own: true });
    expect(await old).toEqual(REFUSED_READ);
    expect(await next).toEqual(READ);
    expect(requests.filter(token => token === 'token-a')).toHaveLength(1);
  });

  it('a first request that is a post to a server channel marks the token its 401 refused', async () => {
    delete process.env.DISCORD_TOKEN;
    const { messages, env } = await load(discord({ 'token-b': 'bot-b' }));
    const { dataPath } = await import('../../src/utils/dataRoot');
    try {
      expect(env.saveCredentials({ DISCORD_TOKEN: 'token-a' })).toEqual({ success: true });
      expect(await messages.postInPlace({ kind: 'channel', id: '5' }, {}, null, Number.POSITIVE_INFINITY)).toMatchObject({ ok: false, failure: { status: 401 } });
      expect(requests).toEqual(['token-a']);
      expect(env.saveCredentials({ DISCORD_TOKEN: 'token-b' })).toEqual({ success: true });
      expect(await messages.readNewestNotice()).toEqual(READ);
    } finally {
      fs.rmSync(dataPath('.env'), { force: true });
    }
  });

  it('a read whose time ran out after the 401 is reported as a timeout', async () => {
    process.env.DISCORD_TOKEN = 'token-a';
    const { messages } = await load(discord({}));
    expect(await messages.readNewestNotice()).toEqual({ ...REFUSED_READ, status: 401 });
    const late = await messages.readNewestNotice({ budgetMs: 0 });
    expect(late).toEqual({ kind: 'failed', cause: 'a timeout' });
    expect(late).not.toHaveProperty('tokenRefused');
    expect(requests).toEqual(['token-a']);
  });

  it('a token set where none was is used by the next read', async () => {
    process.env.DISCORD_TOKEN = '';
    const { messages } = await load(discord({ 'token-b': 'bot-b' }));
    expect(await messages.readNewestNotice()).toEqual({ kind: 'failed', cause: 'DISCORD_TOKEN is not set', tokenMissing: true });
    expect(requests).toEqual([]);
    process.env.DISCORD_TOKEN = 'token-b';
    expect(await messages.readNewestNotice()).toEqual(READ);
  });

  it("the corrected token's bot and DM channel are looked up again", async () => {
    const bots: Record<string, string> = { 'token-a': 'bot-a', 'token-b': 'bot-b' };
    process.env.DISCORD_TOKEN = 'token-a';
    const { messages } = await load((url, token) => discord(bots)(url, token));
    expect(await messages.readNewestNotice()).toEqual({ kind: 'none' });
    delete bots['token-a'];
    expect(await messages.readNewestNotice()).toEqual({ ...REFUSED_READ, status: 401 });
    process.env.DISCORD_TOKEN = 'token-b';
    expect(await messages.readNewestNotice()).toEqual(READ);
  });

  it('a token Discord accepts stays in use until the process restarts', async () => {
    process.env.DISCORD_TOKEN = 'token-b';
    const { messages } = await load(discord({ 'token-a': 'bot-a', 'token-b': 'bot-b' }));
    expect(await messages.readNewestNotice()).toEqual(READ);
    process.env.DISCORD_TOKEN = 'token-a';
    expect(await messages.readNewestNotice()).toEqual(READ);
    expect(new Set(requests)).toEqual(new Set(['token-b']));
  });

  it('a late 401 of the refused token does not mark the corrected one', async () => {
    const bots: Record<string, string> = { 'token-a': 'bot-a', 'token-b': 'bot-b' };
    process.env.DISCORD_TOKEN = 'token-a';
    let late: ((r: Response) => void) | null = null;
    let hold = false;
    let down = false;
    const { messages } = await load((url, token) => {
      if (down) throw new TypeError('fetch failed');
      if (hold) {
        hold = false;
        return new Promise<Response>(resolve => { late = resolve; });
      }
      return discord(bots)(url, token);
    });
    expect(await messages.readNewestNotice()).toEqual({ kind: 'none' });
    hold = true;
    const dm = messages.sendOwnerDm('text', 'nonce');
    await settle();
    expect(late).not.toBeNull();
    delete bots['token-a'];
    expect(await messages.readNewestNotice()).toEqual({ ...REFUSED_READ, status: 401 });
    process.env.DISCORD_TOKEN = 'token-b';
    expect(await messages.readNewestNotice()).toEqual(READ);
    late!(json(401, { message: '401: Unauthorized', code: 0 }));
    expect(await dm).toMatchObject({ ok: false, status: 401 });
    down = true;
    expect(await messages.readNewestNotice()).toEqual({ kind: 'failed', cause: 'a network error (fetch failed)' });
  });

  it('a read under way at the correction never pairs the bot of one token and the DM channel of another', async () => {
    process.env.DISCORD_TOKEN = 'token-a';
    let late: ((r: Response) => void) | null = null;
    const { messages } = await load((url, token) => {
      if (token === 'token-a' && url.endsWith('/applications/@me')) return new Promise<Response>(resolve => { late = resolve; });
      return discord({ 'token-b': 'bot-b' })(url, token);
    });
    const read = messages.readNewestNotice({ own: true });
    await settle();
    const post = () => messages.postInPlace({ kind: 'channel', id: '5' }, {}, null, Number.POSITIVE_INFINITY);
    expect(await post()).toMatchObject({ ok: false, failure: { status: 401 } });
    process.env.DISCORD_TOKEN = 'token-b';
    expect(await post()).toMatchObject({ ok: false, failure: { status: 403 } });
    late!(json(200, { owner: { id: 'owner' }, bot: { id: 'bot-a' } }));
    expect(await read).toEqual({ kind: 'failed', cause: "the bot token was changed while the bot's owner was looked up" });
    expect(await messages.readNewestNotice({ own: true })).toEqual(READ);
  });
});
