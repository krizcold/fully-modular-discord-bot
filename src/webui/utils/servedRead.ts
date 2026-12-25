// The web UI's reads of a document an editor opens or a backup copies, from the
// process that serves it: the bot child while it runs (its working set and its
// write queue hold writes this process cannot see), this process's own queue
// for a write it queued itself. A read made while the bot is down says so. A
// file that exists but cannot be read is an error, never an absent file.

import * as path from 'path';
import { readRawStrict } from '../../bot/internalSetup/utils/dataManager';
import { filesPending } from '../../bot/internalSetup/utils/dataBackends/fileBackend';
import { rowBackend, rowQueue, sharedKeyOf } from '../../bot/internalSetup/utils/sharedStore';
import { resolveDataBackend } from '../../utils/envLoader';
import { failureOf } from '../../bot/internalSetup/utils/dataBackends/guildRequestSql';
import { NB7_TEXTS, remoteReadDoc, runHolderCheck, switchOnNotHeld, type CheckAnswer, type Plan } from './guildRequests';
import { noRetryText, unreachableText } from './webuiDataReader';
import { hopFailure } from '../routes/hopFailure';
import type { BotManager } from '../botManager';

/**
 * childQueued: the child still holds a queued write of the file, so a write from this process now could land under it.
 * unstorable: a postgres-routed doc the bot would refuse to write against the guild's other keys, with the reason.
 */
export type ServedRead =
  | { ok: true; content: string | null; notice?: string; childQueued?: boolean; childFailing?: boolean; unstorable?: string }
  | { ok: false; status: number; error: string; code?: string };

export const BOT_DOWN_DISK_NOTICE = "The bot is not running: this was read from this node's disk, and a change the bot had not saved yet is not in it.";
export const BOT_DOWN_DATABASE_NOTICE = 'The bot is not running: this was read from the database, and a change the bot had not saved yet is not in it.';
export const STILL_WRITING = 'A save of this file is still being written; retry in a moment.';
export const WRITE_FAILING = 'The bot has not been able to write an earlier save of this file yet (its attempts are failing; see the bot logs); nothing was saved.';

const unreadable = (code: string): { ok: false; status: number; error: string } => ({
  ok: false,
  status: 500,
  error: `The stored file could not be read (${code}); nothing was changed.`,
});

/** The refusal for a write while the child holds a queued write of the same file. */
export function childQueuedError(read: { childFailing?: boolean }): string {
  return read.childFailing ? WRITE_FAILING : STILL_WRITING;
}

export interface GlobalReadTarget { root?: 'config'; rel?: string; path: string }
export interface GuildReadTarget { guildId: string; module: string; filename: string; path: string }

/** A read the bot never answered, by why (botManager readNoAnswer). */
function noAnswerText(cause: unknown, detail: string | undefined): string {
  if (cause === 'timeout') return 'The bot did not answer the read in time; nothing was changed. Retry in a moment; if it keeps happening, see the bot logs.';
  if (cause === 'stopped') return 'The bot stopped before answering the read; nothing was changed. Retry once it is running.';
  return `The read could not be sent to the bot (${detail || 'unknown error'}); nothing was changed. See the bot logs.`;
}

function refused(reply: any, fallback: string): ServedRead {
  const detail = reply && typeof reply.error === 'string' ? reply.error : undefined;
  if (reply?.code === 'no-answer') return { ok: false, status: 503, error: noAnswerText(reply.cause, detail) };
  if (reply?.code !== 'bot-down') {
    const hop = hopFailure(reply?.code, detail);
    if (hop) return { ok: false, status: hop.status, error: hop.error };
  }
  switch (reply?.code) {
    case 'invalid':
      return { ok: false, status: 400, error: detail || 'Invalid request' };
    case 'unreadable':
      return unreadable(detail || 'unknown error');
    case 'no-answer':
      return { ok: false, status: 503, error: noAnswerText(reply.cause, detail) };
    default:
      return { ok: false, status: 500, error: detail || fallback };
  }
}

const bodyOf = (reply: any): string | null => (typeof reply?.contentJson === 'string' ? reply.contentJson : null);

/** This process's queue-first read of the path. */
function readHere(absPath: string, notice?: string): ServedRead {
  try {
    const content = readRawStrict(absPath);
    return notice ? { ok: true, content, notice } : { ok: true, content };
  } catch (error) {
    return unreadable((error as NodeJS.ErrnoException)?.code || (error instanceof Error ? error.message : String(error)));
  }
}

/**
 * A file both processes may queue writes to: when only this one holds a
 * queued write, that write is the newest; when both do, which lands last is
 * unknowable and the read is refused (409). A write of this process that was
 * queued at either side of the child's read counts: if it landed meanwhile,
 * the child may have read the disk before it did.
 */
function combine(target: { path: string }, queuedBefore: boolean, reply: any): ServedRead {
  if (queuedBefore || filesPending([target.path])) {
    if (reply.pending) return { ok: false, status: 409, error: childQueuedError({ childFailing: reply.failing === true }) };
    return readHere(target.path);
  }
  return { ok: true, content: bodyOf(reply), childQueued: reply.pending === true, childFailing: reply.failing === true };
}

/** A global file. */
export async function readServedGlobal(botManager: BotManager, target: GlobalReadTarget): Promise<ServedRead> {
  const queuedBefore = filesPending([target.path]);
  const reply = botManager.isRunning()
    ? await botManager.readGlobalData(target.root ? { root: target.root } : { rel: target.rel })
    : { ok: false, code: 'bot-down' };
  if (!reply?.ok) {
    if (reply?.code === 'bot-down') {
      const key = sharedKeyOf(target.path);
      return key === null ? readHere(target.path, BOT_DOWN_DISK_NOTICE) : readSharedDown(key);
    }
    return refused(reply, 'Data read failed');
  }
  return combine(target, queuedBefore, reply);
}

const SHARED_READ_BOUND_MS = 10_000;
const SHARED_BODY_SQL = 'SELECT body FROM smdb_data.shared_docs WHERE key = $1';

/**
 * NB6 C21: a shared key on a Postgres bot while the bot is down: this process's row queue entry first, else the row on
 * the web UI's reader pool (10 s), decoded as readRaw decodes a file; no row reads as none.
 */
async function readSharedDown(key: string): Promise<ServedRead> {
  const entry = rowQueue.entryOf(key);
  if (entry) return { ok: true, content: entry.body === null ? null : entry.body.toString('utf8'), notice: BOT_DOWN_DATABASE_NOTICE };
  try {
    const backend = rowBackend();
    if (!backend?.sharedSelect) throw new Error("this process has no connection to the bot's database");
    const row = (await backend.sharedSelect(SHARED_BODY_SQL, [key], SHARED_READ_BOUND_MS)).rows[0];
    if (!row) return { ok: true, content: null, notice: BOT_DOWN_DATABASE_NOTICE };
    const body = Buffer.isBuffer(row.body) ? row.body : Buffer.from(String(row.body ?? ''), 'utf8');
    return { ok: true, content: body.toString('utf8'), notice: BOT_DOWN_DATABASE_NOTICE };
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    return { ok: false, status: 503, error: noRetryText(cause, 'this file', 'nothing was changed') ?? `Can't reach the database to read this file (${cause})` };
  }
}

/**
 * A guild document, through the child's read (its queue first). A file-routed
 * guild's files are also written by this process (its
 * saves and restores queue here), so its own queue counts as for a global file.
 */
export async function readServedGuild(botManager: BotManager, target: GuildReadTarget, opts: { plan?: Plan } = {}): Promise<ServedRead> {
  const fileRouted = resolveDataBackend() !== 'postgres';
  const plan = opts.plan;
  const leftOf = () => (plan ? plan.deadline - performance.now() : READ_BOUND_MS);
  if (!fileRouted && plan?.kind === 'request') return databaseRead(target, NB7_TEXTS.heldNotice(plan.holder!.name), leftOf());
  const queuedBefore = fileRouted && filesPending([target.path]);
  const reply = await botManager.readGuildData({ guildId: target.guildId, module: target.module, filename: target.filename });
  if (reply?.ok) {
    if (fileRouted) return combine(target, queuedBefore, reply);
    return typeof reply.unstorable === 'string' ? { ok: true, content: bodyOf(reply), unstorable: reply.unstorable } : { ok: true, content: bodyOf(reply) };
  }
  if (fileRouted) {
    if (reply?.code !== 'bot-down') return refused(reply, 'Guild data operation failed');
    return readHere(target.path, BOT_DOWN_DISK_NOTICE);
  }
  // NB7 decision 10: the child does not serve the guild; a write route's plan follows the holder check from here on.
  if (reply?.code === 'not-held') {
    if (plan) {
      await switchOnNotHeld(plan, target.guildId);
      if (plan.kind !== 'request') return planRefusal(plan.reply);
      return databaseRead(target, NB7_TEXTS.heldNotice(plan.holder!.name), leftOf());
    }
    const check = await runHolderCheck(target.guildId);
    if (check.kind === 'failed') {
      const cause = describeLookupFailure(check.error);
      return { ok: false, status: 503, error: noRetryText(cause, 'which machine runs this server', 'nothing was changed') ?? NB7_TEXTS.readLookupFailed(cause) };
    }
    return databaseRead(target, noticeOf(check));
  }
  if (reply?.code !== 'bot-down' && reply?.code !== 'starting') return refused(reply, 'Guild data operation failed');
  // NB7 decision 3: on the local route every reply but not-held is the answer.
  if (plan?.kind === 'local') return planRefusal(reply);
  const check = await runHolderCheck(target.guildId, plan?.deadline);
  if (check.kind === 'failed' || (check.kind === 'held' && check.thisNode)) {
    if (reply.code === 'bot-down') return databaseRead(target, BOT_DOWN_DATABASE_NOTICE, leftOf());
    return refused(reply, 'Guild data operation failed');
  }
  return databaseRead(target, noticeOf(check), leftOf());
}

const READ_BOUND_MS = 5000;

/** The database read of a guild document with its notice (NB7 decision 10); boundMs cuts it to a write's deadline. */
async function databaseRead(target: GuildReadTarget, notice: string, boundMs = READ_BOUND_MS): Promise<ServedRead> {
  try {
    return { ok: true, content: await remoteReadDoc(target.guildId, target.module, target.filename, boundMs), notice };
  } catch (error) {
    return { ok: false, status: 503, error: unreachableText(error, 'this file') };
  }
}

const noticeOf = (check: CheckAnswer): string => (check.kind === 'held' ? NB7_TEXTS.heldNotice(check.holder.name) : NB7_TEXTS.noHolderNotice);

function describeLookupFailure(error: unknown): string {
  const failure = failureOf(error);
  return failure.kind === 'refused' ? `SQLSTATE ${failure.code}: ${failure.message}` : failure.cause;
}

const PLAN_CODES = new Set(['no-holder', 'not-taken', 'maintenance']);

/** A plan's refusal as a read's failure: its status, the text sendHopReply gives it and the code it carries. */
function planRefusal(reply: any): ServedRead {
  const detail = typeof reply?.error === 'string' ? reply.error : undefined;
  const hop = hopFailure(reply?.code, detail);
  if (hop) return PLAN_CODES.has(reply.code) ? { ok: false, status: hop.status, error: hop.error, code: reply.code } : { ok: false, status: hop.status, error: hop.error };
  return { ok: false, status: reply?.code === 'invalid' ? 400 : 500, error: detail || 'Guild data operation failed' };
}

const held = new Map<string, Promise<void>>();

/**
 * Runs one operator write of a file (its serving read, backup and write) after
 * every earlier one of the same file in this process has finished, so each
 * builds on and backs up the body the one before it accepted. Keyed by the
 * absolute path, since a config key and a data key can name the same file.
 */
export async function withTargetLock<T>(absPath: string, run: () => Promise<T>): Promise<T> {
  const resolved = path.resolve(absPath);
  const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const before = held.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>(resolve => { release = resolve; });
  const tail = before.then(() => mine);
  held.set(key, tail);
  await before;
  try {
    return await run();
  } finally {
    release();
    if (held.get(key) === tail) held.delete(key);
  }
}
