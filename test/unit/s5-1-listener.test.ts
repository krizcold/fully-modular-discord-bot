import crypto from 'crypto';
import http from 'http';
import net, { type AddressInfo } from 'net';
import path from 'path';
import WebSocket from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The port is a constant; the suite runs beside other work on this machine, so the listener takes a free one here.
const at = vi.hoisted(() => ({ port: 0 }));
vi.mock('../../src/webui/auth/devSite', async orig => {
  const real = await orig<any>();
  return { ...real, get DEV_SITE_PORT() { return at.port; } };
});

// S5-1 (webui-rework/S5.md sections 2, 3 and 5) through the real startWebUI: when the dev port opens, its routes against
// the table, its /ws, its sessions beside the member page's, and /webui stop and start.
import { startWebUI, type WebUiListeners } from '../../src/webui';
import { SIGN_IN_MS } from '../../src/webui/auth/devSite';
import { FileSessionStore } from '../../src/webui/auth/fileSessionStore';
import { DEV_TEXTS } from '../../src/webui/middleware/devGate';
import { ACCESS_TEXTS, accessTableFor } from '../../src/webui/middleware/accessTable';
import { BUILT_DIR } from '../../src/webui/frontendBuild';
import { testSocketPath } from '../helpers/testSocket';
import { DEV, DEV2, fakeDiscord, ORIGIN, PROOF, routesOf, send, signIn, VALUES, type Discord, type Signed } from '../helpers/s5DevSite';

const PUBLIC_DIR = path.join(__dirname, '../../src/webui/public');
const G = '700000000000000001';
const SECRET = 'test-only-s5-secret';

type Control = { stop: () => void; start: () => void };
function fakeManager() {
  const state = { control: null as Control | null, ws: null as any, asked: 0, panels: [] as unknown[] };
  return {
    state,
    postAccessLog: () => undefined,
    getStatus: () => ({ running: true }),
    migrationRunning: () => null,
    isRunning: () => true,
    writerRoute: () => ({ route: 'child' }),
    setWebSocketManager: (ws: unknown) => { state.ws = ws; },
    setWebUiControl: (control: Control) => { state.control = control; },
    dispatchNotification: async () => undefined,
    emitPanelUpdate: () => undefined,
    emitPanelLiveStatus: () => undefined,
    panelIpc: async (type: string, data: unknown) => { state.panels.push([type, data]); return { success: true, panels: [] }; },
    getFleetState: () => { state.asked += 1; return new Promise(() => undefined); },
  } as any;
}

const logs: string[] = [];
let discord: Discord;
let manager: ReturnType<typeof fakeManager>;
let listeners: WebUiListeners;
let socketPath = '';
const portOf = (server: http.Server | null) => (server!.address() as AddressInfo).port;
const dev = () => portOf(listeners.dev);

function closeAll(l: WebUiListeners | undefined) {
  return Promise.all((l ? [l.network, l.socket, l.dev] : []).map(s => new Promise<void>(done => {
    if (!s) return done();
    s.closeAllConnections();
    if (s.listening) s.close(() => done()); else done();
  })));
}

function overSocket(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    http.get({ socketPath, path: url }, res => { res.resume(); resolve(res.statusCode ?? 0); }).on('error', reject);
  });
}

beforeAll(async () => {
  Object.assign(process.env, VALUES, { SESSION_SECRET: SECRET, WEBUI_PORT: '0', ENABLE_GUILD_WEBUI: 'true', OAUTH_CALLBACK_URL: 'https://bot1.example.test/auth/discord/callback', DISCORD_CLIENT_ID: VALUES.CLIENT_ID });
  socketPath = testSocketPath('s5-1');
  process.env.SMDB_SOCKET = socketPath;
  const keep = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
  vi.spyOn(console, 'log').mockImplementation(keep);
  vi.spyOn(console, 'warn').mockImplementation(keep);
  vi.spyOn(console, 'error').mockImplementation(keep);
  discord = fakeDiscord();
  manager = fakeManager();
  listeners = await startWebUI(manager);
});
afterAll(async () => {
  manager.state.ws.close();
  await closeAll(listeners);
});
beforeEach(() => {
  process.env.DEVS = VALUES.DEVS;
  logs.length = 0;
});
afterEach(() => { vi.useRealTimers(); });

const open: WebSocket[] = [];
interface Socket { ws: WebSocket; first: any; closed: Promise<{ code: number; reason: string }> }
/** The open websocket with its first message, or the HTTP answer that refused it. */
function connect(headers: Record<string, string | undefined>, url = '/ws', port = dev()): Promise<Socket | { status: number; json: any }> {
  const given = Object.fromEntries(Object.entries({ 'x-dev-gate': PROOF, 'x-forwarded-proto': 'https', origin: ORIGIN, ...headers }).filter(([, v]) => v !== undefined)) as Record<string, string>;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${url}`, { headers: given });
    open.push(ws);
    const closed = new Promise<{ code: number; reason: string }>(done => ws.once('close', (code, reason) => done({ code, reason: String(reason) })));
    ws.once('message', data => resolve({ ws, first: JSON.parse(String(data)), closed }));
    ws.once('unexpected-response', (_req, res) => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) }));
    });
    ws.once('error', reject);
  });
}
afterEach(() => { for (const ws of open.splice(0)) ws.terminate(); });

describe('test 5: when the dev port opens', () => {
  it('is port 8081, and opens with the five values', async () => {
    expect((await vi.importActual<typeof import('../../src/webui/auth/devSite')>('../../src/webui/auth/devSite')).DEV_SITE_PORT).toBe(8081);
    expect(listeners.dev?.listening).toBe(true);
    expect((await send(dev(), { url: '/api/site' })).status).toBe(401);
  });

  it.each(Object.keys(VALUES))('without %s it does not open and one line names that value', async name => {
    process.env.SMDB_SOCKET = testSocketPath(`s5-1-${name.toLowerCase().slice(0, 8)}`);
    delete process.env[name];
    let l: WebUiListeners | undefined;
    try {
      l = await startWebUI(fakeManager());
      expect(l.dev).toBeNull();
      expect(l.network.listening).toBe(true);
      expect(logs.filter(line => line.includes('[DevSite]'))).toEqual([`[DevSite] The devs' site is off: no value for ${name}`]);
    } finally {
      process.env[name] = VALUES[name];
      process.env.SMDB_SOCKET = socketPath;
      await closeAll(l);
    }
  });
});

describe('S5-4: a sign-in through the real servers', () => {
  it('reaches the manager, which tells the bot', async () => {
    process.env.SMDB_SOCKET = testSocketPath('s5-4-told');
    const told: unknown[] = [];
    let l: WebUiListeners | undefined;
    try {
      l = await startWebUI(Object.assign(fakeManager(), { postDevSignIn: (info: unknown) => { told.push(info); } }));
      await signIn(portOf(l.dev), discord);
      expect(told).toEqual([{ account: { id: DEV.id, name: DEV.username }, refused: null, address: expect.stringMatching(/^203\.0\./) }]);
    } finally {
      process.env.SMDB_SOCKET = socketPath;
      await closeAll(l);
    }
  });
});

describe('a port another process holds', () => {
  it('is said in one line, and the other listeners serve', async () => {
    const holder = net.createServer();
    await new Promise<void>(done => holder.listen(0, '0.0.0.0', () => done()));
    at.port = (holder.address() as AddressInfo).port;
    process.env.SMDB_SOCKET = testSocketPath('s5-1-busy');
    let l: WebUiListeners | undefined;
    try {
      l = await startWebUI(fakeManager());
      expect([l.dev!.listening, l.network.listening, l.socket.listening]).toEqual([false, true, true]);
      expect(logs.filter(line => line.includes('[DevSite]'))).toEqual([expect.stringMatching(/^\[DevSite\] The port 0\.0\.0\.0:\d+ was not opened \(.*EADDRINUSE.*\): the devs' site does not answer\. Free the port, then run \/webui start in Discord or restart the bot\.$/)]);
    } finally {
      at.port = 0;
      process.env.SMDB_SOCKET = socketPath;
      await closeAll(l);
      await new Promise<void>(done => holder.close(() => done()));
    }
  });
});

const sample = (p: string) => (p === '*' ? '/config' : p).replace(/:guildId/g, G).replace(/:[A-Za-z]+/g, 'x1');

describe('test 2: the routes of the dev app and its table', () => {
  it('every row has a route, and every other route is an operator or console row, which the table refuses', () => {
    const routes = routesOf(listeners.dev!.listeners('request')[0]);
    const table = accessTableFor('dev', PUBLIC_DIR, BUILT_DIR);
    const have = new Set(routes.map(r => `${r.method} ${r.path}`));
    const without = table.rows.filter(row => !row.served && !have.has(`${row.method} ${row.path}`)).map(row => `${row.method} ${row.path}`);
    expect(without).toEqual([]);
    const refused = routes.filter(r => table.find(r.method, sample(r.path)) === undefined);
    const kinds = new Set(refused.map(r => accessTableFor('socket', PUBLIC_DIR, BUILT_DIR).find(r.method, sample(r.path))?.who));
    expect(kinds).toEqual(new Set(['operator', 'console']));
    const served = routes.filter(r => table.find(r.method, sample(r.path)) !== undefined);
    expect(served.filter(r => table.find(r.method, sample(r.path))!.path !== r.path)).toEqual([]);
    expect(served.length).toBeGreaterThan(55);
  });

  it("a panel route sends the bot the devs' site's mark on the dev port and none on the socket", async () => {
    const signed = await signIn(dev(), discord);
    manager.state.panels.length = 0;
    const out = await send(dev(), { url: '/api/panels/list', headers: { cookie: signed.cookie } });
    expect([out.status, out.json]).toEqual([200, { success: true, panels: [] }]);
    expect(await overSocket('/api/panels/list')).toBe(200);
    expect(manager.state.panels).toEqual([['panel:list', { guildId: null, fromDevSite: true }], ['panel:list', { guildId: null }]]);
  });

  it('the socket and the dev port share one instance of the owner API', () => {
    const routerOf = (server: http.Server) => (server.listeners('request')[0] as any)._router.stack.find((layer: any) => layer.name === 'router' && layer.regexp.fast_slash).handle;
    expect(routerOf(listeners.dev!)).toBe(routerOf(listeners.socket));
  });

  it('a signed-in dev reaches the real status route', async () => {
    const signed = await signIn(dev(), discord);
    expect((await send(dev(), { url: '/api/bot/status', headers: { cookie: signed.cookie } })).json).toMatchObject({ success: true, status: { running: true } });
  });
});

describe('/ws on the dev port (tests 4, 9 and 11)', () => {
  let signed: Signed;
  beforeEach(async () => { signed = await signIn(dev(), discord); });

  it.each([
    ['without the proof', { 'x-dev-gate': undefined }, 403, 'gate'],
    ['with a wrong proof', { 'x-dev-gate': 'x' }, 403, 'gate'],
    ['with another Origin', { origin: 'https://bot2.dev.example.test' }, 403, 'origin'],
    ['with no Origin', { origin: undefined }, 403, 'origin'],
    ['without a sign-in', { cookie: undefined }, 401, 'signin'],
  ] as const)('%s an upgrade is refused with its code', async (_name, over, status, code) => {
    const out = await connect({ cookie: signed.cookie, ...over });
    expect(out).toEqual({ status, json: { success: false, error: DEV_TEXTS[code === 'signin' ? 'signIn' : code], code } });
    expect(manager.state.ws.getClientCount()).toBe(0);
  });

  /** An upgrade written to the socket as it stands: the clients of ws and http refuse such a target themselves. */
  const raw = (target: string, headers: Record<string, string> = {}) => new Promise<string>((resolve, reject) => {
    const socket = net.connect(dev(), '127.0.0.1');
    let text = '';
    const done = setTimeout(() => socket.destroy(), 3_000);
    socket.on('data', chunk => { text += chunk; });
    socket.on('error', reject);
    socket.on('close', () => { clearTimeout(done); resolve(text); });
    const all = { Host: 'bot1.dev.example.test', Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers };
    socket.write(`GET ${target} HTTP/1.1\r\n${Object.entries(all).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
  });

  it.each(['foo://x', 'foo://x?y=/ws', '*'])('a target without a path (%s), which Express hands back before any check, opens nothing', async target => {
    const count = vi.spyOn(manager.state.ws as any, 'addClient');
    const bare = await raw(target);
    const proven = await raw(target, { 'x-dev-gate': PROOF, 'x-forwarded-proto': 'https', Origin: ORIGIN, Cookie: signed.cookie });
    for (const answer of [bare, proven]) {
      expect(answer).not.toMatch(/^HTTP\/1\.1 101/);
      expect(answer).not.toContain('connection:established');
    }
    expect(bare).toMatch(/^HTTP\/1\.1 403 /);
    expect(JSON.parse(bare.slice(bare.indexOf('{'), bare.lastIndexOf('}') + 1))).toEqual({ success: false, error: DEV_TEXTS.gate, code: 'gate' });
    expect(count).not.toHaveBeenCalled();
    expect(manager.state.ws.getClientCount()).toBe(0);
    count.mockRestore();
  });

  it('the raw form of a right upgrade is let in, so the cases above fail for their target alone', async () => {
    const answer = await raw('/ws', { 'x-dev-gate': PROOF, 'x-forwarded-proto': 'https', Origin: ORIGIN, Cookie: signed.cookie });
    expect(answer).toMatch(/^HTTP\/1\.1 101 /);
    expect(answer).toContain('connection:established');
  });

  it.each(['/ws/', '/WS'])('a signed-in dev who asks for %s, which the access table takes for /ws, is answered 400 and gets no websocket', async target => {
    const answer = await raw(target, { 'x-dev-gate': PROOF, 'x-forwarded-proto': 'https', Origin: ORIGIN, Cookie: signed.cookie });
    expect(answer).toMatch(/^HTTP\/1\.1 400 /);
    expect(answer).not.toContain('connection:established');
  });

  it('an upgrade on another path is 404, a refused path form 400, and a plain GET of /ws 404', async () => {
    expect(await connect({ cookie: signed.cookie }, '/api/bot/status')).toEqual({ status: 404, json: { success: false, error: ACCESS_TEXTS.noRow } });
    expect(await connect({ cookie: signed.cookie }, '/%77s')).toMatchObject({ status: 400 });
    expect((await send(dev(), { url: '/ws', headers: signed.headers })).status).toBe(404);
  });

  it('a signed-in dev gets the messages the socket\'s clients get, and the network port still has no /ws', async () => {
    const client = await connect({ cookie: signed.cookie }) as Socket;
    expect(client.first.type).toBe('connection:established');
    const next = new Promise<any>(done => client.ws.once('message', data => done(JSON.parse(String(data)))));
    manager.state.ws.broadcast('bot:log', { line: 'hello', timestamp: 't' });
    expect(await next).toMatchObject({ type: 'bot:log', data: { line: 'hello' } });
    await expect(connect({ cookie: signed.cookie }, '/ws', portOf(listeners.network))).resolves.toMatchObject({ status: 404 });
  });

  it('an upgrade whose session cannot be read answers 500, not that the gate refused it', async () => {
    const read = vi.spyOn(FileSessionStore.prototype, 'get').mockImplementation((_sid, callback) => callback(new Error('the disk broke')));
    try {
      expect(await connect({ cookie: signed.cookie })).toEqual({ status: 500, json: { error: 'An error occurred', message: 'the disk broke' } });
    } finally {
      read.mockRestore();
    }
  });

  it('one visitor cannot flood it with upgrades', async () => {
    const outs = await Promise.all(Array.from({ length: 130 }, () => connect({ 'x-forwarded-for': '198.51.100.77', cookie: undefined })));
    expect(outs.some(out => 'status' in out && out.status === 429)).toBe(true);
  });

  it('is closed when the id leaves DEVS, when the dev signs out and after 8 hours; the others stay open', async () => {
    const bob = await signIn(dev(), discord, DEV2);
    const again = await signIn(dev(), discord, DEV2);
    const [a, b, c] = await Promise.all([signed, bob, again].map(s => connect({ cookie: s.cookie }) as Promise<Socket>));
    expect(manager.state.ws.getClientCount()).toBe(3);
    process.env.DEVS = DEV2.id;
    expect(await a.closed).toEqual({ code: 1008, reason: 'Sign-in ended' });
    expect([b.ws.readyState, c.ws.readyState]).toEqual([WebSocket.OPEN, WebSocket.OPEN]);
    expect((await send(dev(), { method: 'POST', url: '/auth/logout', headers: bob.headers })).status).toBe(200);
    expect(await b.closed).toEqual({ code: 1008, reason: 'Sign-in ended' });
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + SIGN_IN_MS });
    expect(await c.closed).toEqual({ code: 1008, reason: 'Sign-in ended' });
    expect(manager.state.ws.getClientCount()).toBe(0);
  }, 180_000);
});

describe('test 10: the two pages\' sessions stay apart', () => {
  const signedCookie = (name: string, sid: string) => `${name}=${encodeURIComponent(`s:${sid}.${crypto.createHmac('sha256', SECRET).update(sid).digest('base64').replace(/=+$/, '')}`)}`;
  const memberSays = async (cookie: string) => (await (await fetch(`http://127.0.0.1:${portOf(listeners.network)}/auth/status`, { headers: { cookie } })).json()).authenticated;

  it('a member\'s session id in the dev cookie, and a dev\'s in the member cookie, sign nobody in', async () => {
    const sid = crypto.randomBytes(12).toString('hex');
    const store = new FileSessionStore();
    // Even one that holds everything a dev's session holds.
    const user = { id: DEV.id, name: 'alice', username: 'alice', guilds: [], signedInAt: Date.now(), csrfToken: 'c'.repeat(64) };
    await new Promise<void>((done, fail) => store.set(sid, { cookie: { originalMaxAge: 3_600_000, expires: new Date(Date.now() + 3_600_000), httpOnly: true, path: '/' }, passport: { user } } as any, e => (e ? fail(e) : done())));
    store.stop();
    expect(await memberSays(signedCookie('smdb.sid', sid))).toBe(true);
    const asDev = await send(dev(), { url: '/api/site', headers: { cookie: signedCookie('__Host-smdb-dev', sid) } });
    expect([asDev.status, asDev.json.code]).toEqual([401, 'signin']);

    const signed = await signIn(dev(), discord);
    const devSid = /=s%3A([\w-]+)\./.exec(signed.cookie)![1];
    expect((await send(dev(), { url: '/api/site', headers: { cookie: signedCookie('__Host-smdb-dev', devSid) } })).status).toBe(200);
    expect(await memberSays(signedCookie('smdb.sid', devSid))).toBe(false);
  });
});

describe('test 12: /webui stop and start', () => {
  it('stop closes both ports, ends an open dev request and /ws, and smdb still answers; start opens both', async () => {
    const signed = await signIn(dev(), discord);
    const client = await connect({ cookie: signed.cookie }) as Socket;
    const pending = send(dev(), { url: '/api/fleet/state', headers: { cookie: signed.cookie } }).then(() => 'answered', () => 'cut');
    await vi.waitFor(() => expect(manager.state.asked).toBe(1));
    const [oldDev, oldNetwork] = [dev(), portOf(listeners.network)];
    listeners.network.closeAllConnections();

    manager.state.control.stop();
    expect(await pending).toBe('cut');
    expect((await client.closed).code).toBe(1006);
    await vi.waitFor(() => expect([listeners.dev!.listening, listeners.network.listening]).toEqual([false, false]));
    await vi.waitFor(() => expect(logs).toContain("[DevSite] The devs' site was closed by control action"));
    await expect(send(oldDev, { url: '/' })).rejects.toThrow();
    await expect(send(oldNetwork, { url: '/' })).rejects.toThrow();
    expect(await overSocket('/api/bot/status')).toBe(200);

    manager.state.control.start();
    await vi.waitFor(() => expect([listeners.dev!.listening, listeners.network.listening]).toEqual([true, true]));
    expect((await send(dev(), { url: '/api/site', headers: { cookie: signed.cookie } })).status).toBe(200);
    expect(((await connect({ cookie: signed.cookie })) as Socket).first.type).toBe('connection:established');
    expect(logs).toContain("[DevSite] The devs' site answers on 0.0.0.0:0, through the manager's gate only");
  });

  it('a second stop closes the dev site when only the network port is closed already', async () => {
    await new Promise<void>(done => { listeners.network.close(() => done()); listeners.network.closeAllConnections(); });
    manager.state.control.stop();
    await vi.waitFor(() => expect(listeners.dev!.listening).toBe(false));
    manager.state.control.start();
    await vi.waitFor(() => expect([listeners.dev!.listening, listeners.network.listening]).toEqual([true, true]));
  });
});
