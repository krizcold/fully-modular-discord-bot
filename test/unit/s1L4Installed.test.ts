import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// webui-rework S1 lane 4 (decision 17): the texts that send the operator to `smdb appstore installed` hold only when
// that list says whether this machine loaded each module and, in a terminal too, names each machine where one failed.

const h = vi.hoisted(() => ({ store: {} as Record<string, any> }));

vi.mock('../../src/utils/envLoader', async orig => (await import('../helpers/backendKind')).withBackendKind(await orig<any>()));
vi.mock('../../src/bot/internalSetup/utils/appStoreManager', async orig => {
  const real = await orig<typeof import('../../src/bot/internalSetup/utils/appStoreManager')>();
  return { ...real, getAppStoreManager: () => h.store };
});
vi.mock('../../src/bot/internalSetup/utils/moduleReloader', async orig => {
  const real = await orig<any>();
  const { reloaderMock } = await import('../helpers/nb6FakeLoader');
  return { ...real, ...reloaderMock };
});

import { applyRig } from '../helpers/nb6ApplyRig';
import { createAppStoreRoutes } from '../../src/webui/routes/appstore';
import { dispatch } from '../../src/cli/commands';
import { setBackendKind } from '../helpers/backendKind';
import { storeRecordPath, writeStoreRecord, type ModuleEntry } from '../../src/bot/internalSetup/utils/sharedRecords';

class Exit extends Error {
  constructor(public code: number | undefined) { super(`exit ${code}`); }
}

async function installedRoute(loaded: string[] | null): Promise<any> {
  const botManager: any = { storeDocsFirst: async () => null, listLoadedModules: async () => loaded };
  const router: any = createAppStoreRoutes(botManager);
  const layer = router.stack.find((l: any) => l.route && l.route.path === '/installed' && l.route.methods.get);
  let body: any;
  const res: any = { status: () => res, json: (b: unknown) => { body = b; return res; } };
  await layer.route.stack[0].handle({ params: {}, body: {}, query: {} }, res, () => undefined);
  return body;
}

async function human(body: unknown): Promise<string> {
  let out = '';
  const client: any = { request: async () => ({ status: 200, ok: true, body }) };
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Exit(code); }) as any);
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: any) => { out += String(s); return true; }) as any);
  const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true, writable: true });
  try {
    await dispatch(client, ['appstore', 'installed'], {});
  } catch (e) {
    if (!(e instanceof Exit)) throw e;
  } finally {
    vi.restoreAllMocks();
    if (tty) Object.defineProperty(process.stdout, 'isTTY', tty);
    else delete (process.stdout as any).isTTY;
  }
  return out;
}

beforeEach(() => {
  setBackendKind('file');
  h.store = { getInstalledModules: () => [{ name: 'a', version: '1.0.0' }, { name: 'b', version: '2.0.0' }], filesMissing: () => false };
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => {
  setBackendKind(null);
  vi.restoreAllMocks();
});

describe('GET /api/appstore/installed says whether this machine loaded each module', () => {
  it('a module the bot did not load, held back or failed, is loaded false', async () => {
    const body = await installedRoute(['a']);
    expect(body.modules).toEqual([
      { name: 'a', version: '1.0.0', loaded: true },
      { name: 'b', version: '2.0.0', loaded: false },
    ]);
  });

  it('NB131: a module whose files are missing is marked, the others are not', async () => {
    h.store.filesMissing = (name: string) => name === 'b';
    expect((await installedRoute(['a'])).modules).toEqual([
      { name: 'a', version: '1.0.0', loaded: true },
      { name: 'b', version: '2.0.0', loaded: false, filesMissing: true },
    ]);
  });

  it("NB110: on a Postgres bot an update that waits for this machine's restart is loaded false while the previous version runs", async () => {
    const entry: ModuleEntry = { sha: 's1', stamp: null, files: {}, main: null, built: null, failedSha: null, retryAt: null };
    setBackendKind('postgres');
    try {
      writeStoreRecord({ docs: {}, modules: { a: entry, b: { ...entry, waiting: { sha: 's2', processId: 'p' } } } });
      expect((await installedRoute(['a', 'b'])).modules.map((m: any) => m.loaded)).toEqual([true, false]);
      expect((await installedRoute(null)).modules.map((m: any) => m.loaded)).toEqual([null, null]);
      writeStoreRecord({ docs: {}, modules: { a: { ...entry, failedSha: 's2' }, b: { ...entry, sha: 's2', waiting: { sha: 's2', processId: 'p' } } } });
      expect((await installedRoute(['a', 'b'])).modules.map((m: any) => m.loaded)).toEqual([true, true]);
    } finally {
      fs.rmSync(storeRecordPath(), { force: true });
    }
  });

  it('NB110: a mark for another version than the row, which is the one that runs, reads loaded true after the pass', async () => {
    const rig = applyRig();
    await rig.setup();
    try {
      const sha = await rig.inPlace('b', { 'module.json': '{"name":"b"}', 'index.js': 'exports.v = 2;\n' }, '2.0.0');
      writeStoreRecord({ docs: {}, modules: { b: { ...rig.entry('b')!, waiting: { sha: 's3', processId: 'p' } } } });
      expect((await installedRoute(['a', 'b'])).modules.map((m: any) => m.loaded)).toEqual([true, false]);
      await rig.pass();
      expect(rig.entry('b')).toMatchObject({ sha });
      expect((await installedRoute(['a', 'b'])).modules.map((m: any) => m.loaded)).toEqual([true, true]);
    } finally {
      await rig.teardown();
      fs.rmSync(storeRecordPath(), { force: true });
    }
  });

  it('NB110: on a Postgres bot a store record that cannot be read leaves loaded as the bot answers', async () => {
    writeStoreRecord({ docs: {}, modules: {} });
    fs.writeFileSync(storeRecordPath(), '{ not json');
    setBackendKind('postgres');
    try {
      expect((await installedRoute(['a'])).modules.map((m: any) => m.loaded)).toEqual([true, false]);
    } finally {
      fs.rmSync(storeRecordPath(), { force: true });
    }
  });

  it('a bot that does not answer gives loaded null', async () => {
    const body = await installedRoute(null);
    expect(body.modules.map((m: any) => m.loaded)).toEqual([null, null]);
  });
});

describe('smdb appstore installed in a terminal names the failures', () => {
  it('prints each machine where a module failed to load after the table', async () => {
    const out = await human({
      success: true,
      modules: [{ name: 'a', version: '1.0.0', loaded: false }, { name: 'b', version: '2.0.0', loaded: null }],
      moduleFailures: [
        { module: 'a', version: '1.0.0', machine: 'BRAVO', error: 'boom' },
        { module: 'a', version: '1.0.0', machine: 'CHARLIE', error: '' },
      ],
    });
    expect(out.split('\n')).toEqual([
      'name  version  loaded',
      'a     1.0.0    false',
      "b     2.0.0    can't confirm",
      'a 1.0.0 failed to load on BRAVO: boom',
      'a 1.0.0 failed to load on CHARLIE',
      '',
    ]);
  });

  it('NB110: names a machine where a version waits for the restart without saying it failed', async () => {
    const out = await human({
      success: true,
      modules: [{ name: 'a', version: '1.0.0', loaded: false }],
      moduleFailures: [{ module: 'a', version: '1.0.0', machine: 'BRAVO', error: 'Needs the X gateway intent', waiting: true }],
    });
    expect(out.split('\n')[2]).toBe('a 1.0.0 is not loaded on BRAVO yet: Needs the X gateway intent');
  });

  it('says it cannot read the failures when the database did not answer', async () => {
    const out = await human({ success: true, modules: [], moduleFailuresUnread: 'connect ECONNREFUSED' });
    expect(out).toBe("(none)\nCan't read which machines failed to load a module (connect ECONNREFUSED).\n");
  });
});
