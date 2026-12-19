// OAuth Middleware - Request authentication and authorization middleware

import { Request, Response, NextFunction } from 'express';
import { DiscordGuild, DiscordUser, isGuildWebUIEnabled, isOAuthConfigured } from './oauthConfig';
import { hasGuildAccess } from './permissionChecker';
import { refreshUserGuilds, type GuildListUnreadable } from './guildPermissionRefresher';

// Canonical signature over the access-relevant guild fields, sorted by id so
// ordering differences from Discord's API don't look like a change. Used to
// decide whether the refreshed user needs to be persisted back to the session.
function guildsSignature(guilds: DiscordGuild[] | undefined): string {
  if (!guilds || guilds.length === 0) return '';
  return guilds
    .map(g => `${g.id}:${g.permissions}:${g.owner ? 1 : 0}`)
    .sort()
    .join('|');
}

/**
 * Persist a refreshed user into the current session in place, only when its tokens or guild access changed.
 * Never req.login(): passport regenerates the session id on every login, which races parallel requests and
 * mints a new session file per refresh.
 */
export function saveRefreshedUser(req: Request, user: DiscordUser, refreshedUser: DiscordUser): Promise<void> {
  const tokensChanged = refreshedUser.accessToken !== user.accessToken
    || refreshedUser.tokenExpiresAt !== user.tokenExpiresAt;
  const guildsChanged = guildsSignature(refreshedUser.guilds) !== guildsSignature(user.guilds);
  (req as any).user = refreshedUser;
  if (!tokensChanged && !guildsChanged) return Promise.resolve();
  const sess = req.session as any;
  if (sess && sess.passport) sess.passport.user = refreshedUser;
  return new Promise((resolve, reject) => req.session.save(err => err ? reject(err) : resolve()));
}

/**
 * Middleware: Require the Guild Web-UI to be currently enabled AND OAuth configured.
 * Evaluated at request time so credentials can be added / removed via the
 * Credentials panel without restarting the bot.
 */
export function requireGuildWebUIEnabled(req: Request, res: Response, next: NextFunction): void {
  if (!isGuildWebUIEnabled()) {
    res.status(503).json({
      success: false,
      code: 'guild-webui-disabled',
      error: "The member page is off: ENABLE_GUILD_WEBUI is not true. Set it to true, and the Discord sign-in settings in the bot manager's Bot settings, or in /data/.env on a bot without a manager."
    });
    return;
  }
  if (!isOAuthConfigured()) {
    res.status(503).json({
      success: false,
      code: 'guild-webui-disabled',
      error: 'Guild Web-UI is enabled but OAuth credentials are incomplete. Check DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET, and OAUTH_CALLBACK_URL.'
    });
    return;
  }
  next();
}

/**
 * Extend Express types
 */
declare global {
  namespace Express {
    interface User extends DiscordUser {}
  }
}

/**
 * Middleware: Require OAuth authentication
 * Redirects to /auth/discord if not authenticated
 */
export function requireOAuth(req: Request, res: Response, next: NextFunction): void {
  if (req.isAuthenticated()) {
    return next();
  }

  res.status(401).json({
    success: false,
    error: 'Authentication required',
    redirectTo: '/auth/discord'
  });
  return;
}

/**
 * Whether the session's user is the server's owner or has Administrator there, by their Discord guild list refreshed
 * with its cache and saved back to the session in place. Rejects with GuildListUnreadable when Discord gives no list.
 */
export async function checkGuildAdmin(req: Request, guildId: string): Promise<boolean> {
  const user = req.user as DiscordUser;
  const refreshedUser = await refreshUserGuilds(user);
  await saveRefreshedUser(req, user, refreshedUser).catch(error => {
    console.error('[GuildAccess] Could not save the refreshed server list to the session:', error instanceof Error ? error.message : error);
  });
  return hasGuildAccess(refreshedUser, guildId);
}

export const GUILD_LIST_TEXTS = {
  signedOut: 'Discord no longer accepts your sign-in here, so nothing was done. Sign in with Discord again.',
  cantConfirm: (reason: string) => `Can't confirm your role in your Discord servers: the bot could not read your server list from Discord (${reason}). Nothing was done; try again in a moment.`,
};

/** Answers a request whose Discord server list could not be read, ending the session on a refused sign-in; false for any other error. */
export function answerGuildListError(req: Request, res: Response, error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== 'GuildListUnreadable') return false;
  const unreadable = error as GuildListUnreadable;
  res.setHeader('Cache-Control', 'no-store');
  if (!unreadable.signedOut) {
    res.status(503).json({ success: false, error: GUILD_LIST_TEXTS.cantConfirm(unreadable.message) });
    return true;
  }
  const answer = () => { res.status(401).json({ success: false, error: GUILD_LIST_TEXTS.signedOut, redirectTo: '/auth/discord' }); };
  if (typeof req.logout === 'function') {
    req.logout(logoutError => {
      if (logoutError) console.error('[GuildAccess] Could not end the session Discord refused:', logoutError.message);
      answer();
    });
  } else {
    answer();
  }
  return true;
}

/**
 * Middleware: Require guild access
 * Validates user has admin permissions for the specified guild
 * Guild ID can come from query, body, or params
 * Refreshes user permissions from Discord API before validating
 */
export function requireGuildAccess(req: Request, res: Response, next: NextFunction): void {
  if (!req.isAuthenticated()) {
    res.status(401).json({
      success: false,
      error: 'Authentication required'
    });
    return;
  }

  // Extract guild ID from request (try multiple sources)
  const guildId = req.params.guildId || req.query.guildId || req.body.guildId;

  if (!guildId) {
    res.status(400).json({
      success: false,
      error: 'Guild ID required'
    });
    return;
  }

  checkGuildAdmin(req, String(guildId)).then(admin => {
    if (!admin) {
      res.status(403).json({
        success: false,
        error: 'Access denied - you must be an administrator of this guild'
      });
      return;
    }
    next();
  }, error => {
    if (!answerGuildListError(req, res, error)) next(error);
  });
}

/**
 * Middleware: Optional OAuth (doesn't require authentication)
 * Adds user to request if authenticated, but allows unauthenticated access
 */
export function optionalOAuth(req: Request, res: Response, next: NextFunction): void {
  // Always proceed, authentication is optional
  next();
}
