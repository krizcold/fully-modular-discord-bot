import http, { type IncomingMessage, type ServerResponse } from 'http';
import net, { type AddressInfo } from 'net';
import WebSocket from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketManager, type AuthorizeUpgrade } from '../../src/webui/websocketManager';
import { WAIT_MS } from '../helpers/time.mjs';

const lines: string[] = [];
const servers: http.Server[] = [];
const sockets: net.Socket[] = [];
const clients: WebSocket[] = [];
let manager: WebSocketManager;
let plain = 0;
let connected = 0;

async function listening(server: http.Server): Promise<number> {
  servers.push(server);
  server.on('connection', socket => sockets.push(socket));
  await new Promise<void>(done => server.listen(0, '127.0.0.1', () => done()));
  return (server.address() as AddressInfo).port;
}

/** Polls on real time: vi.waitFor would move the fake intervals on. */
async function until(holds: () => boolean, what: string): Promise<void> {
  const end = Date.now() + Math.min(WAIT_MS, 5_000);
  while (!holds()) {
    if (Date.now() > end) throw new Error(`waited in vain until ${what}`);
    await new Promise(done => setTimeout(done, 10));
  }
}

interface Client { ws: WebSocket; messages: any[]; pings: number; ended: { code: number; reason: string } | null; refused: http.IncomingMessage | null; error: string | null }
function connect(port: number): Client {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const client: Client = { ws, messages: [], pings: 0, ended: null, refused: null, error: null };
  clients.push(ws);
  ws.on('message', data => client.messages.push(JSON.parse(String(data))));
  ws.on('ping', () => { client.pings += 1; });
  ws.on('close', (code, reason) => { client.ended = { code, reason: String(reason) }; });
  ws.on('unexpected-response', (_req, res) => { client.refused = res; res.resume(); });
  ws.on('error', error => { client.error = error.message; });
  return client;
}
async function opened(port: number): Promise<Client> {
  const client = connect(port);
  await until(() => client.messages.length > 0, 'the first message arrived');
  return client;
}

async function devPort(authorize: AuthorizeUpgrade): Promise<{ port: number; server: http.Server }> {
  const server = http.createServer();
  manager.serveDevs(server, authorize);
  return { port: await listening(server), server };
}
const letIn = (signedIn: () => Promise<boolean>): AuthorizeUpgrade => (_req, _res, admit) => admit(signedIn);

beforeEach(async () => {
  lines.length = 0;
  const keep = (...args: unknown[]) => {
    lines.push(args.map(arg => (arg instanceof Error ? arg.message : String(arg))).join(' '));
    if (lines.at(-1)!.startsWith('[WebSocket] Client connected.')) connected += 1;
    if (lines.at(-1) === '[WebSocket] Client disconnected') connected -= 1;
  };
  vi.spyOn(console, 'log').mockImplementation(keep);
  vi.spyOn(console, 'warn').mockImplementation(keep);
  vi.spyOn(console, 'error').mockImplementation(keep);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const server = http.createServer();
  manager = new WebSocketManager(server);
  plain = await listening(server);
});
afterEach(async () => {
  for (const ws of clients.splice(0)) ws.terminate();
  manager.close();
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(servers.splice(0).map(server => new Promise<void>(done => {
    if (server.listening) server.close(() => done()); else done();
  })));
  await until(() => connected === 0, 'every client was logged as gone');
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a client of /ws', () => {
  it('is greeted, counted and logged when it comes and when it leaves', async () => {
    const client = await opened(plain);
    expect(client.messages).toEqual([{ type: 'connection:established', data: { message: 'Connected to bot manager WebSocket' }, timestamp: expect.any(String), sequence: 1 }]);
    expect(manager.getClientCount()).toBe(1);
    client.ws.close();
    await until(() => manager.getClientCount() === 0, 'the client was no longer counted');
    expect(lines).toEqual([
      '[WebSocket] Server initialized on /ws',
      '[WebSocket] New connection',
      '[WebSocket] Client connected. Total clients: 1',
      '[WebSocket] Client disconnected',
      '[WebSocket] Client cleaned up. Total clients: 0',
    ]);
  });

  it('is pinged every 30 seconds', async () => {
    const client = await opened(plain);
    vi.advanceTimersByTime(30_000);
    await until(() => client.pings > 0, 'the ping arrived');
    expect(client.pings).toBe(1);
  });

  it('that sends what is no websocket frame is logged and no longer counted, though it never answers the close', async () => {
    const socket = net.connect({ port: plain, host: '127.0.0.1', allowHalfOpen: true });
    let text = '';
    socket.on('data', chunk => { text += chunk; });
    socket.on('error', () => undefined);
    socket.write('GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
    try {
      await until(() => text.includes('connection:established'), 'the raw client was let in');
      socket.write(Buffer.from([0xff, 0xff]));
      await until(() => manager.getClientCount() === 0, 'the client was no longer counted');
      expect(lines.slice(3)).toEqual([
        expect.stringMatching(/^\[WebSocket\] Client error: ./),
        '[WebSocket] Client cleaned up. Total clients: 0',
      ]);
    } finally {
      socket.destroy();
    }
  });

  it('is refused as the 101st on either port, and a refused dev is not asked about again', async () => {
    const signedIn = vi.fn(async () => true);
    const { port } = await devPort(letIn(signedIn));
    await Promise.all(Array.from({ length: 100 }, () => opened(plain)));
    lines.length = 0;
    for (const at of [plain, port]) {
      const client = connect(at);
      await until(() => client.ended !== null, 'the client was closed');
      expect([client.ended, client.messages]).toEqual([{ code: 1008, reason: 'Server full' }, []]);
    }
    expect(manager.getClientCount()).toBe(100);
    expect(lines).toEqual(Array(2).fill(['[WebSocket] New connection', '[WebSocket] Max clients reached, rejecting connection']).flat());
    vi.advanceTimersByTime(5_000);
    expect(signedIn).not.toHaveBeenCalled();
  });
});

describe('an upgrade on the dev port', () => {
  it('that is refused says that its connection closes', async () => {
    const { port } = await devPort((_req, res) => { res.writeHead(403); res.end(); });
    const client = connect(port);
    await until(() => client.refused !== null, 'it was refused');
    expect([client.refused!.statusCode, client.refused!.headers.connection]).toEqual([403, 'close']);
  });

  it('whose check throws is logged and cut', async () => {
    const { port } = await devPort(() => { throw new Error('the check broke'); });
    const client = connect(port);
    await until(() => client.ended !== null, 'the connection ended');
    expect(client.error).toBe('socket hang up');
    expect(lines).toContain('[WebSocket] An upgrade on the dev port failed: the check broke');
  });

  it('whose connection breaks before the answer does not end the process', async () => {
    let held: ServerResponse | null = null;
    const { port } = await devPort((_req, res) => { held = res; });
    const uncaught: string[] = [];
    const keep = (error: Error) => { uncaught.push(error.message); };
    process.on('uncaughtException', keep);
    try {
      const client = connect(port);
      await until(() => held !== null, 'the check was asked');
      held!.socket!.destroy(new Error('read ECONNRESET'));
      await until(() => client.ended !== null, 'the connection ended');
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', keep);
    }
  });

  it('that is let in after the port closed opens nothing', async () => {
    let admitted: (() => void) | null = null;
    const { port, server } = await devPort((_req: IncomingMessage, _res, admit) => { admitted = () => admit(async () => true); });
    const client = connect(port);
    await until(() => admitted !== null, 'the check was asked');
    server.close();
    admitted!();
    await until(() => client.ended !== null || client.messages.length > 0, 'the connection ended');
    expect([client.messages, client.error, manager.getClientCount()]).toEqual([[], 'socket hang up', 0]);
  });
});

describe('a signed-in dev', () => {
  it('whose sign-in cannot be read is closed at the next check', async () => {
    const { port } = await devPort(letIn(async () => { throw new Error('the session store broke'); }));
    const client = await opened(port);
    vi.advanceTimersByTime(5_000);
    await until(() => client.ended !== null, 'the client was closed');
    expect(client.ended).toEqual({ code: 1008, reason: 'Sign-in ended' });
    await until(() => connected === 0, 'its close was logged');
    expect(lines.slice(3)).toEqual(['[WebSocket] Client cleaned up. Total clients: 0', '[WebSocket] Client disconnected']);
  });

  it('who left is not asked about again, and one who came later is asked about once per check', async () => {
    const asked: string[] = [];
    let name = 'first';
    const { port } = await devPort((_req, _res, admit) => {
      const own = name;
      admit(async () => { asked.push(own); return true; });
    });
    const first = await opened(port);
    first.ws.close();
    await until(() => manager.getClientCount() === 0, 'the first dev was gone');
    name = 'second';
    await opened(port);
    vi.advanceTimersByTime(5_000);
    await until(() => asked.includes('second'), 'the second dev was asked about');
    expect(asked).toEqual(['second']);
  });

  it('is no longer counted once the dev port ended its websockets, while other clients are', async () => {
    const { port } = await devPort(letIn(async () => true));
    const dev = await opened(port);
    const other = await opened(plain);
    manager.endDevs();
    expect(manager.getClientCount()).toBe(1);
    await until(() => dev.ended !== null, 'the dev was cut');
    expect([dev.ended!.code, other.ws.readyState]).toEqual([1006, WebSocket.OPEN]);
    await until(() => connected === 1, 'its close was logged');
    expect(lines.filter(line => line.startsWith('[WebSocket] Client cleaned up.'))).toEqual(['[WebSocket] Client cleaned up. Total clients: 1']);
  });
});
