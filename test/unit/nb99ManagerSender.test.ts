import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB99 test 6: the reports a fake manager on this machine receives from the real sender, on a fake clock.

import { behindNoticeText } from '../../src/bot/internalSetup/utils/dataBackends/mainDatabase';
import { dataPath } from '../../src/utils/dataRoot';
import { detailToSend, startManagerReport } from '../../src/webui/managerReport';

const TOKEN = 'manager-token-1';
let server: http.Server;
let got: Array<{ url?: string; method?: string; token: unknown; body: any }> = [];
let status = 200;
let silent = false;
let report: { state: string; detail?: string };
let exiting = false;
let stop = (): void => undefined;
let warned: string[] = [];

beforeEach(async () => {
  got = [];
  status = 200;
  silent = false;
  exiting = false;
  warned = [];
  report = { state: 'starting' };
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      got.push({ url: req.url, method: req.method, token: req.headers['x-bot-token'], body: JSON.parse(body) });
      if (silent) return;
      res.statusCode = status;
      res.end('{}');
    });
  });
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
  Object.assign(process.env, {
    BOT_MANAGER_INTERNAL_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, BOT_ID: 'b1', BOT_MANAGER_UPDATE_TOKEN: TOKEN,
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
  vi.spyOn(console, 'warn').mockImplementation(line => { warned.push(String(line)); });
});
afterEach(async () => {
  stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const name of ['BOT_MANAGER_INTERNAL_URL', 'BOT_ID', 'BOT_MANAGER_UPDATE_TOKEN', 'DISCORD_TOKEN', 'DATA_BACKEND_URL']) delete process.env[name];
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});

/** Real time for the requests to land, with the fake clock standing. */
async function land(): Promise<void> {
  const { setTimeout: wait } = await import('timers/promises');
  await wait(60);
}
async function pass(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await land();
}
async function begin(): Promise<void> {
  stop = startManagerReport({ managerReport: () => report as any, isExiting: () => exiting });
  await land();
}

describe('the report to the manager', () => {
  it('goes out at the start, on a change, and every 60 s without one', async () => {
    await begin();
    expect(got).toEqual([{ url: '/api/bots/b1/status', method: 'POST', token: TOKEN, body: { state: 'starting' } }]);
    await pass(5_000);
    expect(got).toHaveLength(1);
    report = { state: 'online', detail: 'Left out: poll' };
    await pass(1_000);
    expect(got.at(-1)!.body).toEqual({ state: 'online', detail: 'Left out: poll' });
    await pass(59_000);
    expect(got).toHaveLength(2);
    await pass(1_000);
    expect(got).toHaveLength(3);
    expect(got[2].body).toEqual(got[1].body);
  });

  it('60 looks with an unchanged detail read the credentials once and print no [EnvLoader] line', async () => {
    const printed: string[] = [];
    vi.spyOn(console, 'log').mockImplementation(line => { printed.push(String(line)); });
    fs.writeFileSync(dataPath('.env'), 'NB99_PASSWORD=made-up-value\n');
    try {
      report = { state: 'held', detail: 'Last error: made-up-value' };
      await begin();
      expect(got[0].body.detail).toBe('Last error: ***');
      // Every read of the file sets the variable again.
      delete process.env.NB99_PASSWORD;
      await pass(59_000);
      expect(process.env.NB99_PASSWORD).toBeUndefined();
      await pass(1_000);
      expect(got).toHaveLength(2);
      expect(printed.filter(line => line.includes('[EnvLoader]'))).toEqual([]);
    } finally {
      fs.rmSync(dataPath('.env'));
      delete process.env.NB99_PASSWORD;
    }
  });

  it('goes on after an answer that never came within 5 s, logged once', async () => {
    silent = true;
    await begin();
    report = { state: 'online' };
    await pass(4_900);
    expect(got).toHaveLength(1);
    await pass(1_100);
    expect(got).toHaveLength(2);
    await pass(60_000);
    expect(got).toHaveLength(3);
    expect(warned).toEqual(['[ManagerReport] The manager did not answer the report of the bot\'s state (no answer within 5 s); it is sent again every 60 s']);
  });

  it.each([404, 400])('goes on after a %i, logged once', async code => {
    status = code;
    await begin();
    await pass(60_000);
    await pass(60_000);
    expect(got).toHaveLength(3);
    expect(warned).toEqual([`[ManagerReport] The manager did not take the report of the bot's state (HTTP ${code}); it is sent again every 60 s`]);
  });

  it('sends nothing once the process exits', async () => {
    await begin();
    exiting = true;
    report = { state: 'waiting' };
    await pass(180_000);
    exiting = false;
    await pass(60_000);
    expect(got).toHaveLength(1);
  });

  it.each(['BOT_MANAGER_INTERNAL_URL', 'BOT_ID', 'BOT_MANAGER_UPDATE_TOKEN'])('sends nothing without %s', async name => {
    delete process.env[name];
    await begin();
    await pass(60_000);
    expect(got).toEqual([]);
  });

  it('cuts a 2000 character error line to 500 and keeps what stands first', async () => {
    report = { state: 'held', detail: `it crashed 3 times in 5 minutes. Last error: ${'x'.repeat(2000)}` };
    await begin();
    const { detail } = got[0].body;
    expect(detail).toHaveLength(500);
    expect(detail).toMatch(/^it crashed 3 times in 5 minutes\. Last error: x+\.\.\.$/);
  });

  it.each([
    ['203.0.113.20:5432/bot', 'contabo-01', 'yundera-01'],
    ['db.example-home.net:15432/bot', 'office-server', 'living-room-pc'],
  ])('NB148: the wait behind a notice keeps Keep, what is lost and the way for a live main (%s)', (address, own, other) => {
    const sent = (machine: string) => detailToSend(`it waits for its database: ${behindNoticeText(address, 12, own, { generation: 13, machine, date: '2026-12-26T10:00:00.000Z' })}`);
    expect(sent(other)).toContain(`If ${other} is gone for good, press Keep this machine as the main on this database's Database screen in the Bot Manager; what only ${other} saved stays there. If it holds the main now, rejoin as its copy on this database's machine; elsewhere, join its code or add its address`);
    expect(sent(own)).toContain("To go on with this database, press Keep this machine as the main on this database's Database screen in the Bot Manager; data from generation 13 that it lacks is not brought back.");
  });
});

describe('a secret in a detail', () => {
  it('the token of the bot, a database password and token shapes do not leave the process', async () => {
    process.env.DISCORD_TOKEN = 'plain-secret-value';
    process.env.DATA_BACKEND_URL = 'postgresql://bot:hunter22@db:5432/x';
    const shaped = `${'M'.repeat(24)}.${'G'.repeat(6)}.${'z'.repeat(38)}`;
    report = { state: 'held', detail: `Last error: login plain-secret-value hunter22 postgresql://a:other@h/x ${shaped} ghp_${'a'.repeat(36)} ${TOKEN}` };
    await begin();
    expect(got[0].body.detail).toBe('Last error: login *** *** postgresql://***@h/x *** *** ***');
  });

  it('a secret at the cut is replaced before the cut, and the detail is one line', () => {
    process.env.DISCORD_TOKEN = 'plain-secret-value';
    expect(detailToSend(`${'x'.repeat(490)} plain-secret-value`)).toBe(`${'x'.repeat(490)} ***`);
    expect(detailToSend('a\n\tb\u0000c')).toBe('a b c');
  });
});
