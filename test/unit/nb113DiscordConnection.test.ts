import dns from 'dns';
import http from 'http';
import net from 'net';
import { once } from 'events';
import { Client, REST } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

vi.mock('../../src/bot/internalSetup/utils/dataManager', async orig => ({
  ...(await orig<object>()),
  stopProcess: () => undefined,
}));

import { setBackendKind } from '../helpers/backendKind';
import { rawButton } from '../helpers/gateRig';
import { IngestService } from '../../src/bot/internalSetup/ingest/ingestService';
import { installReplyGate } from '../../src/bot/internalSetup/utils/dataBackends/replyGate';
import { discordAgent } from '../../src/bot/internalSetup/utils/discordAgent';
import {
  _resetMaintenance, _setMaintenanceSender, _setMaintenanceTiming, answerInMaintenance, runMaintenanceBoot,
} from '../../src/bot/internalSetup/utils/maintenance';

// NB113: an interaction's answer reuses an idle connection to Discord, and a connect that hangs gets a second try
// inside Discord's 3 seconds. The server is this process's own, and no case asks a real resolver for a name.

const HOST = 'discord.test';
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const realSend = process.send;
const cleanups: Array<() => unknown> = [];
let warn: MockInstance<typeof console.warn>;
beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(async () => {
  const failures: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup(); } catch (error) { failures.push(error); }
  }
  _resetMaintenance();
  _setMaintenanceSender(null);
  (process as { send?: unknown }).send = realSend;
  // A dns.lookup stub left in place would hang the next case's server, whose listen() looks its address up.
  vi.restoreAllMocks();
  if (failures.length > 0) throw failures[0];
});

/** Stands in for Discord. It sends no Keep-Alive header, so the client's own idle time decides. */
async function discord(status = 200, body: object = {}) {
  const seen = { opened: 0, open: 0, requests: [] as string[], port: 0 };
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.requests.push(`${req.method} ${req.url}`);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  server.keepAliveTimeout = 0;
  server.on('connection', socket => {
    seen.opened += 1;
    seen.open += 1;
    socket.on('close', () => { seen.open -= 1; });
  });
  cleanups.push(() => new Promise(resolve => {
    server.closeAllConnections();
    server.close(() => resolve(undefined));
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  seen.port = (server.address() as net.AddressInfo).port;
  return seen;
}

/** Each lookup in turn: answered after so many ms, never answered (null), or refused as an unknown name. */
function resolver(script: Array<number | null | 'ENOTFOUND'>) {
  const calls: string[] = [];
  const timers: NodeJS.Timeout[] = [];
  cleanups.push(() => timers.forEach(clearTimeout));
  vi.spyOn(dns, 'lookup').mockImplementation(((host: string, _options: unknown, cb: (...args: unknown[]) => void) => {
    const step = script[Math.min(calls.length, script.length - 1)];
    calls.push(host);
    if (step === null) return;
    if (step === 'ENOTFOUND') {
      setImmediate(() => cb(Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND', syscall: 'getaddrinfo', hostname: host })));
      return;
    }
    timers.push(setTimeout(() => cb(null, [{ address: '127.0.0.1', family: 4 }]), step));
  }) as unknown as typeof dns.lookup);
  return calls;
}

const gateway = async (): Promise<Client> => new IngestService().buildClient({ intents: [] }, installReplyGate);

async function maintenance(): Promise<Client> {
  (process as { send?: unknown }).send = undefined;
  setBackendKind('postgres');
  _setMaintenanceSender(() => undefined);
  _setMaintenanceTiming({ filePollMs: 600_000 });
  const client = await runMaintenanceBoot({ cause: 'hook', message: 'm' }, {
    shardRecord: () => ({ shardCount: 1, shardIds: [0], processId: 'p', at: '' }),
    login: async () => undefined,
    retryMs: 600_000,
  });
  return client!;
}

const BUILDERS = [['the gateway client', gateway], ['the maintenance client', maintenance]] as const;

function closedAfter<T extends { destroy(): unknown } | null | undefined>(agent: T): T {
  cleanups.push(() => agent?.destroy());
  return agent;
}

/** The client the bot built, its REST calls sent to this process's server. */
async function aimed(build: () => Promise<Client>, port: number, host = HOST): Promise<Client> {
  const client = await build();
  cleanups.push(() => client.destroy());
  closedAfter(client.options.rest!.agent!);
  client.rest.options.api = `http://${host}:${port}/api`;
  return client;
}

const answer = (rest: REST) => rest.post('/interactions/900/secret-token/callback', { auth: false, body: { type: 6 } });

/** Hands the client a real button press and returns the interaction. */
function press(client: Client, id: string): any {
  let got: any;
  client.once('interactionCreate', interaction => { got = interaction; });
  (client as unknown as { actions: { InteractionCreate: { handle(data: unknown): void } } }).actions.InteractionCreate.handle(rawButton(id));
  return got;
}

const connectLines = () => warn.mock.calls.map(call => String(call[0])).filter(line => line.startsWith('[Interaction]'));

describe.each(BUILDERS)('%s', (_name, build) => {
  it('is built with its own agent and otherwise with the REST options discord.js gives', async () => {
    const client = await build();
    cleanups.push(() => client.destroy());
    closedAfter(client.options.rest!.agent!);
    const plain = new Client({ intents: [] });
    cleanups.push(() => plain.destroy());
    const { agent, ...rest } = client.options.rest!;
    const { agent: none, ...defaults } = plain.options.rest!;
    expect(none).toBeNull();
    expect(agent).toEqual(expect.objectContaining({ dispatch: expect.any(Function) }));
    expect((client.rest as unknown as { agent: unknown }).agent).toBe(agent);
    expect(rest).toEqual(defaults);
    expect(rest).toMatchObject({ timeout: 15_000, retries: 3, globalRequestsPerSecond: 50 });
  });

  it('answers on the connection of its last request after an idle gap that closes a default one', async () => {
    const [ours, theirs] = [await discord(), await discord()];
    const client = await aimed(build, ours.port, '127.0.0.1');
    const plain = new REST({ api: `http://127.0.0.1:${theirs.port}/api` });
    await Promise.all([answer(client.rest), answer(plain)]);
    await sleep(6_000);
    await Promise.all([answer(client.rest), answer(plain)]);
    expect(theirs).toMatchObject({ opened: 2, requests: { length: 2 } });
    expect(ours).toMatchObject({ opened: 1, requests: { length: 2 } });
  });

  it('answers inside 3 seconds when the first connect hangs, and sends the answer once', async () => {
    const server = await discord();
    const lookups = resolver([null, 0]);
    const client = await aimed(build, server.port);
    const start = performance.now();
    await expect(answer(client.rest)).resolves.toEqual({});
    expect(performance.now() - start).toBeLessThan(3_000);
    expect(lookups).toEqual([HOST, HOST]);
    expect(server.requests).toEqual(['POST /api/v10/interactions/900/secret-token/callback']);
  });
});

describe('the second connect', () => {
  it('is not begun when the first opens in time', async () => {
    const server = await discord();
    const lookups = resolver([0]);
    const client = await aimed(gateway, server.port);
    await answer(client.rest);
    await sleep(1_300);
    expect(lookups).toHaveLength(1);
    expect(server.opened).toBe(1);
  });

  it('leaves a slow first connect running, which answers when the second hangs', async () => {
    const server = await discord();
    const lookups = resolver([1_500, null]);
    const client = await aimed(gateway, server.port);
    await answer(client.rest);
    expect(lookups).toHaveLength(2);
    expect(server.requests).toHaveLength(1);
  });

  it('closes the connection that opens last and keeps the other', async () => {
    const server = await discord();
    const lookups = resolver([1_800, 0]);
    const client = await aimed(gateway, server.port);
    await answer(client.rest);
    expect(lookups).toHaveLength(2);
    await vi.waitFor(() => expect(server).toMatchObject({ opened: 2, open: 1 }));
    await answer(client.rest);
    expect(server.opened).toBe(2);
    expect(server.requests).toHaveLength(2);
  });

  it('keeps the 10 second limit when neither opens', async () => {
    const server = await discord();
    const lookups = resolver([null]);
    const client = await aimed(gateway, server.port);
    const start = performance.now();
    await expect(answer(client.rest)).rejects.toMatchObject({ code: 'UND_ERR_CONNECT_TIMEOUT' });
    expect(performance.now() - start).toBeGreaterThan(9_000);
    expect(lookups).toHaveLength(2);
    expect(server.requests).toEqual([]);
  });

  it('fails at once on a name that does not exist, as one connect does', async () => {
    const server = await discord();
    const lookups = resolver(['ENOTFOUND']);
    const client = await aimed(gateway, server.port);
    await expect(answer(client.rest)).rejects.toMatchObject({ code: 'ENOTFOUND' });
    await sleep(1_300);
    expect(lookups).toHaveLength(1);
  });
});

describe('the line for a first answer no connection opened for', () => {
  const LINE = `the last try opened no connection to Discord (getaddrinfo ENOTFOUND ${HOST}). If this repeats, check this machine's internet connection and its DNS lookups.`;

  it('is logged once, names the button and holds no id or token, and the caller still gets the error', async () => {
    const server = await discord();
    resolver(['ENOTFOUND']);
    const client = await aimed(gateway, server.port);
    client.buttonHandlers = new Map([['b', {}]]) as unknown as Client['buttonHandlers'];
    await expect(press(client, '901').deferUpdate()).rejects.toMatchObject({ code: 'ENOTFOUND' });
    expect(connectLines()).toEqual([`[Interaction] Can't confirm that an interaction was acknowledged (button b): ${LINE}`]);
  });

  it('gives the code of an error whose message is empty', async () => {
    const server = await discord();
    vi.spyOn(dns, 'lookup').mockImplementation(((_host: string, _options: unknown, cb: (error: Error) => void) => {
      setImmediate(() => cb(Object.assign(new AggregateError([], ''), { code: 'ECONNREFUSED' })));
    }) as unknown as typeof dns.lookup);
    const client = await aimed(gateway, server.port);
    await expect(press(client, '907').deferUpdate()).rejects.toMatchObject({ code: 'ECONNREFUSED', message: '' });
    expect(connectLines()).toEqual([expect.stringContaining('opened no connection to Discord (ECONNREFUSED). If this repeats')]);
  });

  it('is logged by the maintenance answer too', async () => {
    const server = await discord();
    resolver(['ENOTFOUND']);
    const client = await aimed(maintenance, server.port);
    press(client, '902');
    await vi.waitFor(() => expect(connectLines()).toEqual([`[Interaction] Can't confirm that an interaction was acknowledged: ${LINE}`]));
  });

  it('is not logged for an answer Discord refused', async () => {
    const server = await discord(404, { code: 10062, message: 'Unknown interaction' });
    const client = await aimed(gateway, server.port, '127.0.0.1');
    await expect(press(client, '903').deferUpdate()).rejects.toMatchObject({ code: 10062 });
    const other = await aimed(maintenance, server.port, '127.0.0.1');
    other.removeAllListeners('interactionCreate');
    await answerInMaintenance(press(other, '904'));
    expect(server.requests).toHaveLength(2);
    expect(connectLines()).toEqual([]);
  });

  it.each([
    ['reply', { content: 'x', fetchReply: true }],
    ['deferUpdate', { fetchReply: true }],
  ])('is not logged when Discord took the %s and only the read of its message failed', async (method, options) => {
    const server = await discord();
    resolver([0, 'ENOTFOUND']);
    const client = await aimed(gateway, server.port);
    client.rest.once('response', () => client.rest.setAgent(closedAfter(discordAgent())));
    await expect(press(client, '906')[method](options)).rejects.toMatchObject({ code: 'ENOTFOUND' });
    expect(server.requests).toEqual([expect.stringMatching(/^POST .*\/callback/)]);
    expect(connectLines()).toEqual([]);
  });

  it('is not logged for a message after the first answer', async () => {
    const server = await discord();
    resolver([0, 'ENOTFOUND']);
    const client = await aimed(gateway, server.port);
    const interaction = press(client, '905');
    await interaction.deferUpdate();
    client.rest.setAgent(closedAfter(discordAgent()));
    await expect(interaction.followUp({ content: 'x' })).rejects.toMatchObject({ code: 'ENOTFOUND' });
    expect(connectLines()).toEqual([]);
  });
});
