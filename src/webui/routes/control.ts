import { Router, Request, Response } from 'express';
import type { BotManager, StopOutcome } from '../botManager';
import { endGuildRequests } from '../utils/guildRequests';
import { getWebuiLogs, clearWebuiLogs } from '../utils/logCapture';
import { drainForExit, exitProcess } from '../../bot/internalSetup/utils/dataManager';

// Drain the parent's write queue before a deterministic exit (bounded), so a
// config write accepted just before Restart/Shutdown is not lost.
async function flushBeforeExit(): Promise<void> {
  await drainForExit(5000);
}

const STOP_ANSWERS: Record<StopOutcome, { status: number; body: { success: boolean; message?: string; error?: string } }> = {
  stopped: { status: 200, body: { success: true, message: 'The bot was stopped.' } },
  'not-running': { status: 200, body: { success: true, message: 'The bot was not running, so there was nothing to stop.' } },
  blocked: { status: 409, body: { success: false, error: 'The bot is being started, so nothing was stopped. Try again once that has ended.' } },
  'still-running': { status: 500, body: { success: false, error: "The bot was told to stop, but its process has not ended. Try again; if the process still does not end, restart the bot's container." } },
};

export function createControlRoutes(botManager: BotManager): Router {
  const router = Router();

  // A restart of this process would end a running data migration midway.
  const refuseWhileMigrating = (res: Response, what: string): boolean => {
    const running = botManager.migrationRunning?.();
    if (!running) return false;
    res.status(409).json({ success: false, error: `A data migration is running (migration ${running.jobId}); ${what}` });
    return true;
  };

  /**
   * GET /api/bot/status
   * Get bot status
   */
  router.get('/status', (req: Request, res: Response) => {
    try {
      const status = botManager.getStatus();
      res.json({
        success: true,
        status
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: errorMessage
      });
    }
  });

  /**
   * POST /api/bot/start
   * Start the bot
   */
  router.post('/start', async (req: Request, res: Response) => {
    try {
      const result = await botManager.start();
      res.json(result);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: errorMessage
      });
    }
  });

  /**
   * POST /api/bot/restart
   * Restart the bot
   */
  router.post('/restart', async (req: Request, res: Response) => {
    try {
      const result = await botManager.restart();
      res.json(result);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: errorMessage
      });
    }
  });

  /**
   * POST /api/bot/shutdown
   * Shutdown the bot
   */
  router.post('/shutdown', async (req: Request, res: Response) => {
    try {
      const emergency = req.body.emergency === true;

      if (emergency) {
        if (refuseWhileMigrating(res, 'The container was not restarted')) return;
        // Restart container - gracefully exit and let Docker restart policy handle it
        console.log('[Control] Container restart requested');

        res.json({
          success: true,
          message: 'Container restarting...'
        });

        // Shutdown bot and exit cleanly - Docker will restart us
        setTimeout(async () => {
          console.log('[Control] Shutting down for container restart...');
          try {
            await botManager.stopForExit();
          } catch (err) {
            console.error('[Control] Error during bot shutdown:', err);
          }
          await botManager.endLocalChain();
          await endGuildRequests();
          await flushBeforeExit();
          console.log('[Control] Exiting process - Docker will restart container');
          exitProcess(0);
        }, 500);

        return;
      } else {
        // Normal shutdown - just stop bot process
        const { status, body } = STOP_ANSWERS[(await botManager.shutdown(false)).outcome];
        res.status(status).json(body);
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: errorMessage
      });
    }
  });

  /**
   * POST /api/bot/restart-server
   * Restart the entire server (web-ui + bot)
   * Used when OAuth/session settings change and require web server restart
   */
  router.post('/restart-server', async (req: Request, res: Response) => {
    try {
      if (refuseWhileMigrating(res, 'The server was not restarted')) return;
      console.log('[Control] Full server restart requested');

      res.json({
        success: true,
        message: 'Server restart initiated'
      });

      // Give time for response to be sent
      setTimeout(async () => {
        // Stop bot first
        try {
          await botManager.stopForExit();
        } catch (err) {
          console.error('[Control] Error during bot shutdown:', err);
        }
        await botManager.endLocalChain();
        await endGuildRequests();
        await flushBeforeExit();
        console.log('[Control] Exiting process for full restart');
        exitProcess(0);
      }, 500);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: errorMessage
      });
    }
  });

  /**
   * GET /api/logs
   * Get current logs
   */
  router.get('/logs', (req: Request, res: Response) => {
    try {
      const includeCrash = req.query.includeCrash === 'true';
      const rawLimit = req.query.limit as string;

      // Validate and bound the limit parameter
      let limit = 100; // default
      if (rawLimit) {
        const parsedLimit = parseInt(rawLimit, 10);
        if (isNaN(parsedLimit) || parsedLimit < 0) {
          res.status(400).json({
            success: false,
            error: 'Invalid limit parameter - must be a positive integer'
          });
          return;
        }
        // Enforce bounds: min 1, max 1000
        limit = Math.min(Math.max(parsedLimit, 1), 1000);
      }

      const logs = botManager.getLogs(includeCrash);

      // Limit the number of logs returned
      const limitedLogs = {
        ...logs,
        current: logs.current.slice(-limit)
      };

      res.json({
        success: true,
        logs: limitedLogs
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: errorMessage
      });
    }
  });

  /**
   * GET /api/logs/webui
   * Get Web-UI logs
   */
  router.get('/logs/webui', (req: Request, res: Response) => {
    try {
      const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 500;
      const logs = getWebuiLogs(limit);

      res.json({
        success: true,
        logs,
        source: 'webui'
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: errorMessage
      });
    }
  });

  /**
   * POST /api/logs/clear
   * Clear all logs (bot + webui)
   */
  router.post('/logs/clear', (req: Request, res: Response) => {
    try {
      botManager.clearLogs();
      clearWebuiLogs();
      res.json({
        success: true,
        message: 'All logs cleared'
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({
        success: false,
        error: errorMessage
      });
    }
  });

  return router;
}
