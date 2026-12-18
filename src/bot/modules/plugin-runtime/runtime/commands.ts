/** Builds slash commands from plugin triggers and keeps them in step with Discord on publish. */
import { ApplicationCommandOptionType, ChatInputCommandInteraction, Client, InteractionContextType, PermissionsString } from 'discord.js';
import { getModuleRegistry } from '@internal/utils/moduleRegistry';
import { reRegisterSlashCommands } from '@internal/utils/commandUtils';
import { resolveClientApplication } from '@internal/utils/clientApplication';
import { OptionType, PluginDef, SlashCommandTrigger } from '../engine/types';
import { getPublished, listPlugins, MODULE_NAME, PublishedCommand, setPublished } from './store';
import { runSlashCommand } from './dispatch';

const OPTION_TYPES: Record<OptionType, ApplicationCommandOptionType> = {
  string: ApplicationCommandOptionType.String,
  integer: ApplicationCommandOptionType.Integer,
  boolean: ApplicationCommandOptionType.Boolean,
  user: ApplicationCommandOptionType.User,
  channel: ApplicationCommandOptionType.Channel,
  role: ApplicationCommandOptionType.Role,
  number: ApplicationCommandOptionType.Number,
};

/** Marks a command object as built by this module, so a rebuild can replace it. */
const PLUGIN_MARK = '__pluginCommand';

export interface BuiltCommand {
  name: string;
  description: string;
  testOnly: boolean;
  options: any[];
  contexts: InteractionContextType[];
  /** Discord hides the command from members without these until a server changes it. */
  permissionsRequired?: PermissionsString[];
  callback: (client: Client, interaction: ChatInputCommandInteraction) => Promise<void>;
  [PLUGIN_MARK]: { pluginId: string; triggerId: string };
}

export function buildCommand(plugin: PluginDef, trigger: SlashCommandTrigger): BuiltCommand {
  const perm = trigger.access?.permission && trigger.access.permission !== 'none' ? trigger.access.permission : undefined;
  const cmd = {
    name: trigger.name,
    description: trigger.description,
    testOnly: trigger.testOnly !== false,
    options: (trigger.options ?? []).map(opt => ({
      name: opt.name,
      description: opt.description,
      type: OPTION_TYPES[opt.type],
      required: !!opt.required,
    })),
    contexts: [InteractionContextType.Guild],
    ...(perm ? { permissionsRequired: [`${perm[0].toUpperCase()}${perm.slice(1)}` as PermissionsString] } : {}),
    callback: (client: Client, interaction: ChatInputCommandInteraction) => runSlashCommand(client, interaction, plugin.id, trigger.id),
  };
  // Not enumerable, so the command payload sent to Discord never carries it.
  Object.defineProperty(cmd, PLUGIN_MARK, { value: { pluginId: plugin.id, triggerId: trigger.id }, enumerable: false });
  return cmd as BuiltCommand;
}

/** Every command the enabled plugins declare, first plugin wins on a shared name. */
export function collectCommands(plugins: PluginDef[] = listPlugins()): { commands: BuiltCommand[]; skipped: string[] } {
  const commands: BuiltCommand[] = [];
  const skipped: string[] = [];
  const taken = new Set<string>();
  for (const plugin of plugins) {
    if (!plugin.enabled) continue;
    for (const trigger of plugin.triggers) {
      if (trigger.type !== 'slashCommand') continue;
      if (taken.has(trigger.name)) {
        skipped.push(`/${trigger.name} in ${plugin.id} is already used by another plugin`);
        continue;
      }
      taken.add(trigger.name);
      commands.push(buildCommand(plugin, trigger));
    }
  }
  return { commands, skipped };
}

/** Command names that other modules already own. */
export function namesOwnedElsewhere(): Map<string, string> {
  const owners = new Map<string, string>();
  const registry = getModuleRegistry();
  for (const mod of registry.getAllModules()) {
    if (mod.manifest.name === MODULE_NAME) continue;
    for (const cmd of mod.commands ?? []) {
      if (cmd?.name) owners.set(cmd.name, mod.manifest.name);
    }
  }
  return owners;
}

/** Puts plugin commands into this module's registry entry, keeping any non-plugin commands it has. */
export function installCommands(): { installed: BuiltCommand[]; skipped: string[] } {
  const own = getModuleRegistry().getModule(MODULE_NAME);
  if (!own) return { installed: [], skipped: ['The plugin runtime module is not loaded'] };
  const { commands, skipped } = collectCommands();
  const owners = namesOwnedElsewhere();
  const installed: BuiltCommand[] = [];
  for (const cmd of commands) {
    const owner = owners.get(cmd.name);
    if (owner) {
      skipped.push(`/${cmd.name} is already a command of the ${owner} module`);
      continue;
    }
    installed.push(cmd);
  }
  const kept = own.commands.filter(cmd => !cmd?.[PLUGIN_MARK]);
  own.commands.length = 0;
  own.commands.push(...kept, ...installed);
  return { installed, skipped };
}

export interface PublishResult {
  ok: boolean;
  registered: string[];
  removed: string[];
  skipped: string[];
  error?: string;
}

/** Deletes commands that an earlier publish created and this one no longer has. */
async function deleteStale(client: Client, before: PublishedCommand[], now: BuiltCommand[]): Promise<string[]> {
  const keep = new Set(now.map(c => `${c.name}:${c.testOnly}`));
  const stale = before.filter(c => !keep.has(`${c.name}:${c.testOnly}`));
  if (stale.length === 0) return [];
  const application = await resolveClientApplication(client);
  if (!application) return [];
  const guildId = process.env.GUILD_ID;
  const removed: string[] = [];
  const owners = namesOwnedElsewhere();
  for (const cmd of stale) {
    if (owners.has(cmd.name)) continue;
    try {
      const scope = cmd.testOnly ? guildId : undefined;
      if (cmd.testOnly && !scope) continue;
      const existing = scope ? await application.commands.fetch({ guildId: scope }) : await application.commands.fetch();
      const match = existing.find(c => c.name === cmd.name);
      if (match) {
        await application.commands.delete(match.id, scope);
        removed.push(cmd.name);
      }
    } catch (error) {
      console.warn(`[PluginRuntime] Could not delete /${cmd.name}:`, error instanceof Error ? error.message : error);
    }
  }
  return removed;
}

/** What Discord sees of a command, to tell whether a publish is needed. */
export function signatureOf(cmd: BuiltCommand): string {
  return JSON.stringify([cmd.description, cmd.testOnly, cmd.options, cmd.permissionsRequired ?? null]);
}

/** Rebuilds plugin commands and syncs them with Discord. */
export async function publishCommands(client: Client): Promise<PublishResult> {
  const before = getPublished();
  const { installed, skipped } = installCommands();
  const synced = await reRegisterSlashCommands(client, { runOrphanCleanup: false });
  if (synced === null && installed.length > 0) {
    return { ok: false, registered: [], removed: [], skipped, error: 'Discord did not accept the command update. Check that GUILD_ID is set and the bot is online.' };
  }
  const removed = await deleteStale(client, before, installed);
  const published = installed.map(c => ({ name: c.name, testOnly: c.testOnly, pluginId: c[PLUGIN_MARK].pluginId, signature: signatureOf(c) }));
  const saved = await setPublished(published);
  if (!saved.ok) skipped.push(`Commands went to Discord, but the publish record was not saved: ${saved.error}`);
  return { ok: true, registered: installed.map(c => c.name), removed, skipped };
}

/** Commands whose saved definition differs from what was last published. */
export function unpublishedChanges(): string[] {
  const published = new Map(getPublished().map(c => [c.name, c]));
  const { commands } = collectCommands();
  const changes: string[] = [];
  for (const cmd of commands) {
    const old = published.get(cmd.name);
    if (!old) changes.push(`/${cmd.name} is new`);
    else if (old.testOnly !== cmd.testOnly) changes.push(`/${cmd.name} moved ${cmd.testOnly ? 'to the test server' : 'to all servers'}`);
    else if (old.signature !== signatureOf(cmd)) changes.push(`/${cmd.name} has a new description or options`);
    published.delete(cmd.name);
  }
  for (const name of published.keys()) changes.push(`/${name} was removed`);
  return changes;
}
