import fs from 'fs';
import path from 'path';
import { PermissionFlagsBits, PermissionsBitField, type Client, type Message } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  log: [] as string[],
  updates: 0,
  update: null as null | ((...a: any[]) => any),
  confirm: null as null | (() => string | undefined),
  lease: false,
  real: null as null | ((...a: any[]) => any),
  stopSteps: [] as Array<() => unknown>,
}));

vi.mock('../../src/bot/internalSetup/utils/dataManager', async orig => {
  const real = (await import('../helpers/longConfirm')).longConfirm(await orig<any>());
  h.real = real.updateGlobalModuleData;
  return {
    ...real,
    updateGlobalModuleData: (...a: any[]) => {
      h.updates += 1;
      h.log.push('update');
      return h.update ? h.update(...a) : real.updateGlobalModuleData(...a);
    },
    addStopStep: (step: () => unknown) => {
      h.stopSteps.push(step);
      return real.addStopStep(step);
    },
    confirmWrite: async (...a: any[]) => {
      const answer = h.confirm?.() ?? await real.confirmWrite(...a);
      h.log.push(`confirm ${answer}`);
      return answer;
    },
  };
});
vi.mock('../../src/bot/internalSetup/utils/dataBackends/dataReadiness', async orig => {
  const real = await orig<any>();
  return { ...real, getDataReadiness: () => (h.lease ? { leaseSet: () => true, servesGuild: () => false } : real.getDataReadiness()) };
});

import * as dm from '../../src/bot/internalSetup/utils/dataManager';
import { DataBackendUnavailableError } from '../../src/bot/internalSetup/utils/dataManager';
import { _resetRowQueue, rowQueue, updatedBy } from '../../src/bot/internalSetup/utils/sharedStore';
import { setStoppedServingHook } from '../../src/bot/internalSetup/utils/servingGate';
import { ROOT_CONFIG_PATH } from '../../src/bot/internalSetup/utils/configManager';
import {
  _emojiRegisterIdle, _resetTemporaryEmojis, _setEmojiRequestMs, _setEmojiRestFactory, CLAIM_MS, createTemporaryEmoji, PASS_MS, reactWithTemporaryEmoji,
  REGISTER_CATEGORY, REGISTER_FILE, removeTemporaryEmoji, runTemporaryEmojiPass, startTemporaryEmojiPass, type EmojiEntry,
} from '@internal/utils/temporaryEmojis';
import { getModuleRegistry, resetModuleRegistry } from '@internal/utils/moduleRegistry';
import type { LoadedModule, ModuleManifest } from '../../src/bot/types/moduleTypes';
import { setBackendKind } from '../helpers/backendKind';
import { discordError, httpError, rateLimitError } from '../helpers/fakeOwnerRest';
import { scriptedBackend } from '../helpers/scriptedPg';
import { sharedRows } from '../helpers/sharedRows';
import { WAIT_MS } from '../helpers/time.mjs';

// NB86 section 2 (design.md): temporary emojis in the bot's own emoji list, through createTemporaryEmoji,
// reactWithTemporaryEmoji, removeTemporaryEmoji and the pass. Discord is a fake REST given through _setEmojiRestFactory;
// the register runs on the throwaway data root, and tests 10 to 12 on the scripted Postgres backend.

const APP = '500000000000000001';
const BOT = '200000000000000001';
const GUILD = '600000000000000001';
const CHANNEL = '700000000000000001';
const MESSAGE = '800000000000000001';
const DATA = process.env.DATA_DIR!;
const KEY = `global/${REGISTER_CATEGORY}/${REGISTER_FILE}`;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 7)]);
const text = (value: unknown) => JSON.stringify(value, null, 2);

interface Call { method: string; route: string; options: any; aborted?: boolean }

class FakeEmojiRest {
  calls: Call[] = [];
  emojis = new Map<string, { id: string; name: string; animated: boolean }>();
  private scripts: Array<{ method: string; route: RegExp; answer: (call: Call) => unknown }> = [];
  private seq = 0;

  constructor() {
    _setEmojiRestFactory(() => ({
      get: (route: string, options: any) => this.call('get', route, options),
      post: (route: string, options: any) => this.call('post', route, options),
      put: (route: string, options: any) => this.call('put', route, options),
      delete: (route: string, options: any) => this.call('delete', route, options),
    }));
  }

  on(method: string, route: RegExp, answer: (call: Call) => unknown): this {
    this.scripts.unshift({ method, route, answer });
    return this;
  }

  fail(method: string, route: RegExp, error: Error): this {
    return this.on(method, route, () => { throw error; });
  }

  hang(method: string, route: RegExp): this {
    return this.on(method, route, () => 'hang');
  }

  add(name: string, id = `e${++this.seq}`): string {
    this.emojis.set(id, { id, name, animated: false });
    return id;
  }

  of(method: string): Call[] {
    return this.calls.filter(c => c.method === method);
  }

  deletes(): string[] {
    return this.of('delete').map(c => c.route.split('/').pop()!);
  }

  private async call(method: string, route: string, options: any): Promise<unknown> {
    const call: Call = { method, route, options };
    this.calls.push(call);
    h.log.push(`${method} ${route}`);
    for (const s of this.scripts) {
      if (s.method !== method || !s.route.test(route)) continue;
      const answer = await s.answer(call);
      if (answer === 'hang') {
        return new Promise((_, reject) => {
          const signal: AbortSignal = options.signal;
          const abort = () => { call.aborted = true; reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })); };
          if (signal.aborted) abort();
          else signal.addEventListener('abort', abort, { once: true });
        });
      }
      if (answer !== undefined) return answer;
    }
    return this.real(method, route, options);
  }

  private real(method: string, route: string, options: any): unknown {
    if (route === `/applications/${APP}/emojis` && method === 'post') {
      const id = this.add(options.body.name, `9${++this.seq}`);
      return { ...this.emojis.get(id), animated: options.body.image.startsWith('data:image/gif') };
    }
    if (route === `/applications/${APP}/emojis` && method === 'get') return { items: [...this.emojis.values()] };
    const one = new RegExp(`^/applications/${APP}/emojis/(\\w+)$`).exec(route);
    if (one && method === 'delete') {
      if (!this.emojis.delete(one[1])) throw discordError(404, 10014, 'Unknown Emoji');
      return undefined;
    }
    if (/^\/channels\/\d+\/messages\/\d+\/reactions\/.+\/@me$/.test(route) && method === 'put') return undefined;
    throw new Error(`fake emoji REST: no answer for ${method} ${route}`);
  }
}

function loaded(name: string): LoadedModule {
  const manifest = { name, version: '1.0.0', displayName: name, description: 'NB86 emoji row', author: 'test', category: 'misc' };
  return { manifest: manifest as ModuleManifest, path: path.join(DATA, 'modules', name), commands: [], events: new Map(), panels: [], exports: new Map(), initialized: true, importedFiles: [] };
}

function fakeClient(guildIds: string[] = [GUILD]): Client {
  const me = { id: BOT };
  const guilds = new Map(guildIds.map(id => [id, { id, members: { me, fetchMe: async () => me } }]));
  return { application: { id: APP }, guilds: { cache: guilds }, rest: {} } as unknown as Client;
}

const ALLOWED = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.AddReactions, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.UseExternalEmojis];

function fakeMessage(perms: bigint[] = ALLOWED, guildId: string | null = GUILD): Message {
  const bits = new PermissionsBitField(perms);
  return { id: MESSAGE, channelId: CHANNEL, guildId, channel: { permissionsFor: () => bits } } as unknown as Message;
}

/** Every register update the service queued has run, and the data layer has written it. */
async function settled(): Promise<void> {
  await _emojiRegisterIdle();
  await dm.flushAll();
}

function register(): EmojiEntry[] {
  return (dm.loadGlobalModuleData(REGISTER_FILE, REGISTER_CATEGORY, { entries: [] }) as { entries: EmojiEntry[] }).entries;
}

function registerText(): string | null {
  const file = path.join(DATA, 'global', REGISTER_CATEGORY, REGISTER_FILE);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

async function seed(entries: EmojiEntry[]): Promise<void> {
  dm.saveGlobalModuleData(REGISTER_FILE, REGISTER_CATEGORY, { entries });
  await settled();
  h.log.length = 0;
  h.updates = 0;
}

async function setLimit(value: unknown): Promise<void> {
  dm.writeRawAtomicTracked(ROOT_CONFIG_PATH, JSON.stringify({ 'temporaryEmojis.limit': value }));
  await settled();
}

const entry = (name: string, over: Partial<EmojiEntry> = {}): EmojiEntry => {
  const createdAt = over.createdAt ?? Date.now() - 1000;
  const live = (over.state ?? 'live') === 'live' ? { liveAt: createdAt } : {};
  return { name, owner: 'pat', state: 'live', createdAt, ...live, removeAt: Date.now() + 600_000, by: 'BRAVO/p-bravo', ...over };
};
const otherClaim = (until = Date.now() + CLAIM_MS) => ({ by: 'BRAVO/p-bravo', token: 'bravo-token', until });

const realNow = Date.now.bind(Date);
let skew = 0;
/** Moves the clock the service and the data layer read forward by ms (the timers stay real). */
function later(ms: number): void {
  skew += ms;
}

let rest: FakeEmojiRest;
const realSetTimeout = globalThis.setTimeout;

type Removal = { ms: number; fn: () => void; handle: NodeJS.Timeout };

/** Fires a captured removal timer now, by hand, with its real timer cleared. */
function fireNow(removal: Removal): void {
  clearTimeout(removal.handle);
  removal.fn();
}

/** Records each removal timer the service sets: its delay, its callback and its handle. */
function spyRemovals(): Removal[] {
  const seen: Removal[] = [];
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...args: unknown[]) => {
    const handle = realSetTimeout(fn, ms, ...args) as unknown as NodeJS.Timeout;
    if (String(fn).includes('timedRemoval')) seen.push({ ms: ms ?? 0, fn, handle });
    return handle;
  }) as typeof setTimeout);
  return seen;
}

beforeEach(async () => {
  skew = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  setBackendKind('file');
  _resetTemporaryEmojis();
  _setEmojiRequestMs(null);
  setStoppedServingHook(null);
  h.update = null;
  h.confirm = null;
  h.lease = false;
  resetModuleRegistry();
  for (const name of ['pat', 'fun-pack']) getModuleRegistry().register(loaded(name));
  rest = new FakeEmojiRest();
  await setLimit(10);
  await seed([]);
});

afterEach(async () => {
  await settled();
  _resetTemporaryEmojis();
  _setEmojiRestFactory(null);
  _setEmojiRequestMs(null);
  setStoppedServingHook(null);
  h.update = null;
  h.confirm = null;
  h.lease = false;
  await settled();
  resetModuleRegistry();
  setBackendKind(null);
  vi.restoreAllMocks();
});

describe('the register before Discord', () => {
  it('1: the entry is written and confirmed before the create is sent', async () => {
    let onDiskAtCreate: EmojiEntry[] = [];
    rest.on('post', /emojis$/, () => {
      onDiskAtCreate = JSON.parse(registerText() ?? '{"entries":[]}').entries;
      return undefined;
    });
    const answer = await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 60_000 });
    expect(answer.ok).toBe(true);
    const first = h.log.findIndex(l => l.startsWith('post '));
    expect(h.log.slice(0, first)).toEqual(['update', 'confirm ok']);
    expect(onDiskAtCreate).toHaveLength(1);
    expect(onDiskAtCreate[0]).toMatchObject({ owner: 'pat', state: 'creating', claim: { by: updatedBy() } });
    expect(onDiskAtCreate[0].name).toMatch(/^pat_[a-z0-9]{8}$/);
    if (!answer.ok) return;
    expect(answer.emoji.name).toBe(onDiskAtCreate[0].name);
    expect(answer.emoji.text).toBe(`<:${answer.emoji.name}:${answer.emoji.id}>`);
    await settled();
    expect(register()).toEqual([expect.objectContaining({ name: answer.emoji.name, id: answer.emoji.id, state: 'live' })]);
    expect(register()[0].claim).toBeUndefined();
  });

  it.each([
    ['a refused register write', () => { h.update = () => ({ outcome: 'refused', cause: 'io' }); }],
    ['a confirm that answers pending', () => { h.confirm = () => 'pending'; }],
    ['a confirm that answers held', () => { h.confirm = () => 'held'; }],
    ['a thrown database-backlog', () => { h.update = () => { throw new DataBackendUnavailableError('database-backlog'); }; }],
  ])('2: %s answers not-saved and no create is sent', async (_what, arrange) => {
    arrange();
    const answer = await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 60_000 });
    expect(answer).toEqual({ ok: false, reason: 'not-saved', message: 'Nothing was added: I could not save the record I need to remove the emoji later.' });
    expect(rest.calls).toEqual([]);
  });

  it('2: a made emoji whose live write is not confirmed is deleted again, and the call answers not-saved', async () => {
    let confirms = 0;
    h.confirm = () => (++confirms === 2 ? 'pending' : undefined);
    const answer = await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 60_000 });
    expect(answer).toEqual({ ok: false, reason: 'not-saved', message: 'Nothing was added: I could not save the record I need to remove the emoji later.' });
    expect(rest.of('post')).toHaveLength(1);
    expect(rest.of('delete')).toHaveLength(1);
    expect(rest.emojis.size).toBe(0);
    h.confirm = null;
    await settled();
    expect(register()).toEqual([]);
  });

  it('2: when that delete fails too, the not-saved answer carries emojiLeft and the entry stays for the pass', async () => {
    let confirms = 0;
    h.confirm = () => (++confirms === 2 ? 'held' : undefined);
    rest.fail('delete', /emojis\//, rateLimitError(5000));
    const answer = await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 60_000 });
    expect(answer).toMatchObject({ ok: false, reason: 'not-saved', emojiLeft: true });
    expect(rest.emojis.size).toBe(1);
    h.confirm = null;
    await settled();
    expect(register()).toHaveLength(1);
    expect(register()[0].removeAt).toBeLessThanOrEqual(Date.now());
  });

  it('2: when the live write is not confirmed, the call deletes no victim of the limit, and a pass after the claim deletes it once', async () => {
    await setLimit(1);
    const victimId = rest.add('pat_victim00', 'v1');
    await seed([entry('pat_victim00', { id: victimId, createdAt: Date.now() - 200_000 })]);
    let confirms = 0;
    h.confirm = () => (++confirms === 2 ? 'pending' : undefined);
    const answer = await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 60_000 });
    expect(answer).toMatchObject({ ok: false, reason: 'not-saved' });
    expect(rest.deletes()).not.toContain(victimId);
    h.confirm = null;
    await settled();
    later(CLAIM_MS + 1000);
    await runTemporaryEmojiPass(fakeClient());
    expect(rest.deletes().filter(id => id === victimId)).toHaveLength(1);
    expect(rest.emojis.has(victimId)).toBe(false);
  });

  it('1: a live write that waits past the maker\'s claim while another removal claims the entry saves no id, answers not-saved, and the emoji goes', async () => {
    const confirmsOk = () => h.log.filter(l => l === 'confirm ok').length;
    let makerToken = '';
    let pass: Promise<void> = Promise.resolve();
    rest.on('post', /emojis$/, async call => {
      makerToken = JSON.parse(registerText()!).entries[0].claim.token;
      const id = rest.add(call.options.body.name, 'late1');
      later(CLAIM_MS + 1000);
      pass = runTemporaryEmojiPass(fakeClient());
      await vi.waitFor(() => expect(confirmsOk()).toBe(2), { timeout: 5000, interval: 5 });
      return { id, name: call.options.body.name, animated: false };
    });
    let deletes = 0;
    rest.on('delete', /emojis\//, async () => {
      if (++deletes === 1) await vi.waitFor(() => expect(confirmsOk()).toBeGreaterThanOrEqual(3), { timeout: 5000, interval: 5 });
      return undefined;
    });
    const liveUnderAnother: string[] = [];
    h.update = (file: string, category: string, fallback: unknown, fn: (current: unknown) => { entries: EmojiEntry[] }) => h.real!(file, category, fallback, (current: unknown) => {
      const next = fn(current);
      for (const e of next.entries) if (e.state === 'live' && e.claim && e.claim.token !== makerToken) liveUnderAnother.push(e.name);
      return next;
    });
    const answer = await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 60_000 });
    await pass;
    await settled();
    expect(answer).toEqual({ ok: false, reason: 'not-saved', message: 'Nothing was added: I could not save the record I need to remove the emoji later.' });
    expect(liveUnderAnother).toEqual([]);
    expect(rest.of('get')).toHaveLength(1);
    expect(rest.emojis.size).toBe(0);
    expect(register()).toEqual([]);
  });

  it('1: the live write renews the maker\'s claim, so a pass during the reaction leaves the entry to the maker', async () => {
    rest.on('post', /emojis$/, () => { later(CLAIM_MS - 1000); return undefined; });
    rest.on('put', /reactions/, async () => {
      later(5000);
      await runTemporaryEmojiPass(fakeClient());
      return undefined;
    });
    const answer = await reactWithTemporaryEmoji(fakeClient(), { message: fakeMessage(), owner: 'pat', image: PNG });
    await settled();
    expect(answer).toMatchObject({ ok: true });
    expect(answer.emojiLeft).toBeUndefined();
    const put = h.log.findIndex(l => l.startsWith('put '));
    expect(rest.of('delete')).toHaveLength(1);
    expect(h.log.findIndex(l => l.startsWith('delete '))).toBeGreaterThan(put);
    expect(register()).toEqual([]);
  });
});

describe('the checks before anything is written', () => {
  const nothingDone = (before: string | null) => {
    expect(rest.calls).toEqual([]);
    expect(h.updates).toBe(0);
    expect(registerText()).toBe(before);
  };

  it.each([
    ['Add Reactions', [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]],
    ['Read Message History', [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.AddReactions]],
  ])('3: a channel without %s answers no-permission with nothing written', async (_what, perms) => {
    const before = registerText();
    const answer = await reactWithTemporaryEmoji(fakeClient(), { message: fakeMessage(perms), owner: 'pat', image: PNG });
    expect(answer).toEqual({ ok: false, reason: 'no-permission', message: "I can't react in this channel: I need the Add Reactions and Read Message History permissions here." });
    nothingDone(before);
  });

  it('3: Administrator goes on, and a channel that denies Use External Emojis still gets the reaction', async () => {
    const admin = await reactWithTemporaryEmoji(fakeClient(), { message: fakeMessage([PermissionFlagsBits.Administrator]), owner: 'pat', image: PNG });
    expect(admin.ok).toBe(true);
    const noExternal = await reactWithTemporaryEmoji(fakeClient(), {
      message: fakeMessage([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.AddReactions, PermissionFlagsBits.ReadMessageHistory]), owner: 'pat', image: PNG,
    });
    expect(noExternal.ok).toBe(true);
    expect(rest.of('put')).toHaveLength(2);
  });

  it('3: createTemporaryEmoji needs no permission and no guild', async () => {
    const answer = await createTemporaryEmoji(fakeClient([]), { owner: 'pat', image: PNG, keepForMs: 10_000 });
    expect(answer.ok).toBe(true);
  });

  it('4: 262,145 bytes answers too-big and a text file not-an-image, with no call', async () => {
    const before = registerText();
    const big = Buffer.concat([PNG, Buffer.alloc(262_145 - PNG.length)]);
    expect(await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: big, keepForMs: 10_000 }))
      .toEqual({ ok: false, reason: 'too-big', message: 'The picture is too large for an emoji (257 KB; Discord takes 256 KB).' });
    expect(await reactWithTemporaryEmoji(fakeClient(), { message: fakeMessage(), owner: 'pat', image: Buffer.from('hello, this is text') }))
      .toEqual({ ok: false, reason: 'not-an-image', message: 'Discord takes PNG, JPEG, GIF, WebP or AVIF pictures for an emoji, and this file is none of them.' });
    nothingDone(before);
    const exact = Buffer.concat([PNG, Buffer.alloc(262_144 - PNG.length)]);
    expect((await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: exact, keepForMs: 10_000 })).ok).toBe(true);
  });

  it.each([
    ['50045', discordError(400, 50045, 'File uploaded exceeds the maximum size'), 'too-big'],
    ['50138', discordError(400, 50138, 'Failed to resize asset below the maximum size: 262144'), 'too-big'],
    ['30008', discordError(400, 30008, 'Maximum number of emojis reached'), 'list-full'],
    ['a 400 with no code', httpError(400, 'Bad Request'), 'discord-refused'],
  ])('4: Discord\'s %s answers its reason and leaves no entry', async (_what, error, reason) => {
    rest.fail('post', /emojis$/, error);
    const answer = await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 10_000 });
    expect(answer).toMatchObject({ ok: false, reason });
    if (reason === 'discord-refused') expect(answer).toMatchObject({ message: 'Discord refused the emoji: Bad Request' });
    if (reason === 'list-full') expect(answer).toMatchObject({ message: "My own emoji list is full, so I can't add another emoji." });
    await settled();
    expect(register()).toEqual([]);
    expect(rest.of('post')).toHaveLength(1);
  });

  it.each([
    ['keepForMs below 10 s', { keepForMs: 9_999 }],
    ['keepForMs over 7 days', { keepForMs: 7 * 24 * 3_600_000 + 1 }],
    ['a prefix of 24 letters', { keepForMs: 10_000, namePrefix: 'a'.repeat(24) }],
    ['a prefix with a dash', { keepForMs: 10_000, namePrefix: 'fun-pack' }],
  ])('2.1: %s answers bad-input with nothing written', async (_what, over) => {
    const before = registerText();
    const answer = await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, ...over });
    expect(answer).toMatchObject({ ok: false, reason: 'bad-input' });
    nothingDone(before);
  });

  it('2.1: the default prefix turns the owner\'s dashes into underscores; 23 letters make a 32-character name', async () => {
    const a = await createTemporaryEmoji(fakeClient(), { owner: 'fun-pack', image: PNG, keepForMs: 10_000 });
    expect(a.ok && a.emoji.name).toMatch(/^fun_pack_[a-z0-9]{8}$/);
    const b = await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 10_000, namePrefix: 'A'.repeat(23) });
    expect(b.ok && b.emoji.name.length).toBe(32);
  });

  it('16: an owner that is not a loaded module answers unknown-owner, and another owner\'s id answers unknown, with nothing written or sent', async () => {
    const before = registerText();
    expect(await createTemporaryEmoji(fakeClient(), { owner: 'ghost', image: PNG, keepForMs: 10_000 })).toMatchObject({ ok: false, reason: 'unknown-owner' });
    expect(await reactWithTemporaryEmoji(fakeClient(), { message: fakeMessage(), owner: 'ghost', image: PNG })).toMatchObject({ ok: false, reason: 'unknown-owner' });
    nothingDone(before);
    await seed([entry('fun_pack_aaaaaaaa', { owner: 'fun-pack', id: 'f1' })]);
    const seeded = registerText();
    expect(await removeTemporaryEmoji(fakeClient(), { owner: 'pat', emojiId: 'f1' })).toBe('unknown');
    nothingDone(seeded);
  });
});

describe('the limit', () => {
  it('5: with a limit of 10, the 11th create claims the oldest entry, deletes it by id after the create and drops it', async () => {
    const owners = ['pat', 'fun-pack'];
    const seeded = Array.from({ length: 10 }, (_, i) => entry(`old_${i}`, { owner: owners[i % 2], id: rest.add(`old_${i}`, `o${i}`), createdAt: Date.now() - 200_000 + i }));
    await seed(seeded);
    const answer = await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 60_000 });
    expect(answer).toMatchObject({ ok: true, removedForLimit: 1 });
    const post = h.log.findIndex(l => l.startsWith('post '));
    const del = h.log.findIndex(l => l.startsWith('delete '));
    expect(post).toBeGreaterThan(-1);
    expect(del).toBeGreaterThan(post);
    expect(rest.deletes()).toEqual(['o0']);
    await settled();
    const names = register().map(e => e.name);
    expect(names).toHaveLength(10);
    expect(names).not.toContain('old_0');
  });

  it('5: a limit of 3 holds 3', async () => {
    await setLimit(3);
    for (let i = 0; i < 5; i++) {
      later(CLAIM_MS + 1000);
      const answer = await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 3_600_000 });
      expect(answer).toMatchObject({ ok: true, removedForLimit: i < 3 ? 0 : 1 });
      await settled();
    }
    expect(register()).toHaveLength(3);
    expect(rest.emojis.size).toBe(3);
  });

  it('5: an entry under a live claim is never taken; when every counted entry holds one the call answers limit-reached and sends nothing', async () => {
    await setLimit(2);
    await seed([entry('claimed_old', { id: 'c1', createdAt: 1, claim: otherClaim() }), entry('free_new', { id: rest.add('free_new', 'f1'), createdAt: 2 })]);
    expect(await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 60_000 })).toMatchObject({ ok: true, removedForLimit: 1 });
    expect(rest.deletes()).toEqual(['f1']);
    await seed([entry('claimed_a', { id: 'c1', claim: otherClaim() }), entry('claimed_b', { id: 'c2', claim: otherClaim() })]);
    rest.calls.length = 0;
    expect(await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 60_000 }))
      .toEqual({ ok: false, reason: 'limit-reached', message: '2 of my temporary emojis are in use right now, which is my limit. Try again in a minute.' });
    expect(rest.calls).toEqual([]);
    expect(register().map(e => e.name)).toEqual(['claimed_a', 'claimed_b']);
  });

  it('5: the limit takes no entry made less than 2 minutes ago, even with no claim; past 2 minutes it does', async () => {
    await setLimit(1);
    const made = await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 3_600_000 });
    expect(made.ok).toBe(true);
    await settled();
    expect(register()[0].claim).toBeUndefined();
    rest.calls.length = 0;
    expect(await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 60_000 })).toMatchObject({ ok: false, reason: 'limit-reached' });
    expect(rest.calls).toEqual([]);
    later(CLAIM_MS + 1000);
    expect(await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 60_000 })).toMatchObject({ ok: true, removedForLimit: 1 });
    expect(rest.deletes()).toEqual([made.ok ? made.emoji.id : '']);
  });

  it.each([
    ['another instance\'s pass claims every entry whose claim ran out during the wait', 'during-wait'],
    ['another instance\'s pass runs while the maker deletes the victim', 'during-delete'],
  ])('5: a live write that runs more than 2 minutes after the first claim: %s; the victim is deleted once', async (_what, when) => {
    await setLimit(1);
    const victimId = rest.add('pat_victim00', 'v1');
    await seed([entry('pat_victim00', { id: victimId, createdAt: Date.now() - 200_000 })]);
    const otherPass = () => dm.updateGlobalModuleData(REGISTER_FILE, REGISTER_CATEGORY, { entries: [] }, (current: any) => ({
      entries: (current.entries as EmojiEntry[]).map(e => ((!e.claim || e.claim.until <= Date.now()) && (e.state === 'creating' || e.removeAt <= Date.now()) ? { ...e, claim: otherClaim() } : e)),
    }));
    rest.on('post', /emojis$/, async () => {
      later(CLAIM_MS + 1000);
      if (when === 'during-wait') {
        otherPass();
        await dm.flushAll();
      }
      return undefined;
    });
    let pass: Promise<void> = Promise.resolve();
    let first = true;
    rest.on('delete', new RegExp(`/emojis/${victimId}$`), async () => {
      if (when === 'during-delete' && first) {
        first = false;
        pass = runTemporaryEmojiPass(fakeClient());
        await pass;
      }
      return undefined;
    });
    const answer = await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 3_600_000 });
    await pass;
    await settled();
    if (when === 'during-wait') {
      expect(answer).toMatchObject({ ok: false, reason: 'not-saved' });
      expect(rest.deletes()).not.toContain(victimId);
      expect(register().find(e => e.name === 'pat_victim00')?.claim?.token).toBe('bravo-token');
      const theirs = await rest['call']('delete', `/applications/${APP}/emojis/${victimId}`, { signal: AbortSignal.timeout(1000) }).then(() => 'removed', () => 'unknown');
      expect(theirs).toBe('removed');
    } else {
      expect(answer).toMatchObject({ ok: true, removedForLimit: 1 });
      expect(rest.deletes().filter(id => id === victimId)).toHaveLength(1);
      expect(register().map(e => e.name)).not.toContain('pat_victim00');
    }
    expect(rest.emojis.has(victimId)).toBe(false);
  });

  it('5: the 2 minutes count from when the emoji went live: a release after a long wait, then a create at the limit, leaves it', async () => {
    await setLimit(1);
    let posts = 0;
    rest.on('post', /emojis$/, () => { if (++posts === 1) later(CLAIM_MS + 1000); return undefined; });
    const made = await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 3_600_000 });
    expect(made.ok).toBe(true);
    await settled();
    const [stored] = register();
    expect(stored.claim).toBeUndefined();
    expect(Date.now() - stored.createdAt).toBeGreaterThan(CLAIM_MS);
    expect(Date.now() - stored.liveAt!).toBeLessThan(CLAIM_MS);
    rest.calls.length = 0;
    expect(await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 60_000 })).toMatchObject({ ok: false, reason: 'limit-reached' });
    expect(rest.calls).toEqual([]);
    later(CLAIM_MS + 1000);
    expect(await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 60_000 })).toMatchObject({ ok: true, removedForLimit: 1 });
    expect(rest.deletes()).toEqual([made.ok ? made.emoji.id : '']);
  });

  it('5: a due entry with no live claim does not count against the limit', async () => {
    await setLimit(1);
    await seed([entry('due_one', { id: rest.add('due_one', 'd1'), removeAt: Date.now() - 1 })]);
    expect(await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 60_000 })).toMatchObject({ ok: true, removedForLimit: 0 });
    expect(rest.of('delete')).toEqual([]);
    await settled();
    expect(register().find(e => e.name === 'due_one')?.claim).toBeUndefined();
  });

  it.each([0, 500, 2.5, 'ten'])('5: a limit of %s counts as 10 and is logged once', async value => {
    await setLimit(value);
    await seed(Array.from({ length: 10 }, (_, i) => entry(`old_${i}`, { id: rest.add(`old_${i}`, `o${i}`), createdAt: i })));
    expect(await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 60_000 })).toMatchObject({ ok: true, removedForLimit: 1 });
    expect(await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 60_000 })).toMatchObject({ ok: true, removedForLimit: 1 });
    const lines = (console.error as any).mock.calls.filter((c: any[]) => String(c[0]).includes('temporaryEmojis.limit'));
    expect(lines).toEqual([[`[TempEmoji] temporaryEmojis.limit is ${JSON.stringify(value)}, not a whole number from 1 to 100; 10 is used`]]);
  });

  it('5: an unset limit reads the default 10 from the schema', async () => {
    dm.writeRawAtomicTracked(ROOT_CONFIG_PATH, '{}');
    await settled();
    await seed(Array.from({ length: 9 }, (_, i) => entry(`old_${i}`, { id: `o${i}`, claim: otherClaim(Date.now() + 10 * CLAIM_MS) })));
    const tenth = await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 600_000 });
    expect(tenth).toMatchObject({ ok: true, removedForLimit: 0 });
    await settled();
    later(CLAIM_MS + 1000);
    expect(await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 60_000 })).toMatchObject({ ok: true, removedForLimit: 1 });
    expect(rest.deletes()).toEqual([tenth.ok ? tenth.emoji.id : '']);
  });
});

describe('the reaction and the removal', () => {
  it('6: keepForMs 0 sends the PUT with encodeURIComponent(name:id), then the DELETE, then drops the entry', async () => {
    const answer = await reactWithTemporaryEmoji(fakeClient(), { message: fakeMessage(), owner: 'pat', image: PNG });
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    const { name, id } = answer.emoji;
    expect(rest.calls.map(c => `${c.method} ${c.route}`)).toEqual([
      `post /applications/${APP}/emojis`,
      `put /channels/${CHANNEL}/messages/${MESSAGE}/reactions/${encodeURIComponent(`${name}:${id}`)}/@me`,
      `delete /applications/${APP}/emojis/${id}`,
    ]);
    expect(answer.emojiLeft).toBeUndefined();
    await settled();
    expect(register()).toEqual([]);
    expect(rest.emojis.size).toBe(0);
  });

  it('6: a reaction in a DM needs no guild and no permission check', async () => {
    const answer = await reactWithTemporaryEmoji(fakeClient([]), { message: fakeMessage([], null), owner: 'pat', image: PNG });
    expect(answer.ok).toBe(true);
  });

  it('6: with keepForMs the DELETE comes at removeAt', async () => {
    const start = realNow();
    const answer = await reactWithTemporaryEmoji(fakeClient(), { message: fakeMessage(), owner: 'pat', image: PNG, keepForMs: 600 });
    expect(answer.ok).toBe(true);
    expect(rest.of('delete')).toEqual([]);
    await settled();
    expect(register()[0]).toMatchObject({ state: 'live' });
    expect(register()[0].claim).toBeUndefined();
    await vi.waitFor(() => expect(rest.of('delete')).toHaveLength(1), { timeout: WAIT_MS, interval: 20 });
    expect(realNow() - start).toBeGreaterThanOrEqual(590);
    await settled();
    await vi.waitFor(async () => { await settled(); expect(register()).toEqual([]); }, { timeout: WAIT_MS, interval: 20 });
  });

  it('6: a timer that fires before removeAt by the clock arms again with no register write, and the DELETE comes once', async () => {
    const removals = spyRemovals();
    const answer = await reactWithTemporaryEmoji(fakeClient(), { message: fakeMessage(), owner: 'pat', image: PNG, keepForMs: 60_000 });
    expect(answer.ok).toBe(true);
    await settled();
    expect(removals).toHaveLength(1);
    h.updates = 0;
    fireNow(removals[0]);
    await vi.waitFor(() => expect(removals).toHaveLength(2), { timeout: WAIT_MS, interval: 5 });
    expect(h.updates).toBe(0);
    expect(rest.of('delete')).toEqual([]);
    later(60_000);
    fireNow(removals[1]);
    await vi.waitFor(() => expect(rest.of('delete')).toHaveLength(1), { timeout: WAIT_MS, interval: 20 });
    await vi.waitFor(async () => { await settled(); expect(register()).toEqual([]); }, { timeout: WAIT_MS, interval: 20 });
    expect(rest.of('delete')).toHaveLength(1);
  });

  it('6: a removal timer is never set past PASS_MS, and a capped wake re-arms with no register write', async () => {
    const removals = spyRemovals();
    const warnings: string[] = [];
    const onWarning = (w: Error) => warnings.push(w.name);
    process.on('warning', onWarning);
    try {
      await seed([entry('pat_farfar00', { id: rest.add('pat_farfar00', 'f1'), removeAt: Date.now() + 30 * 86_400_000, by: updatedBy() })]);
      await startTemporaryEmojiPass(fakeClient());
      await settled();
      h.updates = 0;
      await new Promise(resolve => realSetTimeout(resolve, 400));
      expect(removals).toHaveLength(1);
      expect(removals[0].ms).toBeLessThanOrEqual(PASS_MS);
      expect(warnings).not.toContain('TimeoutOverflowWarning');
      fireNow(removals[0]);
      await new Promise(resolve => realSetTimeout(resolve, 200));
      await settled();
      expect(h.updates).toBe(0);
      expect(removals).toHaveLength(2);
      expect(removals[1].ms).toBeLessThanOrEqual(PASS_MS);
      expect(rest.deletes()).toEqual([]);
    } finally {
      process.off('warning', onWarning);
    }
  });

  it('6: after the stop step, a timer that fires for an entry not yet due arms no new timer', async () => {
    const removals = spyRemovals();
    await seed([entry('pat_stopped0', { id: rest.add('pat_stopped0', 's1'), removeAt: Date.now() + 600_000, by: updatedBy() })]);
    await startTemporaryEmojiPass(fakeClient());
    await settled();
    expect(removals).toHaveLength(1);
    const steps = h.stopSteps.filter(step => String(step).includes('timersStopped'));
    expect(steps).toHaveLength(1);
    await steps[0]();
    fireNow(removals[0]);
    await new Promise(resolve => realSetTimeout(resolve, 200));
    await settled();
    expect(removals).toHaveLength(1);
    expect(h.updates).toBe(0);
    expect(rest.deletes()).toEqual([]);
  });

  it('13: a failed reaction answers react-failed with its text and deletes the emoji', async () => {
    const cases: Array<[Error, string]> = [
      [discordError(404, 10008, 'Unknown Message'), 'I could not react: the message is gone.'],
      [discordError(400, 30010, 'Maximum number of reactions reached (20)'), 'I could not react: this message already has 20 different reactions.'],
      [discordError(403, 90001, 'Reaction was blocked'), 'I could not react: Discord blocked the reaction.'],
      [discordError(400, 12345, 'Something new'), 'I could not react: Something new'],
    ];
    for (const [error, message] of cases) {
      rest.fail('put', /reactions/, error);
      const answer = await reactWithTemporaryEmoji(fakeClient(), { message: fakeMessage(), owner: 'pat', image: PNG, keepForMs: 60_000 });
      expect(answer).toEqual({ ok: false, reason: 'react-failed', message });
    }
    expect(rest.of('delete')).toHaveLength(4);
    await settled();
    expect(register()).toEqual([]);
  });

  it('13: when the delete after a failed reaction answers 429 the answer carries emojiLeft and the entry stays due', async () => {
    rest.fail('put', /reactions/, discordError(404, 10008, 'Unknown Message'));
    rest.fail('delete', /emojis\//, rateLimitError(5000));
    const answer = await reactWithTemporaryEmoji(fakeClient(), { message: fakeMessage(), owner: 'pat', image: PNG, keepForMs: 60_000 });
    expect(answer).toEqual({ ok: false, reason: 'react-failed', message: 'I could not react: the message is gone.', emojiLeft: true });
    await settled();
    expect(register()).toHaveLength(1);
    expect(register()[0].removeAt).toBeLessThanOrEqual(Date.now());
  });

  it('13: a reaction with no answer in time answers react-unconfirmed, and the emoji is still deleted', async () => {
    _setEmojiRequestMs(150);
    rest.hang('put', /reactions/);
    const answer = await reactWithTemporaryEmoji(fakeClient(), { message: fakeMessage(), owner: 'pat', image: PNG });
    expect(answer).toEqual({ ok: false, reason: 'react-unconfirmed', message: "I can't confirm whether the reaction was added: Discord did not answer in time." });
    expect(rest.of('put')[0].aborted).toBe(true);
    expect(rest.of('delete')).toHaveLength(1);
    expect(rest.emojis.size).toBe(0);
  });

  it('8: 10014 on delete drops the entry', async () => {
    rest.on('delete', /emojis\//, () => { throw discordError(404, 10014, 'Unknown Emoji'); });
    const answer = await reactWithTemporaryEmoji(fakeClient(), { message: fakeMessage(), owner: 'pat', image: PNG });
    expect(answer.ok).toBe(true);
    expect(answer.emojiLeft).toBeUndefined();
    await settled();
    expect(register()).toEqual([]);
  });

  it.each([
    ['a 429', (r: FakeEmojiRest) => r.fail('delete', /emojis\//, rateLimitError(5000))],
    ['a timeout', (r: FakeEmojiRest) => { _setEmojiRequestMs(150); r.hang('delete', /emojis\//); }],
  ])('8: %s on delete keeps the entry due with its claim; the first pass after the claim ran out deletes it', async (_what, arrange) => {
    arrange(rest);
    const answer = await reactWithTemporaryEmoji(fakeClient(), { message: fakeMessage(), owner: 'pat', image: PNG });
    expect(answer).toMatchObject({ ok: true, emojiLeft: true });
    await settled();
    const [kept] = register();
    expect(kept.claim?.by).toBe(updatedBy());
    expect(kept.removeAt).toBeLessThanOrEqual(Date.now());
    const fresh = new FakeEmojiRest();
    fresh.add(kept.name, kept.id!);
    _setEmojiRequestMs(null);
    await runTemporaryEmojiPass(fakeClient());
    expect(fresh.calls).toEqual([]);
    later(CLAIM_MS + 1000);
    await runTemporaryEmojiPass(fakeClient());
    expect(fresh.deletes()).toEqual([kept.id]);
    await settled();
    expect(register()).toEqual([]);
  });

  it('removeTemporaryEmoji removes an emoji of its owner before its time', async () => {
    const made = await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 600_000 });
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    await settled();
    expect(await removeTemporaryEmoji(fakeClient(), { owner: 'pat', emojiId: made.emoji.id })).toBe('removed');
    await settled();
    expect(register()).toEqual([]);
    expect(await removeTemporaryEmoji(fakeClient(), { owner: 'pat', emojiId: made.emoji.id })).toBe('unknown');
  });

  it('removeTemporaryEmoji answers kept while another instance holds the claim, and sends nothing', async () => {
    await seed([entry('pat_held0000', { id: rest.add('pat_held0000', 'h1'), claim: otherClaim() })]);
    expect(await removeTemporaryEmoji(fakeClient(), { owner: 'pat', emojiId: 'h1' })).toBe('kept');
    expect(rest.calls).toEqual([]);
    await settled();
    expect(register()[0].removeAt).toBeLessThanOrEqual(Date.now());
  });
});

describe('the pass', () => {
  it('7: a start deletes a due live entry and a creating entry found by name; this process\'s in-time entry is timed, another\'s is not', async () => {
    const past = Date.now() - 1;
    rest.add('pat_aaaaaaaa', 'a1');
    rest.add('pat_bbbbbbbb', 'b1');
    rest.add('pat_bbbbbbbb', 'b2');
    rest.add('pat_cccccccc', 'c1');
    rest.add('pat_dddddddd', 'd1');
    await seed([
      entry('pat_aaaaaaaa', { id: 'a1', removeAt: past }),
      entry('pat_bbbbbbbb', { state: 'creating', claim: otherClaim(past) }),
      entry('pat_cccccccc', { id: 'c1', removeAt: Date.now() + 500, by: updatedBy() }),
      entry('pat_dddddddd', { id: 'd1', removeAt: Date.now() + 500 }),
    ]);
    await startTemporaryEmojiPass(fakeClient());
    expect(rest.of('get')).toHaveLength(1);
    expect(rest.deletes().sort()).toEqual(['a1', 'b1', 'b2']);
    await settled();
    expect(register().map(e => e.name)).toEqual(['pat_cccccccc', 'pat_dddddddd']);
    await vi.waitFor(() => expect(rest.deletes()).toContain('c1'), { timeout: 5000, interval: 20 });
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(rest.deletes()).not.toContain('d1');
    await vi.waitFor(async () => { await settled(); expect(register().map(e => e.name)).toEqual(['pat_dddddddd']); }, { timeout: WAIT_MS, interval: 20 });
  });

  it('7: a creating entry whose name Discord does not hold is dropped; one whose list read fails stays', async () => {
    await seed([entry('pat_never000', { state: 'creating', claim: otherClaim(Date.now() - 1) })]);
    rest.fail('get', /emojis$/, httpError(502, 'Bad Gateway'));
    await runTemporaryEmojiPass(fakeClient());
    await settled();
    expect(register()).toHaveLength(1);
    const fresh = new FakeEmojiRest();
    later(CLAIM_MS + 1000);
    await runTemporaryEmojiPass(fakeClient());
    expect(fresh.deletes()).toEqual([]);
    await settled();
    expect(register()).toEqual([]);
  });

  it('7: a pass with nothing due writes and sends nothing', async () => {
    await seed([entry('pat_intime00', { id: 'i1' })]);
    await runTemporaryEmojiPass(fakeClient());
    expect(rest.calls).toEqual([]);
    expect(h.updates).toBe(0);
  });

  it('9: stoppedServing answers not-served-here with nothing written, and the pass does nothing', async () => {
    await seed([entry('pat_dueeeeee', { id: rest.add('pat_dueeeeee', 'x1'), removeAt: Date.now() - 1 })]);
    const before = registerText();
    setStoppedServingHook(() => true);
    expect(await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 10_000 })).toMatchObject({ ok: false, reason: 'not-served-here' });
    expect(await reactWithTemporaryEmoji(fakeClient(), { message: fakeMessage(), owner: 'pat', image: PNG })).toMatchObject({ ok: false, reason: 'not-served-here' });
    await runTemporaryEmojiPass(fakeClient());
    expect(rest.calls).toEqual([]);
    expect(h.updates).toBe(0);
    expect(registerText()).toBe(before);
  });

  it('9: a reaction on a message whose guild is cached but whose shard is not in the lease answers not-served-here', async () => {
    const before = registerText();
    setBackendKind('postgres');
    h.lease = true;
    expect(await reactWithTemporaryEmoji(fakeClient(), { message: fakeMessage(), owner: 'pat', image: PNG })).toMatchObject({ ok: false, reason: 'not-served-here' });
    h.lease = false;
    setBackendKind('file');
    expect(await reactWithTemporaryEmoji(fakeClient([]), { message: fakeMessage(), owner: 'pat', image: PNG })).toMatchObject({ ok: false, reason: 'not-served-here' });
    expect(rest.calls).toEqual([]);
    expect(h.updates).toBe(0);
    expect(registerText()).toBe(before);
  });
});

describe('the create\'s outcomes', () => {
  it('14: a create with no answer in time answers unconfirmed, sends one POST, and the first pass after the claim ran out finds the emoji by name', async () => {
    _setEmojiRequestMs(150);
    let made = '';
    rest.on('post', /emojis$/, call => { made = call.options.body.name; return 'hang'; });
    const answer = await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 10_000 });
    expect(answer).toEqual({
      ok: false, reason: 'unconfirmed',
      message: "I can't confirm whether the emoji was added: Discord did not answer in time. If it was added, I find it and remove it within a few minutes.",
    });
    expect(rest.of('post')).toHaveLength(1);
    expect(rest.of('post')[0].aborted).toBe(true);
    await settled();
    expect(register()).toEqual([expect.objectContaining({ name: made, state: 'creating' })]);
    rest.add(made, 'late1');
    _setEmojiRequestMs(null);
    await runTemporaryEmojiPass(fakeClient());
    expect(rest.of('get')).toEqual([]);
    later(CLAIM_MS + 1000);
    await runTemporaryEmojiPass(fakeClient());
    expect(rest.deletes()).toEqual(['late1']);
    expect(rest.of('post')).toHaveLength(1);
    await settled();
    expect(register()).toEqual([]);
  });

  it('15: a rate-limited create answers rate-limited, sends nothing again and leaves no entry', async () => {
    rest.fail('post', /emojis$/, rateLimitError(2500, '/applications/:id/emojis'));
    const answer = await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 10_000 });
    expect(answer).toEqual({ ok: false, reason: 'rate-limited', message: 'Discord is limiting how fast I can add emojis. Try again in 3 seconds.' });
    expect(rest.calls).toHaveLength(1);
    await settled();
    expect(register()).toEqual([]);
  });

  it('17: no call writes the image: the data root changes only in the register, which holds no image bytes', async () => {
    const files = (dir: string): Map<string, number> => {
      const out = new Map<string, number>();
      for (const name of fs.readdirSync(dir, { recursive: true }) as string[]) {
        const full = path.join(dir, name);
        if (fs.statSync(full).isFile()) out.set(full, fs.statSync(full).mtimeMs);
      }
      return out;
    };
    const before = files(DATA);
    const image = Buffer.concat([PNG, Buffer.from('UNIQUE-IMAGE-MARK-'.repeat(20))]);
    const answer = await createTemporaryEmoji(fakeClient(), { owner: 'pat', image, keepForMs: 60_000 });
    expect(answer.ok).toBe(true);
    await settled();
    const after = files(DATA);
    const changed = [...after].filter(([file, mtime]) => before.get(file) !== mtime).map(([file]) => path.relative(DATA, file));
    expect(changed).toEqual([path.join('global', REGISTER_CATEGORY, REGISTER_FILE)]);
    const stored = registerText()!;
    expect(stored).not.toContain('UNIQUE-IMAGE-MARK');
    expect(stored).not.toContain(image.toString('base64').slice(0, 40));
    for (const file of after.keys()) expect(fs.readFileSync(file).includes('UNIQUE-IMAGE-MARK')).toBe(false);
  });
});

describe('fleet: the register as a shared key on Postgres', () => {
  let rows: ReturnType<typeof sharedRows>;
  let rig: ReturnType<typeof scriptedBackend>;

  beforeEach(async () => {
    await settled();
    _resetRowQueue();
    setBackendKind('postgres');
    rows = sharedRows();
    rig = scriptedBackend(rows.answer);
    dm.setGuildDataBackend(rig.backend);
  });

  afterEach(async () => {
    rows.fault = undefined;
    await settled();
    dm.setGuildDataBackend(null);
    _resetRowQueue();
    await rig.backend.stop();
  });

  async function storedFirst(entries: EmojiEntry[]): Promise<void> {
    const res = dm.updateGlobalData(REGISTER_FILE, { entries: [] }, () => ({ entries }), REGISTER_CATEGORY);
    expect(res.outcome).toBe('saved');
    await settled();
    expect(rows.docs.get(KEY)).toBeDefined();
    h.log.length = 0;
    h.updates = 0;
  }

  /** Another machine's write of the register, stored before this process's next flush reaches the database. */
  function beforeOurFlush(value: { entries: EmojiEntry[] }): void {
    let done = false;
    rows.fault = sql => {
      if (!done && /pg_advisory_xact_lock/.test(sql)) {
        done = true;
        rows.put(KEY, text(value));
      }
      return undefined;
    };
  }

  const stored = (): EmojiEntry[] => JSON.parse(rows.docs.get(KEY)!.body.toString('utf8')).entries;

  it('10: one leftover: the re-run keeps the other machine\'s live claim, the read back holds no token of ours, and no DELETE is sent', async () => {
    const leftover = entry('pat_leftover', { id: rest.add('pat_leftover', 'l1'), removeAt: Date.now() - 1 });
    await storedFirst([leftover]);
    beforeOurFlush({ entries: [{ ...leftover, claim: otherClaim() }] });
    await runTemporaryEmojiPass(fakeClient());
    expect(h.log).toContain('confirm ok');
    expect(rest.of('delete')).toEqual([]);
    expect(stored()).toEqual([{ ...leftover, claim: otherClaim(stored()[0].claim!.until) }]);
    expect(stored()[0].claim!.token).toBe('bravo-token');
    expect(register()[0].claim!.token).toBe('bravo-token');
  });

  it('10: with no other machine in between, this process takes the claim and deletes the leftover once', async () => {
    const leftover = entry('pat_leftover', { id: rest.add('pat_leftover', 'l1'), removeAt: Date.now() - 1 });
    await storedFirst([leftover]);
    await runTemporaryEmojiPass(fakeClient());
    expect(rest.deletes()).toEqual(['l1']);
    await settled();
    expect(stored()).toEqual([]);
  });

  it('11: the limit: a stored register full of other machines\' live claims adds no entry, and the call answers limit-reached with no create sent', async () => {
    await storedFirst([]);
    const theirs = Array.from({ length: 10 }, (_, i) => entry(`bravo_${i}`, { id: `b${i}`, claim: otherClaim() }));
    beforeOurFlush({ entries: theirs });
    const answer = await createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 60_000 });
    expect(answer).toMatchObject({ ok: false, reason: 'limit-reached' });
    expect(rest.of('post')).toEqual([]);
    expect(stored().map(e => e.name)).toEqual(theirs.map(e => e.name));
  });

  it('12: two passes over three due entries, the other machine\'s update landing first: each entry is deleted once over both', async () => {
    const due = ['pat_due00001', 'pat_due00002', 'pat_due00003'].map((name, i) => entry(name, { id: rest.add(name, `d${i + 1}`), removeAt: Date.now() - 1 }));
    await storedFirst(due);
    // The other machine's pass read the register when the third entry still held a live claim, and claimed the first two.
    const bravoClaim = otherClaim();
    beforeOurFlush({ entries: due.map((e, i) => (i < 2 ? { ...e, claim: bravoClaim } : e)) });
    await runTemporaryEmojiPass(fakeClient());
    const ours = rest.deletes();
    const bravoHeld = stored().filter(e => e.claim?.token === bravoClaim.token).map(e => e.id!);
    expect(ours).toEqual(['d3']);
    expect(bravoHeld.sort()).toEqual(['d1', 'd2']);
    // The other machine then deletes what it holds on the same Discord; a second DELETE of an id would answer 10014.
    const answers: string[] = [];
    for (const id of bravoHeld) {
      answers.push(await rest['call']('delete', `/applications/${APP}/emojis/${id}`, { signal: AbortSignal.timeout(1000) }).then(() => 'removed', () => 'unknown'));
    }
    expect(answers).toEqual(['removed', 'removed']);
    expect(rest.deletes().sort()).toEqual(['d1', 'd2', 'd3']);
    expect(rest.emojis.size).toBe(0);
  });

  /** Holds this process's next flush of the register on the wire, after the other machine's write is stored, until let go. */
  function holdOurFlush(value?: { entries: EmojiEntry[] }) {
    let onWire = false;
    let letGo: () => void = () => undefined;
    const gate = new Promise<void>(resolve => { letGo = resolve; });
    let done = false;
    rows.fault = async sql => {
      if (done || !/pg_advisory_xact_lock/.test(sql)) return undefined;
      done = true;
      if (value) rows.put(KEY, text(value));
      onWire = true;
      await gate;
      return undefined;
    };
    return { onWire: () => onWire, letGo: () => letGo() };
  }

  it('1: no second op of the register exists while an update of the service is on the wire; a second call waits its turn', async () => {
    await storedFirst([]);
    const hold = holdOurFlush();
    const first = createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 60_000 });
    await vi.waitFor(() => expect(hold.onWire()).toBe(true), { timeout: WAIT_MS, interval: 5 });
    const second = createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 60_000 });
    await new Promise(resolve => setTimeout(resolve, 50));
    const opsWhileOnWire = rowQueue.ops(KEY).length;
    hold.letGo();
    expect(opsWhileOnWire).toBe(1);
    expect(await first).toMatchObject({ ok: true });
    expect(await second).toMatchObject({ ok: true });
    await settled();
    expect(stored().map(e => e.state)).toEqual(['live', 'live']);
  });

  it('1: the other machine fills the limit and a second local op starts while ours is on the wire: the call decides on what landed, answers limit-reached and sends no create', async () => {
    await storedFirst([]);
    const theirs = Array.from({ length: 10 }, (_, i) => entry(`bravo_${i}`, { id: `b${i}`, claim: otherClaim() }));
    const hold = holdOurFlush({ entries: theirs });
    const call = createTemporaryEmoji(fakeClient(), { owner: 'pat', image: PNG, keepForMs: 60_000 });
    await vi.waitFor(() => expect(hold.onWire()).toBe(true), { timeout: WAIT_MS, interval: 5 });
    const second = dm.updateGlobalModuleData(REGISTER_FILE, REGISTER_CATEGORY, { entries: [] }, (v: unknown) => v).outcome;
    const opsWhileOnWire = rowQueue.ops(KEY).length;
    hold.letGo();
    expect(second).toBe('saved');
    expect(opsWhileOnWire).toBe(2);
    expect(await call).toMatchObject({ ok: false, reason: 'limit-reached' });
    expect(rest.of('post')).toEqual([]);
    await settled();
    expect(stored().map(e => e.name)).toEqual(theirs.map(e => e.name));
  });
});
