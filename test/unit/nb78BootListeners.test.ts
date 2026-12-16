import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WAIT_MS } from '../helpers/time.mjs';

// NB78: the bot process entry (src/bot/index.ts) through the real runBot, with every IPC area's real setup: the boot
// adds one 'message' listener to the process, and a message reaches the handler of every area that registers one.

const h = vi.hoisted(() => ({
  done: false,
  client: null as any,
  areas: [] as { file: string; got: unknown[] }[],
}));

vi.mock('dotenv/config', () => ({}));
vi.mock('tsconfig-paths', () => ({ register: () => undefined }));
vi.mock('../../src/utils/ipcRouter', async orig => {
  const real = await orig<typeof import('../../src/utils/ipcRouter')>();
  const path = await import('path');
  const { fileURLToPath } = await import('url');
  const repo = path.resolve(__dirname, '..', '..');
  // A stack frame's file from the repo root, so a checkout under a dir named src still reads src/bot/...
  const fileOf = (line: string) => {
    const at = /\(([^()]+):\d+:\d+\)$/.exec(line)?.[1] ?? /^\s*at (?:async )?(.+):\d+:\d+$/.exec(line)?.[1];
    return at ? path.relative(repo, at.startsWith('file:') ? fileURLToPath(at) : at).replace(/\\/g, '/') : '';
  };
  return {
    ...real,
    onIpcMessage: (handler: (message: unknown) => unknown) => {
      const file = (new Error().stack ?? '').split('\n').slice(2).map(fileOf).find(name => name.startsWith('src/') && name.endsWith('.ts')) ?? '?';
      const area = { file, got: [] as unknown[] };
      h.areas.push(area);
      real.onIpcMessage((message: unknown) => { area.got.push(message); return handler(message); });
    },
  };
});
vi.mock('../../src/bot/internalSetup/utils/writerLock', async orig => ({
  ...(await orig<any>()),
  configureWriterLock: () => undefined,
  takeWriterLockForBoot: async () => undefined,
  onDeposed: () => undefined,
  releaseWriterLockAtExit: () => undefined,
  reportWriterStage: () => undefined,
}));
vi.mock('../../src/utils/envLoader', async orig => ({ ...(await orig<any>()), loadCredentials: () => ({}) }));
vi.mock('../../src/bot/internalSetup/utils/getAllFiles', () => ({ default: () => [] }));
vi.mock('../../src/bot/internalSetup/utils/panelManager', () => ({
  getPanelManager: () => ({ loadPanels: async () => undefined, registerPanel: () => undefined, recoverPanels: async () => undefined }),
}));
vi.mock('../../src/bot/internalSetup/utils/metrics/metricsCollector', () => ({
  getMetricsCollector: () => ({ seedTotals: () => undefined, flushTotals: () => undefined }),
}));
vi.mock('../../src/bot/internalSetup/utils/metrics/samplers', () => ({ startSamplers: () => undefined, stopSamplers: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/subscriptionNotifier', () => ({ getSubscriptionNotifier: () => ({ setClient: () => undefined }) }));
vi.mock('../../src/bot/internalSetup/utils/payment/paymentRegistry', () => ({
  getPaymentRegistry: () => ({ listAll: () => [], get: () => undefined, on: () => undefined, off: () => undefined }),
}));
vi.mock('../../src/bot/internalSetup/utils/premiumManager', async orig => ({ ...(await orig<any>()), startPremiumTickers: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/moduleAutoUpdater', () => ({ startModuleAutoUpdater: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/moduleLoader', () => ({ ModuleLoader: class { async loadAllModules() { return []; } } }));
vi.mock('../../src/bot/internalSetup/utils/moduleRegistry', () => ({
  getModuleRegistry: () => ({ setClient: () => undefined, getStats: () => ({ total: 0, byCategory: {} }), getAllModules: () => [] }),
}));
vi.mock('../../src/bot/internalSetup/utils/configManager', async orig => ({ ...(await orig<any>()), ensureConfigPopulated: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/dataBackends/boot', async orig => ({
  ...(await orig<any>()),
  initDataBackendLayer: () => undefined,
  awaitDataStartupBarrier: async () => 'ready',
}));
vi.mock('../../src/bot/internalSetup/utils/dataManager', async orig => ({
  ...(await orig<any>()),
  installStopHandler: () => undefined,
  addStopStep: () => undefined,
  addReleaseStep: () => undefined,
  getGuildDataBackend: () => null,
  sweepGraveyard: async () => undefined,
}));
vi.mock('../../src/bot/internalSetup/utils/sharedMirror', async orig => ({
  ...(await orig<any>()),
  bootShared: async () => 'ok',
  startSharedPass: () => undefined,
  stopSharedPass: async () => undefined,
}));
vi.mock('../../src/bot/internalSetup/utils/maintenance', async orig => ({
  ...(await orig<any>()),
  decideBoot: async () => ({ mode: 'normal' }),
  watchDataBackend: () => undefined,
  installMaintenanceGate: () => undefined,
  markDiscordStarted: () => undefined,
}));
vi.mock('../../src/bot/internalSetup/utils/dataBackends/mainDatabase', () => ({
  stopMainWatch: () => undefined,
  noteShardReconnect: () => undefined,
  setStepLayers: () => undefined,
}));
vi.mock('../../src/bot/internalSetup/fleet/guildRequests', () => ({
  guildRequestsStopStep: async () => undefined,
  requestGuildRequestPass: () => undefined,
  startGuildRequestSweep: () => undefined,
}));
vi.mock('../../src/bot/internalSetup/utils/servingGate', async orig => ({ ...(await orig<any>()), stoppedServing: () => false }));
vi.mock('../../src/bot/internalSetup/fleet/shardBoot', async orig => ({
  ...(await orig<any>()),
  bootShards: async () => ({ startIngest: () => { h.done = true; } }),
  getShardClaims: () => null,
  getLeaseRuntime: () => null,
}));
vi.mock('../../src/bot/internalSetup/ingest/ingestService', () => {
  const service = {
    buildClient: () => {
      const events = new EventEmitter();
      h.client = { options: { intents: 0 }, user: { tag: 'bot#0001' }, isReady: () => true, on: (e: string, f: any) => { events.on(e, f); return h.client; }, once: (e: string, f: any) => { events.once(e, f); return h.client; }, emit: () => true };
      return h.client;
    },
    adoptClient: (client: unknown) => client,
    getClient: () => h.client,
    close: async () => undefined,
  };
  return { getIngestService: () => service, IngestService: class {} };
});

const SRC = path.join(__dirname, '..', '..', 'src');

/** Every file under src/ that registers an IPC handler. */
function registeringFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts') && entry.name !== 'ipcRouter.ts' && fs.readFileSync(full, 'utf8').includes('onIpcMessage(')) {
        out.push(path.relative(path.join(SRC, '..'), full).replace(/\\/g, '/'));
      }
    }
  };
  walk(SRC);
  return out.sort();
}

const saved = { role: process.env.BOT_PROCESS_ROLE, send: process.send };
let messageBefore: Function[];
let exitBefore: Function[];
let sent: any[];

beforeEach(() => {
  h.done = false;
  h.areas.length = 0;
  sent = [];
  process.send = ((m: unknown) => { sent.push(m); return true; }) as any;
  messageBefore = process.listeners('message');
  exitBefore = process.listeners('exit');
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const fn of process.listeners('message')) if (!messageBefore.includes(fn)) process.off('message', fn as any);
  for (const fn of process.listeners('exit')) if (!exitBefore.includes(fn)) process.off('exit', fn as any);
  process.send = saved.send;
  if (saved.role === undefined) delete process.env.BOT_PROCESS_ROLE;
  else process.env.BOT_PROCESS_ROLE = saved.role;
});

async function until(done: () => boolean): Promise<void> {
  for (const end = Date.now() + WAIT_MS; Date.now() < end && !done();) await new Promise(resolve => setTimeout(resolve, 5));
}

describe('the message listeners of one bot boot', () => {
  it('add one listener to the process, and a message reaches the handler of every IPC area', async () => {
    await import('../../src/bot/index');
    await until(() => h.done);
    expect(h.done).toBe(true);

    expect(process.listeners('message').filter(fn => !messageBefore.includes(fn))).toHaveLength(1);
    expect(h.areas.length).toBeGreaterThan(10);
    // The identify asker registers when shards boot (bootShards is mocked here); nb78IdentifyAsks covers it.
    // A module's own handler registers when its module loads, and this boot loads no modules (getAllFiles is mocked).
    expect(h.areas.map(a => a.file).sort()).toEqual(registeringFiles().filter(f => f !== 'src/bot/internalSetup/fleet/identifySlots.ts' && !f.startsWith('src/bot/modules/')));

    const probe = { type: 'nb78:probe' };
    process.emit('message' as any, probe as any);
    // The test worker's own runner messages also arrive on 'message'.
    for (const area of h.areas) expect(area.got.filter(m => m === probe), area.file).toHaveLength(1);

    process.emit('message' as any, { type: 'data:addresses', data: { id: 'n1', url: 'postgresql://bot:pw@db1:5432/bot' } } as any);
    expect(sent).toContainEqual({ type: 'data:addresses-ack', data: { id: 'n1', accepted: true } });
  });
});
