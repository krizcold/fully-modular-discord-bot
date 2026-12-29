import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import net from 'net';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import WebSocket from 'ws';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readSourceText } from '../helpers/sourceText';

vi.mock('../../src/webui/auth/sessionManager', async orig => {
  const session = (await import('express-session')).default;
  const store = new session.MemoryStore();
  return {
    ...(await orig<any>()),
    getSessionMiddleware: async () => ({ store, secret: 'test-only-s1-secret', resave: false, saveUninitialized: false, name: 'smdb.sid', cookie: { httpOnly: true, sameSite: 'lax' } }),
    stopSessionStore: () => undefined,
  };
});
vi.mock('../../src/webui/auth/oauthConfig', async orig => ({
  ...(await orig<any>()),
  isGuildWebUIEnabled: () => true,
  isOAuthConfigured: () => true,
  configureOAuth: () => undefined,
}));
vi.mock('../../src/utils/envLoader', async orig => ({ ...(await orig<any>()), ensureDurableSessionSecret: () => undefined }));

// S1 lane 1 (webui-rework/S1.md decisions 1 to 9): the owner API and /ws on a Unix socket (a named pipe on Windows),
// the network port with the member page, the webhooks, the manager's hooks and a notice at /.
import { startWebUI, openSocket, type WebUiListeners } from '../../src/webui';
import { NO_PAGE_NOTICE } from '../../src/webui/server';
import { STDIN_BODY_MAX } from '../../src/cli/commands';
import { ACCESS_TEXTS, LISTENER_OF, accessTableFor } from '../../src/webui/middleware/accessTable';
import { BUILT_DIR } from '../../src/webui/frontendBuild';
import { PACKAGE_ROOT, socketPath } from '../../src/webui/socketPath';

const WINDOWS = process.platform === 'win32';
const PUBLIC_DIR = path.join(__dirname, '../../src/webui/public');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 's1-'));
const freshSocket = (name: string) =>
  (WINDOWS ? `\\\\.\\pipe\\smdb-s1-${process.pid}-${name}-${crypto.randomBytes(3).toString('hex')}` : path.join(tmpRoot, name, 'smdb.sock'));

type Control = { stop: () => void; start: () => void };
function fakeManager() {
  const state: { control: Control | null; migrating: { jobId: string } | null } = { control: null, migrating: null };
  const manager: any = {
    state,
    postAccessLog: () => undefined,
    getStatus: () => ({ running: true, uptime: 1 }),
    migrationRunning: () => state.migrating,
    isRunning: () => true,
    writerRoute: () => ({ route: 'child' }),
    setWebSocketManager: () => undefined,
    setWebUiControl: (control: Control) => { state.control = control; },
    dispatchNotification: async () => undefined,
    emitPanelUpdate: () => undefined,
    emitPanelLiveStatus: () => undefined,
  };
  return manager;
}

const errors: string[] = [];
let manager: any;
let listeners: WebUiListeners;
let file = '';

const portOf = (l: WebUiListeners) => (l.network.address() as AddressInfo).port;

function overSocket(at: string, method: string, url: string, body?: unknown): Promise<{ status: number; json: any; text: string }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined || typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request({ socketPath: at, method, path: url, headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {} }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        let json: any = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ status: res.statusCode || 0, json, text });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

// `client` names the address the network app's rate limit keys on (it trusts the loopback hop's X-Forwarded-For).
async function overNetwork(l: WebUiListeners, method: string, url: string, client?: string) {
  const headers: Record<string, string> = method === 'GET' ? {} : { 'content-type': 'application/json' };
  if (client) headers['x-forwarded-for'] = client;
  const res = await fetch(`http://127.0.0.1:${portOf(l)}${url}`, { method, redirect: 'manual', headers, body: method === 'GET' ? undefined : '{}' });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text, cookie: res.headers.get('set-cookie') };
}

function closeAll(l: WebUiListeners | undefined) {
  if (!l) return Promise.resolve();
  return Promise.all([l.network, l.socket, ...(l.dev ? [l.dev] : [])].map(s => new Promise<void>(done => {
    s.closeAllConnections();
    if (s.listening) s.close(() => done()); else done();
  })));
}

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')); });
  file = freshSocket('main');
  process.env.SMDB_SOCKET = file;
  process.env.WEBUI_PORT = '0';
  manager = fakeManager();
  listeners = await startWebUI(manager);
});
afterAll(async () => {
  await closeAll(listeners);
  delete process.env.SMDB_SOCKET;
  delete process.env.WEBUI_PORT;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

type Row = { method: string; path: string; who: string; served?: string };
const sample = (p: string) => p.replace(/:guildId/g, '700000000000000001').replace(/:[A-Za-z]+/g, 'x1').replace(/\*$/, 'tab');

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
          out.push({ method: m.toUpperCase(), path: `${prefix}${p === '/' && prefix ? '' : p}` });
        }
      }
    } else if (layer.name === 'router' && layer.handle?.stack) {
      out.push(...routesOf(layer.handle.stack, prefix + mountOf(layer)));
    }
  }
  return out;
}

const appOf = (server: http.Server) => server.listeners('request')[0] as any;

describe('test 1: the network port answers no owner route', () => {
  it('every operator, console and dev row, at its path and method, gets the no-row 404 there', async () => {
    const socketRows = (accessTableFor('socket', PUBLIC_DIR, BUILT_DIR).rows as Row[]).filter(r => r.method !== 'WS');
    expect(socketRows.length).toBeGreaterThan(130);
    const wrong: string[] = [];
    expect(socketRows.length).toBeLessThan(250);
    for (const [i, row] of socketRows.entries()) {
      const out = await overNetwork(listeners, row.method, sample(row.path), `203.0.113.${i + 1}`);
      if (out.status !== 404 || out.json?.error !== ACCESS_TEXTS.noRow) wrong.push(`${row.method} ${row.path}: ${out.status}`);
    }
    expect(wrong).toEqual([]);
  });

  it('the owner page files are served by no listener', async () => {
    for (const url of ['/admin.js', '/index.html', '/app.jsx', '/components/CredentialsPanel.jsx', '/logs']) {
      const out = await overNetwork(listeners, 'GET', url);
      expect(out.status, url).toBe(404);
      expect(out.text, url).not.toMatch(/<div id="root">/);
    }
  });
});

describe('test 2: the notice at /', () => {
  it('answers 404 with the one line and sets no session cookie', async () => {
    const out = await overNetwork(listeners, 'GET', '/');
    expect(out.status).toBe(404);
    expect(out.text).toContain(NO_PAGE_NOTICE);
    expect(NO_PAGE_NOTICE).toBe('This bot has no page at this address. Its settings are changed on the machine it runs on, and its devs use its panels in Discord.');
    expect(out.cookie).toBeNull();
  });

  it('sends the security headers', async () => {
    const { headers } = await fetch(`http://127.0.0.1:${portOf(listeners)}/`);
    expect(['x-content-type-options', 'referrer-policy', 'permissions-policy', 'x-frame-options'].map(name => headers.get(name)))
      .toEqual(['nosniff', 'strict-origin-when-cross-origin', 'geolocation=(), microphone=(), camera=()', 'DENY']);
  });
});

const NOT_JSON = "This request's body is not a valid JSON object or list, so nothing was changed.";

describe('a body the network port refuses', () => {
  const post = async (url: string, body: string) => {
    const res = await fetch(`http://127.0.0.1:${portOf(listeners)}${url}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.7' }, body,
    });
    return [res.status, await res.json()];
  };
  const tooLarge = (kb: number) => [413, { success: false, error: `This request is larger than the ${kb} KB the bot takes, so nothing was changed.` }];

  it('is answered 413 with the limit of its route, or 400 when it is no JSON', async () => {
    expect(await post('/api/managed/memory', JSON.stringify({ filler: 'x'.repeat(11_000) }))).toEqual(tooLarge(10));
    expect(await post('/webhook/x1', JSON.stringify({ filler: 'x'.repeat(1024 * 1024) }))).toEqual(tooLarge(1024));
    expect(await post('/api/managed/memory', '{"key": s1-secret')).toEqual([400, { success: false, error: NOT_JSON }]);
  });
});

describe('test 3: the owner API answers on the socket', () => {
  it('GET /api/bot/status reaches its handler', async () => {
    const out = await overSocket(file, 'GET', '/api/bot/status');
    expect(out.status).toBe(200);
    expect(out.json).toEqual({ success: true, status: { running: true, uptime: 1 } });
  });

  it('POST /api/setup/credentials reaches its handler (a running migration answers before any store)', async () => {
    manager.state.migrating = { jobId: 'j-s1' };
    try {
      const out = await overSocket(file, 'POST', '/api/setup/credentials', { MAIN_GUILD_ID: '1' });
      expect(out.status).toBe(409);
      expect(out.json.error).toBe('A data migration is running (migration j-s1); nothing was saved');
    } finally {
      manager.state.migrating = null;
    }
  });

  it('GET /api/backups reaches its handler', async () => {
    const out = await overSocket(file, 'GET', '/api/backups');
    expect(out.json?.error).not.toBe(ACCESS_TEXTS.noRow);
    expect(out.json).toHaveProperty('success');
  });

  it('a config update as large as smdb --stdin sends reaches its handler; one byte more is answered 413 with the limit', async () => {
    const sized = (bytes: number) => {
      const shell = JSON.stringify({ file: 'config.json', filler: '' });
      return JSON.stringify({ file: 'config.json', filler: 'x'.repeat(bytes - shell.length) });
    };
    const fits = await overSocket(file, 'POST', '/api/config/update', sized(STDIN_BODY_MAX));
    expect([fits.status, fits.json]).toEqual([400, { success: false, error: 'Invalid config data' }]);
    const over = await overSocket(file, 'POST', '/api/config/update', sized(STDIN_BODY_MAX + 1));
    expect([over.status, over.json]).toEqual([413, { success: false, error: 'This request is larger than the 64 KB the bot takes, so nothing was changed.' }]);
  });

  it('a body that is no JSON object or list is answered 400 without its text', async () => {
    for (const body of ['{"key": s1-secret', '5']) {
      const out = await overSocket(file, 'POST', '/api/config/update', body);
      expect([out.status, out.json], body).toEqual([400, { success: false, error: NOT_JSON }]);
    }
  });

  it('a path with no row is refused on the socket too', async () => {
    const out = await overSocket(file, 'GET', '/api/no-such');
    expect(out.status).toBe(404);
    expect(out.json.error).toBe(ACCESS_TEXTS.noRow);
  });
});

describe('test 4: each app has its own table, and the table covers it', () => {
  for (const which of ['network', 'socket'] as const) {
    it(`${which}: every route has a row of that app's kinds, and every route row a route`, () => {
      const table = accessTableFor(which, PUBLIC_DIR, BUILT_DIR);
      const routes = routesOf(appOf(listeners[which])._router.stack);
      expect(routes.length).toBeGreaterThan(which === 'socket' ? 130 : 30);
      const missing = routes.filter(r => table.find(r.method, sample(r.path))?.path !== r.path).map(r => `${r.method} ${r.path}`);
      expect(missing).toEqual([]);
      for (const r of routes) expect(LISTENER_OF[table.find(r.method, sample(r.path))!.who as keyof typeof LISTENER_OF], `${r.method} ${r.path}`).toContain(which);
      const have = new Set(routes.map(r => `${r.method} ${r.path}`));
      const stale = (table.rows as Row[]).filter(r => !r.served && !have.has(`${r.method} ${r.path}`)).map(r => `${r.method} ${r.path}`);
      expect(stale).toEqual([]);
    });
  }

  it('/ws has a dev row on the socket and no row on the network', () => {
    expect(accessTableFor('socket', PUBLIC_DIR, BUILT_DIR).rows.find(r => r.method === 'WS')).toMatchObject({ path: '/ws', who: 'dev', served: 'ws' });
    expect(accessTableFor('network', PUBLIC_DIR, BUILT_DIR).rows.find(r => r.method === 'WS' || r.path === '/ws')).toBeUndefined();
  });

  it('the network serves files from assets/ only', () => {
    const files = (accessTableFor('network', PUBLIC_DIR, BUILT_DIR).rows as Row[]).filter(r => r.served === 'file');
    expect(files.length).toBeGreaterThan(2);
    for (const r of files) expect(r.path.startsWith('/assets/'), r.path).toBe(true);
    expect(files.map(r => r.path)).toEqual(expect.arrayContaining(['/assets/vendor.js', '/assets/guild.js']));
  });
});

// Decision 6's thirteen, with M7's changes (its decision 18): the module credentials row is PATCH, and the key file
// routes, a backup's archive and the restore from a file are added.
const OPERATOR_ROWS = [
  'GET /api/setup/status',
  'POST /api/setup/credentials',
  'POST /api/appstore/repos',
  'PUT /api/appstore/repos/:id',
  'DELETE /api/appstore/repos/:id',
  'GET /api/appstore/credentials/:name',
  'PATCH /api/appstore/credentials/:name',
  'DELETE /api/appstore/credentials/:name',
  'GET /api/appstore/premium/providers/:providerId/credentials',
  'PUT /api/appstore/premium/providers/:providerId/credentials',
  'POST /api/backups/restore',
  'PUT /api/backups/settings',
  'GET /api/backups/:name/archive',
  'POST /api/backups/restore-file',
  'GET /api/keyfiles',
  'GET /api/keyfiles/file',
  'PUT /api/keyfiles/file',
];

describe('test 5: the operator rows', () => {
  it('are exactly the pinned list', () => {
    const rows = (accessTableFor('socket', PUBLIC_DIR, BUILT_DIR).rows as Row[]).filter(r => r.who === 'operator').map(r => `${r.method} ${r.path}`);
    expect(rows.sort()).toEqual([...OPERATOR_ROWS].sort());
  });

  it('no TCP listener the server creates serves one: operator is a socket kind, and the socket listener has no port', () => {
    expect(LISTENER_OF.operator).toEqual(['socket']);
    expect(LISTENER_OF.console).toEqual(['socket']);
    expect((accessTableFor('network', PUBLIC_DIR, BUILT_DIR).rows as Row[]).filter(r => ['operator', 'console', 'dev', 'signed-dev', 'gate'].includes(r.who))).toEqual([]);
    expect((accessTableFor('dev', PUBLIC_DIR, BUILT_DIR).rows as Row[]).filter(r => r.who === 'operator' || r.who === 'console')).toEqual([]);
    expect(typeof listeners.network.address()).toBe('object');
    expect(listeners.socket.address()).toBe(file);
    expect(readSourceText(__dirname, '../../src/webui/index.ts').match(/createHTTPServer\(/g)).toHaveLength(3);
    expect(listeners.dev).toBeNull();
  });
});

function wsOutcome(ws: WebSocket): Promise<{ open: boolean; first?: any }> {
  return new Promise(resolve => {
    let open = false;
    ws.once('open', () => { open = true; });
    ws.once('message', data => { resolve({ open, first: JSON.parse(String(data)) }); ws.close(); });
    ws.once('error', () => resolve({ open }));
    ws.once('close', () => resolve({ open }));
  });
}

describe('test 6: /ws is on the socket only', () => {
  it('an upgrade on the network port does not open', async () => {
    const out = await wsOutcome(new WebSocket(`ws://127.0.0.1:${portOf(listeners)}/ws`));
    expect(out.open).toBe(false);
  });

  it('on the socket each of eight connections within a minute opens with connection:established', async () => {
    const outcomes = [];
    for (let i = 0; i < 8; i++) outcomes.push(await wsOutcome(new WebSocket(`ws+unix:${file}:/ws`)));
    for (const [i, out] of outcomes.entries()) {
      expect(out.open, `connection ${i + 1}`).toBe(true);
      expect(out.first?.type, `connection ${i + 1}`).toBe('connection:established');
    }
  });
});

describe('test 7: the socket has no rate limit', () => {
  it('sixty requests at once all answer 200', async () => {
    const all = await Promise.all(Array.from({ length: 60 }, () => overSocket(file, 'GET', '/api/bot/status')));
    expect(all.map(r => r.status)).toEqual(Array(60).fill(200));
  });
});

describe.runIf(!WINDOWS)('test 8 (Linux): the socket and its folder are private', () => {
  it('the folder is 0700, the socket 0600, both owned by this process', () => {
    const dir = fs.statSync(path.dirname(file));
    const sock = fs.statSync(file);
    expect(sock.isSocket()).toBe(true);
    expect(dir.mode & 0o777).toBe(0o700);
    expect(sock.mode & 0o777).toBe(0o600);
    expect(sock.uid).toBe(process.getuid!());
    expect(dir.uid).toBe(process.getuid!());
  });

  it('a socket folder of the bot that exists with 0755 reads 0700 after the start', async () => {
    const at = socketPath({});
    const dir = path.dirname(at);
    const existed = fs.existsSync(dir);
    const before = existed ? fs.statSync(dir).mode & 0o777 : 0;
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, 0o755);
    const server = http.createServer();
    try {
      expect(await openSocket(server, at)).toBe(true);
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    } finally {
      await new Promise<void>(done => server.close(() => done()));
      if (existed) fs.chmodSync(dir, before);
      else fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('test 9: a socket left behind, and one another copy holds', () => {
  it.runIf(!WINDOWS)('a leftover socket file nobody answers is removed and served', async () => {
    const at = freshSocket('stale');
    fs.mkdirSync(path.dirname(at), { recursive: true });
    const first = path.join(path.dirname(at), 'first.sock');
    const holder = net.createServer();
    await new Promise<void>(done => holder.listen(first, () => done()));
    fs.linkSync(first, at);
    await new Promise<void>(done => holder.close(() => done()));
    expect(fs.lstatSync(at).isSocket()).toBe(true);
    const server = http.createServer((_req, res) => { res.end('fresh'); });
    try {
      expect(await openSocket(server, at)).toBe(true);
      const out = await overSocket(at, 'GET', '/');
      expect(out.text).toBe('fresh');
    } finally {
      await new Promise<void>(done => server.close(() => done()));
    }
  });

  it.runIf(!WINDOWS)('a file that is not a socket at the path is left alone and refused', async () => {
    const at = freshSocket('plain');
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, 'keep');
    errors.length = 0;
    expect(await openSocket(http.createServer(), at)).toBe(false);
    expect(fs.readFileSync(at, 'utf8')).toBe('keep');
    expect(errors.join('\n')).toContain('a file that is not a socket is at the path');
  });

  it('a second copy at a live socket logs the refusal, serves no socket, still serves its network port; the first keeps answering', async () => {
    errors.length = 0;
    const second = await startWebUI(fakeManager());
    try {
      expect(second.socket.listening).toBe(false);
      const line = errors.find(e => e.includes('[WebUI] The smdb socket'));
      expect(line).toBe(`[WebUI] The smdb socket at ${file} was not opened: another copy of the bot answers there. smdb and the manager's Bot settings cannot reach this bot; set SMDB_SOCKET or stop the other copy.`);
      expect((await overNetwork(second, 'GET', '/')).text).toContain(NO_PAGE_NOTICE);
      expect((await overSocket(file, 'GET', '/api/bot/status')).status).toBe(200);
    } finally {
      await closeAll(second);
    }
  });

  it('a copy whose socket and port are both held resolves with neither listening and logs both refusals', async () => {
    errors.length = 0;
    process.env.WEBUI_PORT = String(portOf(listeners));
    let fourth: WebUiListeners | undefined;
    try {
      fourth = await startWebUI(fakeManager());
      expect(fourth.socket.listening).toBe(false);
      expect(fourth.network.listening).toBe(false);
      expect(errors.filter(e => e.includes('[WebUI] The smdb socket at'))).toHaveLength(1);
      expect(errors.filter(e => e.includes(`[WebUI] The network port 0.0.0.0:${portOf(listeners)} was not opened`))).toHaveLength(1);
    } finally {
      process.env.WEBUI_PORT = '0';
      await closeAll(fourth);
    }
  });
});

describe.runIf(!WINDOWS)('test 10 (Linux): a path longer than Linux takes', () => {
  it('logs the refusal naming SMDB_SOCKET, and the network port serves', async () => {
    const long = path.join(tmpRoot, 'l'.repeat(Math.max(1, 120 - tmpRoot.length - 1)));
    expect(Buffer.byteLength(long)).toBeGreaterThanOrEqual(120);
    errors.length = 0;
    process.env.SMDB_SOCKET = long;
    let third: WebUiListeners | undefined;
    try {
      third = await startWebUI(fakeManager());
      expect(third.socket.listening).toBe(false);
      expect(errors.join('\n')).toMatch(new RegExp(`\\[WebUI\\] The smdb socket at .* was not opened: the path is ${Buffer.byteLength(long)} bytes long and Linux takes at most 107\\. .*set SMDB_SOCKET`));
      expect((await overNetwork(third, 'GET', '/')).status).toBe(404);
    } finally {
      process.env.SMDB_SOCKET = file;
      await closeAll(third);
    }
  });
});

describe('test 11: one socket path for the server and smdb', () => {
  const platform = process.platform;
  afterAll(() => { Object.defineProperty(process, 'platform', { value: platform }); });

  it('on win32 it is \\\\.\\pipe\\smdb- and 12 hex characters of the package root', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const hash = crypto.createHash('sha256').update(PACKAGE_ROOT).digest('hex').slice(0, 12);
    expect(socketPath({})).toBe(`\\\\.\\pipe\\smdb-${hash}`);
    expect(socketPath({})).toMatch(/^\\\\\.\\pipe\\smdb-[0-9a-f]{12}$/);
  });

  it('elsewhere it is run/smdb.sock under the package root, not under the data folder', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    expect(socketPath({})).toBe(path.join(PACKAGE_ROOT, 'run', 'smdb.sock'));
    expect(path.normalize(PACKAGE_ROOT)).toBe(path.resolve(__dirname, '../..'));
  });

  it('SMDB_SOCKET wins on both platforms', () => {
    for (const p of ['win32', 'linux'] as const) {
      Object.defineProperty(process, 'platform', { value: p });
      expect(socketPath({ SMDB_SOCKET: '/x/y.sock' })).toBe('/x/y.sock');
    }
  });

  it('the server takes its path from socketPath()', () => {
    expect(readSourceText(__dirname, '../../src/webui/index.ts')).toMatch(/const file = socketPath\(\);/);
  });
});

describe('test 12: /webui stop and start act on the network listener only', () => {
  it('stop closes the port, the socket still answers, start opens it again', async () => {
    const control = manager.state.control as Control;
    expect(control).not.toBeNull();
    const before = portOf(listeners);
    listeners.network.closeAllConnections();
    control.stop();
    await vi.waitFor(() => expect(listeners.network.listening).toBe(false));
    await expect(fetch(`http://127.0.0.1:${before}/`)).rejects.toThrow();
    expect((await overSocket(file, 'GET', '/api/bot/status')).status).toBe(200);
    control.start();
    await vi.waitFor(() => expect(listeners.network.listening).toBe(true));
    expect((await overNetwork(listeners, 'GET', '/')).text).toContain(NO_PAGE_NOTICE);
  });
});
