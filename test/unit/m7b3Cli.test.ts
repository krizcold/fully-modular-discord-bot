import http from 'http';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { createHash } from 'crypto';
import { PassThrough, Readable } from 'stream';
import type { AddressInfo } from 'net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Client } from '../../src/cli/client';
import { dispatch } from '../../src/cli/commands';
import { parseArgs } from '../../src/cli/args';

// webui-rework M7 lane B3: the smdb verbs a manager runs. Secrets come on stdin (decision 3), the new verbs print
// {"status","body"} and exit 0 only for a 2xx answer with success true (decision 4), `backups restore --no-wait`
// prints the start request's answer (decision 10), and `backups export` writes the archive to stdout with its sha on
// stderr (decision 11).

const ROOT = path.resolve(__dirname, '..', '..');

type Seen = { method: string; url: string; body: string; raw: Buffer; contentType?: string };
let seen: Seen[] = [];
let reply: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void = () => undefined;
const server = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks);
    const body = raw.toString('utf8');
    seen.push({ method: req.method || '', url: req.url || '', body, raw, contentType: req.headers['content-type'] });
    reply(req, res, body);
  });
});
let port = 0;
let client: Client;

beforeAll(async () => {
  await new Promise<void>(done => server.listen(0, '127.0.0.1', () => done()));
  port = (server.address() as AddressInfo).port;
  client = new Client({ host: '127.0.0.1', port });
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(done => server.close(() => done()));
});

function answer(status: number, body: unknown): void {
  reply = (_req, res) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
}

class Exit extends Error {
  constructor(public code: number | undefined) { super(`exit ${code}`); }
}

let out: string[];
let err: string[];

beforeEach(() => {
  seen = [];
  out = [];
  err = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { out.push(String(s)); return true; }) as never);
  vi.spyOn(process.stderr, 'write').mockImplementation(((s: string) => { err.push(String(s)); return true; }) as never);
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Exit(code); }) as never);
});
afterEach(() => vi.restoreAllMocks());

/** Runs one smdb command line in this process; the exit code it asked for. */
async function run(line: string[], io?: { stdin?: Readable; stdout?: PassThrough }): Promise<number | undefined> {
  const { positionals, flags } = parseArgs(line);
  try {
    await dispatch(client, positionals, flags, { stdin: io?.stdin ?? Readable.from([]), stdout: io?.stdout ?? new PassThrough() });
  } catch (error) {
    if (error instanceof Exit) return error.code;
    throw error;
  }
  return undefined;
}

const printed = () => JSON.parse(out.join('').trim());

describe('test 16: --stdin keeps a key out of argv', () => {
  const SECRET = 'm7b3-secret-value-0f3a9c';

  it('a spawned `smdb appstore credentials-set x --stdin` sends the body it read from stdin', async () => {
    answer(200, { success: true, module: 'x' });
    const sock = process.platform === 'win32' ? `\\\\.\\pipe\\m7b3-${process.pid}` : path.join(os.tmpdir(), `m7b3-${process.pid}.sock`);
    const viaSocket = http.createServer((req, res) => server.emit('request', req, res));
    await new Promise<void>(done => viaSocket.listen(sock, () => done()));
    const argv = ['-r', 'ts-node/register/transpile-only', path.join(ROOT, 'src', 'cli', 'smdb.ts'), 'appstore', 'credentials-set', 'x', '--stdin'];
    const child = spawn(process.execPath, argv, { cwd: ROOT, env: { ...process.env, SMDB_SOCKET: sock, TS_NODE_PROJECT: path.join(ROOT, 'tsconfig.json') }, stdio: ['pipe', 'pipe', 'pipe'] });
    onTestFinished(() => new Promise<void>(done => { viaSocket.closeAllConnections(); viaSocket.close(() => done()); }));
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => stdout.push(c));
    child.stderr.on('data', (c: Buffer) => stderr.push(c));
    child.stdin.end(JSON.stringify({ credentials: { API_KEY: SECRET } }));
    const code = await new Promise<number | null>(done => child.on('close', done));
    expect(Buffer.concat(stderr).toString()).toBe('');
    expect(code).toBe(0);
    expect(child.spawnargs.join(' ')).not.toContain(SECRET);
    expect(seen).toHaveLength(1);
    expect(seen[0].method).toBe('PATCH');
    expect(seen[0].url).toBe('/api/appstore/credentials/x');
    expect(JSON.parse(seen[0].body)).toEqual({ credentials: { API_KEY: SECRET } });
    expect(JSON.parse(Buffer.concat(stdout).toString().trim())).toEqual({ status: 200, body: { success: true, module: 'x' } });
  }, 120_000);

  it('the same verb still takes --body', async () => {
    answer(200, { success: true });
    const code = await run(['appstore', 'credentials-set', 'x', '--body', '{"credentials":{"A":"1"}}']);
    expect(code).toBe(0);
    expect(seen[0]).toMatchObject({ method: 'PATCH', url: '/api/appstore/credentials/x' });
    expect(JSON.parse(seen[0].body)).toEqual({ credentials: { A: '1' } });
  });

  it('refuses --body with --stdin, a body over 64 KiB and a body that is not JSON, sending nothing', async () => {
    expect(await run(['appstore', 'credentials-set', 'x', '--stdin', '--body', '{}'], { stdin: Readable.from(['{}']) })).toBe(2);
    expect(await run(['appstore', 'credentials-set', 'x', '--stdin'], { stdin: Readable.from([Buffer.alloc(64 * 1024 + 1, 0x20)]) })).toBe(2);
    expect(await run(['appstore', 'credentials-set', 'x', '--stdin'], { stdin: Readable.from(['{nope']) })).toBe(2);
    expect(await run(['keyfiles', 'put', '--stdin'], { stdin: Readable.from(['']) })).toBe(2);
    expect(seen).toHaveLength(0);
    expect(err.join('')).not.toContain('unknown command');
    expect(err.join('')).toContain('larger than 64 KiB');
  });
});

describe('test 17: backups restore --no-wait', () => {
  it('exits once the POST answers, printing that answer', async () => {
    const NAME = 'hourly-2026-11-13T04-00-00-000Z';
    answer(202, { success: true, state: 'running', name: NAME });
    const code = await run(['backups', 'restore', NAME, '--no-wait']);
    expect(code).toBe(0);
    expect(seen.map(s => `${s.method} ${s.url}`)).toEqual(['POST /api/backups/restore']);
    expect(JSON.parse(seen[0].body)).toEqual({ name: NAME });
    expect(printed()).toEqual({ status: 202, body: { success: true, state: 'running', name: NAME } });
  });

  it('a restore of another backup already running exits 1', async () => {
    answer(200, { success: true, state: 'running', name: 'daily-other', note: 'a restore of daily-other is already running' });
    expect(await run(['backups', 'restore', 'hourly-x', '--no-wait'])).toBe(1);
    expect(seen).toHaveLength(1);
    expect(printed()).toMatchObject({ status: 200, body: { state: 'running', name: 'daily-other' } });
  });
});

describe('test 18: the envelope', () => {
  it('a 409 answer prints its status and body and exits 1', async () => {
    answer(409, { success: false, error: 'The file changed since it was opened; nothing was saved.' });
    const code = await run(['keyfiles', 'put', '--stdin'], { stdin: Readable.from([JSON.stringify({ path: 'global/appstore/repos.json', text: '[]', sha: 'abc' })]) });
    expect(code).toBe(1);
    expect(printed()).toEqual({ status: 409, body: { success: false, error: 'The file changed since it was opened; nothing was saved.' } });
    expect(seen[0]).toMatchObject({ method: 'PUT', url: '/api/keyfiles/file' });
  });

  it('an answer cut mid-body prints status null and exits 1', async () => {
    reply = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '200' });
      res.write('{"success":tr');
      setTimeout(() => res.destroy(), 20);
    };
    expect(await run(['appstore', 'credentials'])).toBe(1);
    expect(printed()).toEqual({ status: null, body: null });
  });

  it('202 with success false and 200 without success true are not done', async () => {
    answer(202, { success: false, error: "can't confirm" });
    expect(await run(['appstore', 'repo-refresh', 'r1'])).toBe(1);
    expect(printed().status).toBe(202);
    out = [];
    answer(200, { files: [] });
    expect(await run(['keyfiles', 'list'])).toBe(1);
    out = [];
    answer(200, { success: true, files: [] });
    expect(await run(['keyfiles', 'list'])).toBe(0);
    expect(seen.map(s => `${s.method} ${s.url}`)).toEqual(['POST /api/appstore/repos/r1/refresh', 'GET /api/keyfiles', 'GET /api/keyfiles']);
  });

  it('each new verb calls its route', async () => {
    answer(200, { success: true });
    const body = '{"name":"n"}';
    await run(['appstore', 'repo-add', '--body', body]);
    await run(['appstore', 'repo-set', 'r 1', '--body', body]);
    await run(['appstore', 'repo-remove', 'r1']);
    await run(['appstore', 'credentials-clear', 'mod']);
    await run(['keyfiles', 'get', 'global/appstore/credentials/mod.json']);
    expect(seen.map(s => `${s.method} ${s.url}`)).toEqual([
      'POST /api/appstore/repos',
      'PUT /api/appstore/repos/r%201',
      'DELETE /api/appstore/repos/r1',
      'DELETE /api/appstore/credentials/mod',
      'GET /api/keyfiles/file?path=global%2Fappstore%2Fcredentials%2Fmod.json',
    ]);
  });
});

describe('backups export and restore-file (decisions 11 and 13)', () => {
  const bytes = Buffer.from(Array.from({ length: 300_000 }, (_v, i) => (i * 31) % 256));

  it('writes the archive to stdout and its sha and size to stderr', async () => {
    reply = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/gzip' });
      res.write(bytes.subarray(0, 100_000));
      setTimeout(() => res.end(bytes.subarray(100_000)), 10);
    };
    const sink = new PassThrough();
    const got: Buffer[] = [];
    sink.on('data', (c: Buffer) => got.push(c));
    expect(await run(['backups', 'export', 'daily-a'], { stdout: sink })).toBe(0);
    expect(Buffer.concat(got).equals(bytes)).toBe(true);
    expect(seen[0].url).toBe('/api/backups/daily-a/archive');
    expect(JSON.parse(err.join('').trim().split('\n').pop()!)).toEqual({ sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length });
  });

  it('a cut archive exits 1 and prints no sha', async () => {
    reply = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/gzip' });
      res.write(bytes.subarray(0, 1000));
      setTimeout(() => res.destroy(), 20);
    };
    expect(await run(['backups', 'export', 'daily-a'], { stdout: new PassThrough() })).toBe(1);
    expect(err.join('')).not.toContain('sha256');
    expect(JSON.parse(err.join('').trim().split('\n').pop()!)).toEqual({ status: null, body: null, bytes: 1000 });
  });

  it('a refusal writes nothing to stdout and its answer on stderr', async () => {
    answer(409, { success: false, error: 'The backup differs from its manifest: a.json' });
    const sink = new PassThrough();
    const got: Buffer[] = [];
    sink.on('data', (c: Buffer) => got.push(c));
    expect(await run(['backups', 'export', 'daily-a'], { stdout: sink })).toBe(1);
    expect(got).toHaveLength(0);
    expect(JSON.parse(err.join('').trim().split('\n').pop()!)).toEqual({ status: 409, body: { success: false, error: 'The backup differs from its manifest: a.json' } });
  });

  it('restore-file posts stdin raw as application/gzip', async () => {
    answer(202, { success: true, name: 'daily-a', state: 'running' });
    expect(await run(['backups', 'restore-file'], { stdin: Readable.from([bytes]) })).toBe(0);
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/api/backups/restore-file', contentType: 'application/gzip' });
    expect(seen[0].raw.equals(bytes)).toBe(true);
    expect(printed()).toEqual({ status: 202, body: { success: true, name: 'daily-a', state: 'running' } });
  });
});
