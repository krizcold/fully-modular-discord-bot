/** Builds slash and right-click commands from plugin triggers and keeps them in step with Discord on publish. */
import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  ChatInputCommandInteraction,
  Client,
  ContextMenuCommandInteraction,
  InteractionContextType,
  PermissionsString,
} from 'discord.js';
import { getModuleRegistry } from '@internal/utils/moduleRegistry';
import { reRegisterSlashCommands } from '@internal/utils/commandUtils';
import { resolveClientApplication } from '@internal/utils/clientApplication';
import { LIMITS } from '../engine/limits';
import { ContextMenuTrigger, OptionType, PluginDef, SlashCommandTrigger, TriggerAccess } from '../engine/types';
import { CommandKind, getPublished, listPlugins, MODULE_NAME, PublishedCommand, setPublished } from './store';
import { runContextMenu, runSlashCommand } from './dispatch';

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
  /** Left out for a right-click command, which Discord shows by name alone. */
  description?: string;
  /** Left out for a slash command. */
  type?: ApplicationCommandType.User | ApplicationCommandType.Message;
  testOnly: boolean;
  options?: any[];
  contexts: InteractionContextType[];
  /** Discord hides the command from members without these until a server changes it. */
  permissionsRequired?: PermissionsString[];
  callback(client: Client, interaction: ChatInputCommandInteraction | ContextMenuCommandInteraction): Promise<void>;
  [PLUGIN_MARK]: { pluginId: string; triggerId: string };
}

function permissionOf(access: TriggerAccess | undefined): { permissionsRequired?: PermissionsString[] } {
  const perm = access?.permission && access.permission !== 'none' ? access.permission : undefined;
  return perm ? { permissionsRequired: [`${perm[0].toUpperCase()}${perm.slice(1)}` as PermissionsString] } : {};
}

function marked<T extends object>(cmd: T, pluginId: string, triggerId: string): BuiltCommand {
  // Not enumerable, so the command payload sent to Discord never carries it.
  Object.defineProperty(cmd, PLUGIN_MARK, { value: { pluginId, triggerId }, enumerable: false });
  return cmd as unknown as BuiltCommand;
}

export function buildCommand(plugin: PluginDef, trigger: SlashCommandTrigger): BuiltCommand {
  return marked({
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
    ...permissionOf(trigger.access),
    callback: (client: Client, interaction: ChatInputCommandInteraction) => runSlashCommand(client, interaction, plugin.id, trigger.id),
  }, plugin.id, trigger.id);
}

export function buildContextMenu(plugin: PluginDef, trigger: ContextMenuTrigger): BuiltCommand {
  return marked({
    name: trigger.name,
    type: trigger.target === 'user' ? ApplicationCommandType.User : ApplicationCommandType.Message,
    testOnly: trigger.testOnly !== false,
    contexts: [InteractionContextType.Guild],
    ...permissionOf(trigger.access),
    callback: (client: Client, interaction: ContextMenuCommandInteraction) => runContextMenu(client, interaction, plugin.id, trigger.id),
  }, plugin.id, trigger.id);
}

export function kindOf(cmd: { type?: number }): CommandKind {
  if (cmd.type === ApplicationCommandType.User) return 'user';
  if (cmd.type === ApplicationCommandType.Message) return 'message';
  return 'slash';
}

/** How a command is named to the bot owner: /hello, or "Save as quote" (right-click on messages). */
export function commandLabel(name: string, kind: CommandKind = 'slash'): string {
  if (kind === 'slash') return `/${name}`;
  return `"${name}" (right-click on ${kind === 'user' ? 'members' : 'messages'})`;
}

const labelOf = (cmd: BuiltCommand): string => commandLabel(cmd.name, kindOf(cmd));

/** Every command the enabled plugins declare, first plugin wins on a shared name. */
export function collectCommands(plugins: PluginDef[] = listPlugins()): { commands: BuiltCommand[]; skipped: string[] } {
  const commands: BuiltCommand[] = [];
  const skipped: string[] = [];
  // The command handler finds a command by name alone, so a name is taken across every kind.
  const taken = new Set<string>();
  for (const plugin of plugins) {
    if (!plugin.enabled) continue;
    for (const trigger of plugin.triggers) {
      if (trigger.type !== 'slashCommand' && trigger.type !== 'contextMenu') continue;
      const cmd = trigger.type === 'slashCommand' ? buildCommand(plugin, trigger) : buildContextMenu(plugin, trigger);
      if (taken.has(trigger.name)) {
        skipped.push(`${labelOf(cmd)} in ${plugin.id} is already used by another plugin`);
        continue;
      }
      taken.add(trigger.name);
      commands.push(cmd);
    }
  }
  return { commands, skipped };
}

/** Command names that other modules already own. */
export function namesOwnedElsewhere(): Map<string, string> {
  const owners = new Map<string, string>();
  for (const cmd of commandsElsewhere()) owners.set(cmd.name, cmd.module);
  return owners;
}

function commandsElsewhere(): Array<{ name: string; module: string; type?: number; testOnly: boolean }> {
  const list: Array<{ name: string; module: string; type?: number; testOnly: boolean }> = [];
  for (const mod of getModuleRegistry().getAllModules()) {
    if (mod.manifest.name === MODULE_NAME) continue;
    for (const cmd of mod.commands ?? []) {
      if (cmd?.name) list.push({ name: cmd.name, module: mod.manifest.name, type: cmd.type, testOnly: !!cmd.testOnly });
    }
  }
  return list;
}

/** Puts plugin commands into this module's registry entry, keeping any non-plugin commands it has. */
export function installCommands(): { installed: BuiltCommand[]; skipped: string[] } {
  const own = getModuleRegistry().getModule(MODULE_NAME);
  if (!own) return { installed: [], skipped: ['The plugin runtime module is not loaded'] };
  const { commands, skipped } = collectCommands();
  const elsewhere = commandsElsewhere();
  const owners = namesOwnedElsewhere();
  const menus = new Map<string, number>();
  for (const cmd of elsewhere) {
    const kind = kindOf(cmd);
    if (kind !== 'slash') menus.set(`${kind}:${cmd.testOnly}`, (menus.get(`${kind}:${cmd.testOnly}`) ?? 0) + 1);
  }
  const installed: BuiltCommand[] = [];
  for (const cmd of commands) {
    const owner = owners.get(cmd.name);
    if (owner) {
      skipped.push(`${labelOf(cmd)} is already a command of the ${owner} module`);
      continue;
    }
    const kind = kindOf(cmd);
    if (kind !== 'slash') {
      const key = `${kind}:${cmd.testOnly}`;
      const used = menus.get(key) ?? 0;
      if (used >= LIMITS.contextMenusMax) {
        skipped.push(`${labelOf(cmd)} was left off: Discord takes at most ${LIMITS.contextMenusMax} right-click commands on ${kind === 'user' ? 'members' : 'messages'} ${cmd.testOnly ? 'in the test server' : 'in all servers'}`);
        continue;
      }
      menus.set(key, used + 1);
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
  /** Labels as commandLabel gives them. */
  registered: string[];
  removed: string[];
  skipped: string[];
  error?: string;
}

const publishedKey = (c: { name: string; testOnly: boolean }, kind: CommandKind): string => `${kind}:${c.name}:${c.testOnly}`;

const DISCORD_TYPE: Record<CommandKind, ApplicationCommandType> = {
  slash: ApplicationCommandType.ChatInput,
  user: ApplicationCommandType.User,
  message: ApplicationCommandType.Message,
};

/** Deletes commands that an earlier publish created and this one no longer has. */
async function deleteStale(client: Client, before: PublishedCommand[], now: BuiltCommand[]): Promise<string[]> {
  const keep = new Set(now.map(c => publishedKey(c, kindOf(c))));
  const stale = before.filter(c => !keep.has(publishedKey(c, c.kind ?? 'slash')));
  if (stale.length === 0) return [];
  const application = await resolveClientApplication(client);
  if (!application) return [];
  const guildId = process.env.GUILD_ID;
  const removed: string[] = [];
  const owners = namesOwnedElsewhere();
  for (const cmd of stale) {
    if (owners.has(cmd.name)) continue;
    const kind = cmd.kind ?? 'slash';
    try {
      const scope = cmd.testOnly ? guildId : undefined;
      if (cmd.testOnly && !scope) continue;
      const existing = scope ? await application.commands.fetch({ guildId: scope }) : await application.commands.fetch();
      const match = existing.find(c => c.name === cmd.name && c.type === DISCORD_TYPE[kind]);
      if (match) {
        await application.commands.delete(match.id, scope);
        removed.push(commandLabel(cmd.name, kind));
      }
    } catch (error) {
      console.warn(`[PluginRuntime] Could not delete ${commandLabel(cmd.name, kind)}:`, error instanceof Error ? error.message : error);
    }
  }
  return removed;
}

/** What Discord sees of a command, to tell whether a publish is needed. */
export function signatureOf(cmd: BuiltCommand): string {
  const base = [cmd.description, cmd.testOnly, cmd.options, cmd.permissionsRequired ?? null];
  return JSON.stringify(cmd.type === undefined ? base : [...base, cmd.type]);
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
  const published: PublishedCommand[] = installed.map(c => {
    const kind = kindOf(c);
    return { name: c.name, testOnly: c.testOnly, pluginId: c[PLUGIN_MARK].pluginId, signature: signatureOf(c), ...(kind === 'slash' ? {} : { kind }) };
  });
  const saved = await setPublished(published);
  if (!saved.ok) skipped.push(`Commands went to Discord, but the publish record was not saved: ${saved.error}`);
  return { ok: true, registered: installed.map(labelOf), removed, skipped };
}

/** Commands whose saved definition differs from what was last published. */
export function unpublishedChanges(): string[] {
  const published = new Map(getPublished().map(c => [`${c.kind ?? 'slash'}:${c.name}`, c]));
  const { commands } = collectCommands();
  const changes: string[] = [];
  for (const cmd of commands) {
    const kind = kindOf(cmd);
    const key = `${kind}:${cmd.name}`;
    const label = commandLabel(cmd.name, kind);
    const old = published.get(key);
    if (!old) changes.push(`${label} is new`);
    else if (old.testOnly !== cmd.testOnly) changes.push(`${label} moved ${cmd.testOnly ? 'to the test server' : 'to all servers'}`);
    else if (old.signature !== signatureOf(cmd)) changes.push(`${label} has ${kind === 'slash' ? 'a new description or options' : 'new settings'}`);
    published.delete(key);
  }
  for (const old of published.values()) changes.push(`${commandLabel(old.name, old.kind ?? 'slash')} was removed`);
  return changes;
}
