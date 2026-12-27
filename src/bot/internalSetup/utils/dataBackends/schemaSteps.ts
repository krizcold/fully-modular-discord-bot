// NB157: the layout of smdb_data that this version of the bot uses, the steps that lead to it, and the schema_version row.

import { SCHEMA_READS_FROM, SCHEMA_STEPS, SCHEMA_VERSION, partitionDdl, provisionDdl, provisionSeedRows } from './postgresBackend';

export interface SchemaStep {
  from: number;
  to: number;
  statements(s: string): string[];
}

export interface SchemaSpec {
  version: number;
  /** The first version of the bot that can read this layout. */
  readsFrom: number;
  steps: readonly SchemaStep[];
  ddl(s: string): string[];
  seeds(s: string): string[];
  partitions(s: string, ifNotExists: boolean): string[];
}

export interface VersionRow {
  v: number;
  reads: number;
}

/** A step runs only after a backup that ended at most this long ago. */
export const SCHEMA_BACKUP_MAX_AGE_MS = 10 * 60_000;

let setSpec: SchemaSpec | null = null;

/** The product's layout, or the one a test set. */
export function schemaSpec(): SchemaSpec {
  return setSpec ?? {
    version: SCHEMA_VERSION, readsFrom: SCHEMA_READS_FROM, steps: SCHEMA_STEPS,
    ddl: provisionDdl, seeds: provisionSeedRows, partitions: partitionDdl,
  };
}

export function _setSchemaSpec(spec: SchemaSpec | null): void {
  setSpec = spec;
}

const isVersion = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/** The schema_version row's text; without `reads` only version v itself reads the store. Null for a row that is no version. */
export function parseVersionRow(raw: string): VersionRow | null {
  let parsed: { v?: unknown; reads?: unknown } | null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const v = parsed?.v;
  const reads = parsed?.reads === undefined ? v : parsed.reads;
  return isVersion(v) && isVersion(reads) && reads <= v ? { v, reads } : null;
}

export function versionRowText(row: VersionRow): string {
  return JSON.stringify(row.reads === row.v ? { v: row.v } : { v: row.v, reads: row.reads });
}

/** The row of a store that holds this version's layout. */
export function ownRow(): VersionRow {
  const { version, readsFrom } = schemaSpec();
  return { v: version, reads: readsFrom };
}

/** The steps from version v to the bot's own, in their order; null when no chain of steps leads there. */
export function missingSteps(v: number): SchemaStep[] | null {
  const { version, steps } = schemaSpec();
  const chain: SchemaStep[] = [];
  let at = v;
  while (at < version) {
    const step = steps.find(s => s.from === at && s.to > at);
    if (!step) return null;
    chain.push(step);
    at = step.to;
  }
  return at === version ? chain : null;
}
