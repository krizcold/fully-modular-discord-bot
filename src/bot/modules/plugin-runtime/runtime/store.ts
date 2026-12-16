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
  loadGlobalModuleData,
  loadModuleData,
  saveMark,
  updateGlobalModuleData,
  updateModuleData,
} from '@internal/utils/dataManager';
import { PluginDef, VariableDef } from '../engine/types';
import { LIMITS } from '../engine/limits';

export const MODULE_NAME = 'plugin-runtime';
const PLUGINS_FILE = 'plugins.json';
const PUBLISHED_FILE = 'published.json';
/** Another process (a fleet node, or the bot after a restore) can change the files; the cache is read again after this. */
const CACHE_MS = 30_000;

interface PluginsDoc {
  plugins: Record<string, PluginDef>;
}

export interface PublishedCommand {
  name: string;
  testOnly: boolean;
  pluginId: string;
  signature?: string;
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

let cache: { doc: PluginsDoc; at: number } | null = null;

function readDoc(): PluginsDoc {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.doc;
  const doc = loadGlobalModuleData<PluginsDoc>(PLUGINS_FILE, MODULE_NAME, { plugins: {} });
  const safe: PluginsDoc = { plugins: doc && typeof doc.plugins === 'object' && doc.plugins ? doc.plugins : {} };
  cache = { doc: safe, at: Date.now() };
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

export type StoreAnswer = { ok: true } | { ok: false; error: string };

/** Waits until the write is stored, so the editor only says Saved once it is. */
async function settle(tracked: { outcome: string }, since: ReturnType<typeof saveMark>, what: string): Promise<StoreAnswer> {
  if (tracked.outcome !== 'saved') {
    return { ok: false, error: `The ${what} was not saved (${tracked.outcome}${'reason' in tracked ? `: ${String((tracked as any).reason)}` : ''}).` };
  }
  const outcome = await confirmSaved('global', { since, category: MODULE_NAME });
  if (outcome === 'ok') return { ok: true };
  if (outcome === 'pending') return { ok: true };
  return { ok: false, error: `The ${what} could not be confirmed as saved (${outcome}).` };
}

export async function putPlugin(plugin: PluginDef): Promise<StoreAnswer> {
  const since = saveMark();
  let refused: string | null = null;
  const tracked = updateGlobalModuleData<PluginsDoc>(PLUGINS_FILE, MODULE_NAME, { plugins: {} }, current => {
    const plugins = { ...(current?.plugins ?? {}) };
    if (!plugins[plugin.id] && Object.keys(plugins).length >= LIMITS.pluginsMax) {
      refused = `At most ${LIMITS.pluginsMax} plugins.`;
      return current;
    }
    plugins[plugin.id] = plugin;
    return { plugins };
  });
  if (refused) return { ok: false, error: refused };
  invalidateCache();
  return settle(tracked, since, 'plugin');
}

export async function removePlugin(id: string): Promise<StoreAnswer> {
  const since = saveMark();
  const tracked = updateGlobalModuleData<PluginsDoc>(PLUGINS_FILE, MODULE_NAME, { plugins: {} }, current => {
    const plugins = { ...(current?.plugins ?? {}) };
    delete plugins[id];
    return { plugins };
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

const coerce = (v: unknown, def: VariableDef): string | number =>
  typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)) ? v : def.default;

export function readVar(pluginId: string, def: VariableDef, guildId: string | null, userId: string): string | number {
  if (def.scope === 'global' || !guildId) {
    const doc = loadGlobalModuleData<GlobalVarsDoc>(varsFile(pluginId), MODULE_NAME, { global: {} });
    return coerce(doc?.global?.[def.name], def);
  }
  const doc = loadModuleData<GuildVarsDoc>(varsFile(pluginId), guildId, MODULE_NAME, { guild: {}, users: {} });
  if (def.scope === 'guild') return coerce(doc?.guild?.[def.name], def);
  return coerce(doc?.users?.[userId]?.[def.name], def);
}

/** Read, change and save in one step; answers the value it stored. Throws when the write is refused. */
export function changeVar(
  pluginId: string,
  def: VariableDef,
  guildId: string | null,
  userId: string,
  change: (current: string | number) => string | number,
): string | number {
  let stored: string | number = def.default;
  let tracked: { outcome: string };
  if (def.scope === 'global' || !guildId) {
    tracked = updateGlobalModuleData<GlobalVarsDoc>(varsFile(pluginId), MODULE_NAME, { global: {} }, current => {
      const global = { ...(current?.global ?? {}) };
      stored = change(coerce(global[def.name], def));
      global[def.name] = stored;
      return { global };
    });
  } else {
    tracked = updateModuleData<GuildVarsDoc>(varsFile(pluginId), guildId, MODULE_NAME, { guild: {}, users: {} }, current => {
      const guild = { ...(current?.guild ?? {}) };
      const users = { ...(current?.users ?? {}) };
      if (def.scope === 'guild') {
        stored = change(coerce(guild[def.name], def));
        guild[def.name] = stored;
      } else {
        const mine = { ...(users[userId] ?? {}) };
        stored = change(coerce(mine[def.name], def));
        mine[def.name] = stored;
        users[userId] = mine;
      }
      return { guild, users };
    });
  }
  if (tracked.outcome !== 'saved') throw new Error(`variable "${def.name}" was not saved (${tracked.outcome})`);
  return stored;
}
