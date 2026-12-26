import { Router, Request, Response } from 'express';
import { loadCredentials } from '../../utils/envLoader';
import { SIGN_IN_MS } from '../auth/devSite';
import { devOf } from '../middleware/devGate';

const STARTED_AT = Date.now();

/** GET /api/site: what the devs' page needs before it draws anything. */
export function createSiteRoutes(): Router {
  const router = Router();
  router.get('/', (_req: Request, res: Response) => {
    const dev = devOf(res);
    const { DISCORD_TOKEN, CLIENT_ID, GUILD_ID, MAIN_GUILD_ID } = loadCredentials({ quiet: true });
    res.json({
      success: true,
      user: { id: dev.id, name: dev.name },
      endsAt: dev.signedInAt + SIGN_IN_MS,
      csrfToken: dev.csrfToken,
      guildIds: { GUILD_ID: GUILD_ID || null, MAIN_GUILD_ID: MAIN_GUILD_ID || null },
      configured: !!(DISCORD_TOKEN && CLIENT_ID && GUILD_ID),
      startedAt: STARTED_AT,
    });
  });
  return router;
}
