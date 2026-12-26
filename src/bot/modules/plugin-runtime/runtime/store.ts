/**
 * Plugin definitions and plugin variables, kept through the bot's data layer so
 * both backends (JSON files and Postgres) and its write rules apply.
 *
 *   /data/global/plugin-runtime/plugins.json         every plugin definition
 *   /data/global/plugin-runtime/published.json       command names last sent to Discord
 *   /data/global/plugin-runtime/vars-<plugin>.json   global-scoped variables
 *   /data/<guild>/plugin-runtime/vars-<plugin>.json  guild- and user-scoped variables
 */
import {
  confirmSaved,
  globalModuleDataExists,
  loadGlobalModuleData,
  loadModuleData,
  saveMark,
  updateGlobalModuleData,
  updateModuleData,
} from '@internal/utils/dataManager';
import { PluginDef, StoredRecord, VariableDef } from '../engine/types';
import { LIMITS, storedBytes } from '../engine/limits';
import { validatePlugin } from '../engine/validate';

export const MODULE_NAME = 'plugin-runtime';
const PLUGINS_FILE = 'plugins.json';
const PUBLISHED_FILE = 'published.json';
/** Another process (a fleet node, or the bot after a restore) can change the files; the cache is read again after this. */
const CACHE_MS = 30_000;

interface PluginsDoc {
  plugins: Record<string, PluginDef>;
  /** When each plugin was last turned on, in ms, so an Every N minutes count starts there. */
  enabledAt?: Record<string, number>;
}

export type CommandKind = 'slash' | 'user' | 'message';

export interface PublishedCommand {
  name: string;
  testOnly: boolean;
  pluginId: string;
  signature?: string;
  /** Left out for a slash command. */
  kind?: Exclude<CommandKind, 'slash'>;
  /** No plugin has it any more and Discord may still hold it: the next publish deletes it again. */
  removing?: true;
}

interface PublishedDoc {
  commands: PublishedCommand[];
  at?: string;
}

interface GuildVarsDoc {
  guild: Record<string, string | number>;
  users: Record<string, Record<string, string | number>>;
}

interface GlobalVarsDoc {
  global: Record<string, string | number>;
}

let cache: { doc: PluginsDoc; read: boolean; at: number } | null = null;

function readDoc(): PluginsDoc {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.doc;
  const doc = loadGlobalModuleData<PluginsDoc | null>(PLUGINS_FILE, MODULE_NAME, null);
  const safe: PluginsDoc = {
    plugins: doc && typeof doc.plugins === 'object' && doc.plugins ? doc.plugins : {},
    enabledAt: doc && typeof doc.enabledAt === 'object' && doc.enabledAt ? doc.enabledAt : {},
  };
  for (const [id, plugin] of Object.entries(safe.plugins)) {
    if ((plugin.panels ?? []).some(p => Array.isArray(p.pages))) safe.plugins[id] = validatePlugin(plugin).plugin;
  }
  cache = { doc: safe, read: doc !== null, at: Date.now() };
  return safe;
}

export function invalidateCache(): void {
  cache = null;
}

export function listPlugins(): PluginDef[] {
  return Object.values(readDoc().plugins).sort((a, b) => a.name.localeCompare(b.name));
}

export function getPlugin(id: string): PluginDef | undefined {
  return readDoc().plugins[id];
}

/** False when the plugin list that listPlugins answers is empty because its file is absent or could not be read. */
export function pluginListRead(): boolean {
  readDoc();
  return cache?.read === true;
}

/** Whether the stored plugin list was read: false while the file is absent, so an empty list may only mean not read yet. */
export function pluginListKnown(): boolean {
  return globalModuleDataExists(PLUGINS_FILE, MODULE_NAME);
}

/** When the plugin was last turned on, in ms; undefined when that was never recorded. */
export function pluginEnabledAt(id: string): number | undefined {
  const at = readDoc().enabledAt?.[id];
  return typeof at === 'number' ? at : undefined;
}

/** A change to the plugins or the published commands, cheap to compare: what another process saved shows here. */
export function recordsSignature(): string {
  const plugins = Object.values(readDoc().plugins).map(p => `${p.id}:${p.updatedAt ?? ''}:${p.enabled}`).sort();
  const published = loadGlobalModuleData<PublishedDoc>(PUBLISHED_FILE, MODULE_NAME, { commands: [] });
  return JSON.stringify([plugins, published?.at ?? null, Array.isArray(published?.commands) ? published.commands.length : 0]);
}

/** pending: the bot took the write and has not confirmed it as stored yet. */
export type StoreAnswer = { ok: true; pending?: true } | { ok: false; error: string };

/** Waits until the write is stored, so the editor only says Saved once it is. */
async function settle(tracked: { outcome: string }, since: ReturnType<typeof saveMark>, what: string): Promise<StoreAnswer> {
  if (tracked.outcome !== 'saved') {
    return { ok: false, error: `The ${what} was not saved (${tracked.outcome}${'reason' in tracked ? `: ${String((tracked as any).reason)}` : ''}).` };
  }
  const outcome = await confirmSaved('global', { since, category: MODULE_NAME });
  if (outcome === 'ok') return { ok: true };
  if (outcome === 'pending') return { ok: true, pending: true };
  return { ok: false, error: `The ${what} could not be confirmed as saved (${outcome}).` };
}

/** A save refused for a reason the editor shows as it is. */
export class PluginRefusal extends Error {}

/** The refusal an update function threw, also when the data layer wrapped it. */
function refusalIn(error: unknown): PluginRefusal | null {
  if (error instanceof PluginRefusal) return error;
  const inner = (error as { error?: unknown } | null)?.error;
  return inner instanceof PluginRefusal ? inner : null;
}

/** Saves a plugin. isNew refuses an id the stored list already has; createdAt is kept from the stored copy. */
export async function putPlugin(plugin: PluginDef, options: { isNew?: boolean; now?: number } = {}): Promise<StoreAnswer> {
  const since = saveMark();
  const now = options.now ?? Date.now();
  let tracked: { outcome: string };
  try {
    // A refusal throws, so a rerun on a newer copy another process saved is refused too, not saved unchanged.
    tracked = updateGlobalModuleData<PluginsDoc>(PLUGINS_FILE, MODULE_NAME, { plugins: {} }, current => {
      const plugins = { ...(current?.plugins ?? {}) };
      const stored = plugins[plugin.id];
      if (stored && options.isNew) throw new PluginRefusal('A plugin with that id already exists.');
      if (!stored && Object.keys(plugins).length >= LIMITS.pluginsMax) throw new PluginRefusal(`At most ${LIMITS.pluginsMax} plugins.`);
      plugins[plugin.id] = stored?.createdAt ? { ...plugin, createdAt: stored.createdAt } : plugin;
      const enabledAt = { ...(current?.enabledAt ?? {}) };
      if (plugin.enabled && !stored?.enabled) enabledAt[plugin.id] = now;
      return { plugins, enabledAt };
    });
  } catch (error) {
    const refusal = refusalIn(error);
    if (refusal) return { ok: false, error: refusal.message };
    throw error;
  }
  invalidateCache();
  return settle(tracked, since, 'plugin');
}

export async function removePlugin(id: string): Promise<StoreAnswer> {
  const since = saveMark();
  const tracked = updateGlobalModuleData<PluginsDoc>(PLUGINS_FILE, MODULE_NAME, { plugins: {} }, current => {
    const plugins = { ...(current?.plugins ?? {}) };
    const enabledAt = { ...(current?.enabledAt ?? {}) };
    delete plugins[id];
    delete enabledAt[id];
    return { plugins, enabledAt };
  });
  invalidateCache();
  return settle(tracked, since, 'plugin list');
}

export function getPublished(): PublishedCommand[] {
  const doc = loadGlobalModuleData<PublishedDoc>(PUBLISHED_FILE, MODULE_NAME, { commands: [] });
  return Array.isArray(doc?.commands) ? doc.commands : [];
}

export async function setPublished(commands: PublishedCommand[]): Promise<StoreAnswer> {
  const since = saveMark();
  const tracked = updateGlobalModuleData<PublishedDoc>(PUBLISHED_FILE, MODULE_NAME, { commands: [] }, () => ({ commands, at: new Date().toISOString() }));
  return settle(tracked, since, 'published command list');
}

const varsFile = (pluginId: string) => `vars-${pluginId}.json`;

/** A change that makes a file bigger than storeBytesMax is refused; one that keeps it the same size or shrinks it is not. */
const tooBig = (before: unknown, after: unknown): boolean => {
  const size = storedBytes(after);
  return size > LIMITS.storeBytesMax && size > storedBytes(before);
};

const FULL_MB = Math.round(LIMITS.storeBytesMax / (1024 * 1024));

const coerce = (v: unknown, def: VariableDef): string | number =>
  typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)) ? v : def.default;

const capValue = (v: string | number): string | number => (typeof v === 'string' && v.length > LIMITS.variableTextMax ? v.slice(0, LIMITS.variableTextMax) : v);

export function readVar(pluginId: string, def: VariableDef, guildId: string | null, userId: string): string | number {
  if (def.scope === 'global' || !guildId) {
    const doc = loadGlobalModuleData<GlobalVarsDoc>(varsFile(pluginId), MODULE_NAME, { global: {} });
    return coerce(doc?.global?.[def.name], def);
  }
  const doc = loadModuleData<GuildVarsDoc>(varsFile(pluginId), guildId, MODULE_NAME, { guild: {}, users: {} });
  if (def.scope === 'guild') return coerce(doc?.guild?.[def.name], def);
  return coerce(doc?.users?.[userId]?.[def.name], def);
}

/**
 * Read, change and save in one step; answers the value it stored. Throws when the write is refused. A global value is
 * a shared document the flush can apply again on a newer copy, so its save is confirmed before the run goes on.
 */
export async function changeVar(
  pluginId: string,
  def: VariableDef,
  guildId: string | null,
  userId: string,
  change: (current: string | number) => string | number,
): Promise<string | number> {
  let stored: string | number = def.default;
  const fullText = `variable "${def.name}" was not saved: this plugin's saved values in this server are full (${FULL_MB} MB); lower or clear some first`;
  const shared = def.scope === 'global' || !guildId;
  const since = shared ? saveMark() : undefined;
  let tracked: { outcome: string };
  try {
    if (shared) {
      tracked = updateGlobalModuleData<GlobalVarsDoc>(varsFile(pluginId), MODULE_NAME, { global: {} }, current => {
        const global = { ...(current?.global ?? {}) };
        stored = capValue(change(coerce(global[def.name], def)));
        global[def.name] = stored;
        const next = { global };
        if (tooBig(current, next)) throw new PluginRefusal(fullText);
        return next;
      });
    } else {
      tracked = updateModuleData<GuildVarsDoc>(varsFile(pluginId), guildId, MODULE_NAME, { guild: {}, users: {} }, current => {
        const guild = { ...(current?.guild ?? {}) };
        const users = { ...(current?.users ?? {}) };
        if (def.scope === 'guild') {
          stored = capValue(change(coerce(guild[def.name], def)));
          guild[def.name] = stored;
        } else {
          const mine = { ...(users[userId] ?? {}) };
          stored = capValue(change(coerce(mine[def.name], def)));
          mine[def.name] = stored;
          users[userId] = mine;
        }
        const next = { guild, users };
        if (tooBig(current, next)) throw new PluginRefusal(fullText);
        return next;
      });
    }
  } catch (error) {
    throw refusalIn(error) ?? error;
  }
  if (tracked.outcome !== 'saved') throw new Error(`variable "${def.name}" was not saved (${tracked.outcome})`);
  if (shared) {
    // 'pending' and 'held' are still being retried, as the other shared writes treat them; the rest did not store it or cannot tell.
    const outcome = await confirmSaved('global', { since, category: MODULE_NAME });
    if (outcome !== 'ok' && outcome !== 'pending' && outcome !== 'held') {
      throw new Error(outcome === 'unavailable'
        ? `variable "${def.name}": the bot can't confirm it was saved (unavailable)`
        : `variable "${def.name}" was not saved (${outcome})`);
    }
  }
  return stored;
}

const recordsFile = (pluginId: string) => `records-${pluginId}.json`;

interface RecordsDoc {
  lists: Record<string, { next: number; items: StoredRecord[] }>;
}

const EMPTY_RECORDS: RecordsDoc = { lists: {} };

function readRecordsDoc(pluginId: string, guildId: string | null): RecordsDoc {
  const doc = guildId
    ? loadModuleData<RecordsDoc>(recordsFile(pluginId), guildId, MODULE_NAME, EMPTY_RECORDS)
    : loadGlobalModuleData<RecordsDoc>(recordsFile(pluginId), MODULE_NAME, EMPTY_RECORDS);
  return doc && typeof doc.lists === 'object' && doc.lists ? doc : { lists: {} };
}

function writeRecordsDoc(pluginId: string, guildId: string | null, change: (doc: RecordsDoc) => RecordsDoc): void {
  const update = (current: RecordsDoc | null) => {
    const doc = current && typeof current.lists === 'object' && current.lists ? current : { lists: {} };
    const next = change(doc);
    if (next !== doc && tooBig(doc, next)) throw new PluginRefusal(`the saved lists of this plugin in this server are full (${FULL_MB} MB together); remove some records first`);
    return next;
  };
  let tracked: { outcome: string };
  try {
    tracked = guildId
      ? updateModuleData<RecordsDoc>(recordsFile(pluginId), guildId, MODULE_NAME, EMPTY_RECORDS, update)
      : updateGlobalModuleData<RecordsDoc>(recordsFile(pluginId), MODULE_NAME, EMPTY_RECORDS, update);
  } catch (error) {
    throw refusalIn(error) ?? error;
  }
  if (tracked.outcome !== 'saved') throw new Error(`the saved list was not stored (${tracked.outcome})`);
}

export function listRecords(pluginId: string, guildId: string | null, collection: string): StoredRecord[] {
  const list = readRecordsDoc(pluginId, guildId).lists[collection];
  return Array.isArray(list?.items) ? list.items : [];
}

export function addRecord(pluginId: string, guildId: string | null, collection: string, by: string, values: Record<string, string | number>): StoredRecord {
  let added: StoredRecord | null = null;
  writeRecordsDoc(pluginId, guildId, doc => {
    const list = doc.lists[collection] ?? { next: 1, items: [] };
    if (list.items.length >= LIMITS.recordsMax) throw new PluginRefusal(`list "${collection}" is full (${LIMITS.recordsMax} records); remove some first`);
    const first = added as StoredRecord | null;
    // A rerun on a newer copy must store the record the run already reported, under the same number.
    if (first && first.id !== list.next) throw new PluginRefusal(`the list "${collection}" changed on another machine before the record was stored; it was not added`);
    added = first ?? { id: list.next, createdAt: new Date().toISOString(), by, values };
    return { lists: { ...doc.lists, [collection]: { next: list.next + 1, items: [...list.items, added] } } };
  });
  if (!added) throw new Error(`the record was not added to "${collection}"`);
  return added;
}

export function changeRecord(
  pluginId: string,
  guildId: string | null,
  collection: string,
  id: number,
  change: (values: Record<string, string | number>) => Record<string, string | number>,
): StoredRecord | null {
  let changed: StoredRecord | null = null;
  writeRecordsDoc(pluginId, guildId, doc => {
    const list = doc.lists[collection];
    if (!list) return doc;
    const items = list.items.map(r => {
      if (r.id !== id) return r;
      changed = { ...r, values: change({ ...r.values }) };
      return changed;
    });
    return changed ? { lists: { ...doc.lists, [collection]: { ...list, items } } } : doc;
  });
  return changed;
}

/** Changes every record keep accepts in one save; the changed records. */
export function changeManyRecords(
  pluginId: string,
  guildId: string | null,
  collection: string,
  keep: (r: StoredRecord) => boolean,
  change: (values: Record<string, string | number>) => Record<string, string | number>,
): StoredRecord[] {
  let changed: StoredRecord[] = [];
  writeRecordsDoc(pluginId, guildId, doc => {
    changed = [];
    const list = doc.lists[collection];
    if (!list) return doc;
    const items = list.items.map(r => {
      if (!keep(r)) return r;
      const next = { ...r, values: change({ ...r.values }) };
      changed.push(next);
      return next;
    });
    return changed.length ? { lists: { ...doc.lists, [collection]: { ...list, items } } } : doc;
  });
  return changed;
}

/** Adds the record unless one already passes clash, in one save, so two runs cannot both add it. */
export function addRecordUnless(
  pluginId: string,
  guildId: string | null,
  collection: string,
  by: string,
  values: Record<string, string | number>,
  clash: (r: StoredRecord) => boolean,
): { added: StoredRecord } | { existing: StoredRecord } {
  let result: { added: StoredRecord } | { existing: StoredRecord } | null = null;
  writeRecordsDoc(pluginId, guildId, doc => {
    const first = result as { added: StoredRecord } | { existing: StoredRecord } | null;
    const list = doc.lists[collection] ?? { next: 1, items: [] };
    const existing = [...list.items].reverse().find(clash);
    // A rerun on a newer copy must reach the answer the run already acted on, or it is refused.
    const changed = () => new PluginRefusal(`the list "${collection}" changed on another machine before this was stored; nothing was added`);
    if (existing) {
      if (first && 'added' in first) throw changed();
      result = first ?? { existing };
      return doc;
    }
    if (list.items.length >= LIMITS.recordsMax) throw new PluginRefusal(`list "${collection}" is full (${LIMITS.recordsMax} records); remove some first`);
    if (first && ('existing' in first || first.added.id !== list.next)) throw changed();
    const added: StoredRecord = first && 'added' in first ? first.added : { id: list.next, createdAt: new Date().toISOString(), by, values };
    result = { added };
    return { lists: { ...doc.lists, [collection]: { next: list.next + 1, items: [...list.items, added] } } };
  });
  if (!result) throw new Error(`the record was not added to "${collection}"`);
  return result;
}

export function removeRecord(pluginId: string, guildId: string | null, collection: string, id: number): boolean {
  let removed = false;
  writeRecordsDoc(pluginId, guildId, doc => {
    const list = doc.lists[collection];
    if (!list) return doc;
    const items = list.items.filter(r => r.id !== id);
    removed = items.length !== list.items.length;
    return removed ? { lists: { ...doc.lists, [collection]: { ...list, items } } } : doc;
  });
  return removed;
}

/** Record counts per list in one server, for the editor. */
export function recordCounts(pluginId: string, guildId: string | null): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [name, list] of Object.entries(readRecordsDoc(pluginId, guildId).lists)) out[name] = Array.isArray(list?.items) ? list.items.length : 0;
  return out;
}
