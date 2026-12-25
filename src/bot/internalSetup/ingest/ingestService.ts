// IngestService wraps Client construction and gateway login. {shards,
// shardCount} arrive as this process's LEASE (every shard); login only ever
// happens through LeaseRuntime, which owns the no-identify-without-a-
// claimed-lease invariant. The Client instance is created exactly once
// per process (modules, panels and handlers hold references to it); lease
// changes bounce its gateway sessions, never the object.

import { Client, ClientOptions, Status } from 'discord.js';
import { installInteractionLedgers, type InteractionHookHolder, type WriteLedger } from '../utils/dataBackends/writeLedger';
import { discordAgent } from '../utils/discordAgent';

/** @discordjs/ws's `buildIdentifyThrottler` option, given the gateway manager (NB9 16). */
export type IdentifyThrottlerBuilder = (manager: any) => Promise<unknown>;

export class IngestService {
  private client: Client | null = null;
  private started = false;
  private generation = 0;
  private stopping: Promise<void> | null = null;
  private starting: Promise<string> | null = null;
  private unwinding: Promise<unknown> | null = null;
  private shardPlan: { shards: number[]; shardCount: number } | null = null;
  private closed = false;
  private hasBeenReady = false;
  /** NB9 43: the one interaction hook of the Client's one ledger wrapper. */
  private readonly hook: InteractionHookHolder = {};
  private identifyThrottler: IdentifyThrottlerBuilder | null = null;

  /** NB9 16: the identify throttler the Client built next gets. */
  setIdentifyThrottler(build: IdentifyThrottlerBuilder | null): void {
    this.identifyThrottler = build;
  }

  /** onInteraction: given each interaction and its ledger before any listener (the bot passes BT-3's reply gate). */
  buildClient(options: ClientOptions, onInteraction?: (interaction: object, ledger: WriteLedger) => void): Client {
    if (this.client) throw new Error('[Ingest] buildClient() called twice');
    const opts: ClientOptions = { ...options, rest: { ...options.rest, agent: discordAgent() } };
    if (this.identifyThrottler) opts.ws = { ...opts.ws, buildIdentifyThrottler: this.identifyThrottler } as ClientOptions['ws'];
    const plan = this.shardPlan;
    // discord.js refuses shards: [], so an empty plan writes nothing and the process never logs in.
    if (plan && plan.shards.length > 0) {
      (opts as any).shards = plan.shards;
      (opts as any).shardCount = plan.shardCount;
    }
    this.client = new Client(opts);
    // The constructor copies SHARD_COUNT: a valid one is overwritten here, an invalid one throws before this.
    if (plan && plan.shards.length > 0) {
      (this.client.options as any).shards = plan.shards;
      (this.client.options as any).shardCount = plan.shardCount;
    }
    this.hook.onOpen = onInteraction;
    installInteractionLedgers(this.client, this.hook);
    this.restoreRestToken();
    this.client.on('clientReady', () => { this.hasBeenReady = true; });
    return this.client;
  }

  /** NB9 43: the Client this service built (a standby's) gets its interaction hook now; nothing is wrapped again. */
  adoptClient(client: Client, onInteraction: (interaction: object, ledger: WriteLedger) => void): Client {
    if (!this.client || client !== this.client) throw new Error('[Ingest] adoptClient() with a Client this service did not build');
    this.hook.onOpen = onInteraction;
    return client;
  }

  // REST (command registration, notices, access-log posts) works without a
  // gateway session; Client.destroy() nulls the token, so it is set again.
  private restoreRestToken(): void {
    const token = (process.env.DISCORD_TOKEN || '').trim();
    if (token && this.client) this.client.rest.setToken(token);
  }

  setShardPlan(shards: number[], shardCount: number): void {
    this.shardPlan = { shards: [...shards].sort((a, b) => a - b), shardCount };
    if (this.client && shards.length > 0) {
      (this.client.options as any).shards = this.shardPlan.shards;
      (this.client.options as any).shardCount = shardCount;
    }
  }

  getShardPlan(): { shards: number[]; shardCount: number } | null {
    return this.shardPlan;
  }

  getClient(): Client | null {
    return this.client;
  }

  isStarted(): boolean {
    return this.started;
  }

  /** Only LeaseRuntime may call this; the lease gate and identify pacing live there. */
  async start(token: string | undefined): Promise<string> {
    if (!this.client) throw new Error('[Ingest] start() before buildClient()');
    if (this.closed) return '';
    // One login at a time: a second grant while a live start is parked below
    // joins it instead of identifying the same shards twice. A start whose
    // login a stop cancelled is superseded, never joined: its promise may
    // never settle (see destroySessions).
    if (this.starting && this.started) return this.starting;
    this.started = true;
    const generation = ++this.generation;
    const run = (async (): Promise<string> => {
      // A stop still tearing the previous sessions down resets the ws
      // manager when it finishes; a login begun under it would resume into
      // that reset. A stop that lands while parked here cancels this login.
      while (this.stopping) await this.stopping;
      const unwinding = this.unwinding;
      if (unwinding) {
        await unwinding.catch(() => undefined);
        if (this.unwinding === unwinding) this.unwinding = null;
      }
      if (!this.started || generation !== this.generation) {
        console.warn('[Ingest] Login abandoned by a stop before it connected');
        return '';
      }
      try {
        return await this.client!.login(token);
      } catch (error) {
        // A stop() while this connect was in flight nulled the ws manager
        // the connect resumed into (WebSocketManager.connect reads this._ws
        // after its awaits): that rejection is this node's own destroy, not
        // a login failure. Client.login destroys the client again on the way
        // out, so the reset is repeated here. A failure on a login nobody
        // stopped still surfaces unhandled, exactly like today's boot.
        if (!this.started || generation !== this.generation) {
          if ((this.client!.ws as any)._ws) {
            console.error('[Ingest] A stopped login failed after a newer login had begun; discord.js destroyed the shared client under it');
            throw error;
          }
          this.resetGateway();
          console.warn(`[Ingest] Login abandoned by a stop mid-connect: ${error instanceof Error ? error.message : String(error)}`);
          return '';
        }
        throw error;
      }
    })();
    this.starting = run;
    try {
      return await run;
    } finally {
      if (this.starting === run) this.starting = null;
    }
  }

  /**
   * Destroys all gateway sessions and leaves the Client re-loginable for a future grant. readyAgain: the next login emits
   * clientReady although an earlier one did, for a promoted standby that was ready before the bot's start used its Client.
   */
  async stop(reason: string, opts: { readyAgain?: boolean } = {}): Promise<void> {
    // An earlier stop still tearing down is this stop's work too: a revoke
    // acknowledged before it finishes would free shards still connected.
    while (this.stopping) await this.stopping;
    if (!this.client || !this.started) {
      this.started = false;
      return;
    }
    this.started = false;
    const run = this.destroySessions(reason, opts.readyAgain === true);
    this.stopping = run;
    try {
      await run;
    } finally {
      if (this.stopping === run) this.stopping = null;
    }
  }

  /** Stops the gateway for good: the process is shutting down, so no later grant logs it in again. */
  async close(reason: string): Promise<void> {
    this.closed = true;
    await this.stop(reason);
  }

  private async destroySessions(reason: string, readyAgain: boolean): Promise<void> {
    console.log(`[Ingest] Destroying gateway sessions (${reason})`);
    // A login still fetching the gateway information (no shard wrappers yet)
    // reads the ws manager when the fetch returns and would connect through
    // the manager the next login creates: that login waits for it to fail on
    // the reset below. A login caught mid-identify never settles (the shard's
    // connect awaits a ready that its destroy never emits), so it is not
    // waited on; it stays parked on the old manager.
    const ws = this.client!.ws as any;
    if (this.starting && ws._ws && ws.shards.size === 0) this.unwinding = this.starting;
    try {
      await this.client!.destroy();
    } catch (error) {
      console.error('[Ingest] Error destroying client:', error);
    }
    if (readyAgain) this.hasBeenReady = false;
    this.resetGateway();
  }

  // client.destroy() latches ws.destroyed and keeps the internal
  // @discordjs/ws manager that was built with the old shard set; a shard
  // set frozen at first login would defeat a re-grant, and a latched
  // destroyed flag would no-op the NEXT destroy (breaking revoke fencing).
  // Reset both so a future grant re-logins this same Client instance with
  // fresh shard options.
  private resetGateway(): void {
    const ws = this.client!.ws as any;
    ws.destroyed = false;
    ws._ws = null;
    // Before the first ready, Ready would make checkShardsReady skip the
    // clientReady that runs the once-only boot work; after it, Idle would
    // re-run that work and queue packets.
    ws.status = this.hasBeenReady ? Status.Ready : Status.Idle;
    try { ws.shards.clear(); } catch { /* collection always present in v14 */ }
    this.restoreRestToken();
  }
}

let instance: IngestService | null = null;

export function getIngestService(): IngestService {
  if (!instance) instance = new IngestService();
  return instance;
}
