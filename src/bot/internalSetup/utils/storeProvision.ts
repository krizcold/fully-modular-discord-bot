import {
  ANSWER_BOUND_MS, CARRY_TRIES, carryWaitMs, changeByHand, commitMayHaveLanded, describeFailure, inspectStore, lastingCause, moveCheckTexts,
  olderStoreRefusal, ownershipRefusal, provisionStoreInTransaction, readStore, takeBootstrapLock, triesFailedCause, type PersonsBackup, type Sender,
  type StoreVerdict,
} from './dataBackends/postgresBackend';
import { decideMain, probePass, type DecideOptions } from './dataBackends/mainDatabase';
import { guardRefusal, readDataFacts } from './dataBackends/recognitionGuard';
import { parseVersionRow, schemaSpec } from './dataBackends/schemaSteps';
import { backupFirstText, commandRefusal, databaseNotes, stepRefusal, tooNewRefusal, tryFailedText, type Refusal } from './dataBackends/storeShape';
import { tieKeeper } from './dataBackends/tieRecord';
import { addressListText, closeSession, COMMIT_BOUND_MS, destroySession, isAddressList, openJobSession, within, type PgSession } from './dataMigration';
import { shortLivedClient } from './pgClient';
import { getNodeId } from '../fleet/nodeIdentity';
import { parseAddressList, pgConfig, pgConfigCause, showEntry } from '../../../utils/databaseAddress';
import { loadCredentials, resolveDataBackend } from '../../../utils/envLoader';
import { readNewestNotice } from '../../../utils/ownerMessages';

export type StoreProvisionOutcome =
  | { state: 'created'; storeId: string; version: number }
  | { state: 'refused' | 'failed' | 'unconfirmed'; line: string };

const NOTHING = 'nothing was created';

/** Why the bot's own boot check would refuse the store just made; null when it matches. */
function checkRefusal(verdict: StoreVerdict): string | null {
  if (verdict.kind === 'matches') return null;
  if (verdict.kind === 'refused') return verdict.refusal.reason;
  if (verdict.kind === 'version') return `its schema_version reads ${verdict.found}`;
  if (verdict.kind === 'older') return `it holds schema version ${verdict.v}`;
  return 'the schema it made holds no relation';
}

/**
 * `smdb data provision`: an empty store of the current layout in the database `url` names, in one transaction under
 * the bootstrap lock, checked as the bot's boot checks a store before the COMMIT. A database that already holds the
 * schema smdb_data is refused and left as it was.
 */
export async function provisionEmptyStore(url: string, opts: { commitBoundMs?: number } = {}): Promise<StoreProvisionOutcome> {
  const refused = (why: string): StoreProvisionOutcome => ({ state: 'refused', line: `data provision refused: ${why}; ${NOTHING}` });
  const raw = url.trim();
  if (raw === '') return refused('DATA_BACKEND_URL is not set');
  if (isAddressList(raw)) return refused(addressListText(raw, 'a provision'));
  try {
    pgConfig(raw);
  } catch (error) {
    const cause = pgConfigCause(raw, error);
    return refused(cause.startsWith('it ') ? `DATA_BACKEND_URL ${cause.slice(3)}` : `DATA_BACKEND_URL cannot be used: ${cause}`);
  }
  const shown = showEntry(raw);
  let session: PgSession;
  try {
    session = await openJobSession(raw, 'smdb-provision', 'job');
  } catch (error) {
    return refused(`the database ${shown} could not be opened (${describeFailure(error).detail})`);
  }
  const unconfirmed = (why: string): StoreProvisionOutcome => ({
    state: 'unconfirmed',
    line: `can't confirm whether data provision created a store at ${shown}: ${why}; check whether the schema smdb_data exists there`,
  });
  let committing = false;
  let destroyed = false;
  try {
    await session.query('BEGIN');
    await session.query(`SELECT pg_advisory_xact_lock(hashtext('smdb_data_bootstrap'))`);
    const held = await session.query(`SELECT 1 FROM pg_namespace WHERE nspname = 'smdb_data'`);
    if (held.rows.length > 0) {
      await session.query('ROLLBACK').catch(() => undefined);
      return refused(`the database ${shown} already holds the schema smdb_data`);
    }
    const storeId = await provisionStoreInTransaction(session);
    const refusal = checkRefusal(await inspectStore(session as unknown as Parameters<typeof inspectStore>[0]));
    if (refusal !== null) {
      await session.query('ROLLBACK').catch(() => undefined);
      return refused(`the database ${shown} can't hold this bot's store: ${refusal}`);
    }
    committing = true;
    const bound = opts.commitBoundMs ?? COMMIT_BOUND_MS;
    const answered = await within(session.query('COMMIT'), bound);
    if (!answered) {
      destroySession(session);
      destroyed = true;
      return unconfirmed(`the COMMIT got no answer within ${bound / 1000} s`);
    }
    if (answered.value.command === 'ROLLBACK') {
      return { state: 'failed', line: `data provision failed at ${shown}: the database rolled the transaction back at its COMMIT; ${NOTHING}` };
    }
    return { state: 'created', storeId, version: schemaSpec().version };
  } catch (error) {
    const detail = describeFailure(error).detail;
    if (committing && commitMayHaveLanded(error)) return unconfirmed(`the COMMIT got no clear answer (${detail})`);
    if (!committing) await session.query('ROLLBACK').catch(() => undefined);
    return { state: 'failed', line: `data provision failed at ${shown}: ${detail}; ${NOTHING}` };
  } finally {
    if (!destroyed) await closeSession(session);
  }
}

/** lines: what a refusal only counts, or what the choice of the database found. */
export type SchemaChangeOutcome =
  | { state: 'changed' | 'unchanged'; from: number; to: number; line: string }
  | { state: 'refused' | 'unconfirmed'; line: string; lines?: string[] };

const UNCHANGED = 'nothing was changed';
const pause = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms); });
const refused = (why: string, lines?: string[]): SchemaChangeOutcome => ({ state: 'refused', line: `${why}; ${UNCHANGED}`, lines });
const refusedAs = (refusal: Refusal): SchemaChangeOutcome => ({ state: 'refused', ...commandRefusal(refusal) });

/** The database of DATA_BACKEND_URL that a start of the bot would choose, or why there is none. */
async function mainOfList(list: string, recorded: string | null, noticeCheckOff: boolean): Promise<{ entry: string; address: string } | SchemaChangeOutcome> {
  const { answers, after, seen } = await tieKeeper().pass(() => probePass(parseAddressList(list), { session: config => shortLivedClient(config) }));
  const options: DecideOptions = { markerStoreId: recorded, noticeCheckOff, follow: true, ties: after, seen };
  let decision = decideMain(answers, undefined, options);
  if (decision.outcome === 'needs-notice') decision = decideMain(answers, await readNewestNotice(), options);
  if (decision.outcome === 'chosen') return { entry: decision.chosen.entry, address: decision.chosen.address };
  return refused('reason' in decision ? decision.reason : 'the switch notices could not be read', decision.logs);
}

/** One transaction on a session of its own: what it found or did, or the error it ended with (from: the version it was about to change). */
async function changeOnce(entry: string, address: string, recorded: string | null, said: PersonsBackup | null): Promise<SchemaChangeOutcome | { state: 'failed'; error: unknown; from: number | null }> {
  let from: number | null = null;
  let session: PgSession;
  try {
    session = await openJobSession(entry, 'smdb-change-schema', 'job');
  } catch (error) {
    return { state: 'failed', error, from };
  }
  let commitSent = false;
  let silent = false;
  const client = {
    query: async (text: string, values?: unknown[]) => {
      if (text === 'COMMIT') commitSent = true;
      const answered = await within(session.query(text, values), ANSWER_BOUND_MS);
      if (answered) return answered.value;
      silent = true;
      throw new Error(`the database did not answer within ${ANSWER_BOUND_MS / 1000} s`);
    },
  } as unknown as Sender;
  const work = async (): Promise<SchemaChangeOutcome> => {
    // The database itself refuses every write of a run that was given no backup.
    await client.query(`BEGIN ISOLATION LEVEL READ COMMITTED${said ? '' : ' READ ONLY'}`);
    await takeBootstrapLock(client, 'Data', () => false, pause);
    const store = await readStore(client);
    if (store.kind === 'refused') return refusedAs(store.refusal);
    if (store.kind === 'empty') return refused(`the database ${address} holds no store`);
    const to = schemaSpec().version;
    if (store.kind === 'version') {
      const row = parseVersionRow(store.found);
      return row ? refusedAs(tooNewRefusal(row.v, row.reads)) : refused(moveCheckTexts.version(store.found));
    }
    if (store.kind === 'held') {
      const { row, unreadable } = store;
      if (row === null) return refused(`the database's smdb_data holds no schema_version${unreadable === undefined ? '' : ` that can be read (${unreadable})`}`);
      return { state: 'unchanged', from: row.v, to: row.v, line: row.v === to ? `already at schema version ${to}` : databaseNotes.newer(row.v) };
    }
    const { v, role, creates } = store;
    const refusal = (await olderStoreRefusal(client, v, () => recorded))?.refusal ?? await ownershipRefusal(client, role, creates);
    if (refusal) return refusedAs(refusal);
    if (!said) return { state: 'refused', line: backupFirstText(v) };
    const nodeId = getNodeId();
    from = v;
    const result = await changeByHand(client, v, said, nodeId, () => recorded);
    if ('refusal' in result) return refusedAs(result.refusal);
    if ((await result.timed.query('COMMIT')).command === 'ROLLBACK') {
      commitSent = false;
      throw new Error('the database rolled the transaction back at its COMMIT');
    }
    return { state: 'changed', from: v, to, line: `changed from schema version ${v} to ${to}. A bot that waits for this goes on by itself; restart one that stopped trying` };
  };
  const rollback = async (): Promise<void> => {
    if (!silent) await client.query('ROLLBACK').catch(() => undefined);
  };
  try {
    const outcome = await work();
    if (outcome.state !== 'changed') await rollback();
    return outcome;
  } catch (error) {
    if (commitSent && commitMayHaveLanded(error)) {
      return { state: 'unconfirmed', line: "can't confirm whether the change was made; run it again to see which version the database holds" };
    }
    await rollback();
    return { state: 'failed', error, from };
  } finally {
    if (silent) destroySession(session);
    else await closeSession(session);
  }
}

/**
 * `smdb data change-schema`: changes an older store to this bot's schema version, on the one database of the list that a
 * start of the bot would choose, and only when that start would get as far as its database. backupMade is the person's
 * word that a backup stands; without it nothing is written.
 */
export async function changeSchema(backupMade: boolean): Promise<SchemaChangeOutcome> {
  const facts = readDataFacts();
  if (!facts.ok) return refused(facts.reason);
  const guard = guardRefusal(facts);
  if (guard !== null) return refused(guard);
  if (resolveDataBackend() !== 'postgres') return { state: 'refused', line: 'this bot keeps its data in files, so it has no database to change' };
  const { DATA_BACKEND_URL, DATA_NOTICE_CHECK } = loadCredentials({ quiet: true });
  const list = (DATA_BACKEND_URL ?? '').trim();
  if (list === '') return refused('DATA_BACKEND_URL is not set');
  const recorded = facts.marker?.storeId ?? null;
  const main = await mainOfList(list, recorded, (DATA_NOTICE_CHECK ?? '').trim().toLowerCase() === 'off');
  if ('state' in main) return main;
  const said = backupMade ? { by: 'smdb data change-schema --backup-made', at: new Date().toISOString() } : null;
  const to = schemaSpec().version;
  let from: number | null = null;
  for (let tries = 1; ; tries++) {
    const result = await changeOnce(main.entry, main.address, recorded, said);
    if (result.state !== 'failed') return result;
    const { error } = result;
    from = result.from ?? from;
    if (from === null) return refused(`the database ${main.address} could not be checked (${describeFailure(error).detail})`);
    const last = error instanceof Error ? error.message : String(error);
    const cause = lastingCause(error) ?? (tries >= CARRY_TRIES ? triesFailedCause(tries, last) : null);
    if (cause !== null) return refusedAs(stepRefusal(to, cause, from));
    console.warn(`[Data] ${tryFailedText(to, last, tries + 1, CARRY_TRIES)}`);
    await pause(carryWaitMs(tries));
  }
}
