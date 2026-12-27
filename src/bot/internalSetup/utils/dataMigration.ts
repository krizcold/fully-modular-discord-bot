// Offline data migration between the JSON files under /data and the Postgres store (NB3). It runs in the web UI
// process while the bot process is stopped or in its maintenance boot, copies every guild document, append file and
// graveyard entry, verifies the copy, retires a Postgres source by renaming its schema aside, and switches the marker
// and, on a bot without a manager, DATA_BACKEND in /data/.env. Nothing it moves or renames aside is deleted.

import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { DATA_ROOT, dataPath } from '../../../utils/dataRoot';
import { atomicWriteFileSync } from './atomicWrite';
import {
  FolderSyncError, syncFolder as syncOneFolder, syncFolderChain, syncFoldersUnder, syncWords, writeErrorText, writeFileSynced, type ChainAnswer,
} from './folderChain';
import { canonicalGuildKey, isCanonicalGuildKey } from './dataKeys';
import { decodeStorable, fold, globalKeyRefusal, keyRefusal, KeyTree, pathKeyOf } from './storableData';
import {
  MARKER_FILE, MIGRATION_FILE, STORES_FILE, readDataFacts, writeMarkerStrict,
  type BackendStateMarker, type DataFacts, type JobCounts, type JournalAddress, type MigrationCounts, type MigrationJournal, type MigrationStage,
} from './dataBackends/recognitionGuard';
import { isLinesKey, mirrorPathOf, ROOT_CONFIG_KEY, sharedKeyFor } from './sharedStore';
import { moduleRelRefusal, moduleShaOf } from './sharedModules';
import { getSourceModulesDir } from './pathHelpers';
import {
  credentialsReadError, envKeysText, envSwitchRefusal, isContainerPinned, loadCredentials, NOT_UTF8_KEYS, PROVIDER_CREDENTIALS_FILE,
  providerCredentialsPath, providerKeysFromEnv, providerKeysToEnv, readEnvFileDataBackend, resetDataBackendCache, writeEnvDataBackend,
  writeEnvKeys, type DataBackendKind, type EnvKeyPlan,
} from '../../../utils/envLoader';
import { flushAll, queuedFilePaths } from './dataBackends/fileBackend';
import { commitMayHaveLanded, isLoginRefused, provisionStoreInTransaction } from './dataBackends/postgresBackend';
import { ownerChannelFromFile, ownerChannelOf, type OwnerChannelValue } from './dataBackends/mainDatabase';
import { lineageOf } from './dataBackends/storeLineage';
import { sourceVersionText } from './dataBackends/storeShape';
import { isGuildDataPath } from './dataManager';
import {
  isoTimes, keptKeys, keyTimesOfRows, mergeEarlier, OWNER_KEY_PREFIX, ownerMessagesFile, readKeyFile, sameKeys, type KeyTimes,
} from './ownerMessageRecord';
import { shortLivedClient } from './pgClient';
import { checkAddressList, normalizeAddress, parseAddressList, pgConfig, showAddress } from '../../../utils/databaseAddress';
import { getNodeId } from '../fleet/nodeIdentity';

const LOCK_TIMEOUT_MS = 15_000;
const CONNECT_TIMEOUT_MS = 5_000;
const PROBE_BOUND_MS = 2_000;
const DRAIN_BOUND_MS = 10_000;
const INSERT_BATCH = 500;
const CLIENT_KEEPALIVE_MS = 30_000;
export const COMMIT_BOUND_MS = 120_000;
const ANSWER_BOUND_MS = 120_000;
const CLOSE_BOUND_MS = 5_000;
const SECOND_LOOK_MS = 1_000;
const MAX_LOOKS = 3;
const TCP_USER_TIMEOUT_MS = 60_000;
const CONNECTION_CHECK_MS = 10_000;
export const MAX_BATCH_BYTES = 16 * 1024 * 1024;
const BIGINT_MAX = 9223372036854775807n;
const KEEPALIVES = '-c tcp_keepalives_idle=30 -c tcp_keepalives_interval=10 -c tcp_keepalives_count=3';
const WEBUI_READER_APP = 'smdb-webui-reader';
/** NB15 decision 15: the web UI's panel listener reads and writes no data. */
export const WEBUI_LISTEN_APP = 'smdb-webui-listen';
const MIGRATE_APP = 'smdb-migrate:';
const GUILD_TABLES = 'smdb_data.guild_data, smdb_data.guild_append, smdb_data.guild_data_graveyard, smdb_data.guild_ownership';
/** NB6 decision 39: the shared tables the SHARE lock and the retirement's ACCESS EXCLUSIVE lock also name. */
const SHARED_TABLES = 'smdb_data.shared_docs, smdb_data.shared_lines, smdb_data.shared_modules, smdb_data.shared_module_files, smdb_data.shared_ops';
const SOURCE_TABLES = `${GUILD_TABLES}, ${SHARED_TABLES}`;
const SHARED_WAIT_MS = 40_000;
const SHARED_WAIT_TEXT = 'A change to the shared files is still being saved; run the migration once it ends';
const OLD_STORE_NOT_RETIRED = 'The old store was not retired; nothing was switched';
const ENV_UNFINISHED = 'The switch is made; run the migration again to finish the env';
const LOGIN_REFUSED = "The database refused the bot's login";
const OWNER_CHANNEL_NAME = 'owner-channel.json';
const OWNER_CHANNEL_WAIT_MS = 20_000;
const OWNER_CHANNEL_SQL = "SELECT value FROM smdb_data.meta WHERE key = 'owner_channel'";
const OWNER_CHANNEL_DELETE = "DELETE FROM smdb_data.meta WHERE key = 'owner_channel'";
const OWNER_CHANNEL_UPSERT = "INSERT INTO smdb_data.meta (key, value) VALUES ('owner_channel', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()";

/** The owner channel row of a session's smdb_data (decision 23's rules); a missing meta table is none. */
async function ownerChannelRow(session: PgSession): Promise<OwnerChannelValue> {
  try {
    const rows = (await session.query(OWNER_CHANNEL_SQL)).rows;
    return rows.length === 0 ? { kind: 'none' } : ownerChannelOf(rows[0].value);
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code === '42P01' || code === '3F000') return { kind: 'none' };
    throw error;
  }
}

const OWNER_KEYS_SQL = `SELECT key, value, updated_at FROM smdb_data.meta WHERE key LIKE '${OWNER_KEY_PREFIX}%'`;
const OWNER_KEYS_UPSERT = 'INSERT INTO smdb_data.meta AS m (key, value, updated_at) SELECT k, v, t FROM unnest($1::text[], $2::text[], $3::timestamptz[]) AS u(k, v, t) '
  + 'ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at WHERE m.updated_at > EXCLUDED.updated_at';
const OWNER_KEYS_DIFFER = 'The record of posted owner messages in the copy differs from the source';

/** NB23's owner-message rows of a session's smdb_data with their posted times; a missing meta table holds none. */
async function ownerKeyRows(session: PgSession): Promise<KeyTimes> {
  try {
    return keyTimesOfRows((await session.query(OWNER_KEYS_SQL)).rows);
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code === '42P01' || code === '3F000') return {};
    throw error;
  }
}

/** Writes the keys as rows whose updated_at is the posted time (a row already earlier stays), then reads them back. */
async function carryOwnerKeys(session: PgSession, keys: KeyTimes): Promise<void> {
  const names = Object.keys(keys);
  if (names.length > 0) {
    await session.query(OWNER_KEYS_UPSERT, [names.map(k => `${OWNER_KEY_PREFIX}${k}`), names.map(k => JSON.stringify(keys[k])), names.map(k => keys[k])]);
  }
  if (!sameKeys(await ownerKeyRows(session), keys)) throw new Error(OWNER_KEYS_DIFFER);
}

const keysWord = (n: number) => `${n} owner message ${n === 1 ? 'key' : 'keys'}`;

const sameChannel = (a: OwnerChannelValue, b: OwnerChannelValue) =>
  a.kind === b.kind && (a.kind !== 'id' || a.id === (b as { id: string }).id);
/** Decision 16's refusal of a list; an empty entry is named by decision 18's check, not counted as a live copy. */
export function addressListText(url: string, needs = 'a migration'): string {
  if (parseAddressList(url).some(entry => entry.raw === '')) {
    const named = checkAddressList(url);
    if (named !== null) return named;
  }
  return `DATA_BACKEND_URL lists ${url.trim().split(/\s*,\s*|\s+/).length} database addresses (live copies on other machines); ${needs} needs one database address, so remove the live copies first`;
}

export const JOB_ID = /^[A-Za-z0-9-]{8,40}$/;

export interface RunningMigration {
  jobId: string;
  to: DataBackendKind;
}

/** What the job needs from the web UI process's BotManager. */
export interface MigrationHost {
  takeMigrationLock(job: RunningMigration): boolean;
  releaseMigrationLock(): void;
  migrationRunning(): RunningMigration | null;
  migrationBotState(): { ok: true } | { ok: false; error: string };
  /** No owner channel setting write is in flight (NB5 decision 16): S3 waits for it before S4 reads. */
  ownerChannelWriteSettled(): boolean;
  /** NB6 decision 39: no shared write of this process waits to be stored and no web UI session's mark is set. */
  sharedWritesSettled(): boolean;
  /** NB8 C15: a backup restore or take refuses the migration; read in the turn that takes the lock. */
  backupRefusal?(): string | null;
  /** A rollback of the bot's files refuses the migration; read in the turn that takes the lock. */
  rollbackRefusal?(): string | null;
}

export interface PgSession {
  query(text: string, params?: unknown[]): Promise<{ rows: any[]; command?: string }>;
  end(): Promise<void>;
}

export interface ServiceOptions {
  /** Opens a job session (default: openJobSession). */
  connect?: (url: string, application: string, kind: 'job' | 'probe') => Promise<PgSession>;
  /** Called at named points of the job; a throw there is a failure at that point (tests). */
  fault?: (point: string) => void | Promise<void>;
  nodeId?: () => string;
  lockTimeoutMs?: number;
  /** How long the job waits for a COMMIT's answer (default 120 s). */
  commitBoundMs?: number;
  /** How long a ROLLBACK or the end of a session may take before its socket is destroyed (default 5 s). */
  closeBoundMs?: number;
  /** How long a job statement other than COMMIT may go without a byte in either direction before the probe (default 120 s). */
  answerBoundMs?: number;
  /** How long after a first look at the role's other sessions the second look runs (default 1 s). */
  secondLookMs?: number;
  /** How long the probe of a silent job session may take (default 2 s). */
  probeBoundMs?: number;
  /** How long S3 waits for an owner channel setting write in flight (default 20 s). */
  ownerChannelWaitMs?: number;
  /** How long S3 waits for the shared writes of this process (default 40 s). */
  sharedWaitMs?: number;
  /** The root config's file (default the bot's, configManager.ts's ROOT_CONFIG_PATH). */
  rootConfigPath?: string;
  /** The folder of the App Store modules' sources (default getSourceModulesDir()). */
  sourceModulesDir?: string;
}

export interface MigrationAnswer {
  status: number;
  body: Record<string, any>;
}

class Refusal extends Error {}
/** unconfirmed: T15, when the marker or the .env names the job but its folder sync failed (NB19 D5). */
class Interrupted extends Error {
  constructor(message: string, readonly unconfirmed?: string) {
    super(message);
  }
}

/** T15: the marker or the .env is written, but its folder chain failed, so the switch is not confirmed. */
function switchUnconfirmed(what: string, error: FolderSyncError): string {
  const tail = error.kind === 'open' ? 'Run the migration again to confirm the switch.' : 'Run the migration again after the restart to confirm the switch.';
  return `${writeErrorText(what, error)} ${tail}`;
}

/** T20: a folder sync of the migration failed. */
function foldersUnconfirmed(answer: Extract<ChainAnswer, { failed: true }>): Error {
  const { why, next } = syncWords(answer.kind, answer.dir, answer.errno);
  return new Error(`the migration's folders can't be confirmed as stored: ${why}. ${answer.kind === 'open' ? 'Run the migration again.' : next}`);
}

async function mustSync(answer: Promise<ChainAnswer>): Promise<void> {
  const done = await answer;
  if (done.failed) throw foldersUnconfirmed(done);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isDeath(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { simulateDeath?: unknown }).simulateDeath === true;
}

/** A pg DatabaseError: the server's ErrorResponse, which carries a severity and a SQLSTATE. */
function isDatabaseError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, severity } = error as { code?: unknown; severity?: unknown };
  return typeof severity === 'string' && typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code);
}

export function isValidJobId(id: unknown): id is string {
  return typeof id === 'string' && JOB_ID.test(id);
}

function isManaged(): boolean {
  return (process.env.BOT_MANAGER_UPDATE_TOKEN || '').trim() !== '';
}

// ============================================================================
// ADDRESSES, NAMES, THE STORE LIST AND THE JOURNAL
// ============================================================================

export function isAddressList(url: string): boolean {
  return url.includes(',') || /\s/.test(url.trim());
}

export { normalizeAddress };

export function sameAddress(a: JournalAddress | null | undefined, b: JournalAddress | null | undefined): boolean {
  if (!a || !b) return false;
  return a.host.toLowerCase() === b.host.toLowerCase() && Number(a.port || 5432) === Number(b.port || 5432)
    && a.database.replace(/\/+$/, '') === b.database.replace(/\/+$/, '');
}

/** `20261029T012345678Z-<jobId>`: the UTC time with ms and no colon. */
export function supersededName(jobId: string, at: Date = new Date()): string {
  return `${at.toISOString().replace(/[-:.]/g, '')}-${jobId}`;
}

export function readStoreList(): string[] {
  let raw: string;
  try {
    raw = fs.readFileSync(STORES_FILE, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw new Error(`${STORES_FILE} cannot be read: ${message(error)}`);
  }
  const parsed = JSON.parse(raw) as { storeIds?: unknown };
  if (!parsed || !Array.isArray(parsed.storeIds) || !parsed.storeIds.every(id => typeof id === 'string')) {
    throw new Error(`${STORES_FILE} does not hold a list of store ids`);
  }
  return parsed.storeIds as string[];
}

/** Adds a store id to /data/.stores.json; never removes one. */
export function addToStoreList(storeId: string): void {
  const ids = readStoreList();
  if (ids.includes(storeId)) return;
  atomicWriteFileSync(STORES_FILE, JSON.stringify({ storeIds: [...ids, storeId] }, null, 2));
}

function writeJournal(journal: MigrationJournal): void {
  atomicWriteFileSync(MIGRATION_FILE, JSON.stringify(journal, null, 2));
}

// ============================================================================
// THE STATUS READ
// ============================================================================

const STAGE_NOTE: Partial<Record<MigrationStage, string>> = {
  committing: 'The copy may have been written; a retry verifies',
  'retire-source': "can't confirm whether the old store was renamed aside",
};

function jobView(journal: MigrationJournal, state: string, stage: MigrationStage, error?: string): Record<string, unknown> {
  return {
    jobId: journal.jobId,
    state,
    to: journal.to,
    stage,
    startedAt: journal.startedAt,
    ...(journal.finishedAt !== undefined ? { finishedAt: journal.finishedAt } : {}),
    ...(journal.counts ? { counts: journal.counts } : {}),
    ...(journal.storeId ? { storeId: journal.storeId } : {}),
    ...(journal.to === 'postgres' && journal.destination ? { destination: journal.destination } : {}),
    ...(journal.envSwitched !== undefined ? { envSwitched: journal.envSwitched } : {}),
    ...(journal.leftOut?.length ? { leftOut: journal.leftOut } : {}),
    ...(journal.notes?.length ? { notes: journal.notes } : {}),
    ...(journal.shadow?.length ? { shadow: journal.shadow } : {}),
    ...(journal.closedTails?.length ? { closedTails: journal.closedTails } : {}),
    ...(error ? { error } : {}),
  };
}

function markerNamesJob(marker: BackendStateMarker | null, journal: MigrationJournal): boolean {
  return !!marker && marker.live === journal.to && marker.migration === journal.jobId;
}

const doneUnnamedText = (jobId: string) => `can't confirm; migration ${jobId} says done, but /data/.backend.json does not name it`;

function markerMatches(marker: BackendStateMarker | null, journal: MigrationJournal): boolean {
  if (!marker || marker.live !== journal.to || marker.migration !== journal.jobId) return false;
  return (marker.storeId ?? null) === (journal.to === 'postgres' ? journal.storeId ?? null : null);
}

/** The state of the last migration, derived from the journal, the marker and (unmanaged) /data/.env. */
export function deriveStatus(facts: DataFacts, opts: { running: { jobId: string } | null; managed: boolean }): MigrationAnswer {
  if (!facts.ok) return { status: 200, body: { success: false, error: facts.reason } };
  const journal = facts.journal;
  if (!journal) return { status: 200, body: { success: true, job: null } };
  if (opts.running && opts.running.jobId === journal.jobId) return { status: 200, body: { success: true, job: jobView(journal, 'running', journal.stage) } };
  if (journal.unconfirmed) return { status: 200, body: { success: true, job: jobView(journal, 'interrupted', journal.stage, journal.unconfirmed) } };
  if (journal.result === 'done') {
    if (markerNamesJob(facts.marker, journal)) return { status: 200, body: { success: true, job: jobView(journal, 'done', journal.stage) } };
    return { status: 409, body: { success: false, error: doneUnnamedText(journal.jobId), jobId: journal.jobId, to: journal.to } };
  }
  if (markerMatches(facts.marker, journal)) {
    if (!opts.managed && readEnvFileDataBackend() !== journal.to) {
      return { status: 200, body: { success: true, job: jobView(journal, 'interrupted', 'env', ENV_UNFINISHED) } };
    }
    return { status: 200, body: { success: true, job: jobView(journal, 'done', journal.stage) } };
  }
  if (journal.result === 'failed') return { status: 200, body: { success: true, job: jobView(journal, 'failed', journal.stage, journal.error) } };
  if (journal.stage === 'checking') {
    return { status: 200, body: { success: true, job: jobView(journal, 'failed', 'checking', journal.error ?? 'The job stopped at its first checks; nothing was changed') } };
  }
  const note = STAGE_NOTE[journal.stage];
  const error = journal.stage === 'switching' || journal.stage === 'env'
    ? journal.error ?? 'The job stopped before it finished; run the migration again to finish it'
    : note ?? journal.error ?? 'The job stopped before it finished; the old store still serves';
  return { status: 200, body: { success: true, job: jobView(journal, 'interrupted', journal.stage, error) } };
}

export type MigrationState =
  | { kind: 'none' }
  | { kind: 'running'; jobId: string }
  | { kind: 'unfinished'; jobId: string; stage: string }
  | { kind: 'unknown'; cause: string };

/** NB8 C14: whether a data migration runs (`running` is the web UI's lock) or did not finish, for the backups' gates. */
export function migrationState(running: RunningMigration | null): MigrationState {
  if (running) return { kind: 'running', jobId: running.jobId };
  const { status, body } = deriveStatus(readDataFacts(), { running: null, managed: isManaged() });
  if (status !== 200 || body.success === false) return { kind: 'unknown', cause: String(body.error) };
  const job = body.job as { jobId: string; state: string; stage: string } | null;
  if (job && job.state === 'interrupted') return { kind: 'unfinished', jobId: job.jobId, stage: job.stage };
  return { kind: 'none' };
}

// ============================================================================
// SNAPSHOTS: THE STORE AS ONE SET OF ITEMS
// ============================================================================

export interface SnapItem {
  guildId: string;
  grave: boolean;
  retiredAt?: number;
  module: string;
  filename: string;
  kind: 'doc' | 'append';
  bytes: Buffer;
  /** A stream whose bytes did not end in a newline: the reader added one, and every hash is taken from those bytes. */
  closedTail?: boolean;
}

/** NB13 decision 12: a stream's open tail gets one newline, so the next line appended after the copy starts its own. */
function closeTail(kind: 'doc' | 'append', bytes: Buffer): { bytes: Buffer; closedTail?: boolean } {
  if (kind !== 'append' || bytes.length === 0 || bytes[bytes.length - 1] === 0x0a) return { bytes };
  return { bytes: Buffer.concat([bytes, Buffer.from('\n')]), closedTail: true };
}

export interface SnapGrave {
  guildId: string;
  retiredAt: number;
  reason: string;
  /** The entry's newest restore (NB14 decision 19): a JSON note's usedAt, a batch's max(used_at). */
  usedAt?: number;
}

export interface SnapShadow {
  guildId: string;
  retiredAt?: number;
  module: string;
  filename: string;
  bytes: Buffer;
}

export interface Snapshot {
  items: SnapItem[];
  graves: SnapGrave[];
  /** Guilds with a live item: each gets one ownership row. */
  guilds: string[];
  leftOut: string[];
  shadow: SnapShadow[];
}

const itemId = (i: { kind: string; guildId: string; retiredAt?: number; grave?: boolean; module: string; filename: string }) =>
  JSON.stringify([i.kind, i.grave ? `${i.guildId}-${i.retiredAt}` : i.guildId, i.module, i.filename]);
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** sha256 per document under its canonical key; shadow rows count too, so a second read sees them again. */
export function snapshotHashes(snap: Snapshot, withShadow = true): Map<string, string> {
  const out = new Map<string, string>();
  for (const item of snap.items) out.set(itemId(item), sha256(item.bytes));
  if (withShadow) {
    for (const s of snap.shadow) out.set(itemId({ ...s, kind: 'shadow', grave: s.retiredAt !== undefined }), sha256(s.bytes));
  }
  return out;
}

export function snapshotCounts(snap: Snapshot): MigrationCounts {
  return {
    documents: snap.items.filter(i => !i.grave && i.kind === 'doc').length,
    appendFiles: snap.items.filter(i => !i.grave && i.kind === 'append').length,
    graveyardEntries: snap.graves.length,
    bytes: snap.items.reduce((sum, i) => sum + i.bytes.length, 0),
  };
}

function compareHashes(expected: Map<string, string>, actual: Map<string, string>, what: string): void {
  const differ: string[] = [];
  for (const [key, hash] of expected) if (actual.get(key) !== hash) differ.push(key);
  for (const key of actual.keys()) if (!expected.has(key)) differ.push(key);
  if (differ.length > 0) {
    const named = differ.slice(0, 5).map(k => (JSON.parse(k) as string[]).slice(1).join('/')).join(', ');
    throw new Error(`${what} differs from the source in ${differ.length} document(s): ${named}`);
  }
}

function sameSorted(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const x = [...a].sort();
  const y = [...b].sort();
  return x.every((v, i) => v === y[i]);
}

function compareGraves(expected: SnapGrave[], actual: SnapGrave[], what: string): void {
  const key = (g: SnapGrave) => JSON.stringify([g.guildId, g.retiredAt, g.reason, g.usedAt ?? null]);
  if (!sameSorted(expected.map(key), actual.map(key))) throw new Error(`${what} holds other graveyard entries or reasons than the source`);
}

function decodeStrict(bytes: Buffer, where: string): string {
  const decoded = decodeStorable(bytes);
  if (decoded.ok) return decoded.text;
  if (decoded.reason.includes('U+0000')) throw new Refusal(`${where} holds U+0000, which Postgres cannot store`);
  throw new Refusal(`${where} is not valid UTF-8 text`);
}

function fitsBigint(id: string): boolean {
  return /^\d+$/.test(id) && BigInt(id) <= BIGINT_MAX;
}

// ============================================================================
// THE JSON SIDE
// ============================================================================

/** Walks one folder: calls onFile for each regular file (rel with '/'); returns how many it found. Strict. */
async function walkFolder(dir: string, rel: string, leftOut: string[], onFile: (rel: string, bytes: Buffer, full: string, st: fs.Stats) => void, keepTmp = false): Promise<number> {
  let names: Buffer[];
  try {
    names = await fs.promises.readdir(dir, { encoding: 'buffer' }) as unknown as Buffer[];
  } catch (error) {
    throw new Refusal(`The folder ${dir} cannot be read: ${message(error)}`);
  }
  let found = 0;
  for (const raw of names) {
    let name: string;
    try {
      name = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    } catch {
      throw new Refusal(`A file name under ${dir} is not valid UTF-8`);
    }
    const full = path.join(dir, name);
    const childRel = rel ? `${rel}/${name}` : name;
    let st: fs.Stats;
    try {
      st = await fs.promises.lstat(full);
    } catch (error) {
      throw new Refusal(`${full} cannot be read: ${message(error)}`);
    }
    if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) {
      throw new Refusal(`${full} is neither a regular file nor a folder`);
    }
    if (st.isDirectory()) {
      const inner = await walkFolder(full, childRel, leftOut, onFile, keepTmp);
      if (inner === 0) leftOut.push(full);
      found += inner;
      continue;
    }
    if (name.endsWith('.tmp') && !keepTmp) {
      leftOut.push(full);
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = await fs.promises.readFile(full);
    } catch (error) {
      throw new Refusal(`${full} cannot be read: ${message(error)}`);
    }
    onFile(childRel, bytes, full, st);
    found += 1;
  }
  return found;
}

function itemFrom(guildId: string, rel: string, bytes: Buffer, full: string, grave?: number): SnapItem {
  decodeStrict(bytes, full);
  let key;
  try {
    key = canonicalGuildKey('', rel);
  } catch (error) {
    throw new Refusal(`The key ${rel} of ${full} has no file form (${message(error)}); nothing was written`);
  }
  const refusal = keyRefusal(pathKeyOf(key.module, key.filename));
  if (refusal) throw new Refusal(`The key ${rel} of ${full}: ${refusal}; nothing was written`);
  const kind = key.filename.endsWith('.jsonl') ? 'append' : 'doc';
  return {
    guildId, module: key.module, filename: key.filename, kind, ...closeTail(kind, bytes),
    grave: grave !== undefined, ...(grave !== undefined ? { retiredAt: grave } : {}),
  };
}

/** One guild folder or one graveyard entry: the most the job holds in memory at a time. */
export interface SourceUnit {
  guildId: string;
  retiredAt?: number;
  /** A Postgres graveyard entry's retired_at as the text Postgres returned. */
  retiredText?: string;
  /** The folder of a JSON unit. */
  dir?: string;
}

const unitKey = (u: { guildId: string; retiredAt?: number }) => (u.retiredAt === undefined ? u.guildId : `${u.guildId}-${u.retiredAt}`);

function emptySnapshot(): Snapshot {
  return { items: [], graves: [], guilds: [], leftOut: [], shadow: [] };
}

async function readNames(dir: string): Promise<string[]> {
  try {
    return (await fs.promises.readdir(dir, { encoding: 'buffer' }) as unknown as Buffer[]).map(b => b.toString('utf8')).sort();
  } catch (error) {
    throw new Refusal(`The folder ${dir} cannot be read: ${message(error)}`);
  }
}

async function lstatStrict(full: string): Promise<fs.Stats> {
  try {
    return await fs.promises.lstat(full);
  } catch (error) {
    throw new Refusal(`${full} cannot be read: ${message(error)}`);
  }
}

const NOT_A_FOLDER = (full: string) => `${full} is a link or another entry that is not a folder, so its data cannot be copied exactly`;

/** The guild folders and graveyard entries under root, without reading them (decision 7). */
export async function listJsonUnits(root: string, leftOut: string[]): Promise<SourceUnit[]> {
  const units: SourceUnit[] = [];
  for (const name of await readNames(root)) {
    const full = path.join(root, name);
    const numeric = /^\d+$/.test(name);
    if (!numeric && name !== '_graveyard') continue;
    const st = await lstatStrict(full);
    if (numeric && st.isFile()) continue;
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Refusal(NOT_A_FOLDER(full));
    if (numeric) {
      if (fitsBigint(name)) units.push({ guildId: name, dir: full });
      else leftOut.push(full);
      continue;
    }
    for (const entry of await readNames(full)) {
      const entryPath = path.join(full, entry);
      const est = await lstatStrict(entryPath);
      if (est.isSymbolicLink() || !est.isDirectory()) throw new Refusal(NOT_A_FOLDER(entryPath));
      const match = /^(\d+)-(\d+)$/.exec(entry);
      if (!match || !fitsBigint(match[1]) || !Number.isSafeInteger(Number(match[2]))) {
        leftOut.push(entryPath);
        continue;
      }
      units.push({ guildId: match[1], retiredAt: Number(match[2]), dir: entryPath });
    }
  }
  return units;
}

/** One JSON unit read whole, as a snapshot of that unit alone. */
export async function readJsonUnit(unit: SourceUnit): Promise<Snapshot> {
  const snap = emptySnapshot();
  const dir = unit.dir!;
  if (unit.retiredAt === undefined) {
    const count = await walkFolder(dir, '', snap.leftOut, (rel, bytes, file) => snap.items.push(itemFrom(unit.guildId, rel, bytes, file)));
    if (count === 0) snap.leftOut.push(dir);
    else snap.guilds.push(unit.guildId);
    return snap;
  }
  const retiredAt = unit.retiredAt;
  let reason = '';
  let usedAt: number | undefined;
  const items: SnapItem[] = [];
  await walkFolder(dir, '', snap.leftOut, (rel, bytes, file) => {
    if (rel === '.graveyard.json') {
      try {
        const note = JSON.parse(bytes.toString('utf8')) as { reason?: unknown; usedAt?: unknown };
        if (typeof note?.reason === 'string') reason = note.reason;
        if (typeof note?.usedAt === 'number' && Number.isSafeInteger(note.usedAt)) usedAt = note.usedAt;
      } catch { /* a note that cannot be parsed gives reason '' */ }
      return;
    }
    items.push(itemFrom(unit.guildId, rel, bytes, file, retiredAt));
  });
  if (items.length === 0) {
    snap.leftOut.push(dir);
    return snap;
  }
  snap.items.push(...items);
  snap.graves.push({ guildId: unit.guildId, retiredAt, reason, ...(usedAt === undefined ? {} : { usedAt }) });
  return snap;
}

function mergeInto(into: Snapshot, part: Snapshot): void {
  into.items.push(...part.items);
  into.graves.push(...part.graves);
  into.guilds.push(...part.guilds);
  into.leftOut.push(...part.leftOut);
  into.shadow.push(...part.shadow);
}

/** Every guild folder and graveyard entry under root, read whole; fails on anything it cannot copy exactly. */
export async function walkJsonSource(root: string): Promise<Snapshot> {
  const snap = emptySnapshot();
  for (const unit of await listJsonUnits(root, snap.leftOut)) mergeInto(snap, await readJsonUnit(unit));
  return snap;
}

const writeSynced = writeFileSynced;

async function syncFolder(dir: string): Promise<void> {
  await mustSync(syncOneFolder(dir));
}

function stagedPath(staging: string, item: { guildId: string; grave?: boolean; retiredAt?: number; module: string; filename: string }): string {
  const base = item.grave ? path.join(staging, '_graveyard', `${item.guildId}-${item.retiredAt}`) : path.join(staging, item.guildId);
  return path.join(base, ...(item.module ? [item.module] : []), ...item.filename.split('/'));
}

/** Writes every item and graveyard note under staging, each fsynced. */
export async function stageSnapshot(snap: Snapshot, staging: string): Promise<void> {
  await fs.promises.mkdir(staging, { recursive: true });
  for (const item of snap.items) await writeSynced(stagedPath(staging, item), item.bytes);
  for (const g of snap.graves) {
    const note = JSON.stringify({ guildId: g.guildId, reason: g.reason, ts: g.retiredAt, ...(g.usedAt === undefined ? {} : { usedAt: g.usedAt }) }, null, 2);
    await writeSynced(path.join(staging, '_graveyard', `${g.guildId}-${g.retiredAt}`, '.graveyard.json'), note);
  }
  await syncFolder(staging);
}

/** Moves an earlier run's staging folders into this run's superseded folder. */
export async function moveEarlierStaging(root: string, superseded: string, current?: string): Promise<string[]> {
  const moved: string[] = [];
  for (const name of await fs.promises.readdir(root)) {
    if (!name.startsWith('.migrate-') || /\.tmp$/.test(name)) continue;
    const from = path.join(root, name);
    if (current && path.resolve(from) === path.resolve(current)) continue;
    const st = await fs.promises.lstat(from).catch(() => null);
    if (!st?.isDirectory()) continue;
    const to = path.join(superseded, name);
    if (fs.existsSync(to)) throw new Refusal(`${to} exists; nothing was moved`);
    await fs.promises.mkdir(superseded, { recursive: true });
    await fs.promises.rename(from, to);
    moved.push(from);
  }
  return moved;
}

/** The names in a staging folder that hold the data of no guild (NB6 C8); they are placed item by item. */
const SHARED_STAGED = new Set(['config.json', 'global', 'appstore-modules']);

/**
 * Moves the stale guild folders and graveyard entries of root into superseded, then the staged ones into place guild
 * by guild. With shared targets, also every file and module folder of the data of no guild there now (NB6 C8: the
 * root config, each shared file under /data/global, each module folder installed.json lists) goes to superseded and
 * the staged ones take their places, so the placed set is the staged set; the files of one machine stay. Every target
 * is checked before the first move: a target that exists refuses with nothing moved.
 */
export async function placeStaged(root: string, staging: string, superseded: string, onBegin?: () => void | Promise<void>, shared?: SharedTargets): Promise<void> {
  const stale: Array<[string, string]> = [];
  for (const name of await fs.promises.readdir(root)) {
    const full = path.join(root, name);
    if (/^\d+$/.test(name) && (await fs.promises.lstat(full)).isDirectory()) stale.push([full, path.join(superseded, name)]);
    if (name === OWNER_CHANNEL_NAME) stale.push([full, path.join(superseded, name)]);
  }
  const graveRoot = path.join(root, '_graveyard');
  if (fs.existsSync(graveRoot)) {
    for (const name of await fs.promises.readdir(graveRoot)) stale.push([path.join(graveRoot, name), path.join(superseded, '_graveyard', name)]);
  }
  const incoming: Array<[string, string]> = [];
  for (const name of await fs.promises.readdir(staging)) {
    if (name === '_graveyard' || SHARED_STAGED.has(name)) continue;
    incoming.push([path.join(staging, name), path.join(root, name)]);
  }
  const stagedGraves = path.join(staging, '_graveyard');
  if (fs.existsSync(stagedGraves)) {
    for (const name of await fs.promises.readdir(stagedGraves)) incoming.push([path.join(stagedGraves, name), path.join(graveRoot, name)]);
  }
  if (shared) {
    const target = (u: SharedUnit, into: SharedTargets) => {
      if (u.kind === 'module') return path.join(into.modules, u.module);
      return u.key === ROOT_CONFIG_KEY ? into.rootConfig : path.join(into.global, ...u.key.slice('global/'.length).split('/'));
    };
    const aside: SharedTargets = { rootConfig: path.join(superseded, 'config.json'), global: path.join(superseded, 'global'), modules: path.join(superseded, 'appstore-modules') };
    for (const u of await listJsonShared({ ...shared, listed: 'installed', credentials: 'none' }, [])) stale.push([u.kind === 'module' ? u.dir! : u.full!, target(u, aside)]);
    for (const u of await listJsonShared({ ...stagedPlaces(staging), credentials: 'none' }, [])) incoming.push([u.kind === 'module' ? u.dir! : u.full!, target(u, shared)]);
  }
  for (const [, to] of stale) if (fs.existsSync(to)) throw new Refusal(`${to} exists; nothing was moved`);
  const staleSources = new Set(stale.map(([from]) => path.resolve(from)));
  for (const [, to] of incoming) {
    if (fs.existsSync(to) && !staleSources.has(path.resolve(to))) throw new Refusal(`${to} exists; nothing was moved`);
  }
  await onBegin?.();
  for (const [from, to] of stale) {
    await fs.promises.mkdir(path.dirname(to), { recursive: true });
    await fs.promises.rename(from, to);
  }
  if (incoming.some(([, to]) => to.startsWith(graveRoot + path.sep))) await fs.promises.mkdir(graveRoot, { recursive: true });
  for (const [from, to] of incoming) {
    await fs.promises.mkdir(path.dirname(to), { recursive: true });
    await fs.promises.rename(from, to);
  }
  for (const dir of new Set([...stale, ...incoming].flatMap(([from, to]) => [path.dirname(path.resolve(from)), path.dirname(path.resolve(to))]))) {
    await mustSync(syncFolderChain(dir));
  }
  await fs.promises.rm(staging, { recursive: true, force: true });
}

/**
 * Lands the web UI process's queued guild writes and, on a JSON source, its queued writes of a file a shared key names
 * (NB6 decision 39); answers those paths still queued when the bound passes.
 */
export async function drainGuildWrites(boundMs = DRAIN_BOUND_MS): Promise<string[]> {
  const deadline = Date.now() + boundMs;
  for (;;) {
    await flushAll();
    const stuck = queuedFilePaths().filter(p => isGuildDataPath(p) || sharedKeyFor(p) !== null);
    if (stuck.length === 0) return [];
    if (Date.now() >= deadline) return stuck;
    await new Promise(resolve => { setTimeout(resolve, 100); });
  }
}

function bundleImportsPresent(): string[] {
  try {
    return fs.readdirSync(DATA_ROOT).filter(name => name.startsWith('.bundle-import-')).map(name => path.join(DATA_ROOT, name));
  } catch {
    return [];
  }
}

// ============================================================================
// THE POSTGRES SIDE
// ============================================================================

/** A session of the job: its application_name and the server-side keepalives in the startup packet, no statement timeout. */
export async function openJobSession(url: string, application: string, kind: 'job' | 'probe', lockTimeoutMs = LOCK_TIMEOUT_MS): Promise<PgSession> {
  const probe = kind === 'probe';
  const timeouts = probe
    ? `-c statement_timeout=${PROBE_BOUND_MS} -c idle_in_transaction_session_timeout=${PROBE_BOUND_MS} -c lock_timeout=${PROBE_BOUND_MS}`
    : `-c statement_timeout=0 -c idle_in_transaction_session_timeout=0 -c lock_timeout=${lockTimeoutMs}`;
  const client = shortLivedClient({
    application_name: application,
    options: `${KEEPALIVES} ${timeouts}`,
    connectionTimeoutMillis: probe ? PROBE_BOUND_MS : CONNECT_TIMEOUT_MS,
    keepAlive: true,
    keepAliveInitialDelayMillis: CLIENT_KEEPALIVE_MS,
    ...pgConfig(url),
  });
  try {
    await client.connect();
  } catch (error) {
    await client.end().catch(() => undefined);
    throw error;
  }
  return client as unknown as PgSession;
}

async function readMetaStoreId(session: PgSession, schema: string): Promise<string | null> {
  const res = await session.query(`SELECT value FROM "${schema}".meta WHERE key = 'store_id'`);
  if (res.rows.length === 0) return null;
  const parsed: unknown = JSON.parse(res.rows[0].value);
  return typeof parsed === 'string' ? parsed : null;
}

async function readMetaLineage(session: PgSession, schema: string): Promise<string[]> {
  const res = await session.query(`SELECT value FROM "${schema}".meta WHERE key = 'store_lineage'`);
  return res.rows.length === 0 ? [] : lineageOf(res.rows[0].value);
}

/** A move to JSON files copies the columns that this version of the bot knows, so it takes only a store of its own schema version. */
async function refuseOtherVersion(session: PgSession): Promise<void> {
  const row = (await session.query(`SELECT value FROM "smdb_data".meta WHERE key = 'schema_version'`)).rows[0];
  const refusal = sourceVersionText(row === undefined ? undefined : String(row.value));
  if (refusal !== null) throw new Refusal(refusal);
}

/** Waits at most boundMs for work; undefined when the bound passed first. */
export async function within<T>(work: Promise<T>, boundMs: number): Promise<{ value: T } | undefined> {
  work.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work.then(value => ({ value })),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), boundMs); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Destroys a session's socket, so the server ends the session and releases its locks. */
export function destroySession(session: PgSession): void {
  try {
    (session as { connection?: { stream?: { destroy?: () => void } } }).connection?.stream?.destroy?.();
  } catch { /* already gone */ }
}

function statementKind(sql: string): string {
  const words = sql.trim().split(/\s+/).map(w => w.toUpperCase());
  return ['LOCK', 'ALTER', 'CREATE'].includes(words[0]) && words[1] ? `${words[0]} ${words[1]}` : words[0] || 'statement';
}

/** A backend's start in microseconds as text: with the pid it names one backend, since a pid is reused. */
const BACKEND_START = '(extract(epoch from backend_start) * 1000000)::bigint::text';

export interface JobBackend {
  pid: number | null;
  started: string | null;
}

/** The SQLSTATEs with which a server refuses a setting itself; any other error, of any severity, ends the job. */
const REFUSED_SETTING = new Set(['22023', '42704', '0A000', '55P02', '42501']);

/** A setting the server refuses (a platform without it answers 22023) is skipped; the session goes on without it. */
async function bestEffortSet(session: PgSession, sql: string): Promise<void> {
  try {
    await session.query(sql);
  } catch (error) {
    if (!isDatabaseError(error) || !REFUSED_SETTING.has((error as { code: string }).code)) throw error;
    console.warn(`[Migration] The database refused "${sql}"; the migration goes on without it: ${message(error)}`);
  }
}

/**
 * The server settings of a job session, set after the connect since an unknown setting in the startup packet fails
 * the connection on an older server. Answers the server version (server_version_num) and the session's backend.
 */
export async function jobSessionSettings(session: PgSession): Promise<{ version: number } & JobBackend> {
  const row = (await session.query(
    `SELECT current_setting('server_version_num')::int AS version, pg_backend_pid() AS pid, (SELECT ${BACKEND_START} FROM pg_stat_activity WHERE pid = pg_backend_pid()) AS started`,
  )).rows[0] ?? {};
  const version = Number(row.version);
  const pid = Number(row.pid);
  const known = Number.isSafeInteger(version) ? version : 0;
  if (known >= 120000) await bestEffortSet(session, `SET tcp_user_timeout = ${TCP_USER_TIMEOUT_MS}`);
  if (known >= 140000) await bestEffortSet(session, `SET client_connection_check_interval = ${CONNECTION_CHECK_MS}`);
  return {
    version: known,
    pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
    started: typeof row.started === 'string' && row.started !== '' ? row.started : null,
  };
}

/**
 * Asks the database on a probe session whether the backend with this pid and start runs a statement and does not
 * wait on the client. False when the probe cannot reach the database within boundMs, or the backend is gone (another
 * start under the same pid is another backend), idle or waits on the client.
 */
export async function probeBackend(open: () => Promise<PgSession>, backend: JobBackend, boundMs: number): Promise<boolean> {
  const { pid, started } = backend;
  if (pid === null || started === null) return false;
  let settled = false;
  let probe: PgSession | null = null;
  const work = (async () => {
    const opening = open();
    opening.then(s => { if (settled) void s.end().catch(() => undefined); }, () => undefined);
    probe = await opening;
    if (settled) return false;
    const res = await probe.query(`SELECT state, wait_event_type FROM pg_stat_activity WHERE pid = $1 AND ${BACKEND_START} = $2`, [pid, started]);
    const row = res.rows[0];
    return !!row && row.state === 'active' && row.wait_event_type !== 'Client';
  })();
  try {
    const answered = await within(work, boundMs).catch(() => undefined);
    return answered?.value === true;
  } finally {
    settled = true;
    const s = probe as PgSession | null;
    if (s) void s.end().catch(() => undefined);
  }
}

type WatchedStream = {
  on?: (event: string, fn: () => void) => void;
  bytesWritten?: number;
  writableLength?: number;
};

/**
 * The bytes a statement sends: its text and its parameters as pg writes them (pg/lib/utils.js). A string parameter
 * is its UTF-8 length and a Buffer its length. An array is an array literal: 2 for its braces and one comma between
 * each pair of elements; each string element its UTF-8 length plus 2 (quotes) plus one per `"` or `\`; each Buffer
 * element `\\x` and hex, 2 x its length plus 3; each null 4; each nested array its own count. Counted without
 * building a copy.
 */
export function statementBytes(text: string, params?: unknown[]): number {
  const asText = (v: unknown): string => (typeof v === 'object' ? JSON.stringify(v) ?? '' : String(v));
  const escapes = (s: string): number => {
    let n = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c === 34 || c === 92) n += 1;
    }
    return n;
  };
  const element = (v: unknown): number => {
    if (v === null || v === undefined) return 4;
    if (Array.isArray(v)) return array(v);
    if (Buffer.isBuffer(v)) return 2 * v.length + 3;
    const s = asText(v);
    return Buffer.byteLength(s) + 2 + escapes(s);
  };
  const array = (v: unknown[]): number => {
    let n = 2 + Math.max(0, v.length - 1);
    for (const x of v) n += element(x);
    return n;
  };
  let bytes = Buffer.byteLength(text);
  for (const p of params ?? []) {
    if (p === null || p === undefined) continue;
    if (Array.isArray(p)) bytes += array(p);
    else if (Buffer.isBuffer(p)) bytes += p.length;
    else bytes += Buffer.byteLength(asText(p));
  }
  return bytes;
}

/**
 * No keepalive probe goes out while sent bytes are unacknowledged, so a statement to a vanished host is ended here.
 * Bytes received, and bytes handed to the kernel, are progress. A statement's bound is boundMs plus 1 s per MB it
 * sends, since the kernel takes a large write as one piece. When the statements in flight have made no progress for
 * the bound, `busy` asks the database whether the backend still works on them; only a session that is not busy is
 * destroyed.
 */
export function watchSession(session: PgSession, boundMs: number, busy?: () => Promise<boolean>): PgSession {
  const inFlight = new Set<{ kind: string; bound: number; reject: (error: Error) => void }>();
  const limit = () => Math.max(boundMs, ...[...inFlight].map(s => s.bound));
  const stream = (session as { connection?: { stream?: WatchedStream } }).connection?.stream;
  const sent = () => Number(stream?.bytesWritten ?? 0) - Number(stream?.writableLength ?? 0);
  let lastByte = Date.now();
  let sentMark = sent();
  let timer: NodeJS.Timeout | null = null;
  let probing = false;
  const arm = (delay: number) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(check, Math.max(1, delay));
    timer.unref?.();
  };
  const progressed = () => {
    const now = sent();
    if (now > sentMark) {
      sentMark = now;
      lastByte = Date.now();
    }
  };
  const expire = () => {
    destroySession(session);
    const seconds = limit() / 1000;
    for (const s of [...inFlight]) s.reject(new Error(`The ${s.kind} got no answer from the database within ${seconds} s`));
    inFlight.clear();
  };
  const check = () => {
    timer = null;
    if (inFlight.size === 0 || probing) return;
    progressed();
    const idle = Date.now() - lastByte;
    if (idle < limit()) {
      arm(limit() - idle);
      return;
    }
    if (!busy) {
      expire();
      return;
    }
    probing = true;
    void busy().catch(() => false).then(isBusy => {
      probing = false;
      if (inFlight.size === 0) return;
      progressed();
      if (isBusy) lastByte = Date.now();
      const quiet = Date.now() - lastByte;
      if (quiet < limit()) arm(limit() - quiet);
      else expire();
    });
  };
  stream?.on?.('data', () => { lastByte = Date.now(); });
  const watched = {
    query(text: string, params?: unknown[]): Promise<{ rows: any[]; command?: string }> {
      const work = session.query(text, params);
      if (/^\s*COMMIT\s*$/i.test(text)) return work;
      const bound = boundMs + Math.floor(statementBytes(text, params) * 1000 / (1024 * 1024));
      let entry!: { kind: string; bound: number; reject: (error: Error) => void };
      const expired = new Promise<never>((_, reject) => { entry = { kind: statementKind(text), bound, reject }; });
      const first = inFlight.size === 0;
      inFlight.add(entry);
      if (first) {
        lastByte = Date.now();
        arm(bound);
      }
      const settle = () => {
        inFlight.delete(entry);
        lastByte = Date.now();
        if (inFlight.size === 0 && timer) {
          clearTimeout(timer);
          timer = null;
        }
      };
      work.then(settle, settle);
      return Promise.race([work, expired]);
    },
    end: () => session.end(),
  };
  Object.defineProperty(watched, 'connection', { get: () => (session as { connection?: unknown }).connection });
  return watched;
}

/** Ends a session, destroying its socket when the end takes longer than the bound. */
export async function closeSession(session: PgSession, boundMs = CLOSE_BOUND_MS): Promise<void> {
  const ended = await within(session.end(), boundMs).catch(() => ({ value: undefined }));
  if (!ended) destroySession(session);
}

/**
 * NB21: a backend on this database that has a role. `own` is a session of the job's login role; `kind` is null when
 * the reader's role may not see it.
 */
export interface SessionRow {
  pid: number;
  started: string;
  app: string;
  role: string;
  own: boolean;
  kind: string | null;
}

type SessionFacts = Pick<SessionRow, 'app' | 'role' | 'own' | 'kind'>;

/** NB21 decision 4: a session of migration id, as only the job itself opens one. */
export function isJobSession(row: Pick<SessionRow, 'app' | 'own' | 'kind'>, id: string): boolean {
  return row.own && row.kind === 'client backend' && row.app === `${MIGRATE_APP}${id}`;
}

/** NB21 decision 2: every backend counts but a parallel worker (its leader counts) and the bot role's own three clients. */
export function countsAsOther(row: Pick<SessionRow, 'app' | 'own' | 'kind'>, jobId: string): boolean {
  if (row.kind === 'parallel worker') return false;
  if (isJobSession(row, jobId)) return false;
  return !(row.own && row.kind === 'client backend' && (row.app === WEBUI_READER_APP || row.app === WEBUI_LISTEN_APP));
}

function sessionLabel(row: SessionFacts): string {
  const kind = row.kind !== null && row.kind !== 'client backend' ? ` (${row.kind})` : '';
  return `${row.app === '' ? 'unnamed' : row.app}${kind}${row.own ? '' : ` as ${row.role}`}`;
}

/** The counted backends; the statistics snapshot is cleared first, so a read inside a transaction sees the sessions of now. */
async function candidateSessions(session: PgSession, jobId: string): Promise<SessionRow[]> {
  await session.query('SELECT pg_stat_clear_snapshot()');
  const res = await session.query(
    `SELECT pid, ${BACKEND_START} AS started, coalesce(application_name, '') AS app, coalesce(usename, 'role ' || usesysid::text) AS role, coalesce(usename = session_user, false) AS own, backend_type AS kind FROM pg_stat_activity WHERE datname = current_database() AND usesysid IS NOT NULL AND pid <> pg_backend_pid()`);
  return res.rows
    .map(r => ({
      pid: Number(r.pid),
      started: String(r.started ?? ''),
      app: String(r.app ?? ''),
      role: String(r.role ?? ''),
      own: r.own === true,
      kind: r.kind === null || r.kind === undefined ? null : String(r.kind),
    }))
    .filter(r => countsAsOther(r, jobId));
}

/**
 * The counted backends present at the last two of up to MAX_LOOKS looks (pid and backend_start), secondLookMs apart,
 * so a login that comes and goes (pg_isready) does not count. A look that finds a backend the look before it did not
 * is followed by another look.
 */
async function otherSessions(session: PgSession, jobId: string, secondLookMs: number): Promise<SessionRow[]> {
  const key = (c: { pid: number; started: string }) => `${c.pid}/${c.started}`;
  let last = await candidateSessions(session, jobId);
  if (last.length === 0) return [];
  let seen = new Set<string>();
  for (let look = 2; look <= MAX_LOOKS; look++) {
    await new Promise(resolve => { setTimeout(resolve, secondLookMs); });
    seen = new Set(last.map(key));
    last = await candidateSessions(session, jobId);
    if (last.every(c => seen.has(key(c)))) break;
  }
  return last.filter(c => seen.has(key(c)));
}

/**
 * NB21 section 3: the refusal for the counted backends, or null when there are none. A job session of the bot's own
 * role gives the migration session text; every other row is named by its label.
 */
export function otherSessionsRefusal(rows: SessionFacts[], lastJobId: string | null): string | null {
  const jobs = new Set<string>();
  const by = new Map<string, number>();
  for (const row of rows) {
    const id = row.app.startsWith(MIGRATE_APP) ? row.app.slice(MIGRATE_APP.length) : null;
    if (id !== null && isJobSession(row, id)) {
      jobs.add(id);
      continue;
    }
    const label = sessionLabel(row);
    by.set(label, (by.get(label) ?? 0) + 1);
  }
  const parts: string[] = [];
  const n = [...by.values()].reduce((sum, k) => sum + k, 0);
  if (n > 0) {
    const named = [...by].sort(([a], [b]) => byText(a, b)).map(([label, k]) => `${label}: ${k}`).join(', ');
    parts.push(`${n} other session(s) or worker(s) are connected to this database (${named}); stop every bot and every other client of this database first`);
  }
  for (const id of [...jobs].sort(byText)) parts.push(sessionOpenText(id, lastJobId));
  return parts.length > 0 ? parts.map(p => p.charAt(0).toUpperCase() + p.slice(1)).join('. ') : null;
}

/** Who holds the sessions S2 and later name: this bot's last job before this one; and the wait before the second look. */
interface SessionContext {
  lastJobId: string | null;
  secondLookMs: number;
}

async function refuseOtherSessions(session: PgSession, jobId: string, known: SessionContext): Promise<void> {
  const text = otherSessionsRefusal(await otherSessions(session, jobId, known.secondLookMs), known.lastJobId);
  if (text !== null) throw new Refusal(text);
}

/**
 * NB4 decision 25: the claims of a bot process that may still save into the store, an unreleased row whose holder's
 * node row names that process and was seen within its takeover delay. A store with no claims tables has none.
 */
async function liveShardClaims(session: PgSession): Promise<Array<{ shardId: number; name: string; seenAgoS: number; takeoverSeconds: number }>> {
  const tables = (await session.query(`SELECT to_regclass('smdb_data.shard_claims') IS NOT NULL AND to_regclass('smdb_data.shard_nodes') IS NOT NULL AS present`)).rows[0];
  if (tables?.present !== true) return [];
  const rows = (await session.query(`
    SELECT c.shard_id, n.node_name, n.takeover_seconds,
           floor(extract(epoch FROM (now() - n.seen_at)))::int AS seen_ago_s
      FROM smdb_data.shard_claims c
      JOIN smdb_data.shard_nodes n ON n.node_id = c.holder_node AND n.process_id = c.holder_process
     WHERE NOT c.released AND n.seen_at > now() - make_interval(secs => n.takeover_seconds)
     ORDER BY c.shard_count, c.shard_id`)).rows;
  return rows.map((r: any) => ({ shardId: Number(r.shard_id), name: String(r.node_name), seenAgoS: Number(r.seen_ago_s), takeoverSeconds: Number(r.takeover_seconds) }));
}

function sessionOpenText(jobId: string, lastJobId: string | null): string {
  if (jobId !== lastJobId) {
    return `migration ${jobId}, which is not this bot's last one, holds a session on this database; run this migration once it no longer shows`;
  }
  return `migration ${jobId}'s database session is still open; the database ends it once it notices the connection is gone; run the migration again once it no longer shows`;
}

async function schemaPresent(session: PgSession): Promise<boolean> {
  const res = await session.query(`SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'smdb_data') AS present`);
  return res.rows[0]?.present === true;
}

/** The rows of a Postgres source as one snapshot, keys made canonical (decision 8). */
export function snapshotFromPgRows(dataRows: any[], appendRows: any[], graveRows: any[]): Snapshot {
  const snap: Snapshot = { items: [], graves: [], guilds: [], leftOut: [], shadow: [] };
  type Row = { module: string; filename: string; kind: 'doc' | 'append'; text: string };
  const scopes = new Map<string, { guildId: string; retiredAt?: number; reason?: string; usedAt?: number; rows: Row[] }>();
  const scopeOf = (guildId: string, retiredAt?: number, reason?: string) => {
    if (!fitsBigint(String(guildId))) throw new Refusal(`The database holds rows of "${guildId}", which is not a guild id; nothing was written`);
    const id = retiredAt === undefined ? guildId : `${guildId}-${retiredAt}`;
    let s = scopes.get(id);
    if (!s) {
      s = { guildId, ...(retiredAt !== undefined ? { retiredAt, reason: reason ?? '' } : {}), rows: [] };
      scopes.set(id, s);
    }
    return s;
  };
  for (const r of dataRows) scopeOf(String(r.guild_id)).rows.push({ module: r.module, filename: r.filename, kind: 'doc', text: r.doc });
  const streams = new Map<string, Row>();
  for (const r of appendRows) {
    const k = JSON.stringify([r.guild_id, r.module, r.filename]);
    const existing = streams.get(k);
    if (existing) existing.text += r.chunk;
    else {
      const row: Row = { module: r.module, filename: r.filename, kind: 'append', text: r.chunk };
      streams.set(k, row);
      scopeOf(String(r.guild_id)).rows.push(row);
    }
  }
  for (const r of graveRows) {
    const retiredAt = Number(r.retired_at);
    const scope = scopeOf(String(r.guild_id), retiredAt, r.reason);
    if (r.used_at !== null && r.used_at !== undefined) scope.usedAt = Math.max(scope.usedAt ?? 0, Number(r.used_at));
    scope.rows.push({ module: r.module, filename: r.filename, kind: r.kind === 'append' ? 'append' : 'doc', text: r.doc });
  }

  for (const scope of scopes.values()) {
    const where = scope.retiredAt === undefined ? `guild ${scope.guildId}` : `graveyard entry ${scope.guildId}-${scope.retiredAt}`;
    const byKey = new Map<string, Row[]>();
    for (const row of scope.rows) {
      let key;
      try {
        key = canonicalGuildKey(row.module, row.filename);
      } catch (error) {
        throw new Refusal(`The key ${row.module}/${row.filename} of ${where} has no file form (${message(error)}); nothing was written`);
      }
      if (scope.retiredAt !== undefined && key.module === '' && key.filename === '.graveyard.json') {
        throw new Refusal(`A document named .graveyard.json at the root of ${where} would take the place of its note; nothing was written`);
      }
      const last = key.filename.split('/').pop() ?? '';
      if (last.endsWith('.tmp')) throw new Refusal(`The key ${key.module}/${key.filename} of ${where} ends in .tmp; nothing was written`);
      if (row.kind === 'append' && !key.filename.endsWith('.jsonl')) throw new Refusal(`The stream ${key.module}/${key.filename} of ${where} does not end in .jsonl; nothing was written`);
      if (row.kind === 'doc' && key.filename.endsWith('.jsonl')) throw new Refusal(`The document ${key.module}/${key.filename} of ${where} ends in .jsonl, which marks a stream; nothing was written`);
      const id = `${key.module}/${key.filename}`;
      byKey.set(id, [...(byKey.get(id) ?? []), row]);
    }
    const paths: string[] = [];
    for (const [id, rows] of byKey) {
      const kinds = new Set(rows.map(r => r.kind));
      if (kinds.size > 1) throw new Refusal(`The key ${id} of ${where} is both a document and a stream; nothing was written`);
      const canonical = rows.filter(r => isCanonicalGuildKey(r.module, r.filename));
      if (canonical.length !== 1 && rows.length > 1) {
        throw new Refusal(`The keys ${rows.map(r => `('${r.module}', '${r.filename}')`).join(', ')} of ${where} all name ${id}; nothing was written`);
      }
      const winner = canonical[0] ?? rows[0];
      const key = canonicalGuildKey(winner.module, winner.filename);
      paths.push(key.module ? `${key.module}/${key.filename}` : key.filename);
      snap.items.push({
        guildId: scope.guildId, module: key.module, filename: key.filename, kind: winner.kind, ...closeTail(winner.kind, Buffer.from(winner.text, 'utf8')),
        grave: scope.retiredAt !== undefined, ...(scope.retiredAt !== undefined ? { retiredAt: scope.retiredAt } : {}),
      });
      for (const other of rows) {
        if (other === winner) continue;
        snap.shadow.push({ guildId: scope.guildId, ...(scope.retiredAt !== undefined ? { retiredAt: scope.retiredAt } : {}), module: other.module, filename: other.filename, bytes: Buffer.from(other.text, 'utf8') });
      }
    }
    const exact = new Set(paths);
    const folded = new Map(paths.map(p => [fold(p), p]));
    if (scope.retiredAt !== undefined) {
      for (const p of paths) {
        if (fold(p.split('/')[0]) === '.graveyard.json') {
          throw new Refusal(`The key ${p} of ${where} would take the place of its note; nothing was written`);
        }
      }
    }
    for (const p of paths) {
      const refusal = keyRefusal(p);
      if (refusal) throw new Refusal(`The key ${p} of ${where}: ${refusal}; nothing was written`);
    }
    for (const p of paths) {
      const segments = p.split('/');
      for (let i = 1; i < segments.length; i++) {
        const prefix = segments.slice(0, i).join('/');
        if (exact.has(prefix)) throw new Refusal(`${prefix} of ${where} is both a file and a folder; nothing was written`);
        const file = folded.get(fold(prefix));
        if (file !== undefined) throw new Refusal(`The file ${file} and the folder of ${p} of ${where} differ only in letter case; nothing was written`);
      }
    }
    const lower = new Map<string, string>();
    for (const p of paths) {
      const seen = lower.get(fold(p));
      if (seen && seen !== p) throw new Refusal(`The keys ${seen} and ${p} of ${where} differ only in letter case; nothing was written`);
      lower.set(fold(p), p);
    }
    const tree = new KeyTree();
    for (const p of paths) {
      const collision = tree.add(p);
      if (!collision) continue;
      const depth = collision.entry.split('/').length;
      const mine = p.split('/').slice(0, depth).join('/');
      throw new Refusal(`The folders ${collision.entry} and ${mine} of ${where} differ only in letter case; nothing was written`);
    }
    if (scope.retiredAt !== undefined) snap.graves.push({ guildId: scope.guildId, retiredAt: scope.retiredAt, reason: scope.reason ?? '', ...(scope.usedAt === undefined ? {} : { usedAt: scope.usedAt }) });
    else if (scope.rows.length > 0) snap.guilds.push(scope.guildId);
  }
  return snap;
}

/** The guilds and graveyard entries of a Postgres source: keys only. An entry whose retired_at no folder name can carry exactly goes to leftOut. */
export async function listPgUnits(session: PgSession, leftOut: string[]): Promise<SourceUnit[]> {
  const live = await session.query('SELECT guild_id FROM smdb_data.guild_data UNION SELECT guild_id FROM smdb_data.guild_append ORDER BY 1');
  const grave = await session.query('SELECT guild_id, retired_at::text AS retired_at FROM smdb_data.guild_data_graveyard GROUP BY guild_id, retired_at ORDER BY 1, 2');
  const units: SourceUnit[] = live.rows.map(r => ({ guildId: String(r.guild_id) }));
  for (const r of grave.rows) {
    const guildId = String(r.guild_id);
    const text = String(r.retired_at);
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) {
      leftOut.push(`graveyard entry ${guildId}-${text} in the database (its retired_at cannot name a folder exactly)`);
      continue;
    }
    units.push({ guildId, retiredAt: Number(text), retiredText: text });
  }
  return units;
}

/** One guild or graveyard entry of a Postgres source, keys made canonical (decision 8). */
export async function readPgUnit(session: PgSession, unit: SourceUnit): Promise<Snapshot> {
  if (unit.retiredAt !== undefined) {
    const text = unit.retiredText ?? String(unit.retiredAt);
    const grave = await session.query(
      'SELECT guild_id, module, filename, kind, doc, retired_at, reason, used_at FROM smdb_data.guild_data_graveyard WHERE guild_id = $1 AND retired_at = $2',
      [unit.guildId, text]);
    if (grave.rows.length === 0) throw new Refusal(`The database lists graveyard entry ${unit.guildId}-${text}, but its read found no rows`);
    return snapshotFromPgRows([], [], grave.rows);
  }
  const data = await session.query('SELECT guild_id, module, filename, doc FROM smdb_data.guild_data WHERE guild_id = $1', [unit.guildId]);
  const append = await session.query('SELECT guild_id, module, filename, chunk FROM smdb_data.guild_append WHERE guild_id = $1 ORDER BY module, filename, seq', [unit.guildId]);
  if (data.rows.length + append.rows.length === 0) throw new Refusal(`The database lists guild ${unit.guildId}, but its read found no rows`);
  return snapshotFromPgRows(data.rows, append.rows, []);
}

/** A source read unit by unit: lists the units, then hands each one's snapshot to onUnit before reading the next. */
type UnitReader = (onUnit: (part: Snapshot, unit: SourceUnit) => Promise<void>) => Promise<string[]>;

function jsonReader(root: string): UnitReader {
  return async onUnit => {
    const leftOut: string[] = [];
    for (const unit of await listJsonUnits(root, leftOut)) {
      const part = await readJsonUnit(unit);
      leftOut.push(...part.leftOut);
      await onUnit(part, unit);
    }
    return leftOut;
  };
}

function pgReader(session: PgSession): UnitReader {
  return async onUnit => {
    const leftOut: string[] = [];
    for (const unit of await listPgUnits(session, leftOut)) await onUnit(await readPgUnit(session, unit), unit);
    return leftOut;
  };
}

/** What the job keeps across units: keys, hashes and counts, never bytes. */
interface Tally {
  /** Every copied item's hash. */
  copied: Map<string, string>;
  /** The copied items' and the shadow rows' hashes. */
  all: Map<string, string>;
  /** The shared units' hashes (NB6 decision 19): a doc's, a lines key's, each module file's and each module's sha. */
  shared: Map<string, string>;
  counts: JobCounts;
  graves: SnapGrave[];
  guilds: string[];
  leftOut: string[];
  shadowNotes: string[];
  shadowUnits: SourceUnit[];
  /** Each stream copied with a newline added: "<module>/<filename> of <guild or graveyard entry>", or a lines key. */
  closedTails: string[];
}

function emptyTally(): Tally {
  return {
    copied: new Map(), all: new Map(), shared: new Map(),
    counts: { documents: 0, appendFiles: 0, graveyardEntries: 0, bytes: 0, sharedDocs: 0, sharedLines: 0, modules: 0, moduleFiles: 0, sharedBytes: 0, providerKeys: 0 },
    graves: [], guilds: [], leftOut: [], shadowNotes: [], shadowUnits: [], closedTails: [],
  };
}

async function tallySource(read: UnitReader): Promise<Tally> {
  const t = emptyTally();
  t.leftOut = await read(async (part, unit) => {
    for (const [k, h] of snapshotHashes(part, false)) t.copied.set(k, h);
    for (const [k, h] of snapshotHashes(part, true)) t.all.set(k, h);
    const c = snapshotCounts(part);
    t.counts.documents += c.documents;
    t.counts.appendFiles += c.appendFiles;
    t.counts.graveyardEntries += c.graveyardEntries;
    t.counts.bytes += c.bytes;
    t.graves.push(...part.graves);
    t.guilds.push(...part.guilds);
    for (const item of part.items) {
      if (!item.closedTail) continue;
      t.closedTails.push(`${item.module ? `${item.module}/` : ''}${item.filename} of ${item.grave ? `graveyard entry ${item.guildId}-${item.retiredAt}` : `guild ${item.guildId}`}`);
    }
    if (part.shadow.length > 0) {
      t.shadowUnits.push(unit);
      for (const s of part.shadow) t.shadowNotes.push(`${s.guildId}${s.retiredAt !== undefined ? `-${s.retiredAt}` : ''}: ('${s.module}', '${s.filename}')`);
    }
  });
  return t;
}

/** Inserts the rows in batches of at most 500 rows and 16 MB of values; a row larger than 16 MB goes alone. */
export async function insertRows(session: PgSession, sql: string, columns: unknown[][], maxBytes = MAX_BATCH_BYTES): Promise<void> {
  const total = columns[0]?.length ?? 0;
  const rowBytes = (i: number) => columns.reduce((sum, c) => sum + Buffer.byteLength(String(c[i] ?? '')), 0);
  let start = 0;
  while (start < total) {
    let end = start;
    let bytes = 0;
    while (end < total && end - start < INSERT_BATCH) {
      const size = rowBytes(end);
      if (end > start && bytes + size > maxBytes) break;
      bytes += size;
      end += 1;
    }
    await session.query(sql, columns.map(c => c.slice(start, end)));
    start = end;
  }
}

function shardOf(guildId: string, shardCount: number): number {
  return Number((BigInt(guildId) >> 22n) % BigInt(Math.max(1, shardCount)));
}

/** The rows of one unit's snapshot, inserted into the destination's transaction. */
async function writePgItems(session: PgSession, snap: Snapshot): Promise<void> {
  const live = snap.items.filter(i => !i.grave);
  const docs = live.filter(i => i.kind === 'doc');
  const streams = live.filter(i => i.kind === 'append');
  const graves = snap.items.filter(i => i.grave);
  const text = (i: SnapItem) => i.bytes.toString('utf8');
  await insertRows(session, 'INSERT INTO smdb_data.guild_data (guild_id, module, filename, doc) SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[])',
    [docs.map(i => i.guildId), docs.map(i => i.module), docs.map(i => i.filename), docs.map(text)]);
  await insertRows(session, 'INSERT INTO smdb_data.guild_append (guild_id, module, filename, chunk) SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[])',
    [streams.map(i => i.guildId), streams.map(i => i.module), streams.map(i => i.filename), streams.map(text)]);
  const graveOf = new Map(snap.graves.map(g => [`${g.guildId}-${g.retiredAt}`, g]));
  const usedAtOf = (i: SnapItem) => graveOf.get(`${i.guildId}-${i.retiredAt}`)?.usedAt;
  await insertRows(session,
    'INSERT INTO smdb_data.guild_data_graveyard (guild_id, module, filename, kind, doc, retired_at, reason, used_at) SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::bigint[], $7::text[], $8::bigint[])',
    [graves.map(i => i.guildId), graves.map(i => i.module), graves.map(i => i.filename), graves.map(i => i.kind), graves.map(text),
      graves.map(i => String(i.retiredAt)), graves.map(i => graveOf.get(`${i.guildId}-${i.retiredAt}`)?.reason ?? ''),
      graves.map(i => (usedAtOf(i) === undefined ? null : String(usedAtOf(i))))]);
}

async function writePgOwners(session: PgSession, guilds: string[], nodeId: string, shardCount: number): Promise<void> {
  await insertRows(session,
    'INSERT INTO smdb_data.guild_ownership (guild_id, node_id, shard_id, claim, shard_count) SELECT * FROM unnest($1::text[], $2::text[], $3::int[], $4::bigint[], $5::int[])',
    [guilds, guilds.map(() => nodeId), guilds.map(g => shardOf(g, shardCount)), guilds.map(() => '0'), guilds.map(() => shardCount)]);
}

/** The destination read back in SQL: sha256 per row, the graveyard reasons and the ownership rows. */
async function readBackPg(session: PgSession): Promise<{ hashes: Map<string, string>; graves: SnapGrave[]; owners: string[] }> {
  const hashes = new Map<string, string>();
  const docs = await session.query(`SELECT guild_id, module, filename, encode(sha256(convert_to(doc, 'UTF8')), 'hex') AS h FROM smdb_data.guild_data`);
  for (const r of docs.rows) hashes.set(itemId({ kind: 'doc', guildId: r.guild_id, module: r.module, filename: r.filename }), r.h);
  // One guild per query, so the database sends rows while it aggregates a large store.
  const streamGuilds = await session.query('SELECT DISTINCT guild_id FROM smdb_data.guild_append ORDER BY 1');
  for (const g of streamGuilds.rows) {
    const streams = await session.query(
      `SELECT guild_id, module, filename, encode(sha256(convert_to(string_agg(chunk, '' ORDER BY seq), 'UTF8')), 'hex') AS h FROM smdb_data.guild_append WHERE guild_id = $1 GROUP BY guild_id, module, filename`,
      [String(g.guild_id)]);
    for (const r of streams.rows) hashes.set(itemId({ kind: 'append', guildId: r.guild_id, module: r.module, filename: r.filename }), r.h);
  }
  const grave = await session.query(
    `SELECT guild_id, retired_at::text AS retired_at, module, filename, kind, reason, used_at::text AS used_at, encode(sha256(convert_to(doc, 'UTF8')), 'hex') AS h FROM smdb_data.guild_data_graveyard`);
  const graves = new Map<string, SnapGrave>();
  for (const r of grave.rows) {
    const retiredAt = Number(r.retired_at);
    hashes.set(itemId({ kind: r.kind, guildId: r.guild_id, grave: true, retiredAt, module: r.module, filename: r.filename }), r.h);
    const id = `${r.guild_id}-${retiredAt}`;
    const usedAt = r.used_at === null || r.used_at === undefined ? graves.get(id)?.usedAt : Math.max(graves.get(id)?.usedAt ?? 0, Number(r.used_at));
    graves.set(id, { guildId: r.guild_id, retiredAt, reason: r.reason, ...(usedAt === undefined ? {} : { usedAt }) });
  }
  const owners = await session.query('SELECT guild_id FROM smdb_data.guild_ownership');
  return { hashes, graves: [...graves.values()], owners: owners.rows.map(r => String(r.guild_id)) };
}

// ============================================================================
// THE DATA OF NO GUILD (NB6 decisions 19, 39 and 40; C8, C12; D2)
// ============================================================================

/** One unit of the data of no guild: a doc key, a lines key or a module. A unit of a JSON tree names its file or folder. */
export type SharedUnit =
  | { kind: 'doc'; key: string; full?: string; env?: true }
  | { kind: 'lines'; key: string; full?: string }
  | { kind: 'module'; module: string; dir?: string; version?: string | null };

export interface SharedFile {
  /** The path inside the module's folder, '/'-separated. */
  rel: string;
  bytes: Buffer;
  mode: number;
}

/** One shared unit read whole: the most the job holds in memory at a time (a doc, one lines key or one module). */
export type SharedPart =
  | { kind: 'doc'; key: string; bytes: Buffer }
  | { kind: 'lines'; key: string; lines: Buffer[]; closedTail?: boolean }
  | { kind: 'module'; module: string; version: string | null; files: SharedFile[] };

/** Where a JSON tree keeps the data of no guild. */
export interface SharedTargets {
  rootConfig: string;
  global: string;
  modules: string;
}

/** A JSON tree's shared places; 'installed' takes the module folders installed.json lists, 'all' every folder (a staging). */
export interface SharedPlaces extends SharedTargets {
  listed: 'installed' | 'all';
  /**
   * The built-in payment providers' credentials doc (NB6F D2): 'file' (the default) lists its file like any doc, 'env'
   * lists the keys this machine reads in place of the file, 'none' leaves the key out.
   */
  credentials?: 'file' | 'env' | 'none';
}

const credentialsKey = (): string => sharedKeyFor(providerCredentialsPath())!;
const KEYS_DIFFER = () => `The source read a second time differs from the source in the payment provider keys of ${dataPath('.env')}`;

/** Moves the credentials doc's file under /data/global to the job's superseded folder; answers where, or null when there is none. */
async function moveCredentialsAside(superseded: string): Promise<string | null> {
  const file = providerCredentialsPath();
  if (!(await lstatOrNull(file))) return null;
  const to = path.join(superseded, 'global', ...PROVIDER_CREDENTIALS_FILE.split('/'));
  if (fs.existsSync(to)) throw new Refusal(`${to} exists; nothing was moved`);
  await fs.promises.mkdir(path.dirname(to), { recursive: true });
  await fs.promises.rename(file, to);
  await mustSync(syncFolderChain(path.dirname(to)));
  await mustSync(syncFolderChain(path.dirname(file)));
  return to;
}

function keysFromEnv(): { body: Buffer | null; keys: number } {
  try {
    return providerKeysFromEnv();
  } catch (error) {
    throw new Refusal(message(error));
  }
}

/** T4 in the form of the first pinned key's state (NB6F design T4, R5, S7), or null. */
function pinnedText(plan: EnvKeyPlan): string | null {
  const tail = (one: boolean) => `remove ${one ? 'it' : 'them'} from the container environment, restart the container, and run the migration again`;
  const set = plan.pinned.filter(p => p.kind === 'set').map(p => p.key);
  if (set.length === 1) return `${set[0]} is set by the container environment, which a JSON bot reads before /data/.env, so after the move the bot would not read that payment provider key as the database holds it; ${tail(true)}`;
  if (set.length > 1) return `${set.join(', ')} are set by the container environment, which a JSON bot reads before /data/.env, so after the move the bot would not read those payment provider keys as the database holds them; ${tail(false)}`;
  const docPins = plan.pinned.filter(p => p.kind === 'doc');
  const doc = docPins.map(p => p.key);
  const whose = new Set(docPins.map(p => p.provider)).size === 1 ? 'that provider\'s' : 'those providers\'';
  if (doc.length === 1) return `${doc[0]} is set by the container environment, and the database's payment provider keys cannot be read, so after the move the bot would read ${doc[0]} from the container while on Postgres it reads none of ${whose} keys; ${tail(true)}`;
  if (doc.length > 1) return `${doc.join(', ')} are set by the container environment, and the database's payment provider keys cannot be read, so after the move the bot would read them from the container while on Postgres it reads none of ${whose} keys; ${tail(false)}`;
  const first = plan.pinned.find(p => p.kind === 'entry');
  if (!first) return null;
  const id = first.provider;
  const entry = plan.pinned.filter(p => p.kind === 'entry' && p.provider === id).map(p => p.key);
  if (entry.length === 1) return `${entry[0]} is set by the container environment, and the database's keys of ${id} cannot be read, so after the move the bot would read ${entry[0]} from the container while on Postgres it reads none of ${id}'s keys; ${tail(true)}`;
  return `${entry.join(', ')} are set by the container environment, and the database's keys of ${id} cannot be read, so after the move the bot would read them from the container while on Postgres it reads none of ${id}'s keys; ${tail(false)}`;
}

/** NB6F D4's plan for the credentials doc's text, with its refusals (T2, T4, T11, then the writer's own). */
function planKeys(docText: string | null): EnvKeyPlan {
  let plan: EnvKeyPlan;
  try {
    plan = providerKeysToEnv(docText);
  } catch (error) {
    throw new Refusal(message(error));
  }
  const pinned = pinnedText(plan);
  if (pinned) throw new Refusal(pinned);
  if (Object.keys(plan.changes).length > 0) {
    if (!plan.utf8) throw new Refusal(NOT_UTF8_KEYS());
    try {
      envKeysText(plan.text, plan.changes, plan.unread);
    } catch (error) {
      throw new Refusal(message(error));
    }
  }
  return plan;
}

/** T6, one note for an unreadable doc or one per provider whose entry cannot be read. */
function keyNotes(plan: EnvKeyPlan): string[] {
  const where = (cause: string) => `(${PROVIDER_CREDENTIALS_FILE}: ${cause})`;
  if (plan.unreadDoc !== null) {
    return [`The payment provider keys in the database could not be read ${where(plan.unreadDoc)}, so none was copied; after the move the built-in providers read none of their keys until they are set with smdb api PUT /api/appstore/premium/providers/<provider>/credentials`];
  }
  return plan.unreadEntries.map(e => `The payment provider keys of ${e.provider} in the database could not be read ${where(e.cause)}, so none was copied; after the move ${e.provider} reads none of its keys until they are set with smdb api PUT /api/appstore/premium/providers/${e.provider}/credentials`);
}

/** T7: what the move to JSON changed in /data/.env. */
function keysAppliedText(plan: EnvKeyPlan, kept: string | null): string {
  const envPath = dataPath('.env');
  const keys = Object.keys(plan.changes);
  const parts: string[] = [];
  const set = keys.filter(k => typeof plan.changes[k] === 'string');
  const removed = keys.filter(k => plan.changes[k] === null && !Object.prototype.hasOwnProperty.call(plan.unread, k));
  if (set.length > 0) parts.push(`set: ${set.join(', ')}`);
  if (removed.length > 0) parts.push(`removed: ${removed.join(', ')}`);
  for (const id of [...new Set(keys.map(k => plan.unread[k]).filter((v): v is string => typeof v === 'string'))]) {
    parts.push(`removed, since the database's keys of ${id} cannot be read: ${keys.filter(k => plan.unread[k] === id).join(', ')}`);
  }
  const tail = kept ? `the file as it was is kept at ${kept}` : `there was no ${envPath} before`;
  return `[Migration] Changed the payment provider key lines of ${envPath} (${parts.join('; ')}); ${tail}`;
}

const SHARED_WHERE = "the database's shared files";
const NEWLINE = Buffer.from('\n');
const REV = "nextval('smdb_data.shared_rev_seq')";
const DOCS_INSERT = 'INSERT INTO smdb_data.shared_docs (key, body, sha, rev, updated_by)';
const LINES_INSERT = 'INSERT INTO smdb_data.shared_lines (key, id, line)';
const MODULE_INSERT = 'INSERT INTO smdb_data.shared_modules (module, sha, rev, version, file_count, bytes, updated_by)';
const FILES_INSERT = 'INSERT INTO smdb_data.shared_module_files (module, rel, bytes, mode)';
const LINES_HASH_SQL = "SELECT encode(sha256(string_agg(line || decode('0a', 'hex'), decode('', 'hex') ORDER BY seq)), 'hex') AS h FROM smdb_data.shared_lines WHERE key = $1";
const SHARED_PRESENT_SQL = "SELECT to_regclass('smdb_data.shared_docs') IS NOT NULL AND to_regclass('smdb_data.shared_lines') IS NOT NULL "
  + "AND to_regclass('smdb_data.shared_modules') IS NOT NULL AND to_regclass('smdb_data.shared_module_files') IS NOT NULL "
  + "AND to_regclass('smdb_data.shared_ops') IS NOT NULL AS present";
const SHARED_ROWS_SQL = 'SELECT ((SELECT count(*) FROM smdb_data.shared_docs) + (SELECT count(*) FROM smdb_data.shared_lines) '
  + '+ (SELECT count(*) FROM smdb_data.shared_modules))::int AS shared_rows';

const sharedId = (...parts: string[]) => JSON.stringify(parts);
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const valueBytes = (v: unknown) => (v === null || v === undefined ? 0 : Buffer.isBuffer(v) ? v.length : Buffer.byteLength(String(v)));

/** The shared key of a path below /data/global/; null for decision 2's files of one machine. */
function globalKey(rel: string): string | null {
  return sharedKeyFor(path.join(DATA_ROOT, 'global', ...rel.split('/')));
}

/** The shared tables are there (a store of an earlier version has none). */
async function sharedTablesPresent(session: PgSession): Promise<boolean> {
  return (await session.query(SHARED_PRESENT_SQL)).rows[0]?.present === true;
}

/** A folder's entry names, each valid UTF-8 (NB3's strict walk). */
async function strictNames(dir: string): Promise<string[]> {
  let raw: Buffer[];
  try {
    raw = await fs.promises.readdir(dir, { encoding: 'buffer' }) as unknown as Buffer[];
  } catch (error) {
    throw new Refusal(`The folder ${dir} cannot be read: ${message(error)}`);
  }
  return raw.map(name => {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(name);
    } catch {
      throw new Refusal(`A file name under ${dir} is not valid UTF-8`);
    }
  });
}

async function lstatOrNull(full: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.lstat(full);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw new Refusal(`${full} cannot be read: ${message(error)}`);
  }
}

async function readFileStrict(full: string): Promise<Buffer> {
  try {
    return await fs.promises.readFile(full);
  } catch (error) {
    throw new Refusal(`${full} cannot be read: ${message(error)}`);
  }
}

/** The files under a global folder, one unit each; the files of one machine are not visited. Answers how many it found. */
async function listGlobal(dir: string, rel: string, leftOut: string[], units: SharedUnit[]): Promise<number> {
  let found = 0;
  for (const name of await strictNames(dir)) {
    const childRel = rel ? `${rel}/${name}` : name;
    const key = globalKey(childRel);
    if (key === null) continue;
    const full = path.join(dir, name);
    const st = await lstatStrict(full);
    if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) throw new Refusal(`${full} is neither a regular file nor a folder`);
    if (st.isDirectory()) {
      const inner = await listGlobal(full, childRel, leftOut, units);
      if (inner === 0) leftOut.push(full);
      found += inner;
      continue;
    }
    if (name.endsWith('.tmp')) {
      leftOut.push(full);
      continue;
    }
    const refusal = globalKeyRefusal(childRel);
    if (refusal) throw new Refusal(`The key ${key} of ${full}: ${refusal}; nothing was written`);
    units.push({ kind: isLinesKey(key) ? 'lines' : 'doc', key, full });
    found += 1;
  }
  return found;
}

/** The module folders of a JSON tree: those installed.json lists, or every folder of a staging. */
async function listModuleFolders(p: SharedPlaces, leftOut: string[]): Promise<SharedUnit[]> {
  let listed: Array<[string, string | null]>;
  if (p.listed === 'installed') {
    const file = path.join(p.global, 'appstore', 'installed.json');
    if (!(await lstatOrNull(file))) return [];
    let modules: unknown;
    try {
      modules = (JSON.parse((await readFileStrict(file)).toString('utf8')) as { modules?: unknown })?.modules ?? {};
    } catch (error) {
      if (error instanceof Refusal) throw error;
      throw new Refusal(`${file} cannot be read: ${message(error)}`);
    }
    if (!modules || typeof modules !== 'object' || Array.isArray(modules)) throw new Refusal(`${file} cannot be read: it holds no list of modules`);
    listed = Object.entries(modules as Record<string, { version?: unknown } | null>)
      .map(([name, m]) => [name, typeof m?.version === 'string' ? m.version : null]);
  } else {
    if (!(await lstatOrNull(p.modules))) return [];
    listed = (await strictNames(p.modules)).map(name => [name, null]);
  }
  const units: SharedUnit[] = [];
  for (const [module, version] of listed) {
    const dir = path.join(p.modules, module);
    if (/[\\/]/.test(module) || globalKeyRefusal(module)) {
      leftOut.push(dir);
      continue;
    }
    const st = await lstatOrNull(dir);
    if (!st) {
      leftOut.push(dir);
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Refusal(NOT_A_FOLDER(dir));
    units.push({ kind: 'module', module, dir, version });
  }
  return units;
}

/** The docs and lines keys in key order, then the modules in name order. */
function orderShared(units: SharedUnit[]): SharedUnit[] {
  const nameOf = (u: SharedUnit) => (u.kind === 'module' ? u.module : u.key);
  const inOrder = (list: SharedUnit[]) => list.sort((a, b) => byText(nameOf(a), nameOf(b)));
  return [...inOrder(units.filter(u => u.kind !== 'module')), ...inOrder(units.filter(u => u.kind === 'module'))];
}

async function listJsonShared(p: SharedPlaces, leftOut: string[]): Promise<SharedUnit[]> {
  const units: SharedUnit[] = [];
  const config = await lstatOrNull(p.rootConfig);
  if (config?.isDirectory()) leftOut.push(p.rootConfig);
  else if (config) {
    if (config.isSymbolicLink() || !config.isFile()) throw new Refusal(`${p.rootConfig} is neither a regular file nor a folder`);
    units.push({ kind: 'doc', key: ROOT_CONFIG_KEY, full: p.rootConfig });
  }
  const global = await lstatOrNull(p.global);
  if (global) {
    if (global.isSymbolicLink() || !global.isDirectory()) throw new Refusal(NOT_A_FOLDER(p.global));
    await listGlobal(p.global, '', leftOut, units);
  }
  if ((p.credentials ?? 'file') !== 'file') {
    const key = credentialsKey();
    const at = units.findIndex(u => u.kind === 'doc' && u.key === key);
    if (at >= 0) units.splice(at, 1);
    if (p.credentials === 'env' && keysFromEnv().keys > 0) units.push({ kind: 'doc', key, env: true });
  }
  units.push(...await listModuleFolders(p, leftOut));
  return orderShared(units);
}

/** Why a key of the database's shared files cannot be a file of this bot, or null. */
function sharedKeyRefusal(key: string, kind: 'doc' | 'lines'): string | null {
  if (key === ROOT_CONFIG_KEY) return kind === 'lines' ? 'an appended file must end in .jsonl' : null;
  if (!key.startsWith('global/')) return 'it names no file of the data of no guild';
  const rel = key.slice('global/'.length);
  const refusal = globalKeyRefusal(rel, kind === 'lines' ? 'append' : 'save');
  if (refusal) return refusal;
  return globalKey(rel) === key ? null : 'it names a file each machine keeps for itself';
}

async function listPgShared(session: PgSession): Promise<SharedUnit[]> {
  const docs = new Set((await session.query('SELECT key FROM smdb_data.shared_docs')).rows.map(r => String(r.key)));
  const lines = new Set((await session.query('SELECT DISTINCT key FROM smdb_data.shared_lines')).rows.map(r => String(r.key)));
  const modules = (await session.query('SELECT module, version FROM smdb_data.shared_modules')).rows;
  const tree = new KeyTree();
  for (const key of [...new Set([...docs, ...lines])].sort(byText)) {
    if (docs.has(key) && lines.has(key)) throw new Refusal(`The key ${key} of ${SHARED_WHERE} is both a document and a stream; nothing was written`);
    const refusal = sharedKeyRefusal(key, docs.has(key) ? 'doc' : 'lines');
    if (refusal) throw new Refusal(`The key ${key} of ${SHARED_WHERE}: ${refusal}; nothing was written`);
    const collision = key === ROOT_CONFIG_KEY ? null : tree.add(key.slice('global/'.length));
    if (collision) throw new Refusal(`The key ${key} of ${SHARED_WHERE}: ${collision.reason}; nothing was written`);
  }
  const units: SharedUnit[] = [...docs].map(key => ({ kind: 'doc' as const, key }));
  units.push(...[...lines].map(key => ({ kind: 'lines' as const, key })));
  for (const r of modules) {
    const module = String(r.module);
    const refusal = /[\\/]/.test(module) ? 'a module is named by one folder name' : globalKeyRefusal(module);
    if (refusal) throw new Refusal(`The key ${module} of ${SHARED_WHERE}: ${refusal}; nothing was written`);
    units.push({ kind: 'module', module, version: r.version === null || r.version === undefined ? null : String(r.version) });
  }
  return orderShared(units);
}

/** The shared units of a source, without reading them: a JSON tree's files and folders, or a session's rows (C8). */
export async function listSharedUnits(source: SharedPlaces | PgSession, leftOut: string[]): Promise<SharedUnit[]> {
  return 'query' in source ? listPgShared(source) : listJsonShared(source, leftOut);
}

/** A stream's bytes as lines: NB13's closing newline added when it lacks one, then split at each "\n". */
function linesOf(bytes: Buffer): { lines: Buffer[]; closedTail?: boolean } {
  const closed = closeTail('append', bytes);
  const lines: Buffer[] = [];
  let start = 0;
  for (let at = closed.bytes.indexOf(0x0a); at >= 0; at = closed.bytes.indexOf(0x0a, start)) {
    lines.push(closed.bytes.subarray(start, at));
    start = at + 1;
  }
  return { lines, ...(closed.closedTail ? { closedTail: true } : {}) };
}

/** One shared unit read whole: from its file or folder for a JSON tree, from its rows for a session. */
export async function readSharedUnit(unit: SharedUnit, source: SharedPlaces | PgSession, leftOut: string[] = []): Promise<SharedPart> {
  if ('query' in source) return readPgShared(source, unit);
  if (unit.kind === 'doc' && unit.env) {
    const body = keysFromEnv().body;
    if (!body) throw new Refusal(KEYS_DIFFER());
    return { kind: 'doc', key: unit.key, bytes: body };
  }
  if (unit.kind === 'doc') return { kind: 'doc', key: unit.key, bytes: await readFileStrict(unit.full!) };
  if (unit.kind === 'lines') return { kind: 'lines', key: unit.key, ...linesOf(await readFileStrict(unit.full!)) };
  const files: SharedFile[] = [];
  await walkFolder(unit.dir!, '', leftOut, (rel, bytes, full, st) => {
    const refusal = moduleRelRefusal(rel);
    if (refusal) throw new Refusal(`The key ${unit.module}/${rel} of ${full}: ${refusal}; nothing was written`);
    files.push({ rel, bytes, mode: st.mode & 0o777 });
  }, true);
  return { kind: 'module', module: unit.module, version: unit.version ?? null, files: files.sort((a, b) => byText(a.rel, b.rel)) };
}

async function readPgShared(session: PgSession, unit: SharedUnit): Promise<SharedPart> {
  const none = (name: string) => new Refusal(`The database lists ${name}, but its read found no rows`);
  if (unit.kind === 'doc') {
    const rows = (await session.query('SELECT body FROM smdb_data.shared_docs WHERE key = $1', [unit.key])).rows;
    if (rows.length === 0) throw none(unit.key);
    return { kind: 'doc', key: unit.key, bytes: Buffer.from(rows[0].body) };
  }
  if (unit.kind === 'lines') {
    const rows = (await session.query('SELECT line FROM smdb_data.shared_lines WHERE key = $1 ORDER BY seq', [unit.key])).rows;
    if (rows.length === 0) throw none(unit.key);
    return { kind: 'lines', key: unit.key, lines: rows.map(r => Buffer.from(r.line)) };
  }
  const rows = (await session.query('SELECT rel, mode, bytes FROM smdb_data.shared_module_files WHERE module = $1 ORDER BY rel', [unit.module])).rows;
  const files = rows.map(r => {
    const rel = String(r.rel);
    const refusal = moduleRelRefusal(rel);
    if (refusal) throw new Refusal(`The key ${unit.module}/${rel} of ${SHARED_WHERE}: ${refusal}; nothing was written`);
    return { rel, bytes: Buffer.from(r.bytes), mode: Number(r.mode) & 0o777 };
  });
  return { kind: 'module', module: unit.module, version: unit.version ?? null, files: files.sort((a, b) => byText(a.rel, b.rel)) };
}

/**
 * A source's shared units in order, each read whole and handed to onPart before the next is read; answers what was
 * left out. An empty stream is left out: it holds no line to copy.
 */
async function eachShared(source: SharedPlaces | PgSession, onPart: (part: SharedPart) => Promise<void> | void): Promise<string[]> {
  const leftOut: string[] = [];
  for (const unit of await listSharedUnits(source, leftOut)) {
    const part = await readSharedUnit(unit, source, leftOut);
    if (part.kind === 'lines' && part.lines.length === 0) {
      leftOut.push(unit.kind === 'lines' && unit.full ? unit.full : part.key);
      continue;
    }
    await onPart(part);
  }
  return leftOut;
}

function linesHash(lines: Buffer[]): string {
  const hash = createHash('sha256');
  for (const line of lines) hash.update(line).update(NEWLINE);
  return hash.digest('hex');
}

/** A shared part into the tally: its hashes and its counts, never its bytes. */
function addShared(t: Tally, part: SharedPart): void {
  const c = t.counts;
  if (part.kind === 'doc') {
    t.shared.set(sharedId('doc', part.key), sha256(part.bytes));
    c.sharedDocs += 1;
    c.sharedBytes += part.bytes.length;
    return;
  }
  if (part.kind === 'lines') {
    t.shared.set(sharedId('lines', part.key), linesHash(part.lines));
    c.sharedLines += part.lines.length;
    c.sharedBytes += part.lines.reduce((n, l) => n + l.length, 0);
    if (part.closedTail) t.closedTails.push(part.key);
    return;
  }
  const files = part.files.map(f => ({ rel: f.rel, sha: sha256(f.bytes) }));
  for (const f of files) t.shared.set(sharedId('file', part.module, f.rel), f.sha);
  t.shared.set(sharedId('module', part.module), moduleShaOf(files));
  c.modules += 1;
  c.moduleFiles += files.length;
  c.sharedBytes += part.files.reduce((n, f) => n + f.bytes.length, 0);
}

async function tallyShared(t: Tally, source: SharedPlaces | PgSession): Promise<void> {
  t.leftOut.push(...await eachShared(source, part => addShared(t, part)));
}

/** A multi-row VALUES insert, one parameter per value, in batches of at most 500 rows and 16 MB of values; a larger row goes alone. */
export async function insertValues(session: PgSession, head: string, shape: string[], rows: unknown[][], maxBytes = MAX_BATCH_BYTES): Promise<void> {
  const rowBytes = (row: unknown[]) => row.reduce<number>((n, v) => n + valueBytes(v), 0);
  let start = 0;
  while (start < rows.length) {
    let end = start;
    let bytes = 0;
    while (end < rows.length && end - start < INSERT_BATCH) {
      const size = rowBytes(rows[end]);
      if (end > start && bytes + size > maxBytes) break;
      bytes += size;
      end += 1;
    }
    const batch = rows.slice(start, end);
    let n = 0;
    const values = batch.map(() => `(${shape.map(s => (s === '$' ? `$${++n}` : s)).join(', ')})`).join(', ');
    await session.query(`${head} VALUES ${values}`, batch.flat());
    start = end;
  }
}

/** A shared part's rows in the destination's copy transaction (decision 19's S5): rev from the sequence, `updated_by` the job. */
async function writePgShared(session: PgSession, part: SharedPart, by: string): Promise<void> {
  if (part.kind === 'doc') {
    await insertValues(session, DOCS_INSERT, ['$', '$', '$', REV, '$'], [[part.key, part.bytes, sha256(part.bytes), by]]);
    return;
  }
  if (part.kind === 'lines') {
    await insertValues(session, LINES_INSERT, ['$', '$', '$'], part.lines.map(line => [part.key, randomUUID(), line]));
    return;
  }
  const sha = moduleShaOf(part.files.map(f => ({ rel: f.rel, sha: sha256(f.bytes) })));
  const bytes = part.files.reduce((n, f) => n + f.bytes.length, 0);
  await insertValues(session, MODULE_INSERT, ['$', '$', REV, '$', '$', '$', '$'], [[part.module, sha, part.version, part.files.length, bytes, by]]);
  await insertValues(session, FILES_INSERT, ['$', '$', '$', '$'], part.files.map(f => [part.module, f.rel, f.bytes, f.mode]));
}

/** A staging's shared places: config.json, global/<rel> and appstore-modules/<module>/ (C8). */
function stagedPlaces(staging: string): SharedPlaces {
  return { rootConfig: path.join(staging, 'config.json'), global: path.join(staging, 'global'), modules: path.join(staging, 'appstore-modules'), listed: 'all', credentials: 'file' };
}

/** A shared part staged as files, each fsynced; a lines key's rows become one file, each line followed by "\n". */
async function stageShared(staging: string, part: SharedPart): Promise<void> {
  const at = (key: string) => (key === ROOT_CONFIG_KEY ? path.join(staging, 'config.json') : path.join(staging, ...key.split('/')));
  if (part.kind === 'doc') return writeSynced(at(part.key), part.bytes);
  if (part.kind === 'lines') return writeSynced(at(part.key), Buffer.concat(part.lines.flatMap(line => [line, NEWLINE])));
  const dir = path.join(staging, 'appstore-modules', part.module);
  await fs.promises.mkdir(dir, { recursive: true });
  for (const f of part.files) {
    const file = path.join(dir, ...f.rel.split('/'));
    await writeSynced(file, f.bytes);
    // Windows keeps only the read-only bit of a mode.
    await fs.promises.chmod(file, f.mode).catch(() => undefined);
  }
}

/** Decision 19's text for a shared unit the destination does not hold as the source does. */
function sharedDiffers(kind: string, name: string, what: string): string {
  const noun = kind === 'module' || kind === 'file' ? 'module files' : 'shared files';
  return `The ${noun} read back from the destination differ from the source (${name}: ${what}); nothing was switched`;
}

function compareShared(expected: Map<string, string>, actual: Map<string, string>): void {
  const named = (id: string) => {
    const [kind, ...rest] = JSON.parse(id) as string[];
    return { kind, name: rest.join('/') };
  };
  for (const [id, hash] of expected) {
    const got = actual.get(id);
    if (got === hash) continue;
    const n = named(id);
    throw new Error(sharedDiffers(n.kind, n.name, got === undefined ? 'missing from the destination' : 'its bytes differ'));
  }
  for (const id of actual.keys()) {
    if (expected.has(id)) continue;
    const n = named(id);
    throw new Error(sharedDiffers(n.kind, n.name, 'not in the source'));
  }
}

/** The destination's shared rows read back in SQL (decision 19's S6, C12): sha256 of each body, lines key and module file. */
async function readBackShared(session: PgSession): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const r of (await session.query("SELECT key, sha, encode(sha256(body), 'hex') AS h FROM smdb_data.shared_docs")).rows) {
    if (r.sha !== r.h) throw new Error(sharedDiffers('doc', String(r.key), 'its stored sha does not match its bytes'));
    out.set(sharedId('doc', String(r.key)), String(r.h));
  }
  // One key per query, so the database sends rows while it hashes a long one.
  for (const r of (await session.query('SELECT DISTINCT key FROM smdb_data.shared_lines')).rows) {
    out.set(sharedId('lines', String(r.key)), String((await session.query(LINES_HASH_SQL, [String(r.key)])).rows[0]?.h));
  }
  for (const m of (await session.query('SELECT module, sha FROM smdb_data.shared_modules')).rows) {
    const module = String(m.module);
    const files = (await session.query("SELECT rel, encode(sha256(bytes), 'hex') AS h FROM smdb_data.shared_module_files WHERE module = $1", [module])).rows
      .map(f => ({ rel: String(f.rel), sha: String(f.h) }))
      .sort((a, b) => byText(a.rel, b.rel));
    for (const f of files) out.set(sharedId('file', module, f.rel), f.sha);
    const sha = moduleShaOf(files);
    if (sha !== m.sha) throw new Error(sharedDiffers('module', module, 'its stored sha does not match its files'));
    out.set(sharedId('module', module), sha);
  }
  return out;
}

// ============================================================================
// THE SERVICE: S0 AND THE JOB
// ============================================================================

interface JobContext {
  j: MigrationJournal;
  main: PgSession | null;
  mainTx: boolean;
  committed: boolean;
  staging: string | null;
  placingBegun: boolean;
  superseded: string;
  sessions: SessionContext;
}

type Classification =
  | { kind: 'finish'; from: 'env' | 'switch' }
  | { kind: 'stale' }
  | { kind: 'unknown'; reason: string };

interface EarlierFacts {
  dataId: string | null;
  superseded: string[];
  /** Superseded schemas whose meta read failed, with the error. */
  unreadable: Array<{ schema: string; error: string }>;
  sessions: number;
}

const PAST_READING = new Set<MigrationStage>(['copying', 'verifying', 'rereading', 'committing', 'placing', 'retire-source', 'switching', 'env']);

type CurrentRun = RunningMigration & { promise: Promise<void> | null; classifying: Promise<MigrationAnswer> | null };

export class MigrationService {
  private current: CurrentRun | null = null;
  private readonly backends = new WeakMap<PgSession, JobBackend>();

  constructor(private readonly host: MigrationHost, private readonly opts: ServiceOptions = {}) {}

  /** The running job's promise (tests and shutdown); resolves at once when none runs. */
  idle(): Promise<void> {
    return this.current?.promise ?? Promise.resolve();
  }

  running(): RunningMigration | null {
    return this.current ? { jobId: this.current.jobId, to: this.current.to } : null;
  }

  status(): MigrationAnswer {
    return deriveStatus(readDataFacts(), { running: this.current, managed: isManaged() });
  }

  private async connect(url: string, application: string, kind: 'job' | 'probe'): Promise<PgSession> {
    const session = this.opts.connect
      ? await this.opts.connect(url, application, kind)
      : await openJobSession(url, application, kind, this.opts.lockTimeoutMs ?? LOCK_TIMEOUT_MS);
    if (kind !== 'job') return session;
    const backend: JobBackend = { pid: null, started: null };
    const watched = watchSession(session, this.opts.answerBoundMs ?? ANSWER_BOUND_MS,
      () => probeBackend(() => this.connect(url, application, 'probe'), backend, this.opts.probeBoundMs ?? PROBE_BOUND_MS));
    this.backends.set(watched, backend);
    return watched;
  }

  /** The server settings of a job session; records its backend for the watchdog's probe. */
  private async configure(session: PgSession): Promise<void> {
    const settings = await jobSessionSettings(session);
    const backend = this.backends.get(session);
    if (backend) {
      backend.pid = settings.pid;
      backend.started = settings.started;
    }
  }

  private async fault(point: string): Promise<void> {
    await this.opts.fault?.(point);
  }

  /** POST: the manager's hook and the panel route. Answers within 5 s. */
  async post(body: unknown): Promise<MigrationAnswer> {
    const req = (body && typeof body === 'object' ? body : {}) as { jobId?: unknown; to?: unknown; url?: unknown };
    if (!isValidJobId(req.jobId)) return { status: 400, body: { success: false, error: "jobId must be 8 to 40 letters, digits and '-'" } };
    if (req.to !== 'postgres' && req.to !== 'file') return { status: 400, body: { success: false, error: "to must be 'postgres' or 'file'" } };
    if (req.url !== undefined && (typeof req.url !== 'string' || req.url.trim() === '')) return { status: 400, body: { success: false, error: 'url must be a database address' } };
    const jobId = req.jobId;
    const to: DataBackendKind = req.to;
    const url = typeof req.url === 'string' ? req.url.trim() : undefined;

    const run = this.current;
    if (run) {
      if (run.classifying) {
        const first = await run.classifying;
        return run.to === to ? first : this.post(body);
      }
      if (run.to === to) return { status: 200, body: { success: true, jobId: run.jobId, to: run.to, state: 'running' } };
      return { status: 409, body: { success: false, error: `Migration ${run.jobId} (--to ${run.to}) is running`, jobId: run.jobId, to: run.to } };
    }
    const backup = this.host.backupRefusal?.() ?? null;
    if (backup) return { status: 409, body: { success: false, error: backup } };
    const rollback = this.host.rollbackRefusal?.() ?? null;
    if (rollback) return { status: 409, body: { success: false, error: rollback } };
    if (!this.host.takeMigrationLock({ jobId, to })) {
      const held = this.host.migrationRunning();
      return { status: 409, body: { success: false, error: held ? `Migration ${held.jobId} (--to ${held.to}) is running` : 'A data migration is running', ...(held ?? {}) } };
    }
    let answerFirst!: (answer: MigrationAnswer) => void;
    const classifying = new Promise<MigrationAnswer>(resolve => { answerFirst = resolve; });
    const current: CurrentRun = { jobId, to, promise: null, classifying };
    this.current = current;
    let started = false;
    let answer: MigrationAnswer | undefined;
    try {
      const classified = await this.classify(jobId, to, url);
      answer = 'start' in classified ? this.begin(jobId, to, url, classified.start.lastJobId) : classified;
      started = answer.body.state === 'started';
      return answer;
    } catch (error) {
      console.error(`[Migration] The request could not be answered: ${message(error)}`);
      answer = { status: 500, body: { success: false, error: `The request could not be answered: ${message(error)}` } };
      return answer;
    } finally {
      current.classifying = null;
      if (!started) {
        if (this.current === current) this.current = null;
        this.host.releaseMigrationLock();
      }
      answerFirst(answer ?? { status: 500, body: { success: false, error: 'The request could not be answered' } });
    }
  }

  /** S0 after the lock: answers the request, or names the last job before the new one it starts. */
  private async classify(jobId: string, to: DataBackendKind, url: string | undefined): Promise<MigrationAnswer | { start: { lastJobId: string | null } }> {
    const refuse = (error: string, extra: Record<string, unknown> = {}): MigrationAnswer => ({ status: 409, body: { success: false, error, ...extra } });
    const facts = readDataFacts();
    if (!facts.ok) return refuse(facts.reason);
    if (url !== undefined && isAddressList(url)) return refuse(addressListText(url));
    const earlier = facts.journal;
    const marker = facts.marker;
    if (earlier && earlier.to === to) {
      const c = await this.classifyEarlier(earlier, marker, jobId, url);
      if (c.kind === 'unknown') return refuse(c.reason, { jobId: earlier.jobId, to: earlier.to });
      if (c.kind === 'finish') return this.finish(earlier, url, c.from);
      if (earlier.result !== 'failed') {
        try {
          writeJournal({ ...earlier, result: 'failed', error: OLD_STORE_NOT_RETIRED, finishedAt: Date.now() });
        } catch (error) {
          if (error instanceof FolderSyncError) return refuse(writeErrorText(`The earlier journal of migration ${earlier.jobId}`, error, ', so nothing was started'));
          return refuse(`The earlier journal could not be written, so nothing was started: ${message(error)}`);
        }
      }
      console.warn(`[Migration] Migration ${earlier.jobId}: ${OLD_STORE_NOT_RETIRED}; starting migration ${jobId}`);
      return { start: { lastJobId: earlier.jobId } };
    }
    if (earlier && earlier.jobId === jobId) {
      const derived = deriveStatus(facts, { running: null, managed: isManaged() });
      if (derived.body.success !== true) return derived;
      const st = derived.body.job;
      return { status: 200, body: { success: true, jobId: st.jobId, to: st.to, state: st.state, stage: st.stage, ...(st.error ? { error: st.error } : {}) } };
    }
    const markerTo: DataBackendKind = marker ? marker.live : 'file';
    if (markerTo === to) {
      if (earlier) {
        const st = deriveStatus(facts, { running: null, managed: isManaged() }).body.job;
        if (st?.state === 'interrupted') {
          return refuse(`The data is already on ${to}; migration ${earlier.jobId} (--to ${earlier.to}) is unfinished at ${st.stage}; run it again with --to ${earlier.to}`,
            { jobId: earlier.jobId, to: earlier.to });
        }
      }
      return refuse(`The data is already on ${to}`);
    }
    if (!marker && !earlier && !facts.storesExist) {
      try {
        writeMarkerStrict({ live: 'file', storeId: null, flippedAt: Date.now() });
      } catch (error) {
        if (error instanceof FolderSyncError) return refuse(writeErrorText('The backend marker', error, ', so nothing was started'));
        return refuse(`${MARKER_FILE} could not be written, so nothing was started: ${message(error)}`);
      }
    }
    return { start: { lastJobId: earlier?.jobId ?? null } };
  }

  private async classifyEarlier(earlier: MigrationJournal, marker: BackendStateMarker | null, jobId: string, url: string | undefined): Promise<Classification> {
    const unknown = (why: string): Classification => ({ kind: 'unknown', reason: `can't confirm; ${why}` });
    if (markerNamesJob(marker, earlier)) return { kind: 'finish', from: earlier.unconfirmed ? 'switch' : 'env' };
    if (earlier.result === 'done') return { kind: 'unknown', reason: doneUnnamedText(earlier.jobId) };
    if (marker && marker.live === earlier.to) return unknown(`the marker /data/.backend.json names ${earlier.to} under ${marker.migration ? `migration ${marker.migration}` : 'no migration'}, not migration ${earlier.jobId}`);
    if (earlier.to === 'postgres') {
      if (marker && marker.live !== 'file') return unknown('the facts of the earlier migration match no known state');
      return this.earlierCopySession(earlier, jobId, url);
    }
    const sourceId = earlier.sourceStoreId ?? marker?.storeId ?? null;
    if (!marker || marker.live !== 'postgres' || !sourceId) return unknown(`no store id is recorded for the source of migration ${earlier.jobId}`);
    const dbUrl = (loadCredentials().DATA_BACKEND_URL || '').trim();
    if (!dbUrl || isAddressList(dbUrl)) return unknown('DATA_BACKEND_URL is not one database address');
    let address: JournalAddress;
    try {
      address = normalizeAddress(dbUrl);
    } catch {
      return unknown('DATA_BACKEND_URL cannot be parsed');
    }
    if (earlier.source && !sameAddress(address, earlier.source)) {
      return unknown(`DATA_BACKEND_URL names ${showAddress(address)}, not ${showAddress(earlier.source)}, where migration ${earlier.jobId} read its source`);
    }
    const read = await this.readEarlierFacts(dbUrl, address, 'DATA_BACKEND_URL', earlier.jobId, jobId, true);
    if ('error' in read) return { kind: 'unknown', reason: read.error };
    if (read.sessions > 0) return unknown(sessionOpenText(earlier.jobId, earlier.jobId));
    const dataHolds = read.dataId === sourceId;
    const supHolds = read.superseded.includes(sourceId);
    if (supHolds && !dataHolds) return { kind: 'finish', from: 'switch' };
    if (dataHolds && supHolds) return unknown(`both smdb_data and a superseded schema hold store ${sourceId}`);
    if (read.unreadable.length > 0) {
      return unknown(read.unreadable.map(u => `the meta of ${u.schema} could not be read: ${u.error}`).join('; '));
    }
    if (dataHolds) return { kind: 'stale' };
    return unknown(`neither smdb_data nor a superseded schema holds store ${sourceId}`);
  }

  /** A move to Postgres that ended after S4: its own session may still be open on the destination (NB3-R2-OPS-4). */
  private async earlierCopySession(earlier: MigrationJournal, jobId: string, url: string | undefined): Promise<Classification> {
    if (!PAST_READING.has(earlier.stage) || !earlier.destination) return { kind: 'stale' };
    const source = url !== undefined ? 'the address given in the request' : 'DATA_BACKEND_URL';
    const dbUrl = (url ?? loadCredentials().DATA_BACKEND_URL ?? '').trim();
    if (!dbUrl || isAddressList(dbUrl)) return { kind: 'stale' };
    let address: JournalAddress;
    try {
      address = normalizeAddress(dbUrl);
    } catch {
      return { kind: 'stale' };
    }
    if (!sameAddress(address, earlier.destination)) return { kind: 'stale' };
    const read = await this.readEarlierFacts(dbUrl, address, source, earlier.jobId, jobId, false);
    if ('error' in read) return { kind: 'unknown', reason: read.error };
    if (read.sessions > 0) return { kind: 'unknown', reason: `can't confirm; ${sessionOpenText(earlier.jobId, earlier.jobId)}` };
    return { kind: 'stale' };
  }

  /** S0's one database read: bounded at 2 s to connect and 2 s for its transaction. withStores also reads the store ids. */
  private async readEarlierFacts(url: string, address: JournalAddress, source: string, earlierJob: string, jobId: string, withStores: boolean): Promise<EarlierFacts | { error: string }> {
    let session: PgSession | null = null;
    let settled = false;
    const where = `at ${showAddress(address)} (from ${source})`;
    const bound = <T>(work: Promise<T>, what: string): Promise<T> => Promise.race([
      work,
      new Promise<T>((_, reject) => { setTimeout(() => reject(new Error(`${what} took longer than ${PROBE_BOUND_MS / 1000} s`)), PROBE_BOUND_MS).unref(); }),
    ]);
    try {
      const connecting = this.connect(url, `smdb-migrate:${jobId}`, 'probe');
      // A connect that answers after its bound is closed at once.
      connecting.then(s => { if (settled) void s.end().catch(() => undefined); }, () => undefined);
      session = await bound(connecting, 'the connection to the database');
      const s = session;
      return await bound((async () => {
        await s.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        let dataId: string | null = null;
        const superseded: string[] = [];
        const unreadable: Array<{ schema: string; error: string }> = [];
        if (withStores) {
          try {
            dataId = await readMetaStoreId(s, 'smdb_data');
          } catch (error) {
            const code = (error as { code?: string })?.code;
            if (code !== '42P01' && code !== '3F000') throw error;
            await s.query('ROLLBACK');
            await s.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
          }
          const names = await s.query(`SELECT nspname FROM pg_namespace WHERE nspname LIKE 'smdb\\_superseded\\_%'`);
          for (const r of names.rows) {
            // A schema whose meta cannot be read would abort the transaction; the savepoint keeps the others readable.
            await s.query('SAVEPOINT superseded_meta');
            let id: string | null = null;
            let failed = false;
            try {
              id = await readMetaStoreId(s, r.nspname);
            } catch (error) {
              failed = true;
              unreadable.push({ schema: String(r.nspname), error: message(error) });
            }
            await s.query(failed ? 'ROLLBACK TO SAVEPOINT superseded_meta' : 'RELEASE SAVEPOINT superseded_meta');
            if (id) superseded.push(id);
          }
        }
        const open = await s.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND pid <> pg_backend_pid()`, [`smdb-migrate:${earlierJob}`]);
        await s.query('ROLLBACK');
        return { dataId, superseded, unreadable, sessions: Number(open.rows[0]?.n ?? 0) };
      })(), 'the read of the database');
    } catch (error) {
      if (isLoginRefused(error)) return { error: `${LOGIN_REFUSED} ${where}` };
      return { error: `can't confirm; the database ${where} could not be read: ${message(error)}` };
    } finally {
      settled = true;
      const s = session as PgSession | null;
      if (s) void s.end().catch(() => undefined);
    }
  }

  /** G7's checks of the env and of /data; throws a Refusal naming what failed. */
  private checkEnvAndData(managed: boolean): void {
    const probe = path.join(DATA_ROOT, `.migrate-probe-${process.pid}-${Date.now()}.tmp`);
    try {
      const fd = fs.openSync(probe, 'w');
      try {
        fs.writeFileSync(fd, 'probe');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.unlinkSync(probe);
    } catch (error) {
      try { fs.unlinkSync(probe); } catch { /* never created */ }
      throw new Refusal(`${DATA_ROOT} cannot take a temp file (${probe}): ${message(error)}`);
    }
    if (managed) return;
    const envPath = dataPath('.env');
    loadCredentials();
    const readError = credentialsReadError();
    if (readError) throw new Refusal(`${envPath} cannot be read: ${readError}`);
    try {
      fs.readFileSync(envPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw new Refusal(`${envPath} cannot be read: ${message(error)}`);
    }
    if (isContainerPinned('DATA_BACKEND')) {
      throw new Refusal('DATA_BACKEND is set by the container environment, so the migration cannot switch it; remove DATA_BACKEND from the container environment (keep it in /data/.env), restart the container, and run the migration again');
    }
  }

  /** S10 to S12 for an earlier job whose copy is in place (G5, cases 1 and 2). */
  private async finish(earlier: MigrationJournal, url: string | undefined, from: 'env' | 'switch'): Promise<MigrationAnswer> {
    const managed = isManaged();
    try {
      this.checkEnvAndData(managed);
      if (!managed && readEnvFileDataBackend() !== earlier.to) {
        const refused = envSwitchRefusal(earlier.to);
        if (refused) throw new Refusal(refused);
      }
    } catch (error) {
      return { status: 409, body: { success: false, error: message(error), jobId: earlier.jobId, to: earlier.to } };
    }
    if (earlier.to === 'postgres' && earlier.destination) {
      const fromRequest = managed && url !== undefined;
      const source = fromRequest ? 'the destination address given in the request' : 'DATA_BACKEND_URL';
      const inEffect = ((fromRequest ? url : loadCredentials().DATA_BACKEND_URL) || '').trim();
      let address: JournalAddress | null = null;
      let problem = '';
      if (!inEffect) problem = `${source} is not set`;
      else {
        try { address = normalizeAddress(inEffect); } catch { problem = `${source} cannot be parsed as a database address`; }
      }
      if (!sameAddress(address, earlier.destination)) {
        const copied = `migration ${earlier.jobId} copied to ${showAddress(earlier.destination)} (store ${earlier.storeId ?? 'unknown'})`;
        return {
          status: 409,
          body: {
            success: false, jobId: earlier.jobId, to: earlier.to,
            error: `can't confirm; ${copied}, ${problem ? `and ${problem}` : `not ${showAddress(address)} (from ${source})`}`,
          },
        };
      }
    }
    let j: MigrationJournal = { ...earlier };
    let changed = false;
    const stage = (s: MigrationStage) => {
      const next = { ...j, stage: s };
      writeJournal(next);
      j = next;
      changed = true;
    };
    try {
      if (from === 'switch') {
        stage('switching');
        this.switchMarker(j);
      }
      // An earlier process's .env write whose chain failed is written again, so a chain of this process confirms it.
      if (!managed && (earlier.unconfirmed || readEnvFileDataBackend() !== j.to)) {
        stage('env');
        this.switchEnv(j.to);
      }
      resetDataBackendCache();
      const wasDone = earlier.result === 'done';
      if (!wasDone || changed) {
        const finishedAt = wasDone && earlier.finishedAt !== undefined ? earlier.finishedAt : Date.now();
        const done: MigrationJournal = { ...j, result: 'done', error: undefined, unconfirmed: undefined, finishedAt, envSwitched: !managed };
        try {
          writeJournal(done);
          j = done;
        } catch (error) {
          if (error instanceof FolderSyncError) console.error(`[Migration] Migration ${j.jobId} is done, but its journal can't be confirmed as saved: ${error.message}`);
          else console.error(`[Migration] Migration ${j.jobId} is done, but its journal's done could not be written: ${message(error)}`);
        }
      }
      console.log(`[Migration] Migration ${j.jobId} (--to ${j.to}) is finished`);
      return { status: 200, body: { success: true, jobId: j.jobId, to: j.to, state: 'done', stage: j.stage, envSwitched: !managed } };
    } catch (error) {
      const error2 = message(error);
      const unconfirmed = error instanceof Interrupted && error.unconfirmed ? error.unconfirmed : j.unconfirmed;
      try { writeJournal({ ...j, result: 'interrupted', error: error2, finishedAt: Date.now(), ...(unconfirmed ? { unconfirmed } : {}) }); } catch { /* a missing result reads as interrupted */ }
      console.error(`[Migration] Migration ${j.jobId} could not be finished at ${j.stage}: ${error2}`);
      return { status: 200, body: { success: true, jobId: j.jobId, to: j.to, state: 'interrupted', stage: j.stage, error: error2 } };
    }
  }

  /** The marker write of S10, with the reread after a throw; throws Interrupted when the marker did not land. */
  private switchMarker(j: MigrationJournal): void {
    const bundles = bundleImportsPresent();
    if (bundles.length > 0) throw new Interrupted(`A bundle import is in progress (${bundles.join(', ')}); the marker was not switched`);
    const want: BackendStateMarker = { live: j.to, storeId: j.to === 'postgres' ? j.storeId ?? null : null, flippedAt: Date.now(), migration: j.jobId };
    try {
      writeMarkerStrict(want);
    } catch (error) {
      // The read-back sees only the page cache: a marker whose folder sync failed is never taken as switched.
      if (error instanceof FolderSyncError) {
        const text = switchUnconfirmed(`The marker of migration ${j.jobId}`, error);
        throw new Interrupted(text, text);
      }
      const back = readDataFacts();
      const m = back.ok ? back.marker : null;
      if (m && m.live === want.live && (m.storeId ?? null) === want.storeId && m.migration === want.migration) {
        console.warn(`[Migration] The marker write of migration ${j.jobId} reported an error, but the marker reads back as written: ${message(error)}`);
        return;
      }
      throw new Interrupted(`The marker could not be switched: ${message(error)}`);
    }
  }

  private switchEnv(to: DataBackendKind): void {
    try {
      writeEnvDataBackend(to);
    } catch (error) {
      if (error instanceof FolderSyncError) {
        console.error(writeErrorText('[Migration] DATA_BACKEND in /data/.env', error));
        throw new Interrupted(ENV_UNFINISHED, switchUnconfirmed('DATA_BACKEND in /data/.env', error));
      }
      console.error(`[Migration] DATA_BACKEND in /data/.env could not be written: ${message(error)}`);
      throw new Interrupted(ENV_UNFINISHED);
    }
  }

  /** S1: the journal at checking, then the job runs on behind the answer. */
  private begin(jobId: string, to: DataBackendKind, url: string | undefined, lastJobId: string | null): MigrationAnswer {
    const j: MigrationJournal = { jobId, to, stage: 'checking', startedAt: Date.now() };
    try {
      writeJournal(j);
    } catch (error) {
      const text = error instanceof FolderSyncError
        ? writeErrorText(`The journal of migration ${jobId}`, error, ', so nothing was started')
        : `The journal could not be written: ${message(error)}`;
      return { status: 200, body: { success: true, jobId, to, state: 'failed', stage: 'checking', error: text } };
    }
    console.log(`[Migration] Migration ${jobId} (--to ${to}) started`);
    const promise = this.run(j, url, lastJobId).finally(() => {
      this.current = null;
      this.host.releaseMigrationLock();
    });
    if (this.current) this.current.promise = promise;
    return { status: 200, body: { success: true, jobId, to, state: 'started', stage: 'checking' } };
  }

  private async run(journal: MigrationJournal, url: string | undefined, lastJobId: string | null): Promise<void> {
    const ctx: JobContext = {
      j: journal, main: null, mainTx: false, committed: false, staging: null, placingBegun: false,
      superseded: path.join(DATA_ROOT, '_superseded', supersededName(journal.jobId)),
      sessions: { lastJobId, secondLookMs: this.opts.secondLookMs ?? SECOND_LOOK_MS },
    };
    try {
      await this.steps(ctx, url);
    } catch (error) {
      await this.fail(ctx, error);
    } finally {
      if (ctx.main) await closeSession(ctx.main, this.closeBound());
    }
  }

  private closeBound(): number {
    return this.opts.closeBoundMs ?? CLOSE_BOUND_MS;
  }

  private async fail(ctx: JobContext, error: unknown): Promise<void> {
    if (isDeath(error)) return;
    const why = message(error);
    if (ctx.mainTx && ctx.main) {
      const main = ctx.main;
      const rolledBack = await within(main.query('ROLLBACK'), this.closeBound()).catch(() => ({ value: undefined }));
      if (!rolledBack) {
        destroySession(main);
        ctx.main = null;
      }
    }
    ctx.mainTx = false;
    const interrupted = error instanceof Interrupted || ctx.committed || ctx.j.stage === 'switching' || ctx.j.stage === 'env';
    if (!interrupted && ctx.staging && !ctx.placingBegun) await fs.promises.rm(ctx.staging, { recursive: true, force: true }).catch(() => undefined);
    let stage = ctx.j.stage;
    if (!interrupted && stage === 'committing') stage = 'rereading';
    if (!interrupted && stage === 'retire-source') stage = 'placing';
    const result = interrupted ? 'interrupted' : 'failed';
    const unconfirmed = error instanceof Interrupted && error.unconfirmed ? error.unconfirmed : ctx.j.unconfirmed;
    try {
      writeJournal({ ...ctx.j, stage, result, error: why, finishedAt: Date.now(), ...(unconfirmed ? { unconfirmed } : {}) });
    } catch (writeError) {
      console.error(writeErrorText(`[Migration] The journal of migration ${ctx.j.jobId}`, writeError));
    }
    console.error(`[Migration] Migration ${ctx.j.jobId} ${interrupted ? 'was interrupted' : 'failed'} at ${stage}: ${why}`);
  }

  /** The COMMIT of S8 or S9; `point` is the fault point immediately before the statement is sent. */
  private async commit(ctx: JobContext, point: string): Promise<void> {
    const session = ctx.main!;
    await this.fault(point);
    ctx.committed = true;
    let res: { command?: string };
    try {
      const bound = this.opts.commitBoundMs ?? COMMIT_BOUND_MS;
      const answered = await within(session.query('COMMIT'), bound);
      if (!answered) {
        ctx.mainTx = false;
        destroySession(session);
        ctx.main = null;
        throw new Interrupted(`The COMMIT got no answer within ${Math.round(bound / 1000)} s`);
      }
      res = answered.value;
    } catch (error) {
      if (error instanceof Interrupted) throw error;
      ctx.mainTx = false;
      // An answer that ends the session may follow a commit record already written; any other answer is a refusal when the session still answers.
      if (isDatabaseError(error) && !commitMayHaveLanded(error)) {
        let answered: { value: unknown } | undefined | 'failed';
        try {
          answered = await within(session.query('SELECT 1'), this.closeBound());
        } catch {
          answered = 'failed';
        }
        if (answered && answered !== 'failed') {
          ctx.committed = false;
          throw new Error(`The database refused the COMMIT: ${message(error)}`);
        }
        if (!answered) {
          destroySession(session);
          ctx.main = null;
        }
      }
      throw new Interrupted(`can't confirm whether the COMMIT landed: ${message(error)}`);
    }
    ctx.mainTx = false;
    if (res.command === 'ROLLBACK') {
      ctx.committed = false;
      throw new Error('The database rolled the transaction back at its COMMIT');
    }
  }

  private async steps(ctx: JobContext, reqUrl: string | undefined): Promise<void> {
    const to = ctx.j.to;
    const from: DataBackendKind = to === 'postgres' ? 'file' : 'postgres';
    const jobId = ctx.j.jobId;
    const managed = isManaged();
    const app = `smdb-migrate:${jobId}`;
    const stage = (s: MigrationStage, extra: Partial<MigrationJournal> = {}) => {
      const next = { ...ctx.j, ...extra, stage: s };
      writeJournal(next);
      ctx.j = next;
    };
    const record = (extra: Partial<MigrationJournal>) => stage(ctx.j.stage, extra);

    // S2: the checks.
    await this.fault('S2');
    const bot = this.host.migrationBotState();
    if (!bot.ok) throw new Refusal(bot.error);
    this.checkEnvAndData(managed);
    if (!managed) {
      const refused = envSwitchRefusal(to);
      if (refused) throw new Refusal(refused);
    }
    const bundles = bundleImportsPresent();
    if (bundles.length > 0) throw new Refusal(`A bundle import is in progress (${bundles.join(', ')}); run the migration once it ends`);
    const facts = readDataFacts();
    if (!facts.ok) throw new Refusal(facts.reason);
    const marker = facts.marker;
    if ((marker?.live ?? 'file') !== from) throw new Refusal(`The data is already on ${to}`);
    const fromRequest = to === 'postgres' && reqUrl !== undefined;
    const pgUrl = ((fromRequest ? reqUrl : undefined) ?? loadCredentials().DATA_BACKEND_URL ?? '').trim();
    if (!pgUrl) throw new Refusal('DATA_BACKEND_URL is not set, so the database is unknown');
    if (isAddressList(pgUrl)) throw new Refusal(addressListText(pgUrl));
    let address: JournalAddress;
    try {
      address = normalizeAddress(pgUrl);
    } catch {
      throw new Refusal(fromRequest
        ? 'The destination address given in the request cannot be parsed as a database address'
        : 'DATA_BACKEND_URL cannot be parsed as a database address');
    }
    try {
      ctx.main = await this.connect(pgUrl, app, 'job');
    } catch (error) {
      if (isLoginRefused(error)) throw new Refusal(LOGIN_REFUSED);
      const source = fromRequest ? 'the address given in the request' : 'DATA_BACKEND_URL';
      throw new Refusal(`can't reach the database at ${showAddress(address)} (from ${source}): ${message(error)}`);
    }
    const main = ctx.main;
    await this.configure(main);
    const storeIdAt = async (): Promise<string | null> => {
      try {
        return await readMetaStoreId(main, 'smdb_data');
      } catch (error) {
        const code = (error as { code?: string })?.code;
        if (code === '42P01' || code === '3F000') return null;
        throw new Refusal(`can't confirm the store id of smdb_data at ${showAddress(address)}: ${message(error)}`);
      }
    };
    const encoding = String((await main.query('SHOW server_encoding')).rows[0]?.server_encoding ?? '');
    if (encoding.toUpperCase() !== 'UTF8') throw new Refusal(`The database's server_encoding is ${encoding}, not UTF8`);
    await refuseOtherSessions(main, jobId, ctx.sessions);
    let renameDest: string | null = null;
    if (from === 'postgres') {
      const storeId = await storeIdAt();
      if (!marker?.storeId || storeId !== marker.storeId) {
        throw new Refusal(`The database holds store ${storeId ?? 'none'}, not the store /data/.backend.json names (${marker?.storeId ?? 'none'})`);
      }
      try {
        await refuseOtherVersion(main);
      } catch (error) {
        if (error instanceof Refusal) throw error;
        throw new Refusal(`can't confirm the schema version of smdb_data at ${showAddress(address)}: ${message(error)}`);
      }
      record({ sourceStoreId: storeId, source: address });
      let sourceLineage: string[];
      try {
        sourceLineage = await readMetaLineage(main, 'smdb_data');
      } catch (error) {
        throw new Refusal(`can't confirm the store lineage of smdb_data at ${showAddress(address)}: ${message(error)}`);
      }
      for (const id of [...sourceLineage, storeId]) addToStoreList(id);
    } else if (await schemaPresent(main)) {
      const storeId = await storeIdAt();
      const counts = (await main.query(
        `SELECT (SELECT count(*) FROM smdb_data.guild_data)::int AS docs, (SELECT count(*) FROM smdb_data.guild_append)::int AS appends, `
        + `(SELECT count(*) FROM smdb_data.guild_data_graveyard)::int AS graves, (SELECT count(*) FROM smdb_data.guild_ownership)::int AS owners`)).rows[0];
      if (!storeId || !readStoreList().includes(storeId)) {
        const guildRows = Number(counts.docs) + Number(counts.appends) + Number(counts.graves) + Number(counts.owners);
        const sharedRows = guildRows === 0 && await sharedTablesPresent(main) ? Number((await main.query(SHARED_ROWS_SQL)).rows[0]?.shared_rows ?? 0) : 0;
        const empty = guildRows + sharedRows === 0;
        throw new Refusal(`The database already holds store ${storeId ?? 'with no id'} in schema smdb_data (${counts.docs} documents, ${counts.appends} streams, `
          + `${counts.graves} graveyard rows, ${counts.owners} ownership rows), which this deployment never served${empty ? '; the schema holds no guild rows, so it can be dropped' : ''}`);
      }
      renameDest = storeId;
    }

    // S3: the drain, and an earlier run's staging folder aside.
    stage('draining');
    await this.fault('S3');
    await this.waitOwnerChannelWrite();
    await this.waitSharedWrites();
    const stuck = await drainGuildWrites();
    if (stuck.length > 0) {
      throw new Refusal(`${stuck.every(isGuildDataPath) ? 'Guild writes' : 'Writes'} of the web UI are still queued and could not be written: ${stuck.join(', ')}`);
    }
    await moveEarlierStaging(DATA_ROOT, ctx.superseded);
    if (from === 'file') {
      const aside = await moveCredentialsAside(ctx.superseded);
      if (aside) {
        console.log(`[Migration] Moved ${providerCredentialsPath()} to ${aside}: a JSON bot never reads that file, so a move to Postgres takes the payment provider keys from /data/.env and the container environment, not from it`);
      }
    }

    // S4: the read of the source, one guild or graveyard entry at a time; only keys, hashes and counts are kept.
    stage('reading');
    await this.fault('S4');
    let tally: Tally;
    let channel: OwnerChannelValue;
    const places = this.sharedPlaces();
    let providerKeys: number;
    let keyPlanNotes: string[] = [];
    let sourceKeys: KeyTimes = {};
    let keysUnread: string | null = null;
    if (from === 'file') {
      providerKeys = keysFromEnv().keys;
      tally = await tallySource(jsonReader(DATA_ROOT));
      await tallyShared(tally, places);
      channel = ownerChannelFromFile(path.join(DATA_ROOT, OWNER_CHANNEL_NAME));
      const read = readKeyFile(ownerMessagesFile());
      if (read.ok) sourceKeys = read.keys;
      else keysUnread = read.cause;
    } else {
      await main.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      ctx.mainTx = true;
      await main.query(`LOCK TABLE ${SOURCE_TABLES} IN SHARE MODE`);
      await refuseOtherSessions(main, jobId, ctx.sessions);
      const again = await readMetaStoreId(main, 'smdb_data');
      if (again !== ctx.j.sourceStoreId) throw new Refusal(`The database's store changed to ${again ?? 'none'} since the first check (${ctx.j.sourceStoreId})`);
      await refuseOtherVersion(main);
      tally = await tallySource(pgReader(main));
      await tallyShared(tally, main);
      channel = await ownerChannelRow(main);
      sourceKeys = await ownerKeyRows(main);
      const docRows = (await main.query('SELECT body FROM smdb_data.shared_docs WHERE key = $1', [credentialsKey()])).rows;
      const plan = planKeys(docRows.length === 0 ? null : Buffer.from(docRows[0].body).toString('utf8'));
      providerKeys = plan.held;
      keyPlanNotes = keyNotes(plan);
    }
    const counts = tally.counts;
    counts.providerKeys = providerKeys;
    const notes = channel.kind === 'unreadable'
      ? [`The owner messages channel setting could not be read (${channel.cause}), so it was not copied; owner messages go to the owner's DMs until it is set again with \`smdb api PUT /api/setup/owner-channel\``]
      : [];
    notes.push(...keyPlanNotes);
    if (keysUnread !== null) {
      notes.push(`The record of posted owner messages (/data/owner-messages.json) could not be read (${keysUnread}), so no key was copied from it; a message the Bot Manager repeats may be posted again once the main database moves to another machine`);
    }
    const copiedChannel: OwnerChannelValue = channel.kind === 'id' ? channel : { kind: 'none' };
    let copiedKeys = keptKeys(isoTimes(sourceKeys), Date.now());

    // S5: the copy, fed guild by guild.
    stage('copying', { counts, ...(to === 'postgres' ? { destination: address } : {}), leftOut: tally.leftOut, closedTails: tally.closedTails, ...(notes.length > 0 ? { notes } : {}) });
    for (const tail of tally.closedTails) {
      console.warn(`[Migration] The stream ${tail} did not end in a newline; it was copied with one added, so its last line stays a line of its own`);
    }
    await this.fault('S5');
    if (to === 'postgres') {
      await main.query('BEGIN');
      ctx.mainTx = true;
      await main.query(`SELECT pg_advisory_xact_lock(hashtext('smdb_data_bootstrap'))`);
      let renamedLineage: string[] = [];
      if (renameDest) {
        const sharedTables = await sharedTablesPresent(main) ? `, ${SHARED_TABLES}` : '';
        await main.query(`LOCK TABLE smdb_data.meta, smdb_data.guild_ownership, smdb_data.guild_data, smdb_data.guild_append, smdb_data.guild_data_graveyard${sharedTables} IN ACCESS EXCLUSIVE MODE`);
        const again = await readMetaStoreId(main, 'smdb_data');
        if (again !== renameDest) throw new Refusal(`The database's store changed from ${renameDest} to ${again ?? 'none'} since the first check; it was not renamed`);
        await refuseOtherSessions(main, jobId, ctx.sessions);
        const live = await liveShardClaims(main);
        if (live.length > 0) {
          const window = Math.max(...live.map(c => c.takeoverSeconds));
          const list = live.map(c => `shard ${c.shardId} held by ${c.name} (seen ${c.seenAgoS} s ago)`).join(', ');
          throw new Refusal(`Store ${renameDest} has shard claims of bot processes seen in the last ${window} s: ${list}; stop the bot on those machines (a clean stop releases its claims), then retry; it was not renamed`);
        }
        renamedLineage = await readMetaLineage(main, 'smdb_data');
        await main.query(`ALTER SCHEMA smdb_data RENAME TO smdb_superseded_${Date.now()}`);
      }
      await provisionStoreInTransaction(main);
      const lineage = [...new Set([...readStoreList(), ...renamedLineage, ...(marker?.storeId ? [marker.storeId] : [])])];
      await main.query(`INSERT INTO smdb_data.meta (key, value) VALUES ('store_lineage', $1)`, [JSON.stringify(lineage)]);
      if (copiedChannel.kind === 'id') await main.query(OWNER_CHANNEL_UPSERT, [JSON.stringify(copiedChannel.id)]);
      else await main.query(OWNER_CHANNEL_DELETE);
      await carryOwnerKeys(main, copiedKeys);
      const creds = loadCredentials();
      const shardCount = Number.parseInt(creds.FLEET_SHARD_COUNT ?? '', 10);
      await jsonReader(DATA_ROOT)(part => writePgItems(main, part));
      await writePgOwners(main, tally.guilds, this.opts.nodeId?.() ?? getNodeId(), Number.isSafeInteger(shardCount) && shardCount > 0 ? shardCount : 1);
      await eachShared(places, part => writePgShared(main, part, `migration/${jobId}`));
    } else {
      const staging = path.join(DATA_ROOT, `.migrate-${Date.now()}`);
      ctx.staging = staging;
      await fs.promises.mkdir(staging, { recursive: true });
      await pgReader(main)(part => stageSnapshot(part, staging));
      await eachShared(main, part => stageShared(staging, part));
      if (copiedChannel.kind === 'id') await writeSynced(path.join(staging, OWNER_CHANNEL_NAME), JSON.stringify({ channelId: copiedChannel.id }));
      await mustSync(syncFoldersUnder(staging));
    }

    // S6: the read-back of the destination.
    stage('verifying');
    await this.fault('S6');
    if (to === 'postgres') {
      const back = await readBackPg(main);
      compareHashes(tally.copied, back.hashes, 'The copy in the database');
      compareGraves(tally.graves, back.graves, 'The copy in the database');
      if (!sameSorted(back.owners, tally.guilds)) throw new Error('The copy in the database has other ownership rows than the guilds copied');
      if (!sameChannel(await ownerChannelRow(main), copiedChannel)) throw new Error('The owner messages channel in the copy differs from the source');
      compareShared(tally.shared, await readBackShared(main));
    } else {
      const back = await tallySource(jsonReader(ctx.staging!));
      compareHashes(tally.copied, back.copied, 'The staged copy');
      compareGraves(tally.graves, back.graves, 'The staged copy');
      await tallyShared(back, stagedPlaces(ctx.staging!));
      compareShared(tally.shared, back.shared);
      if (!sameChannel(ownerChannelFromFile(path.join(ctx.staging!, OWNER_CHANNEL_NAME)), copiedChannel)) throw new Error('The owner messages channel in the copy differs from the source');
    }

    // S7: the source read again.
    stage('rereading');
    await this.fault('S7');
    const channelAgainDiffers = (again: OwnerChannelValue) => {
      if (!sameChannel(again, channel) || (again.kind === 'unreadable' && channel.kind === 'unreadable' && again.cause !== channel.cause)) {
        throw new Error('The owner messages channel in the source read a second time differs from the source');
      }
    };
    if (from === 'file') {
      const again = await tallySource(jsonReader(DATA_ROOT));
      await tallyShared(again, places);
      const keysId = sharedId('doc', credentialsKey());
      if (tally.shared.get(keysId) !== again.shared.get(keysId)) throw new Error(KEYS_DIFFER());
      compareHashes(tally.all, again.all, 'The source read a second time');
      compareHashes(tally.shared, again.shared, 'The source read a second time');
      channelAgainDiffers(ownerChannelFromFile(path.join(DATA_ROOT, OWNER_CHANNEL_NAME)));
    } else {
      const second = await this.connect(pgUrl, app, 'job');
      try {
        await this.configure(second);
        await second.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const again = await tallySource(pgReader(second));
        await tallyShared(again, second);
        const channelAgain = await ownerChannelRow(second);
        await second.query('ROLLBACK');
        compareHashes(tally.all, again.all, 'The source read a second time');
        compareHashes(tally.shared, again.shared, 'The source read a second time');
        channelAgainDiffers(channelAgain);
      } finally {
        await closeSession(second, this.closeBound());
      }
    }

    // S8: the commit of a Postgres copy, or the placement of a JSON one.
    if (to === 'postgres') {
      const newId = await readMetaStoreId(main, 'smdb_data');
      if (!newId) throw new Error('The new store has no store id');
      addToStoreList(newId);
      record({ storeId: newId });
      await this.fault('before-commit');
      await refuseOtherSessions(main, jobId, ctx.sessions);
      const keysAgain = readKeyFile(ownerMessagesFile());
      if (keysUnread === null && keysAgain.ok) {
        const late = mergeEarlier(copiedKeys, keptKeys(isoTimes(keysAgain.keys), Date.now()));
        if (!sameKeys(late, copiedKeys)) {
          copiedKeys = late;
          await carryOwnerKeys(main, copiedKeys);
        }
      }
      stage('committing');
      await this.commit(ctx, 'commit-send');
    } else {
      stage('placing', { shadow: tally.shadowNotes });
      await this.fault('S8');
      await refuseOtherSessions(main, jobId, ctx.sessions);
      for (const unit of tally.shadowUnits) {
        const part = await readPgUnit(main, unit);
        for (const s of part.shadow) {
          const name = `${encodeURIComponent(s.module)}__${encodeURIComponent(s.filename)}`;
          const target = path.join(ctx.superseded, 'shadow', unitKey(s), name);
          if (fs.existsSync(target)) throw new Refusal(`${target} exists; nothing was moved`);
          await writeSynced(target, s.bytes);
        }
      }
      if (tally.shadowUnits.length > 0 && fs.existsSync(path.join(ctx.superseded, 'shadow'))) {
        await mustSync(syncFoldersUnder(path.join(ctx.superseded, 'shadow')));
        await mustSync(syncFolderChain(ctx.superseded));
      }
      const stagedDoc = path.join(ctx.staging!, ...credentialsKey().split('/'));
      const keys = planKeys((await lstatOrNull(stagedDoc)) ? (await readFileStrict(stagedDoc)).toString('utf8') : null);
      const keysChange = Object.keys(keys.changes).length > 0;
      if (!managed) {
        const refused = envSwitchRefusal(to, keysChange ? envKeysText(keys.text, keys.changes, keys.unread) : undefined);
        if (refused) throw new Refusal(refused);
      }
      await placeStaged(DATA_ROOT, ctx.staging!, ctx.superseded, async () => {
        const keysNote = await this.mergeOwnerKeys(copiedKeys, ctx.superseded);
        if (keysNote !== null) {
          notes.push(keysNote);
          record({ notes });
        }
        ctx.placingBegun = true;
      }, places);
      await this.fault('before-keys-env');
      if (keysChange) {
        const envPath = dataPath('.env');
        let kept: string | null = null;
        let raw: Buffer | null = null;
        let st: fs.Stats | null = null;
        try {
          raw = fs.readFileSync(envPath);
          st = fs.statSync(envPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
        }
        if (raw !== null && st !== null) {
          kept = path.join(ctx.superseded, '.env');
          if (fs.existsSync(kept)) throw new Refusal(`${kept} exists; nothing was moved`);
          atomicWriteFileSync(kept, raw, { mode: st.mode, uid: st.uid, gid: st.gid });
        }
        writeEnvKeys(keys.changes, keys.unread, kept);
        console.log(keysAppliedText(keys, kept));
      }
      await moveCredentialsAside(ctx.superseded);
      await this.fault('after-keys-env');

      // S9: the source retired.
      await this.fault('S9');
      await main.query(`LOCK TABLE ${SOURCE_TABLES} IN ACCESS EXCLUSIVE MODE`);
      await main.query(`ALTER SCHEMA smdb_data RENAME TO smdb_superseded_${Date.now()}`);
      stage('retire-source');
      await this.fault('before-retire-commit');
      await this.commit(ctx, 'retire-commit-send');
      await this.fault('after-retire-commit');
    }

    // S10: the switch.
    stage('switching');
    await this.fault('S10');
    this.switchMarker(ctx.j);

    // S11: the env of a bot without a manager.
    if (!managed) {
      stage('env');
      await this.fault('S11');
      this.switchEnv(to);
    }

    // S12.
    await this.fault('S12');
    resetDataBackendCache();
    try {
      writeJournal({ ...ctx.j, result: 'done', error: undefined, unconfirmed: undefined, finishedAt: Date.now(), envSwitched: !managed });
    } catch (error) {
      if (error instanceof FolderSyncError) console.error(`[Migration] Migration ${jobId} is done, but its journal can't be confirmed as saved: ${error.message}`);
      else console.error(`[Migration] Migration ${jobId} is done, but its journal's done could not be written: ${message(error)}`);
    }
    console.log(`[Migration] Migration ${jobId} (--to ${to}) is done: ${counts.documents} documents, ${counts.appendFiles} streams, ${counts.graveyardEntries} graveyard entries`
      + (counts.providerKeys > 0
        ? `; ${counts.providerKeys} payment provider ${counts.providerKeys === 1 ? 'key' : 'keys'} ${to === 'postgres' ? 'copied into the database' : `from the database applied to ${dataPath('.env')}`}`
        : '')
      + (Object.keys(copiedKeys).length > 0
        ? `; ${keysWord(Object.keys(copiedKeys).length)} ${to === 'postgres' ? 'copied into the database' : 'from the database merged into /data/owner-messages.json'}`
        : '')
      + (tally.leftOut.length > 0 ? `; left out: ${tally.leftOut.join(', ')}` : '')
      + (notes.length > 0 ? `; ${notes.join('; ')}` : ''));
  }

  /** Where this bot keeps the data of no guild as files: the root config, /data/global and the modules installed.json lists. */
  private sharedPlaces(): SharedPlaces {
    return {
      rootConfig: this.opts.rootConfigPath ?? mirrorPathOf(ROOT_CONFIG_KEY),
      global: dataPath('global'),
      modules: this.opts.sourceModulesDir ?? getSourceModulesDir(),
      listed: 'installed',
      credentials: 'env',
    };
  }

  /** S3 waits, at most 40 s, until no shared write of this process waits to be stored (NB6 decision 39). */
  private async waitSharedWrites(): Promise<void> {
    const until = Date.now() + (this.opts.sharedWaitMs ?? SHARED_WAIT_MS);
    while (!this.host.sharedWritesSettled()) {
      if (Date.now() >= until) throw new Refusal(SHARED_WAIT_TEXT);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }

  /**
   * A move to JSON merges the database's owner-message keys into this machine's record, in one synchronous step so no
   * write of the notify-owner route falls between its read and its write. An unreadable record goes to superseded first.
   */
  private async mergeOwnerKeys(keys: KeyTimes, superseded: string): Promise<string | null> {
    const file = ownerMessagesFile();
    const first = readKeyFile(file);
    let note: string | null = null;
    if (!first.ok) {
      const aside = path.join(superseded, path.basename(file));
      if (fs.existsSync(aside)) throw new Refusal(`${aside} exists; nothing was moved`);
      await fs.promises.mkdir(superseded, { recursive: true });
      await fs.promises.rename(file, aside);
      await mustSync(syncFolderChain(superseded));
      await mustSync(syncFolderChain(path.dirname(file)));
      note = `The record of posted owner messages (/data/owner-messages.json) could not be read (${first.cause}); it was moved to ${aside} and kept there, and the keys from the database were written in its place; keys recorded only in that file are no longer checked, so a repeat of one of them is posted again`;
    } else if (Object.keys(keys).length === 0) {
      return null;
    }
    const local = readKeyFile(file);
    if (!local.ok) throw new Error(`The record of posted owner messages (/data/owner-messages.json) could not be read (${local.cause})`);
    const merged = keptKeys(mergeEarlier(local.keys, keys), Date.now());
    atomicWriteFileSync(file, JSON.stringify({ keys: merged }, null, 2));
    const back = readKeyFile(file);
    if (!back.ok || !sameKeys(back.keys, merged)) throw new Error(OWNER_KEYS_DIFFER);
    return note;
  }

  /** S3 waits, at most 20 s, until no owner channel setting write is in flight (NB5 decision 16). */
  private async waitOwnerChannelWrite(): Promise<void> {
    const until = Date.now() + (this.opts.ownerChannelWaitMs ?? OWNER_CHANNEL_WAIT_MS);
    while (!this.host.ownerChannelWriteSettled()) {
      if (Date.now() >= until) throw new Refusal('An owner messages channel change is still being saved; run the migration once it ends');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
}

