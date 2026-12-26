import http from 'http';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// S1 test 20 [pg] (webui-rework/S1.md decisions 2 and 6): on a Postgres bot, the operator routes for keys answer
// through the socket app on a real socket, and each writes its doc in smdb_data.shared_docs: the provider keys PUT the
// credentials doc, a module's keys PATCH (M7 lane B1 made it a PATCH) the module's shared doc. Setup as
// integration/m7b1Keys.pg.test.ts. The values are made up and compared, never printed.

const registry = vi.hoisted(() => {
  const stripe = {
    id: 'stripe',
    getCredentialFields: () => [{ key: 'STRIPE_SECRET_KEY', label: 'STRIPE_SECRET_KEY', type: 'secret' }],
    isConfigured: () => true,
  };
  return { get: (id: string) => (id === 'stripe' ? stripe : undefined), on: () => undefined, off: () => undefined, list: () => [stripe], listAll: () => [stripe] };
});
vi.mock('../../src/bot/internalSetup/utils/payment/paymentRegistry', async orig => ({ ...(await orig<any>()), getPaymentRegistry: () => registry }));

vi.mock('child_process', async orig => {
  const real = await orig<any>();
  const execSync = (cmd: string) => {
    throw new Error(`unexpected command in test: ${cmd.split(' ').slice(0, 2).join(' ')}`);
  };
  const { asExecFile, asSpawn } = await import('../helpers/gitMock');
  const execFileSync = asExecFile(execSync);
  const spawn = asSpawn(execSync, real.spawn);
  return { ...real, execFileSync, spawn, default: { ...real, execFileSync, spawn } };
});

vi.mock('../../src/utils/autoSnapshot', () => ({ takeAutoSnapshot: () => undefined }));

vi.mock('../../src/bot/internalSetup/utils/pathHelpers', async orig => {
  const real = await orig<any>();
  const root = process.env.DATA_DIR as string;
  return {
    ...real,
    getModulesDir: () => path.join(root, 'runtime-modules'),
    getSourceModulesDir: () => path.join(root, 'appstore-modules'),
    getBuildModulesDir: () => path.join(root, 'build-modules'),
    getModulesDevDir: () => path.join(root, 'modulesDev'),
  };
});

import fs from 'fs';
import * as dm from '../../src/bot/internalSetup/utils/dataManager';
import { _resetRowQueue } from '../../src/bot/internalSetup/utils/sharedStore';
import { applySharedOp } from '../../src/bot/internalSetup/utils/sharedOps';
import { MigrationService } from '../../src/bot/internalSetup/utils/dataMigration';
import { dataPath } from '../../src/utils/dataRoot';
import { loadCredentials } from '../../src/utils/envLoader';
import { createSocketApp } from '../../src/webui/server';
import { setBackendKind } from '../helpers/backendKind';
import { startClaimRig, type ClaimRig } from '../helpers/pgClaimRig';
import { testSocketPath } from '../helpers/testSocket';

const CREDS_KEY = 'global/appstore/credentials/pgmod.json';
const PROVIDER_KEY = 'global/payment-providers/credentials.json';
const ENV = dataPath('.env');
const SOCK = testSocketPath('s1p20');
const bot: any = {
  storeDocsFirst: async () => null,
  migrationRunning: () => null,
  isRunning: () => false,
  postAccessLog: () => undefined,
  getStatus: () => ({ running: false }),
  runSharedOp: (op: string, args: unknown) => applySharedOp({ op, args } as any),
};

let rig: ClaimRig;
let server: http.Server;

function overSocket(method: string, url: string, body: unknown): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request({ socketPath: SOCK, method, path: url, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        let json: any = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ status: res.statusCode || 0, json });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

beforeAll(async () => {
  rig = await startClaimRig();
  server = http.createServer(createSocketApp(bot, new MigrationService(bot)));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(SOCK, () => resolve());
  });
}, 180_000);

afterAll(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
  }
  await rig?.stop();
});

beforeEach(async () => {
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  _resetRowQueue();
  setBackendKind('postgres');
  dm.setGuildDataBackend(rig.backend);
  fs.rmSync(dataPath('global', 'appstore'), { recursive: true, force: true });
  fs.rmSync(dataPath('global', 'payment-providers'), { recursive: true, force: true });
  fs.writeFileSync(ENV, '');
  delete process.env.STRIPE_SECRET_KEY;
  loadCredentials();
  for (const table of ['shared_docs', 'shared_ops']) await rig.direct.query(`DELETE FROM smdb_data.${table}`);
});

afterEach(async () => {
  await dm.flushAll().catch(() => undefined);
  dm.setGuildDataBackend(null);
  _resetRowQueue();
  setBackendKind(null);
  fs.rmSync(ENV, { force: true });
  delete process.env.STRIPE_SECRET_KEY;
  vi.restoreAllMocks();
});

/** The doc as another connection to the database reads it. */
async function rowBody(key: string): Promise<unknown> {
  const rows = (await rig.direct.query('SELECT body FROM smdb_data.shared_docs WHERE key = $1', [key])).rows;
  return rows.length === 0 ? undefined : JSON.parse(Buffer.from(rows[0].body).toString('utf8'));
}

describe('S1 test 20: the key routes through the socket app on a Postgres bot', () => {
  it('PUT /api/appstore/premium/providers/stripe/credentials writes the credentials doc and leaves /data/.env without the key', async () => {
    const out = await overSocket('PUT', '/api/appstore/premium/providers/stripe/credentials', { values: { STRIPE_SECRET_KEY: 'sk_made_up_s1p20' } });
    expect(out.status).toBe(200);
    expect(out.json.success).toBe(true);
    expect(await rowBody(PROVIDER_KEY)).toEqual({ stripe: { STRIPE_SECRET_KEY: 'sk_made_up_s1p20' } });
    expect(fs.readFileSync(ENV, 'utf8')).not.toContain('sk_made_up_s1p20');
  });

  it("PATCH /api/appstore/credentials/pgmod writes the module's shared doc", async () => {
    const out = await overSocket('PATCH', '/api/appstore/credentials/pgmod', { credentials: { A: 'made-up-1' } });
    expect(out).toEqual({ status: 200, json: { success: true, module: 'pgmod', keys: ['A'], message: 'The keys of pgmod were saved.' } });
    expect(await rowBody(CREDS_KEY)).toEqual({ A: 'made-up-1' });
  });
});
