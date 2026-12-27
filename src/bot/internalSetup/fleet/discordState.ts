// How this bot process is, worked out from the facts the boot, the maintenance layer and the Client give it, and sent to
// the web UI process as discord:state on every pass and at once when a fact changes.

import { GatewayCloseCodes, Status, type Client } from 'discord.js';
import { stoppedServing } from '../utils/servingGate';
import { isMaintenanceBoot, isMaintenanceGateClosed } from '../utils/maintenanceGate';
import { intentsRefusedText } from '../utils/privilegedIntents';

export type DiscordStateName = 'starting' | 'online' | 'waiting' | 'held';

/** Installed modules this process does not run, and registered ones with files that did not load. */
export interface LeftOut {
  modules: string[];
  partOf: string[];
  /** Why this start left modules out for a gateway intent, each reason with the modules it holds for. */
  reasons?: string[];
}

export interface DiscordState {
  state: DiscordStateName;
  detail?: string;
  leftOut?: LeftOut;
}

const PASS_MS = 5_000;
const BOOT_WAIT_MS = 30_000;

export const TOKEN_REFUSED_DETAIL = 'Discord refused the bot token. Press S Stop, then E Env, correct DISCORD_TOKEN, then S Start.';
export const STOPPED_SERVING_DETAIL = 'it stopped serving its shards and restarts once its unsaved changes are saved or reported in its log';
export const LOGIN_REFUSED_DETAIL = 'the database refuses the login of the bot';
export const MAINTENANCE_DETAIL = 'in maintenance';

/** The counts of a boot plan that gave this process no shard. */
export interface EmptyPlan {
  heldElsewhere: number;
  waitingForOwner: number;
  leftToOthers: number;
}

interface Facts {
  tokenRefused: boolean;
  dataRefusal: string | null;
  /** Why the shard boot ended with no shard because of the database. */
  databaseStop: string | null;
  emptyPlan: string | null;
  bootEnded: boolean;
  client: Client | null;
  /** The close code of each shard Discord closed for good. */
  closed: Map<number, number>;
  /** Discord refused the login for an intent, and this process does not try again. */
  intentsRefused: string | null;
  bootWait: { since: number; cause: string } | null;
  /** The bot changes its database to its own schema version, or waits for that. */
  dataWork: { state: 'starting' | 'waiting'; text: string } | null;
  /** What an online bot says of its database. */
  databaseNote: () => string | null;
  latchReason: () => string | null;
  loginRefused: () => boolean;
  /** Why the leave under way does not restart the process yet (NB130); null when nothing but its saves holds it. */
  restartHeld: () => string | null;
  leftOut: () => LeftOut | null;
}

const noFacts = (): Facts => ({
  tokenRefused: false, dataRefusal: null, databaseStop: null, emptyPlan: null, bootEnded: false, client: null,
  closed: new Map(), intentsRefused: null, bootWait: null, dataWork: null, databaseNote: () => null, latchReason: () => null, loginRefused: () => false,
  restartHeld: () => null, leftOut: () => null,
});

let facts = noFacts();
let pass: NodeJS.Timeout | null = null;
let failureLogged = false;

function shardsOf(client: Client | null): Array<{ id: number; status: number }> {
  return client?.ws?.shards ? [...client.ws.shards.values()] : [];
}

/** The cause and the step when Discord closed a shard for an intent it does not allow; null when it closed none for that. */
export function refusedForIntents(): string | null {
  if (![...facts.closed.values()].includes(GatewayCloseCodes.DisallowedIntents)) return null;
  return intentsRefusedText(facts.client?.options.intents ?? 0);
}

function closedForGood(): string | null {
  const shards = shardsOf(facts.client);
  if (shards.length === 0 || !shards.every(shard => facts.closed.has(shard.id))) return null;
  const codes = [...new Set(shards.map(shard => facts.closed.get(shard.id)!))];
  if (codes.includes(GatewayCloseCodes.AuthenticationFailed)) return TOKEN_REFUSED_DETAIL;
  const intents = refusedForIntents();
  if (intents !== null) return intents;
  const named = codes.map(code => (GatewayCloseCodes[code] ? `${code} ${GatewayCloseCodes[code]}` : String(code)));
  return `Discord closed the connection for good (code ${named.join(', ')})`;
}

/** The first rule that matches what this process holds now. */
export function discordState(): DiscordState {
  if (facts.tokenRefused) return { state: 'waiting', detail: TOKEN_REFUSED_DETAIL };
  if (facts.dataRefusal !== null) return { state: 'held', detail: facts.dataRefusal };

  const stopped = facts.latchReason() ?? facts.databaseStop ?? (stoppedServing() ? STOPPED_SERVING_DETAIL : null);
  const held = facts.restartHeld();
  const waits = (detail: string): DiscordState => ({ state: 'waiting', detail: held === null ? detail : `${detail}. ${held}` });
  if (stopped !== null) return waits(stopped);
  if (facts.loginRefused()) return waits(LOGIN_REFUSED_DETAIL);

  if (isMaintenanceBoot() || isMaintenanceGateClosed()) return waits(MAINTENANCE_DETAIL);

  const ready = shardsOf(facts.client).some(shard => shard.status === Status.Ready);
  if (ready || (facts.emptyPlan !== null && facts.bootEnded)) {
    const leftOut = facts.leftOut();
    const detail = [ready ? null : facts.emptyPlan, facts.databaseNote()].filter(Boolean).join('. ');
    return {
      state: 'online',
      ...(detail ? { detail } : {}),
      ...(leftOut && leftOut.modules.length + leftOut.partOf.length > 0 ? { leftOut } : {}),
    };
  }

  const closed = facts.intentsRefused ?? closedForGood();
  if (closed !== null) return { state: 'waiting', detail: closed };
  if (facts.dataWork) return { state: facts.dataWork.state, detail: facts.dataWork.text };
  if (facts.bootWait && performance.now() - facts.bootWait.since > BOOT_WAIT_MS) return { state: 'waiting', detail: facts.bootWait.cause };
  return { state: 'starting' };
}

function send(): void {
  if (!pass || !process.send) return;
  try {
    // The callback takes the error of a closed channel, which would otherwise be an uncaught one.
    process.send({ type: 'discord:state', data: discordState() }, undefined, undefined, () => undefined);
  } catch (error) {
    if (!failureLogged) console.error('[State] Could not tell the web UI how the bot process is:', error);
    failureLogged = true;
  }
}

/** The pass; before it starts, a changed fact is kept and not sent. */
export function startDiscordState(): void {
  if (pass || !process.send) return;
  pass = setInterval(send, PASS_MS);
  pass.unref?.();
  send();
}

export function noteTokenRefused(refused: boolean): void {
  if (facts.tokenRefused === refused) return;
  facts.tokenRefused = refused;
  send();
}

export function noteIntentsRefused(cause: string): void {
  facts.intentsRefused = cause;
  send();
}

export function noteDataRefusal(reason: string): void {
  facts.dataRefusal = reason;
  send();
}

export function noteDatabaseStop(reason: string): void {
  facts.databaseStop = reason;
  send();
}

export function noteEmptyPlan(plan?: EmptyPlan): void {
  const parts = plan ? [
    plan.heldElsewhere > 0 ? `${plan.heldElsewhere} held by other machines` : '',
    plan.waitingForOwner > 0 ? `${plan.waitingForOwner} waiting for their own machine to restart` : '',
    plan.leftToOthers > 0 ? `${plan.leftToOthers} left to machines with room` : '',
  ].filter(Boolean) : [];
  facts.emptyPlan = parts.length > 0 ? `holds no shard: ${parts.join(', ')}` : 'holds no shard';
  send();
}

/** `runBot` reached its end. */
export function noteBootEnded(): void {
  facts.bootEnded = true;
  send();
}

export function noteClient(client: Client): void {
  facts.client = client;
  facts.closed.clear();
  let refusalLogged = false;
  const connected = (shardId: number): void => {
    facts.closed.delete(shardId);
    facts.tokenRefused = false;
    send();
  };
  client.on('shardReady', connected);
  client.on('shardResume', connected);
  client.on('shardReconnecting', () => send());
  client.on('shardDisconnect', (event, shardId) => {
    facts.closed.set(shardId, event.code);
    // LeaseRuntime.login logs a refusal of the login itself.
    if (event.code === GatewayCloseCodes.DisallowedIntents && client.isReady() && !refusalLogged) {
      refusalLogged = true;
      console.error(`[Shards] ${refusedForIntents()}`);
    }
    send();
  });
  send();
}

/** A boot wait with no time limit failed a try; `since` stays at the first one. */
export function noteBootWait(cause: string): void {
  facts.bootWait = { since: facts.bootWait?.since ?? performance.now(), cause };
  send();
}

export function endBootWait(): void {
  if (facts.bootWait === null) return;
  facts.bootWait = null;
  send();
}

/** The work on the database takes the place of a boot wait: one that follows counts from its end. */
export function noteDataWork(work: { state: 'starting' | 'waiting'; text: string } | null): void {
  if (facts.dataWork?.state === work?.state && facts.dataWork?.text === work?.text) return;
  facts.dataWork = work;
  if (work) facts.bootWait = null;
  send();
}

export function setDatabaseNoteSource(source: () => string | null): void {
  facts.databaseNote = source;
}

/** The database's side, read at each pass. */
export function setDatabaseStateSource(source: { latchReason: () => string | null; loginRefused: () => boolean; restartHeld: () => string | null }): void {
  facts.latchReason = source.latchReason;
  facts.loginRefused = source.loginRefused;
  facts.restartHeld = source.restartHeld;
}

export function setLeftOutSource(source: () => LeftOut | null): void {
  let told = '';
  facts.leftOut = () => {
    try {
      return source();
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      if (cause !== told) console.error(`[State] Can't confirm which modules are left out: ${cause}`);
      told = cause;
      return null;
    }
  };
}

/** A fact this module reads by itself (the maintenance gate, a latch, a stop of serving) changed. */
export function discordFactChanged(): void {
  send();
}

/** Tests start each case from a process that sent nothing. */
export function _resetDiscordState(): void {
  if (pass) clearInterval(pass);
  pass = null;
  facts = noFacts();
  failureLogged = false;
}
