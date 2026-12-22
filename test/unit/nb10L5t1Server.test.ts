import http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The guild gate covers only the guild paths: with Guild Web-UI disabled, the network app answers 503 under the
// guild subscription routes, and the owner API on the socket app still answers.

const safety = vi.hoisted(() => ({ recordCrash: vi.fn(), isInSafeMode: () => false, getStatus: () => ({}), validateHealth: () => () => undefined }));
vi.mock('child_process', async orig => {
  const actual = await orig<typeof import('child_process')>();
  const { fakeFork } = await import('../helpers/forkMock');
  const fork = vi.fn(() => fakeFork());
  return { ...actual, fork, default: { ...actual, fork } };
});
vi.mock('../../src/utils/updateSafety', () => ({ getSafetyManager: () => safety }));

import { BotManager } from '../../src/webui/botManager';
import { createNetworkApp, createSocketApp } from '../../src/webui/server';
import { MigrationService } from '../../src/bot/internalSetup/utils/dataMigration';
import { isGuildWebUIEnabled } from '../../src/webui/auth/oauthConfig';

const closers: Array<() => Promise<void>> = [];

async function listen(app: http.RequestListener): Promise<string> {
  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  vi.restoreAllMocks();
});

describe('the guild gate with Guild Web-UI disabled', () => {
  it('answers 503 under /guild/api/subscriptions and lets the owner API on the socket app answer', async () => {
    expect(isGuildWebUIEnabled()).toBe(false);
    const manager = new BotManager();
    const migration = new MigrationService(manager);
    const network = await listen(await createNetworkApp(manager, migration));
    const gated = await fetch(`${network}/guild/api/subscriptions/123456789012345678`);
    expect(gated.status).toBe(503);
    const socket = await listen(createSocketApp(manager, migration));
    const status = await fetch(`${socket}/api/bot/status`);
    expect(status.status).toBe(200);
    const body = await status.json();
    expect(body.success).toBe(true);
    expect(body.error).toBeUndefined();
  });
});
