/**
 * The files the bot keeps keys in (webui-rework M7 decision 8): the App Store's repository list and each module's
 * credentials file. The data browser leaves these folders out; they are read and written through /api/keyfiles,
 * which checks a new text against the shape of its kind before the App Store manager stores it.
 */

import fs from 'fs';
import { dataPath } from '../../../utils/dataRoot';
import { jsonTextProblem, validateBranchName, validateRepoId, validateRepoUrl } from './appStoreManager';

export const MODULE_NAME = /^[A-Za-z0-9_-]+$/;
export const CREDENTIAL_KEY = /^[A-Za-z0-9_.-]+$/;
export const CREDENTIAL_VALUE_MAX = 4096;
export const CREDENTIAL_KEYS_MAX = 64;

export const REPOS_FILE = 'global/appstore/repos.json';
const CREDENTIALS_FOLDER = 'global/appstore/credentials';

export type KeyFileKind = 'repos' | 'credentials';

export interface KeyFile {
  /** The path below /data, as the routes name it. */
  path: string;
  kind: KeyFileKind;
  module?: string;
  /** The file on disk (on a Postgres bot, the copy of the database row). */
  file: string;
}

export const credentialsFileOf = (module: string): string => `${CREDENTIALS_FOLDER}/${module}.json`;

/** The registry entry of a path, or null when it is not a file that holds keys. */
export function keyFileOf(rel: unknown): KeyFile | null {
  if (typeof rel !== 'string') return null;
  if (rel === REPOS_FILE) return { path: rel, kind: 'repos', file: dataPath('global', 'appstore', 'repos.json') };
  const prefix = `${CREDENTIALS_FOLDER}/`;
  if (!rel.startsWith(prefix) || !rel.endsWith('.json')) return null;
  const module = rel.slice(prefix.length, rel.length - '.json'.length);
  if (!MODULE_NAME.test(module)) return null;
  return { path: rel, kind: 'credentials', module, file: dataPath('global', 'appstore', 'credentials', `${module}.json`) };
}

/** The repository list, then every credentials file present, by module name. */
export function keyFilesOnDisk(): KeyFile[] {
  const files: KeyFile[] = [keyFileOf(REPOS_FILE)!];
  let names: string[];
  try {
    names = fs.readdirSync(dataPath('global', 'appstore', 'credentials'), { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(entry => entry.name.slice(0, -'.json'.length));
  } catch (error: any) {
    if (error?.code === 'ENOENT') return files;
    throw error;
  }
  for (const name of names.filter(n => MODULE_NAME.test(n)).sort()) files.push(keyFileOf(credentialsFileOf(name))!);
  return files;
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * Why a flat credentials object breaks decision 6's limits, or null: key names of letters, digits, _ . and -, values
 * of text up to 4096 characters, at most 64 keys. withNull admits null values (a patch's removals).
 */
export function credentialsShapeError(value: unknown, withNull = false): string | null {
  if (!isObject(value)) return 'The keys must be a JSON object of key names and text values.';
  const entries = Object.entries(value);
  if (entries.length > CREDENTIAL_KEYS_MAX) return `A module holds at most ${CREDENTIAL_KEYS_MAX} keys; this has ${entries.length}.`;
  for (const [key, v] of entries) {
    if (!CREDENTIAL_KEY.test(key)) return `The key name ${JSON.stringify(key.slice(0, 80))} is not allowed: use letters, digits, _ . and - only.`;
    if (v === null && withNull) continue;
    if (typeof v !== 'string') return `The value of ${key} is not text.`;
    if (v.length > CREDENTIAL_VALUE_MAX) return `The value of ${key} is longer than ${CREDENTIAL_VALUE_MAX} characters.`;
  }
  return null;
}

/** Why a repository list cannot be stored, or null: each id, address and branch pass the App Store's checks; ids are unique. */
export function reposShapeError(value: unknown): string | null {
  if (!isObject(value) || !Array.isArray(value.repositories)) return 'The repository list must be a JSON object with a "repositories" list.';
  const ids = new Set<string>();
  for (const [index, repo] of value.repositories.entries()) {
    const at = `Repository ${index + 1}`;
    if (!isObject(repo)) return `${at} is not a JSON object.`;
    if (typeof repo.id !== 'string' || repo.id.length === 0) return `${at} has no id.`;
    const id = validateRepoId(repo.id);
    if (!id.valid) return `${at}: ${id.error}.`;
    if (ids.has(repo.id)) return `${at} has the id ${repo.id}, which an earlier repository has.`;
    ids.add(repo.id);
    if (typeof repo.name !== 'string' || repo.name.trim().length === 0) return `${at} has no name.`;
    if (typeof repo.url !== 'string') return `${at} has no address.`;
    const url = validateRepoUrl(repo.url);
    if (!url.valid) return `${at}: ${url.error}.`;
    if (typeof repo.branch !== 'string') return `${at} has no branch.`;
    const branch = validateBranchName(repo.branch);
    if (!branch.valid) return `${at}: ${branch.error}.`;
    if (typeof repo.enabled !== 'boolean') return `${at}: "enabled" must be true or false.`;
    if (repo.githubToken !== undefined && repo.githubToken !== null && typeof repo.githubToken !== 'string') return `${at}: "githubToken" must be text or null.`;
    if (repo.lastRefreshed !== undefined && repo.lastRefreshed !== null && typeof repo.lastRefreshed !== 'string') return `${at}: "lastRefreshed" must be text or null.`;
  }
  return null;
}

/** A new text for a file of this kind: its parsed value, or why it is refused (never quoting the text). */
export function parseKeyFileText(kind: KeyFileKind, text: string): { value: unknown } | { error: string } {
  const parsed = jsonTextProblem(Buffer.from(text, 'utf-8'));
  if ('error' in parsed) return { error: `The text was not saved: ${parsed.error}.` };
  const problem = kind === 'repos' ? reposShapeError(parsed.value) : credentialsShapeError(parsed.value);
  return problem ? { error: `The text was not saved. ${problem}` } : parsed;
}

/**
 * A file's state for the listing: missing, read (the bot reads it), or unreadable with the cause. A file the bot reads
 * that a save of the same text would refuse carries that refusal as problem.
 */
export function keyFileState(entry: KeyFile): { state: 'none' | 'read' | 'unreadable'; error?: string; problem?: string } {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(entry.file);
  } catch (error: any) {
    if (error?.code === 'ENOENT') return { state: 'none' };
    return { state: 'unreadable', error: `it cannot be read (${error?.code ?? (error instanceof Error ? error.message : String(error))})` };
  }
  const parsed = jsonTextProblem(bytes);
  if ('error' in parsed) return { state: 'unreadable', error: parsed.error };
  const value = parsed.value;
  if (entry.kind === 'repos') {
    const list = isObject(value) && Array.isArray(value.repositories) ? value.repositories : null;
    if (!list || !list.every(r => isObject(r) && typeof r.id === 'string')) return { state: 'unreadable', error: 'it does not hold a repository list' };
  } else {
    if (!isObject(value)) return { state: 'unreadable', error: 'it does not hold a JSON object' };
    const notText = Object.entries(value).find(([, v]) => typeof v !== 'string');
    if (notText) return { state: 'unreadable', error: `the value of ${notText[0]} is not text` };
  }
  const problem = entry.kind === 'repos' ? reposShapeError(value) : credentialsShapeError(value);
  return problem ? { state: 'read', problem } : { state: 'read' };
}
