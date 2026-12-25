import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { GatewayIntentBits, REST } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB120: the client a module's hooks get. clientInitializer.ts's real runBot() loads module folders from the disk with
// the real loader, registry and reloader; the login, the panels and the other services are stand-ins. Every hook logs
// what it was given, and the module keeps the client of its onLoad and asks it for its servers, as a clock does.

const h = vi.hoisted(() => ({
  manifests: [] as string[],
  order: [] as string[],
  context: {} as Record<string, unknown>,
  client: null as any,
  barrier: Promise.resolve() as Promise<void>,
}));

vi.mock('dotenv/config', () => ({}));
vi.mock('../../src/utils/envLoader', async orig => ({ ...(await orig<any>()), loadCredentials: () => ({}) }));
vi.mock('../../src/bot/internalSetup/utils/pathHelpers', async orig => ({ ...(await orig<any>()), findModuleManifests: () => h.manifests }));
vi.mock('../../src/bot/internalSetup/utils/getAllFiles', () => ({ default: () => [] }));
vi.mock('../../src/bot/internalSetup/utils/panelManager', () => ({
  getPanelManager: () => ({ loadPanels: async () => undefined, registerPanel: () => undefined, unregisterPanel: () => undefined, recoverPanels: async () => { h.order.push('recoverPanels'); } }),
}));
vi.mock('../../src/bot/internalSetup/utils/commandUtils', () => ({ reRegisterSlashCommands: async () => null }));
vi.mock('../../src/bot/internalSetup/utils/ipcPanelHandler', () => ({ setupPanelIPCHandlers: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/ipcCommandHandler', () => ({ setupCommandIPCHandlers: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/ipcDataHandler', () => ({ setupDataIPCHandlers: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/accessLogChannel', () => ({ setupAccessLogChannel: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/ipcMetricsHandler', () => ({ markMetricsReady: () => undefined, setupMetricsIPCHandlers: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/ipcFleetHandler', () => ({ setupFleetIPCHandlers: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/metrics/metricsCollector', () => ({
  getMetricsCollector: () => ({ isEnabled: () => false, seedTotals: () => undefined, flushTotals: () => undefined, dropModule: () => undefined }),
}));
vi.mock('../../src/bot/internalSetup/utils/metrics/samplers', () => ({ startSamplers: () => undefined, stopSamplers: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/ipcReloadHandler', () => ({ setupReloadIPCHandlers: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/ipcToggleHandler', () => ({ setupToggleIPCHandlers: () => undefined, applyAllDisabledStatesOnBoot: () => undefined, applyComponentToggleState: async () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/ipcNotificationHandler', () => ({ setupIPCNotificationHandler: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/subscriptionNotifier', () => ({ getSubscriptionNotifier: () => ({ setClient: () => undefined }) }));
vi.mock('../../src/bot/internalSetup/utils/payment/paymentRegistry', () => ({
  getPaymentRegistry: () => ({ listAll: () => [], get: () => undefined, on: () => undefined, off: () => undefined }),
}));
vi.mock('../../src/bot/internalSetup/utils/premiumManager', async orig => ({ ...(await orig<any>()), startPremiumTickers: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/moduleAutoUpdater', () => ({ startModuleAutoUpdater: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/configManager', async orig => ({ ...(await orig<any>()), ensureConfigPopulated: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/dataBackends/boot', async orig => ({
  ...(await orig<any>()),
  initDataBackendLayer: () => undefined,
  awaitDataStartupBarrier: async () => { await h.barrier; },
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
vi.mock('../../src/bot/internalSetup/utils/sharedMirror', async orig => ({ ...(await orig<any>()), bootShared: async () => 'ok' }));
vi.mock('../../src/bot/internalSetup/utils/maintenance', async orig => ({
  ...(await orig<any>()),
  decideBoot: async () => ({ mode: 'normal' }),
  setupMaintenanceIPCAtBoot: () => undefined,
  watchDataBackend: () => undefined,
  installMaintenanceGate: () => undefined,
  markDiscordStarted: () => undefined,
}));
vi.mock('../../src/bot/internalSetup/fleet/guildRequests', () => ({
  guildRequestsStopStep: async () => undefined,
  requestGuildRequestPass: () => undefined,
  startGuildRequestSweep: () => undefined,
}));
vi.mock('../../src/bot/internalSetup/utils/servingGate', async orig => ({ ...(await orig<any>()), stoppedServing: () => false }));
vi.mock('../../src/bot/internalSetup/fleet/shardBoot', async orig => ({
  ...(await orig<any>()),
  bootShards: async () => ({ ...h.context, startIngest: () => { h.order.push('startIngest'); } }),
  getShardClaims: () => null,
  getLeaseRuntime: () => null,
}));

/** A discord.js Client as runBot and the modules use it; login() is the ready of its gateway sessions. */
function fakeClient(intents: number) {
  const events = new EventEmitter();
  const client: any = {
    options: { intents },
    user: { tag: 'bot#0001' },
    guilds: { cache: new Map() },
    readyTimestamp: null,
    isReady: () => client.readyTimestamp !== null,
    on: (event: string, fn: (...a: any[]) => void) => { events.on(event, fn); return client; },
    once: (event: string, fn: (...a: any[]) => void) => { events.once(event, fn); return client; },
    removeListener: (event: string, fn: (...a: any[]) => void) => { events.removeListener(event, fn); return client; },
    emit: (event: string, ...a: unknown[]) => events.emit(event, ...a),
    login: () => {
      client.guilds.cache.set('g1', {});
      client.readyTimestamp = 1;
    },
  };
  return client;
}

vi.mock('../../src/bot/internalSetup/ingest/ingestService', () => {
  const service = {
    buildClient: (options: { intents: number[] }) => {
      const bits = options.intents.reduce((a, b) => a | b, 0);
      h.order.push('buildClient');
      h.client = fakeClient(bits);
      return h.client;
    },
    adoptClient: (client: unknown) => { h.client = client; return client; },
    getClient: () => h.client,
    close: async () => undefined,
  };
  return { getIngestService: () => service, IngestService: class {} };
});

const HOOKS = (name: string, extra = '') => `
const g = (globalThis as any).__nb120;
let kept: any = null;
export function onLoad(ctx: any) {
  kept = ctx.client;
  g.hooks.push(['onLoad', ctx.manifest.name, ctx.client]);
  g.order.push('${name} onLoad');
  g.registerButtonHandler(ctx.client, '${name}_button', async () => undefined);
  g.servers['${name}'] = () => kept.guilds.cache.size;
}
export function onReady(ctx: any) {
  g.hooks.push(['onReady', ctx.manifest.name, ctx.client]);
  g.order.push('${name} onReady');
}
${extra}`;
const COMMAND = (name: string) => `export default { name: '${name}-cmd', description: 'd', initialize: () => { (globalThis as any).__nb120.order.push('${name} initialize'); } };\n`;

let root = '';
let hooks: Array<[string, string, unknown]>;
let servers: Record<string, () => number>;
let lines: string[];
const savedToken = process.env.DISCORD_TOKEN;

function moduleFolder(name: string, opts: { requiredIntents?: string[]; extra?: string } = {}): void {
  const dir = path.join(root, name);
  const manifest = { name, displayName: name, version: '1.0.0', description: 'd', author: 'a', category: 'misc', ...(opts.requiredIntents ? { requiredIntents: opts.requiredIntents } : {}) };
  fs.mkdirSync(path.join(dir, 'commands'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'module.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir, 'hooks.ts'), HOOKS(name, opts.extra));
  fs.writeFileSync(path.join(dir, 'commands', 'go.ts'), COMMAND(name));
  h.manifests.push(path.join(dir, 'module.json'));
}

/** A module that starts from its clientReady event and, for a later load, from an onReady that asks whether the bot is logged in. */
function twoStartsFolder(name: string): void {
  moduleFolder(name);
  const dir = path.join(root, name);
  fs.writeFileSync(path.join(dir, 'hooks.ts'), `export function onReady(ctx: any) { if (ctx.client.isReady()) (globalThis as any).__nb120.order.push('${name} started by onReady'); }\n`);
  fs.mkdirSync(path.join(dir, 'events', 'clientReady'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'events', 'clientReady', 'start.ts'), `export default function start() { (globalThis as any).__nb120.order.push('${name} started by clientReady'); }\n`);
}

const startsOf = (name: string) => h.order.filter(o => o.startsWith(`${name} started`));

function gate(): { promise: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { promise, open };
}

async function run(opts: Record<string, unknown> = {}): Promise<void> {
  const ci = await import('../../src/bot/internalSetup/clientInitializer');
  const { registerButtonHandler } = await import('../../src/bot/internalSetup/events/interactionCreate/buttonHandler');
  (globalThis as any).__nb120.registerButtonHandler = registerButtonHandler;
  await ci.runBot(opts as any);
}

/** The gateway sessions become ready, and the work of the clientReady handler ends. */
async function login(): Promise<void> {
  h.client.login();
  h.client.emit('clientReady', h.client);
  await vi.waitFor(() => expect(h.order).toContain('recoverPanels'));
}

async function load(name: string) {
  const { loadModuleUnmarked } = await import('../../src/bot/internalSetup/utils/moduleReloader');
  return loadModuleUnmarked(h.client, name);
}

const given = () => hooks.map(([hook, name, client]) => [hook, name, client === h.client ? 'the client that serves' : 'another client']);

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('NODE_ENV', 'development');
  delete process.env.DISCORD_TOKEN;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nb120-'));
  h.manifests = [];
  h.order.length = 0;
  h.context = {};
  h.client = null;
  h.barrier = Promise.resolve();
  hooks = [];
  servers = {};
  lines = [];
  (globalThis as any).__nb120 = { hooks, servers, order: h.order };
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (savedToken === undefined) delete process.env.DISCORD_TOKEN;
  else process.env.DISCORD_TOKEN = savedToken;
  delete (globalThis as any).__nb120;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('the client a hook gets at a start of the bot', () => {
  it('a module that keeps the client of its onLoad has the one that logs in, and sees its servers', async () => {
    moduleFolder('nb120a');
    await run();
    await login();
    expect(servers.nb120a()).toBe(1);
    expect(given()).toEqual([['onLoad', 'nb120a', 'the client that serves'], ['onReady', 'nb120a', 'the client that serves']]);
    expect([...h.client.buttonHandlers].map(([id, info]) => [id, info._moduleName])).toEqual([['nb120a_button', 'nb120a']]);
  });

  it('a promoted standby gives its modules the client it adopted', async () => {
    moduleFolder('nb120b');
    const adopted = fakeClient(1);
    adopted.login();
    h.context = { keptSessions: true };
    await run({ client: adopted });
    await vi.waitFor(() => expect(h.order).toContain('recoverPanels'));
    expect(h.client).toBe(adopted);
    expect(servers.nb120b()).toBe(1);
    expect(given()).toEqual([['onLoad', 'nb120b', 'the client that serves'], ['onReady', 'nb120b', 'the client that serves']]);
  });

  it('a promoted standby whose sessions are rebuilt gives its modules onReady at the login of the new ones', async () => {
    moduleFolder('nb120n');
    const adopted = fakeClient(1);
    adopted.login();
    await run({ client: adopted });
    expect(given()).toEqual([['onLoad', 'nb120n', 'the client that serves']]);
    await login();
    expect(given().slice(1)).toEqual([['onReady', 'nb120n', 'the client that serves']]);
  });

  it('a module with a clientReady event starts once at a start, from that event, and from onReady at a later load', async () => {
    twoStartsFolder('nb120o');
    await run();
    await login();
    expect(startsOf('nb120o')).toEqual(['nb120o started by clientReady']);
    h.order.length = 0;
    expect(await load('nb120o')).toMatchObject({ success: true });
    expect(startsOf('nb120o')).toEqual(['nb120o started by onReady']);
  });

  it('a module with a clientReady event starts once in a promoted standby', async () => {
    twoStartsFolder('nb120p');
    const adopted = fakeClient(1);
    adopted.login();
    h.context = { keptSessions: true };
    await run({ client: adopted });
    await vi.waitFor(() => expect(h.order).toContain('recoverPanels'));
    expect(startsOf('nb120p')).toEqual(['nb120p started by clientReady']);
  });

  it('the intents are read before the client is built, onLoad runs before the login and onReady after it, before the initializers', async () => {
    moduleFolder('nb120c', { requiredIntents: ['GuildVoiceStates'], extra: "export function requiredIntents() { g.order.push('nb120c requiredIntents'); return ['GuildMessages']; }\n" });
    moduleFolder('nb120d');
    await run();
    expect(h.order).toEqual(['nb120c requiredIntents', 'buildClient', 'nb120c onLoad', 'nb120d onLoad', 'startIngest']);
    expect(h.client.options.intents).toBe(GatewayIntentBits.GuildVoiceStates | GatewayIntentBits.GuildMessages);
    h.order.length = 0;
    await login();
    expect(h.order).toEqual(['nb120c onReady', 'nb120d onReady', 'nb120c initialize', 'nb120d initialize', 'recoverPanels']);
  });

  it('a module whose intent is switched off is left out and none of its hooks runs; the others get the client', async () => {
    process.env.DISCORD_TOKEN = 'not-a-token';
    vi.spyOn(REST.prototype, 'get').mockResolvedValue({ flags: 0 });
    moduleFolder('nb120e', { requiredIntents: ['MessageContent'] });
    moduleFolder('nb120f', { requiredIntents: ['Guilds'] });
    await run();
    await login();
    expect(h.client.options.intents).toBe(GatewayIntentBits.Guilds);
    expect(given()).toEqual([['onLoad', 'nb120f', 'the client that serves'], ['onReady', 'nb120f', 'the client that serves']]);
    expect(lines.filter(l => l.includes('nb120e 1.0.0 is not loaded on this machine yet'))).toHaveLength(1);
  });

  it('an onReady that throws is logged, and the initializers and the other modules go on', async () => {
    moduleFolder('nb120g');
    moduleFolder('nb120h');
    fs.writeFileSync(path.join(root, 'nb120g', 'hooks.ts'), "export function onReady() { throw new Error('boom'); }\n");
    await run();
    await login();
    expect(lines).toContain('[ModuleLoader] onReady hook failed for nb120g: Error: boom');
    expect(h.order.slice(-4)).toEqual(['nb120h onReady', 'nb120g initialize', 'nb120h initialize', 'recoverPanels']);
  });
});

describe('the client a hook gets when a module loads while the bot runs', () => {
  it('after the login: onLoad and onReady run at once with the client that serves', async () => {
    moduleFolder('nb120i');
    await run();
    await login();
    hooks.length = 0;
    expect(await load('nb120i')).toMatchObject({ success: true });
    moduleFolder('nb120j');
    expect(await load('nb120j')).toMatchObject({ success: true });
    expect(given()).toEqual(['nb120i', 'nb120j'].flatMap(name => [['onLoad', name, 'the client that serves'], ['onReady', name, 'the client that serves']]));
    expect([servers.nb120i(), servers.nb120j()]).toEqual([1, 1]);
  });

  it('before the login: onReady waits for it and runs once, for the copy that is loaded', async () => {
    moduleFolder('nb120k');
    await run();
    expect(await load('nb120k')).toMatchObject({ success: true });
    moduleFolder('nb120l');
    expect(await load('nb120l')).toMatchObject({ success: true });
    expect(given().map(([hook, name]) => `${name} ${hook}`)).toEqual(['nb120k onLoad', 'nb120k onLoad', 'nb120l onLoad']);
    hooks.length = 0;
    await login();
    expect(given()).toEqual([['onReady', 'nb120k', 'the client that serves'], ['onReady', 'nb120l', 'the client that serves']]);
  });

  it('between the login and the start of its modules: onReady runs at the load and not a second time', async () => {
    moduleFolder('nb120m');
    const barrier = gate();
    h.barrier = barrier.promise;
    await run();
    h.client.login();
    h.client.emit('clientReady', h.client);
    expect(await load('nb120m')).toMatchObject({ success: true });
    const readied = () => given().filter(([hook]) => hook === 'onReady');
    expect(readied()).toEqual([['onReady', 'nb120m', 'the client that serves']]);
    barrier.open();
    await vi.waitFor(() => expect(h.order).toContain('recoverPanels'));
    expect(readied()).toHaveLength(1);
  });

  it('with its onLoad still running when the bot logs in: onReady runs once, after that onLoad ended', async () => {
    await run();
    const onLoad = gate();
    (globalThis as any).__nb120.onLoad = onLoad.promise;
    moduleFolder('nb120q');
    fs.writeFileSync(path.join(root, 'nb120q', 'hooks.ts'), `
const g = (globalThis as any).__nb120;
export async function onLoad() { g.order.push('onLoad begins'); await g.onLoad; g.order.push('onLoad ended'); }
export function onReady() { g.order.push('onReady'); }
`);
    const loaded = load('nb120q');
    await vi.waitFor(() => expect(h.order).toContain('onLoad begins'));
    await login();
    onLoad.open();
    expect(await loaded).toMatchObject({ success: true });
    expect(h.order.filter(o => o.startsWith('on'))).toEqual(['onLoad begins', 'onLoad ended', 'onReady']);
  });
});
