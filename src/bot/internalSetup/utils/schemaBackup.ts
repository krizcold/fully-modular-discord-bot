// NB157: the backup that the bot asks its manager for before it changes its database to another schema version.

import { randomUUID } from 'crypto';
import { botManagerRequest, managedBotId } from '../../../updater';
import { SCHEMA_BACKUP_MAX_AGE_MS } from './dataBackends/schemaSteps';
import { schemaWorkTexts } from './dataBackends/storeShape';

/** database: the start time of its server in microseconds, a bar and its OID, by which the manager knows whether it runs that database. */
export interface SchemaBackupRequest {
  from: number;
  to: number;
  database: string;
}

/** What the bot says of itself while its database is changed or it waits for that. */
export interface SchemaWork {
  state: 'starting' | 'waiting';
  text: string;
}

/** A finished dump; endedAt is a performance.now() time. */
export interface SchemaBackup {
  file: string;
  endedAt: number;
}

/** What the wait for a backup needs of the backend. */
export interface SchemaBackupWait {
  tell(work: SchemaWork): void;
  /** Whether the database is no longer the one, or no longer in the state, that the request names. */
  changed(): Promise<boolean>;
  sleep(ms: number): Promise<void>;
  stopped(): boolean;
}

export type SchemaBackupAsker = (request: SchemaBackupRequest, wait?: SchemaBackupWait) => Promise<SchemaBackup | 'no-manager' | 'changed' | 'stopped'>;

const REQUEST_TIMEOUT_MS = 15_000;
const LOOK_MS = 5_000;
const REPEAT_MS = 5_000;
const REFUSED_REPEAT_MS = 30_000;
/** A dump under way would hold the tables while a person runs the command. */
const FAILED_REPEAT_MS = 60 * 60_000;
const NO_ANSWER_MS = 2 * 60_000;

type Answer =
  | { state: 'running' | 'other-database' | 'no-route' }
  | { state: 'done'; file: string; endedAgoMs: number }
  | { state: 'refused' | 'failed' | 'none'; error: string };

const isText = (value: unknown): value is string => typeof value === 'string' && /\S/.test(value);

/** The manager's answer as the contract has it; 'none' for one that can't be used. */
function readAnswer({ ok, status, data, error }: Awaited<ReturnType<typeof botManagerRequest>>): Answer {
  if (status === 404) return { state: 'no-route' };
  if (status === 0) {
    const cause = error ?? 'no cause given';
    return { state: 'none', error: cause.startsWith('Bot Manager ') ? `the ${cause}` : `no answer from the Bot Manager: ${cause}` };
  }
  const body = (data !== null && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  if (!ok) return { state: 'none', error: `the Bot Manager answered HTTP ${status}${isText(body.error) ? `: ${body.error}` : ''}` };
  if (body.success === true) {
    const { state, file, endedAgoMs } = body;
    if (state === 'running' || state === 'other-database') return { state };
    if (state === 'refused' && isText(body.reason)) return { state, error: body.reason };
    if (state === 'failed' && isText(body.error)) return { state, error: body.error };
    if (state === 'done' && isText(file) && Number.isInteger(endedAgoMs) && (endedAgoMs as number) >= 0 && (endedAgoMs as number) <= SCHEMA_BACKUP_MAX_AGE_MS) {
      return { state, file, endedAgoMs: endedAgoMs as number };
    }
  }
  return { state: 'none', error: 'the Bot Manager gave an answer that this version of the bot does not know' };
}

const ALONE: SchemaBackupWait = {
  tell: () => undefined,
  changed: async () => false,
  sleep: ms => new Promise<void>(resolve => { setTimeout(resolve, ms).unref?.(); }),
  stopped: () => false,
};

/**
 * Repeats one request to the manager's schema-backup hook until the backup is made. While none can be made the bot
 * looks at the database too, since another machine or a person can change it: 'changed' ends the wait.
 */
export const askSchemaBackup: SchemaBackupAsker = async ({ from, to, database }, wait = ALONE) => {
  const botId = managedBotId();
  if (botId === null) return 'no-manager';
  let ask = randomUUID();
  let askAt = performance.now();
  let answeredAt = askAt;
  let waiting = false;
  const say = (state: SchemaWork['state'], text: string): void => {
    waiting = state === 'waiting';
    wait.tell({ state, text });
  };
  say('starting', schemaWorkTexts.waits(to));
  while (!wait.stopped()) {
    if (performance.now() >= askAt) {
      askAt = performance.now();
      const answer = readAnswer(await botManagerRequest(`/api/bots/${botId}/schema-backup`, 'POST', REQUEST_TIMEOUT_MS, { from, to, database, ask }));
      if (answer.state !== 'none') answeredAt = performance.now();
      switch (answer.state) {
        case 'done':
          return { file: answer.file, endedAt: answeredAt - answer.endedAgoMs };
        case 'running':
          say('starting', schemaWorkTexts.waits(to));
          askAt += REPEAT_MS;
          break;
        case 'other-database':
          say('waiting', schemaWorkTexts.otherDatabase(from));
          askAt = Infinity;
          break;
        case 'refused':
          say('waiting', schemaWorkTexts.noBackup(from, answer.error));
          askAt += REFUSED_REPEAT_MS;
          break;
        case 'no-route':
          say('waiting', schemaWorkTexts.oldManager(from));
          askAt += REFUSED_REPEAT_MS;
          break;
        case 'failed':
          say('waiting', schemaWorkTexts.noBackup(from, answer.error));
          ask = randomUUID();
          askAt += FAILED_REPEAT_MS;
          break;
        case 'none':
          if (performance.now() - answeredAt >= NO_ANSWER_MS) say('waiting', schemaWorkTexts.noBackup(from, answer.error));
          askAt += waiting ? REFUSED_REPEAT_MS : REPEAT_MS;
      }
    }
    await wait.sleep(Math.max(0, Math.min(LOOK_MS, askAt - performance.now())));
    if (waiting && !wait.stopped() && await wait.changed()) return 'changed';
  }
  return 'stopped';
};
