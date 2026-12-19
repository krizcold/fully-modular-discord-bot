import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { WebSocketServer } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, resolveTarget, UnreachableError } from '../../src/cli/client';
import { classifyInvokeError } from '../../src/cli/commands';
import { socketPath } from '../../src/webui/socketPath';

// S1 lane 2 (webui-rework/S1.md decision 10): smdb speaks HTTP and the websocket over the bot's socket, its TCP
// flags are gone, and a socket nobody serves is "can't reach the bot at <path>".

const ROOT = path.resolve(__dirname, '..', '..');
const WINDOWS = process.platform === 'win32';
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 's1l2-'));
const freshSocket = (name: string) =>
  (WINDOWS ? `\\\\.\\pipe\\smdb-s1l2-${process.pid}-${name}-${crypto.randomBytes(3).toString('hex')}` : path.join(tmpRoot, `${name}.sock`));

const SOCK = freshSocket('bot');
const seen: string[] = [];
const server = http.createServer((req, res) => {
  seen.push(`${req.method} ${req.url}`);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  if (req.url === '/api/bot/status') res.end(JSON.stringify({ success: true, status: { running: true } }));
  else if (req.url === '/api/fleet/state') res.end(JSON.stringify({ success: true, reachable: true, fleet: 'f1' }));
  else res.end(JSON.stringify({ success: true }));
});
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  if (req.url !== '/ws') return socket.destroy();
  wss.handleUpgrade(req, socket, head, ws => {
    ws.send(JSON.stringify({ type: 'connection:established', data: {} }));
    ws.send(JSON.stringify({ type: 'bot:log', data: { line: 'hello' } }));
  });
});

beforeAll(async () => {
  await new Promise<void>(done => server.listen(SOCK, () => done()));
});
afterAll(async () => {
  for (const ws of wss.clients) ws.terminate();
  server.closeAllConnections();
  await new Promise<void>(done => server.close(() => done()));
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

/** Runs the smdb entry point as its own process with SMDB_SOCKET set; WEBUI_PORT 9 keeps an old build off any real port. */
function smdb(args: string[], sock: string): Promise<{ code: number | null; out: string; err: string }> {
  const argv = ['-r', 'ts-node/register/transpile-only', path.join(ROOT, 'src', 'cli', 'smdb.ts'), ...args];
  const child = spawn(process.execPath, argv, {
    cwd: ROOT,
    env: { ...process.env, SMDB_SOCKET: sock, WEBUI_PORT: '9', TS_NODE_PROJECT: path.join(ROOT, 'tsconfig.json') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout.on('data', (c: Buffer) => out.push(c));
  child.stderr.on('data', (c: Buffer) => err.push(c));
  return new Promise(done => child.on('close', code => done({ code, out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString() })));
}

describe('test 11: smdb finds the socket the server listens on', () => {
  it('resolveTarget is socketPath on both platforms, and SMDB_SOCKET wins', () => {
    for (const platform of ['win32', 'linux'] as const) {
      expect(resolveTarget({ env: {}, platform })).toEqual({ socketPath: socketPath({}, platform) });
      expect(resolveTarget({ env: { SMDB_SOCKET: '/x/y.sock' }, platform })).toEqual({ socketPath: '/x/y.sock' });
    }
  });
});

describe('test 13: smdb over the socket', () => {
  it('smdb status answers through the socket', async () => {
    seen.length = 0;
    const r = await smdb(['--json', 'status'], SOCK);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ success: true, status: { running: true } });
    expect(seen).toEqual(['GET /api/bot/status']);
  }, 120_000);

  it('smdb api GET /api/fleet/state answers through the socket', async () => {
    seen.length = 0;
    const r = await smdb(['--json', 'api', 'GET', '/api/fleet/state'], SOCK);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ reachable: true, fleet: 'f1' });
    expect(seen).toEqual(['GET /api/fleet/state']);
  }, 120_000);

  it('smdb events --timeout 2 prints the frames of /ws on the socket and exits 0', async () => {
    const r = await smdb(['events', '--timeout', '2'], SOCK);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    const frames = r.out.trim().split('\n').map(line => JSON.parse(line));
    expect(frames.map(f => f.type)).toEqual(['connection:established', 'bot:log']);
  }, 120_000);

  it('the Client opens /ws on the socket in this process too', async () => {
    const client = new Client(resolveTarget({ env: { SMDB_SOCKET: SOCK } }));
    const first = await new Promise<string>((resolve, reject) => {
      const conn = client.openWs(msg => { conn.close(); resolve(msg.type); }, undefined, reject);
    });
    expect(first).toBe('connection:established');
  });

  for (const flag of [['--port', '9'], ['--url', 'http://127.0.0.1:9'], ['--bot', 'x'], ['--manager-port', '8090']]) {
    it(`smdb ${flag.join(' ')} status exits 2 as an unknown flag`, async () => {
      seen.length = 0;
      const r = await smdb([...flag, 'status'], SOCK);
      expect(r.code).toBe(2);
      expect(r.err).toBe(`smdb: unknown flag: ${flag[0]} (try 'smdb --help')\n`);
      expect(seen).toEqual([]);
    }, 120_000);
  }

  it('the help names no TCP flag', async () => {
    const r = await smdb(['status', '--help'], SOCK);
    expect(r.code).toBe(0);
    for (const gone of ['--port', '--url', '--bot', '--manager-port', 'loopback']) expect(r.out).not.toContain(gone);
    expect(r.out).toContain('local socket');
  }, 120_000);
});

describe('test 14: no socket', () => {
  const ABSENT = freshSocket('absent');
  const LINE = `smdb: can't reach the bot at ${ABSENT}: the bot is not running in this container, or its web process has not started\n`;

  it('smdb status exits 1 with the can\'t reach line', async () => {
    const r = await smdb(['status'], ABSENT);
    expect(r.code).toBe(1);
    expect(r.err).toBe(LINE);
  }, 120_000);

  it('smdb events exits 1 with the same line', async () => {
    const r = await smdb(['events', '--timeout', '5'], ABSENT);
    expect(r.code).toBe(1);
    expect(r.err).toBe(LINE);
  }, 120_000);

  it('an enveloped verb (appstore repo-remove) exits 1 with the same line and prints no envelope', async () => {
    const r = await smdb(['appstore', 'repo-remove', 'r1'], ABSENT);
    expect(r.code).toBe(1);
    expect(r.err).toBe(LINE);
    expect(r.out).toBe('');
  }, 120_000);

  it.skipIf(WINDOWS)('a file at the path that nobody answers is the same error, kept as ECONNREFUSED', async () => {
    const dead = freshSocket('dead');
    fs.writeFileSync(dead, '');
    const error = await new Client({ socketPath: dead }).request('GET', '/api/bot/status').catch(e => e);
    expect(error).toBeInstanceOf(UnreachableError);
    expect(error.code).toBe('ECONNREFUSED');
    expect(classifyInvokeError(error)).toBe('failed');
  });

  it("classifyInvokeError counts ENOENT with ECONNREFUSED as nothing ran", async () => {
    expect(classifyInvokeError({ code: 'ENOENT' })).toBe('failed');
    expect(classifyInvokeError({ code: 'ECONNREFUSED' })).toBe('failed');
    expect(classifyInvokeError({ code: 'ECONNRESET' })).toBe('unconfirmed');
    const error = await new Client({ socketPath: ABSENT }).request('GET', '/api/bot/status').catch(e => e);
    expect(error).toBeInstanceOf(UnreachableError);
    expect(error.code).toBe('ENOENT');
    expect(classifyInvokeError(error)).toBe('failed');
  });
});
