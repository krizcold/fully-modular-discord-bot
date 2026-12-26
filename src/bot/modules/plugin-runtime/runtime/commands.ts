/** Builds slash and right-click commands from plugin triggers and keeps them in step with Discord on publish. */
import {
  ApplicationCommand,
  ApplicationCommandOptionType,
  ApplicationCommandType,
  ChatInputCommandInteraction,
  Client,
  ContextMenuCommandInteraction,
  InteractionContextType,
  PermissionsBitField,
  PermissionsString,
} from 'discord.js';
import areCommandsDifferent from '@internal/utils/areCommandsDifferent';
import { INTERNAL_MODULE, moduleOfCommand } from '@internal/utils/componentKey';
import getLocalCommands from '@internal/utils/getLocalCommands';
import { getModuleRegistry } from '@internal/utils/moduleRegistry';
import { reRegisterSlashCommands } from '@internal/utils/commandUtils';
import { resolveClientApplication } from '@internal/utils/clientApplication';
import { MOD_TOOLS_NAME, isStaffTool, modToolsEntries } from '@internal/utils/modTools';
import { LIMITS } from '../engine/limits';
import { ContextMenuTrigger, OptionType, PluginDef, SlashCommandTrigger, TriggerAccess } from '../engine/types';
import { CommandKind, getPublished, listPlugins, MODULE_NAME, pluginListRead, PublishedCommand, setPublished } from './store';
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

/** Command names that the bot itself or another module already has, each with whose it is in words. */
export function namesOwnedElsewhere(): Map<string, string> {
  const owners = new Map<string, string>();
  for (const cmd of commandsElsewhere()) owners.set(cmd.name, cmd.module === INTERNAL_MODULE ? 'the bot itself' : `the ${cmd.module} module`);
  return owners;
}

function commandsElsewhere(): Array<{ name: string; module: string; type?: number; testOnly: boolean; staffTool: boolean }> {
  return getLocalCommands()
    .map(cmd => ({ name: cmd.name, module: moduleOfCommand(cmd), type: cmd.type, testOnly: !!cmd.testOnly, staffTool: isStaffTool(cmd) }))
    .filter(cmd => cmd.module !== MODULE_NAME);
}

/** Puts plugin commands into this module's registry entry, keeping any non-plugin commands it has. */
export function installCommands(): { installed: BuiltCommand[]; skipped: string[] } {
  const own = getModuleRegistry().getModule(MODULE_NAME);
  if (!own) return { installed: [], skipped: ['The plugin runtime module is not loaded'] };
  const { commands, skipped } = collectCommands();
  const elsewhere = commandsElsewhere();
  const owners = namesOwnedElsewhere();
  const menus = new Map<string, number>();
  const entries = [...elsewhere.filter(cmd => !cmd.staffTool), ...modToolsEntries(elsewhere.filter(cmd => cmd.staffTool))];
  for (const cmd of entries) {
    const kind = kindOf(cmd);
    if (kind !== 'slash') menus.set(`${kind}:${cmd.testOnly}`, (menus.get(`${kind}:${cmd.testOnly}`) ?? 0) + 1);
  }
  const installed: BuiltCommand[] = [];
  for (const cmd of commands) {
    if (kindOf(cmd) !== 'slash' && cmd.name === MOD_TOOLS_NAME) {
      skipped.push(`${labelOf(cmd)} was left off: "${MOD_TOOLS_NAME}" is reserved for the bot's staff tools`);
      continue;
    }
    const owner = owners.get(cmd.name);
    if (owner) {
      skipped.push(`${labelOf(cmd)} is already a command of ${owner}`);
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
  own.commandsUnknown = !pluginListRead();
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

/** What Discord holds of a command, as the application's command list gives it. */
export interface HeldCommand {
  id: string;
  name: string;
  type: ApplicationCommandType;
  description?: string;
  options?: ReadonlyArray<{ name: string; type: number; required?: boolean }>;
}

/** The commands Discord holds for the application: in all servers, and in the test server when one is set. */
interface HeldLists {
  global: HeldCommand[];
  /** Null when no test server is set, or its list could not be read during the sync. */
  test: HeldCommand[] | null;
}

type Application = NonNullable<Awaited<ReturnType<typeof resolveClientApplication>>>;

async function readHeld(application: Application, serverUnread: string | undefined): Promise<HeldLists> {
  const guildId = process.env.GUILD_ID;
  const global = [...(await application.commands.fetch()).values()] as unknown as HeldCommand[];
  const test = guildId && !serverUnread ? [...(await application.commands.fetch({ guildId })).values()] as unknown as HeldCommand[] : null;
  return { global, test };
}

const heldIn = (held: HeldLists, testOnly: boolean): HeldCommand[] | null => (testOnly ? held.test : held.global);

const findHeld = (list: HeldCommand[] | null, name: string, kind: CommandKind): HeldCommand | undefined =>
  list?.find(c => c.name === name && c.type === DISCORD_TYPE[kind]);

/** Whether Discord holds the command as this publish sent it, by the comparison registerCommands uses to decide on an edit. */
export function holdsAsSent(held: HeldCommand, cmd: BuiltCommand): boolean {
  return !areCommandsDifferent(held as unknown as ApplicationCommand, payloadOf(cmd));
}

/** The payload registerCommands sends for a command (its commandRegistration), so the check compares what it compares. */
export function payloadOf(cmd: BuiltCommand): any {
  const { callback: _c, testOnly: _t, permissionsRequired, ...rest } = cmd;
  const payload: any = JSON.parse(JSON.stringify(rest));
  if (kindOf(cmd) === 'slash') {
    payload.description = cmd.testOnly ? `[TEST] ${cmd.description}` : cmd.description;
    payload.options = cmd.options ?? [];
  } else {
    delete payload.description;
    delete payload.options;
  }
  payload.default_member_permissions = permissionsRequired?.length ? String(PermissionsBitField.resolve(permissionsRequired)) : null;
  return payload;
}

/**
 * Deletes commands that an earlier publish created and this one no longer has. Answers the ones removed, and the
 * ones still to remove: their delete failed or could not be tried, so they stay in the record for the next publish.
 */
async function deleteStale(application: Application | null, held: HeldLists | null, before: PublishedCommand[], now: BuiltCommand[], skipped: string[], serverUnread: string | undefined): Promise<{ removed: string[]; left: PublishedCommand[] }> {
  const keep = new Set(now.map(c => publishedKey(c, kindOf(c))));
  const stale = before.filter(c => !keep.has(publishedKey(c, c.kind ?? 'slash')));
  const removed: string[] = [];
  const left: PublishedCommand[] = [];
  // A staff tool stands in the Mod Tools entry, so it holds none under its own name.
  const entriesElsewhere = new Set(commandsElsewhere().filter(c => !c.staffTool).map(c => publishedKey(c, kindOf(c))));
  const stay = (cmd: PublishedCommand, why: string) => {
    left.push({ ...cmd, removing: true });
    skipped.push(`${commandLabel(cmd.name, cmd.kind ?? 'slash')} is still on Discord: ${why}. Publish again to remove it.`);
  };
  for (const cmd of stale) {
    const kind = cmd.kind ?? 'slash';
    if (entriesElsewhere.has(publishedKey(cmd, kind))) continue;
    if (kind !== 'slash' && cmd.name === MOD_TOOLS_NAME) continue;
    if (!application || !held) {
      stay(cmd, 'the bot could not read its commands on Discord');
      continue;
    }
    const list = heldIn(held, cmd.testOnly);
    if (!list && serverUnread) {
      left.push({ ...cmd, removing: true });
      skipped.push(`${commandLabel(cmd.name, kind)} was not removed from Discord: ${serverUnread}. After that, publish again.`);
      continue;
    }
    if (!list) {
      stay(cmd, 'it is in the test server and GUILD_ID is not set');
      continue;
    }
    const match = findHeld(list, cmd.name, kind);
    if (!match) continue;
    try {
      await application.commands.delete(match.id, cmd.testOnly ? process.env.GUILD_ID : undefined);
      removed.push(commandLabel(cmd.name, kind));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`[PluginRuntime] Could not delete ${commandLabel(cmd.name, kind)}: ${reason}`);
      stay(cmd, `Discord refused the delete (${reason})`);
    }
  }
  return { removed, left };
}

/** What Discord sees of a command, to tell whether a publish is needed. */
export function signatureOf(cmd: BuiltCommand): string {
  const base = [cmd.description, cmd.testOnly, cmd.options, cmd.permissionsRequired ?? null];
  return JSON.stringify(cmd.type === undefined ? base : [...base, cmd.type]);
}

const toPublished = (c: BuiltCommand, signature: string | undefined): PublishedCommand => {
  const kind = kindOf(c);
  return { name: c.name, testOnly: c.testOnly, pluginId: c[PLUGIN_MARK].pluginId, ...(signature === undefined ? {} : { signature }), ...(kind === 'slash' ? {} : { kind }) };
};

/** Rebuilds plugin commands, syncs them with Discord, and records as published only what Discord then holds. */
export async function publishCommands(client: Client): Promise<PublishResult> {
  const before = getPublished();
  const { installed, skipped } = installCommands();
  const synced = await reRegisterSlashCommands(client, { runOrphanCleanup: false, context: 'plugin' });
  if (synced === null) {
    return { ok: false, registered: [], removed: [], skipped, error: 'Discord did not accept the command update, so nothing was published. Check that the bot is online and GUILD_ID is set, then publish again.' };
  }
  const application = await resolveClientApplication(client).catch(() => null);
  let held: HeldLists | null = null;
  let readError = 'the bot could not reach its application on Discord';
  if (application) {
    try {
      held = await readHeld(application, synced.serverUnread);
    } catch (error) {
      readError = error instanceof Error ? error.message : String(error);
    }
  }
  if (!application || !held) {
    return {
      ok: false,
      registered: [],
      removed: [],
      skipped,
      error: `The commands were sent to Discord, but the bot could not read back which ones Discord holds (${readError}), so it can't confirm the publish. Publish again to check.`,
    };
  }
  const { removed, left } = await deleteStale(application, held, before, installed, skipped, synced.serverUnread);
  const beforeByKey = new Map(before.map(c => [publishedKey(c, c.kind ?? 'slash'), c]));
  const published: PublishedCommand[] = [];
  const registered: string[] = [];
  for (const cmd of installed) {
    const kind = kindOf(cmd);
    const list = heldIn(held, cmd.testOnly);
    const match = findHeld(list, cmd.name, kind);
    if (!list && synced.serverUnread) {
      const old = beforeByKey.get(publishedKey(cmd, kind));
      if (old) published.push(old);
      skipped.push(`${labelOf(cmd)} was not sent to Discord: ${synced.serverUnread}. After that, publish again.`);
      continue;
    }
    if (!list) {
      skipped.push(`${labelOf(cmd)} is not on Discord: it is for the test server and GUILD_ID is not set`);
      continue;
    }
    if (!match) {
      skipped.push(`${labelOf(cmd)} is not on Discord: Discord did not take it, or the bot's test mode keeps it out. The bot log says which.`);
      continue;
    }
    if (!holdsAsSent(match, cmd)) {
      const old = beforeByKey.get(publishedKey(cmd, kind));
      published.push(toPublished(cmd, old?.signature ?? 'not-synced'));
      skipped.push(`${labelOf(cmd)} is on Discord, but Discord did not take its new description, options or permission. The bot log says why.`);
      continue;
    }
    published.push(toPublished(cmd, signatureOf(cmd)));
    registered.push(labelOf(cmd));
  }
  published.push(...left);
  const saved = await setPublished(published);
  if (!saved.ok) skipped.push(`Commands went to Discord, but the publish record was not saved: ${saved.error}`);
  else if (saved.pending) skipped.push('Commands went to Discord; the publish record is not confirmed as saved yet; reload in a moment to check.');
  return { ok: true, registered, removed, skipped };
}

/** Commands whose saved definition differs from what was last published. */
export function unpublishedChanges(): string[] {
  const record = getPublished();
  const published = new Map(record.filter(c => !c.removing).map(c => [`${c.kind ?? 'slash'}:${c.name}`, c]));
  const { commands } = collectCommands();
  const changes: string[] = [];
  for (const old of record) if (old.removing) changes.push(`${commandLabel(old.name, old.kind ?? 'slash')} was removed and is still on Discord`);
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
