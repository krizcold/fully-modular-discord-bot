/**
 * Plugin Studio Routes
 *
 * Owner API for the no-code plugins that the plugin-runtime module runs. Every call is
 * forwarded to the bot process over IPC ('plugins:*'), so the bot must be running.
 */

import express, { Router, Request, Response } from 'express';
import { BotManager } from '../botManager';
import { IPC_TIMEOUT_MODULE_OP_MS } from '../constants';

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

/** The requests that change something, and what an unanswered one leaves unknown, with how to check. */
const UNKNOWN_OUTCOME: Record<string, string> = {
  'plugins:publish': 'whether the commands were published. It may still be sending them to Discord: reload Plugin Studio in a minute and look at Commands on Discord.',
  'plugins:save': 'whether the plugin was saved. Reload Plugin Studio and open the plugin to check.',
  'plugins:delete': 'whether the plugin was deleted. Reload Plugin Studio to check.',
};

export function createPluginRoutes(botManager: BotManager): Router {
  const router = Router();
  const pluginBody = express.text({ type: PLUGIN_CONTENT_TYPE, limit: PLUGIN_BODY_LIMIT });

  const forward = async (res: Response, type: string, data: unknown, timeoutMs?: number) => {
    const answer = await (timeoutMs === undefined ? botManager.panelIpc(type, data) : botManager.panelIpc(type, data, timeoutMs));
    const unknown = UNKNOWN_OUTCOME[type];
    if (unknown && answer?.noAnswer) {
      const why = answer.noAnswer === 'timeout' ? 'The bot did not answer in time' : 'The bot stopped before it answered';
      return res.status(503).json({ ...answer, code: 'no-answer', error: `${why}, so it can't confirm ${unknown}` });
    }
    if (answer?.noAnswer === 'timeout') {
      return res.status(503).json({ ...answer, code: 'no-answer', error: 'The bot did not answer. The plugin-runtime module may not be loaded: check that it is installed and turned on, then try again.' });
    }
    if (answer?.noAnswer || (answer?.success === false && /not running|not open/i.test(answer?.error ?? ''))) {
      return res.status(503).json({ ...answer, code: 'not-running', error: answer.error || 'The bot is not running, so plugins cannot be read or changed right now.' });
    }
    res.status(answer?.pending ? 202 : 200).json(answer);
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

  // A publish runs a full command sync, which rate-limited global edits can stretch to minutes.
  router.post('/publish', (_req, res) => forward(res, 'plugins:publish', {}, IPC_TIMEOUT_MODULE_OP_MS));

  router.delete('/:id', (req, res) => {
    if (!PLUGIN_ID.test(req.params.id)) return res.status(400).json({ success: false, error: 'That is not a plugin id.' });
    forward(res, 'plugins:delete', { id: req.params.id });
  });

  return router;
}
