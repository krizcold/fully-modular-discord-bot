import { EventEmitter } from 'events';
import { SimpleShardingStrategy } from '@discordjs/ws';
import { ApplicationFlagsBitField, GatewayIntentBits, REST } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _resetDiscordState, discordState, noteClient, startDiscordState } from '../../src/bot/internalSetup/fleet/discordState';
import { LeaseRuntime } from '../../src/bot/internalSetup/fleet/leaseRuntime';
import { IngestService } from '../../src/bot/internalSetup/ingest/ingestService';
import { applicationFlags, beginIntents, fetchApplicationFlags, switchedOff } from '../../src/bot/internalSetup/utils/privilegedIntents';
import { lastErrorLine } from '../../src/webui/managerReport';

// NB111: a login that Discord refuses for a gateway intent (close code 4014) is named with its cause and the step. A
// start that read the switches would ask for the same intents again, so its process stays; one that could not read them
// ends as before, and the next start reads them. The real LeaseRuntime and state over a login that a case scripts.

const { Guilds, GuildMembers, MessageContent } = GatewayIntentBits;
const REFUSED = 'Discord refused the login (close code 4014): the bot asked for the privileged gateway intents GuildMembers and MessageContent, and at least one of them is not switched on, or not approved, for the application in the Discord Developer Portal. Switch on Server Members Intent and Message Content Intent there, then restart the bot.';

let errors: string[];
let get: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  _resetDiscordState();
  beginIntents(null);
  errors = [];
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errors.push(a.map(String).join(' ')); });
  get = vi.spyOn(REST.prototype, 'get').mockResolvedValue({ flags: 0 });
  process.env.DISCORD_TOKEN = 'not-a-token';
});
afterEach(() => {
  _resetDiscordState();
  beginIntents(null);
  delete process.env.DISCORD_TOKEN;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Two shards, of which Discord closes the first during the login; answers what the process would end with. */
async function login(code: number | null, intents = Guilds | GuildMembers | MessageContent): Promise<{ ended: unknown; stops: string[] }> {
  const client: any = new EventEmitter();
  client.options = { intents };
  client.isReady = () => false;
  client.ws = { shards: new Map([[0, { id: 0, status: 5 }], [1, { id: 1, status: 3 }]]) };
  noteClient(client);
  const stops: string[] = [];
  let started = false;
  const runtime = new LeaseRuntime({
    setShardPlan: () => undefined,
    isStarted: () => started,
    start: async () => {
      started = true;
      if (code !== null) client.emit('shardDisconnect', { code }, 0);
      throw new Error('the login failed');
    },
    stop: async (reason: string) => { stops.push(reason); started = false; client.ws.shards.clear(); },
    getClient: () => client,
  } as any);
  await runtime.applyGrant({ processId: null, shardCount: 2, leases: [{ leaseId: 'l0', shardId: 0, claim: null }] });
  let ended: unknown = null;
  const seen = (reason: unknown) => { ended = reason; };
  const others = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  process.on('unhandledRejection', seen);
  try {
    runtime.setToken('not-a-token');
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  } finally {
    process.off('unhandledRejection', seen);
    for (const fn of others) process.on('unhandledRejection', fn as any);
  }
  return { ended, stops };
}

describe('Discord refuses the login for an intent', () => {
  it('a start that read the switches: the process stays, and the log and the state name the cause and the step', async () => {
    await applicationFlags();
    const { ended, stops } = await login(4014);
    expect(ended).toBeNull();
    expect(errors).toEqual([`[Shards] ${REFUSED}`]);
    expect(stops).toEqual(['Discord refused the login']);
    expect(discordState()).toEqual({ state: 'waiting', detail: REFUSED });
  });

  it('a start that never had to read them stays too', async () => {
    expect((await login(4014)).ended).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it("a start that could not read them: the process ends with the cause as its error, which the manager's report quotes", async () => {
    get.mockRejectedValue(new Error('401: Unauthorized'));
    await applicationFlags();
    const { ended, stops } = await login(4014);
    expect(ended).toBeInstanceOf(Error);
    expect((ended as Error).message).toBe(REFUSED);
    expect(stops).toEqual([]);
    const { formatWithOptions } = await import('util');
    const printed = formatWithOptions({}, '[Error] Uncaught exception; the bot process exits:', ended);
    expect(lastErrorLine([`[ERROR] ${printed}`])).toBe(`[Error] Uncaught exception; the bot process exits: Error: ${REFUSED}`);
  });

  it('the web UI process is told at once', async () => {
    await applicationFlags();
    const sent: any[] = [];
    const had = process.send;
    process.send = ((message: unknown) => { sent.push(message); return true; }) as any;
    try {
      startDiscordState();
      await login(4014);
    } finally {
      _resetDiscordState();
      process.send = had;
    }
    expect(sent[sent.length - 1]).toEqual({ type: 'discord:state', data: { state: 'waiting', detail: REFUSED } });
  });

  it('a read that failed at one start does not count for the next', async () => {
    get.mockRejectedValue(new Error('401: Unauthorized'));
    await applicationFlags();
    beginIntents(null);
    expect((await login(4014)).ended).toBeNull();
  });

  it.each([[4004], [null]])('a login that fails otherwise (close code %s) ends the process with its own error', async code => {
    await applicationFlags();
    const { ended, stops } = await login(code);
    expect((ended as Error).message).toBe('the login failed');
    expect(stops).toEqual([]);
  });

  it('names one privileged intent, and none when the bot asked for none', async () => {
    await login(4014, Guilds | MessageContent);
    expect(discordState().detail).toContain('asked for the privileged gateway intent MessageContent, which is not switched on, or not approved,');
    await login(4014, Guilds);
    expect(discordState().detail).toContain('asked for a privileged gateway intent that is not switched on, or not approved,');
  });
});

describe('Discord closes a shard for an intent after the login', () => {
  it('the log names the cause and the step once, whatever the number of shards', () => {
    const client: any = new EventEmitter();
    client.options = { intents: Guilds | GuildMembers | MessageContent };
    client.isReady = () => true;
    client.ws = { shards: new Map([[0, { id: 0, status: 5 }], [1, { id: 1, status: 5 }]]) };
    noteClient(client);
    client.emit('shardDisconnect', { code: 4004 }, 1);
    expect(errors).toEqual([]);
    client.emit('shardDisconnect', { code: 4014 }, 0);
    client.emit('shardDisconnect', { code: 4014 }, 1);
    expect(errors).toEqual([`[Shards] ${REFUSED}`]);
    expect(discordState()).toEqual({ state: 'waiting', detail: REFUSED });
  });
});

describe("the library's own login, closed by Discord with 4014", () => {
  it('reports the close before the login fails, so the cause is known; the process stays and REST keeps its token', async () => {
    get.mockResolvedValue({ url: 'wss://gateway.invalid', shards: 1, session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 } });
    let strategy: any;
    const ingest = new IngestService();
    ingest.setShardPlan([0], 1);
    const client = ingest.buildClient({
      intents: [Guilds, MessageContent],
      ws: {
        buildStrategy: (manager: any) => {
          // The shard waits here, before it opens a connection.
          manager.options.retrieveSessionInfo = () => new Promise(() => undefined);
          strategy = new SimpleShardingStrategy(manager);
          return strategy;
        },
      } as any,
    });
    const setToken = vi.spyOn(client.rest, 'setToken');
    noteClient(client);
    const runtime = new LeaseRuntime(ingest);
    await runtime.applyGrant({ processId: null, shardCount: 1, leases: [{ leaseId: 'l0', shardId: 0, claim: null }] });
    runtime.setToken('not-a-token');
    await vi.waitFor(() => expect(strategy?.shards.get(0)?.listenerCount('ready')).toBeGreaterThan(0));
    expect(discordState()).toEqual({ state: 'starting' });
    await strategy.shards.get(0).onClose(4014);
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0]).toMatch(/^\[Shards\] Discord refused the login \(close code 4014\): the bot asked for the privileged gateway intent MessageContent,/);
    await vi.waitFor(() => expect(ingest.isStarted()).toBe(false));
    await vi.waitFor(() => expect(setToken).toHaveBeenLastCalledWith('not-a-token'));
    expect(discordState()).toMatchObject({ state: 'waiting', detail: expect.stringContaining('close code 4014') });
  });
});

describe("the read of the application's flags", () => {
  it('waits 8 s at most, a rate limit included', async () => {
    vi.useFakeTimers();
    get.mockReturnValue(new Promise(() => undefined));
    let answer: number | null | undefined;
    void fetchApplicationFlags().then(flags => { answer = flags; });
    await vi.advanceTimersByTimeAsync(7_999);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(answer).toBeNull();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('(no answer within 8 s)'));
  });

  it('asks nothing without a token', async () => {
    process.env.DISCORD_TOKEN = ' ';
    expect(await fetchApplicationFlags()).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it.each([['GatewayPresence'], ['GatewayPresenceLimited']] as const)('takes %s for GuildPresences switched on', async flag => {
    get.mockResolvedValue({ flags: ApplicationFlagsBitField.Flags[flag] });
    expect(await switchedOff(['GuildPresences', 'GuildMembers'])).toEqual(['GuildMembers']);
  });

  it('is made once for a start, and again for the next', async () => {
    get.mockResolvedValue({ flags: ApplicationFlagsBitField.Flags.GatewayMessageContent });
    expect(await switchedOff(['MessageContent', 'GuildMembers', 'GuildMembers', 'Guilds'])).toEqual(['GuildMembers']);
    await switchedOff(['GuildPresences']);
    expect(get).toHaveBeenCalledTimes(1);
    beginIntents(null);
    await switchedOff(['GuildPresences']);
    expect(get).toHaveBeenCalledTimes(2);
  });
});
