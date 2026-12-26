import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// webui-rework M7 lane B1 on a Postgres bot, over the scripted shared tables (helpers/sharedRows.ts): the credentials
// merge and a key file save write the shared doc through the store path; a stale sha writes nothing. Rows 6 and 10 of
// the sheet run the same on real Postgres (integration/m7b1Keys.pg.test.ts).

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
import { createHash } from 'crypto';
import { dataPath } from '../../src/utils/dataRoot';
import * as dm from '../../src/bot/internalSetup/utils/dataManager';
import { AppStoreManager, StoreWriteError } from '../../src/bot/internalSetup/utils/appStoreManager';
import { _resetRowQueue } from '../../src/bot/internalSetup/utils/sharedStore';
import { setBackendKind } from '../helpers/backendKind';
import { scriptedBackend } from '../helpers/scriptedPg';
import { sharedRows } from '../helpers/sharedRows';

const STORE = dataPath('global', 'appstore');
const CREDS = path.join(STORE, 'credentials', 'mod.json');
const CREDS_KEY = 'global/appstore/credentials/mod.json';
const REPOS = path.join(STORE, 'repos.json');
const REPOS_KEY = 'global/appstore/repos.json';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const none = () => null;

let rows: ReturnType<typeof sharedRows>;
let rig: ReturnType<typeof scriptedBackend>;

beforeEach(() => {
  for (const dir of [STORE, dataPath('appstore-modules')]) fs.rmSync(dir, { recursive: true, force: true });
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  _resetRowQueue();
  setBackendKind('postgres');
  rows = sharedRows();
  rig = scriptedBackend(rows.answer);
  dm.setGuildDataBackend(rig.backend);
});

afterEach(async () => {
  await dm.flushAll().catch(() => undefined);
  dm.setGuildDataBackend(null);
  _resetRowQueue();
  setBackendKind(null);
  await rig.backend.stop();
  vi.restoreAllMocks();
});

async function landedStore(): Promise<AppStoreManager> {
  const m = new AppStoreManager();
  await dm.flushAll();
  return m;
}

const docOf = (key: string) => {
  const row = rows.docs.get(key);
  return row ? JSON.parse(row.body.toString('utf8')) : undefined;
};

describe('the credentials merge on a Postgres bot writes the shared doc', () => {
  it('each PATCH lands in the row and the file copy; removing the last key removes the row', async () => {
    const m = await landedStore();
    await expect(m.patchCredentialsAwaited('mod', { A: '1', B: '2' }, none)).resolves.toEqual({ ok: true, keys: ['A', 'B'] });
    expect(docOf(CREDS_KEY)).toEqual({ A: '1', B: '2' });
    await expect(m.patchCredentialsAwaited('mod', { B: null, C: '3' }, none)).resolves.toEqual({ ok: true, keys: ['A', 'C'] });
    expect(docOf(CREDS_KEY)).toEqual({ A: '1', C: '3' });
    expect(JSON.parse(fs.readFileSync(CREDS, 'utf8'))).toEqual({ A: '1', C: '3' });
    await expect(m.patchCredentialsAwaited('mod', { A: null, C: null }, none)).resolves.toEqual({ ok: true, keys: [] });
    expect(rows.docs.has(CREDS_KEY)).toBe(false);
  });

  it('a merge the check refuses queues nothing', async () => {
    const m = await landedStore();
    const answer = await m.patchCredentialsAwaited('mod', { A: '1' }, () => 'refused by the check');
    expect(answer).toEqual({ ok: false, status: 400, error: 'refused by the check' });
    expect(rows.docs.has(CREDS_KEY)).toBe(false);
  });
});

describe('a key file save on a Postgres bot writes the shared doc', () => {
  it('a credentials file from sha absent, then repos.json from its sha', async () => {
    const m = await landedStore();
    await m.writeKeyFileAwaited(CREDS, { X: '1' }, 'absent');
    expect(docOf(CREDS_KEY)).toEqual({ X: '1' });
    const text = fs.readFileSync(REPOS, 'utf8');
    const list = { repositories: [{ id: 'r9', name: 'Nine', url: 'https://github.com/example/nine', branch: 'main', enabled: true, githubToken: null, lastRefreshed: null }] };
    await m.writeKeyFileAwaited(REPOS, list, sha(text));
    expect(docOf(REPOS_KEY)).toEqual(list);
    expect(m.getRepositories().map(r => r.id)).toEqual(['r9']);
  });

  it('a stale sha is refused with 409 and the row is unchanged', async () => {
    const m = await landedStore();
    await m.writeKeyFileAwaited(CREDS, { X: '1' }, 'absent');
    const error = await m.writeKeyFileAwaited(CREDS, { X: '2' }, 'absent').catch(e => e);
    expect(error).toBeInstanceOf(StoreWriteError);
    expect(error.status).toBe(409);
    expect(docOf(CREDS_KEY)).toEqual({ X: '1' });
  });
});
