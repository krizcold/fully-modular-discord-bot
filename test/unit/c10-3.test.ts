import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSetupRoutes } from '@webui/routes/setup';

describe('setup route credential writes (R44-J3)', () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    fs.rmSync(path.join(process.env.DATA_DIR!, '.env'), { force: true });
  });

  async function call(method: 'GET' | 'POST', url: string, body?: unknown, routes = createSetupRoutes) {
    const app = express();
    app.use(express.json());
    app.use('/api/setup', routes());
    const server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}${url}`, {
        method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
      });
      return await res.json() as any;
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  }

  it('a credentials save keeps every env file key it was not sent', async () => {
    fs.writeFileSync(path.join(process.env.DATA_DIR!, '.env'),
      ['GUILD_ID=123456789012345678', 'DATA_BACKEND_URL=postgresql://fake:fake@local:5432/db', 'SOME_OTHER_KEY=kept', ''].join(String.fromCharCode(10)));
    const body = await call('POST', '/api/setup/credentials', { MAIN_GUILD_ID: '223456789012345678' });
    expect(body.success).toBe(true);
    const file = fs.readFileSync(path.join(process.env.DATA_DIR!, '.env'), 'utf-8');
    for (const line of ['MAIN_GUILD_ID=223456789012345678', 'GUILD_ID=123456789012345678', 'DATA_BACKEND_URL=postgresql://fake:fake@local:5432/db', 'SOME_OTHER_KEY=kept']) {
      expect(file.split(String.fromCharCode(10))).toContain(line);
    }
  });

  it('a save never copies a container-pinned value into the env file', async () => {
    process.env.CLIENT_ID = '323456789012345678';
    fs.writeFileSync(path.join(process.env.DATA_DIR!, '.env'), ['SOME_OTHER_KEY=kept', ''].join(String.fromCharCode(10)));
    const body = await call('POST', '/api/setup/credentials', { MAIN_GUILD_ID: '223456789012345678' });
    expect(body.success).toBe(true);
    const file = fs.readFileSync(path.join(process.env.DATA_DIR!, '.env'), 'utf-8');
    expect(file).not.toContain('CLIENT_ID');
    expect(file.split(String.fromCharCode(10))).toContain('SOME_OTHER_KEY=kept');
    expect(file.split(String.fromCharCode(10))).toContain('MAIN_GUILD_ID=223456789012345678');
  });

  it('a changed key the container env sets is named in the answer', async () => {
    process.env.SESSION_SECRET = 'fake-pinned-secret-0000000000';
    fs.writeFileSync(path.join(process.env.DATA_DIR!, '.env'), ['SOME_OTHER_KEY=kept', ''].join(String.fromCharCode(10)));
    // A fresh env loader: an earlier row's file-seeded keys would otherwise be unset as cleared.
    vi.resetModules();
    const fresh = (await import('@webui/routes/setup')).createSetupRoutes;
    const body = await call('POST', '/api/setup/credentials', { SESSION_SECRET: 'fake-new-secret-00000000000000' }, fresh);
    expect(body.success).toBe(true);
    expect(body.containerSet).toEqual([
      { field: 'SESSION_SECRET', message: 'SESSION_SECRET is set by the container environment, so it keeps its value' },
    ]);
    expect(JSON.stringify(body)).not.toContain('fake-pinned-secret');
    const file = fs.readFileSync(path.join(process.env.DATA_DIR!, '.env'), 'utf-8');
    expect(file.split(String.fromCharCode(10))).toContain('SOME_OTHER_KEY=kept');
  });
});

describe('container-set keys in the answer, fresh env loader', () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    fs.rmSync(path.join(process.env.DATA_DIR!, '.env'), { force: true });
  });
  async function post(body: unknown) {
    vi.resetModules();
    const { createSetupRoutes: fresh } = await import('@webui/routes/setup');
    const app = express();
    app.use(express.json());
    app.use('/api/setup', fresh());
    const server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/api/setup/credentials`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return await res.json() as any;
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  }

  it('names a pinned key even when an older save copied the same value into the file', async () => {
    process.env.MAIN_GUILD_ID = '323456789012345678';
    fs.writeFileSync(path.join(process.env.DATA_DIR!, '.env'), ['MAIN_GUILD_ID=323456789012345678', ''].join(String.fromCharCode(10)));
    const body = await post({ MAIN_GUILD_ID: '423456789012345678' });
    expect(body.containerSet).toEqual([{ field: 'MAIN_GUILD_ID', message: 'MAIN_GUILD_ID is set by the container environment, so it keeps 323456789012345678' }]);
  });

  it('a pinned session secret changed beside another field claims no session logout and leaves the changes', async () => {
    process.env.SESSION_SECRET = 'fake-pinned-session-secret-0000';
    const body = await post({ SESSION_SECRET: 'fake-new-session-secret-000000', MAIN_GUILD_ID: '223456789012345678' });
    expect(body.success).toBe(true);
    expect(body.reload.sessionSecretChanged).toBe(false);
    expect(body.reload.changes.map((c: any) => c.field)).not.toContain('SESSION_SECRET');
    expect(body.containerSet.map((c: any) => c.field)).toEqual(['SESSION_SECRET']);
  });

  it('a pinned OAuth key claims no OAuth reconfigure', async () => {
    process.env.DISCORD_CLIENT_ID = '423456789012345678';
    const body = await post({ DISCORD_CLIENT_ID: '523456789012345678', MAIN_GUILD_ID: '223456789012345678' });
    expect(body.success).toBe(true);
    expect(body.reload.oauthReconfigured).toBe(false);
  });

  it('masks the IDs in a container-set message', async () => {
    process.env.CLIENT_ID = '623456789012345678';
    process.env.GUILD_ID = '723456789012345678';
    const body = await post({ CLIENT_ID: '823456789012345678', GUILD_ID: '923456789012345678' });
    expect(body.success).toBe(true);
    expect(body.containerSet.map((c: any) => c.message).sort()).toEqual([
      'CLIENT_ID is set by the container environment, so it keeps its value',
      'GUILD_ID is set by the container environment, so it keeps its value',
    ]);
  });
});

