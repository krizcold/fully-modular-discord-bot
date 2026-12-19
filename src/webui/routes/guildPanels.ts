// Guild Panel Routes - Panel API for guild-specific Web-UI with OAuth

import { Router, Request, Response } from 'express';
import { BotManager } from '../botManager';
import { answerGuildListError, requireOAuth, saveRefreshedUser } from '../auth/oauthMiddleware';
import { DiscordUser } from '../auth/oauthConfig';
import { refreshUserGuilds } from '../auth/guildPermissionRefresher';
import { hasGuildAccess as permHasGuildAccess, memberRoleIn } from '../auth/permissionChecker';
import { sendPanelOp } from './panelRequestRoute';
import { resolveDataBackend } from '../../utils/envLoader';
import { memberServerList, realMemberDeps } from '../utils/memberGuilds';

async function refreshAndSaveUser(req: Request, user: DiscordUser): Promise<DiscordUser> {
  const refreshedUser = await refreshUserGuilds(user);
  await saveRefreshedUser(req, user, refreshedUser);
  return refreshedUser;
}

export function createGuildPanelRoutes(botManager: BotManager): Router {
  const router = Router();

  /**
   * Validate panel ID format
   */
  function validatePanelId(panelId: string): boolean {
    return typeof panelId === 'string' &&
           /^[a-zA-Z0-9._-]+$/.test(panelId) &&
           panelId.length > 0 &&
           panelId.length < 100;
  }

  /**
   * Validate guild ID format (Discord snowflake)
   */
  function validateGuildId(guildId: string): boolean {
    return typeof guildId === 'string' &&
           /^[0-9]+$/.test(guildId) &&
           guildId.length >= 17 &&
           guildId.length <= 19;
  }

  /**
   * GET /guild/api/panels/list
   * The server's panels for its admins and its owner: no system panel and no dev-only one
   */
  router.get('/list', requireOAuth, async (req: Request, res: Response) => {
    try {
      const guildId = req.query.guildId as string;
      const user = req.user as DiscordUser;

      if (!guildId || !validateGuildId(guildId)) {
        res.status(400).json({
          success: false,
          error: 'Valid guild ID is required'
        });
        return;
      }

      const refreshedUser = await refreshAndSaveUser(req, user);
      if (!permHasGuildAccess(refreshedUser, guildId)) {
        res.status(403).json({
          success: false,
          error: 'Access denied: You do not have administrator access to this guild'
        });
        return;
      }

      await sendPanelOp(botManager, res, {
        op: 'panel:list', guildId, payload: {}, audience: 'member', userId: user.id,
        success: reply => ({
          panels: (reply.panels || []).filter((p: any) => (p.scope === 'guild' || !p.scope) && !p.devOnly),
          guildId,
        }),
        failureText: 'Failed to get panel list',
      });
    } catch (error) {
      if (answerGuildListError(req, res, error)) return;
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: `Failed to get panel list: ${errorMessage}`
      });
    }
  });

  /**
   * POST /guild/api/panels/execute
   * Execute a server's panel for its admins and its owner
   */
  router.post('/execute', requireOAuth, async (req: Request, res: Response) => {
    try {
      const { panelId, guildId, channelId } = req.body;
      const user = req.user as DiscordUser;

      if (!panelId || !validatePanelId(panelId)) {
        res.status(400).json({
          success: false,
          error: 'Invalid panel ID format'
        });
        return;
      }

      if (!guildId || !validateGuildId(guildId)) {
        res.status(400).json({
          success: false,
          error: 'Invalid guild ID format'
        });
        return;
      }

      const refreshedUser = await refreshAndSaveUser(req, user);
      if (!permHasGuildAccess(refreshedUser, guildId)) {
        res.status(403).json({
          success: false,
          error: 'Access denied: You do not have administrator access to this guild'
        });
        return;
      }

      await sendPanelOp(botManager, res, {
        op: 'panel:execute', guildId, audience: 'member', userId: user.id,
        payload: { panelId, userId: user.id, channelId: channelId || null },
        success: reply => ({ panel: reply.data ?? null }), failureText: 'Failed to execute panel',
      });
    } catch (error) {
      if (answerGuildListError(req, res, error)) return;
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: `Failed to execute panel: ${errorMessage}`
      });
    }
  });

  /**
   * POST /guild/api/panels/button
   * Handle button interaction in a server's panel
   */
  router.post('/button', requireOAuth, async (req: Request, res: Response) => {
    try {
      const { panelId, buttonId, guildId, channelId } = req.body;
      const user = req.user as DiscordUser;

      if (!panelId || !validatePanelId(panelId)) {
        res.status(400).json({
          success: false,
          error: 'Invalid panel ID format'
        });
        return;
      }

      if (!buttonId || !validatePanelId(buttonId)) {
        res.status(400).json({
          success: false,
          error: 'Invalid button ID format'
        });
        return;
      }

      if (!guildId || !validateGuildId(guildId)) {
        res.status(400).json({
          success: false,
          error: 'Invalid guild ID format'
        });
        return;
      }

      const refreshedUser = await refreshAndSaveUser(req, user);
      if (!permHasGuildAccess(refreshedUser, guildId)) {
        res.status(403).json({
          success: false,
          error: 'Access denied: You do not have administrator access to this guild'
        });
        return;
      }

      await sendPanelOp(botManager, res, {
        op: 'panel:button', guildId, audience: 'member', userId: user.id,
        payload: { panelId, buttonId, userId: user.id, channelId: channelId || null },
        success: reply => ({ panel: reply.data ?? null }), failureText: 'Failed to handle button',
      });
    } catch (error) {
      if (answerGuildListError(req, res, error)) return;
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: `Failed to handle button: ${errorMessage}`
      });
    }
  });

  /**
   * POST /guild/api/panels/dropdown
   * Handle dropdown interaction in a server's panel
   */
  router.post('/dropdown', requireOAuth, async (req: Request, res: Response) => {
    try {
      const { panelId, values, guildId, dropdownId, channelId } = req.body;
      const user = req.user as DiscordUser;

      if (!panelId || !validatePanelId(panelId)) {
        res.status(400).json({
          success: false,
          error: 'Invalid panel ID format'
        });
        return;
      }

      if (!values || !Array.isArray(values)) {
        res.status(400).json({
          success: false,
          error: 'Values array is required'
        });
        return;
      }

      if (values.length > 25 || !values.every(v => typeof v === 'string' && v.length < 100)) {
        res.status(400).json({
          success: false,
          error: 'Invalid values format - max 25 items, each under 100 characters'
        });
        return;
      }

      if (!guildId || !validateGuildId(guildId)) {
        res.status(400).json({
          success: false,
          error: 'Invalid guild ID format'
        });
        return;
      }

      const refreshedUser = await refreshAndSaveUser(req, user);
      if (!permHasGuildAccess(refreshedUser, guildId)) {
        res.status(403).json({
          success: false,
          error: 'Access denied: You do not have administrator access to this guild'
        });
        return;
      }

      await sendPanelOp(botManager, res, {
        op: 'panel:dropdown', guildId, audience: 'member', userId: user.id,
        payload: { panelId, values, userId: user.id, dropdownId, channelId: channelId || null },
        success: reply => ({ panel: reply.data ?? null }), failureText: 'Failed to handle dropdown',
      });
    } catch (error) {
      if (answerGuildListError(req, res, error)) return;
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: `Failed to handle dropdown: ${errorMessage}`
      });
    }
  });

  /**
   * POST /guild/api/panels/modal
   * Handle modal submission in a server's panel
   */
  router.post('/modal', requireOAuth, async (req: Request, res: Response) => {
    try {
      const { panelId, modalId, fields, guildId, channelId } = req.body;
      const user = req.user as DiscordUser;

      if (!panelId || !validatePanelId(panelId)) {
        res.status(400).json({
          success: false,
          error: 'Invalid panel ID format'
        });
        return;
      }

      if (!modalId || !validatePanelId(modalId)) {
        res.status(400).json({
          success: false,
          error: 'Invalid modal ID format'
        });
        return;
      }

      if (!fields || typeof fields !== 'object') {
        res.status(400).json({
          success: false,
          error: 'Fields object is required'
        });
        return;
      }

      if (!guildId || !validateGuildId(guildId)) {
        res.status(400).json({
          success: false,
          error: 'Invalid guild ID format'
        });
        return;
      }

      const refreshedUser = await refreshAndSaveUser(req, user);
      if (!permHasGuildAccess(refreshedUser, guildId)) {
        res.status(403).json({
          success: false,
          error: 'Access denied: You do not have administrator access to this guild'
        });
        return;
      }

      await sendPanelOp(botManager, res, {
        op: 'panel:modal', guildId, audience: 'member', userId: user.id,
        payload: { panelId, modalId, fields, userId: user.id, channelId: channelId || null },
        success: reply => ({ panel: reply.data ?? null }), failureText: 'Failed to handle modal',
      });
    } catch (error) {
      if (answerGuildListError(req, res, error)) return;
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: `Failed to handle modal: ${errorMessage}`
      });
    }
  });

  /**
   * GET /guild/api/panels/channels
   * Get list of text channels for a guild (for channel-required panels)
   */
  router.get('/channels', requireOAuth, async (req: Request, res: Response) => {
    try {
      const guildId = req.query.guildId as string;
      const user = req.user as DiscordUser;

      if (!guildId || !validateGuildId(guildId)) {
        res.status(400).json({
          success: false,
          error: 'Valid guild ID is required'
        });
        return;
      }

      // Verify user has access to this guild (refresh + persist to session)
      const refreshedUser = await refreshAndSaveUser(req, user);

      if (!permHasGuildAccess(refreshedUser, guildId)) {
        res.status(403).json({
          success: false,
          error: 'Access denied: You do not have administrator access to this guild'
        });
        return;
      }

      await sendPanelOp(botManager, res, {
        op: 'guild:channels', guildId, payload: {}, audience: 'member', userId: user.id,
        success: reply => ({ channels: reply.channels }), failureText: 'Failed to get channels',
      });
    } catch (error) {
      if (answerGuildListError(req, res, error)) return;
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: `Failed to get channels: ${errorMessage}`
      });
    }
  });

  /**
   * GET /guild/api/panels/roles
   * Get list of assignable roles for a guild (for role select menus)
   */
  router.get('/roles', requireOAuth, async (req: Request, res: Response) => {
    try {
      const guildId = req.query.guildId as string;
      const user = req.user as DiscordUser;

      if (!guildId || !validateGuildId(guildId)) {
        res.status(400).json({
          success: false,
          error: 'Valid guild ID is required'
        });
        return;
      }

      // Verify user has access to this guild (refresh + persist to session)
      const refreshedUser = await refreshAndSaveUser(req, user);

      if (!permHasGuildAccess(refreshedUser, guildId)) {
        res.status(403).json({
          success: false,
          error: 'Access denied: You do not have administrator access to this guild'
        });
        return;
      }

      await sendPanelOp(botManager, res, {
        op: 'guild:roles', guildId, payload: {}, audience: 'member', userId: user.id,
        success: reply => ({ roles: reply.roles }), failureText: 'Failed to get roles',
      });
    } catch (error) {
      if (answerGuildListError(req, res, error)) return;
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: `Failed to get roles: ${errorMessage}`
      });
    }
  });

  /**
   * GET /guild/api/panels/guilds
   * Every server the member shares with the bot, with their role there (owner, admin or member)
   */
  router.get('/guilds', requireOAuth, async (req: Request, res: Response) => {
    try {
      const user = req.user as DiscordUser;
      const postgres = resolveDataBackend() === 'postgres';

      if (!postgres && !botManager.isRunning()) {
        res.status(503).json({
          success: false,
          error: 'Bot is not running'
        });
        return;
      }

      // Refresh user guilds from Discord API (with caching) and persist to session.
      const refreshedUser = await refreshAndSaveUser(req, user);
      const userGuilds = refreshedUser.guilds || [];
      let botGuildIds: Set<string>;
      let owners = new Map<string, string>();
      let notice: string | null = null;

      if (postgres) {
        // NB15 decision 14: this machine's servers and every other machine's, asked of the bot that runs them.
        const listed = await memberServerList(user.id, userGuilds.map(g => g.id), realMemberDeps(async () => (
          botManager.writerRoute('guild', { postgresGuild: true }).route === 'child' ? botManager.getBotGuilds() : null
        )));
        botGuildIds = listed.ids;
        owners = listed.owners ?? owners;
        notice = listed.notice;
      } else {
        // Get bot's guild list
        const botGuildsResult = await botManager.getBotGuilds();

        if (!botGuildsResult.success) {
          res.status(500).json({
            success: false,
            error: 'Failed to get bot guilds'
          });
          return;
        }
        botGuildIds = new Set();
        for (const g of botGuildsResult.guilds || []) {
          botGuildIds.add(g.id);
          if (typeof g.ownerId === 'string') owners.set(g.id, g.ownerId);
        }
      }

      const guildsResponse = userGuilds
        .filter(g => botGuildIds.has(g.id))
        .map(g => ({ id: g.id, name: g.name, icon: g.icon, role: memberRoleIn(refreshedUser, g.id, owners.get(g.id)) }));

      res.json({
        success: true,
        guilds: guildsResponse,
        ...(notice ? { notice } : {})
      });
    } catch (error) {
      if (answerGuildListError(req, res, error)) return;
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: `Failed to get guilds: ${errorMessage}`
      });
    }
  });

  return router;
}
