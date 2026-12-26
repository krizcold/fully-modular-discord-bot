/** Answers the web UI's Plugin Studio requests ('plugins:*'). */
import { ChannelType, Client, GatewayIntentBits, IntentsBitField } from 'discord.js';
import { onIpcMessage } from '../../../../utils/ipcRouter';
import { maintenanceIpcRefusal } from '@internal/utils/maintenance';
import { getCatalog } from '../engine/catalog';
import { LIMITS } from '../engine/limits';
import { validatePlugin } from '../engine/validate';
import { PluginDef } from '../engine/types';
import { getPlugin, getPublished, invalidateCache, listPlugins, putPlugin, removePlugin } from './store';
import { clearRuns, getRuns } from './runLog';
import { commandLabel, namesOwnedElsewhere, publishCommands, unpublishedChanges } from './commands';
import { neededIntents, portalAllows, PRIVILEGED, PrivilegedIntent } from './intents';
import { syncPanels } from './panels';

const PREFIX = 'plugins:';
/** The words the web UI's config routes use for a write the bot took and has not confirmed. */
const PENDING_TEXT = 'not confirmed as saved yet; reload in a moment to check';
const HANDLER_KEY = Symbol.for('smdb.pluginRuntime.ipc');
interface Holder { client: Client | null; answer: typeof answer }
const state = globalThis as unknown as Record<symbol, Holder | undefined>;

function intentStatus(client: Client | null): Record<string, boolean> {
  const bits = new IntentsBitField(client?.options.intents ?? 0);
  return {
    messageContent: bits.has(GatewayIntentBits.MessageContent),
    guildMembers: bits.has(GatewayIntentBits.GuildMembers),
    guildMessages: bits.has(GatewayIntentBits.GuildMessages),
  };
}

interface IntentNeed {
  intent: PrivilegedIntent;
  label: string;
  /** What the plugins lose without it. */
  effect: string;
  usedBy: string[];
  /** The bot asked for it when it logged in. */
  loggedIn: boolean;
  /** Turned on in the Developer Portal; null when the bot could not read its application. */
  portal: boolean | null;
}

/** The privileged intents that turned-on plugins need, and where each one stands. */
export async function intentNeeds(client: Client | null): Promise<{ needs: IntentNeed[]; portalUrl: string | null; serverCount: number | null }> {
  const bits = new IntentsBitField(client?.options.intents ?? 0);
  let flags: number | null = null;
  let serverCount: number | null = null;
  try {
    if (client?.application) {
      const app = await client.application.fetch();
      flags = Number(app.flags.bitfield);
      serverCount = typeof app.approximateGuildCount === 'number' ? app.approximateGuildCount : null;
    }
  } catch {
    flags = null;
  }
  const needs: IntentNeed[] = neededIntents().map(({ intent, usedBy }) => ({
    intent,
    label: PRIVILEGED[intent].label,
    effect: PRIVILEGED[intent].effect,
    usedBy,
    loggedIn: bits.has(PRIVILEGED[intent].bit),
    portal: flags === null ? null : portalAllows(intent, flags),
  }));
  const appId = client?.application?.id;
  return { needs, portalUrl: appId ? `https://discord.com/developers/applications/${appId}/bot` : null, serverCount };
}

/** Channels and roles of the test server, for the editor's pickers. */
function guildInfo(client: Client) {
  const id = process.env.GUILD_ID;
  const guild = id ? client.guilds.cache.get(id) : undefined;
  if (!guild) return null;
  const textTypes = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildVoice, ChannelType.GuildForum]);
  const channels = [...guild.channels.cache.values()]
    .filter(c => textTypes.has(c.type))
    .sort((a, b) => ('rawPosition' in a ? a.rawPosition : 0) - ('rawPosition' in b ? b.rawPosition : 0))
    .map(c => ({ id: c.id, name: c.name, parent: c.parent?.name ?? null }));
  const roles = [...guild.roles.cache.values()]
    .filter(r => r.id !== guild.id)
    .sort((a, b) => b.position - a.position)
    .map(r => ({ id: r.id, name: r.name, color: r.hexColor, managed: r.managed }));
  return { id: guild.id, name: guild.name, channels, roles };
}

function summary(plugin: PluginDef) {
  return {
    id: plugin.id,
    name: plugin.name,
    description: plugin.description,
    enabled: plugin.enabled,
    triggers: plugin.triggers.length,
    commands: plugin.triggers.flatMap(t => {
      if (t.type === 'slashCommand') return [{ name: t.name, label: commandLabel(t.name), testOnly: t.testOnly !== false }];
      if (t.type === 'contextMenu') return [{ name: t.name, label: commandLabel(t.name, t.target), testOnly: t.testOnly !== false, target: t.target }];
      return [];
    }),
    updatedAt: plugin.updatedAt,
  };
}

/** Errors for command names that the bot itself, another module or another plugin already uses. */
function nameClashes(plugin: PluginDef): string[] {
  const owners = namesOwnedElsewhere();
  const others = new Map<string, string>();
  for (const p of listPlugins()) {
    if (p.id === plugin.id) continue;
    for (const t of p.triggers) if (t.type === 'slashCommand' || t.type === 'contextMenu') others.set(t.name, p.id);
  }
  const clashes: string[] = [];
  for (const t of plugin.triggers) {
    if (t.type !== 'slashCommand' && t.type !== 'contextMenu') continue;
    const label = t.type === 'slashCommand' ? commandLabel(t.name) : commandLabel(t.name, t.target);
    const owner = owners.get(t.name);
    if (owner) clashes.push(`${label} is already a command of ${owner}`);
    const other = others.get(t.name);
    if (other) clashes.push(`${label} is already used by the plugin ${other}`);
  }
  return clashes;
}

async function answer(client: Client, type: string, data: any): Promise<object> {
  switch (type) {
    case 'plugins:catalog':
      return { success: true, catalog: getCatalog(), limits: LIMITS, intents: intentStatus(client), testGuild: !!process.env.GUILD_ID };

    case 'plugins:list':
      return {
        success: true,
        plugins: listPlugins().map(summary),
        unpublished: unpublishedChanges(),
        published: getPublished(),
        intents: intentStatus(client),
        intentNeeds: await intentNeeds(client),
      };

    case 'plugins:guildInfo':
      return { success: true, guild: guildInfo(client) };

    case 'plugins:get': {
      const plugin = getPlugin(String(data?.id ?? ''));
      // The editor opens with the checker's warnings, such as an old panel that stays in its old format.
      return plugin ? { success: true, plugin, warnings: validatePlugin(plugin).warnings } : { success: false, error: 'No plugin has that id.' };
    }

    case 'plugins:validate': {
      const result = validatePlugin(data?.plugin);
      const clashes = result.plugin ? nameClashes(result.plugin) : [];
      return { success: true, ok: result.ok && clashes.length === 0, errors: [...result.errors, ...clashes.map(message => ({ path: 'triggers', message }))], warnings: result.warnings };
    }

    case 'plugins:save': {
      const result = validatePlugin(data?.plugin);
      if (!result.ok || !result.plugin) return { success: false, error: 'The plugin has problems to fix first.', errors: result.errors, warnings: result.warnings };
      // Another process may have saved plugins since this one read them.
      invalidateCache();
      const clashes = nameClashes(result.plugin);
      if (clashes.length) return { success: false, error: clashes[0], errors: clashes.map(message => ({ path: 'triggers', message })), warnings: result.warnings };
      const existing = getPlugin(result.plugin.id);
      if (data?.isNew && existing) return { success: false, error: 'A plugin with that id already exists.' };
      const now = new Date().toISOString();
      const saved = await putPlugin({ ...result.plugin, createdAt: existing?.createdAt ?? now, updatedAt: now }, { isNew: data?.isNew === true });
      if (!saved.ok) return { success: false, error: saved.error };
      const plugin: PluginDef = getPlugin(result.plugin.id) ?? { ...result.plugin, createdAt: existing?.createdAt ?? now, updatedAt: now };
      syncPanels(client);
      return { success: true, ...(saved.pending ? { pending: true, message: PENDING_TEXT } : {}), plugin, warnings: result.warnings, unpublished: unpublishedChanges() };
    }

    case 'plugins:delete': {
      const id = String(data?.id ?? '');
      const removed = await removePlugin(id);
      if (!removed.ok) return { success: false, error: removed.error };
      clearRuns(id);
      syncPanels(client);
      return { success: true, ...(removed.pending ? { pending: true, message: PENDING_TEXT } : {}), unpublished: unpublishedChanges() };
    }

    case 'plugins:publish': {
      const result = await publishCommands(client);
      return { success: result.ok, ...result };
    }

    case 'plugins:runs':
      return { success: true, runs: getRuns(String(data?.id ?? '')) };

    default:
      return { success: false, error: `Unknown plugin request: ${type}` };
  }
}

/** Registers the IPC handler once per process; a module reload swaps in the new client and code. */
export function setupPluginIpc(client: Client): void {
  const existing = state[HANDLER_KEY];
  if (existing) {
    existing.client = client;
    existing.answer = answer;
    return;
  }
  if (!process.send) return;
  const holder: Holder = { client, answer };
  state[HANDLER_KEY] = holder;
  onIpcMessage(async (message: any) => {
    if (!message || typeof message !== 'object') return;
    const { type, requestId, data } = message;
    if (typeof type !== 'string' || !type.startsWith(PREFIX) || !requestId) return;
    const send = (reply: object) => process.send?.({ requestId, data: reply });
    const refusal = maintenanceIpcRefusal(type);
    if (refusal) return send(refusal);
    if (!holder.client) return send({ success: false, code: 'module-off', error: 'The plugin-runtime module is turned off. Turn the module on to build plugins, then reload Plugin Studio.' });
    try {
      send(await holder.answer(holder.client, type, data));
    } catch (error) {
      console.error(`[PluginRuntime] ${type} failed:`, error);
      send({ success: false, error: error instanceof Error ? error.message : 'Unknown error' });
    }
  });
}

/** Leaves the handler registered (the router has no removal) but makes it answer that the module is off. */
export function teardownPluginIpc(): void {
  const existing = state[HANDLER_KEY];
  if (existing) existing.client = null;
}
