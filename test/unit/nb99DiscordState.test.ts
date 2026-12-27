import { EventEmitter } from 'events';
import { Status } from 'discord.js';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MemClaimStore } from '../helpers/fakeClaimStore';
import { FakeChannel, gatewayAnswer, lineLog, markDone, standbyEnv, standbyStore, T } from '../helpers/standbyRig';

// NB99 test 5: the bot process's state, sent to the web UI process on every 5 s pass and at once when a fact changes.
// The real runBot over the real bootShards, with a claims store in memory, a Client that only holds shards and fires
// events, and process.send captured.

const h = vi.hoisted(() => ({
  gateway: null as any,
  dataState: 'serving',
  refusalReason: null as string | null,
  waitReason: null as string | null,
  kind: 'file' as 'file' | 'postgres',
  backend: null as any,
  client: null as any,
  loading: null as Promise<void> | null,
  maintenanceBoot: false,
  sharedDone: false,
  leftOut: { modules: [] as string[], partOf: [] as string[] },
}));

// vi.resetModules keeps what a factory made: these stay one instance beside the mocked modules that import them.
vi.mock('../../src/bot/internalSetup/fleet/discordState', async orig => ({ ...(await orig<any>()) }));
vi.mock('../../src/bot/internalSetup/utils/dataBackends/postgresBackend', async orig => ({ ...(await orig<any>()) }));
vi.mock('../../src/bot/internalSetup/utils/servingGate', async orig => ({ ...(await orig<any>()) }));
vi.mock('../../src/bot/internalSetup/utils/maintenanceGate', async orig => ({
  ...(await orig<any>()), isMaintenanceBoot: () => h.maintenanceBoot, markMaintenanceBoot: () => { h.maintenanceBoot = true; },
}));
vi.mock('dotenv/config', () => ({}));
vi.mock('../../src/utils/envLoader', async orig => ({ ...(await orig<any>()), loadCredentials: () => ({}), resolveDataBackend: () => h.kind }));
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
vi.mock('../../src/bot/internalSetup/utils/ipcBackupHandler', () => ({ setupBackupIPC: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/entitlementBridge', () => ({ attachEntitlementBridge: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/subscriptionNotifier', () => ({ getSubscriptionNotifier: () => ({ setClient: () => undefined }) }));
vi.mock('../../src/bot/internalSetup/utils/payment/paymentRegistry', () => ({
  getPaymentRegistry: () => ({ listAll: () => [], get: () => undefined, on: () => undefined, off: () => undefined }),
}));
vi.mock('../../src/bot/internalSetup/utils/premiumManager', async orig => ({
  ...(await orig<any>()), startPremiumTickers: () => undefined, getPremiumManager: () => ({}),
}));
vi.mock('../../src/bot/internalSetup/utils/moduleAutoUpdater', () => ({ startModuleAutoUpdater: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/moduleLoader', () => ({ ModuleLoader: class { async loadAllModules() { await h.loading; return []; } } }));
vi.mock('../../src/bot/internalSetup/utils/moduleReloader', async orig => ({ ...(await orig<any>()), leftOutModules: () => h.leftOut }));
vi.mock('../../src/bot/internalSetup/utils/configManager', async orig => ({ ...(await orig<any>()), ensureConfigPopulated: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/dataBackends/boot', async orig => ({
  ...(await orig<any>()),
  initDataBackendLayer: () => undefined,
  awaitDataStartupBarrier: async () => undefined,
  getDataBootStatus: () => ({ state: h.dataState, refusalReason: h.refusalReason, waitReason: h.waitReason }),
}));
vi.mock('../../src/bot/internalSetup/utils/dataBackends/dataReadiness', async orig => ({
  ...(await orig<any>()), getDataReadiness: () => ({ onLeaseChanged: () => undefined }),
}));
vi.mock('../../src/bot/internalSetup/utils/dataBackends/workingSet', async orig => ({ ...(await orig<any>()), getWorkingSet: () => null }));
vi.mock('../../src/bot/internalSetup/utils/dataBackends/fileBackend', async orig => ({ ...(await orig<any>()), cleanOrphanTmpFiles: async () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/dataBackends/mainDatabase', async orig => ({
  ...(await orig<any>()), stopMainWatch: () => undefined, noteShardReconnect: () => undefined, setStepLayers: () => undefined,
}));
vi.mock('../../src/bot/internalSetup/utils/dataManager', async orig => ({
  ...(await orig<any>()),
  addStopStep: () => undefined,
  addReleaseStep: () => undefined,
  getBackendHealth: () => ({ state: 'healthy', oldestDirtyMs: 0, dirtyBytes: 0, lastError: null }),
  getGuildDataBackend: () => h.backend,
  isStopping: () => false,
  sweepGraveyard: async () => undefined,
}));
vi.mock('../../src/bot/internalSetup/utils/sharedMirror', async orig => {
  const real = await orig<any>();
  return { ...real, startSharedPass: () => undefined, bootShared: () => (h.sharedDone ? Promise.resolve('done') : real.bootShared()) };
});
vi.mock('../../src/bot/internalSetup/utils/sharedOps', async orig => ({ ...(await orig<any>()), setupSharedOpsIPC: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/writerLock', async orig => ({ ...(await orig<any>()), reportWriterStage: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/moduleApply', async orig => ({
  ...(await orig<any>()),
  recoverModuleApplies: () => undefined,
  beginBootApplies: () => undefined,
  bootCompileModules: async () => undefined,
  bootLoadCheck: async (loaded: unknown) => loaded,
  setModuleApplyClient: () => undefined,
}));
vi.mock('../../src/bot/internalSetup/utils/maintenance', async orig => ({
  ...(await orig<any>()),
  decideBoot: async () => ({ mode: 'normal' }),
  setupMaintenanceIPCAtBoot: () => undefined,
  setupMaintenanceIPC: () => undefined,
  startLeave: () => undefined,
  canRestart: () => true,
  restartForShards: () => false,
}));
vi.mock('../../src/bot/internalSetup/fleet/guildRequests', () => ({
  guildRequestsStopStep: async () => undefined, requestGuildRequestPass: () => undefined, startGuildRequestSweep: () => undefined,
}));
vi.mock('../../src/bot/internalSetup/fleet/placement', async orig => ({ ...(await orig<any>()), fetchGatewayInfoResult: async () => h.gateway }));
vi.mock('../../src/bot/internalSetup/fleet/nodeIdentity', async orig => ({
  ...(await orig<any>()), getNodeId: () => 'node-a', getNodeName: () => 'A', getAppVersion: () => '1.0.0',
}));
vi.mock('../../src/bot/internalSetup/fleet/shardRecord', async orig => ({
  ...(await orig<any>()), readShardRecord: () => null, writeShardRecord: () => undefined,
}));
vi.mock('../../src/bot/internalSetup/ingest/ingestService', () => {
  const service = {
    setShardPlan: () => undefined,
    setIdentifyThrottler: () => undefined,
    isStarted: () => false,
    start: async () => 'ok',
    stop: async () => undefined,
    close: async () => undefined,
    buildClient: () => { h.client = fakeClient(); return h.client; },
    getClient: () => h.client,
  };
  return { getIngestService: () => service, IngestService: class {} };
});

function fakeClient(): any {
  const client: any = new EventEmitter();
  client.options = { intents: 1 };
  client.isReady = () => true;
  client.guilds = { cache: new Map() };
  client.ws = { shards: new Map() };
  client.shard = (id: number, status: number, event?: string, ...args: unknown[]) => {
    client.ws.shards.set(id, { id, status });
    if (event) client.emit(event, ...args);
  };
  return client;
}

const TOKEN = 'Discord refused the bot token. Press S Stop, then E Env, correct DISCORD_TOKEN, then S Start.';
const OK = { info: { recommendedShards: 1, sessionStartLimit: null }, error: null };
const savedSend = process.send;
let sent: any[] = [];
let store: MemClaimStore;
const last = () => sent.at(-1);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] });
  vi.resetModules();
  Object.assign(h, {
    gateway: OK, dataState: 'serving', refusalReason: null, waitReason: null, kind: 'file', backend: null, client: null, loading: null, maintenanceBoot: false, sharedDone: false,
    leftOut: { modules: [], partOf: [] },
  });
  sent = [];
  process.send = ((message: any) => {
    if (message?.type === 'discord:state') sent.push(message.data);
    return true;
  }) as any;
  process.env.DISCORD_TOKEN = 'test-token';
  delete process.env.FLEET_SHARD_CAPACITY;
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  store = new MemClaimStore(() => Date.now());
});
afterEach(async () => {
  // The stop ends a boot that still waits for the shared files, before the next case starts.
  const mirror = await import('../../src/bot/internalSetup/utils/sharedMirror');
  mirror.stopSharedPass();
  await settle();
  mirror._resetSharedMirror();
  const state = await import('../../src/bot/internalSetup/fleet/discordState');
  state._resetDiscordState();
  const boot = await import('../../src/bot/internalSetup/fleet/shardBoot');
  boot.getJsonReshard()?.stop();
  boot.getShardClaims()?.beginStop();
  (await import('../../src/bot/internalSetup/utils/maintenance'))._resetMaintenance();
  (await import('../../src/bot/internalSetup/utils/servingGate')).setStoppedServingHook(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(() => { process.send = savedSend; });

/** Real turns, so the boot's file reads and imports end while no fake time passes. */
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await new Promise(resolve => setImmediate(resolve));
  await vi.advanceTimersByTimeAsync(0);
}

/** The boot of the bot process; `ended` once runBot reached its end. */
async function run(): Promise<{ ended: () => boolean }> {
  const shardBoot = await import('../../src/bot/internalSetup/fleet/shardBoot');
  shardBoot._setClaimStoreFactory(() => store);
  const { runBot } = await import('../../src/bot/internalSetup/clientInitializer');
  let ended = false;
  runBot({}).then(() => { ended = true; }, error => { process.stderr.write(`${error?.stack}\n`); });
  await settle();
  return { ended: () => ended };
}

async function online(): Promise<void> {
  expect((await run()).ended()).toBe(true);
  h.client.shard(0, Status.Ready, 'shardReady', 0);
  expect(last()).toEqual({ state: 'online' });
}

async function postgresBackend(latch: string | null): Promise<any> {
  const { PostgresBackend } = await import('../../src/bot/internalSetup/utils/dataBackends/postgresBackend');
  const backend = Object.create(PostgresBackend.prototype);
  backend.latched = latch;
  const own: Record<string, unknown> = {
    latchReason: () => backend.latched,
    databaseNote: () => null,
    connectionState: () => ({ state: backend.latched ? 'latched' : 'ready' }),
    chosenEntry: () => 'postgresql://db/x',
    databaseEpoch: () => 1,
    onDatabaseChanged: () => undefined,
    onLoginRefused: (cb: () => void) => { backend.refuseLogin = cb; },
    askDatabase: async () => 'answers',
    noteLapse: () => undefined,
    sharedSelect: async () => { throw new Error('connect ECONNREFUSED'); },
  };
  for (const [name, value] of Object.entries(own)) Object.defineProperty(backend, name, { value, configurable: true });
  return backend;
}

/** Every shard of a count of `count` held by another machine. */
function heldElsewhere(count: number): void {
  store.nodes.set('node-x', {
    nodeId: 'node-x', nodeName: 'X', processId: 'p-x', capacity: count, takeoverSeconds: 30, fit: true, restartable: true, returns: true,
    seenAgoMs: 0, healthyForMs: null, seenAt: Date.now(), healthySince: Date.now(),
  } as any);
  for (let shardId = 0; shardId < count; shardId++) {
    store.rows.set(`${count}:${shardId}`, {
      shardCount: count, shardId, claim: 50 + shardId, holderProcess: 'p-x', holderNode: 'node-x', holderName: 'X', homeNode: 'node-x',
      released: false, reserved: false, takenAt: 0, renewedAt: 0, ttlMs: 30_000, expiresUpMs: 1_000_000, extended: false,
    } as any);
  }
}

describe('rule 1: a refused token and a refused database', () => {
  it.each(['postgres', 'file'] as const)('a token Discord refused at the boot, on %s', async kind => {
    h.kind = kind;
    h.gateway = { info: null, error: 'HTTP 401' };
    await run();
    expect(last()).toEqual({ state: 'waiting', detail: TOKEN });
  });

  it('a database the data layer refused is held, with its reason', async () => {
    h.kind = 'postgres';
    h.dataState = 'refused';
    h.refusalReason = 'the store is of another version';
    await run();
    expect(last()).toEqual({ state: 'held', detail: 'the store is of another version' });
  });

  it('a token refused to a maintenance boot, until a later login is accepted', async () => {
    const { startDiscordState } = await import('../../src/bot/internalSetup/fleet/discordState');
    const { runMaintenanceBoot } = await import('../../src/bot/internalSetup/utils/maintenance');
    startDiscordState();
    let refuse = true;
    void runMaintenanceBoot({ cause: 'hook', message: 'm' }, {
      shards: async () => 1,
      login: async () => { if (refuse) throw Object.assign(new Error('An invalid token was provided.'), { code: 'TokenInvalid' }); },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(last()).toEqual({ state: 'waiting', detail: TOKEN });
    refuse = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(last()).toEqual({ state: 'waiting', detail: 'in maintenance' });
  });
});

describe('rule 2: a process that stopped serving, a latched backend, a refused login', () => {
  it('a backend latched before the take is waiting with its reason, never held', async () => {
    h.kind = 'postgres';
    h.backend = await postgresBackend('another main was found at db2');
    await run();
    expect(last()).toEqual({ state: 'waiting', detail: 'another main was found at db2' });
    expect(sent.some(s => s.state === 'held')).toBe(false);
    h.backend.latched = null;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(last()).toEqual({ state: 'waiting', detail: 'another main was found at db2' });
  });

  it('a backend that latches while a shard is ready', async () => {
    h.kind = 'postgres';
    h.backend = await postgresBackend(null);
    h.sharedDone = true;
    expect((await run()).ended()).toBe(true);
    h.client.shard(0, Status.Ready, 'shardReady', 0);
    expect(last()).toEqual({ state: 'online' });
    h.backend.latched = 'another main was found at db2';
    await vi.advanceTimersByTimeAsync(5_000);
    expect(last()).toEqual({ state: 'waiting', detail: 'another main was found at db2' });
  });

  it('a login the database refuses comes before the maintenance it causes', async () => {
    await online();
    const maintenance = await import('../../src/bot/internalSetup/utils/maintenance');
    const backend = await postgresBackend(null);
    maintenance.watchDataBackend(backend);
    backend.refuseLogin();
    expect(last()).toEqual({ state: 'waiting', detail: 'the database refuses the login of the bot' });
  });

  it('a process that stopped serving its shards', async () => {
    await online();
    const { setStoppedServingHook } = await import('../../src/bot/internalSetup/utils/servingGate');
    setStoppedServingHook(() => true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(last()).toMatchObject({ state: 'waiting', detail: expect.stringContaining('it stopped serving its shards') });
  });

  it('the stop step of the shard claims sends the state at once', async () => {
    h.kind = 'postgres';
    const step = await run();
    expect(step.ended()).toBe(true);
    h.client.shard(0, Status.Ready, 'shardReady', 0);
    expect(last()).toEqual({ state: 'online' });
    const { getShardClaims } = await import('../../src/bot/internalSetup/fleet/shardBoot');
    getShardClaims()!.stopServingForReshard();
    expect(last()).toMatchObject({ state: 'waiting' });
  });
});

describe('rule 3: maintenance', () => {
  const IN_MAINTENANCE = { state: 'waiting', detail: 'in maintenance' };

  it('the gate closing on a ready shard is sent at once', async () => {
    await online();
    const { closeMaintenanceGate } = await import('../../src/bot/internalSetup/utils/maintenance');
    closeMaintenanceGate('hook', 'back soon');
    expect(last()).toEqual(IN_MAINTENANCE);
  });

  it.each([['a ready shard', 'file'], ['no Client', 'postgres']] as const)('a maintenance boot with %s', async (what, kind) => {
    h.kind = kind;
    const { startDiscordState } = await import('../../src/bot/internalSetup/fleet/discordState');
    const { runMaintenanceBoot } = await import('../../src/bot/internalSetup/utils/maintenance');
    startDiscordState();
    const client = await runMaintenanceBoot({ cause: 'hook', message: 'm' }, { shards: async () => 1, login: async () => undefined });
    expect(client === null).toBe(what === 'no Client');
    client?.ws.shards.set(0, { id: 0, status: Status.Ready } as any);
    client?.emit('shardReady', 0, undefined);
    expect(last()).toEqual(IN_MAINTENANCE);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(last()).toEqual(IN_MAINTENANCE);
  });
});

describe('rule 4: online', () => {
  it('is starting until a shard is ready, goes back to starting without one, and goes out on every pass', async () => {
    const { ended } = await run();
    expect(ended()).toBe(true);
    expect(last()).toEqual({ state: 'starting' });
    h.client.shard(0, Status.Ready, 'shardReady', 0);
    expect(last()).toEqual({ state: 'online' });
    sent.length = 0;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sent).toEqual(Array.from({ length: 4 }, () => ({ state: 'online' })));
    h.client.shard(0, Status.Connecting, 'shardReconnecting', 0);
    expect(last()).toEqual({ state: 'starting' });
    h.client.shard(0, Status.Ready, 'shardResume', 0, 1);
    expect(last()).toEqual({ state: 'online' });
  });

  it('carries the modules left out while it is online', async () => {
    h.leftOut = { modules: ['poll'], partOf: ['quiz'] };
    await run();
    expect(last()).toEqual({ state: 'starting' });
    h.client.shard(0, Status.Ready, 'shardReady', 0);
    expect(last()).toEqual({ state: 'online', leftOut: { modules: ['poll'], partOf: ['quiz'] } });
  });

  it('a plan with no shard is starting until runBot has ended, then online with its counts', async () => {
    h.kind = 'postgres';
    h.gateway = { info: { recommendedShards: 2, sessionStartLimit: null }, error: null };
    heldElsewhere(2);
    let loaded = () => undefined as void;
    h.loading = new Promise<void>(resolve => { loaded = resolve; });
    const { ended } = await run();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(ended()).toBe(false);
    expect(last()).toEqual({ state: 'starting' });
    loaded();
    await vi.advanceTimersByTimeAsync(0);
    expect(ended()).toBe(true);
    expect(last()).toEqual({ state: 'online', detail: 'holds no shard: 2 held by other machines' });
  });
});

describe('rule 5: shards Discord closed for good', () => {
  it.each([[4004, TOKEN], [4014, 'Discord refused the login (close code 4014): the bot asked for a privileged gateway intent that is not switched on, or not approved, for the application in the Discord Developer Portal. Switch it on there, then restart the bot.'], [4013, 'Discord closed the connection for good (code 4013 InvalidIntents)']])('close code %i', async (code, detail) => {
    await online();
    h.client.shard(0, Status.Disconnected, 'shardDisconnect', { code }, 0);
    expect(last()).toEqual({ state: 'waiting', detail });
  });

  it('is not said while another shard is still ready or connecting', async () => {
    await online();
    h.client.shard(1, Status.Ready);
    h.client.shard(0, Status.Disconnected, 'shardDisconnect', { code: 4014 }, 0);
    expect(last()).toEqual({ state: 'online' });
    h.client.shard(1, Status.Connecting, 'shardReconnecting', 1);
    expect(last()).toEqual({ state: 'starting' });
  });
});

describe('rule 6: a boot wait older than 30 s', () => {
  async function waitsThenEnds(detail: string, end: () => void): Promise<void> {
    const { ended } = await run();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sent.every(s => s.state === 'starting')).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(last()).toEqual({ state: 'waiting', detail });
    expect(ended()).toBe(false);
    end();
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    expect(ended()).toBe(true);
    expect(last()).toEqual({ state: 'starting' });
  }

  it('the data verdict, with the chooser reason when it has one', async () => {
    h.kind = 'postgres';
    h.dataState = 'starting';
    await waitsThenEnds('the database does not answer', () => { h.dataState = 'serving'; });
    h.waitReason = null;
  });

  it('the data verdict names what the chooser waits for', async () => {
    h.kind = 'postgres';
    h.dataState = 'starting';
    h.waitReason = 'no address answered';
    await waitsThenEnds('it waits for its database: no address answered', () => { h.dataState = 'serving'; });
  });

  it('the first renewal', async () => {
    h.kind = 'postgres';
    store.renewMode = new Error('connect ECONNREFUSED');
    await waitsThenEnds('it cannot take shards: the database did not renew its claims (unreachable)', () => { store.renewMode = 'ok'; });
  });

  it('the boot take', async () => {
    h.kind = 'postgres';
    store.takeMode = new Error('Query read timeout');
    await waitsThenEnds('it cannot take shards: the database did not answer the take (timeout)', () => { store.takeMode = 'ok'; });
  });

  it('each wait counts from its own first failed try', async () => {
    h.kind = 'postgres';
    h.dataState = 'starting';
    await run();
    await vi.advanceTimersByTimeAsync(25_000);
    h.dataState = 'serving';
    store.renewMode = new Error('connect ECONNREFUSED');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(last()).toEqual({ state: 'starting' });
    store.renewMode = 'ok';
    store.takeMode = new Error('Query read timeout');
    await vi.advanceTimersByTimeAsync(25_000);
    expect(last()).toEqual({ state: 'starting' });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(last()).toMatchObject({ state: 'waiting', detail: expect.stringContaining('the take') });
    store.takeMode = 'ok';
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
  });

  it('a promoted standby does not report the first renewal it waited for before', async () => {
    h.kind = 'postgres';
    store = standbyStore();
    store.renewMode = new Error('connect ECONNREFUSED');
    const channel = new FakeChannel();
    (await import('../../src/bot/internalSetup/fleet/shardBoot'))._setClaimStoreFactory(() => store);
    const { standbyMain } = await import('../../src/bot/internalSetup/fleet/standbyBoot');
    void standbyMain({
      env: standbyEnv(), storeFactory: () => store, channel, gateway: async () => gatewayAnswer(900), stop: () => undefined, log: lineLog().log,
    });
    await settle();
    const { getIngestService } = await import('../../src/bot/internalSetup/ingest/ingestService');
    expect(getIngestService().getClient()).toBeNull();
    store.renewMode = 'ok';
    await vi.advanceTimersByTimeAsync(T.renewMs);
    expect(getIngestService().getClient()).not.toBeNull();
    markDone(store);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(sent).toEqual([]);
    channel.deliver({ type: 'reshard:promoted' });
    await settle();
    expect(sent[0]).toEqual({ state: 'starting' });
  });

  it('the shared files', async () => {
    h.kind = 'postgres';
    h.backend = await postgresBackend(null);
    const { ended } = await run();
    await vi.advanceTimersByTimeAsync(35_000);
    expect(ended()).toBe(false);
    expect(last()).toMatchObject({ state: 'waiting', detail: expect.stringMatching(/^it waits for the database to bring the shared files up to date \(/) });
    (await import('../../src/bot/internalSetup/utils/sharedMirror')).stopSharedPass();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(last()).toEqual({ state: 'starting' });
  });
});
