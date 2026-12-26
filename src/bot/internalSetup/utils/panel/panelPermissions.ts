// Panel Permissions - Handles permission checking for panels

import { PermissionFlagsBits, PermissionsBitField, type PermissionResolvable } from 'discord.js';
import { PanelOptions, PanelContext } from '../../../types/panelTypes';
import { loadCredentials } from '../../../../utils/envLoader';
import { getConfigProperty } from '../configManager';
import { AsyncLocalStorage } from 'async_hooks';

const originScope = new AsyncLocalStorage<'request' | 'dev-site'>();

/** NB15 decision 3: runs a request row's action; its web UI contexts carry fromRequest. */
export function runFromRequest<T>(fn: () => T): T {
  return originScope.run('request', fn);
}

/** Runs an action of a dev the devs' site signed in; its web UI contexts carry fromDevSite. */
export function runFromDevSite<T>(fn: () => T): T {
  return originScope.run('dev-site', fn);
}

export const isFromRequest = (): boolean => originScope.getStore() === 'request';
export const isFromDevSite = (): boolean => originScope.getStore() === 'dev-site';

export function isDevUser(userId: string): boolean {
  const devs = getConfigProperty<(string | number)[]>('DEVS') || [];
  return devs.some(dev => String(dev) === String(userId));
}

/**
 * Check if a user has permission to access a panel
 */
export function checkPanelPermissions(panel: PanelOptions, context: PanelContext): boolean {
  // Web-UI access - check using accessMethod (more reliable than checking interaction)
  // Web-UI may have a mock interaction for modal support, so we can't rely on !interaction
  if (context.accessMethod === 'web_ui') {
    if (context.fromDevSite) return isDevUser(context.userId);
    return checkWebUIPermissions(panel, context.userId, context.fromRequest === true);
  }

  // Discord interaction - check guild and permissions
  return checkDiscordPermissions(panel, context);
}

/**
 * Check Web-UI specific permissions (no Discord interaction).
 * The local socket's 'web-ui-owner' passes; any other user here is the member site's, which opens no system-scope or dev-only
 * panel (webui-rework PLAN.md section 1); webMemberRefusal reads the member's own permissions and roles.
 */
function checkWebUIPermissions(panel: PanelOptions, userId: string, fromRequest: boolean): boolean {
  // 'web-ui-owner' comes only over the bot's local socket (smdb, the manager's Bot settings): full access. A request row from another machine gets no such pass.
  if (userId === 'web-ui-owner' && !fromRequest) {
    return true;
  }

  if (userId !== 'web-ui-owner' && (panel.devOnly || panel.panelScope === 'system')) {
    return false;
  }

  if (panel.devOnly || panel.panelScope === 'system') {
    const devs = getConfigProperty<(string | number)[]>('DEVS') || [];
    const userIdStr = String(userId);
    const isDevUser = devs.some(dev => String(dev) === userIdStr);

    if (!isDevUser) {
      return false;
    }
  }

  // User whitelist check
  if (panel.allowedUsers && !panel.allowedUsers.includes(userId)) {
    return false;
  }

  return true;
}

/**
 * Check Discord interaction permissions
 */
function checkDiscordPermissions(panel: PanelOptions, context: PanelContext): boolean {
  const { interaction, userId, guildId } = context;

  if (!interaction) return false;

  const isSystemPanel = panel.panelScope === 'system';

  // Check if panel requires guild context (system-scope, requiredPermissions, or allowedRoles)
  const requiresGuildContext = isSystemPanel ||
    (panel.requiredPermissions && panel.requiredPermissions.length > 0) ||
    (panel.allowedRoles && panel.allowedRoles.length > 0);

  // If panel requires guild context, we need guild and member
  if (requiresGuildContext && (!interaction.guild || !interaction.member)) {
    return false;
  }

  // System-scope panels are strictly main-guild-only
  if (isSystemPanel) {
    const credentials = loadCredentials();
    const mainGuildId = credentials.MAIN_GUILD_ID || credentials.GUILD_ID;

    if (guildId !== mainGuildId) {
      console.log(`[PanelPermissions] System-scope panel ${panel.id} accessed from guild ${guildId}, but main guild is ${mainGuildId}.`);
      return false;
    }
  }

  if (panel.devOnly) {
    const devs = getConfigProperty<(string | number)[]>('DEVS') || [];
    const userIdStr = String(userId);
    const isDevUser = devs.some(dev => String(dev) === userIdStr);

    if (!isDevUser) {
      return false;
    }
  }

  // Permission check (only if guild context available)
  if (panel.requiredPermissions && interaction.memberPermissions) {
    for (const permission of panel.requiredPermissions) {
      if (!interaction.memberPermissions.has(permission)) {
        return false;
      }
    }
  }

  // User whitelist check
  if (panel.allowedUsers && !panel.allowedUsers.includes(userId)) {
    return false;
  }

  if (panel.allowedRoles && panel.allowedRoles.length > 0 && !holdsOneRole(interaction.member, panel.allowedRoles)) {
    return false;
  }

  return true;
}

/** A cached GuildMember keeps its roles in roles.cache; an interaction's raw member lists role ids. */
function holdsOneRole(member: unknown, roleIds: string[]): boolean {
  const roles = (member as { roles?: unknown } | null | undefined)?.roles;
  if (Array.isArray(roles)) return roleIds.some(id => roles.includes(id));
  const cache = (roles as { cache?: { has(id: string): boolean } } | undefined)?.cache;
  return !!cache && roleIds.some(id => cache.has(id));
}

export const MEMBER_PANEL_TEXTS = {
  system: "This panel changes the bot for every server, so the member site does not open it; the bot's developers open it in the main server in Discord, on their own site or with smdb on the bot's machine. Nothing was run.",
  devOnly: "This panel is for the bot's developers and opens only in Discord, on the developers' site or with smdb on the bot's machine; nothing was run.",
  notDev: "This account is not in the bot's dev list; nothing was run.",
  noServer: 'This panel needs a server to run in; nothing was run.',
  notMember: 'Your Discord account is not a member of this server; nothing was run.',
  notAdmin: "Only this server's administrators and its owner open its panels on the web, and the bot does not see Administrator on your account there; nothing was run.",
  missing: (names: string) => `This panel needs the ${names} permission in this server, which your account does not have there; nothing was run.`,
  roles: 'This panel is open only to members who hold one of its roles in this server, and your account holds none of them; nothing was run.',
  cantConfirm: (why: string) => `Can't confirm your permissions in this server: the bot could not read your membership there (${why}). Nothing was run; try again in a moment.`,
};

const MEMBER_FETCH_MS = 5000;
const UNKNOWN_MEMBER = 10007;

function permissionNames(permission: PermissionResolvable): string {
  try {
    return new PermissionsBitField(permission).toArray().join(', ') || String(permission);
  } catch {
    return String(permission);
  }
}

function fetchMember(guild: any, userId: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer from Discord within ${MEMBER_FETCH_MS / 1000} s`)), MEMBER_FETCH_MS);
    (timer as any).unref?.();
    Promise.resolve(guild.members.fetch(userId)).then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); },
    );
  });
}

/**
 * The member site's checks of a panel for the acting user, as Discord makes them (webui-rework PLAN.md section 1, D6):
 * no system-scope or dev-only panel; the member read from the bot's own connection, with Administrator (the member
 * site's admin test), every requiredPermissions entry and one of allowedRoles when the panel names any. The refusal
 * text, or null when the panel may run; the local socket's 'web-ui-owner' is not checked here. From the devs' site the
 * one check is the dev list.
 */
export async function webMemberRefusal(panel: PanelOptions, context: PanelContext): Promise<string | null> {
  if (context.accessMethod !== 'web_ui') return null;
  if (context.fromDevSite) return isDevUser(context.userId) ? null : MEMBER_PANEL_TEXTS.notDev;
  if (context.userId === 'web-ui-owner') return null;
  if (panel.panelScope === 'system') return MEMBER_PANEL_TEXTS.system;
  if (panel.devOnly) return MEMBER_PANEL_TEXTS.devOnly;
  if (!context.guildId) return MEMBER_PANEL_TEXTS.noServer;
  const guild = (context.client as any)?.guilds?.cache?.get(context.guildId);
  if (!guild) return MEMBER_PANEL_TEXTS.cantConfirm('the bot does not see this server right now');
  let member: any;
  try {
    member = await fetchMember(guild, context.userId);
  } catch (error) {
    if ((error as { code?: unknown })?.code === UNKNOWN_MEMBER) return MEMBER_PANEL_TEXTS.notMember;
    return MEMBER_PANEL_TEXTS.cantConfirm(error instanceof Error ? error.message : String(error));
  }
  if (!member) return MEMBER_PANEL_TEXTS.notMember;
  const has = (permission: PermissionResolvable) => member.permissions?.has?.(permission) === true;
  const missing = (panel.requiredPermissions ?? []).filter(p => !has(p));
  if (missing.length > 0) return MEMBER_PANEL_TEXTS.missing(missing.map(permissionNames).join(', '));
  if (!has(PermissionFlagsBits.Administrator)) return MEMBER_PANEL_TEXTS.notAdmin;
  if (panel.allowedRoles && panel.allowedRoles.length > 0 && !holdsOneRole(member, panel.allowedRoles)) return MEMBER_PANEL_TEXTS.roles;
  return null;
}
