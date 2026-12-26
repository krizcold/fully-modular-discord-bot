import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// webui-rework M7 lane B1, rows 6 and 10 [pg]: on a Postgres bot the credentials PATCH and a key file PUT, through the
// real routes, change the row in smdb_data.shared_docs, and another connection to the database reads the new keys.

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
import { dataPath } from '../../src/utils/dataRoot';
import { createAppStoreRoutes } from '../../src/webui/routes/appstore';
import { createKeyFileRoutes } from '../../src/webui/routes/keyfiles';
import { setBackendKind } from '../helpers/backendKind';
import { startClaimRig, type ClaimRig } from '../helpers/pgClaimRig';

const CREDS_KEY = 'global/appstore/credentials/pgmod.json';
const REPOS_KEY = 'global/appstore/repos.json';
const bot: any = { storeDocsFirst: async () => null, migrationRunning: () => null, isRunning: () => false };

let rig: ClaimRig;

beforeAll(async () => {
  rig = await startClaimRig();
}, 180_000);

afterAll(async () => {
  await rig?.stop();
});

beforeEach(async () => {
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  _resetRowQueue();
  setBackendKind('postgres');
  dm.setGuildDataBackend(rig.backend);
  fs.rmSync(dataPath('global', 'appstore'), { recursive: true, force: true });
  for (const table of ['shared_docs', 'shared_ops']) await rig.direct.query(`DELETE FROM smdb_data.${table}`);
});

afterEach(async () => {
  await dm.flushAll().catch(() => undefined);
  dm.setGuildDataBackend(null);
  _resetRowQueue();
  setBackendKind(null);
  vi.restoreAllMocks();
});

async function call(router: any, method: string, routePath: string, req: { params?: Record<string, string>; body?: unknown; query?: Record<string, unknown> }) {
  const layer = router.stack.find((l: any) => l.route && l.route.path === routePath && l.route.methods[method]);
  if (!layer) throw new Error(`no route ${method} ${routePath}`);
  const sent: Array<{ status: number; body: any }> = [];
  let code = 200;
  const res: any = {
    status(c: number) { code = c; return res; },
    json(b: unknown) { sent.push({ status: code, body: b }); return res; },
  };
  await layer.route.stack[0].handle({ params: req.params ?? {}, body: req.body ?? {}, query: req.query ?? {} }, res, () => undefined);
  expect(sent).toHaveLength(1);
  return sent[0];
}

/** The doc as another connection to the database reads it. */
async function rowBody(key: string): Promise<unknown> {
  const rows = (await rig.direct.query('SELECT body FROM smdb_data.shared_docs WHERE key = $1', [key])).rows;
  return rows.length === 0 ? undefined : JSON.parse(Buffer.from(rows[0].body).toString('utf8'));
}

describe('row 6: the credentials PATCH on a Postgres bot', () => {
  it('changes the row in shared_docs, and another connection reads the new keys', async () => {
    const router = createAppStoreRoutes(bot);
    const first = await call(router, 'patch', '/credentials/:name', { params: { name: 'pgmod' }, body: { credentials: { A: 'made-up-1', B: 'made-up-2' } } });
    expect(first.status).toBe(200);
    expect(await rowBody(CREDS_KEY)).toEqual({ A: 'made-up-1', B: 'made-up-2' });
    const second = await call(router, 'patch', '/credentials/:name', { params: { name: 'pgmod' }, body: { credentials: { B: null, C: 'made-up-3' } } });
    expect(second).toEqual({ status: 200, body: { success: true, module: 'pgmod', keys: ['A', 'C'], message: 'The keys of pgmod were saved.' } });
    expect(await rowBody(CREDS_KEY)).toEqual({ A: 'made-up-1', C: 'made-up-3' });
    expect(JSON.parse(fs.readFileSync(dataPath('global', 'appstore', 'credentials', 'pgmod.json'), 'utf8'))).toEqual({ A: 'made-up-1', C: 'made-up-3' });
  });
});

describe('row 10: a key file PUT on a Postgres bot', () => {
  it('writes the shared doc of repos.json from the sha it was opened with', async () => {
    const appstore = createAppStoreRoutes(bot);
    const keys = createKeyFileRoutes(bot);
    expect((await call(appstore, 'get', '/repos', {})).status).toBe(200);
    await dm.flushAll();
    const opened = await call(keys, 'get', '/file', { query: { path: REPOS_KEY } });
    expect(opened.status).toBe(200);
    const list = { repositories: [{ id: 'pg1', name: 'Edited', url: 'https://github.com/example/pg', branch: 'main', enabled: true, githubToken: null, lastRefreshed: null }] };
    const saved = await call(keys, 'put', '/file', { body: { path: REPOS_KEY, text: JSON.stringify(list), sha: opened.body.sha } });
    expect(saved.status).toBe(200);
    expect(await rowBody(REPOS_KEY)).toEqual(list);
    const stale = await call(keys, 'put', '/file', { body: { path: REPOS_KEY, text: JSON.stringify({ repositories: [] }), sha: opened.body.sha } });
    expect(stale.status).toBe(409);
    expect(await rowBody(REPOS_KEY)).toEqual(list);
  });

  it('writes the shared doc of a credentials file', async () => {
    const keys = createKeyFileRoutes(bot);
    const saved = await call(keys, 'put', '/file', { body: { path: CREDS_KEY, text: '{"K":"made-up"}', sha: 'absent' } });
    expect(saved.status).toBe(200);
    expect(await rowBody(CREDS_KEY)).toEqual({ K: 'made-up' });
  });
});
