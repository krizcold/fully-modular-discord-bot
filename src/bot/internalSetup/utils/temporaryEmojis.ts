/**
 * Temporary emojis in the bot's own emoji list (Discord's application emojis), usable in every server. The bot uploads
 * one, reacts with it or hands its text to a module, and removes it again; the image is held in memory only. One
 * register for the whole bot, in the shared store, says which emojis exist and which instance may act on each.
 */

import { randomInt, randomUUID } from 'crypto';
import { PermissionFlagsBits, RateLimitError, REST, Routes, type Client, type Message } from 'discord.js';
import { loadCredentials } from '../../../utils/envLoader';
import { addStopStep, confirmWrite, DataBackendUnavailableError, loadGlobalModuleData, updateGlobalModuleData, type SaveTracked, type WriteTicket } from './dataManager';
import { updatedBy } from './sharedStore';
import { stoppedServing } from './servingGate';
import { servedElsewhere } from './dataBackends/boot';
import { getModuleRegistry } from './moduleRegistry';
import { getConfigProperty } from './configManager';
import { resolveClientApplication } from './clientApplication';
import { isMaintenanceGateClosed } from './maintenanceGate';

export type TempEmoji = { id: string; name: string; animated: boolean; text: string };
export type EmojiRefusal = 'not-served-here' | 'unknown-owner' | 'bad-input' | 'no-permission' | 'too-big' | 'not-an-image'
  | 'limit-reached' | 'register-full' | 'list-full' | 'not-saved' | 'unconfirmed' | 'rate-limited' | 'discord-refused'
  | 'react-failed' | 'react-unconfirmed';
export type EmojiAnswer =
  | { ok: true; emoji: TempEmoji; removedForLimit: number; emojiLeft?: true }
  | { ok: false; reason: EmojiRefusal; message: string; emojiLeft?: true };
export type RemoveAnswer = 'removed' | 'gone' | 'kept' | 'unknown';

export interface EmojiClaim { by: string; token: string; until: number }
export interface EmojiEntry {
  name: string;
  owner: string;
  id?: string;
  state: 'creating' | 'live';
  createdAt: number;
  liveAt?: number;
  removeAt: number;
  by: string;
  claim?: EmojiClaim;
}
export interface EmojiRegister { entries: EmojiEntry[] }

export const REGISTER_FILE = 'temporary-emojis.json';
export const REGISTER_CATEGORY = '_emojis';
export const CLAIM_MS = 120_000;
export const CONFIRM_MS = 8_000;
export const REQUEST_MS = 15_000;
export const PASS_MS = 600_000;
export const MAX_ENTRIES = 200;
export const MAX_IMAGE_BYTES = 262_144;
export const MIN_KEEP_MS = 10_000;
export const MAX_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_LIMIT = 10;
const LIMIT_KEY = 'temporaryEmojis.limit';
const PREFIX_RULE = /^[A-Za-z0-9_]{1,23}$/;
const RANDOM_LETTERS = 'abcdefghijklmnopqrstuvwxyz0123456789';

export interface EmojiRest {
  get(route: string, options: { signal: AbortSignal }): Promise<unknown>;
  post(route: string, options: { signal: AbortSignal; body: unknown }): Promise<unknown>;
  put(route: string, options: { signal: AbortSignal }): Promise<unknown>;
  delete(route: string, options: { signal: AbortSignal }): Promise<unknown>;
}
export interface EmojiRestOptions { version: string; retries: number; timeout: number; rejectOnRateLimit: () => boolean }
type RestFactory = (options: EmojiRestOptions) => EmojiRest;

const realRest: RestFactory = options => new REST(options).setToken(loadCredentials().DISCORD_TOKEN ?? '') as unknown as EmojiRest;
let restFactory: RestFactory = realRest;
let rest: EmojiRest | null = null;
let requestMs = REQUEST_MS;

/** Tests give a fake REST; null restores Discord's. */
export function _setEmojiRestFactory(factory: RestFactory | null): void {
  restFactory = factory ?? realRest;
  rest = null;
}

/** Tests shorten the 15 s request bound; null restores it. */
export function _setEmojiRequestMs(ms: number | null): void {
  requestMs = ms ?? REQUEST_MS;
}

function restClient(): EmojiRest {
  if (!rest) rest = restFactory({ version: '10', retries: 0, timeout: REQUEST_MS, rejectOnRateLimit: () => true });
  return rest;
}

const timers = new Map<string, NodeJS.Timeout>();
const keptLogged = new Set<string>();
const limitLogged = new Set<string>();
let passTimer: NodeJS.Timeout | null = null;
let passRunning: Promise<void> | null = null;
let stopStepAdded = false;
let timersStopped = false;

export function _resetTemporaryEmojis(): void {
  timersStopped = false;
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
  keptLogged.clear();
  limitLogged.clear();
  if (passTimer) clearInterval(passTimer);
  passTimer = null;
  passRunning = null;
  rest = null;
  chain = Promise.resolve();
}

// ============================================================================
// THE REGISTER
// ============================================================================

function normalized(value: unknown): EmojiRegister {
  const entries = (value as { entries?: unknown } | null)?.entries;
  return { entries: Array.isArray(entries) ? entries.filter(e => e && typeof e === 'object' && typeof (e as EmojiEntry).name === 'string') as EmojiEntry[] : [] };
}

function readRegister(): EmojiRegister {
  return normalized(loadGlobalModuleData(REGISTER_FILE, REGISTER_CATEGORY, { entries: [] }));
}

const claimLive = (entry: EmojiEntry, now: number): boolean => !!entry.claim && entry.claim.until > now;
const newClaim = (token: string, now: number): EmojiClaim => ({ by: updatedBy(), token, until: now + CLAIM_MS });

type Committed = { ok: true; register: EmojiRegister } | { ok: false; cause: string };
type Change = (register: EmojiRegister, now: number) => EmojiRegister;

// Every register update of this process runs here, one after another, so no second op of the key exists while an
// update waits for its confirm and reads what landed.
let chain: Promise<unknown> = Promise.resolve();

function inChain<T>(step: () => Promise<T>): Promise<T> {
  const run = chain.then(step, step);
  chain = run.catch(() => undefined);
  return run;
}

/** Tests wait until every register update queued so far has run. */
export async function _emojiRegisterIdle(): Promise<void> {
  for (;;) {
    const seen = chain;
    await seen;
    if (seen === chain) return;
  }
}

/** On Postgres, the body the landed op holds: the stored version, never this process's own result. */
function landedRegister(ticket: WriteTicket): EmojiRegister | null {
  if (ticket.kind !== 'row') return readRegister();
  const body = ticket.op.body;
  if (body === null) return { entries: [] };
  try {
    return normalized(JSON.parse(body.toString('utf8')));
  } catch {
    return null;
  }
}

async function commitNow(change: Change): Promise<Committed> {
  let res: SaveTracked;
  try {
    res = updateGlobalModuleData<EmojiRegister>(REGISTER_FILE, REGISTER_CATEGORY, { entries: [] }, current => change(normalized(current), Date.now()));
  } catch (error) {
    return { ok: false, cause: error instanceof DataBackendUnavailableError ? error.causeKey : error instanceof Error ? error.message : String(error) };
  }
  if (res.outcome !== 'saved') return { ok: false, cause: res.outcome === 'refused' ? `refused ${res.cause}` : res.outcome };
  const answer = await confirmWrite(res.ticket, CONFIRM_MS);
  if (answer !== 'ok') return { ok: false, cause: answer };
  const register = landedRegister(res.ticket);
  return register ? { ok: true, register } : { ok: false, cause: 'the stored register could not be read' };
}

/** One update of the register, confirmed by the store; decisions read the register that landed, only after an 'ok'. */
function commit(change: Change): Promise<Committed> {
  return inChain(() => commitNow(change));
}

/** An update whose outcome nobody waits for; a write that does not land leaves the entry to the next pass. */
function writeLater(change: Change, what: string): void {
  void commit(change).then(done => {
    if (!done.ok) console.warn(`[TempEmoji] The register was not updated (${what}): ${done.cause}; the next pass handles it`);
  });
}

function dropEntries(names: Set<string>): void {
  if (names.size === 0) return;
  writeLater(register => ({ entries: register.entries.filter(e => !names.has(e.name)) }), `dropping ${[...names].join(', ')}`);
}

/** Takes the claim of every entry `want` picks that holds no live claim; answers the entries this call now holds. */
async function claimEntries(want: (entry: EmojiEntry, now: number) => boolean): Promise<{ token: string; held: EmojiEntry[] } | null> {
  const token = randomUUID();
  const done = await commit((register, now) => ({
    entries: register.entries.map(e => (want(e, now) && !claimLive(e, now) ? { ...e, claim: newClaim(token, now) } : e)),
  }));
  if (!done.ok) {
    console.warn(`[TempEmoji] Could not take a claim in the register (${done.cause}); nothing was removed`);
    return null;
  }
  return { token, held: done.register.entries.filter(e => e.claim?.token === token) };
}

// ============================================================================
// DISCORD
// ============================================================================

type Failure =
  | { kind: 'refused'; status: number; code?: number; message: string }
  | { kind: 'rate'; retryAfterMs?: number }
  | { kind: 'none'; cause: string };

function failureOf(error: unknown): Failure {
  const e = error as { name?: string; status?: number; message?: string; retryAfter?: number; code?: unknown; rawError?: { message?: unknown } } | null;
  if (error instanceof RateLimitError || e?.status === 429) {
    return { kind: 'rate', ...(typeof e?.retryAfter === 'number' ? { retryAfterMs: e.retryAfter } : {}) };
  }
  if (typeof e?.status === 'number' && e.status >= 400 && e.status < 500) {
    const message = typeof e.rawError?.message === 'string' ? e.rawError.message : e.message ?? `HTTP ${e.status}`;
    return { kind: 'refused', status: e.status, message, ...(typeof e.code === 'number' && e.code !== 0 ? { code: e.code } : {}) };
  }
  if (typeof e?.status === 'number') return { kind: 'none', cause: `HTTP ${e.status}` };
  if (e?.name === 'AbortError' || e?.name === 'TimeoutError') return { kind: 'none', cause: 'no answer within the time limit' };
  return { kind: 'none', cause: `a network error (${e?.message ?? String(error)})` };
}

async function send<T>(call: (client: EmojiRest, signal: AbortSignal) => Promise<unknown>): Promise<T> {
  return (await call(restClient(), AbortSignal.timeout(requestMs))) as T;
}

async function appIdOf(client: Client): Promise<string | null> {
  if (client.application?.id) return client.application.id;
  return (await resolveClientApplication(client))?.id ?? null;
}

/** One DELETE: 204 is 'removed', Discord's 10014 Unknown emoji is 'gone', anything else is 'kept'. */
async function deleteEmoji(appId: string, entry: EmojiEntry, emojiId: string): Promise<'removed' | 'gone' | 'kept'> {
  try {
    await send((r, signal) => r.delete(Routes.applicationEmoji(appId, emojiId), { signal }));
    return 'removed';
  } catch (error) {
    const failure = failureOf(error);
    if (failure.kind === 'refused' && failure.code === 10014) return 'gone';
    if (!keptLogged.has(entry.name)) {
      keptLogged.add(entry.name);
      const cause = failure.kind === 'rate' ? 'rate limited' : failure.kind === 'refused' ? `${failure.code ?? failure.status} ${failure.message}` : failure.cause;
      console.warn(`[TempEmoji] Emoji ${entry.name} of ${entry.owner} was not removed (${cause}); it stays in the bot's emoji list until the next pass`);
    }
    return 'kept';
  }
}

/**
 * Removes the emojis of entries this call holds the claim of: by id, or for an entry without one, every emoji of its
 * name in the application's list. Removed entries are dropped; the others stay due for the next pass.
 */
async function removeHeld(appId: string, held: EmojiEntry[]): Promise<{ removed: number; results: Map<string, 'removed' | 'gone' | 'kept'> }> {
  const results = new Map<string, 'removed' | 'gone' | 'kept'>();
  const byId = held.filter(e => typeof e.id === 'string');
  const byName = held.filter(e => typeof e.id !== 'string');
  await Promise.all(byId.map(async e => { results.set(e.name, await deleteEmoji(appId, e, e.id!)); }));
  if (byName.length > 0) {
    let items: Array<{ id?: string; name?: string }> | null = null;
    try {
      const listed = await send<{ items?: Array<{ id?: string; name?: string }> } | Array<{ id?: string; name?: string }>>((r, signal) => r.get(Routes.applicationEmojis(appId), { signal }));
      items = Array.isArray(listed) ? listed : listed?.items ?? [];
    } catch (error) {
      const failure = failureOf(error);
      console.warn(`[TempEmoji] The bot's emoji list could not be read (${failure.kind === 'none' ? failure.cause : failure.kind === 'rate' ? 'rate limited' : failure.message}); ${byName.map(e => e.name).join(', ')} wait for the next pass`);
    }
    if (items) {
      await Promise.all(byName.map(async e => {
        const found = items!.filter(item => item.name === e.name && typeof item.id === 'string');
        const each = await Promise.all(found.map(item => deleteEmoji(appId, e, item.id!)));
        results.set(e.name, each.includes('kept') ? 'kept' : each.includes('removed') ? 'removed' : 'gone');
      }));
    }
  }
  const drop = new Set([...results].filter(([, r]) => r !== 'kept').map(([name]) => name));
  for (const name of drop) {
    keptLogged.delete(name);
    const timer = timers.get(name);
    if (timer) clearTimeout(timer);
    timers.delete(name);
  }
  dropEntries(drop);
  return { removed: [...results.values()].filter(r => r === 'removed').length, results };
}

// ============================================================================
// THE CHECKS AND THE CREATE
// ============================================================================

const refuse = (reason: EmojiRefusal, message: string, emojiLeft?: boolean): EmojiAnswer =>
  ({ ok: false, reason, message, ...(emojiLeft ? { emojiLeft: true as const } : {}) });

const NOT_SERVED = 'This bot process does not serve this right now.';
const NOT_SAVED = 'Nothing was added: I could not save the record I need to remove the emoji later.';

function kilobytes(bytes: number): number {
  return Math.ceil(bytes / 1024);
}

const tooBig = (bytes: number) => refuse('too-big', `The picture is too large for an emoji (${kilobytes(bytes)} KB; Discord takes 256 KB).`);
const NOT_AN_IMAGE = 'Discord takes PNG, JPEG, GIF, WebP or AVIF pictures for an emoji, and this file is none of them.';

/** The picture's type by its first bytes, or null when it is none Discord takes for an emoji. */
export function emojiImageType(image: Buffer): string | null {
  if (image.length >= 8 && image.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (image.length >= 3 && image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff) return 'image/jpeg';
  const head = image.subarray(0, 12).toString('latin1');
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'image/gif';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'image/webp';
  if (head.slice(4, 8) === 'ftyp' && (head.slice(8, 12) === 'avif' || head.slice(8, 12) === 'avis')) return 'image/avif';
  return null;
}

/** temporaryEmojis.limit from the main config, read at each call; a value outside 1 to 100 counts as 10. */
export function emojiLimit(): number {
  const raw = getConfigProperty<unknown>(LIMIT_KEY);
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 100) return raw;
  const shown = JSON.stringify(raw) ?? String(raw);
  if (!limitLogged.has(shown)) {
    limitLogged.add(shown);
    console.error(`[TempEmoji] ${LIMIT_KEY} is ${shown}, not a whole number from 1 to 100; ${DEFAULT_LIMIT} is used`);
  }
  return DEFAULT_LIMIT;
}

function randomPart(): string {
  let out = '';
  for (let i = 0; i < 8; i++) out += RANDOM_LETTERS[randomInt(RANDOM_LETTERS.length)];
  return out;
}

type Want = { owner: unknown; image: unknown; namePrefix?: unknown; keepForMs: number };
type Made = { entry: EmojiEntry; token: string; appId: string; victims: EmojiEntry[]; emoji: TempEmoji };

/** The checks every call makes before anything is written: owner, image, name and time. */
function checkInput(want: Want, keepRange: [number, number]): EmojiAnswer | { prefix: string } {
  if (typeof want.owner !== 'string' || !getModuleRegistry().isLoaded(want.owner)) {
    console.error(`[TempEmoji] Refused a temporary emoji: owner ${JSON.stringify(want.owner)} is not a loaded module's name`);
    return refuse('unknown-owner', `${JSON.stringify(want.owner)} is not the name of a loaded module.`);
  }
  if (stoppedServing()) return refuse('not-served-here', NOT_SERVED);
  const prefix = want.namePrefix === undefined ? want.owner.replace(/-/g, '_').slice(0, 23) : want.namePrefix;
  const keep = want.keepForMs;
  if (typeof prefix !== 'string' || !PREFIX_RULE.test(prefix) || typeof keep !== 'number' || !Number.isInteger(keep) || keep < keepRange[0] || keep > keepRange[1]) {
    console.error(`[TempEmoji] Refused a temporary emoji of ${want.owner}: namePrefix ${JSON.stringify(want.namePrefix)}, keepForMs ${JSON.stringify(keep)} (a prefix is 1 to 23 letters, digits and underscores; keepForMs is a whole number from ${keepRange[0]} to ${keepRange[1]})`);
    return refuse('bad-input', `namePrefix must be 1 to 23 letters, digits and underscores, and keepForMs a whole number from ${keepRange[0]} to ${keepRange[1]}.`);
  }
  return { prefix };
}

function checkImage(image: unknown): EmojiAnswer | string {
  if (!Buffer.isBuffer(image)) {
    console.error('[TempEmoji] Refused a temporary emoji: the image is not a Buffer');
    return refuse('bad-input', 'The image must be a Buffer.');
  }
  if (image.length > MAX_IMAGE_BYTES) return tooBig(image.length);
  return emojiImageType(image) ?? refuse('not-an-image', NOT_AN_IMAGE);
}

/** Steps 2 to 5: the register entry, confirmed; the upload; the entry made live. Victims are removed by the caller. */
async function make(client: Client, owner: string, image: Buffer, type: string, prefix: string, keepForMs: number): Promise<EmojiAnswer | Made> {
  const appId = await appIdOf(client);
  if (!appId) {
    console.error(`[TempEmoji] No emoji was made for ${owner}: the bot's application id could not be read`);
    return refuse('discord-refused', 'I could not add the emoji: I could not read my own application from Discord.');
  }
  const limit = emojiLimit();
  const name = `${prefix}_${randomPart()}`;
  const token = randomUUID();
  const by = updatedBy();
  const done = await commit((register, now) => {
    const entries = register.entries;
    if (entries.length >= MAX_ENTRIES) return register;
    const counted = entries.filter(e => !(e.removeAt <= now && !claimLive(e, now)));
    const need = counted.length + 1 - limit;
    const victims = new Set<string>();
    if (need > 0) {
      const free = counted
        .filter((e): e is EmojiEntry & { liveAt: number } => e.state === 'live' && typeof e.liveAt === 'number' && now - e.liveAt > CLAIM_MS && !claimLive(e, now))
        .sort((a, b) => a.liveAt - b.liveAt);
      if (free.length < need) return register;
      for (const e of free.slice(0, need)) victims.add(e.name);
    }
    const claim = { by, token, until: now + CLAIM_MS };
    return {
      entries: [
        ...entries.map(e => (victims.has(e.name) ? { ...e, removeAt: now, claim } : e)),
        { name, owner, state: 'creating', createdAt: now, removeAt: now + keepForMs, by, claim },
      ],
    };
  });
  if (!done.ok) {
    console.error(`[TempEmoji] No emoji was made for ${owner}: the register was not saved (${done.cause})`);
    return refuse('not-saved', NOT_SAVED);
  }
  const entry = done.register.entries.find(e => e.name === name && e.claim?.token === token);
  if (!entry) {
    if (done.register.entries.length >= MAX_ENTRIES) {
      return refuse('register-full', `${MAX_ENTRIES} of my temporary emojis are still waiting to be removed, so I can't add another yet. Try again later.`);
    }
    return refuse('limit-reached', `${limit} of my temporary emojis are in use right now, which is my limit. Try again in a minute.`);
  }
  const claimedForLimit = (register: EmojiRegister) => register.entries.filter(e => e.name !== name && e.claim?.token === token);
  const firstVictims = claimedForLimit(done.register);

  let created: { id?: string; name?: string; animated?: boolean };
  try {
    created = await send((r, signal) => r.post(Routes.applicationEmojis(appId), { signal, body: { name, image: `data:${type};base64,${image.toString('base64')}` } }));
  } catch (error) {
    const failure = failureOf(error);
    const forLimit = firstVictims.length > 0 ? removeHeld(appId, firstVictims) : null;
    if (failure.kind === 'none') {
      console.error(`[TempEmoji] Emoji ${name} of ${owner}: Discord did not answer the create (${failure.cause}); the entry stays for the pass to look the name up`);
      await forLimit;
      return refuse('unconfirmed', "I can't confirm whether the emoji was added: Discord did not answer in time. If it was added, I find it and remove it within a few minutes.");
    }
    dropEntries(new Set([name]));
    await forLimit;
    if (failure.kind === 'rate') {
      const seconds = failure.retryAfterMs === undefined ? 60 : Math.max(1, Math.ceil(failure.retryAfterMs / 1000));
      console.error(`[TempEmoji] Emoji ${name} of ${owner} was not made: rate limited for ${seconds} s`);
      return refuse('rate-limited', `Discord is limiting how fast I can add emojis. Try again in ${seconds} seconds.`);
    }
    console.error(`[TempEmoji] Emoji ${name} of ${owner} was not made: Discord answered ${failure.code ?? failure.status} ${failure.message}`);
    if (failure.code === 50045 || failure.code === 50138) return tooBig(image.length);
    if (failure.code === 30008) return refuse('list-full', "My own emoji list is full, so I can't add another emoji.");
    return refuse('discord-refused', `Discord refused the emoji: ${failure.message}`);
  }
  const id = String(created?.id ?? '');
  const live = await commit((register, now) => ({
    entries: register.entries.map(e => {
      if (e.claim?.token !== token) return e;
      const renewed = { ...e, claim: newClaim(token, now) };
      return e.name === name ? { ...renewed, id, state: 'live' as const, liveAt: now } : renewed;
    }),
  }));
  // Without a stored register the maker cannot know which victims it still holds; they are due, and a pass takes them.
  const victims = live.ok ? claimedForLimit(live.register) : [];
  const stored = live.ok ? live.register.entries.find(e => e.name === name) : undefined;
  if (!stored || stored.id !== id || stored.state !== 'live' || stored.claim?.token !== token) {
    const why = !live.ok ? live.cause : !stored ? 'the entry is not in the stored register' : stored.claim?.token !== token ? 'another removal holds the entry' : 'the entry is not live in the stored register';
    console.error(`[TempEmoji] Emoji ${name} of ${owner} was made, but its record was not saved (${why}); it is removed again`);
    const forLimit = victims.length > 0 ? removeHeld(appId, victims) : null;
    const removal = (await removeHeld(appId, [{ ...entry, id }])).results.get(name) ?? 'kept';
    if (removal === 'kept') markDue(name);
    await forLimit;
    return refuse('not-saved', NOT_SAVED, removal === 'kept');
  }
  const animated = created?.animated === true;
  const emoji: TempEmoji = { id, name, animated, text: `<${animated ? 'a' : ''}:${name}:${id}>` };
  return { entry: stored, token, appId, victims, emoji };
}

function withoutClaim(entry: EmojiEntry): EmojiEntry {
  const copy = { ...entry };
  delete copy.claim;
  return copy;
}

/** The maker's claim ends once its flow is over, so a timer, a pass or removeTemporaryEmoji can take the entry. */
function release(name: string, token: string): void {
  writeLater(register => ({
    entries: register.entries.map(e => (e.name === name && e.claim?.token === token ? withoutClaim(e) : e)),
  }), `${name} released`);
}

function markDue(name: string): void {
  writeLater((register, now) => ({
    entries: register.entries.map(e => (e.name === name && e.removeAt > now ? { ...e, removeAt: now } : e)),
  }), `${name} due now`);
}

function schedule(client: Client, entry: EmojiEntry): void {
  if (timersStopped || timers.has(entry.name)) return;
  const timer = setTimeout(() => {
    timers.delete(entry.name);
    void timedRemoval(client, entry.name).catch(error => console.error(`[TempEmoji] The removal of ${entry.name} failed:`, error));
  }, Math.min(PASS_MS, Math.max(0, entry.removeAt - Date.now())));
  timer.unref?.();
  timers.set(entry.name, timer);
}

async function timedRemoval(client: Client, name: string): Promise<void> {
  if (stoppedServing()) return;
  const appId = await appIdOf(client);
  if (!appId) return;
  const entry = readRegister().entries.find(e => e.name === name);
  if (!entry) return;
  const now = Date.now();
  if (entry.removeAt > now) {
    if (entry.state === 'live' && !claimLive(entry, now)) schedule(client, entry);
    return;
  }
  const claimed = await claimEntries((e, at) => e.name === name && e.removeAt <= at);
  if (claimed && claimed.held.length > 0) await removeHeld(appId, claimed.held);
}

// ============================================================================
// WHAT A MODULE CALLS
// ============================================================================

/**
 * Makes an emoji in the bot's own list for a message's text, removed after keepForMs (10 s to 7 days). A handler of an
 * interaction defers before calling: the call can take a minute or more.
 */
export async function createTemporaryEmoji(client: Client, want: { owner: string; image: Buffer; namePrefix?: string; keepForMs: number }): Promise<EmojiAnswer> {
  const checked = checkInput(want, [MIN_KEEP_MS, MAX_KEEP_MS]);
  if ('ok' in checked) return checked;
  const type = checkImage(want.image);
  if (typeof type !== 'string') return type;
  const made = await make(client, want.owner, want.image, type, checked.prefix, want.keepForMs);
  if ('ok' in made) return made;
  const forLimit = made.victims.length > 0 ? await removeHeld(made.appId, made.victims) : { removed: 0 };
  schedule(client, made.entry);
  release(made.entry.name, made.token);
  return { ok: true, emoji: made.emoji, removedForLimit: forLimit.removed };
}

const REACT_TEXT: Record<number, string> = {
  10008: 'I could not react: the message is gone.',
  10003: 'I could not react: the message is gone.',
  50001: "I could not react: I can't see or react in this channel.",
  50013: "I could not react: I can't see or react in this channel.",
  30010: 'I could not react: this message already has 20 different reactions.',
  90001: 'I could not react: Discord blocked the reaction.',
};

/**
 * Uploads an emoji to the bot's own list, reacts with it on the message, takes Discord's answer as the confirmation and
 * removes the emoji (after keepForMs when given, up to 7 days). A handler of an interaction defers before calling.
 */
export async function reactWithTemporaryEmoji(client: Client, want: { message: Message; owner: string; image: Buffer; namePrefix?: string; keepForMs?: number }): Promise<EmojiAnswer> {
  const keepForMs = want.keepForMs ?? 0;
  const checked = checkInput({ ...want, keepForMs }, [0, MAX_KEEP_MS]);
  if ('ok' in checked) return checked;
  const message = want.message;
  if (!message || typeof message.id !== 'string' || typeof message.channelId !== 'string') {
    console.error(`[TempEmoji] Refused a temporary emoji reaction of ${want.owner}: no message with an id and a channel id`);
    return refuse('bad-input', 'message must be a Discord message.');
  }
  const guildId = message.guildId ?? null;
  if (guildId) {
    if (!client.guilds.cache.has(guildId) || servedElsewhere(guildId)) return refuse('not-served-here', NOT_SERVED);
    const guild = client.guilds.cache.get(guildId)!;
    let me = guild.members.me;
    if (!me) {
      try { me = await guild.members.fetchMe(); } catch { me = null; }
    }
    const channel = message.channel as { permissionsFor?: (member: unknown) => { has(bits: bigint[]): boolean } | null } | null;
    const perms = me ? channel?.permissionsFor?.(me) ?? null : null;
    if (!perms) {
      console.error(`[TempEmoji] ${want.owner}: the bot's permissions in channel ${message.channelId} could not be read; no emoji was made`);
      return refuse('react-failed', 'I could not react: I could not read my permissions in this channel.');
    }
    if (!perms.has([PermissionFlagsBits.AddReactions, PermissionFlagsBits.ReadMessageHistory])) {
      return refuse('no-permission', "I can't react in this channel: I need the Add Reactions and Read Message History permissions here.");
    }
  }
  const type = checkImage(want.image);
  if (typeof type !== 'string') return type;
  const made = await make(client, want.owner, want.image, type, checked.prefix, keepForMs);
  if ('ok' in made) return made;
  const { entry, token, appId, emoji } = made;

  const forLimit = made.victims.length > 0 ? removeHeld(made.appId, made.victims) : Promise.resolve({ removed: 0 });
  let failed: EmojiAnswer | null = null;
  try {
    await send((r, signal) => r.put(Routes.channelMessageOwnReaction(message.channelId, message.id, encodeURIComponent(`${emoji.name}:${emoji.id}`)), { signal }));
  } catch (error) {
    const failure = failureOf(error);
    if (failure.kind === 'none') {
      console.error(`[TempEmoji] Emoji ${emoji.name} of ${want.owner}: Discord did not answer the reaction (${failure.cause})`);
      failed = refuse('react-unconfirmed', "I can't confirm whether the reaction was added: Discord did not answer in time.");
    } else if (failure.kind === 'rate') {
      const seconds = failure.retryAfterMs === undefined ? 60 : Math.max(1, Math.ceil(failure.retryAfterMs / 1000));
      failed = refuse('react-failed', `I could not react: Discord is limiting how fast I can react. Try again in ${seconds} seconds.`);
    } else {
      console.error(`[TempEmoji] Emoji ${emoji.name} of ${want.owner}: the reaction was refused (${failure.code ?? failure.status} ${failure.message})`);
      failed = refuse('react-failed', (failure.code !== undefined ? REACT_TEXT[failure.code] : undefined) ?? `I could not react: ${failure.message}`);
    }
  }
  let removal: 'removed' | 'gone' | 'kept' | null = null;
  if (failed || keepForMs === 0) {
    removal = (await removeHeld(appId, [entry])).results.get(entry.name) ?? 'kept';
    if (removal === 'kept') {
      if (entry.removeAt > Date.now()) markDue(entry.name);
      console.warn(`[TempEmoji] Emoji ${emoji.name} of ${want.owner} stays in the bot's emoji list until the next pass`);
    }
  }
  const { removed } = await forLimit;
  if (removal === null) {
    schedule(client, entry);
    release(entry.name, token);
  }
  const left = removal === 'kept';
  if (failed) return left ? { ...failed, emojiLeft: true } : failed;
  return { ok: true, emoji, removedForLimit: removed, ...(left ? { emojiLeft: true as const } : {}) };
}

/** Removes an emoji of this owner before its time. 'unknown' when the register holds no such entry of that owner. */
export async function removeTemporaryEmoji(client: Client, want: { owner: string; emojiId: string }): Promise<RemoveAnswer> {
  const entry = readRegister().entries.find(e => e.owner === want.owner && e.id === want.emojiId);
  if (!entry || typeof want.emojiId !== 'string') return 'unknown';
  if (stoppedServing()) return 'kept';
  const appId = await appIdOf(client);
  if (!appId) return 'kept';
  const claimed = await claimEntries(e => e.name === entry.name);
  const held = claimed?.held.find(e => e.name === entry.name && e.id === want.emojiId);
  if (!held) {
    markDue(entry.name);
    return 'kept';
  }
  const result = (await removeHeld(appId, [held])).results.get(held.name) ?? 'kept';
  if (result === 'kept') markDue(held.name);
  return result;
}

// ============================================================================
// THE PASS
// ============================================================================

const actionable = (e: EmojiEntry, now: number): boolean =>
  !claimLive(e, now) && (e.state === 'creating' || typeof e.id !== 'string' || e.removeAt <= now);

/** One pass: claims each due entry and each creating entry whose claim ran out, removes them, and times this process's own. */
export async function runTemporaryEmojiPass(client: Client): Promise<void> {
  if (passRunning) return passRunning;
  const run = (async () => {
    if (stoppedServing() || isMaintenanceGateClosed()) return;
    const by = updatedBy();
    const now = Date.now();
    const local = readRegister().entries;
    for (const e of local) {
      if (e.by === by && e.state === 'live' && typeof e.id === 'string' && e.removeAt > now) schedule(client, e);
    }
    if (!local.some(e => actionable(e, now))) return;
    const appId = await appIdOf(client);
    if (!appId) {
      console.warn("[TempEmoji] The pass did not run: the bot's application id could not be read");
      return;
    }
    const claimed = await claimEntries(actionable);
    if (claimed && claimed.held.length > 0) await removeHeld(appId, claimed.held);
  })().finally(() => { passRunning = null; });
  passRunning = run;
  return run;
}

/** Runs the pass now and every 10 minutes, until the bot stops; answers the first pass. */
export function startTemporaryEmojiPass(client: Client): Promise<void> {
  if (!passTimer) {
    passTimer = setInterval(() => {
      void runTemporaryEmojiPass(client).catch(error => console.error('[TempEmoji] The pass failed:', error));
    }, PASS_MS);
    passTimer.unref?.();
  }
  if (!stopStepAdded) {
    stopStepAdded = true;
    addStopStep(() => {
      if (passTimer) clearInterval(passTimer);
      passTimer = null;
      timersStopped = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    });
  }
  return runTemporaryEmojiPass(client).catch(error => console.error('[TempEmoji] The pass failed:', error));
}
