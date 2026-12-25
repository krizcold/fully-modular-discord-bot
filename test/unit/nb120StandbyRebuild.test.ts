import type { Client } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LeaseRuntime } from '../../src/bot/internalSetup/fleet/leaseRuntime';
import { IngestService } from '../../src/bot/internalSetup/ingest/ingestService';

// NB120: a promoted standby whose grant is not its standby's set logs in again. The real LeaseRuntime, IngestService and
// discord.js Client; only Client.login is a stand-in, which makes the gateway ready as discord.js does once every shard is.

const lease = (shardId: number) => ({ leaseId: `l${shardId}`, shardId, claim: 1 });
const grant = (...shards: number[]) => ({ processId: 'p', shardCount: 4, leases: shards.map(lease) });
const DEBOUNCE_MS = 1500;

let client: Client;
let logins: number[][];
let runtime: LeaseRuntime;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const ingest = new IngestService();
  client = ingest.buildClient({ intents: [] });
  logins = [];
  client.login = async () => {
    logins.push([...(client.options.shards as number[])]);
    const ws = client.ws as any;
    ws.totalShards = 0;
    ws.checkShardsReady();
    return '';
  };
  runtime = new LeaseRuntime(ingest);
  runtime.startStandby(grant(0, 1), 'tok');
  await vi.advanceTimersByTimeAsync(0);
  expect(client.isReady()).toBe(true);
});
afterEach(async () => {
  await client.destroy();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a promoted standby granted fewer shards than it held', () => {
  it("the new login waits for the start's token, and its clientReady reaches the handlers the start added", async () => {
    let early = 0;
    client.on('clientReady', () => { early += 1; });
    await runtime.applyGrant(grant(0));
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 4);
    expect([logins, early]).toEqual([[[0, 1]], 0]);
    let ready = 0;
    client.once('clientReady', () => { ready += 1; });
    runtime.setToken('tok');
    await vi.advanceTimersByTimeAsync(0);
    expect(logins).toEqual([[0, 1], [0]]);
    expect(ready).toBe(1);
  });

  it('a start that ends before the old sessions are closed: one new login and one clientReady', async () => {
    await runtime.applyGrant(grant(0));
    let ready = 0;
    client.on('clientReady', () => { ready += 1; });
    runtime.setToken('tok');
    expect(logins).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 4);
    expect([logins, ready]).toEqual([[[0, 1], [0]], 1]);
  });

  it('control: the grant of its own set keeps the sessions and emits no clientReady', async () => {
    let ready = 0;
    client.on('clientReady', () => { ready += 1; });
    await runtime.applyGrant(grant(1, 0));
    runtime.setToken('tok');
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 4);
    expect([logins, ready]).toEqual([[[0, 1]], 0]);
  });
});
