import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import { createRequire } from 'module';
import type { AddressInfo } from 'net';
import path from 'path';
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const built = vi.hoisted(() => ({ dir: '' }));
vi.mock('../../src/webui/frontendBuild', async orig => {
  const [real, nodeFs, nodeOs, nodePath] = [await orig<any>(), await import('fs'), await import('os'), await import('path')];
  built.dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 's5-1-built-'));
  return { ...real, BUILT_DIR: built.dir };
});

// S5-1 (webui-rework/S5.md sections 2, 3 and 5): the dev port's app in front of a stand-in owner API that records what
// reaches it, so a refusal shows that no handler ran.
import { createDevApp } from '../../src/webui/server';
import { createConfigRoutes } from '../../src/webui/routes/config';
import { createPluginRoutes, PLUGIN_CONTENT_TYPE } from '../../src/webui/routes/plugins';
import type { BotManager } from '../../src/webui/botManager';
import { gateProof, readDevSite, SIGN_IN_MS, type DevSite } from '../../src/webui/auth/devSite';
import { DEV_TEXTS, refuseBare, signInCheck } from '../../src/webui/middleware/devGate';
import { SIGN_IN_REFUSALS } from '../../src/webui/auth/devSignIn';
import { setAccessLogDispatcher, type DevSignInInfo } from '../../src/webui/utils/accessLog';
import { ACCESS_TEXTS, ROUTE_ROWS, accessTableFor } from '../../src/webui/middleware/accessTable';
import { MISSING_BUILD_MESSAGE } from '../../src/webui/frontendBuild';
import { dataPath } from '../../src/utils/dataRoot';
import { FileSessionStore } from '../../src/webui/auth/fileSessionStore';
import { flushAll, isSharedPath } from '../../src/bot/internalSetup/utils/dataManager';
import { ROOT_CONFIG_PATH } from '../../src/bot/internalSetup/utils/configManager';
import { STORE_MAX_BYTES } from '../../src/bot/internalSetup/utils/storableData';
import { BACKUPS, FakeChild, botFor, put, readJson } from '../helpers/configRig';
import {
  cookieOf, DEV, DEV2, fakeDiscord, finishSignIn, ORIGIN, PROOF, send as sendTo, signIn as signInAt, startSignIn as startAt, STRANGER, TOKEN, VALUES,
  type Discord, type Sent, type Signed,
} from '../helpers/s5DevSite';

const PUBLIC_DIR = path.join(__dirname, '../../src/webui/public');
const G = '700000000000000001';
const sample = (p: string) => p.replace(/:guildId/g, G).replace(/:[A-Za-z]+/g, 'x1');

const child = new FakeChild();
const reached: string[] = [];
const forwarded: Array<{ type: string; data: any }> = [];
let answer: 'record' | 'routes' | 'hang' = 'record';
let server: http.Server;
let port = 0;
let discord: Discord;
const logs: string[] = [];
const errors: string[] = [];

const send = (sent: Sent) => sendTo(port, sent);
const signIn = (account?: Record<string, unknown>) => signInAt(port, discord, account);
const startSignIn = (cookie?: string) => startAt(port, cookie);
const devRows = () => accessTableFor('dev', PUBLIC_DIR, built.dir).rows;
const sessionFiles = () => fs.readdirSync(dataPath('_sessions', 'dev')).filter(name => name.endsWith('.json'));
const siteOf = (): DevSite => (readDevSite() as { site: DevSite }).site;

beforeAll(async () => {
  Object.assign(process.env, VALUES);
  process.env.SESSION_SECRET = 'test-only-s5-secret';
  fs.mkdirSync(path.join(built.dir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(built.dir, 'admin.js'), '/* admin */');
  fs.writeFileSync(path.join(built.dir, 'assets', 'vendor.js'), '/* vendor */');
  fs.mkdirSync(BACKUPS(), { recursive: true });
  const ownerApi = express.Router();
  ownerApi.use((req, res, next) => {
    if (!/^\/api\//i.test(req.path)) return next();
    reached.push(`${req.method} ${req.path}`);
    if (answer === 'routes') return next();
    if (answer === 'record') res.status(202).json({ reached: true, body: req.body ?? null });
  });
  ownerApi.use('/api/config', createConfigRoutes(botFor(child)));
  ownerApi.use('/api/plugins', createPluginRoutes({
    panelIpc: async (type: string, data: unknown) => { forwarded.push({ type, data }); return { success: true }; },
  } as unknown as BotManager));
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')); });
  discord = fakeDiscord();
  server = http.createServer(createDevApp({} as BotManager, siteOf(), ownerApi).app);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', () => done()));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(done => server.close(() => done()));
  fs.rmSync(built.dir, { recursive: true, force: true });
});
beforeEach(() => {
  process.env.DEVS = VALUES.DEVS;
  discord.failToken = null;
  discord.failProfile = null;
  discord.profileBody = null;
  answer = 'record';
  reached.length = 0;
  logs.length = 0;
  errors.length = 0;
});
afterEach(() => { vi.useRealTimers(); });

describe('the values the site needs', () => {
  it('takes them all, the bot\'s own application, and the proof the manager computes', () => {
    expect(siteOf()).toEqual({
      origin: ORIGIN, callbackUrl: `${ORIGIN}/auth/discord/callback`, clientId: VALUES.CLIENT_ID, clientSecret: VALUES.DISCORD_CLIENT_SECRET, proof: PROOF,
    });
    // The manager's tests hold the same pair (S5.md test 21).
    expect(gateProof('0f8fad5b-d9cb-469f-a165-70867728950e')).toBe('4b39f0e043f895a09c0aa0f1c98beb7da98da5549dcb81dbb7f9dfa9f0fce617');
  });

  it('DISCORD_CLIENT_ID wins over CLIENT_ID', () => {
    process.env.DISCORD_CLIENT_ID = '700000000000000099';
    try {
      expect(siteOf().clientId).toBe('700000000000000099');
    } finally {
      delete process.env.DISCORD_CLIENT_ID;
    }
  });

  it.each(Object.keys(VALUES))('without %s, or with it blank, the site is off and the reason names it alone', name => {
    try {
      for (const value of [undefined, '', '  ']) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
        expect(readDevSite()).toEqual({ off: `no value for ${name}` });
      }
    } finally {
      process.env[name] = VALUES[name];
    }
  });

  it('without two of them the reason names both', () => {
    delete process.env.DEV_SITE_URL;
    delete process.env.CLIENT_ID;
    try {
      expect(readDevSite()).toEqual({ off: 'no value for DEV_SITE_URL, CLIENT_ID' });
    } finally {
      Object.assign(process.env, VALUES);
    }
  });

  it('are read without a line in the log', () => {
    const env = dataPath('.env');
    fs.writeFileSync(env, 'NB164F=1\n');
    try {
      siteOf();
    } finally {
      fs.rmSync(env);
      siteOf();
    }
    expect(logs).toEqual([]);
  });

  it.each(['http://bot1.dev.example.test', 'bot1.dev.example.test'])('an address that is not https keeps it off: %s', url => {
    process.env.DEV_SITE_URL = url;
    try {
      expect(readDevSite()).toEqual({ off: 'DEV_SITE_URL is not an https address' });
    } finally {
      process.env.DEV_SITE_URL = VALUES.DEV_SITE_URL;
    }
  });
});

describe('the texts a visitor reads', () => {
  it('of a refused sign-in', async () => {
    const shown = (out: { text: string }) => /<h1>Not signed in<\/h1><p>(.*?)<\/p>/.exec(out.text)?.[1];
    const signInAs = async (account: Record<string, unknown>) => {
      discord.account = account;
      return shown(await finishSignIn(port, await startSignIn()));
    };
    expect(await signInAs(STRANGER)).toBe("This Discord account is not in this bot's dev list, so you were not signed in.");
    expect(await signInAs({ ...DEV, mfa_enabled: false }))
      .toBe('Discord does not report two-factor authentication as on for this account, so you were not signed in. Turn it on in Discord, then sign in again.');
    expect(shown(await send({ url: '/auth/discord/callback?code=c1&state=x' })))
      .toBe('This answer does not belong to the last sign-in started in this browser, so you were not signed in.');
    expect(shown(await send({ url: '/auth/discord/callback?error=access_denied' }))).toBe('The sign-in was cancelled in Discord, so you were not signed in.');
    discord.failToken = { statusCode: 400, data: '{}' };
    expect(await signInAs(DEV)).toBe('Discord did not confirm the sign-in, so you were not signed in.');
    discord.failToken = null;
    const started = await startSignIn();
    const full = vi.spyOn(FileSessionStore.prototype, 'set').mockImplementation((_sid, _session, callback) => callback?.(new Error('the disk is full')));
    try {
      expect(shown(await finishSignIn(port, started))).toBe('The sign-in could not be saved, so you were not signed in.');
    } finally {
      full.mockRestore();
    }
  });

  it('of a refused request', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-26T06:00:00Z') });
    const start = Date.now();
    const signed = await signIn();
    const error = async (sent: Sent) => (await send(sent)).json?.error;
    const change = { method: 'POST', url: '/api/bot/restart' };
    expect(await error({ url: '/', headers: { 'x-dev-gate': undefined } })).toBe('This address answers only behind its login page, so nothing was done.');
    expect(await error({ url: '/api/bot/status' })).toBe('Sign in with Discord to use this site.');
    expect(await error({ ...change, headers: { ...signed.headers, origin: undefined } }))
      .toBe("This request did not come from the site's own address, so nothing was done.");
    expect(await error({ ...change, headers: { ...signed.headers, 'x-csrf-token': undefined } }))
      .toBe('This request does not carry the token of your current sign-in, so nothing was done.');
    process.env.DEVS = DEV2.id;
    expect(await error({ ...change, headers: signed.headers })).toBe("This account is no longer in the bot's dev list, so nothing was done.");
    process.env.DEVS = VALUES.DEVS;
    vi.setSystemTime(start + SIGN_IN_MS / 2);
    expect((await send({ url: '/api/bot/status', headers: signed.headers })).status).toBe(202);
    vi.setSystemTime(start + SIGN_IN_MS);
    expect(await error({ ...change, headers: signed.headers })).toBe('Your sign-in ended, so nothing was done. Sign in again.');
  });
});

describe('test 4: the gate comes before everything', () => {
  const PATHS = ['/', '/auth/discord', '/api/site', '/ws', '/admin.js', '/api/no-such', '/api/x/../y', '/api/bot/status'];
  it.each([
    ['no proof', undefined], ['a wrong proof', 'f'.repeat(64)], ['a proof of another length', PROOF.slice(1)], ['an empty proof', ''], ['the token itself', TOKEN],
  ])('%s: 403 on every path, no cookie, no session file, nothing ran', async (_name, proof) => {
    const signed = await signIn();
    reached.length = 0;
    const before = sessionFiles();
    for (const url of PATHS) {
      for (const method of ['GET', 'HEAD', 'POST', 'OPTIONS']) {
        const out = await send({ method, url, headers: { ...signed.headers, 'x-dev-gate': proof, 'remote-user': 'devs', 'x-forwarded-user': 'devs', 'x-forwarded-host': 'bot1.dev.example.test' } });
        expect(out.status, `${method} ${url}`).toBe(403);
        if (method !== 'HEAD') expect(out.json, `${method} ${url}`).toEqual({ success: false, error: DEV_TEXTS.gate, code: 'gate' });
        expect(out.headers['set-cookie'], `${method} ${url}`).toBeUndefined();
      }
    }
    expect(sessionFiles()).toEqual(before);
    expect(reached).toEqual([]);
  });

  it('a request without the proof uses up none of a visitor\'s allowance', async () => {
    const from = { 'x-forwarded-for': '198.51.100.7' };
    for (let i = 0; i < 120; i++) await send({ url: '/', headers: { ...from, 'x-dev-gate': undefined } });
    expect((await send({ url: '/', headers: from })).status).toBe(200);
  });
});

describe('the gate\'s refusal of an upgrade that Express never saw', () => {
  async function answered(handle: (res: http.ServerResponse) => void) {
    const plain = http.createServer((_req, res) => handle(res));
    await new Promise<void>(done => plain.listen(0, '127.0.0.1', () => done()));
    try {
      return await sendTo((plain.address() as AddressInfo).port, { url: '/' });
    } finally {
      plain.closeAllConnections();
      await new Promise<void>(done => plain.close(() => done()));
    }
  }

  it('is the gate\'s JSON, which no cache keeps', async () => {
    const out = await answered(refuseBare);
    expect([out.status, out.json]).toEqual([403, { success: false, error: DEV_TEXTS.gate, code: 'gate' }]);
    expect([out.headers['content-type'], out.headers['cache-control']]).toEqual(['application/json; charset=utf-8', 'no-store']);
  });

  it('ends an answer that has begun, and adds nothing to it', async () => {
    let thrown: unknown = null;
    const out = await answered(res => {
      res.writeHead(200);
      res.write('begun');
      try {
        refuseBare(res);
      } catch (error) {
        thrown = error;
        res.end();
      }
    });
    expect([thrown, out.status, out.text]).toEqual([null, 200, 'begun']);
  });
});

describe('the page and what a visitor past the gate gets', () => {
  it('serves the page at / and at its tabs, its scripts and styles, and makes no session for them', async () => {
    const before = sessionFiles();
    for (const url of ['/', '/config', '/appstore/browse', '/logs']) {
      const out = await send({ url });
      expect(out.status, url).toBe(200);
      expect(out.text, url).toContain('<div id="root"></div>');
      expect(out.headers['set-cookie'], url).toBeUndefined();
    }
    expect((await send({ url: '/admin.js' })).text).toBe('/* admin */');
    expect((await send({ url: '/assets/vendor.js' })).text).toBe('/* vendor */');
    expect((await send({ url: '/assets/styles.css' })).status).toBe(200);
    expect((await send({ url: '/styles/update-panel.css' })).status).toBe(200);
    expect((await send({ url: '/utils/emojiShortcodes.json' })).status).toBe(200);
    expect(sessionFiles()).toEqual(before);
  });

  it('sends the security headers of the member page', async () => {
    const { headers } = await send({ url: '/' });
    expect(headers['content-security-policy']).toContain("script-src 'self'");
    expect(headers['x-frame-options']).toBe('DENY');
    expect(headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['permissions-policy']).toBe('geolocation=(), microphone=(), camera=()');
  });

  it('serves the page, not a redirect, at a tab named as a folder of its files', async () => {
    const out = await send({ url: '/components' });
    expect([out.status, out.headers.location]).toEqual([200, undefined]);
    expect(out.text).toContain('<div id="root"></div>');
  });

  it('answers 503 with the build command while admin.js is not built', async () => {
    fs.renameSync(path.join(built.dir, 'admin.js'), path.join(built.dir, 'gone.js'));
    try {
      const out = await send({ url: '/' });
      expect(out.status).toBe(503);
      expect(out.text).toBe(MISSING_BUILD_MESSAGE);
      expect(out.headers['content-type']).toMatch(/^text\/plain/);
    } finally {
      fs.renameSync(path.join(built.dir, 'gone.js'), path.join(built.dir, 'admin.js'));
    }
  });

  it('no path under /api, /auth, /assets, /guild or /webhook gets the page', async () => {
    for (const url of ['/api', '/api/x', '/auth', '/auth/me', '/auth/status', '/assets', '/assets/x', '/assets/no.js', '/a~b/config', '/guild', '/guild/1', '/webhook/stripe', '/ws', '/API/x', '/no-such.js']) {
      const out = await send({ url });
      expect(out.status, url).toBe(404);
      expect(out.json.error, url).toBe(ACCESS_TEXTS.noRow);
    }
  });

  it('refuses the raw path forms the guard lists', async () => {
    for (const url of ['/assets/../api/site', '/assets/%2e%2e/api/site', '/api%2Fsite', '//api/site', '/%61pi/site', '/api\\site', '/api/site.js']) {
      expect((await send({ url })).status, url).toBe(400);
    }
  });

  it('one visitor gets a page\'s many calls at once, then 429; the sign-in has a smaller allowance', async () => {
    const at = (url: string, ip: string) => send({ url, headers: { 'x-forwarded-for': ip } });
    const page = await Promise.all(Array.from({ length: 60 }, () => at('/admin.js', '198.51.100.8')));
    expect(page.filter(out => out.status !== 200)).toEqual([]);
    const flood = await Promise.all(Array.from({ length: 150 }, () => at('/admin.js', '198.51.100.8')));
    expect(flood.some(out => out.status === 429)).toBe(true);
    const signIns = [];
    for (let i = 0; i < 25; i++) signIns.push((await at('/auth/discord', '198.51.100.9')).status);
    expect(signIns.slice(0, 20)).toEqual(Array(20).fill(302));
    expect(signIns).toContain(429);
    expect(logs.filter(line => line.startsWith('[RateLimit]'))).toEqual(['dev site blocked 198.51.100.8', 'dev site sign-in blocked 198.51.100.9']
      .map(start => `[RateLimit] ${start}; further requests from it are not logged until it recovers`));
  });
});

describe('test 1: operator and console rows are not there, whoever asks', () => {
  const hidden = ROUTE_ROWS.filter(row => row.who === 'operator' || row.who === 'console');

  it('the premium routes, the console\'s own and the three that change the repository list are among them', () => {
    const names = hidden.map(row => `${row.method} ${row.path}`);
    expect(names).toEqual(expect.arrayContaining([
      'POST /api/appstore/repos', 'PUT /api/appstore/repos/:id', 'DELETE /api/appstore/repos/:id', 'GET /api/keyfiles', 'POST /api/setup/credentials',
      'GET /api/appstore/global-config/:moduleName', 'PUT /api/appstore/global-config/:moduleName', 'POST /api/commands/invoke',
      'POST /api/data/migrate', 'GET /api/data/migrate', 'POST /api/bot/restart-server', 'GET /api/health',
    ]));
    expect(ROUTE_ROWS.filter(row => row.path.includes('/premium/') && row.who !== 'operator' && row.who !== 'console')).toEqual([]);
    expect(hidden.length).toBeGreaterThan(80);
  });

  it('each answers the no-row 404 to a signed-in dev with the right Origin and token, and its odd forms reach nothing', async () => {
    const signed = await signIn();
    reached.length = 0;
    const wrong: string[] = [];
    for (const row of hidden) {
      const p = sample(row.path);
      for (const url of [p, `${p}/`, p.toUpperCase(), `${p}?x=1`]) {
        const out = await send({ method: row.method, url, headers: signed.headers });
        if (out.status !== 404 || out.json?.error !== ACCESS_TEXTS.noRow) wrong.push(`${row.method} ${url}: ${out.status}`);
      }
      const last = p.lastIndexOf('/');
      for (const url of [`/assets/..${p}`, `/assets/%2e%2e${p}`, `/${p}`, p.replace('/api/', '/api//'), p.replace('/api', '/%61pi'), `${p.slice(0, last)}%2F${p.slice(last + 1)}`, p.replace('/api/', '/api\\'), `${p}.js`, `${p}%3Fx`]) {
        const out = await send({ method: row.method, url, headers: signed.headers });
        if (out.status !== 400) wrong.push(`${row.method} ${url}: ${out.status}`);
      }
      if (row.method === 'GET') {
        const head = await send({ method: 'HEAD', url: p, headers: signed.headers });
        if (head.status !== 404) wrong.push(`HEAD ${p}: ${head.status}`);
      }
      const options = await send({ method: 'OPTIONS', url: p, headers: signed.headers });
      if (options.status !== 404) wrong.push(`OPTIONS ${p}: ${options.status}`);
    }
    expect(wrong).toEqual([]);
    expect(reached).toEqual([]);
  });
});

// Written here apart from the table: a new route does not open on the dev port unnoticed.
const DEV_ROUTES = [
  'GET /api/bot/status', 'POST /api/bot/start', 'POST /api/bot/restart', 'POST /api/bot/shutdown', 'GET /api/bot/logs', 'GET /api/bot/logs/webui', 'POST /api/bot/logs/clear',
  'GET /api/setup/owner-channel', 'PUT /api/setup/owner-channel',
  'GET /api/config/list', 'GET /api/config/get', 'POST /api/config/update', 'GET /api/config/backups', 'POST /api/config/restore',
  'GET /api/config/data/get', 'POST /api/config/data/update', 'POST /api/config/data/delete', 'POST /api/config/data/delete-guild',
  'GET /api/appstore/bundle', 'POST /api/appstore/repos/:id/refresh', 'GET /api/appstore/modules/:name', 'POST /api/appstore/modules/:name/install',
  'DELETE /api/appstore/modules/:name/install', 'DELETE /api/appstore/modules/:name/uninstall', 'DELETE /api/appstore/modules/:name', 'GET /api/appstore/installed',
  'GET /api/appstore/components', 'PUT /api/appstore/components', 'GET /api/appstore/components/switch',
  'GET /api/appstore/config', 'PUT /api/appstore/config',
  'GET /api/panels/list', 'POST /api/panels/execute', 'POST /api/panels/button', 'POST /api/panels/dropdown', 'POST /api/panels/modal', 'GET /api/panels/roles',
  'GET /api/panels/channels', 'POST /api/panels/watch',
  'GET /api/update/status', 'POST /api/update/trigger', 'GET /api/update/progress', 'POST /api/update/check-all', 'POST /api/update/modules',
  'POST /api/update/modules-and-reload', 'POST /api/update/module-and-reload/:name', 'GET /api/update/backups', 'POST /api/update/backup',
  'POST /api/update/rollback/:timestamp', 'DELETE /api/update/backup/:timestamp', 'POST /api/update/clear-crash-history',
  'GET /api/devmodules/list', 'POST /api/devmodules/:name/reload', 'POST /api/devmodules/reload-all',
  'GET /api/plugins/catalog', 'GET /api/plugins', 'GET /api/plugins/guild-info', 'GET /api/plugins/:id', 'GET /api/plugins/:id/runs',
  'POST /api/plugins/validate', 'POST /api/plugins/save', 'POST /api/plugins/publish', 'DELETE /api/plugins/:id',
  'GET /api/usage/global', 'GET /api/usage/guilds', 'GET /api/usage/guild/:guildId', 'GET /api/fleet/state',
  'GET /api/data/graveyard', 'POST /api/data/graveyard/restore', 'GET /api/backups', 'WS /ws',
];

describe('test 3: what the dev port serves', () => {
  it('its dev rows are exactly the pinned list, and past them only the sign-in, the page and its files', () => {
    const rows = devRows();
    expect(rows.filter(row => row.who === 'dev').map(row => `${row.method} ${row.path}`).sort()).toEqual([...DEV_ROUTES].sort());
    expect(rows.filter(row => row.who === 'signed-dev').map(row => `${row.method} ${row.path}`).sort()).toEqual(['GET /api/site', 'POST /auth/logout']);
    expect(rows.filter(row => row.who === 'gate' && !row.served).map(row => `${row.method} ${row.path}`).sort()).toEqual(['GET *', 'GET /auth/discord', 'GET /auth/discord/callback']);
    expect(rows.filter(row => row.served === 'file' && row.who !== 'gate')).toEqual([]);
    expect(new Set(rows.map(row => row.who))).toEqual(new Set(['dev', 'signed-dev', 'gate']));
  });

  it('each is named by a script of the page', () => {
    const { ADMIN_FILES } = createRequire(import.meta.url)(path.join(PUBLIC_DIR, '../../../scripts/buildFrontend.cjs')) as { ADMIN_FILES: string[] };
    const named = new Set<string>();
    for (const file of ADMIN_FILES) {
      const text = fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8');
      for (const [, call] of text.matchAll(/['`](\/[a-z][^'`\n]*?)['`?]/g)) named.add(call.replace(/\$\{[^}]*\}/g, 'x1').replace(/\$\{.*$/, ''));
      for (const [, call] of text.matchAll(/psSend\('(\/[a-z]+)'/g)) named.add(`/plugins${call}`);
    }
    // Both kinds of cancel come from one call: /appstore/modules/<name>/<kind>.
    named.add('/appstore/modules/x1/install').add('/appstore/modules/x1/uninstall');
    const missing = DEV_ROUTES.filter(route => route !== 'WS /ws').map(route => route.split(' ')[1].slice('/api'.length))
      .filter(route => !named.has(route.replace(/:[A-Za-z]+/g, 'x1')));
    expect(missing).toEqual([]);
  });

  it('the table lets a signed-in dev through to each one', async () => {
    const signed = await signIn();
    for (const route of DEV_ROUTES) {
      const [method, p] = route.split(' ');
      if (method === 'WS') continue;
      reached.length = 0;
      const out = await send({ method, url: sample(p), headers: signed.headers });
      expect(out.status, route).toBe(202);
      expect(reached, route).toEqual([`${method} ${sample(p)}`]);
    }
  });
});

describe('test 6: the sign-in with Discord', () => {
  it('asks Discord for the scope identify alone, with state and an S256 challenge whose verifier the exchange sends', async () => {
    discord.tokenCalls.length = 0;
    discord.profileCalls.length = 0;
    discord.account = DEV;
    const started = await startSignIn();
    expect(started.start.status).toBe(302);
    expect(started.location.origin + started.location.pathname).toBe('https://discord.com/oauth2/authorize');
    const query = Object.fromEntries(started.location.searchParams);
    expect(query).toEqual({
      response_type: 'code', client_id: VALUES.CLIENT_ID, redirect_uri: `${ORIGIN}/auth/discord/callback`, scope: 'identify',
      code_challenge_method: 'S256', code_challenge: expect.stringMatching(/^[\w-]{43}$/), state: expect.stringMatching(/^.{20,}$/),
    });
    const done = await finishSignIn(port, started);
    expect([done.status, done.headers.location]).toEqual([302, '/']);
    expect(discord.tokenCalls).toHaveLength(1);
    expect(discord.tokenCalls[0].url).toBe('https://discord.com/api/oauth2/token');
    expect(discord.tokenCalls[0].params.redirect_uri).toBe(`${ORIGIN}/auth/discord/callback`);
    expect(crypto.createHash('sha256').update(discord.tokenCalls[0].params.code_verifier).digest('base64url')).toBe(query.code_challenge);
    expect(discord.profileCalls).toEqual([{ url: 'https://discord.com/api/users/@me', authorization: 'Bearer discord-access-token' }]);
    expect(logs).toContain(`[DevSite] alice (${DEV.id}) signed in`);
  });

  it.each([
    ['an id outside DEVS', STRANGER, 'not-dev'],
    ['a dev whose two-factor is off', { ...DEV, mfa_enabled: false }, 'no-two-factor'],
    ['a dev whose two-factor Discord does not report', { id: DEV.id, username: 'alice' }, 'no-two-factor'],
  ] as const)('%s is refused with the reason and gets no session', async (_name, account, reason) => {
    const before = sessionFiles().length;
    discord.account = account;
    const started = await startSignIn();
    const out = await finishSignIn(port, started);
    expect(out.status).toBe(403);
    expect(out.text).toContain(SIGN_IN_REFUSALS[reason]);
    expect(cookieOf(out)).toBeUndefined();
    expect((await send({ url: '/api/site', headers: { cookie: started.cookie } })).status).toBe(401);
    expect(sessionFiles().length).toBe(before);
    expect(logs).toContain(`[DevSite] Sign-in refused for ${account.username} (${account.id}): ${reason}`);
    expect(logs.filter(line => line.includes('signed in'))).toEqual([]);
  });

  it('a wrong state, a missing one, a missing cookie and another browser\'s cookie are refused before Discord is asked', async () => {
    discord.tokenCalls.length = 0;
    discord.account = DEV;
    const callback = (query: string, cookie?: string) => send({ url: `/auth/discord/callback${query}`, headers: { cookie } });
    const other = await startSignIn();
    for (const which of ['wrong', 'missing', 'no-cookie', 'other-cookie'] as const) {
      const started = await startSignIn();
      const state = encodeURIComponent(started.location.searchParams.get('state')!);
      const out = which === 'wrong' ? await callback('?code=c1&state=x', started.cookie)
        : which === 'missing' ? await callback('?code=c1', started.cookie)
          : await callback(`?code=c1&state=${state}`, which === 'no-cookie' ? undefined : other.cookie);
      expect(out.status, which).toBe(403);
      expect(out.text, which).toContain(SIGN_IN_REFUSALS.state);
      expect((await send({ url: '/api/site', headers: { cookie: cookieOf(out) ?? started.cookie } })).status, which).toBe(401);
    }
    expect(discord.tokenCalls).toEqual([]);
    expect(logs.filter(line => line === '[DevSite] Sign-in refused for an account Discord did not name: state')).toHaveLength(4);
  });

  it('the address that starts a sign-in redeems no answer of Discord, in its query or its body, and signs nobody in', async () => {
    discord.tokenCalls.length = 0;
    discord.account = DEV;
    const signed = await signIn();
    discord.tokenCalls.length = 0;
    logs.length = 0;
    const started = await startSignIn();
    const state = encodeURIComponent(started.location.searchParams.get('state')!);
    const body = JSON.stringify({ code: 'c1', state: started.location.searchParams.get('state') });
    const refused = [
      await send({ url: `/auth/discord?code=c1&state=${state}`, headers: { cookie: started.cookie } }),
      await send({ url: '/auth/discord', headers: { cookie: started.cookie }, body }),
      await send({ url: '/auth/discord?code=c1', headers: { cookie: started.cookie } }),
      await send({ url: `/auth/discord?state=${state}`, headers: { cookie: started.cookie } }),
      await send({ url: '/auth/discord?error=access_denied', headers: { cookie: signed.cookie } }),
    ];
    for (const out of refused) {
      expect([out.status, out.headers.location, cookieOf(out)]).toEqual([403, undefined, undefined]);
      expect(out.text).toContain(SIGN_IN_REFUSALS.state);
    }
    expect(discord.tokenCalls).toEqual([]);
    expect(logs.filter(line => line === '[DevSite] Sign-in refused for an account Discord did not name: state')).toHaveLength(refused.length);
    expect((await send({ url: '/api/site', headers: { cookie: started.cookie } })).status).toBe(401);
    expect((await send({ url: '/api/site', headers: { cookie: signed.cookie } })).status).toBe(200);
    expect((await finishSignIn(port, started)).status).toBe(302);
  });

  it('a callback with neither a code nor an error starts no new sign-in and gets the page that says so, which no cache keeps', async () => {
    const out = await send({ url: '/auth/discord/callback' });
    expect(out.status).toBe(403);
    expect(out.headers.location).toBeUndefined();
    expect(out.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(out.headers['cache-control']).toBe('no-store');
    expect(out.text).toBe('<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Not signed in</title></head><body>' +
      `<h1>Not signed in</h1><p>${SIGN_IN_REFUSALS.state}</p><p><a href="/auth/discord">Sign in with Discord</a></p></body></html>`);
  });

  it.each<[string, Partial<Discord>, string]>([
    ['an error', { failProfile: { statusCode: 503 } }, 'Discord did not give the account (HTTP 503)'],
    ['no answer', { failProfile: {} }, 'Discord did not give the account (HTTP no answer)'],
    ['a text that is no JSON', { profileBody: '<html>' }, 'Discord answered with no account'],
    ['null', { profileBody: 'null' }, 'Discord answered with no account'],
    ['an account without an id', { profileBody: '{"username":"alice"}' }, 'Discord answered with no account'],
    ['an account without a name', { profileBody: `{"id":"${DEV.id}"}` }, 'Discord answered with no account'],
  ])('%s in place of the account: Discord did not confirm the sign-in, and one line says why', async (_name, fault, line) => {
    Object.assign(discord, fault);
    const out = await finishSignIn(port, await startSignIn());
    expect(out.status).toBe(502);
    expect(out.text).toContain(SIGN_IN_REFUSALS.discord);
    expect(errors).toEqual([`[DevSite] Discord did not confirm a sign-in: ${line}`]);
  });

  it('a long error text of Discord is cut to 100 characters in the log', async () => {
    discord.failToken = { statusCode: 400, data: JSON.stringify({ error: 'invalid_grant', error_description: 'x'.repeat(150) }) };
    expect((await finishSignIn(port, await startSignIn())).status).toBe(502);
    expect(errors).toEqual([`[DevSite] Discord did not confirm a sign-in: ${'x'.repeat(100)}`]);
  });

  it('a state works once', async () => {
    discord.account = DEV;
    const started = await startSignIn();
    expect((await finishSignIn(port, started)).status).toBe(302);
    expect((await finishSignIn(port, started)).status).toBe(403);
  });

  it('a cancelled sign-in and an error at Discord say so, log no secret, and leave an earlier sign-in alone', async () => {
    const signed = await signIn();
    const cancelled = await send({ url: '/auth/discord/callback?error=access_denied', headers: { cookie: signed.cookie } });
    expect(cancelled.status).toBe(403);
    expect(cancelled.text).toContain(SIGN_IN_REFUSALS.cancelled);
    discord.failToken = { statusCode: 400, data: JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid "code" in request.' }) };
    const failed = await finishSignIn(port, await startSignIn(signed.cookie));
    expect(failed.status).toBe(502);
    expect(failed.text).toContain(SIGN_IN_REFUSALS.discord);
    expect(errors.join('\n')).toContain('[DevSite] Discord did not confirm a sign-in: Invalid "code" in request.');
    expect(errors.concat(logs).join('\n')).not.toMatch(/discord-(access|refresh)-token|test-only-client-secret/);
    expect((await send({ url: '/api/site', headers: { cookie: signed.cookie } })).status).toBe(200);
  });
});

describe('S5-4: what the bot is told of a sign-in', () => {
  const told: DevSignInInfo[] = [];
  let tell: (info: DevSignInInfo) => void;
  beforeEach(() => {
    told.length = 0;
    tell = info => { told.push(info); };
    setAccessLogDispatcher({ postAccessLog: () => undefined, postDevSignIn: info => tell(info) });
  });
  afterAll(() => setAccessLogDispatcher({ postAccessLog: () => undefined, postDevSignIn: () => undefined }));

  async function from(address: string, account: Record<string, unknown>) {
    discord.account = account;
    const started = await startSignIn();
    const state = encodeURIComponent(started.location.searchParams.get('state')!);
    return send({ url: `/auth/discord/callback?code=c1&state=${state}`, headers: { cookie: started.cookie, 'x-forwarded-for': address } });
  }

  it('each accepted and each refused account once, with the address the gate reports, which no log line shows', async () => {
    expect((await from('198.51.100.7', DEV)).status).toBe(302);
    expect((await from('192.0.2.1, 2001:db8::7', STRANGER)).status).toBe(403);
    expect((await from('198.51.100.8', { ...DEV2, mfa_enabled: false })).status).toBe(403);
    expect(told).toEqual([
      { account: { id: DEV.id, name: 'alice' }, refused: null, address: '198.51.100.7' },
      { account: { id: STRANGER.id, name: 'mallory' }, refused: 'not-dev', address: '2001:db8::7' },
      { account: { id: DEV2.id, name: 'bob' }, refused: 'no-two-factor', address: '198.51.100.8' },
    ]);
    expect(logs.concat(errors).join('\n')).not.toMatch(/198\.51|2001:db8/);
  });

  it('nothing of a sign-in without an account', async () => {
    await send({ url: '/auth/discord/callback' });
    await send({ url: '/auth/discord/callback?error=access_denied' });
    discord.failToken = { statusCode: 400, data: '{}' };
    expect((await finishSignIn(port, await startSignIn())).status).toBe(502);
    expect(told).toEqual([]);
    expect(logs.filter(line => line.startsWith('[DevSite] Sign-in refused for an account Discord did not name'))).toHaveLength(3);
  });

  it('a report that fails changes no answer', async () => {
    tell = () => { throw new Error('the bot process is gone'); };
    expect((await from('198.51.100.7', DEV)).status).toBe(302);
    const refused = await from('198.51.100.7', STRANGER);
    expect([refused.status, refused.text.includes(SIGN_IN_REFUSALS['not-dev'])]).toEqual([403, true]);
  });
});

describe('test 7: the session', () => {
  it('a sign-in gets a new session id, the old one signs nobody in, and the cookie is host-only', async () => {
    discord.account = DEV;
    const started = await startSignIn();
    const done = await finishSignIn(port, started);
    expect(cookieOf(done)).not.toBe(started.cookie);
    expect((await send({ url: '/api/site', headers: { cookie: started.cookie } })).status).toBe(401);
    const parts = done.headers['set-cookie']![0].split('; ');
    expect(parts[0]).toMatch(/^__Host-smdb-dev=/);
    expect(parts.slice(1).filter(part => !part.startsWith('Expires=')).sort()).toEqual(['HttpOnly', 'Path=/', 'SameSite=Lax', 'Secure']);
    const expires = Date.parse(parts.find(part => part.startsWith('Expires='))!.slice('Expires='.length));
    expect(Math.abs(expires - Date.now() - SIGN_IN_MS)).toBeLessThan(120_000);
    expect(SIGN_IN_MS).toBe(8 * 60 * 60 * 1000);
  });

  it('its file lies in _sessions/dev, where the write gate lets it pass, and holds the dev and none of Discord\'s tokens', async () => {
    const signed = await signIn();
    await flushAll();
    const sid = /^__Host-smdb-dev=s%3A([\w-]+)\./.exec(signed.cookie)![1];
    const file = dataPath('_sessions', 'dev', `${sid}.json`);
    const text = fs.readFileSync(file, 'utf8');
    expect(JSON.parse(text).session).toEqual({
      cookie: expect.any(Object), passport: { user: { id: DEV.id, name: 'alice', signedInAt: expect.any(Number), csrfToken: signed.csrfToken } },
    });
    expect(text).not.toMatch(/discord-(access|refresh)-token/);
    expect(isSharedPath(file)).toBe(false);
  });

  it('GET /api/site answers the contract', async () => {
    process.env.GUILD_ID = G;
    try {
      const at = Date.now();
      const signed = await signIn();
      logs.length = 0;
      const { json, headers } = await send({ url: '/api/site', headers: { cookie: signed.cookie } });
      expect(logs).toEqual([]);
      expect(json).toEqual({
        success: true, user: { id: DEV.id, name: 'alice' }, endsAt: expect.any(Number), csrfToken: expect.stringMatching(/^[0-9a-f]{64}$/),
        guildIds: { GUILD_ID: G, MAIN_GUILD_ID: G }, configured: false, startedAt: expect.any(Number),
      });
      expect(json.startedAt).toBeLessThanOrEqual(at);
      expect(json.startedAt).toBeGreaterThan(at - process.uptime() * 1000 - 1000);
      expect((await send({ url: '/api/site', headers: { cookie: (await signIn()).cookie } })).json.startedAt).toBe(json.startedAt);
      expect(json.endsAt - at).toBeGreaterThanOrEqual(SIGN_IN_MS);
      expect(json.endsAt - Date.now()).toBeLessThanOrEqual(SIGN_IN_MS);
      expect(headers['cache-control']).toContain('no-store');
      process.env.DISCORD_TOKEN = 'test-only-bot-token';
      expect((await send({ url: '/api/site', headers: { cookie: signed.cookie } })).json.configured).toBe(true);
    } finally {
      delete process.env.GUILD_ID;
      delete process.env.DISCORD_TOKEN;
    }
  });

  it('two sign-ins never share a token', async () => {
    expect((await signIn()).csrfToken).not.toBe((await signIn()).csrfToken);
  });

  it('signing out ends the session, clears the cookie, and needs the token', async () => {
    const signed = await signIn();
    expect((await send({ url: '/auth/logout', headers: { cookie: signed.cookie } })).status).toBe(404);
    expect((await send({ method: 'POST', url: '/auth/logout', headers: { cookie: signed.cookie, origin: ORIGIN } })).json.code).toBe('csrf');
    const out = await send({ method: 'POST', url: '/auth/logout', headers: signed.headers });
    expect([out.status, out.json]).toEqual([200, { success: true }]);
    expect(out.headers['set-cookie']![0]).toMatch(/^__Host-smdb-dev=; Path=\/; Expires=Thu, 01 Jan 1970 .*Secure/);
    const after = await send({ url: '/api/site', headers: { cookie: signed.cookie } });
    expect([after.status, after.json.code]).toEqual([401, 'signin']);
  });
});

describe('a session the disk does not take', () => {
  /** Saves for which `fails` says so are refused, as the store refuses them on a full disk. */
  async function refusing<T>(fails: (session: any) => boolean, run: () => Promise<T>): Promise<T> {
    const real = FileSessionStore.prototype.set;
    const spy = vi.spyOn(FileSessionStore.prototype, 'set').mockImplementation(function (this: FileSessionStore, sid, session, callback) {
      if (fails(session)) callback?.(new Error('the disk is full'));
      else real.call(this, sid, session, callback);
    });
    try {
      return await run();
    } finally {
      spy.mockRestore();
    }
  }

  it('a sign-in that could not be saved says so and signs nobody in', async () => {
    discord.account = DEV;
    const started = await startSignIn();
    const out = await refusing(session => !!session.passport, () => finishSignIn(port, started));
    expect(out.status).toBe(500);
    expect(out.text).toContain(SIGN_IN_REFUSALS.unsaved);
    expect(cookieOf(out)).toBeUndefined();
    expect(logs).toContain(`[DevSite] Sign-in refused for alice (${DEV.id}): unsaved`);
    expect(errors).toEqual([`[DevSite] The sign-in of alice (${DEV.id}) could not be saved: the disk is full`]);
    expect(logs).not.toContain(`[DevSite] alice (${DEV.id}) signed in`);
  });

  it('a sign-out that could not be saved never answers that it was made', async () => {
    const signed = await signIn();
    const out = await refusing(session => !session.passport, () => send({ method: 'POST', url: '/auth/logout', headers: signed.headers }));
    expect([out.status, out.json]).toEqual([500, { success: false, error: 'The sign-out could not be saved, so you may still be signed in.' }]);
    expect(errors).toEqual([`[DevSite] The sign-out of alice (${DEV.id}) could not be saved`]);
    expect((await send({ url: '/api/site', headers: { cookie: signed.cookie } })).status).toBe(200);
  });

  it('a sign-out the disk has not taken yet answers that it cannot be confirmed', async () => {
    const signed = await signIn();
    await flushAll();
    let release!: () => void;
    const held = new Promise<void>(done => { release = done; });
    const realOpen = fs.promises.open.bind(fs.promises);
    const opens = vi.spyOn(fs.promises, 'open').mockImplementation((async (file: fs.PathLike, flags?: string | number, mode?: fs.Mode) => {
      if (flags === 'w' && path.dirname(String(file)) === dataPath('_sessions', 'dev')) await held;
      return realOpen(file, flags, mode);
    }) as typeof fs.promises.open);
    const realSet = FileSessionStore.prototype.set;
    const saves = vi.spyOn(FileSessionStore.prototype, 'set').mockImplementation(function (this: FileSessionStore, sid, session, callback) {
      const own = this as unknown as { confirmMs: number };
      const bound = own.confirmMs;
      own.confirmMs = 50;
      try {
        realSet.call(this, sid, session, callback);
      } finally {
        own.confirmMs = bound;
      }
    });
    try {
      const out = await send({ method: 'POST', url: '/auth/logout', headers: signed.headers });
      expect([out.status, out.json]).toEqual([202, { success: false, error: "Can't confirm yet that you are signed out: the disk has not taken it." }]);
    } finally {
      release();
      await flushAll();
      opens.mockRestore();
      saves.mockRestore();
    }
  });
});

describe('tests 8 and 9: the end of a sign-in', () => {
  it('a dev who is active the whole time is signed out 8 hours after the sign-in', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-26T06:00:00Z') });
    const start = Date.now();
    const signed = await signIn();
    const ask = async (at: number) => {
      vi.setSystemTime(start + at);
      return send({ url: '/api/bot/status', headers: signed.headers });
    };
    for (let at = 90 * 60_000; at < SIGN_IN_MS; at += 90 * 60_000) expect((await ask(at)).status, String(at)).toBe(202);
    expect((await ask(SIGN_IN_MS - 1000)).status).toBe(202);
    reached.length = 0;
    for (const at of [SIGN_IN_MS, SIGN_IN_MS + 1000]) {
      const out = await ask(at);
      expect([out.status, out.json], String(at)).toEqual([401, { success: false, error: DEV_TEXTS.ended, code: 'signin' }]);
    }
    expect(reached).toEqual([]);
  });

  it('an id taken out of DEVS is refused at its next request, a change among them; the other dev goes on', async () => {
    const alice = await signIn();
    const bob = await signIn(DEV2);
    process.env.DEVS = DEV2.id;
    reached.length = 0;
    for (const sent of [{ url: '/api/bot/status' }, { url: '/api/site' }, { method: 'POST', url: '/api/bot/restart' }]) {
      const out = await send({ ...sent, headers: alice.headers });
      expect([out.status, out.json], sent.url).toEqual([403, { success: false, error: DEV_TEXTS.notDev, code: 'signin' }]);
    }
    expect(reached).toEqual([]);
    expect((await send({ url: '/api/bot/status', headers: bob.headers })).status).toBe(202);
  });

  it('DEVS in /data/.env is read again at each request', async () => {
    const env = dataPath('.env');
    delete process.env.DEVS;
    fs.writeFileSync(env, `DEVS=${DEV.id}\n`);
    try {
      const signed = await signIn();
      expect((await send({ url: '/api/bot/status', headers: signed.headers })).status).toBe(202);
      fs.writeFileSync(env, `DEVS=${DEV2.id}\n`);
      expect((await send({ url: '/api/bot/status', headers: signed.headers })).status).toBe(403);
    } finally {
      fs.writeFileSync(env, '');
      expect(readDevSite()).toEqual({ off: 'no value for DEVS' });
      fs.rmSync(env);
    }
  });

  it.each(['id', 'name', 'signedInAt', 'csrfToken'])('a session that holds no %s signs nobody in', async field => {
    const user: Record<string, unknown> = { id: DEV.id, name: 'alice', signedInAt: Date.now(), csrfToken: 'c'.repeat(64) };
    const store = new FileSessionStore({ dir: dataPath('_sessions', 'dev') });
    store.stop();
    const ask = async () => {
      const sid = crypto.randomBytes(12).toString('hex');
      const cookie = { originalMaxAge: 3_600_000, expires: new Date(Date.now() + 3_600_000), httpOnly: true, path: '/' };
      await new Promise<void>((done, fail) => store.set(sid, { cookie, passport: { user } } as any, e => (e ? fail(e) : done())));
      const signature = crypto.createHmac('sha256', 'test-only-s5-secret').update(sid).digest('base64').replace(/=+$/, '');
      return send({ url: '/api/bot/status', headers: { cookie: `__Host-smdb-dev=${encodeURIComponent(`s:${sid}.${signature}`)}` } });
    };
    expect((await ask()).status).toBe(202);
    delete user[field];
    const out = await ask();
    expect([out.status, out.json]).toEqual([401, { success: false, error: DEV_TEXTS.signIn, code: 'signin' }]);
  });

  it('the check an open websocket repeats: only a session read without an error whose dev is still listed holds', async () => {
    const of = (id: string) => ({ passport: { user: { id, name: 'alice', signedInAt: Date.now(), csrfToken: 'c' } } });
    const check = (error: Error | null, session: unknown) => Promise.race([
      signInCheck({
        sessionID: 's1', sessionStore: { get: (_sid: string, done: (error: Error | null, session: unknown) => void) => done(error, session) },
      } as any)(),
      new Promise(done => setImmediate(done, 'the check gave no answer')),
    ]);
    expect(await check(null, of(DEV.id))).toBe(true);
    expect(await check(null, of(STRANGER.id))).toBe(false);
    expect(await check(null, null)).toBe(false);
    expect(await check(new Error('the disk is gone'), of(DEV.id))).toBe(false);
  });

  it('without a sign-in every dev row answers 401 with the code signin and nothing runs', async () => {
    for (const row of devRows().filter(r => (r.who === 'dev' || r.who === 'signed-dev') && r.method !== 'WS')) {
      const out = await send({ method: row.method, url: sample(row.path), headers: { origin: ORIGIN, 'x-csrf-token': 'x' } });
      expect([out.status, out.json], `${row.method} ${row.path}`).toEqual([401, { success: false, error: DEV_TEXTS.signIn, code: 'signin' }]);
    }
    expect(reached).toEqual([]);
  });
});

describe('test 11: a request that changes something', () => {
  let signed: Signed;
  let other: Signed;
  beforeAll(async () => {
    signed = await signIn();
    other = await signIn();
  });
  const changing = [...DEV_ROUTES, 'POST /auth/logout'].map(route => route.split(' ')).filter(([method]) => !['GET', 'WS'].includes(method)).map(([method, p]) => [method, sample(p)]);

  it.each([
    ['no token', () => ({ 'x-csrf-token': undefined }), 'csrf'],
    ['an empty token', () => ({ 'x-csrf-token': '' }), 'csrf'],
    ['a wrong token', () => ({ 'x-csrf-token': 'a'.repeat(64) }), 'csrf'],
    ['the token of another sign-in of the same dev', () => ({ 'x-csrf-token': other.csrfToken }), 'csrf'],
    ['another Origin', () => ({ origin: 'https://bot2.dev.example.test' }), 'origin'],
    ['the site\'s host over http', () => ({ origin: 'http://bot1.dev.example.test' }), 'origin'],
    ['Origin null', () => ({ origin: 'null' }), 'origin'],
    ['no Origin', () => ({ origin: undefined }), 'origin'],
  ] as const)('with %s is refused and nothing ran', async (_name, over, code) => {
    for (const [method, url] of changing) {
      const out = await send({ method, url, headers: { ...signed.headers, ...over() }, body: '{}' });
      expect([out.status, out.json], `${method} ${url}`).toEqual([403, { success: false, error: DEV_TEXTS[code], code }]);
    }
    expect(reached).toEqual([]);
  });

  it('with both it runs and its body arrives; a read needs neither', async () => {
    const out = await send({ method: 'POST', url: '/api/bot/shutdown', headers: signed.headers, body: '{"emergency":false}' });
    expect(out.json).toEqual({ reached: true, body: { emergency: false } });
    expect((await send({ url: '/api/bot/status', headers: { cookie: signed.cookie } })).status).toBe(202);
  });

  it('a HEAD request is a read: it needs neither and leaves no line', async () => {
    const out = await send({ method: 'HEAD', url: '/api/bot/status', headers: { cookie: signed.cookie } });
    expect(out.status).toBe(202);
    await send({ method: 'POST', url: '/api/bot/restart', headers: signed.headers });
    await vi.waitFor(() => expect(logs).toContain(`[DevSite] alice (${DEV.id}) POST /api/bot/restart: 202`));
    expect(logs).toHaveLength(1);
  });

  it('a long address is cut to 200 characters in its line', async () => {
    const start = '/api/update/backup/';
    await send({ method: 'DELETE', url: start + 'x'.repeat(300), headers: signed.headers });
    await vi.waitFor(() => expect(logs).toEqual([`[DevSite] alice (${DEV.id}) DELETE ${start}${'x'.repeat(200 - start.length)}: 202`]));
  });

  it('test 17: writes one line with the name, the id and the answer, and never the body or the query', async () => {
    logs.length = 0;
    await send({ method: 'DELETE', url: '/api/appstore/modules/x?token=q-secret', headers: signed.headers, body: '{"key":"b-secret"}' });
    await send({ method: 'POST', url: '/api/bot/restart', headers: { ...signed.headers, 'x-csrf-token': undefined }, body: '{}' });
    await send({ url: '/api/bot/status', headers: signed.headers });
    await vi.waitFor(() => expect(logs).toHaveLength(2));
    expect(logs).toEqual([`[DevSite] alice (${DEV.id}) DELETE /api/appstore/modules/x: 202`, `[DevSite] alice (${DEV.id}) POST /api/bot/restart: 403`]);
  });

  it('a connection that ends before the answer is logged as that', async () => {
    answer = 'hang';
    logs.length = 0;
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/bot/start', headers: { ...signed.headers, 'x-dev-gate': PROOF, 'x-forwarded-proto': 'https' } });
    req.on('error', () => undefined);
    req.end();
    await vi.waitFor(() => expect(reached).toEqual(['POST /api/bot/start']));
    req.destroy();
    await vi.waitFor(() => expect(logs).toEqual([`[DevSite] alice (${DEV.id}) POST /api/bot/start: the connection closed before the answer`]));
  });

  it('a Discord name with control characters stays on one line', async () => {
    await signIn({ ...DEV, username: 'al\nice\u001b[31m' });
    expect(logs).toContain(`[DevSite] al ice [31m (${DEV.id}) signed in`);
  });
});

describe('test 18: the size of a body', () => {
  const wide = (bytes: number) => ({ filler: 'x'.repeat(bytes) });

  it('a config file and a data file of 40 KB are saved', async () => {
    const signed = await signIn();
    answer = 'routes';
    const config = await send({ method: 'POST', url: '/api/config/update', headers: signed.headers, body: JSON.stringify({ file: 'config.json', config: wide(40_000) }) });
    expect([config.status, config.json?.success]).toEqual([200, true]);
    put(dataPath(G, 'notes.json'), { a: 1 });
    const { json } = await send({ url: `/api/config/data/get?file=notes.json&guildId=${G}`, headers: signed.headers });
    const data = await send({ method: 'POST', url: '/api/config/data/update', headers: signed.headers, body: JSON.stringify({ file: 'notes.json', guildId: G, data: wide(40_000), loadedSha: json.sha }) });
    expect([data.status, data.json?.success]).toEqual([200, true]);
    await flushAll();
    expect(readJson(ROOT_CONFIG_PATH)).toEqual(wide(40_000));
    expect(readJson(dataPath(G, 'notes.json'))).toEqual(wide(40_000));
  });

  it('a file of 4 MiB fits in the request; one past the limit gets 413 with its text', async () => {
    const signed = await signIn();
    const sized = async (url: string, bytes: number) => {
      reached.length = 0;
      return send({ method: 'POST', url, headers: signed.headers, body: JSON.stringify(wide(bytes)) });
    };
    for (const url of ['/api/config/update', '/api/config/data/update', '/api/config/update/']) {
      expect((await sized(url, STORE_MAX_BYTES)).status, url).toBe(202);
      const over = await sized(url, STORE_MAX_BYTES + 64 * 1024);
      expect([over.status, over.json], url).toEqual([413, { success: false, error: 'This file is larger than the 4 MB the site can save, so nothing was changed.' }]);
      expect(reached, url).toEqual([]);
    }
  });

  it('any other request takes 10 KB, a pop-up 16 KB', async () => {
    const signed = await signIn();
    const sized = async (url: string, bytes: number) => send({ method: 'POST', url, headers: signed.headers, body: JSON.stringify(wide(bytes)) });
    expect((await sized('/api/bot/start', 9_000)).status).toBe(202);
    const over = await sized('/api/bot/start', 11_000);
    expect([over.status, over.json.error]).toEqual([413, 'This request is larger than the 10 KB the site takes, so nothing was changed.']);
    expect((await sized('/api/panels/modal', 15_000)).status).toBe(202);
    const modal = await sized('/api/panels/modal', 17_000);
    expect([modal.status, modal.json.error]).toEqual([413, expect.stringContaining('16 KB')]);
  });

  it('a body that is no JSON is not answered as one that is too large', async () => {
    const signed = await signIn();
    const out = await send({ method: 'POST', url: '/api/bot/start', headers: signed.headers, body: '{not json' });
    expect(out.status).toBeGreaterThanOrEqual(400);
    expect(out.status).not.toBe(413);
    expect(out.json.error).toEqual(expect.stringMatching(/\S/));
    expect(out.json.error).not.toMatch(/larger|too large/i);
    expect(reached).toEqual([]);
  });

  it('a plugin takes 256 KB, and the refusal of a larger one names the limit that applied', async () => {
    const signed = await signIn();
    answer = 'routes';
    const sized = (url: string, bytes: number, type = PLUGIN_CONTENT_TYPE) =>
      send({ method: 'POST', url, headers: { ...signed.headers, 'content-type': type }, body: JSON.stringify({ plugin: wide(bytes), isNew: true }) });
    for (const [url, type] of [['/api/plugins/save', 'plugins:save'], ['/api/plugins/validate', 'plugins:validate']]) {
      forwarded.length = 0;
      expect((await sized(url, 250_000)).status, url).toBe(200);
      expect(forwarded, url).toEqual([{ type, data: expect.objectContaining({ plugin: wide(250_000) }) }]);
      forwarded.length = 0;
      const over = await sized(url, 300_000);
      expect([over.status, over.json], url).toEqual([413, { success: false, error: 'This request is larger than the 256 KB the site takes, so nothing was changed.' }]);
      const asJson = await sized(url, 11_000, 'application/json');
      expect([asJson.status, asJson.json.error], url).toEqual([413, 'This request is larger than the 10 KB the site takes, so nothing was changed.']);
      expect(forwarded, url).toEqual([]);
    }
  });

  it('a body is read by no parser before the sign-in, the Origin and the token passed', async () => {
    const signed = await signIn();
    const huge = JSON.stringify(wide(STORE_MAX_BYTES + 128 * 1024));
    const post = (headers: Record<string, string | undefined>, body: string) => send({ method: 'POST', url: '/api/config/update', headers, body });
    for (const body of [huge, '{not json']) {
      expect((await post({ origin: ORIGIN }, body)).json.code).toBe('signin');
      expect((await post({ ...signed.headers, origin: 'https://elsewhere.test' }, body)).json.code).toBe('origin');
      expect((await post({ ...signed.headers, 'x-csrf-token': 'x' }, body)).json.code).toBe('csrf');
      expect((await post({ ...signed.headers, 'x-dev-gate': 'x' }, body)).json.code).toBe('gate');
    }
    expect(errors).toEqual([]);
  });
});

describe('test 19: the list of module repositories stays out of the Config routes', () => {
  it('neither list, read, write nor restore appstore/repos.json', async () => {
    const signed = await signIn();
    answer = 'routes';
    const file = dataPath('global', 'appstore', 'repos.json');
    const repos = { repositories: [{ id: 'r1', url: 'https://example.test/r1.git', githubToken: 'repo-secret' }] };
    put(file, repos);
    put(path.join(BACKUPS(), 'appstore_repos_2026-12-26T00-00-00-000Z.json'), { repositories: [] });
    const listed = await send({ url: '/api/config/list', headers: signed.headers });
    expect(listed.status).toBe(200);
    expect(listed.text).not.toMatch(/repos\.json|repo-secret/);
    for (const name of ['appstore/repos.json', 'repos.json', '../global/appstore/repos.json']) {
      const q = encodeURIComponent(name);
      for (const url of [`/api/config/get?file=${q}`, `/api/config/data/get?file=${q}`, `/api/config/backups?file=${q}`, `/api/config/backups?category=data&file=${q}`]) {
        const out = await send({ url, headers: signed.headers });
        expect(out.status, url).toBeGreaterThanOrEqual(400);
        expect(out.text, url).not.toContain('repo-secret');
      }
      for (const [url, body] of [
        ['/api/config/update', { file: name, config: { repositories: [] } }],
        ['/api/config/data/update', { file: name, data: { repositories: [] }, loadedSha: 'absent' }],
        ['/api/config/restore', { file: name, filename: 'appstore_repos_2026-12-26T00-00-00-000Z.json' }],
        ['/api/config/restore', { file: name, category: 'data', filename: 'appstore_repos_2026-12-26T00-00-00-000Z.json' }],
      ] as const) {
        expect((await send({ method: 'POST', url, headers: signed.headers, body: JSON.stringify(body) })).status, `${url} ${name}`).toBeGreaterThanOrEqual(400);
      }
    }
    await flushAll();
    expect(readJson(file)).toEqual(repos);
  });
});
