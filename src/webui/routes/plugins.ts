/**
 * Plugin Studio Routes
 *
 * Owner API for the no-code plugins that the plugin-runtime module runs. Every call is
 * forwarded to the bot process over IPC ('plugins:*'), so the bot must be running.
 */

import express, { Router, Request, Response } from 'express';
import { BotManager } from '../botManager';

/** Plugin bodies pass the server's 10kb JSON limit under their own content type. */
export const PLUGIN_CONTENT_TYPE = 'application/x-plugin+json';
const PLUGIN_BODY_LIMIT = '256kb';
const PLUGIN_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function readPluginBody(req: Request): { plugin?: unknown; isNew?: boolean; error?: string } {
  if (typeof req.body !== 'string' || req.body.length === 0) {
    return { error: `Send the plugin as ${PLUGIN_CONTENT_TYPE}.` };
  }
  try {
    const parsed = JSON.parse(req.body);
    if (!parsed || typeof parsed !== 'object') return { error: 'The body is not a JSON object.' };
    return { plugin: parsed.plugin, isNew: parsed.isNew === true };
  } catch {
    return { error: 'The body is not valid JSON.' };
  }
}

export function createPluginRoutes(botManager: BotManager): Router {
  const router = Router();
  const pluginBody = express.text({ type: PLUGIN_CONTENT_TYPE, limit: PLUGIN_BODY_LIMIT });

  const forward = async (res: Response, type: string, data: unknown) => {
    const answer = await botManager.panelIpc(type, data);
    if (answer?.noAnswer || (answer?.success === false && /not running|not open/i.test(answer?.error ?? ''))) {
      return res.status(503).json({ ...answer, error: answer.error || 'The bot is not running, so plugins cannot be read or changed right now.' });
    }
    res.json(answer);
  };

  router.get('/catalog', (_req, res) => forward(res, 'plugins:catalog', {}));
  router.get('/', (_req, res) => forward(res, 'plugins:list', {}));
  router.get('/guild-info', (_req, res) => forward(res, 'plugins:guildInfo', {}));

  router.get('/:id', (req, res) => {
    if (!PLUGIN_ID.test(req.params.id)) return res.status(400).json({ success: false, error: 'That is not a plugin id.' });
    forward(res, 'plugins:get', { id: req.params.id });
  });

  router.get('/:id/runs', (req, res) => {
    if (!PLUGIN_ID.test(req.params.id)) return res.status(400).json({ success: false, error: 'That is not a plugin id.' });
    forward(res, 'plugins:runs', { id: req.params.id });
  });

  router.post('/validate', pluginBody, (req, res) => {
    const body = readPluginBody(req);
    if (body.error) return res.status(400).json({ success: false, error: body.error });
    forward(res, 'plugins:validate', { plugin: body.plugin });
  });

  router.post('/save', pluginBody, (req, res) => {
    const body = readPluginBody(req);
    if (body.error) return res.status(400).json({ success: false, error: body.error });
    forward(res, 'plugins:save', { plugin: body.plugin, isNew: body.isNew });
  });

  router.post('/publish', (_req, res) => forward(res, 'plugins:publish', {}));

  router.delete('/:id', (req, res) => {
    if (!PLUGIN_ID.test(req.params.id)) return res.status(400).json({ success: false, error: 'That is not a plugin id.' });
    forward(res, 'plugins:delete', { id: req.params.id });
  });

  return router;
}
