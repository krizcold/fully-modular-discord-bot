import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import http from 'http';
import type { AddressInfo, Socket } from 'net';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { call, checkBase, classifyAnswer, closeRelays, demux, main, parseLog } from '../oracle/oracle.mjs';

const GUILD = '123456789012345678';
const pipeName = (tag: string, dir: string) => (process.platform === 'win32' ? `\\\\.\\pipe\\smdb-oracle-${tag}-${process.pid}-${Date.now()}` : path.join(dir, `${tag}.sock`));

const frame = (type: number, payload: Buffer) => {
  const h = Buffer.alloc(8);
  h[0] = type;
  h.writeUInt32BE(payload.length, 4);
  return Buffer.concat([h, payload]);
};

// Accents, an emoji and CJK text, long enough that the relay's line spans frames.
const UTF = `${'é ß 漢 🙂 '.repeat(40)}end`;

// A bot's web UI (on loopback, or on a local socket): the data routes answer committed, /utf answers multi-byte text,
// /hang never answers.
async function webUi(where?: string) {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    seen.push(url.pathname);
    const send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    req.resume();
    req.on('end', () => {
      if (url.pathname === '/hang') return;
      if (url.pathname === '/utf') return send(200, { success: true, text: UTF });
      if (url.pathname === '/api/fleet/state') return send(200, { success: true, initialized: true, nodeId: 'n-exec', shardCount: 1, leases: [], shardTable: [], guildMap: {} });
      if (url.pathname === '/api/config/data/get') return send(404, { success: false, error: 'Data file not found' });
      if (url.pathname === '/api/config/data/update' || url.pathname === '/api/config/data/delete') return send(200, { success: true });
      send(404, { success: false, error: 'no route' });
    });
  });
  await new Promise<void>(resolve => (where ? server.listen(where, resolve) : server.listen(0, '127.0.0.1', resolve)));
  return {
    port: where ? 0 : (server.address() as AddressInfo).port, seen,
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

// The Docker Engine API's exec endpoints on a local socket, as the reference gives them: exec create answers 201 {Id},
// 404 for no such container and 409 for a stopped one; exec start with Upgrade: tcp answers 101 and then the raw
// stream, stdin in and stdout and stderr out as multiplexed frames. The exec runs the relay as a real node process
// whose loopback target is the stand-in web UI. Each stdout chunk goes out as two stdout frames cut inside its first
// multi-byte character (else in its middle), so a line and a character span frames; each frame goes out in two writes,
// after a stderr frame. A container's spec can delay exec create and exec start (slowMs), stand in a relay that prints
// its ready line and then never reads or answers (deaf), or give the image's CLI client (client: the client.js the relay
// requires in place of /app/dist/cli/client.js).
type Spec = { port: number; slowMs?: number; deaf?: boolean; client?: string };
async function engine(sock: string, containers: Record<string, number | 'stopped' | Spec>) {
  const creates: Record<string, number> = {};
  const execs = new Map<string, { name: string; cmd: string[] }>();
  const live = new Map<string, { child: ChildProcess | null; socket: Socket }[]>();
  const specOf = (name: string): Spec => { const c = containers[name]; return typeof c === 'object' ? c : { port: Number(c) }; };
  let n = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const m = /^\/containers\/([^/]+)\/exec$/.exec(req.url ?? '');
      const send = (status: number, body: unknown) => { if (!res.destroyed) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); } };
      if (req.method !== 'POST' || !m) return send(404, { message: 'page not found' });
      const name = decodeURIComponent(m[1]);
      creates[name] = (creates[name] ?? 0) + 1;
      const c = containers[name];
      if (c === undefined) return send(404, { message: `No such container: ${name}` });
      if (c === 'stopped') return send(409, { message: `Container ${name} is not running` });
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const id = `e${++n}`;
      execs.set(id, { name, cmd: body.Cmd });
      setTimeout(() => send(201, { Id: id }), specOf(name).slowMs ?? 0);
    });
  });
  server.on('upgrade', (req, socket: Socket) => {
    const m = /^\/exec\/([^/]+)\/start$/.exec(req.url ?? '');
    const ex = m ? execs.get(m[1]) : undefined;
    if (!ex) { socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n'); return; }
    socket.on('error', () => undefined);
    const spec = specOf(ex.name);
    setTimeout(() => {
      if (socket.destroyed) return;
      socket.write('HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');
      const list = live.get(ex.name) ?? [];
      live.set(ex.name, list);
      if (spec.deaf) { socket.write(frame(1, Buffer.from('{"ready":true,"door":"loopback"}\n'))); list.push({ child: null, socket }); return; }
      const [exe, flag, code] = ex.cmd;
      expect([exe, flag]).toEqual(['node', '-e']);
      const js = spec.client ? code.split('"/app/dist/cli/client.js"').join(JSON.stringify(spec.client)) : code;
      const child = spawn(process.execPath, ['-e', js], { env: { ...process.env, WEBUI_PORT: String(spec.port) }, stdio: ['pipe', 'pipe', 'pipe'] });
      list.push({ child, socket });
      let chain = Promise.resolve();
      const later = (b: Buffer | null) => { chain = chain.then(() => new Promise<void>(r => setTimeout(() => { if (!socket.destroyed) { if (b) socket.write(b); else socket.end(); } r(); }, 2))); };
      socket.on('data', c => child.stdin.write(c));
      socket.on('end', () => child.stdin.end());
      child.stdin.on('error', () => undefined);
      child.stdout.on('data', (c: Buffer) => {
        const lead = c.findIndex(x => x >= 0xc0);
        const at = lead >= 0 ? lead + 1 : Math.max(1, c.length >> 1);
        for (const part of at < c.length ? [c.subarray(0, at), c.subarray(at)] : [c]) {
          const f = frame(1, part);
          later(frame(2, Buffer.from('{"id":1,"status":599}\nnoise\n')));
          later(f.subarray(0, Math.min(5, f.length)));
          later(f.subarray(Math.min(5, f.length)));
        }
      });
      child.stderr.on('data', (c: Buffer) => later(frame(2, c)));
      child.on('exit', () => setTimeout(() => later(null), 20));
    }, spec.slowMs ?? 0);
  });
  await new Promise<void>(resolve => server.listen(sock, resolve));
  return {
    creates,
    // The container's death: its relay stops and the stream ends.
    kill: (name: string) => { for (const x of live.get(name) ?? []) { x.child?.kill(); x.socket.destroy(); } live.delete(name); },
    close: async () => {
      for (const list of live.values()) for (const x of list) { x.child?.kill(); x.socket.destroy(); }
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

const until = async (ok: () => boolean, ms: number) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await new Promise(r => setTimeout(r, 20));
  return ok();
};

describe('the stream framing of the Engine API (no TTY)', () => {
  it('joins split frames, keeps stdout (and the stdin type) and drops stderr', () => {
    const got: Buffer[] = [];
    const feed = demux(p => got.push(p));
    const all = Buffer.concat([frame(1, Buffer.from('ab')), frame(2, Buffer.from('zz\n')), frame(0, Buffer.from('c')), frame(1, Buffer.from('d\n'))]);
    for (let i = 0; i < all.length; i += 3) feed(all.subarray(i, i + 3));
    expect(Buffer.concat(got).toString('utf8')).toBe('abcd\n');
    const one: Buffer[] = [];
    const f2 = demux(p => one.push(p));
    const f = frame(1, Buffer.from('xyz'));
    f2(f.subarray(0, 5));
    expect(one.length).toBe(0);
    f2(f.subarray(5));
    expect(Buffer.concat(one).toString('utf8')).toBe('xyz');
  });
});

describe('the writer through a relay in the bot\'s container (an exec: lane)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smdb-oracle-exec-'));
  const sock = pipeName('engine', dir);
  const saved = process.env.ORACLE_DOCKER_SOCKET;
  const botSock = pipeName('bot', dir);
  const client = path.join(dir, 'client.js');
  let ui: Awaited<ReturnType<typeof webUi>>;
  let uiSock: Awaited<ReturnType<typeof webUi>>;
  let eng: Awaited<ReturnType<typeof engine>>;
  const conts: Record<string, number | 'stopped' | Spec> = {};
  beforeAll(async () => {
    ui = await webUi();
    uiSock = await webUi(botSock);
    fs.writeFileSync(client, `exports.resolveTarget=()=>({socketPath:${JSON.stringify(botSock)}});\n`);
    Object.assign(conts, {
      bot1: ui.port, bot2: ui.port, down: 'stopped', flip: ui.port,
      deaf: { port: ui.port, deaf: true }, slow: { port: ui.port, slowMs: 1500 }, s1: { port: ui.port, client },
    });
    eng = await engine(sock, conts);
    process.env.ORACLE_DOCKER_SOCKET = sock;
  });
  afterAll(async () => {
    closeRelays();
    if (saved === undefined) delete process.env.ORACLE_DOCKER_SOCKET;
    else process.env.ORACLE_DOCKER_SOCKET = saved;
    await eng.close();
    await ui.close();
    await uiSock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('sends each request of a write run through one relay and logs each answer as the route gave it', async () => {
    const log = path.join(dir, 'w.jsonl');
    await main(['write', '--run', 'ex', '--guild', GUILD, '--lane', 'a=exec:bot1', '--limiter', 'off', '--rate', '40', '--duration', '1',
      '--seed', '3', '--hot', '0', '--delete-ratio', '0', '--read-every', '0', '--log', log]);
    const events = parseLog(fs.readFileSync(log, 'utf8'));
    const sends = events.filter(e => e.t === 'send');
    const answers = events.filter(e => e.t === 'ans');
    expect(events[0].lanes[0].base).toBe('exec:bot1:');
    expect(sends.length).toBeGreaterThan(4);
    expect(answers.length).toBe(sends.length);
    expect(answers.every(e => e.cls === 'ACKED' && e.status === 200)).toBe(true);
    expect(ui.seen.filter(p => p === '/api/config/data/update').length).toBe(sends.length);
    expect(eng.creates.bot1).toBe(1);
    const facts = path.join(dir, 'fleet.json');
    await main(['fleet', '--target', 'exec:bot2', '--name', 'n1', '--out', facts, '--limiter', 'off']);
    expect(JSON.parse(fs.readFileSync(facts, 'utf8')).state).toMatchObject({ initialized: true, nodeId: 'n-exec', shardCount: 1 });
    expect(checkBase('exec:bot-1.x')).toBe('exec:bot-1.x:');
    expect(() => checkBase('exec:')).toThrow(/names no container/);
    expect(() => checkBase('exec:a/b')).toThrow(/names no container/);
  }, 30000);

  it('answers a request the relay never received (no such container, a stopped one, no Engine API) as a refused connect: 0, UNKNOWN', async () => {
    const seen0 = ui.seen.length;
    const refused = await call('GET', 'http://127.0.0.1:1/api/fleet/state', undefined, 3000);
    const gone = await call('GET', 'exec:gone:/api/fleet/state', undefined, 3000);
    const down = await call('POST', 'exec:down:/api/config/data/update', { file: 'oracle/x.json' }, 3000);
    process.env.ORACLE_DOCKER_SOCKET = pipeName('none', dir);
    const none = await call('GET', 'exec:bot1:/api/fleet/state', undefined, 3000);
    process.env.ORACLE_DOCKER_SOCKET = sock;
    expect(refused.status).toBe(0);
    expect(gone).toMatchObject({ status: 0, body: null, err: 'relay not started (exec create 404)' });
    expect(down).toMatchObject({ status: 0, body: null, err: 'relay not started (exec create 409)' });
    expect(none).toMatchObject({ status: 0, body: null });
    expect(none.err).toMatch(/^relay not started \(E[A-Z]+\)$/);
    for (const r of [gone, down, none]) expect(classifyAnswer(r.status, r.body)).toEqual(classifyAnswer(refused.status, refused.body));
    expect(eng.creates.down).toBe(1);
    expect(ui.seen.length).toBe(seen0);
  }, 30000);

  it('answers a request whose relay ended before its answer as UNKNOWN, starts a new relay at the next request, and keeps the timeout\'s answer', async () => {
    closeRelays();
    const before = eng.creates.bot1 ?? 0;
    const hangs = () => ui.seen.filter(p => p === '/hang').length;
    const h0 = hangs();
    const pending = call('GET', 'exec:bot1:/hang', undefined, 15000);
    expect(await until(() => hangs() > h0, 10000)).toBe(true);
    eng.kill('bot1');
    const cut = await pending;
    expect(cut).toMatchObject({ status: 0, body: null, err: 'relay ended before the answer' });
    expect(classifyAnswer(cut.status, cut.body)).toEqual({ cls: 'UNKNOWN', definite: false });
    const again = await call('GET', 'exec:bot1:/api/fleet/state', undefined, 5000);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ nodeId: 'n-exec' });
    expect(eng.creates.bot1).toBe(before + 2);
    const slow = await call('GET', 'exec:bot1:/hang', undefined, 500);
    expect(slow).toMatchObject({ status: 0, body: null, err: 'Error: no answer in 500 ms' });
    expect(eng.creates.bot1).toBe(before + 2);
  }, 30000);

  it('keeps an answer whole when its line and a multi-byte character are split across stdout frames', async () => {
    const r = await call('GET', 'exec:bot1:/utf', undefined, 5000);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ success: true, text: UTF });
  }, 30000);

  it('answers from the writer\'s own bound, 2 s past the timeout, when the relay stops reading', async () => {
    const t0 = Date.now();
    const r = await call('GET', 'exec:deaf:/api/fleet/state', undefined, 400);
    const took = Date.now() - t0;
    expect(r).toMatchObject({ status: 0, body: null, err: 'Error: no answer in 400 ms' });
    expect(took).toBeGreaterThanOrEqual(2300);
    expect(took).toBeLessThan(10000);
  }, 30000);

  it('sends a request on the local socket the image\'s CLI client names (S1), never on loopback', async () => {
    const tcp0 = ui.seen.length;
    const r = await call('GET', 'exec:s1:/api/fleet/state', undefined, 5000);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ nodeId: 'n-exec' });
    expect(uiSock.seen).toContain('/api/fleet/state');
    expect(ui.seen.length).toBe(tcp0);
  }, 30000);

  it('takes a new relay once when the one it got ended before the request was sent, and answers at once when that one cannot start', async () => {
    const original = http.request;
    let last: Socket | null = null;
    (http as any).request = function (this: unknown, ...args: any[]) {
      const req = (original as any).apply(this, args);
      req.on('upgrade', (_res: unknown, s: Socket) => { last = s; });
      return req;
    };
    try {
      closeRelays();
      expect((await call('GET', 'exec:flip:/api/fleet/state', undefined, 3000)).status).toBe(200);
      const c0 = eng.creates.flip;
      const s1 = last as Socket | null;
      expect(s1).not.toBeNull();
      const p = call('GET', 'exec:flip:/api/fleet/state', undefined, 3000);
      s1!.destroy();
      const again = await p;
      expect(again.status).toBe(200);
      expect(eng.creates.flip).toBe(c0 + 1);
      const s2 = last as Socket | null;
      expect(s2).not.toBe(s1);
      conts.flip = 'stopped';
      const t0 = Date.now();
      const q = call('GET', 'exec:flip:/api/fleet/state', undefined, 3000);
      s2!.destroy();
      const r = await q;
      expect(r).toMatchObject({ status: 0, body: null, err: 'relay not started (exec create 409)' });
      expect(Date.now() - t0).toBeLessThan(2500);
      expect(classifyAnswer(r.status, r.body)).toEqual({ cls: 'UNKNOWN', definite: false });
    } finally {
      (http as any).request = original;
      conts.flip = ui.port;
    }
  }, 30000);

  it('answers at once, with no third relay, when the new relay also ended before the request was sent', async () => {
    const original = http.request;
    let last: Socket | null = null;
    let cutNext = false;
    (http as any).request = function (this: unknown, ...args: any[]) {
      const req = (original as any).apply(this, args);
      req.on('upgrade', (_res: unknown, s: Socket) => {
        last = s;
        if (!cutNext) return;
        cutNext = false;
        // The new relay ends inside the same data event in which the writer read its ready line.
        let out = '';
        const seen = demux(p => { out += p.toString('utf8'); });
        const on = (s as any).on;
        (s as any).on = function (this: Socket, ev: string, fn: (...a: any[]) => void) {
          if (ev !== 'data') return on.call(this, ev, fn);
          return on.call(this, ev, (c: Buffer) => { fn(c); seen(c); if (/"ready":true[^\n]*\n/.test(out)) s.destroy(); });
        };
      });
      return req;
    };
    try {
      closeRelays();
      expect((await call('GET', 'exec:flip:/api/fleet/state', undefined, 3000)).status).toBe(200);
      const c0 = eng.creates.flip;
      const s1 = last as Socket | null;
      expect(s1).not.toBeNull();
      cutNext = true;
      const t0 = Date.now();
      const p = call('GET', 'exec:flip:/api/fleet/state', undefined, 3000);
      s1!.destroy();
      const r = await p;
      expect(r).toMatchObject({ status: 0, body: null, err: 'relay not started (it ended before the request was sent)' });
      expect(Date.now() - t0).toBeLessThan(2500);
      expect(eng.creates.flip).toBe(c0 + 1);
      expect(classifyAnswer(r.status, r.body)).toEqual({ cls: 'UNKNOWN', definite: false });
    } finally {
      (http as any).request = original;
    }
  }, 30000);

  it('gives the whole relay start one deadline, and gives it up at the writer\'s stop', async () => {
    const t0 = Date.now();
    const late = await call('GET', 'exec:slow:/api/fleet/state', undefined, 2000);
    expect(late).toMatchObject({ status: 0, body: null, err: 'relay not started (not ready in 2000 ms)' });
    expect(Date.now() - t0).toBeLessThan(2900);
    const stop = new AbortController();
    const t1 = Date.now();
    setTimeout(() => stop.abort(), 300);
    const cut = await call('GET', 'exec:slow:/api/fleet/state', undefined, 10000, stop.signal);
    expect(cut).toMatchObject({ status: 0, body: null, err: 'relay not started (cut short by the stop)' });
    expect(Date.now() - t1).toBeLessThan(1400);
  }, 30000);
});
