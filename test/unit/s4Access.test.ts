import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import express from 'express';
import passport from 'passport';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readSourceText } from '../helpers/sourceText';
import { setBackendKind } from '../helpers/backendKind';

const sess = vi.hoisted(() => ({ store: null as any, secret: 'test-only-s4-secret', webUiOn: true }));

vi.mock('../../src/webui/auth/sessionManager', async orig => {
  const session = (await import('express-session')).default;
  sess.store = new session.MemoryStore();
  return {
    ...(await orig<any>()),
    getSessionMiddleware: async () => ({ store: sess.store, secret: sess.secret, resave: false, saveUninitialized: false, name: 'smdb.sid', cookie: { httpOnly: true, sameSite: 'lax' } }),
  };
});
vi.mock('../../src/webui/auth/oauthConfig', async orig => ({
  ...(await orig<any>()),
  isGuildWebUIEnabled: () => sess.webUiOn,
  isOAuthConfigured: () => true,
  configureOAuth: () => undefined,
}));
vi.mock('../../src/webui/auth/guildPermissionRefresher', () => ({ refreshUserGuilds: async (user: unknown) => user, clearUserCache: () => undefined }));

// S4 (webui-rework PLAN.md sections 1 and 3): one table, route to role, read by one middleware that refuses a route
// with no row; a test fails when a mounted route has no row. Member roles, the server list for every member, D3 (any
// signed-in user lists any server's panels), `DEVS` the one dev list (`DEV_USER_IDS` passed every admin check), D9.
// S1 (webui-rework/S1.md decision 6): the table holds both listeners' rows; the network app serves the member rows,
// the manager's hooks and the notice at /, and the socket app the 'operator' and 'dev' rows.
import { createNetworkApp } from '../../src/webui/server';
import { MigrationService } from '../../src/bot/internalSetup/utils/dataMigration';
import { BUILT_DIR, BUILT_FILES } from '../../src/webui/frontendBuild';
import { ROUTE_ROWS, accessTableFor, accessControl } from '../../src/webui/middleware/accessTable';

const PUBLIC_DIR = path.join(__dirname, '../../src/webui/public');
const networkTable = () => accessTableFor('network', PUBLIC_DIR, BUILT_DIR);
const socketTable = () => accessTableFor('socket', PUBLIC_DIR, BUILT_DIR);

const G = '700000000000000001';
const G2 = '700000000000000002';
const OTHER = '700000000000000003';
const ID = {
  dev: '800000000000000001',
  owner: '800000000000000002',
  admin: '800000000000000003',
  member: '800000000000000004',
  noRole: '800000000000000005',
  staleOwner: '800000000000000006',
};
const guild = (id: string, permissions: string, owner = false) => ({ id, name: id === G ? 'nG' : id === G2 ? 'nG2' : 'nOther', icon: null, owner, permissions });
const USERS: Record<string, any> = {
  dev: { id: ID.dev, username: 'dev', guilds: [guild(G, '0')] },
  owner: { id: ID.owner, username: 'owner', guilds: [guild(G, '2199023255551', true)] },
  admin: { id: ID.admin, username: 'admin', guilds: [guild(G, '8'), guild(G2, '0')] },
  member: { id: ID.member, username: 'member', guilds: [guild(G, '0'), guild(OTHER, '8')] },
  noRole: { id: ID.noRole, username: 'norole', guilds: [guild(OTHER, '8')] },
  staleOwner: { id: ID.staleOwner, username: 'stale', guilds: [guild(G2, '2199023255551', true)] },
};
const ROLES = ['dev', 'owner', 'admin', 'member', 'noRole', 'signedOut'] as const;
type Role = typeof ROLES[number];

const sent: Array<{ type: string; data: any }> = [];
const manager: any = {
  postAccessLog: () => undefined,
  getStatus: () => ({ running: true }),
  migrationRunning: () => null,
  isRunning: () => true,
  writerRoute: () => ({ route: 'child' }),
  getBotGuilds: async () => ({ success: true, guilds: [{ id: G, name: 'nG', icon: null, ownerId: ID.owner }, { id: G2, name: 'nG2', icon: null, ownerId: ID.owner }] }),
  isUserDev: async (id: string) => ({ success: true, isDev: id === ID.dev }),
  panelIpc: async (type: string, data: any) => {
    sent.push({ type, data });
    return { success: true, data: { content: 'view' }, panels: [{ id: 'gld', scope: 'guild' }, { id: 'raw', scope: 'guild', devOnly: true }, { id: 'sys', scope: 'system' }] };
  },
  emitPanelUpdate: () => undefined,
  emitPanelLiveStatus: () => undefined,
};

let server: http.Server;
let base = '';
let app: express.Express;
const cookies: Partial<Record<Role, string>> = {};

async function signIn(user: any): Promise<string> {
  const sid = crypto.randomBytes(12).toString('hex');
  await new Promise(resolve => sess.store.set(sid, { cookie: { originalMaxAge: 3_600_000, expires: new Date(Date.now() + 3_600_000), httpOnly: true, path: '/' }, passport: { user } }, resolve));
  const sig = crypto.createHmac('sha256', sess.secret).update(sid).digest('base64').replace(/=+$/, '');
  return `smdb.sid=${encodeURIComponent(`s:${sid}.${sig}`)}`;
}

async function req(role: Role | 'staleOwner', method: string, url: string, body?: unknown) {
  const headers: Record<string, string> = {};
  const cookie = role === 'signedOut' ? undefined : role === 'staleOwner' ? await signIn(USERS.staleOwner) : cookies[role];
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text };
}

beforeAll(async () => {
  process.env.DEV_USER_IDS = ID.dev;
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  passport.serializeUser((user: any, done) => done(null, user));
  passport.deserializeUser((user: any, done) => done(null, user));
  app = await createNetworkApp(manager, new MigrationService(manager));
  server = http.createServer(app);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', () => done()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const role of ROLES) if (role !== 'signedOut') cookies[role] = await signIn(USERS[role]);
});
afterAll(async () => {
  delete process.env.DEV_USER_IDS;
  server.closeAllConnections();
  await new Promise<void>(done => server.close(() => done()));
});
beforeEach(() => {
  setBackendKind('file');
  sess.webUiOn = true;
  sent.length = 0;
});

describe('a route with no row is refused before any route runs', () => {
  it('GET /api/no-such answers 404 with the no-row text', async () => {
    const out = await req('signedOut', 'GET', '/api/no-such');
    expect(out.status).toBe(404);
    expect(out.json).toMatchObject({ success: false, error: 'This address is not part of the web panel, so nothing was done.' });
  });

  it('a method no row names, on a path that has rows, is refused the same way', async () => {
    for (const [method, url] of [['POST', '/api/bot/status'], ['DELETE', '/guild/api/panels/guilds'], ['GET', '/guild/api/no-such'], ['POST', '/']]) {
      const out = await req('admin', method, url);
      expect(out.status, `${method} ${url}`).toBe(404);
      expect(out.json?.error, `${method} ${url}`).toBe('This address is not part of the web panel, so nothing was done.');
    }
    expect(sent).toEqual([]);
  });
});

describe('the panel list of a server is for its admins and its owner (D3)', () => {
  const url = `/guild/api/panels/list?guildId=${G}`;
  it.each([
    ['signedOut', 401], ['noRole', 403], ['member', 403], ['dev', 403], ['admin', 200], ['owner', 200],
  ] as const)('%s: %i', async (role, status) => {
    const out = await req(role, 'GET', url);
    expect(out.status).toBe(status);
    if (status === 403) expect(out.json.error).toMatch(/administrators and its owner/);
    if (status === 403) expect(out.json.error).toMatch(/Discord's list of your servers/);
    if (status === 401) expect(out.json.error).toBe('Sign in with Discord to use this page.');
    expect(sent.length).toBe(status === 200 ? 1 : 0);
  });

  it('the list leaves out system and dev-only panels', async () => {
    const out = await req('admin', 'GET', url);
    expect(out.json.panels.map((p: any) => p.id)).toEqual(['gld']);
  });

  it('with the Guild Web-UI off, the switch answers first: 503 for a signed-out request', async () => {
    sess.webUiOn = false;
    const out = await req('signedOut', 'GET', url);
    expect(out.status).toBe(503);
    expect(out.json.code).toBe('guild-webui-disabled');
  });
});

describe('DEVS is the one dev list: DEV_USER_IDS passes nothing on the member site', () => {
  it('a DEV_USER_IDS user who is not an admin of the server is refused its panels and its subscription', async () => {
    const run = await req('dev', 'POST', '/guild/api/panels/execute', { panelId: 'gld', guildId: G });
    expect(run.status).toBe(403);
    const sub = await req('dev', 'GET', `/guild/api/subscriptions/${G}`);
    expect(sub.status).toBe(403);
    expect(sent).toEqual([]);
  });

  it('a system panel request (no server) is refused to a DEVS user and sends nothing to the bot', async () => {
    for (const guildId of [null, 'null']) {
      const out = await req('dev', 'POST', '/guild/api/panels/execute', { panelId: 'sys', guildId });
      expect(out.status, String(guildId)).toBe(400);
      expect(out.json.error).toBe('The request does not name a server, so nothing was done.');
    }
    const list = await req('dev', 'GET', '/guild/api/panels/list?guildId=null');
    expect(list.status).toBe(400);
    expect(sent).toEqual([]);
  });

  it('/auth/me reports no system access field', async () => {
    const out = await req('dev', 'GET', '/auth/me');
    expect(out.status).toBe(200);
    expect(out.json.permissions).not.toHaveProperty('systemAccess');
    expect(readSourceText(__dirname, '../../src/webui/auth/permissionChecker.ts')).not.toContain('DEV_USER_IDS');
  });
});

describe('my servers: every server the member shares with the bot, with their role', () => {
  const list = async (role: Role | 'staleOwner') => {
    const out = await req(role, 'GET', '/guild/api/panels/guilds');
    expect(out.status).toBe(200);
    return out.json;
  };

  it('a member sees the server with role member; an admin with admin; the owner with owner', async () => {
    expect((await list('member')).guilds).toEqual([{ id: G, name: 'nG', icon: null, role: 'member' }]);
    expect((await list('admin')).guilds).toEqual([{ id: G, name: 'nG', icon: null, role: 'admin' }, { id: G2, name: 'nG2', icon: null, role: 'member' }]);
    expect((await list('owner')).guilds).toEqual([{ id: G, name: 'nG', icon: null, role: 'owner' }]);
  });

  it("the owner comes from the bot's own connection: Discord's stale owner flag gives admin", async () => {
    expect((await list('staleOwner')).guilds).toEqual([{ id: G2, name: 'nG2', icon: null, role: 'admin' }]);
  });

  it('a dev gets no System Panels entry and no dev flag; a member of no shared server gets an empty list', async () => {
    const dev = await list('dev');
    expect(dev.guilds).toEqual([{ id: G, name: 'nG', icon: null, role: 'member' }]);
    expect(dev).not.toHaveProperty('isDev');
    expect((await list('noRole')).guilds).toEqual([]);
  });
});

describe('adopting or cancelling a subscription found at the provider is for an admin of that server', () => {
  const sub = `/guild/api/subscriptions/${G}/orphans/no-such-provider/sub_1`;
  const both = [['POST', `${sub}/adopt`], ['DELETE', sub]] as const;
  it.each(['admin', 'owner'] as const)('%s: passes the table and reaches the route, for adopt and cancel', async role => {
    for (const [method, url] of both) {
      const out = await req(role, method, url, method === 'POST' ? { plan: { kind: 'install' } } : undefined);
      expect([401, 403, 404], `${method} ${url}`).not.toContain(out.status);
    }
  });
  it.each(['member', 'noRole', 'dev'] as const)('%s: 403 with the admin refusal, for adopt and cancel', async role => {
    for (const [method, url] of both) {
      const out = await req(role, method, url, method === 'POST' ? { plan: { kind: 'install' } } : undefined);
      expect(out.status, `${method} ${url}`).toBe(403);
      expect(out.json?.error, `${method} ${url}`).toMatch(/administrators and its owner/);
    }
    expect(sent).toEqual([]);
  });
});

describe('D9: the subscription routes say what they check', () => {
  it('the read route names Administrator or owner, not Manage Server', () => {
    const src = readSourceText(__dirname, '../../src/webui/routes/guildSubscriptions.ts');
    expect(src).not.toContain('Manage Server');
  });
});

// ---- The table itself ----

type Row = { method: string; path: string; who: string; guildFrom?: string; served?: string };

function mountOf(layer: any): string {
  if (layer.regexp.fast_slash) return '';
  const m = /^\^(.*)\\\/\?\(\?=\\\/\|\$\)$/.exec(layer.regexp.source);
  if (!m) throw new Error(`cannot read the mount path of ${layer.regexp.source}`);
  return m[1].replace(/\\\//g, '/');
}

function routesOf(stack: any[], prefix = ''): Array<{ method: string; path: string }> {
  const out: Array<{ method: string; path: string }> = [];
  for (const layer of stack) {
    if (layer.route) {
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const p of paths) {
        for (const m of Object.keys(layer.route.methods)) {
          if (m === '_all') continue;
          const full = p === '*' ? '*' : `${prefix}${p === '/' && prefix ? '' : p}`;
          out.push({ method: m.toUpperCase(), path: full });
        }
      }
    } else if (layer.name === 'router' && layer.handle?.stack) {
      out.push(...routesOf(layer.handle.stack, prefix + mountOf(layer)));
    }
  }
  return out;
}

const sample = (p: string) => (p === '*' ? '/logs' : p).replace(/:guildId/g, G).replace(/:[A-Za-z]+/g, 'x1').replace(/\*$/, 'tab');

function filesUnder(dir: string, rel = ''): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...filesUnder(dir, next));
    else out.push(next);
  }
  return out;
}

describe('every route the network app mounts has its row, and every row a route', () => {
  it('each route on the real network app finds a row with exactly its path', () => {
    const table = networkTable();
    const routes = routesOf((app as any)._router.stack);
    expect(routes.length).toBeGreaterThan(35);
    const missing = routes.filter(r => table.find(r.method, sample(r.path))?.path !== r.path).map(r => `${r.method} ${r.path}`);
    expect(missing).toEqual([]);
  });

  it('each network route row names a real route (no stale rows)', () => {
    const routes = new Set(routesOf((app as any)._router.stack).map(r => `${r.method} ${r.path}`));
    const stale = networkTable().rows.filter((r: Row) => !r.served && !routes.has(`${r.method} ${r.path}`)).map((r: Row) => `${r.method} ${r.path}`);
    expect(stale).toEqual([]);
  });

  it('no two rows of either listener name the same method and path, so no row hides behind another', () => {
    const seen = new Set<string>();
    const rows = [...networkTable().rows, ...socketTable().rows];
    expect(rows.length).toBe(new Set(rows).size);
    const twice = rows.map((r: Row) => `${r.method} ${r.path.toLowerCase()}`).filter((k: string) => (seen.has(k) ? true : (seen.add(k), false)));
    expect(twice).toEqual([]);
  });

  it('each file under assets/ has a public GET row on the network; every other file has no row on either listener', () => {
    const files = [...new Set([...filesUnder(PUBLIC_DIR), ...filesUnder(BUILT_DIR), ...BUILT_FILES])];
    expect(files).toContain('index.html');
    expect(files).toContain('admin.js');
    for (const file of files) {
      const row = networkTable().find('GET', `/${file}`);
      if (file.startsWith('assets/')) {
        expect(row?.path, file).toBe(`/${file}`);
        expect(row?.who, file).toBe('public');
      } else {
        expect(row, file).toBeUndefined();
      }
      expect(socketTable().find('GET', `/${file}`), file).toBeUndefined();
    }
  });

  it('the websocket at /ws has a dev row on the socket and none on the network', () => {
    expect(readSourceText(__dirname, '../../src/webui/websocketManager.ts')).toMatch(/path: '\/ws'/);
    expect(socketTable().rows.find((r: Row) => r.method === 'WS')).toMatchObject({ path: '/ws', who: 'dev', served: 'ws' });
    expect(networkTable().rows.find((r: Row) => r.method === 'WS')).toBeUndefined();
  });
});

// Who passes each member route, written here apart from the table (PLAN.md section 1; owner-only purchase and
// payer-only billing are P8).
const PINNED: Array<[string, string, string]> = [
  ['GET', '/guild/api/panels/guilds', 'signed-in'],
  ['GET', '/guild/api/panels/list', 'admin'],
  ['GET', '/guild/api/panels/channels', 'admin'],
  ['GET', '/guild/api/panels/roles', 'admin'],
  ['POST', '/guild/api/panels/execute', 'admin'],
  ['POST', '/guild/api/panels/button', 'admin'],
  ['POST', '/guild/api/panels/dropdown', 'admin'],
  ['POST', '/guild/api/panels/modal', 'admin'],
  ['GET', '/guild/api/subscriptions/patreon/start', 'public'],
  ['GET', '/guild/api/subscriptions/patreon/callback', 'public'],
  ['DELETE', '/guild/api/subscriptions/patreon/link', 'signed-in'],
  ['GET', '/guild/api/subscriptions/:guildId', 'admin'],
  ['POST', '/guild/api/subscriptions/:guildId/coupon/preview', 'admin'],
  ['POST', '/guild/api/subscriptions/:guildId/paid', 'admin'],
  ['DELETE', '/guild/api/subscriptions/:guildId/paid', 'admin'],
  ['POST', '/guild/api/subscriptions/:guildId/paid/reactivate', 'admin'],
  ['POST', '/guild/api/subscriptions/:guildId/paid/expire-now', 'admin'],
  ['GET', '/guild/api/subscriptions/:guildId/orphans', 'admin'],
  ['POST', '/guild/api/subscriptions/:guildId/orphans/:providerId/:providerSubId/adopt', 'admin'],
  ['DELETE', '/guild/api/subscriptions/:guildId/orphans/:providerId/:providerSubId', 'admin'],
  ['POST', '/guild/api/subscriptions/:guildId/paid/billing-portal', 'admin'],
  ['DELETE', '/guild/api/subscriptions/:guildId/paused/:subscriptionId', 'admin'],
  ['DELETE', '/guild/api/subscriptions/:guildId/provider-links/:providerId', 'admin'],
  ['GET', '/guild/api/subscriptions/:guildId/migrations', 'admin'],
  ['PUT', '/guild/api/subscriptions/:guildId/migrations/:migrationId', 'admin'],
  ['PUT', '/guild/api/subscriptions/:guildId/notifications-channel', 'admin'],
  ['GET', '/auth/discord', 'public'],
  ['GET', '/auth/discord/callback', 'public'],
  ['GET', '/auth/logout', 'public'],
  ['GET', '/auth/me', 'public'],
  ['GET', '/auth/status', 'public'],
  ['POST', '/webhook/:providerId', 'public'],
  ['GET', '/guild', 'public'],
  ['GET', '/guild/*', 'public'],
];

describe('the table gives each route the role the plan gives it', () => {
  it('each member route, the webhook and the member page have the pinned kind on the network', () => {
    const table = networkTable();
    for (const [method, p, who] of PINNED) expect(table.find(method, sample(p))?.who, `${method} ${p}`).toBe(who);
  });

  it('the only /api routes on the network are /api/managed, the manager; every other /api row is operator, console or dev, and /api/site the dev port\'s', () => {
    const api = routesOf((app as any)._router.stack).filter(r => r.path.startsWith('/api/'));
    expect(api.length).toBeGreaterThan(0);
    for (const r of api) {
      expect(r.path, `${r.method} ${r.path}`).toMatch(/^\/api\/managed\//);
      expect(networkTable().find(r.method, sample(r.path))?.who, `${r.method} ${r.path}`).toBe('manager');
    }
    const ownerApi = ROUTE_ROWS.filter(r => r.path.startsWith('/api/') && !r.path.startsWith('/api/managed/'));
    expect(ownerApi.length).toBeGreaterThan(130);
    for (const r of ownerApi) expect(r.path === '/api/site' ? ['signed-dev'] : ['operator', 'console', 'dev'], `${r.method} ${r.path}`).toContain(r.who);
  });

  it('/ is the public notice; the old page tabs and paths outside the table have no row on either listener', () => {
    expect(networkTable().find('GET', '/')?.who).toBe('public');
    for (const table of [networkTable(), socketTable()]) {
      for (const p of ['/logs', '/config/files', '/api/x', '/auth/x', '/webhook/x', '/guild/api/x', '/assets/no-such.js', '/ws', '/x.js']) {
        expect(table.find('GET', p), p).toBeUndefined();
      }
    }
    expect(socketTable().find('GET', '/')).toBeUndefined();
  });
});

describe('each row, each role: the middleware applies the kind', () => {
  const probes: Array<{ table: ReturnType<typeof networkTable>; server: http.Server; base: string }> = [];
  beforeAll(async () => {
    for (const table of [networkTable(), socketTable()]) {
      const a = express();
      a.use((rq: any, _rs, next) => {
        const who = rq.headers['x-role'];
        rq.user = who && who !== 'signedOut' ? USERS[who] : undefined;
        rq.isAuthenticated = () => !!rq.user;
        rq.session = { save: (cb: any) => cb() };
        next();
      });
      a.use(accessControl(table));
      a.all('*', (_rq, rs) => { rs.status(299).json({ reached: true }); });
      const server = http.createServer(a);
      await new Promise<void>(done => server.listen(0, '127.0.0.1', () => done()));
      probes.push({ table, server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    }
  });
  afterAll(async () => {
    for (const { server } of probes) {
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
    }
  });

  // This middleware meets operator, console and dev rows on the socket only, where whoever can open it runs code in the
  // container; the dev port has its own (s5-1-gate.test.ts).
  const expected = (who: string, role: Role): number => {
    if (who === 'public' || who === 'manager' || who === 'operator' || who === 'console' || who === 'dev') return 299;
    if (role === 'signedOut') return 401;
    if (who === 'signed-in') return 299;
    return role === 'owner' || role === 'admin' ? 299 : 403;
  };

  it('every row of each listener answers each of the six roles as its kind says', async () => {
    const wrong: string[] = [];
    let checked = 0;
    for (const { table, base: probeBase } of probes) {
      for (const row of table.rows as Row[]) {
        if (row.method === 'WS') continue;
        let url = sample(row.path);
        const body = row.guildFrom === 'body' ? { guildId: G } : undefined;
        if (row.guildFrom === 'query') url += `?guildId=${G}`;
        for (const role of ROLES) {
          const res = await fetch(`${probeBase}${url}`, {
            method: row.method, headers: { 'x-role': role, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
          });
          await res.arrayBuffer();
          checked += 1;
          const want = expected(row.who, role);
          if (res.status !== want) wrong.push(`${row.method} ${row.path} as ${role}: ${res.status}, want ${want}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(checked).toBeGreaterThan(6 * 150);
  });
});
