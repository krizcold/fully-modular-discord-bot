import crypto from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import passport from 'passport';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setBackendKind } from '../helpers/backendKind';

const sess = vi.hoisted(() => ({ store: null as any, secret: 'test-only-s4-list-secret' }));
const discord = vi.hoisted(() => ({ byToken: {} as Record<string, unknown>, calls: 0 }));

vi.mock('axios', () => {
  const get = async (_url: string, opts: any) => {
    discord.calls += 1;
    const token = String(opts?.headers?.Authorization ?? '').replace(/^Bearer /, '');
    const answer = discord.byToken[token];
    if (typeof answer === 'number') throw Object.assign(new Error(`Request failed with status code ${answer}`), { response: { status: answer, headers: {} } });
    return { data: answer ?? [] };
  };
  const post = async () => { throw new Error('no token refresh in this test'); };
  const api: any = { get, post, put: post, delete: post, request: post, isAxiosError: () => false, defaults: { headers: {} }, interceptors: { request: { use: () => 0 }, response: { use: () => 0 } } };
  api.create = () => api;
  return { default: api, ...api };
});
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
  isGuildWebUIEnabled: () => true,
  isOAuthConfigured: () => true,
  configureOAuth: () => undefined,
}));

// S4 review finding 1 (webui-rework PLAN.md section 3, "A signed-in member ... admin or owner powers in a server ...
// one access table"): a member's admin rights are read from Discord. When Discord no longer accepts the sign-in (401,
// a revoked app or token), the member is signed out; when Discord cannot be read and the last list the bot read is
// older than 10 minutes, or there is none, the answer is "can't confirm". Today the bot answers from the last list
// whatever its age, or from the list saved in the session at sign-in, up to the session's 7 days.
import { clearAllCache, refreshUserGuilds } from '../../src/webui/auth/guildPermissionRefresher';
import { createNetworkApp } from '../../src/webui/server';
import { MigrationService } from '../../src/bot/internalSetup/utils/dataMigration';

const G = '700000000000000011';
const realNow = Date.now.bind(Date);
let shift = 0;
const guild = (id: string, permissions: string) => ({ id, name: 'nG', icon: null, owner: false, permissions });
const minutes = (n: number) => n * 60_000;

beforeAll(() => {
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + shift);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
beforeEach(() => {
  shift = 0;
  discord.byToken = {};
  discord.calls = 0;
  clearAllCache();
  setBackendKind('file');
});

describe('the server list the bot decides on comes from Discord, or from a list read in the last 10 minutes', () => {
  const user = (token: string) => ({ id: `u-${token}`, username: 'u', accessToken: token, guilds: [guild(G, '8')] }) as any;

  it('a 401 from Discord ends the sign-in even with a list read before', async () => {
    discord.byToken.t1 = [guild(G, '8')];
    await refreshUserGuilds(user('t1'));
    shift = minutes(6);
    discord.byToken.t1 = 401;
    await expect(refreshUserGuilds(user('t1'))).rejects.toMatchObject({ signedOut: true });
  });

  it("a 401 from Discord with no list read yet ends the sign-in; the session's saved list is not used", async () => {
    discord.byToken.t2 = 401;
    await expect(refreshUserGuilds(user('t2'))).rejects.toMatchObject({ signedOut: true });
  });

  it("Discord down and the last list older than 10 minutes: can't confirm", async () => {
    discord.byToken.t3 = [guild(G, '8')];
    await refreshUserGuilds(user('t3'));
    shift = minutes(11);
    discord.byToken.t3 = 500;
    await expect(refreshUserGuilds(user('t3'))).rejects.toMatchObject({ signedOut: false });
  });

  it("Discord down and no list read since the bot started: can't confirm, not the session's saved list", async () => {
    discord.byToken.t4 = 500;
    await expect(refreshUserGuilds(user('t4'))).rejects.toMatchObject({ signedOut: false });
  });

  it('Discord down and the last list read within 10 minutes: that list', async () => {
    discord.byToken.t5 = [guild(G, '0')];
    await refreshUserGuilds(user('t5'));
    shift = minutes(6);
    discord.byToken.t5 = 500;
    const out = await refreshUserGuilds(user('t5'));
    expect(out.guilds).toEqual([guild(G, '0')]);
  });
});

describe('the member routes refuse when Discord cannot confirm the account', () => {
  const sent: Array<{ type: string; data: any }> = [];
  const manager: any = {
    postAccessLog: () => undefined,
    getStatus: () => ({ running: true }),
    migrationRunning: () => null,
    isRunning: () => true,
    writerRoute: () => ({ route: 'child' }),
    getBotGuilds: async () => ({ success: true, guilds: [{ id: G, name: 'nG', icon: null, ownerId: '1' }] }),
    panelIpc: async (type: string, data: any) => {
      sent.push({ type, data });
      return { success: true, data: { content: 'view' }, panels: [{ id: 'gld', scope: 'guild' }] };
    },
    emitPanelUpdate: () => undefined,
    emitPanelLiveStatus: () => undefined,
  };
  let server: http.Server;
  let base = '';
  let signed = 0;

  async function signIn(token: string): Promise<string> {
    signed += 1;
    const user = { id: `8000000000000001${String(signed).padStart(2, '0')}`, username: 'a', accessToken: token, guilds: [guild(G, '8')] };
    const sid = crypto.randomBytes(12).toString('hex');
    await new Promise(resolve => sess.store.set(sid, { cookie: { originalMaxAge: 3_600_000, expires: new Date(realNow() + 3_600_000), httpOnly: true, path: '/' }, passport: { user } }, resolve));
    const sig = crypto.createHmac('sha256', sess.secret).update(sid).digest('base64').replace(/=+$/, '');
    return `smdb.sid=${encodeURIComponent(`s:${sid}.${sig}`)}`;
  }

  async function call(cookie: string, method: string, url: string, body?: unknown) {
    const headers: Record<string, string> = { cookie };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${base}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: res.status, json };
  }

  beforeAll(async () => {
    passport.serializeUser((u: any, done) => done(null, u));
    passport.deserializeUser((u: any, done) => done(null, u));
    server = http.createServer(await createNetworkApp(manager, new MigrationService(manager)));
    await new Promise<void>(done => server.listen(0, '127.0.0.1', () => done()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
  });
  beforeEach(() => { sent.length = 0; });

  it('Discord no longer accepts the sign-in: an admin row answers 401, nothing reaches the bot, and the session ends', async () => {
    discord.byToken.rv = 401;
    const cookie = await signIn('rv');
    const run = await call(cookie, 'POST', '/guild/api/panels/execute', { panelId: 'gld', guildId: G });
    expect(run.status).toBe(401);
    expect(run.json.error).toMatch(/Sign in with Discord again/);
    expect(run.json.error).toMatch(/nothing was done/);
    expect(sent).toEqual([]);
    discord.byToken.rv = [guild(G, '8')];
    const after = await call(cookie, 'GET', '/guild/api/panels/guilds');
    expect(after.status).toBe(401);
    expect(after.json.error).toBe('Sign in with Discord to use this page.');
  });

  it("Discord cannot be read and no recent list: an admin row answers 503 can't confirm and nothing reaches the bot", async () => {
    discord.byToken.dn = 500;
    const cookie = await signIn('dn');
    for (const [method, url, body] of [['GET', `/guild/api/panels/list?guildId=${G}`], ['POST', '/guild/api/panels/execute', { panelId: 'gld', guildId: G }], ['GET', `/guild/api/subscriptions/${G}/migrations`]] as const) {
      const out = await call(cookie, method, url, body);
      expect(out.status, url).toBe(503);
      expect(out.json.error, url).toMatch(/^Can't confirm/);
      expect(out.json.error, url).toMatch(/Nothing was done/);
    }
    expect(sent).toEqual([]);
  });

  it("my servers: a revoked sign-in answers 401 and Discord down answers 503; neither lists a server", async () => {
    discord.byToken.r2 = 401;
    const revoked = await call(await signIn('r2'), 'GET', '/guild/api/panels/guilds');
    expect(revoked.status).toBe(401);
    expect(revoked.json.guilds).toBeUndefined();
    discord.byToken.d2 = 500;
    const down = await call(await signIn('d2'), 'GET', '/guild/api/panels/guilds');
    expect(down.status).toBe(503);
    expect(down.json.error).toMatch(/^Can't confirm/);
    expect(down.json.guilds).toBeUndefined();
  });

  it('Discord answers: the admin lists the panels and the server', async () => {
    discord.byToken.ok = [guild(G, '8')];
    const cookie = await signIn('ok');
    expect((await call(cookie, 'GET', `/guild/api/panels/list?guildId=${G}`)).status).toBe(200);
    const mine = await call(cookie, 'GET', '/guild/api/panels/guilds');
    expect(mine.status).toBe(200);
    expect(mine.json.guilds).toEqual([{ id: G, name: 'nG', icon: null, role: 'admin' }]);
  });
});
