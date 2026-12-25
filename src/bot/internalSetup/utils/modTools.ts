import {
  ApplicationCommandType,
  ApplicationIntegrationType,
  Client,
  InteractionContextType,
  MessageContextMenuCommandInteraction,
  MessageFlags,
  PermissionsBitField,
  UserContextMenuCommandInteraction,
} from 'discord.js';
import getLocalCommands from './getLocalCommands';
import { isCommandRunnable } from './commandGate';
import { getConfigProperty } from './configManager';
import { runAsModule } from './moduleHandlers';

export const MOD_TOOLS_NAME = 'Mod Tools';
export const MOD_TOOLS_PANEL_ID = 'mod_tools';
export const MOD_TOOLS_PERMISSIONS = [PermissionsBitField.Flags.ManageMessages];
export const MOD_TOOLS_MAX_BUTTONS = 5;
export const MOD_TOOLS_MAX_DROPDOWN = 25;
export const MOD_TOOLS_PAGE_SIZE = 10;
export const MOD_TOOLS_TARGET_TTL_MS = 15 * 60 * 1000;
export const MOD_TOOLS_TARGET_MAX = 5000;

export type ToolType = ApplicationCommandType.User | ApplicationCommandType.Message;

export interface ToolTarget {
  type: ToolType;
  id: string;
  message?: any;
  user?: any;
  member?: any;
}

export function isStaffTool(command: any): boolean {
  return !!command && command.staffTool === true &&
    (command.type === ApplicationCommandType.User || command.type === ApplicationCommandType.Message);
}

function flatCommands(): any[] {
  const out: any[] = [];
  for (const entry of getLocalCommands()) {
    if (Array.isArray(entry)) out.push(...entry);
    else out.push(entry);
  }
  return out;
}

const byName = (a: any, b: any) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

export function staffToolsOf(type: ToolType): any[] {
  return flatCommands().filter(c => isStaffTool(c) && c.type === type).sort(byName);
}

export function modToolsEntries(tools: any[]): any[] {
  const entries: any[] = [];
  for (const type of [ApplicationCommandType.Message, ApplicationCommandType.User]) {
    const ofType = tools.filter(t => isStaffTool(t) && t.type === type);
    if (ofType.length === 0) continue;
    entries.push({
      name: MOD_TOOLS_NAME,
      type,
      testOnly: ofType.every(t => t.testOnly === true),
      permissionsRequired: MOD_TOOLS_PERMISSIONS,
      integration_types: [ApplicationIntegrationType.GuildInstall],
      contexts: [InteractionContextType.Guild],
      _modToolsEntry: true,
      callback: () => undefined,
    });
  }
  return entries;
}

export function memberMayUse(interaction: any, tool: any): boolean {
  const required = tool.permissionsRequired;
  if (!required || required.length === 0) return true;
  const perms = interaction.memberPermissions;
  if (!perms) return false;
  try {
    return perms.has(PermissionsBitField.resolve(required));
  } catch {
    return false;
  }
}

function isDev(userId: string): boolean {
  const devs = getConfigProperty<(string | number)[]>('DEVS') || [];
  return devs.some(dev => String(dev) === String(userId));
}

export async function fittingTools(client: Client, interaction: any, type: ToolType): Promise<any[]> {
  const testServer = process.env.GUILD_ID || '';
  const candidates = staffToolsOf(type).filter(tool => {
    if (!isCommandRunnable(tool.name).runnable) return false;
    if (tool.testOnly && interaction.guildId !== testServer) return false;
    if (tool.devOnly && !isDev(interaction.user?.id)) return false;
    return memberMayUse(interaction, tool);
  });
  const fits = await Promise.all(candidates.map(async tool => {
    if (typeof tool.fitsTarget !== 'function') return true;
    try {
      return (await runAsModule(tool._moduleName, () => tool.fitsTarget(client, interaction))) === true;
    } catch (error) {
      console.warn(`[ModTools] "${tool.name}" was left out of the list: its check of the target failed:`, error);
      return false;
    }
  }));
  return candidates.filter((_, i) => fits[i]);
}

const targets = new Map<string, { target: ToolTarget; at: number }>();
const targetKey = (type: ToolType, id: string) => `${type}:${id}`;

export function rememberTarget(target: ToolTarget): void {
  const now = Date.now();
  for (const [key, entry] of targets) {
    if (now - entry.at <= MOD_TOOLS_TARGET_TTL_MS && targets.size < MOD_TOOLS_TARGET_MAX) break;
    targets.delete(key);
  }
  const key = targetKey(target.type, target.id);
  targets.delete(key);
  targets.set(key, { target, at: now });
}

export function forgetTargets(): void {
  targets.clear();
}

export function targetOfEntry(interaction: any): ToolTarget | null {
  if (interaction.commandType === ApplicationCommandType.Message && interaction.targetMessage) {
    return { type: ApplicationCommandType.Message, id: interaction.targetId ?? interaction.targetMessage.id, message: interaction.targetMessage };
  }
  if (interaction.commandType === ApplicationCommandType.User && interaction.targetUser) {
    return {
      type: ApplicationCommandType.User,
      id: interaction.targetId ?? interaction.targetUser.id,
      user: interaction.targetUser,
      member: interaction.targetMember ?? null,
    };
  }
  return null;
}

// A restart or another process may get the press, so a target missing from the store is fetched again.
export async function findTarget(client: Client, press: any, type: ToolType, id: string): Promise<ToolTarget | null> {
  const stored = targets.get(targetKey(type, id));
  if (stored && Date.now() - stored.at <= MOD_TOOLS_TARGET_TTL_MS) return stored.target;
  try {
    if (type === ApplicationCommandType.Message) {
      const message = await press.channel?.messages?.fetch(id);
      if (!message) return null;
      const target: ToolTarget = { type, id, message };
      rememberTarget(target);
      return target;
    }
    const user = await (client as any).users.fetch(id);
    if (!user) return null;
    const member = press.guild ? await press.guild.members.fetch(id).catch(() => null) : null;
    const target: ToolTarget = { type, id, user, member };
    rememberTarget(target);
    return target;
  } catch (error) {
    console.warn(`[ModTools] The right-clicked ${type === ApplicationCommandType.Message ? 'message' : 'member'} could not be read again:`, error);
    return null;
  }
}

export function asContextMenu(press: any, commandName: string, target: ToolTarget): any {
  const isMessage = target.type === ApplicationCommandType.Message;
  const own: Record<PropertyKey, unknown> = {
    commandName,
    commandType: target.type,
    targetId: target.id,
    targetMessage: isMessage ? target.message : undefined,
    targetUser: isMessage ? undefined : target.user,
    targetMember: isMessage ? undefined : target.member,
    customId: undefined,
    message: undefined,
    values: undefined,
    componentType: undefined,
    isCommand: () => true,
    isContextMenuCommand: () => true,
    isMessageContextMenuCommand: () => isMessage,
    isUserContextMenuCommand: () => !isMessage,
    isChatInputCommand: () => false,
    isAutocomplete: () => false,
    isButton: () => false,
    isMessageComponent: () => false,
    isAnySelectMenu: () => false,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
    isRepliable: () => true,
  };
  const proto = isMessage ? MessageContextMenuCommandInteraction.prototype : UserContextMenuCommandInteraction.prototype;
  return new Proxy(press, {
    get(t, prop) {
      if (Object.prototype.hasOwnProperty.call(own, prop)) return own[prop];
      const value = Reflect.get(t, prop, t);
      return typeof value === 'function' ? value.bind(t) : value;
    },
    has(t, prop) {
      return Object.prototype.hasOwnProperty.call(own, prop) || prop in t;
    },
    getPrototypeOf: () => proto,
  });
}

export const MOD_TOOLS_TEXTS = {
  pick: (isMessage: boolean) => `-# Pick a tool for this ${isMessage ? 'message' : 'member'}.`,
  none: (isMessage: boolean) => `No tool fits this ${isMessage ? 'message' : 'member'}.`,
  outOfDate: 'This list is out of date. Right-click again to use it.',
  noRights: 'You do not have the permissions this tool needs.',
  gone: 'This tool is not available any more. Right-click again to see the current list.',
  rightClickOnly: 'Mod Tools opens from a right-click on a message or a member in Discord.',
  serversOnly: 'Mod Tools works in servers only.',
};

export async function tellPress(press: any, content: string): Promise<void> {
  try {
    if (press.replied || press.deferred) await press.followUp({ content, flags: MessageFlags.Ephemeral });
    else await press.reply({ content, flags: MessageFlags.Ephemeral });
  } catch (error) {
    console.error('[ModTools] Could not answer the press:', error);
  }
}
