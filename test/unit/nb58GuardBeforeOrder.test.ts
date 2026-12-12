import { EventEmitter } from 'events';
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JOURNAL, MARKER, wipeRoot, writeJson } from '../helpers/migrationRig';
import { MESSAGE, entry, fakeSession, orderRow, sessionLog, world } from '../helpers/nx5Rig';

// NB58, through the real runBot, decideBoot, initDataBackendLayer and recognition guard: a bot whose data a migration
// moved to files, set back to DATA_BACKEND=postgres while the main database still holds the migration's maintenance
// order, refuses to serve before any database read and takes no maintenance boot. A Postgres bot whose marker agrees
// still boots in maintenance on the order.

const h = vi.hoisted(() => ({
  kind: 'postgres' as 'file' | 'postgres',
  url: '',
  lines: [] as string[],
  maintenanceBoots: [] as unknown[],
  contexts: [] as Record<string, unknown>[],
}));

vi.mock('dotenv/config', () => ({}));
vi.mock('../../src/utils/envLoader', async orig => ({
  ...(await orig<any>()),
  loadCredentials: () => ({ DATA_BACKEND_URL: h.url }),
  resolveDataBackend: () => h.kind,
}));
vi.mock('../../src/bot/internalSetup/utils/pgClient', async orig => ({
  ...(await orig<any>()),
  shortLivedClient: (config: any) => (globalThis as any).__nb58Session(config),
}));
vi.mock('../../src/bot/internalSetup/utils/getAllFiles', () => ({ default: () => [] }));
vi.mock('../../src/bot/internalSetup/utils/panelManager', () => ({
  getPanelManager: () => ({ loadPanels: async () => undefined, registerPanel: () => undefined, recoverPanels: async () => undefined }),
}));
vi.mock('../../src/bot/internalSetup/utils/ipcPanelHandler', () => ({ setupPanelIPCHandlers: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/ipcCommandHandler', () => ({ setupCommandIPCHandlers: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/ipcDataHandler', () => ({ setupDataIPCHandlers: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/accessLogChannel', () => ({ setupAccessLogChannel: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/ipcMetricsHandler', () => ({ markMetricsReady: () => undefined, setupMetricsIPCHandlers: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/ipcFleetHandler', () => ({ setupFleetIPCHandlers: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/metrics/metricsCollector', () => ({
  getMetricsCollector: () => ({ seedTotals: () => undefined, flushTotals: () => undefined }),
}));
vi.mock('../../src/bot/internalSetup/utils/metrics/samplers', () => ({ startSamplers: () => undefined, stopSamplers: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/ipcReloadHandler', () => ({ setupReloadIPCHandlers: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/ipcToggleHandler', () => ({ setupToggleIPCHandlers: () => undefined, applyAllDisabledStatesOnBoot: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/ipcNotificationHandler', () => ({ setupIPCNotificationHandler: () => undefined }));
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
  awaitDataStartupBarrier: async () => 'ready',
}));
vi.mock('../../src/bot/internalSetup/utils/dataManager', async orig => ({
  ...(await orig<any>()),
  addStopStep: () => undefined,
  addReleaseStep: () => undefined,
  getGuildDataBackend: () => null,
  sweepGraveyard: async () => undefined,
}));
vi.mock('../../src/bot/internalSetup/utils/sharedOps', async orig => ({ ...(await orig<any>()), setupSharedOpsIPC: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/writerLock', async orig => ({ ...(await orig<any>()), reportWriterStage: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/sharedMirror', async orig => ({
  ...(await orig<any>()),
  bootShared: async () => 'ok',
  startSharedPass: () => undefined,
  stopSharedPass: async () => undefined,
}));
vi.mock('../../src/bot/internalSetup/utils/moduleApply', async orig => ({
  ...(await orig<any>()),
  recoverModuleApplies: () => undefined,
  beginBootApplies: () => undefined,
  bootCompileModules: async () => undefined,
  bootLoadCheck: async (_client: unknown, loaded: unknown) => loaded,
  setModuleApplyClient: () => undefined,
}));
vi.mock('../../src/bot/internalSetup/utils/maintenance', async orig => ({
  ...(await orig<any>()),
  runMaintenanceBoot: async (decision: unknown) => { h.maintenanceBoots.push(decision); return null; },
  setupMaintenanceIPCAtBoot: () => undefined,
  watchDataBackend: () => undefined,
  installMaintenanceGate: () => undefined,
  markDiscordStarted: () => undefined,
}));
vi.mock('../../src/bot/internalSetup/utils/dataBackends/mainDatabase', async orig => ({
  ...(await orig<any>()),
  stopMainWatch: () => undefined,
  noteShardReconnect: () => undefined,
}));
vi.mock('../../src/bot/internalSetup/fleet/guildRequests', () => ({
  guildRequestsStopStep: async () => undefined,
  requestGuildRequestPass: () => undefined,
  startGuildRequestSweep: () => undefined,
}));
vi.mock('../../src/bot/internalSetup/utils/servingGate', async orig => ({ ...(await orig<any>()), stoppedServing: () => false }));
vi.mock('../../src/bot/internalSetup/fleet/shardBoot', async orig => ({
  ...(await orig<any>()),
  // As shardBoot.ts's finish: a refused data layer's reason rides on the context.
  bootShards: async () => {
    const { getDataBootStatus } = await import('../../src/bot/internalSetup/utils/dataBackends/boot');
    const data = getDataBootStatus();
    const context = { startIngest: () => undefined, ...(data.state === 'refused' ? { dataRefusal: data.refusalReason } : {}) };
    h.contexts.push(context);
    return context;
  },
  getShardClaims: () => null,
  getLeaseRuntime: () => null,
}));
vi.mock('../../src/bot/internalSetup/ingest/ingestService', () => {
  const service = {
    buildClient: () => Object.assign(new EventEmitter(), { user: { tag: 'bot#0001' }, options: { intents: 0 } }),
    close: async () => undefined,
  };
  return { getIngestService: () => service, IngestService: class {} };
});

(globalThis as any).__nb58Session = fakeSession;
const MAIN = 'db-main';
const MIGRATION = 'job-nb58-0001';
const REASON = `Migration ${MIGRATION} moved the data to file; set DATA_BACKEND to file, or run a migration`;

beforeEach(() => {
  vi.resetModules();
  wipeRoot();
  world.clear();
  sessionLog.length = 0;
  h.kind = 'postgres';
  h.url = entry(MAIN);
  h.lines = [];
  h.maintenanceBoots = [];
  h.contexts = [];
  world.set(MAIN, { generation: 3, order: orderRow() });
  const capture = (...a: unknown[]) => { h.lines.push(a.map(String).join(' ')); };
  vi.spyOn(console, 'log').mockImplementation(capture);
  vi.spyOn(console, 'warn').mockImplementation(capture);
  vi.spyOn(console, 'error').mockImplementation(capture);
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function runBot(): Promise<void> {
  const ci = await import('../../src/bot/internalSetup/clientInitializer');
  await ci.runBot({});
}

describe('NB58: the recognition guard decides before the maintenance order is read', () => {
  it('a marker naming files after a migration, DATA_BACKEND=postgres and a maintenance order: the boot refuses, reads no database and takes no maintenance boot', async () => {
    writeJson(MARKER, { live: 'file', storeId: null, flippedAt: 2, migration: MIGRATION });
    writeJson(JOURNAL, { jobId: MIGRATION, to: 'file', stage: 'env', result: 'done', startedAt: 1, finishedAt: 2 });
    const markerBefore = fs.readFileSync(MARKER, 'utf-8');
    await runBot();
    expect(h.lines).toContain(`[Data] REFUSING to serve: ${REASON}`);
    expect(h.lines).toContain('[Data] Gates stay closed; fix DATA_BACKEND/DATA_BACKEND_URL in the env editor of the bot manager (or /data/.env on a bot without a manager)');
    expect(h.maintenanceBoots).toEqual([]);
    expect(h.lines.some(l => l.startsWith('[Maintenance]'))).toBe(false);
    expect(sessionLog).toEqual([]);
    expect(h.contexts).toHaveLength(1);
    expect(h.contexts[0].dataRefusal).toBe(REASON);
    expect(fs.readFileSync(MARKER, 'utf-8')).toBe(markerBefore);
  });

  it('a move to files that may have retired the Postgres source the marker still names: the boot refuses and reads no database', async () => {
    writeJson(MARKER, { live: 'postgres', storeId: 'store-a', flippedAt: 1 });
    writeJson(JOURNAL, { jobId: MIGRATION, to: 'file', stage: 'retire-source', startedAt: 1, sourceStoreId: 'store-a' });
    const markerBefore = fs.readFileSync(MARKER, 'utf-8');
    await runBot();
    const retired = `can't confirm whether migration ${MIGRATION} retired the old store; run it again with --to file to finish it or start over`;
    expect(h.lines).toContain(`[Data] REFUSING to serve: ${retired}`);
    expect(h.maintenanceBoots).toEqual([]);
    expect(sessionLog).toEqual([]);
    expect(fs.readFileSync(MARKER, 'utf-8')).toBe(markerBefore);
  });

  it('a Postgres bot whose marker agrees still boots in maintenance on the order and is not refused (guard)', async () => {
    writeJson(MARKER, { live: 'postgres', storeId: 'store-a', flippedAt: 1 });
    const markerBefore = fs.readFileSync(MARKER, 'utf-8');
    await runBot();
    expect(h.maintenanceBoots).toEqual([{ mode: 'maintenance', cause: 'order', message: MESSAGE }]);
    expect(h.lines.some(l => l.startsWith('[Data] REFUSING'))).toBe(false);
    expect(h.contexts).toEqual([]);
    expect(sessionLog.some(s => /save_order/.test(s.text))).toBe(true);
    expect(fs.readFileSync(MARKER, 'utf-8')).toBe(markerBefore);
  });
});
