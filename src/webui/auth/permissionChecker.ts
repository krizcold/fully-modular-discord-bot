// Permission Checker - a member's role in a server, from the session's Discord guild list and the bot's own connection

import { DiscordUser } from './oauthConfig';

/** A member's role in a server they share with the bot (webui-rework PLAN.md section 1). */
export type MemberRole = 'owner' | 'admin' | 'member';

/**
 * Get list of guild IDs the user has admin access to
 */
export function getUserAdminGuilds(user: DiscordUser): string[] {
  if (!user.guilds) {
    return [];
  }

  const ADMINISTRATOR = BigInt(0x8); // Administrator permission bit

  const adminGuilds = user.guilds.filter(guild => {
    if (guild.owner) return true;
    // Discord returns the bitfield as a string for newer apps (value can exceed Number.MAX_SAFE_INTEGER).
    // Normalize via BigInt for correctness on large values.
    try {
      const perms = typeof guild.permissions === 'bigint'
        ? guild.permissions
        : BigInt(guild.permissions as string | number);
      return (perms & ADMINISTRATOR) === ADMINISTRATOR;
    } catch {
      return false;
    }
  });

  return adminGuilds.map(guild => guild.id);
}

/**
 * Check if user has admin access to a specific guild: its owner or Administrator there
 */
export function hasGuildAccess(user: DiscordUser, guildId: string): boolean {
  return getUserAdminGuilds(user).includes(guildId);
}

/**
 * The owner is who the bot's own connection names (botOwnerId); Discord's owner flag in the session's list only
 * counts as admin, since it lags an ownership transfer by up to the list's cache time.
 */
export function memberRoleIn(user: DiscordUser, guildId: string, botOwnerId: string | null | undefined): MemberRole {
  if (typeof botOwnerId === 'string' && botOwnerId === user.id) return 'owner';
  return hasGuildAccess(user, guildId) ? 'admin' : 'member';
}
