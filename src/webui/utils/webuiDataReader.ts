// WebuiDataReader - READ-ONLY database access for the webui fork parent.
// The parent has no Working Set and must never write postgres or touch
// fencing; postgres-routed guild reads in the routes go through this reader.

import { Client as PgClient, Pool } from 'pg';
import type { PoolClient, QueryConfig } from 'pg';
import { guardPoolClients } from '../../bot/internalSetup/utils/pgClient';
import { loadCredentials, validateCredentials } from '../../utils/envLoader';
import { canonicalGuildKey } from '../../bot/internalSetup/utils/dataKeys';
import { HOLDER_CHECK_SQL, HOLDER_MAP_SQL } from '../../bot/internalSetup/utils/dataBackends/guildRequestSql';
import { addressListInUse, parseAddressList, pgConfig, showEntry, type ListEntry } from '../../utils/databaseAddress';
import { decideMain, mainTagOf, NO_TOKEN_STEP, probePass, READER_ERROR, recordRefusalText, type DecideOptions, type ProbeAnswer, type StoreReport } from '../../bot/internalSetup/utils/dataBackends/mainDatabase';
import { memoryTieFile, tieKeeper, TieKeeper } from '../../bot/internalSetup/utils/dataBackends/tieRecord';
import { MarkerUnreadable, readMarkerStoreId, recognitionRefusal } from '../../bot/internalSetup/utils/dataBackends/recognitionGuard';
import { moveCheckTexts } from '../../bot/internalSetup/utils/dataBackends/postgresBackend';
import { missingSteps, parseVersionRow, schemaSpec } from '../../bot/internalSetup/utils/dataBackends/schemaSteps';
import { NO_STORE_MADE, namesSchemaVersion, noStepRefusal, noStoreRefusal, noStoreStep, readFoundList, tooNewRefusal, type FoundList } from '../../bot/internalSetup/utils/dataBackends/storeShape';
import { machineList, readNewestNotice, type NoticeRead } from '../../utils/ownerMessages';

const READER_MAX = 2;
const QUERY_BOUND_MS = 5000;
const OWN_CHOICE_EVERY_MS = 10_000;
/** One notice read of chooseNow(): up to four requests of 10 s on the first Discord read of the process. */
const OWN_READ_BUDGET_MS = 40_000;

export const STARTING_REFUSAL = 'the bot process is starting; try again once it has started';
export const CHOOSING_REFUSAL = 'choosing the main database';

/**
 * NB5 decision 17: the entry the web UI's pools use, with `held` while the bot process confirms it, or a refusal. `tag`
 * is the entry's main tag (NB6 C23): the report's, or the own choice's; null when the report carries none.
 */
export type WebuiResolution = { entry: string; tag: string | null; held?: { reason: string } } | { refusal: string };

/**
 * Decision 17's case: no bot process (or a maintenance boot, which reports no store) takes the web UI's own choice; a
 * bot process in a normal boot is starting until its first data:store, then its report is the answer.
 */
export type WebuiChildCase =
  | { kind: 'none' }
  | { kind: 'maintenance' }
  | { kind: 'starting' }
  | { kind: 'reported'; report: StoreReport };

let childCase: WebuiChildCase = { kind: 'none' };
let reportCount = 0;

/** A data:store message of the bot process; null when no bot process runs (child exit, a stop that gave up). */
export function setWebuiDataStoreUrl(report: StoreReport | null): void {
  reportCount += 1;
  forgetOwnChoice();
  if (report === null) {
    childCase = { kind: 'none' };
    return;
  }
  const url = typeof report.url === 'string' && report.url.trim() ? report.url.trim() : null;
  childCase = {
    kind: 'reported',
    report: {
      url,
      ...(url === null ? { choosing: true as const } : {}),
      ...(url !== null && report.held === true ? { held: true as const } : {}),
      ...(typeof report.reason === 'string' ? { reason: report.reason } : {}),
      ...(url !== null && typeof report.tag === 'string' ? { tag: report.tag } : {}),
    },
  };
}

/** A change of decision 17's case that is no data:store message: a child started, ended, or booted in maintenance. */
export function noteWebuiChild(event: 'started' | 'gone' | 'maintenance-boot'): void {
  reportCount += 1;
  forgetOwnChoice();
  childCase = event === 'started' ? { kind: 'starting' } : event === 'gone' ? { kind: 'none' } : { kind: 'maintenance' };
}

/** Rises at every change of the report or of the case, so a caller can tell whether either changed between two moments. */
export function webuiReportCount(): number {
  return reportCount;
}

export function webuiChildCase(): WebuiChildCase {
  return childCase;
}

export interface WebuiChoiceDeps {
  entries(): ListEntry[];
  probe(entries: ListEntry[]): Promise<ProbeAnswer[]>;
  readNotice(own: boolean): Promise<NoticeRead>;
  markerStoreId(): string | null;
  noticeCheckOff(): boolean;
  /** Every pass goes through it, so a tie (NB103) or a newer main (NB130) that it finds is recorded. */
  keeper: TieKeeper;
}

const realChoiceDeps: WebuiChoiceDeps = {
  entries: () => parseAddressList(addressListInUse()),
  probe: entries => probePass(entries, { session: config => new PgClient(config) }),
  readNotice: own => (own ? readNewestNotice({ own: true, budgetMs: OWN_READ_BUDGET_MS }) : readNewestNotice()),
  markerStoreId: () => readMarkerStoreId(),
  noticeCheckOff: () => (loadCredentials().DATA_NOTICE_CHECK || '').trim().toLowerCase() === 'off',
  keeper: tieKeeper(),
};
let choiceDeps: WebuiChoiceDeps = realChoiceDeps;

/** Tests give a fake prober and notice read, whose ties stay in memory; null restores the real ones. */
export function _setWebuiChoiceDeps(over: Partial<WebuiChoiceDeps> | null): void {
  choiceDeps = over ? { ...realChoiceDeps, ...(over.probe ? { keeper: new TieKeeper(memoryTieFile()) } : {}), ...over } : realChoiceDeps;
}

/** A marker that can't be read: no choice is made on a guess at the store this machine records. */
export function unknownStoreWords(error: unknown): string {
  const why = error instanceof MarkerUnreadable ? error.why : error instanceof Error ? error.message : String(error);
  return `${why}, so the bot can't confirm which store this machine records`;
}

/** The deps of the verify pass of switch-notice, which takes the same list and prober. */
export function webuiChoiceDeps(): WebuiChoiceDeps {
  return choiceDeps;
}

let ownLast: WebuiResolution | null = null;
let ownRunning: Promise<void> | null = null;
let ownStartedAt = -Infinity;
let ownSeq = 0;

/** Decision 17: a change of case drops the own choice's result, so no read is answered from before it. */
function forgetOwnChoice(): void {
  ownLast = null;
  ownRunning = null;
  ownStartedAt = -Infinity;
  ownSeq += 1;
}

export function _resetWebuiChoice(): void {
  forgetOwnChoice();
}

/** Why the bot process that runs refused this database; null when it did not, or uses another one. */
function botRefusal(entry: string): string | null {
  const report = childCase.kind === 'reported' ? childCase.report : null;
  return report !== null && report.url === entry && !report.held ? report.reason ?? null : null;
}

/** Why this code can't use the database of this entry, whose schema_version row holds this text; null when it can, or with no row. */
export function versionRefusal(raw: string | null | undefined, entry: string): string | null {
  if (raw === null || raw === undefined) return null;
  const row = parseVersionRow(raw);
  if (!row) return moveCheckTexts.version(raw);
  const own = schemaSpec().version;
  if (row.v > own) return row.reads > own ? tooNewRefusal(row.v, row.reads).reason : null;
  if (row.v === own) return null;
  if (!missingSteps(row.v)) return noStepRefusal(row.v).reason;
  const refused = botRefusal(entry);
  if (refused === null) return `the database holds schema version ${row.v}, and this version of the bot changes it to ${own} at its next start in Running`;
  return namesSchemaVersion(refused) ? refused : `the database holds schema version ${row.v}, and the bot refused it: ${refused}`;
}

/** One choice by decision 4's pass, decision 8's notice read and decideMain with the marker's store id. */
async function choose(ownRead: boolean): Promise<WebuiResolution> {
  const deps = choiceDeps;
  const { answers, after, seen } = await deps.keeper.pass(() => deps.probe(deps.entries()));
  let markerStoreId: string | null;
  try {
    markerStoreId = deps.markerStoreId();
  } catch (error) {
    return { refusal: unknownStoreWords(error) };
  }
  // A bot process that reports a database has decided under the records itself, and reportCheck refuses every other entry.
  const own = childCase.kind === 'none' || childCase.kind === 'maintenance';
  const options: DecideOptions = { markerStoreId, noticeCheckOff: deps.noticeCheckOff(), caller: 'webui', ...(own ? { ties: after, seen } : {}) };
  let decision = decideMain(answers, undefined, options);
  if (decision.outcome === 'needs-notice') decision = decideMain(answers, await deps.readNotice(ownRead), options);
  if (decision.outcome === 'chosen') {
    const refusal = versionRefusal(decision.chosen.schemaVersion, decision.chosen.entry);
    return refusal === null ? { entry: decision.chosen.entry, tag: mainTagOf(decision.generation, decision.machine) } : { refusal };
  }
  if (decision.outcome === 'needs-notice') return { refusal: CHOOSING_REFUSAL };
  return { refusal: decision.reason };
}

// The choice's last result is kept until the next one ends, so it can be older than a save of the token.
const TOKEN_WAS_NOT_SET = 'DISCORD_TOKEN was not set at the last check of the main database';

const missingValues = (): string[] => validateCredentials(loadCredentials({ quiet: true })).missing;

const startStep = (missing: string[]): string => (missing.length === 0 ? 'start the bot'
  : `set ${machineList(missing)} in the env editor of the bot manager (or /data/.env on a bot without a manager), then start the bot`);

const sentence = (step: string): string => `${step[0].toUpperCase()}${step.slice(1)}.`;

function ownChoice(): WebuiResolution {
  if (!ownRunning && Date.now() - ownStartedAt >= OWN_CHOICE_EVERY_MS) {
    ownStartedAt = Date.now();
    const seq = ownSeq;
    const run = choose(false)
      .then(answer => { if (seq === ownSeq) ownLast = answer; })
      .catch(error => { if (seq === ownSeq) ownLast = { refusal: error instanceof Error ? error.message : String(error) }; })
      .finally(() => { if (ownRunning === run) ownRunning = null; });
    ownRunning = run;
  }
  if (ownLast && 'refusal' in ownLast && ownLast.refusal.includes(NO_TOKEN_STEP)) {
    const missing = missingValues();
    if (!missing.includes('DISCORD_TOKEN')) return { refusal: `${TOKEN_WAS_NOT_SET}; ${startStep(missing)}` };
  }
  return ownLast ?? { refusal: CHOOSING_REFUSAL };
}

/** The own choice's last result as it stands, without starting one: the PUT's first check reads it. */
export function ownChoiceLast(): WebuiResolution {
  return ownLast ?? { refusal: CHOOSING_REFUSAL };
}

/** Decision 17: the database the web UI's pools use, by the case that holds at the moment of the call. No fallback. */
export function resolveWebuiDatabase(): WebuiResolution {
  const current = childCase;
  if (current.kind === 'starting') return { refusal: STARTING_REFUSAL };
  if (current.kind === 'reported') {
    const report = current.report;
    if (report.url === null) return { refusal: report.reason ?? CHOOSING_REFUSAL };
    const tag = report.tag ?? null;
    return report.held ? { entry: report.url, tag, held: { reason: report.reason ?? '' } } : { entry: report.url, tag };
  }
  return ownChoice();
}

/**
 * A choice of its own, started now whatever case holds and never joining one already running, answered with the
 * report count read when it started (decision 23's PUT). Its result becomes the own choice's last result.
 */
export async function chooseNow(): Promise<{ resolution: WebuiResolution; countAtStart: number }> {
  const countAtStart = reportCount;
  const seq = ownSeq;
  let resolution: WebuiResolution;
  try {
    resolution = await choose(true);
  } catch (error) {
    resolution = { refusal: error instanceof Error ? error.message : String(error) };
  }
  if (seq === ownSeq) {
    ownLast = resolution;
    ownStartedAt = Date.now();
  }
  return { resolution, countAtStart };
}

export const REPORT_CHANGED_REFUSAL = 'the bot process reported a change of its database during the check';

/** A write check's refusal: NB5's reason, and `held` for the bot process's held report (its confirming words). */
export type WebuiCheckRefusal = { refusal: string; held: boolean };

/** The bot process's report as every write check reads it: a refusal, or null when it lets the entry through. */
function reportCheck(entry: string | null): WebuiCheckRefusal | null {
  const current = childCase;
  if (current.kind === 'starting') return { refusal: STARTING_REFUSAL, held: false };
  if (current.kind !== 'reported') return null;
  const report = current.report;
  if (report.url === null) return { refusal: report.reason ?? CHOOSING_REFUSAL, held: false };
  if (report.held) return { refusal: report.reason ?? '', held: true };
  if (entry !== null && report.url !== entry) {
    return { refusal: `a check of the databases made now picks ${showEntry(entry)}, while the bot process uses ${showEntry(report.url)}`, held: false };
  }
  return null;
}

/** NB6 D7's first write check: the report, and the own choice with no bot process or in a maintenance boot. */
export function webuiFirstCheck(): WebuiCheckRefusal | null {
  const report = reportCheck(null);
  if (report) return report;
  const current = childCase;
  if (current.kind === 'none' || current.kind === 'maintenance') {
    const own = resolveWebuiDatabase();
    if ('refusal' in own) return { refusal: own.refusal, held: false };
  }
  return null;
}

/** D7's second write check, once chooseNow() answered: the choice, the report on the chosen entry, the report count. */
export function webuiSecondCheck(resolution: WebuiResolution, countAtStart: number): { entry: string; tag: string | null } | WebuiCheckRefusal {
  if ('refusal' in resolution) return { refusal: resolution.refusal, held: false };
  const report = reportCheck(resolution.entry);
  if (report) return report;
  if (reportCount !== countAtStart) return { refusal: REPORT_CHANGED_REFUSAL, held: false };
  const current = childCase;
  return { entry: resolution.entry, tag: current.kind === 'reported' ? current.report.tag ?? null : resolution.tag };
}

/** D7's check right before COMMIT is sent, synchronous: the report on the entry and the report count. */
export function webuiCommitCheck(entry: string, countAtStart: number): WebuiCheckRefusal | null {
  const report = reportCheck(entry);
  if (report) return report;
  if (reportCount !== countAtStart) return { refusal: REPORT_CHANGED_REFUSAL, held: false };
  return null;
}

/** The entry a web UI shared transaction opens its session on: the first check, a fresh choice, the second check. */
export async function webuiWriteTarget(): Promise<{ entry: string; tag: string | null; countAtStart: number } | WebuiCheckRefusal> {
  const first = webuiFirstCheck();
  if (first) return first;
  const { resolution, countAtStart } = await chooseNow();
  const second = webuiSecondCheck(resolution, countAtStart);
  return 'refusal' in second ? second : { ...second, countAtStart };
}

/** The reason a resolution refused, carried by the reader's `data backend unreachable` error; null for another error. */
export function unreachableReason(error: unknown): string | null {
  if (!(error instanceof Error) || !error.message.startsWith(`${READER_ERROR} (`)) return null;
  return error.message.slice(READER_ERROR.length + 2, -1);
}

/**
 * The answer to a read or a save whose cause is a choice that waits for a token: no retry gets past it, so it ends with
 * every value a start needs and the start. Null for any other cause.
 */
export function noTokenText(cause: string, what: string, nothing: string): string | null {
  const end = cause.indexOf(NO_TOKEN_STEP);
  if (end < 0 && !cause.includes(TOKEN_WAS_NOT_SET)) return null;
  const missing = missingValues();
  const why = end >= 0 && missing.includes('DISCORD_TOKEN') ? cause.slice(cause.startsWith(`${READER_ERROR} (`) ? READER_ERROR.length + 2 : 0, end)
    : TOKEN_WAS_NOT_SET;
  return `Can't read ${what} from the database (${why}); ${nothing}. ${sentence(startStep(missing))}`;
}

const NEVER_STARTED = 'the bot has not set up its database yet: it does that at its first start';

/** A read of a database that holds no store at all: its message says why and ends with the way out. */
export class NoStoreRead extends Error {}

const missingTable = (error: unknown): boolean => ['42P01', '3F000'].includes((error as { code?: unknown } | null | undefined)?.code as string);

/** A read that met no such table, whether or not the database holds a store. */
export const readMetNoTable = (error: unknown): boolean => error instanceof NoStoreRead || missingTable(error);

const unanswered = (error: unknown): boolean => typeof (error as { code?: unknown } | null | undefined)?.code !== 'string';

/** Why a database without the read's table holds no store; null when it holds relations, a bot process reported it or the files don't settle it. */
function noStoreRead(found: FoundList): NoStoreRead | null {
  // A bot process that reported this database may have made or served the store it lacks now.
  if (childCase.kind === 'reported' || found.relations.length > 0 || recognitionRefusal() !== null) return null;
  const recorded = choiceDeps.markerStoreId();
  if (recorded) return new NoStoreRead(`${noStoreRefusal(recorded, found).reason}; ${noStoreStep(recorded)}`);
  // A bot process that runs has started, so the missing tables have another cause.
  if (childCase.kind !== 'none') return null;
  return new NoStoreRead(`${NEVER_STARTED}; ${startStep(missingValues())}`);
}

/** The error of a failed read: a missing table asks what the database holds, and that query's own failure keeps the first error. */
async function readError(error: unknown, send: (text: string) => Promise<unknown>): Promise<unknown> {
  if (!missingTable(error)) return error;
  try {
    return noStoreRead(await readFoundList({ query: send })) ?? error;
  } catch {
    return error;
  }
}

/** The answer to a read or a save whose cause is a NoStoreRead's message; null for any other cause. */
function noStoreText(cause: string, what: string, nothing: string): string | null {
  if (cause.startsWith(`${NEVER_STARTED}; `)) {
    return `Can't read ${what} from the database (${NEVER_STARTED}); ${nothing}. ${sentence(startStep(missingValues()))}`;
  }
  const end = cause.indexOf(`${NO_STORE_MADE}; point DATA_BACKEND_URL`);
  if (end < 0) return null;
  const cut = end + NO_STORE_MADE.length;
  return `Can't read ${what} from the database (${cause.slice(0, cut)}); ${nothing}. ${sentence(cause.slice(cut + 2))}`;
}

/** Whether the cause is the version of the database: one of versionRefusal's texts, or the bot process's work on it. */
export const refusedByVersion = namesSchemaVersion;

/** The answer to a read or a save that the database's version refuses or a change of it holds back; null for any other cause. */
function versionText(cause: string, what: string, nothing: string): string | null {
  if (!refusedByVersion(cause)) return null;
  const why = (cause.startsWith(`${READER_ERROR} (`) ? cause.slice(READER_ERROR.length + 2, -1) : cause).replace(/; nothing was changed$/, '').replace(/^it /, 'the bot ');
  return `Can't read ${what} from the database; ${nothing}. ${why[0].toUpperCase()}${why.slice(1)}.`;
}

/** The answer to a read or a save whose cause no retry gets past, ending with the reason or the way out; null for any other cause. */
export function noRetryText(cause: string, what: string, nothing: string): string | null {
  // A NoStoreRead's step can hold the token's step, so it is asked first.
  return noStoreText(cause, what, nothing) ?? noTokenText(cause, what, nothing) ?? recordRefusalText(cause, what, nothing) ?? versionText(cause, what, nothing);
}

/** The 503 of a route whose read found no database to use, or no store in it. */
export function unreachableText(error: unknown, what: string): string {
  return noRetryText(error instanceof Error ? error.message : String(error), what, 'nothing was changed') ?? 'Data backend unreachable; retry shortly';
}

/** Waits for a pooled connection at most boundMs; one handed out later goes back to the pool. */
export async function connectWithin(pool: Pool, boundMs: number, poolWords: string, max: number): Promise<PoolClient> {
  const pending = pool.connect();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const busy = pool.totalCount >= max && pool.idleCount === 0;
      const seconds = Math.round(boundMs / 100) / 10;
      reject(new Error(busy
        ? `every connection of ${poolWords} was in use for ${seconds} s`
        : `the database did not take a connection within ${seconds} s`));
    }, Math.max(0, boundMs));
  });
  try {
    return await Promise.race([pending, timeout]);
  } catch (error) {
    void pending.then(client => client.release(), () => undefined);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export class WebuiDataReader {
  private pool: Pool | null = null;
  private poolUrl: string | null = null;

  private getPool(): Pool {
    const resolved = resolveWebuiDatabase();
    const url = 'entry' in resolved ? resolved.entry : null;
    if (this.pool && this.poolUrl !== url) {
      void this.pool.end().catch(() => {});
      this.pool = null;
    }
    if (url === null) throw new Error(`${READER_ERROR} (${(resolved as { refusal: string }).refusal})`);
    if (!this.pool) {
      this.poolUrl = url;
      this.pool = new Pool({
        max: READER_MAX,
        connectionTimeoutMillis: 5000,
        idleTimeoutMillis: 30000,
        // Two hung reads would otherwise hold both clients for good: pool.query destroys a client its timeout ended.
        query_timeout: 10000,
        keepAlive: true,
        // A data migration leaves this reader's sessions out of its count of other sessions: they only read.
        application_name: 'smdb-webui-reader',
        ...pgConfig(url),
      });
      // An idle client error would otherwise crash the parent process.
      this.pool.on('error', () => {});
      guardPoolClients(this.pool, 'the web UI reader');
    }
    return this.pool;
  }

  /**
   * One statement under its own client bound, its hand-out bounded too: an error keeps its SQLSTATE, and a client
   * whose query got no answer is destroyed. askStore false keeps the error of a missing table as it is.
   */
  private async boundedQuery(text: string, params: unknown[], boundMs: number, askStore = true): Promise<{ rows: any[]; url: string }> {
    const pool = this.getPool();
    const url = this.poolUrl!;
    const started = Date.now();
    const client = await connectWithin(pool, Math.min(QUERY_BOUND_MS, boundMs), "the web UI's reader pool", READER_MAX);
    const left = () => Math.max(1, Math.min(QUERY_BOUND_MS, boundMs - (Date.now() - started)));
    let destroy = false;
    try {
      const result = await client.query({ text, values: params, query_timeout: left() } as QueryConfig);
      return { rows: result.rows, url };
    } catch (error) {
      destroy = unanswered(error);
      if (!askStore) throw error;
      throw await readError(error, catalog => client.query({ text: catalog, query_timeout: left() } as QueryConfig)
        .catch(failure => { destroy = unanswered(failure); throw failure; }));
    } finally {
      client.release(destroy ? true : undefined);
    }
  }

  /**
   * NB6: one read of the shared tables under its own client bound (10 s: the reconcile's, the journal's and C21's
   * reads); an error keeps its SQLSTATE, and a client whose query got no answer is destroyed.
   */
  async sharedSelect(text: string, values: unknown[], boundMs: number): Promise<{ rows: any[] }> {
    const pool = this.getPool();
    const started = Date.now();
    const client = await connectWithin(pool, Math.min(QUERY_BOUND_MS, boundMs), "the web UI's reader pool", READER_MAX);
    const left = () => Math.max(1, boundMs - (Date.now() - started));
    let destroy = false;
    try {
      const result = await client.query({ text, values, query_timeout: left() } as QueryConfig);
      return { rows: result.rows };
    } catch (error) {
      destroy = unanswered(error);
      throw await readError(error, catalog => client.query({ text: catalog, query_timeout: left() } as QueryConfig)
        .catch(failure => { destroy = unanswered(failure); throw failure; }));
    } finally {
      client.release(destroy ? true : undefined);
    }
  }

  /**
   * NB7 decision 4: the shard of a guild and the claim row serving it, read-only (claimStore.ts holderStateOf judges it),
   * with the database URL the pool that read it was built on.
   */
  async holderOf(guildId: string, boundMs = QUERY_BOUND_MS): Promise<{ rows: any[]; url: string }> {
    return this.boundedQuery(HOLDER_CHECK_SQL, [guildId], boundMs);
  }

  /** NB15 decision 14: every shard of the stored count with its claim row, for the member's server list. */
  async holderMap(boundMs = QUERY_BOUND_MS): Promise<{ rows: any[]; url: string }> {
    return this.boundedQuery(HOLDER_MAP_SQL, [], boundMs);
  }

  /** NB5 decision 23: the owner_channel row's value, null for no row (or no meta table yet). */
  async ownerChannelRow(boundMs = QUERY_BOUND_MS): Promise<unknown | null> {
    try {
      const { rows } = await this.boundedQuery(`SELECT value FROM smdb_data.meta WHERE key = 'owner_channel'`, [], boundMs, false);
      return rows.length > 0 ? rows[0].value : null;
    } catch (error) {
      if (missingTable(error)) return null;
      throw error;
    }
  }

  private async query(text: string, params: any[]): Promise<any[]> {
    let pool: Pool | undefined;
    try {
      pool = this.getPool();
      const result = await pool.query(text, params);
      return result.rows;
    } catch (error) {
      const failure = await readError(error, catalog => pool!.query(catalog));
      if (isDataBackendUnreachable(failure)) throw failure;
      throw new Error(READER_ERROR);
    }
  }

  async listGuilds(): Promise<string[]> {
    const rows = await this.query(
      `SELECT guild_id FROM smdb_data.guild_data
       UNION
       SELECT guild_id FROM smdb_data.guild_append`,
      []
    );
    return rows.map(row => row.guild_id);
  }

  async listFiles(guildId: string, category?: string): Promise<string[]> {
    // Mirrors fileBackend.listGuildDataFiles: non-recursive, .json files only.
    const rows = category === undefined
      ? await this.query(
          `SELECT filename FROM smdb_data.guild_data
           WHERE guild_id = $1 AND module = '' AND filename NOT LIKE '%/%' AND filename LIKE '%.json'
           UNION
           SELECT filename FROM smdb_data.guild_append
           WHERE guild_id = $1 AND module = '' AND filename NOT LIKE '%/%' AND filename LIKE '%.json'`,
          [guildId]
        )
      : await this.query(
          `SELECT filename FROM smdb_data.guild_data
           WHERE guild_id = $1 AND module = $2 AND filename LIKE '%.json'
           UNION
           SELECT filename FROM smdb_data.guild_append
           WHERE guild_id = $1 AND module = $2 AND filename LIKE '%.json'`,
          [guildId, category]
        );
    return rows.map(row => row.filename);
  }

  async listModules(guildId: string): Promise<string[]> {
    const rows = await this.query(
      `SELECT module FROM smdb_data.guild_data
       WHERE guild_id = $1 AND module <> ''
       UNION
       SELECT module FROM smdb_data.guild_append
       WHERE guild_id = $1 AND module <> ''`,
      [guildId]
    );
    return rows.map(row => row.module);
  }

  /** Whether a document is stored under the key (the guild_data row the editor opens); appended lines alone are none. */
  async hasDoc(guildId: string, module: string, filename: string): Promise<boolean> {
    const rows = await this.query(
      `SELECT EXISTS (SELECT 1 FROM smdb_data.guild_data
                      WHERE guild_id = $1 AND module = $2 AND filename = $3) AS present`,
      [guildId, module, filename]
    );
    return rows[0]?.present === true;
  }

  async listGraveyard(): Promise<Array<{ guildId: string; retiredAt: number; reason: string; rows: number }>> {
    const rows = await this.query(
      `SELECT guild_id, retired_at, reason, COUNT(*)::int AS row_count
       FROM smdb_data.guild_data_graveyard
       GROUP BY guild_id, retired_at, reason
       ORDER BY retired_at DESC`,
      []
    );
    return rows.map(row => ({
      guildId: row.guild_id,
      retiredAt: Number(row.retired_at),
      reason: row.reason,
      rows: Number(row.row_count)
    }));
  }

  /** One guild's batches, newest first, through the primary key's prefix; an error keeps its SQLSTATE. */
  async listGuildGraveyard(guildId: string, boundMs = QUERY_BOUND_MS): Promise<Array<{ guildId: string; retiredAt: number; reason: string; rows: number }>> {
    const { rows } = await this.boundedQuery(
      `SELECT guild_id, retired_at, reason, COUNT(*)::int AS row_count
       FROM smdb_data.guild_data_graveyard
       WHERE guild_id = $1
       GROUP BY guild_id, retired_at, reason
       ORDER BY retired_at DESC`,
      [guildId],
      boundMs
    );
    return rows.map(row => ({
      guildId: row.guild_id,
      retiredAt: Number(row.retired_at),
      reason: row.reason,
      rows: Number(row.row_count)
    }));
  }

  /**
   * A guild document as the bot's own read gives it (NB7 decision 10): the guild_data row under the canonical key; a
   * key that holds only appended lines reads as absent. An error keeps its SQLSTATE.
   */
  async readDoc(guildId: string, module: string, filename: string, boundMs = QUERY_BOUND_MS): Promise<string | null> {
    const key = canonicalGuildKey(module, filename);
    const { rows } = await this.boundedQuery(
      `SELECT doc FROM smdb_data.guild_data
       WHERE guild_id = $1 AND module = $2 AND filename = $3`,
      [guildId, key.module, key.filename],
      boundMs
    );
    return rows.length > 0 ? rows[0].doc : null;
  }
}

/** A read that found no database to use, or no store in it. */
export function isDataBackendUnreachable(error: unknown): boolean {
  return error instanceof NoStoreRead || error instanceof Error && (error.message === READER_ERROR || error.message.startsWith(`${READER_ERROR} (`));
}

let instance: WebuiDataReader | null = null;

export function getWebuiDataReader(): WebuiDataReader {
  if (!instance) {
    instance = new WebuiDataReader();
  }
  return instance;
}
