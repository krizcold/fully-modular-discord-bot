import { EventEmitter } from 'events';
import { createRequire } from 'module';
import path from 'path';
import { Partials, REST } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// clientInitializer.ts's real runBot() with every module it starts a stand-in that records: the intents line of a
// login, the partials the built client gets, the reconnect notes on the shard events, the Postgres-only steps (the
// shared pass with the guild request pass, the module apply client), the module panels registered in the module's
// boot start window, and the intents line of a promoted standby whose sessions stayed.

const h = vi.hoisted(() => ({
  order: [] as string[],
  backend: null as unknown,
  modules: [] as any[],
  unloaded: new Set<any>(),
  context: {} as Record<string, unknown>,
  client: null as any,
  buildOptions: null as any,
  reconnects: 0,
  sharedPass: [] as unknown[],
  applyClients: [] as unknown[],
  providers: [] as any[],
  handed: new Map<string, unknown>(),
  openStarts: new Map<string, unknown>(),
  requestPass: () => undefined,
}));

vi.mock('dotenv/config', () => ({}));
vi.mock('../../src/utils/envLoader', async orig => ({ ...(await orig<any>()), loadCredentials: () => ({}) }));
vi.mock('../../src/bot/internalSetup/utils/getAllFiles', () => ({ default: () => [] }));
vi.mock('../../src/bot/internalSetup/utils/panelManager', () => ({
  getPanelManager: () => ({
    loadPanels: async () => undefined,
    registerPanel: (panel: any) => { h.order.push(`registerPanel ${panel.id}`); },
    recoverPanels: async () => undefined,
  }),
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
  getPaymentRegistry: () => ({ listAll: () => h.providers, get: () => undefined, on: () => undefined, off: () => undefined }),
}));
vi.mock('../../src/bot/internalSetup/utils/premiumManager', async orig => ({ ...(await orig<any>()), startPremiumTickers: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/moduleAutoUpdater', () => ({ startModuleAutoUpdater: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/moduleLoader', () => ({
  ModuleLoader: class {
    async loadAllModules() {
      return h.modules;
    }
  },
}));
vi.mock('../../src/bot/internalSetup/utils/moduleRegistry', () => ({
  getModuleRegistry: () => ({ setClient: () => undefined, getStats: () => ({ total: 0, byCategory: {} }), getAllModules: () => h.modules.filter(m => !h.unloaded.has(m)), getModule: (name: string) => h.modules.find(m => m.manifest.name === name && !h.unloaded.has(m)) }),
}));
vi.mock('../../src/bot/internalSetup/utils/configManager', async orig => ({ ...(await orig<any>()), ensureConfigPopulated: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/dataBackends/boot', async orig => ({
  ...(await orig<any>()),
  initDataBackendLayer: () => undefined,
  awaitDataStartupBarrier: async () => 'ready',
}));
vi.mock('../../src/bot/internalSetup/utils/dataManager', async orig => ({
  ...(await orig<any>()),
  addStopStep: () => undefined,
  addReleaseStep: () => undefined,
  getGuildDataBackend: () => h.backend,
  sweepGraveyard: async () => undefined,
}));
vi.mock('../../src/bot/internalSetup/utils/sharedOps', async orig => ({ ...(await orig<any>()), setupSharedOpsIPC: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/writerLock', async orig => ({ ...(await orig<any>()), reportWriterStage: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/sharedMirror', async orig => ({
  ...(await orig<any>()),
  bootShared: async () => 'ok',
  startSharedPass: (opts: unknown) => { h.order.push('sharedPass'); h.sharedPass.push(opts); },
  stopSharedPass: async () => undefined,
}));
vi.mock('../../src/bot/internalSetup/utils/moduleApply', async orig => ({
  ...(await orig<any>()),
  recoverModuleApplies: () => undefined,
  beginBootApplies: () => undefined,
  bootCompileModules: async () => undefined,
  bootLoadCheck: async (loaded: unknown) => loaded,
  setModuleApplyClient: (client: unknown) => { h.order.push('applyClient'); h.applyClients.push(client); },
}));
vi.mock('../../src/bot/internalSetup/utils/moduleCrashes', async orig => ({
  ...(await orig<any>()),
  bootStartOf: (name: string) => h.handed.get(name),
  openStarts: h.openStarts,
  openWindow: (start: any) => { h.order.push(`openWindow ${start.label}`); },
  closeWindow: (start: any) => { h.order.push(`closeWindow ${start.label}`); },
}));
vi.mock('../../src/bot/internalSetup/utils/maintenance', async orig => ({
  ...(await orig<any>()),
  decideBoot: async () => ({ mode: 'normal' }),
  setupMaintenanceIPCAtBoot: () => undefined,
  watchDataBackend: () => undefined,
  installMaintenanceGate: () => undefined,
  markDiscordStarted: () => undefined,
}));
vi.mock('../../src/bot/internalSetup/utils/dataBackends/mainDatabase', () => ({
  stopMainWatch: () => undefined,
  noteShardReconnect: () => { h.reconnects += 1; },
  setStepLayers: () => undefined,
}));
vi.mock('../../src/bot/internalSetup/fleet/guildRequests', () => ({
  guildRequestsStopStep: async () => undefined,
  requestGuildRequestPass: h.requestPass,
  startGuildRequestSweep: () => undefined,
}));
vi.mock('../../src/bot/internalSetup/utils/servingGate', async orig => ({ ...(await orig<any>()), stoppedServing: () => false }));
vi.mock('../../src/bot/internalSetup/fleet/shardBoot', async orig => ({
  ...(await orig<any>()),
  bootShards: async () => ({ ...h.context, startIngest: () => undefined }),
  getShardClaims: () => null,
  getLeaseRuntime: () => null,
}));

/** A discord.js Client as runBot uses it; emit only records (no 'clientReady' work runs), fire calls the listeners. */
function fakeClient(intents: number) {
  const events = new EventEmitter();
  const emitted: string[] = [];
  const client: any = {
    options: { intents },
    user: { tag: 'bot#0001' },
    isReady: () => true,
    on: (event: string, fn: (...a: any[]) => void) => { events.on(event, fn); return client; },
    once: (event: string, fn: (...a: any[]) => void) => { events.once(event, fn); return client; },
    emit: (event: string) => { emitted.push(event); return true; },
    fire: (event: string) => events.emit(event),
    emitted,
  };
  return client;
}

vi.mock('../../src/bot/internalSetup/ingest/ingestService', () => {
  const service = {
    buildClient: (options: { intents: number[] }) => {
      h.buildOptions = options;
      h.client = fakeClient(options.intents.reduce((a, b) => a | b, 0));
      return h.client;
    },
    adoptClient: (client: unknown) => { h.client = client; return client; },
    getClient: () => h.client,
    close: async () => undefined,
  };
  return { getIngestService: () => service, IngestService: class {} };
});

const DEFAULT_BITS = 1 | 2 | 512 | 32768 | 1024;
const DEFAULT_NAMES = ['Guilds', 'GuildMembers', 'GuildMessages', 'MessageContent', 'GuildMessageReactions'];

let logs: unknown[][];
let warns: string[], faults: string[];
beforeEach(() => {
  vi.resetModules();
  h.order.length = 0;
  h.backend = null;
  h.modules = [];
  h.unloaded.clear();
  h.context = {};
  h.client = null;
  h.buildOptions = null;
  h.reconnects = 0;
  h.sharedPass.length = 0;
  h.applyClients.length = 0;
  h.providers = [];
  h.handed.clear();
  h.openStarts.clear();
  logs = [];
  [warns, faults] = [[], []];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a); });
  for (const [level, lines] of [['warn', warns], ['error', faults]] as const) vi.spyOn(console, level).mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function run(opts: Record<string, unknown> = {}): Promise<void> {
  const ci = await import('../../src/bot/internalSetup/clientInitializer');
  await ci.runBot(opts as any);
}

async function postgres(): Promise<void> {
  const { PostgresBackend } = await import('../../src/bot/internalSetup/utils/dataBackends/postgresBackend');
  h.backend = Object.create(PostgresBackend.prototype);
}

function panelModule(name: string, displayName: string, panelIds: string[]) {
  return {
    manifest: { name, version: '1.0.0', displayName, description: 'a test module', author: 'a', category: 'misc' },
    path: `/modules/${name}`, events: new Map(), exports: new Map(), initialized: false, importedFiles: [], commands: [],
    panels: panelIds.map(id => ({ id })),
  } as any;
}

const loggedPlain = () => logs.map(a => a.map(String).join(' '));

describe('the login of a normal boot', () => {
  it('logs the intents it logs in with and builds the client with the message, reaction, user and member partials', async () => {
    await run();
    expect(logs).toContainEqual(['Logging in with intents:', DEFAULT_NAMES]);
    expect(h.buildOptions.partials).toEqual([Partials.Message, Partials.Reaction, Partials.User, Partials.GuildMember]);
    expect(h.buildOptions.intents.reduce((a: number, b: number) => a | b, 0)).toBe(DEFAULT_BITS);
  });

  it('a shardReady and a shardResume each note one reconnect to the main database watch', async () => {
    await run();
    expect(h.reconnects).toBe(0);
    h.client.fire('shardReady');
    expect(h.reconnects).toBe(1);
    h.client.fire('shardResume');
    expect(h.reconnects).toBe(2);
  });

  it('a file-mode boot starts no shared pass and hands no client to the module apply', async () => {
    await run();
    expect(h.sharedPass).toEqual([]);
    expect(h.applyClients).toEqual([]);
  });

  it("a Postgres boot starts the shared pass with the guild request pass and hands the built client to the module apply", async () => {
    await postgres();
    await run();
    expect(h.sharedPass).toHaveLength(1);
    expect((h.sharedPass[0] as any).guildRequests).toBe(h.requestPass);
    expect(h.applyClients).toEqual([h.client]);
  });
});

describe('NB119: the handlers a module registers while it loads', () => {
  it.each([['a login', false], ['a promoted standby', true]])('are on the client that serves after %s, and the only error line is the one for the event files this rig hides', async (_what, promoted) => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { registerButtonHandler } = await import('../../src/bot/internalSetup/events/interactionCreate/buttonHandler');
    const { registerModalHandler } = await import('../../src/bot/internalSetup/events/interactionCreate/modalSubmitHandler');
    const { registerDropdownHandler } = await import('../../src/bot/internalSetup/events/interactionCreate/dropdownHandler');
    const { registerReactionHandler } = await import('../../src/bot/internalSetup/events/messageReactionAdd/reactionHandler');
    const { registerReactionRemoveHandler } = await import('../../src/bot/internalSetup/events/messageReactionRemove/reactionRemoveHandler');
    const onLoad = async ({ client }: any) => {
      registerButtonHandler(client, 'nb119_button', async () => undefined);
      registerModalHandler(client, 'nb119_form', async () => undefined);
      registerDropdownHandler(client, 'nb119_menu', async () => undefined);
      registerReactionHandler(client, 'nb119', 'x', async () => undefined);
      registerReactionRemoveHandler(client, 'nb119_removed', 'x', async () => undefined);
    };
    h.modules = [{ ...panelModule('nb119', 'NB119', []), hooks: { onLoad } }];
    await run(promoted ? { client: fakeClient(1) } : {});
    expect([...h.client.buttonHandlers.keys()]).toEqual(['nb119_button']);
    expect([...h.client.modalHandlers.keys()]).toEqual(['nb119_form']);
    expect([...h.client.dropdownHandlers.keys()]).toEqual(['nb119_menu']);
    expect([...h.client.reactionHandlers.keys()]).toEqual(['nb119_x']);
    expect([...h.client.reactionRemoveHandlers.keys()]).toEqual(['nb119_removed']);
    expect(errors.mock.calls).toEqual([["[Event Loader] registerCommands file not found and no other 'clientReady' events found."]]);
    expect(warns.filter(w => w.startsWith('[!] '))).toEqual([]);
  });

  it('a registration on a client that got no maps is still an error, and the handler is kept', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { registerButtonHandler } = await import('../../src/bot/internalSetup/events/interactionCreate/buttonHandler');
    const client: any = {};
    registerButtonHandler(client, 'nb119_button', async () => undefined);
    expect(errors.mock.calls).toEqual([['[registerButtonHandler] client.buttonHandlers map not found! Initializing fallback.']]);
    expect(client.buttonHandlers.has('nb119_button')).toBe(true);
  });
});

describe("NB111: an intent that no module's manifest asks for and that is switched off", () => {
  const OFF = '[Intents] The bot does not ask Discord for the GuildMembers gateway intent: it is switched off for the application in the Discord Developer Portal. Boosts (premium) does not work without it. To use it, switch on Server Members Intent there, then restart the bot.';
  const asks = () => h.buildOptions.intents.reduce((a: number, b: number) => a | b, 0);
  const savedToken = process.env.DISCORD_TOKEN;
  let get: any;
  beforeEach(() => {
    process.env.DISCORD_TOKEN = 'not-a-token';
    get = vi.spyOn(REST.prototype, 'get').mockResolvedValue({ flags: 0 });
    h.providers = [{ displayName: 'Boosts', getRequiredIntents: () => ['GuildMembers'] }, { displayName: 'Other', getRequiredIntents: () => ['Guilds'] }];
  });
  afterEach(() => {
    if (savedToken === undefined) delete process.env.DISCORD_TOKEN;
    else process.env.DISCORD_TOKEN = savedToken;
  });

  it('is not asked for, and the log names it and what needs it', async () => {
    await run();
    expect(asks()).toBe(1);
    expect(faults.filter(w => w.startsWith('[Intents]'))).toEqual([OFF]);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('is asked for when it is on, and when the switches cannot be read', async () => {
    get.mockResolvedValue({ flags: 1 << 15 });
    await run();
    expect(asks()).toBe(1 | 2);
    expect([...warns, ...faults].filter(w => w.startsWith('[Intents]'))).toEqual([]);
    get.mockRejectedValue(new Error('no route'));
    await run();
    expect(asks()).toBe(1 | 2);
    expect(warns.filter(w => w.startsWith('[Intents]'))).toEqual([expect.stringContaining('(no route)')]);
  });

  it('on Postgres, no pass runs while the switches are read: it starts once the module apply has the client', async () => {
    await postgres();
    let answer: (value: unknown) => void = () => undefined;
    get.mockReturnValue(new Promise(resolve => { answer = resolve; }));
    const ran = run();
    await vi.waitFor(() => expect(get).toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(h.order).toEqual([]);
    answer({ flags: 0 });
    await ran;
    expect(h.order).toEqual(['applyClient', 'sharedPass']);
  });

  it('is logged with every payment provider that needs it', async () => {
    h.providers[1] = { displayName: 'Other', getRequiredIntents: () => ['GuildMembers'] };
    await run();
    expect(faults.filter(w => w.startsWith('[Intents]'))).toEqual([OFF.replace('Boosts (premium)', 'Boosts, Other (premium)')]);
  });

  it("alone among what is asked for, the bot's default intents do not take its place", async () => {
    h.providers.pop();
    await run();
    expect(asks()).toBe(0);
  });

  it('asked for by the start-up hook of a module: the module runs, and the login does not ask for it', async () => {
    h.providers = [];
    h.modules = [{ ...panelModule('delta', 'Delta', []), hooks: { requiredIntents: () => ['Guilds', 'MessageContent'] } }];
    await run();
    expect(asks()).toBe(1);
    expect(faults.filter(w => w.startsWith('[Intents]'))).toEqual([OFF.replace('GuildMembers', 'MessageContent').replace('Server Members', 'Message Content').replace('Boosts (premium) does not work without it. ', '')]);
  });
});

describe('a promoted standby with its Client', () => {
  const L20 = '[Shards] The modules ask for gateway intents ';
  const TAIL = ' that this process did not log in with; they apply at its next restart';
  const OFF = '[Intents] The bot does not ask Discord for the GuildMembers gateway intent: it is switched off for the application in the Discord Developer Portal. Boosts (premium) does not work without it. To use it, switch on Server Members Intent there, then restart the bot.';
  it.each([
    ['off', async () => ({ flags: 0 }), [OFF, `${L20}GuildVoiceStates${TAIL}`], []],
    ['on', async () => ({ flags: 1 << 15 }), [`${L20}GuildMembers, GuildVoiceStates${TAIL}`], []],
    ['unread', async () => { throw new Error('no route'); }, [`${L20}GuildMembers, GuildVoiceStates${TAIL}, GuildMembers only if switched on for the application in the Discord Developer Portal`], [expect.stringContaining('(no route)')]],
  ])("NB111: the start knows the adopted session's intents and says what an intent it lacks needs: switch %s", async (_what, flags, faultLines, warnLines) => {
    vi.spyOn(REST.prototype, 'get').mockImplementation(flags as any);
    h.context = { keptSessions: true };
    h.providers = [{ displayName: 'Boosts', getRequiredIntents: () => ['GuildMembers'] }, { displayName: 'Voice', getRequiredIntents: () => ['GuildVoiceStates'] }];
    vi.stubEnv('DISCORD_TOKEN', 'not-a-token');
    try {
      const adopted = fakeClient(1 | 512);
      await run({ client: adopted });
      expect(adopted.emitted).toEqual(['clientReady']);
      await vi.waitFor(() => expect([faults, warns].map(l => l.filter(w => /^\[(Intents|Shards)\]/.test(w)))).toEqual([faultLines, warnLines]));
    } finally {
      vi.unstubAllEnvs();
    }
    const { adoptedSession } = await import('../../src/bot/internalSetup/utils/privilegedIntents');
    expect(adoptedSession()!.bitfield).toBe(1 | 512);
  });

  it('NB111: the start does not wait for the switches of an intent the adopted session lacks', async () => {
    let answer: (value: unknown) => void = () => undefined;
    const get = vi.spyOn(REST.prototype, 'get').mockReturnValue(new Promise(resolve => { answer = resolve; }) as any);
    h.context = { keptSessions: true };
    h.providers = [{ displayName: 'Boosts', getRequiredIntents: () => ['GuildMembers'] }];
    vi.stubEnv('DISCORD_TOKEN', 'not-a-token');
    try {
      const adopted = fakeClient(1);
      let ended = false;
      const ran = run({ client: adopted }).then(() => { ended = true; });
      await vi.waitFor(() => expect(get).toHaveBeenCalled());
      await new Promise(resolve => setTimeout(resolve, 10));
      const before = { ended, emitted: [...adopted.emitted] };
      answer({ flags: 0 });
      await ran;
      expect(before).toEqual({ ended: true, emitted: ['clientReady'] });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('logs no intents line for the adopted client', async () => {
    const adopted = fakeClient(DEFAULT_BITS);
    await run({ client: adopted });
    expect(h.client).toBe(adopted);
    expect(loggedPlain().some(l => l.startsWith('Logging in with intents:'))).toBe(false);
  });

  it('whose sessions stayed and logged in with every intent the modules ask: no missing intents line', async () => {
    h.context = { keptSessions: true };
    const adopted = fakeClient(DEFAULT_BITS);
    await run({ client: adopted });
    expect(adopted.emitted).toEqual(['clientReady']);
    expect(faults.filter(w => w.startsWith('[Shards] The modules ask for gateway intents'))).toEqual([]);
  });
});

describe('NB125: the initializers after the login', () => {
  it('a command of no module runs, one that throws is logged under its name, and a module unloaded since runs nothing', async () => {
    const ran: string[] = [];
    const commands: Record<string, unknown> = {
      'guildPanel.ts': { name: 'guild-panel', initialize: () => { ran.push('guild-panel'); throw new Error('no room'); } },
      'systemPanel.ts': { name: 'system-panel', initialize: () => { ran.push('system-panel'); } },
    };
    // Node cannot load the framework's .ts files as they are, so its loader answers with commands of the same files.
    const { extensions } = createRequire(import.meta.url);
    const real = extensions['.ts'];
    extensions['.ts'] = (module, file) => { module.exports = commands[path.basename(file)] ?? {}; };
    vi.stubEnv('NODE_ENV', 'development');
    try {
      const withCommand = (name: string) => ({ ...panelModule(name, name, []), commands: [{ name: `${name}-cmd`, initialize: () => { ran.push(name); } }] });
      h.modules = [withCommand('gone'), withCommand('stays')];
      await run();
      expect(ran).toEqual([]);
      h.unloaded.add(h.modules[0]);
      h.client.fire('clientReady');
      await vi.waitFor(() => expect(loggedPlain()).toContain('[Initializer] Initialization complete.'));
      expect(ran).toEqual(['guild-panel', 'system-panel', 'stays']);
      expect(faults).toEqual(['[Initializer] Error running initialize function for module: guild-panel Error: no room']);
    } finally {
      vi.unstubAllEnvs();
      if (real) extensions['.ts'] = real;
      else delete extensions['.ts'];
    }
  });
});

describe('module panels at boot', () => {
  it("each panel is registered, logged and counted, inside the module's boot start window when that start is still open", async () => {
    const start = { label: 'alpha-start' };
    h.handed.set('alpha', start);
    h.openStarts.set('alpha', start);
    h.modules = [panelModule('alpha', 'Alpha', ['p1', 'p2'])];
    await run();
    expect(h.order.filter(o => /Window|registerPanel/.test(o))).toEqual([
      'openWindow alpha-start', 'registerPanel p1', 'registerPanel p2', 'closeWindow alpha-start',
    ]);
    const plain = loggedPlain();
    expect(plain).toContain("[Bot] Registered panel 'p1' from module 'Alpha'");
    expect(plain).toContain("[Bot] Registered panel 'p2' from module 'Alpha'");
    expect(plain).toContain('[Bot] Registered 2 module panels');
  });

  it('a handed start that is no longer the open one opens no window around the panels', async () => {
    h.handed.set('beta', { label: 'beta-old' });
    h.openStarts.set('beta', { label: 'beta-new' });
    h.modules = [panelModule('beta', 'Beta', ['q1'])];
    await run();
    expect(h.order.filter(o => /Window|registerPanel/.test(o))).toEqual(['registerPanel q1']);
    expect(loggedPlain()).toContain('[Bot] Registered 1 module panels');
  });

  it('NB133: a module that was unloaded meanwhile registers no panel', async () => {
    h.modules = [panelModule('gamma', 'Gamma', ['r1']), panelModule('delta', 'Delta', ['s1'])];
    h.unloaded.add(h.modules[0]);
    try {
      await run();
    } finally {
      h.unloaded.clear();
    }
    expect(h.order.filter(o => /registerPanel/.test(o))).toEqual(['registerPanel s1']);
  });

  it('a module the boot handed no start registers its panels with no window', async () => {
    h.modules = [panelModule('gamma', 'Gamma', ['r1'])];
    await run();
    expect(h.order.filter(o => /Window|registerPanel/.test(o))).toEqual(['registerPanel r1']);
  });
});
