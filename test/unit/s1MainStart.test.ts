import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// S1 lane 1 (webui-rework/S1.md decision 5): startWebUI resolves when a listener did not open, and logs each
// refusal itself. Through the real src/index.ts main(): no line then claims that the web UI started.

const h = vi.hoisted(() => ({ socket: false, network: false }));
const safety = vi.hoisted(() => ({ recordCrash: () => undefined, isInSafeMode: () => false, getStatus: () => ({}), validateHealth: () => () => undefined }));
vi.mock('tsconfig-paths', () => ({ register: () => undefined }));
vi.mock('dotenv/config', () => ({}));
vi.mock('../../src/webui/utils/logCapture', () => ({ initLogCapture: () => undefined }));
vi.mock('../../src/utils/updateSafety', () => ({ getSafetyManager: () => safety }));
vi.mock('../../src/webui', () => ({
  startWebUI: async () => ({ socket: { listening: h.socket }, network: { listening: h.network } }),
  flushBeforeExit: async () => undefined,
}));
vi.mock('../../src/webui/botManager', async orig => {
  const real = await orig<typeof import('../../src/webui/botManager')>();
  class StandInBotManager extends real.BotManager {
    runLocalOp(): any {
      return new Promise(() => undefined);
    }
    async start(): Promise<any> {
      return { success: false, reason: 'credentials_missing' };
    }
  }
  return { ...real, BotManager: StandInBotManager };
});

const logs: string[] = [];

async function runMain(): Promise<void> {
  vi.resetModules();
  await import('../../src/index');
  await vi.waitFor(() => expect(logs.some(l => l.includes('System Ready'))).toBe(true), { timeout: 15_000, interval: 20 });
}

beforeAll(() => {
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
  vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  const realOn = process.on.bind(process);
  vi.spyOn(process, 'on').mockImplementation(((event: string, handler: (...a: any[]) => unknown) => {
    if (event === 'SIGTERM' || event === 'SIGINT' || event === 'exit') return process;
    return realOn(event as any, handler);
  }) as typeof process.on);
});

beforeEach(() => {
  logs.length = 0;
});

afterAll(() => {
  vi.restoreAllMocks();
});

describe('src/index.ts main() after startWebUI resolved', () => {
  it.each([
    ['neither listener opened', false, false],
    ['only the smdb socket opened', true, false],
    ['only the network port opened', false, true],
  ])('%s: no line says the web UI started', async (_name, socket, network) => {
    h.socket = socket;
    h.network = network;
    await runMain();
    expect(logs.filter(l => /Web-UI started/i.test(l))).toEqual([]);
  }, 30_000);
});
