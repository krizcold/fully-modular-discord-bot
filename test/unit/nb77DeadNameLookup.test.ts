import dns from 'dns';
import http from 'http';
import net from 'net';
import { once } from 'events';
import { performance } from 'perf_hooks';
import { REST } from 'discord.js';
import { Client } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { probePass } from '../../src/bot/internalSetup/utils/dataBackends/mainDatabase';
import { _resetOwnerMessages, _setOwnerRequestMs, _setOwnerRestFactory, NOTICE_TITLE, readNewestNotice } from '../../src/utils/ownerMessages';
import { _setLookupBoundMs, _waitersInFlight, boundedLookup, parseAddressList, pgConfig } from '../../src/utils/databaseAddress';

type Reply = { addresses: dns.LookupAddress[] } | { error: string } | { empty: true };
interface Job { host: string; options: dns.LookupOptions; cb: (...args: any[]) => void }

const LIVE: dns.LookupAddress[] = [{ address: '127.0.0.1', family: 4 }];
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
  vi.restoreAllMocks();
  _setLookupBoundMs(null);
  expect(_waitersInFlight()).toEqual({ lookups: 0, waiters: 0 });
});

function errorOf(code: string, host: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`getaddrinfo ${code} ${host}`), { code, syscall: 'getaddrinfo', hostname: host });
}

function fakeResolver(script: { hang?: string[]; replies?: Record<string, Reply>; delayMs?: Record<string, number> } = {}) {
  const hang = new Set(script.hang ?? ['deadhost']);
  const replies: Record<string, Reply> = { livehost: { addresses: LIVE }, otherhost: { addresses: [{ address: '127.0.0.2', family: 4 }] }, ...script.replies };
  const calls: Array<{ host: string; options: dns.LookupOptions }> = [];
  const queued: Job[] = [];
  const running: Job[] = [];
  const reply = (job: Job, answer: Reply) => {
    if ('error' in answer) return job.cb(errorOf(answer.error, job.host));
    const list = 'empty' in answer ? [] : answer.addresses;
    if (job.options.all) job.cb(null, list);
    else job.cb(null, list[0]?.address, list[0]?.family);
  };
  const pump = () => {
    while (running.length < 4 && queued.length > 0) {
      const job = queued.shift()!;
      running.push(job);
      if (hang.has(job.host)) continue;
      setTimeout(() => {
        if (!running.includes(job)) return;
        running.splice(running.indexOf(job), 1);
        reply(job, replies[job.host] ?? { error: 'ENOTFOUND' });
        pump();
      }, script.delayMs?.[job.host] ?? 1);
    }
  };
  vi.spyOn(dns, 'lookup').mockImplementation(((host: string, options: unknown, cb?: (...args: any[]) => void) => {
    if (typeof options === 'function') {
      cb = options as (...args: any[]) => void;
      options = {};
    }
    const opts = (typeof options === 'number' ? { family: options } : options ?? {}) as dns.LookupOptions;
    calls.push({ host, options: opts });
    queued.push({ host, options: opts, cb: cb! });
    pump();
  }) as unknown as typeof dns.lookup);
  const release = () => {
    const held = [...running, ...queued];
    running.length = 0;
    queued.length = 0;
    for (const job of held) reply(job, hang.has(job.host) ? { error: 'EAI_AGAIN' } : replies[job.host] ?? { error: 'ENOTFOUND' });
  };
  cleanups.push(release);
  return { calls, release };
}

function lookupOnce(host: string, options: dns.LookupOptions): Promise<{ error: NodeJS.ErrnoException | null; args: unknown[]; count: () => number }> {
  let count = 0;
  return new Promise(resolve => {
    boundedLookup(host, options, (error, ...args) => {
      count++;
      resolve({ error, args, count: () => count });
    });
  });
}

async function listen(server: net.Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(() => new Promise(resolve => {
    (server as http.Server).closeAllConnections?.();
    server.close(() => resolve(undefined));
  }));
  return (server.address() as net.AddressInfo).port;
}

describe('NB77: the watch beside a dead database name', () => {
  it.each([
    ['never answer', {}],
    ['answer EAI_AGAIN after 5 s', { hang: [], replies: { deadhost: { error: 'EAI_AGAIN' } }, delayMs: { deadhost: 5_000 } }],
  ] as const)('probes another entry and reads the switch notice while eight dials of a dead name %s', async (_label, script) => {
    const BOT = '200000000000000001';
    const DM = '400000000000000001';

    const seen: number[] = [];
    const pgPort = await listen(net.createServer(socket => { seen.push(Date.now()); socket.destroy(); }));
    const notice = {
      id: 'm1', author: { id: BOT }, timestamp: '2026-12-13T05:00:00.000Z',
      embeds: [{ title: NOTICE_TITLE, timestamp: '2026-12-13T05:00:00.000Z', fields: [{ name: 'Machine', value: 'C' }, { name: 'Generation', value: '7' }] }],
    };
    const restPort = await listen(http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      const body = url.pathname === '/api/v10/applications/@me' ? { owner: { id: '300000000000000001' }, bot: { id: BOT } }
        : url.pathname === '/api/v10/users/@me/channels' ? { id: DM }
        : url.pathname === `/api/v10/channels/${DM}/messages/pins` ? { items: [{ message: notice }], has_more: false }
        : url.pathname === `/api/v10/channels/${DM}/messages` ? []
        : null;
      req.resume();
      res.writeHead(body === null ? 404 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body ?? { message: 'Unknown', code: 0 }));
    }));
    const fake = fakeResolver(script as Parameters<typeof fakeResolver>[0]);

    _setOwnerRequestMs(4_000);
    _setOwnerRestFactory(opts => new REST({ ...opts, api: `http://livehost:${restPort}/api` }).setToken('test-token') as any);
    cleanups.push(() => { _setOwnerRestFactory(null); _setOwnerRequestMs(null); _resetOwnerMessages(); });

    const dialers: Client[] = [];
    cleanups.push(() => {
      fake.release();
      return Promise.all(dialers.map(client => client.end().catch(() => undefined)));
    });
    for (let i = 0; i < 8; i++) {
      const client = new Client(pgConfig('postgresql://u:p@deadhost:5432/db'));
      client.on('error', () => undefined);
      dialers.push(client);
      client.connect().catch(() => undefined);
      await sleep(50);
    }

    const start = Date.now();
    const entries = parseAddressList(`postgresql://u:p@deadhost:${pgPort}/db,postgresql://u:p@livehost:${pgPort}/db`);
    let readMs = Infinity;
    const [answers, read] = await Promise.all([
      probePass(entries, { session: config => new Client(config) }),
      readNewestNotice().then(result => { readMs = Date.now() - start; return result; }),
    ]);

    expect(read).toMatchObject({ kind: 'notice', generation: 7, machine: 'C' });
    expect(readMs).toBeLessThan(2_000);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0] - start).toBeLessThan(1_000);
    expect(answers[1].kind).toBe('failed');
    expect((answers[1] as { cause?: string }).cause).not.toBe('a timeout');
    expect(fake.calls.filter(call => call.host === 'deadhost')).toHaveLength(1);
  });
});

describe('NB77: boundedLookup', () => {
  it('fails a hung name at the bound with ETIMEOUT, calls back once and drops a late answer', async () => {
    const fake = fakeResolver({ hang: [], replies: { slowhost: { addresses: LIVE } }, delayMs: { slowhost: 150 } });
    _setLookupBoundMs(40);
    const answer = await lookupOnce('slowhost', {});
    expect(answer.error?.code).toBe('ETIMEOUT');
    expect(answer.error?.message).toMatch(/timeout/i);
    await sleep(250);
    expect(fake.calls).toHaveLength(1);
    expect(answer.count()).toBe(1);
  });

  it('fails a name whose lookup never answers at the bound', async () => {
    fakeResolver();
    _setLookupBoundMs(40);
    const answer = await lookupOnce('deadhost', { all: true });
    expect(answer.error?.code).toBe(dns.TIMEOUT);
    expect(answer.args).toEqual([]);
  });

  it('keeps counting a lookup whose waiters timed out, starts a second after the bound, and answers only the waiters left', async () => {
    const fake = fakeResolver();
    _setLookupBoundMs(60);
    const first = lookupOnce('deadhost', {});
    await sleep(20);
    const joiner = lookupOnce('deadhost', {});
    expect(_waitersInFlight()).toEqual({ lookups: 1, waiters: 2 });
    expect((await first).error?.code).toBe(dns.TIMEOUT);
    expect((await joiner).error?.code).toBe(dns.TIMEOUT);
    expect(_waitersInFlight()).toEqual({ lookups: 1, waiters: 0 });
    await sleep(5);
    const second = lookupOnce('deadhost', {});
    const secondJoiner = lookupOnce('deadhost', {});
    expect(_waitersInFlight()).toEqual({ lookups: 2, waiters: 2 });
    expect(fake.calls.filter(call => call.host === 'deadhost')).toHaveLength(2);
    fake.release();
    expect((await second).error?.code).toBe('EAI_AGAIN');
    expect((await secondJoiner).error?.code).toBe('EAI_AGAIN');
    expect((await first).count()).toBe(1);
    expect(_waitersInFlight()).toEqual({ lookups: 0, waiters: 0 });
  });

  it('holds at most two lookups of a name that never answers while it is redialled every bound', async () => {
    const fake = fakeResolver();
    const bound = 40;
    _setLookupBoundMs(bound);
    const dials: Array<Promise<{ code?: string; ms: number }>> = [];
    for (let i = 0; i < 8; i++) {
      const start = performance.now();
      dials.push(lookupOnce('deadhost', {}).then(answer => ({ code: answer.error?.code, ms: performance.now() - start })));
      await sleep(bound);
    }
    for (const dial of await Promise.all(dials)) {
      expect(dial.code).toBe(dns.TIMEOUT);
      expect(dial.ms).toBeGreaterThanOrEqual(bound - 2);
      expect(dial.ms).toBeLessThan(bound + 250);
    }
    expect(fake.calls.filter(call => call.host === 'deadhost')).toHaveLength(2);
    expect((await lookupOnce('livehost', {})).args).toEqual(['127.0.0.1', 4]);
    fake.release();
    expect(_waitersInFlight()).toEqual({ lookups: 0, waiters: 0 });
    const fresh = lookupOnce('deadhost', {});
    expect(fake.calls.filter(call => call.host === 'deadhost')).toHaveLength(3);
    expect((await fresh).error?.code).toBe(dns.TIMEOUT);
  });

  it('joins concurrent lookups of one name into one dns.lookup call, and not those of another name', async () => {
    const fake = fakeResolver();
    const [a, b, c, other] = await Promise.all([
      lookupOnce('livehost', {}), lookupOnce('livehost', {}), lookupOnce('livehost', { all: true }), lookupOnce('otherhost', {}),
    ]);
    expect(fake.calls.map(call => call.host)).toEqual(['livehost', 'otherhost']);
    expect(a.args).toEqual(['127.0.0.1', 4]);
    expect(b.args).toEqual(['127.0.0.1', 4]);
    expect(c.args).toEqual([LIVE]);
    expect(other.args).toEqual(['127.0.0.2', 4]);
  });

  it('keeps no answer: the next lookup after one ends calls dns.lookup again', async () => {
    const fake = fakeResolver();
    await lookupOnce('livehost', {});
    await lookupOnce('livehost', {});
    expect(fake.calls).toHaveLength(2);
  });

  it('passes family and hints through and always asks for every address', async () => {
    const fake = fakeResolver();
    await lookupOnce('livehost', { family: 4, hints: dns.ADDRCONFIG });
    expect(fake.calls[0].options).toEqual({ family: 4, hints: dns.ADDRCONFIG, all: true });
    await Promise.all([lookupOnce('livehost', { family: 6 }), lookupOnce('livehost', { family: 4 })]);
    expect(fake.calls.slice(1).map(call => call.options.family)).toEqual([6, 4]);
  });

  it.each(['EAI_AGAIN', 'ENOTFOUND'])('passes a getaddrinfo %s on as that error', async code => {
    fakeResolver({ replies: { gonehost: { error: code } } });
    const answer = await lookupOnce('gonehost', {});
    expect(answer.error?.code).toBe(code);
    expect(answer.args).toEqual([]);
  });

  it('reads an empty answer as ENOTFOUND, never as an address', async () => {
    fakeResolver({ replies: { emptyhost: { empty: true } } });
    const one = await lookupOnce('emptyhost', {});
    const every = await lookupOnce('emptyhost', { all: true });
    expect(one.error?.code).toBe('ENOTFOUND');
    expect(every.error?.code).toBe('ENOTFOUND');
  });
});

describe('NB77: the database socket pgConfig gives pg', () => {
  it('gives a new socket per call', () => {
    const stream = pgConfig('postgresql://u:p@db/bot').stream as () => net.Socket;
    expect(typeof stream).toBe('function');
    const one = stream();
    const two = stream();
    expect(one).toBeInstanceOf(net.Socket);
    expect(one).not.toBe(two);
    one.destroy();
    two.destroy();
  });

  it('dials an IP host with no lookup and a name through boundedLookup', async () => {
    const port = await listen(net.createServer(socket => socket.destroy()));
    const fake = fakeResolver();
    const stream = pgConfig('postgresql://u:p@db/bot').stream as () => net.Socket;
    const byIp = stream();
    byIp.on('error', () => undefined);
    byIp.connect(port, '127.0.0.1');
    await once(byIp, 'connect');
    byIp.destroy();
    expect(fake.calls).toHaveLength(0);
    const byName = stream();
    byName.on('error', () => undefined);
    byName.connect(port, 'livehost');
    await once(byName, 'connect');
    byName.destroy();
    expect(fake.calls.map(call => call.host)).toEqual(['livehost']);
  });

  it("passes a Unix socket path to net's connect unchanged", () => {
    const connect = vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (this: net.Socket) { return this; });
    const socket = (pgConfig('postgresql://u:p@db/bot').stream as () => net.Socket)();
    socket.connect('/run/postgresql/.s.PGSQL.5432');
    socket.connect(5432, 'db');
    expect(connect.mock.calls[0]).toEqual(['/run/postgresql/.s.PGSQL.5432']);
    expect(connect.mock.calls[1]).toEqual([{ port: 5432, host: 'db', lookup: boundedLookup }]);
  });
});
