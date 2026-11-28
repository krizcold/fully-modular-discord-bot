import fs from 'fs';
import http from 'http';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// S1 test 18 (webui-rework/S1.md decision 13), a pin: the files that hold keys stay out of the config and data routes
// on the socket app, and out of the Global Data Browser's list. The values are made up and never printed.

import { createSocketApp } from '../../src/webui/server';
import { MigrationService } from '../../src/bot/internalSetup/utils/dataMigration';
import { discoverGlobalDataFiles } from '../../src/bot/internalSetup/utils/configDiscovery';
import { dataPath } from '../../src/utils/dataRoot';
import { setBackendKind } from '../helpers/backendKind';
import { freshJsonBot } from '../helpers/migrationRig';
import { testSocketPath } from '../helpers/testSocket';

const MODULE_SECRET = 'made-up-module-key-s1p18';
const PROVIDER_SECRET = 'made-up-provider-key-s1p18';
const manager: any = { migrationRunning: () => null, postAccessLog: () => undefined, getStatus: () => ({ running: false }), isRunning: () => false };
const SOCK = testSocketPath('s1p18');
let server: http.Server;

function overSocket(method: string, url: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: SOCK, method, path: url }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode || 0, text }));
    });
    req.on('error', reject);
    req.end();
  });
}

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  freshJsonBot();
  setBackendKind('file');
  const write = (file: string, body: unknown) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(body));
  };
  write(dataPath('global', 'appstore', 'credentials', 'x.json'), { API_KEY: MODULE_SECRET });
  write(dataPath('global', 'payment-providers', 'credentials.json'), { STRIPE_SECRET_KEY: PROVIDER_SECRET });
  write(dataPath('global', 'mod', 'plain.json'), { v: 1 });
  server = http.createServer(createSocketApp(manager, new MigrationService(manager)));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(SOCK, () => resolve());
  });
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(done => server.close(() => done()));
  setBackendKind(null);
  vi.restoreAllMocks();
});

describe('S1 test 18: files that hold keys are out of the config routes', () => {
  it.each([
    ['a module\'s keys', 'appstore/x.json', MODULE_SECRET],
    ['the provider keys', 'payment-providers/credentials.json', PROVIDER_SECRET],
  ])('GET /api/config/data/get of %s is refused on the socket app and answers no value', async (_name, file, secret) => {
    const out = await overSocket('GET', `/api/config/data/get?file=${encodeURIComponent(file)}`);
    expect(out.status).toBeGreaterThanOrEqual(400);
    expect(out.text).not.toContain(secret);
  });

  it('a plain data file beside them is served, so the refusal is the path and not the route', async () => {
    const out = await overSocket('GET', `/api/config/data/get?file=${encodeURIComponent('mod/plain.json')}`);
    expect(out.status).toBe(200);
  });

  it('the Global Data Browser lists neither folder, and the config list names neither', async () => {
    const listed = discoverGlobalDataFiles();
    expect(listed.some(f => f.moduleName === 'mod')).toBe(true);
    expect(listed.filter(f => /^(appstore|payment-providers)$/.test(f.moduleName ?? '') || /appstore|payment-providers/.test(f.path))).toEqual([]);
    const out = await overSocket('GET', '/api/config/list');
    expect(out.status).toBe(200);
    expect(out.text).not.toMatch(/appstore[\\/]+credentials|payment-providers/);
    expect(out.text).not.toContain(MODULE_SECRET);
    expect(out.text).not.toContain(PROVIDER_SECRET);
  });
});
