import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// webui-rework S1 lane 4 (decision 17): the texts that send the operator to `smdb appstore installed` hold only when
// that list says whether this machine loaded each module and, in a terminal too, names each machine where one failed.

const h = vi.hoisted(() => ({ store: {} as Record<string, any> }));

vi.mock('../../src/utils/envLoader', async orig => (await import('../helpers/backendKind')).withBackendKind(await orig<any>()));
vi.mock('../../src/bot/internalSetup/utils/appStoreManager', async orig => {
  const real = await orig<typeof import('../../src/bot/internalSetup/utils/appStoreManager')>();
  return { ...real, getAppStoreManager: () => h.store };
});

import { createAppStoreRoutes } from '../../src/webui/routes/appstore';
import { dispatch } from '../../src/cli/commands';
import { setBackendKind } from '../helpers/backendKind';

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
  h.store = { getInstalledModules: () => [{ name: 'a', version: '1.0.0' }, { name: 'b', version: '2.0.0' }] };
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

  it('says it cannot read the failures when the database did not answer', async () => {
    const out = await human({ success: true, modules: [], moduleFailuresUnread: 'connect ECONNREFUSED' });
    expect(out).toBe("(none)\nCan't read which machines failed to load a module (connect ECONNREFUSED).\n");
  });
});
