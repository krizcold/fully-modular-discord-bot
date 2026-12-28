import http from 'http';
import type { AddressInfo } from 'net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Each exit of the web UI process names the writes a deposition lost right before it exits: the two control.ts
// routes, and src/webui/index.ts's signal handler on its server-closed exit and on its forced exit. The writes are a
// stand-in whose naming records itself.

const ctl = vi.hoisted(() => ({ order: [] as string[], sigterm: [] as Array<(...a: any[]) => unknown>, forced: null as null | (() => void), held: [] as Array<() => void> }));
const safety = vi.hoisted(() => ({ recordCrash: () => undefined, isInSafeMode: () => false, getStatus: () => ({}), validateHealth: () => () => undefined }));
vi.mock('child_process', async orig => {
  const actual = await orig<typeof import('child_process')>();
  const fork = () => { throw new Error('this test forks no bot process'); };
  return { ...actual, fork, default: { ...actual, fork } };
});
vi.mock('../../src/utils/updateSafety', () => ({ getSafetyManager: () => safety }));
vi.mock('../../src/utils/envLoader', async orig => ({ ...(await orig<any>()), ensureDurableSessionSecret: () => undefined }));
vi.mock('../../src/webui/server', () => {
  const answer404 = (req: any, res: any) => {
    if (req.url === '/held') return void ctl.held.push(() => res.end());
    res.statusCode = 404;
    res.end();
  };
  return { createNetworkApp: async () => answer404, createSocketApp: () => answer404, createOwnerApi: () => answer404, createDevApp: () => ({ app: answer404, upgrade: () => undefined }) };
});
vi.mock('../../src/webui/auth/devSite', async orig => ({ ...(await orig<any>()), DEV_SITE_PORT: 0 }));
vi.mock('../../src/webui/auth/sessionManager', async orig => ({ ...(await orig<any>()), stopSessionStore: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/dataManager', async orig => ({
  ...(await orig<any>()),
  drainForExit: async () => { ctl.order.push('flushBeforeExit'); return { left: [] }; },
}));

import { BotManager } from '../../src/webui/botManager';
import { createControlRoutes } from '../../src/webui/routes/control';
import { startWebUI } from '../../src/webui';
import { useDeposedWrites } from '../../src/bot/internalSetup/utils/dataManager';
import { call, startApp } from '../helpers/configRig';
import { freshWriterLock } from '../helpers/nb10Rig';
import { testSocketPath } from '../helpers/testSocket';
import { VALUES } from '../helpers/s5DevSite';

const port = process.env.WEBUI_PORT;
const exitOf = (code: number) => ctl.order.slice(0, ctl.order.indexOf(`exit ${code}`) + 1).slice(-2);

beforeAll(() => {
  process.env.WEBUI_PORT = '0';
  process.env.SMDB_SOCKET = testSocketPath('nb32');
});

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  ctl.order.length = 0;
  ctl.sigterm = [];
  ctl.forced = null;
  ctl.held = [];
  freshWriterLock('webui');
  useDeposedWrites({ answered: async () => undefined, nameLeft: () => { ctl.order.push('named'); } });
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { ctl.order.push(`exit ${code ?? 0}`); }) as typeof process.exit);
  const realOn = process.on.bind(process);
  vi.spyOn(process, 'on').mockImplementation(((event: string, handler: (...a: any[]) => unknown) => {
    if (event === 'SIGTERM') ctl.sigterm.push(handler);
    if (event === 'SIGTERM' || event === 'SIGINT') return process;
    return realOn(event as any, handler);
  }) as typeof process.on);
  const realTimeout = global.setTimeout;
  vi.spyOn(global, 'setTimeout').mockImplementation(((fn: (...a: any[]) => void, ms?: number, ...rest: any[]) => {
    if (ms === 10000 && String(fn).includes('Forced shutdown')) {
      ctl.forced = () => fn(...rest);
      return realTimeout(() => undefined, 0);
    }
    return realTimeout(fn, ms, ...rest);
  }) as typeof setTimeout);
});

afterEach(() => {
  useDeposedWrites(null);
  vi.restoreAllMocks();
});

afterAll(() => {
  if (port === undefined) delete process.env.WEBUI_PORT;
  else process.env.WEBUI_PORT = port;
  delete process.env.SMDB_SOCKET;
});

describe.each([
  ['the container restart', '/api/bot/shutdown', { emergency: true }],
  ['the full restart', '/api/bot/restart-server', {}],
])('%s route', (_name, route, body) => {
  it('names the lost writes after flushBeforeExit and right before the exit', async () => {
    const app = await startApp(a => a.use('/api/bot', createControlRoutes(new BotManager())));
    try {
      expect((await call(app.url, 'POST', route, body)).status).toBe(200);
      await vi.waitFor(() => expect(ctl.order).toContain('exit 0'), { interval: 10 });
      expect(ctl.order).toEqual(['flushBeforeExit', 'named', 'exit 0']);
    } finally {
      await app.close();
    }
  });
});

describe("src/webui/index.ts's signal handler", () => {
  it('names the lost writes right before the exit once the server closed, and again before the forced exit', async () => {
    await startWebUI(new BotManager());
    expect(ctl.sigterm).toHaveLength(1);
    await ctl.sigterm[0]();
    await vi.waitFor(() => expect(ctl.order).toContain('exit 0'), { interval: 10 });
    expect(exitOf(0)).toEqual(['named', 'exit 0']);
    expect(ctl.forced).not.toBeNull();
    ctl.forced!();
    expect(exitOf(1)).toEqual(['named', 'exit 1']);
  });

  it('answers a request still open on the network port, the smdb socket and the devs\' site before it exits', async () => {
    const socketPath = testSocketPath('nb164-exit');
    Object.assign(process.env, VALUES, { SMDB_SOCKET: socketPath });
    const { network, socket, dev } = await startWebUI(new BotManager());
    const servers = [network, socket, dev!];
    const portOf = (server: http.Server) => (server.address() as AddressInfo).port;
    const ask = (at: http.RequestOptions) => new Promise<number | string>(resolve => {
      http.get({ ...at, path: '/held', agent: false }, res => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); })
        .on('error', error => resolve(error.message));
    });
    try {
      const answers: Array<Promise<number | string>> = [];
      for (const at of [{ host: '127.0.0.1', port: portOf(network) }, { socketPath }, { host: '127.0.0.1', port: portOf(dev!) }]) {
        answers.push(ask(at));
        await vi.waitFor(() => expect(ctl.held).toHaveLength(answers.length), { interval: 10 });
      }
      await ctl.sigterm[0]();
      expect(ctl.order).not.toContain('exit 0');
      const closed = [network, socket].map(server => new Promise<void>(done => server.once('close', () => done())));
      ctl.held[0]();
      ctl.held[1]();
      await Promise.all(closed);
      await new Promise(done => setImmediate(done));
      expect(ctl.order).not.toContain('exit 0');
      ctl.held[2]();
      expect(await Promise.all(answers)).toEqual([200, 200, 200]);
      await vi.waitFor(() => expect(ctl.order).toContain('exit 0'), { interval: 10 });
    } finally {
      for (const server of servers) { server.close(); server.closeAllConnections(); }
      for (const name of Object.keys(VALUES)) delete process.env[name];
    }
  });
});
