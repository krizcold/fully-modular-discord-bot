// oracle.mjs cleanup: every delete that was not acknowledged is listed with its class, status and text, one line per
// distinct answer, before the tally of classes (the last line, which nx3's oracle.sh reads).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import { main, refusalOf } from '../oracle/oracle.mjs';

describe('refusalOf', () => {
  it('names the class, the status and the text the answer holds', () => {
    expect(refusalOf('REFUSED', { status: 503, body: { success: false, error: 'The bot is in\n  maintenance' } })).toBe('REFUSED 503: The bot is in maintenance');
    expect(refusalOf('REFUSED', { status: 409, body: { message: 'held elsewhere' } })).toBe('REFUSED 409: held elsewhere');
    expect(refusalOf('UNKNOWN', { status: 0, body: null, err: 'timed out' })).toBe('UNKNOWN 0: timed out');
    expect(refusalOf('REFUSED', { status: 500, body: null })).toBe('REFUSED 500: no text');
    expect(refusalOf('REFUSED', { status: 500, body: { error: 'x'.repeat(400) } })).toHaveLength('REFUSED 500: '.length + 160);
  });
});

describe('cleanup', () => {
  let dir: string;
  let server: http.Server;
  let url: string;
  let answers: Array<[number, unknown]>;
  let lines: string[];
  let code: typeof process.exitCode;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oracle-cleanup-'));
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        const [status, body] = answers.shift() ?? [500, null];
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      });
    });
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    fs.writeFileSync(path.join(dir, 'c.jsonl'), [
      { t: 'start', run: 'cl1', guild: '123456789012345678', startedAt: '2026-12-01T00:00:00.000Z' },
      ...['k1', 'k2', 'k3', 'k4'].map(key => ({ t: 'send', id: key, key })),
      { t: 'end', endedAt: '2026-12-01T00:01:00.000Z' },
    ].map(e => JSON.stringify(e)).join('\n') + '\n');
    lines = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
    code = process.exitCode;
    process.exitCode = undefined;
  });

  afterEach(async () => {
    process.exitCode = code;
    vi.restoreAllMocks();
    await new Promise(done => server.close(done));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const run = () => main(['cleanup', '--log', path.join(dir, 'c.jsonl'), '--target', url, '--limiter', 'off']);

  it('lists each distinct refusal once with its count, then the tally as the last line, and exits 1', async () => {
    const no = (error: string): [number, unknown] => [503, { success: false, error }];
    answers = [[200, { success: true }], no('first reason'), no('second reason'), no('second reason')];
    await run();
    expect(lines.filter(l => l.startsWith('cleanup: '))).toEqual(['cleanup: 1 x REFUSED 503: first reason', 'cleanup: 2 x REFUSED 503: second reason']);
    expect(lines[lines.length - 1]).toBe('cleanup of 4 docs: {"ACKED":1,"REFUSED":3}');
    expect(process.exitCode).toBe(1);
  });

  it('lists nothing but the tally when every delete is acknowledged', async () => {
    answers = [1, 2, 3, 4].map((): [number, unknown] => [200, { success: true }]);
    await run();
    expect(lines.filter(l => l.startsWith('cleanup: '))).toEqual([]);
    expect(lines[lines.length - 1]).toBe('cleanup of 4 docs: {"ACKED":4}');
    expect(process.exitCode).toBeUndefined();
  });
});
