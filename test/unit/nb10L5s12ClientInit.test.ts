import { describe, expect, it, vi } from 'vitest';

import { lostLines, unknownInteraction } from '../helpers/lostAnswer';

// NB10 stop order (the bot's stop step): it stops the samplers, closes the gateway (bounded, and a failed close is
// logged), and only then flushes the metric totals while the maintenance gate is open. clientInitializer runs its real
// main(); every module it starts is a stand-in, and the stop step it adds is captured and run.

const ctl = vi.hoisted(() => ({
  order: [] as string[],
  steps: [] as Array<() => Promise<void>>,
  close: (async () => undefined) as (reason: string) => Promise<void>,
  reported: [] as string[],
  client: null as unknown,
  listeners: new Map<string, (...args: unknown[]) => unknown>(),
  patreonClients: [] as unknown[],
}));

vi.mock('dotenv/config', () => ({}));
vi.mock('../../src/utils/envLoader', async orig => ({ ...(await orig<any>()), loadCredentials: () => ({}) }));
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
  getMetricsCollector: () => ({ seedTotals: () => undefined, flushTotals: () => { ctl.order.push('flushTotals'); } }),
}));
vi.mock('../../src/bot/internalSetup/utils/metrics/samplers', () => ({
  startSamplers: () => undefined,
  stopSamplers: () => { ctl.order.push('stopSamplers'); },
}));
vi.mock('../../src/bot/internalSetup/utils/ipcReloadHandler', () => ({ setupReloadIPCHandlers: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/ipcToggleHandler', () => ({ setupToggleIPCHandlers: () => undefined, applyAllDisabledStatesOnBoot: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/ipcNotificationHandler', () => ({ setupIPCNotificationHandler: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/subscriptionNotifier', () => ({ getSubscriptionNotifier: () => ({ setClient: () => undefined }) }));
vi.mock('../../src/bot/internalSetup/utils/payment/paymentRegistry', () => ({
  getPaymentRegistry: () => ({
    listAll: () => [],
    get: (id: string) => (id === 'patreon' ? { setClient: (client: unknown) => { ctl.patreonClients.push(client); } } : undefined),
    on: () => undefined,
    off: () => undefined,
  }),
}));
vi.mock('../../src/bot/internalSetup/utils/premiumManager', async orig => ({
  ...(await orig<any>()),
  startPremiumTickers: () => undefined,
  getPremiumManager: () => undefined,
}));
vi.mock('../../src/bot/internalSetup/utils/moduleAutoUpdater', () => ({ startModuleAutoUpdater: () => undefined }));
vi.mock('../../src/bot/internalSetup/fleet/shardBoot', () => ({ bootShards: async () => ({ startIngest: () => undefined }), getShardClaims: () => null }));
vi.mock('../../src/bot/internalSetup/ingest/ingestService', () => ({
  getIngestService: () => ({
    buildClient: () => {
      ctl.client = { once: () => undefined, on: (event: string, listener: (...args: unknown[]) => unknown) => { ctl.listeners.set(event, listener); }, user: null };
      return ctl.client;
    },
    close: (reason: string) => { ctl.order.push(`close ${reason}`); return ctl.close(reason); },
  }),
}));
vi.mock('../../src/bot/internalSetup/utils/moduleLoader', () => ({ ModuleLoader: class { async loadAllModules() { return []; } } }));
vi.mock('../../src/bot/internalSetup/utils/moduleRegistry', () => ({
  getModuleRegistry: () => ({ setClient: () => undefined, getStats: () => ({ total: 0, byCategory: {} }) }),
}));
vi.mock('../../src/bot/internalSetup/utils/configManager', async orig => ({ ...(await orig<any>()), ensureConfigPopulated: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/dataBackends/boot', async orig => ({ ...(await orig<any>()), initDataBackendLayer: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/dataManager', async orig => ({
  ...(await orig<any>()),
  addStopStep: (fn: () => Promise<void>) => { ctl.steps.push(fn); },
  getGuildDataBackend: () => null,
  sweepGraveyard: async () => undefined,
}));
vi.mock('../../src/bot/internalSetup/utils/sharedOps', async orig => ({ ...(await orig<any>()), setupSharedOpsIPC: () => undefined }));
vi.mock('../../src/bot/internalSetup/utils/maintenance', async orig => ({
  ...(await orig<any>()),
  decideBoot: async () => ({ mode: 'normal' }),
  setupMaintenanceIPCAtBoot: () => undefined,
  watchDataBackend: () => undefined,
  installMaintenanceGate: () => undefined,
  markDiscordStarted: () => undefined,
}));

let booted: Promise<() => Promise<void>> | null = null;
/** Boots clientInitializer once and answers the drain's stop step (the first of two; the second aborts a backup take). */
function stopStep(): Promise<() => Promise<void>> {
  booted ??= (async () => {
    const realSend = process.send;
    const role = process.env.BOT_PROCESS_ROLE;
    process.env.BOT_PROCESS_ROLE = 'bot';
    // Its event handlers are then the .ts files of src, which are there without a build.
    vi.stubEnv('NODE_ENV', 'development');
    (process as any).send = (message: any) => {
      if (message?.type === 'data:writer') ctl.reported.push(message.data.stage);
      return true;
    };
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      void (await import('../../src/bot/internalSetup/clientInitializer')).main().catch(console.error);
      await vi.waitFor(() => expect(ctl.reported).toContain('guild'), { interval: 5 });
      await vi.waitFor(() => expect(ctl.steps).toHaveLength(2), { interval: 5 });
    } finally {
      (process as any).send = realSend;
      vi.unstubAllEnvs();
      if (role === undefined) delete process.env.BOT_PROCESS_ROLE;
      else process.env.BOT_PROCESS_ROLE = role;
    }
    return ctl.steps[0];
  })();
  return booted;
}

/** Runs the step, failing when it has not settled within the bound. */
async function runWithin(step: () => Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'late'>(resolve => { timer = setTimeout(() => resolve('late'), ms); });
  const outcome = await Promise.race([step().then(() => 'done' as const), late]);
  clearTimeout(timer);
  expect(outcome).toBe('done');
}

it('NB123: an interaction whose handlers threw and whose member could not be told leaves one line', async () => {
  await stopStep();
  await vi.waitFor(() => expect(ctl.listeners.has('interactionCreate')).toBe(true), { interval: 5 });
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const lines = lostLines();
  let tries = 0;
  await ctl.listeners.get('interactionCreate')!({
    commandName: 'ping', isRepliable: () => true, replied: false, deferred: false,
    reply: async () => { tries += 1; throw unknownInteraction(); },
  });
  expect(tries).toBeGreaterThan(0);
  expect(lines()).toEqual(['[Interaction] Discord refused the answer to an interaction (command ping): Unknown interaction (10062)']);
  error.mockRestore();
  vi.mocked(console.warn).mockRestore();
});

describe('the bot stop step', () => {
  it('stops the samplers, closes the gateway shutting down, then flushes the metric totals', async () => {
    const step = await stopStep();
    ctl.order.length = 0;
    ctl.close = async () => undefined;
    await runWithin(step, 1000);
    expect(ctl.order).toEqual(['stopSamplers', 'close shutting down', 'flushTotals']);
  });

  it('a gateway close that fails is logged and the step goes on to the flush', async () => {
    const step = await stopStep();
    ctl.order.length = 0;
    const failure = new Error('gateway refused');
    ctl.close = async () => { throw failure; };
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await runWithin(step, 1000);
      expect(warns).toHaveBeenCalledWith('[clientInitializer] Could not close the gateway on shutdown:', failure);
      expect(ctl.order).toEqual(['stopSamplers', 'close shutting down', 'flushTotals']);
    } finally {
      warns.mockRestore();
    }
  });
});

describe('the Patreon provider gets the client', () => {
  it("main() hands the bot's client to the Patreon provider, which asks Discord with it who owns a server (sheet P7, 4.3; fails on a build without that wiring)", async () => {
    await stopStep();
    expect(ctl.patreonClients).toHaveLength(1);
    expect(ctl.patreonClients[0]).toBe(ctl.client);
  });
});
