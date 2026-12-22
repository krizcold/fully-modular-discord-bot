import http from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeManager, NOT_FOUND, updateStatus, type FakeManager } from '../helpers/fakeManager';
import { ROUTE_ROWS } from '../../src/webui/middleware/accessTable';

// NB100: the trigger route names the three answers and starts the web process's follow; GET /progress reads the
// manager at each call, so a web process that started after the swap answers with the finished update.

let manager: FakeManager;
let server: http.Server | null = null;
let base = '';
let updater: typeof import('../../src/updater');

/** A web process: its own copy of the updater and the router. */
async function webProcess(): Promise<void> {
  if (server) server.close();
  vi.resetModules();
  updater = await import('@/updater');
  const { createUpdateRouter } = await import('@webui/routes/update');
  const app = express();
  app.use('/api/update', createUpdateRouter({} as never));
  server = http.createServer(app);
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/update`;
}
const trigger = async () => (await fetch(`${base}/trigger`, { method: 'POST' })).json();
const progress = async (query = '') => (await fetch(`${base}/progress${query}`)).json();

beforeEach(async () => {
  vi.stubEnv('BOT_ID', 'b1');
  vi.stubEnv('BOT_MANAGER_UPDATE_TOKEN', 't1');
  vi.stubEnv('BOT_MANAGER_INTERNAL_URL', 'http://manager.test:8080');
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  await webProcess();
  manager = fakeManager();
});
afterEach(() => {
  server?.close();
  server = null;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('POST /api/update/trigger', () => {
  it('accepted: answers the id and the moment, and this process follows the update', async () => {
    manager.answers['request-update'] = { status: 200, body: { success: true, updateId: 'u1' } };
    expect(await trigger()).toEqual({ success: true, outcome: 'accepted', updateId: 'u1', since: expect.any(Number), message: 'Bot Manager accepted the update.' });
    expect(updater.getUpdateStatus().inProgress).toBe(true);
  });

  it('refused: carries the reason and follows nothing', async () => {
    manager.answers['request-update'] = { status: 409, body: { success: false, error: 'This instance has no source' } };
    expect(await trigger()).toEqual({ success: false, outcome: 'refused', error: 'The update did not start: This instance has no source' });
    expect(updater.getUpdateStatus().inProgress).toBe(false);
  });

  it("unknown: says can't confirm and follows", async () => {
    manager.answers['request-update'] = 'down';
    expect(await trigger()).toEqual({ success: false, outcome: 'unknown', since: expect.any(Number), error: "Can't confirm whether the update started: the manager did not answer." });
    expect(updater.getUpdateStatus().inProgress).toBe(true);
  });
});

describe('GET /api/update/progress', () => {
  it('has its row in the access table, for devs as the other update routes', () => {
    expect(ROUTE_ROWS).toContainEqual(expect.objectContaining({ method: 'GET', path: '/api/update/progress', who: 'dev' }));
  });

  it('reads the manager at each call', async () => {
    manager.answers['update-status'] = updateStatus({ id: 'u1', phase: 'building', startedAt: '2026-12-22T10:00:00.000Z' });
    expect(await progress('?id=u1')).toEqual({ success: true, state: 'running', phase: 'building', text: 'Building the new version. The bot stays online meanwhile.' });
    manager.answers['update-status'] = updateStatus(null, { id: 'u1', result: 'failed', text: 'The update to 3f2b8c1 failed while it was built.' });
    expect(await progress('?id=u1')).toEqual({ success: true, state: 'ended', result: 'failed', text: 'The update to 3f2b8c1 failed while it was built.' });
    expect(manager.requests).toEqual(['GET update-status', 'GET update-status']);
  });

  it('the web process that starts after the swap answers with the finished update', async () => {
    manager.answers = {
      'request-update': { status: 200, body: { success: true, updateId: 'u1' } },
      'update-status': updateStatus(null, { id: 'u1', result: 'updated', startedAt: '2026-12-22T10:00:00.000Z', text: 'Updated to 3f2b8c1. Left out: poll.' }),
    };
    await trigger();
    await webProcess();
    expect(await progress('?id=u1')).toMatchObject({ state: 'ended', result: 'updated', text: 'Updated to 3f2b8c1. Left out: poll.' });
  });

  it('judges an update without an id by the moment of the press', async () => {
    const since = Date.parse('2026-12-22T10:00:00.000Z');
    const last = (startedAt: string) => updateStatus(null, { id: 'x', result: 'updated', startedAt, text: 'Updated to 3f2b8c1.' });
    manager.answers['update-status'] = last('2026-12-22T10:00:00.000Z');
    expect(await progress(`?since=${since}`)).toMatchObject({ state: 'ended' });
    manager.answers['update-status'] = last('2026-12-22T09:59:59.999Z');
    expect(await progress(`?since=${since}`)).toMatchObject({ state: 'cant-confirm' });
  });

  it('judges an update whose request got no answer by the time passed since the press', async () => {
    const last = (beforeNow: number) => updateStatus(null, { id: 'x', result: 'updated', startedAt: new Date(Date.now() - beforeNow).toISOString(), text: 'Updated to 3f2b8c1.' });
    for (const beforeNow of [59_000, 63_000]) {
      manager.answers['update-status'] = last(beforeNow);
      expect(await progress('?ago=60000')).toMatchObject({ state: 'ended' });
    }
    for (const beforeNow of [67_000, 120_000]) {
      manager.answers['update-status'] = last(beforeNow);
      expect(await progress('?ago=60000')).toMatchObject({ state: 'cant-confirm' });
    }
  });

  it.each(['', '-1', 'abc', '1&ago=2'])('refuses ago=%s with 400 and asks the manager nothing', async ago => {
    const answer = await fetch(`${base}/progress?ago=${ago}`);
    expect(answer.status).toBe(400);
    expect(await answer.json()).toEqual({ success: false, error: 'ago must be the milliseconds since the update was requested' });
    expect(manager.requests).toEqual([]);
  });

  it('tells a manager without update-status and one that does not answer apart', async () => {
    manager.answers['update-status'] = NOT_FOUND;
    expect(await progress('?id=u1')).toMatchObject({ state: 'cant-confirm', text: "Can't confirm how the update ended: this manager does not report how an update ends." });
    manager.answers['update-status'] = 'down';
    expect(await progress('?id=u1')).toMatchObject({ state: 'no-answer' });
  });
});
