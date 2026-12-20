// src/webui/server.ts

import express, { Express, NextFunction, Request, Response } from 'express';
import cors from 'cors';
import { securityHeaders } from './securityHeaders';
import { BUILT_DIR, MISSING_BUILD_LOG, missingMemberFiles, mountFrontendBuild } from './frontendBuild';
import { mountRateLimits, TRUST_PROXY } from './middleware/tokenLimiter';
import session from 'express-session';
import passport from 'passport';
import * as path from 'path';
import { BotManager } from './botManager';
import { createControlRoutes } from './routes/control';
import { createSetupRoutes } from './routes/setup';
import { createConfigRoutes } from './routes/config';
import { createAppStoreRoutes } from './routes/appstore';
import { createPanelRoutes } from './routes/panels';
import { createCommandRoutes } from './routes/commands';
import { createGuildPanelRoutes } from './routes/guildPanels';
import { createGuildSubscriptionRoutes } from './routes/guildSubscriptions';
import { createUpdateRouter } from './routes/update';
import { createDevModulesRoutes } from './routes/devmodules';
import { createPluginRoutes } from './routes/plugins';
import { createUsageRoutes } from './routes/usage';
import { createFleetRoutes } from './routes/fleet';
import { createManagedRoutes } from './routes/managed';
import { createMigrateRoutes } from './routes/migrate';
import { MigrationService } from '../bot/internalSetup/utils/dataMigration';
import { createGraveyardRoutes } from './routes/graveyard';
import { createBackupRoutes } from './routes/backups';
import { createKeyFileRoutes } from './routes/keyfiles';
import { pathGuard, pathMiss } from './middleware/pathGuard';
import { accessControl, accessTableFor, isPanelSubmitPath, PANEL_SUBMIT_TOO_LARGE, panelSubmitJson } from './middleware/accessTable';
import { configureOAuth, isGuildWebUIEnabled } from './auth/oauthConfig';
import { requireGuildWebUIEnabled } from './auth/oauthMiddleware';
import { getSessionMiddleware } from './auth/sessionManager';
import oauthRoutes from './auth/oauthRoutes';
import { getPaymentRegistry } from '../bot/internalSetup/utils/payment/paymentRegistry';
import { setAccessLogDispatcher } from './utils/accessLog';
import { webhookAnswer } from './routes/hopFailure';
import { recordWebhookDelivery, webhookDeliveryAnswered } from './webhookDeliveries';

const PUBLIC_DIR = path.join(__dirname, 'public');

export const NO_PAGE_NOTICE =
  'This bot has no page at this address. Its settings are changed on the machine it runs on, and its devs use its panels in Discord.';

const NO_PAGE_HTML =
  `<!DOCTYPE html><html><head><meta charset="utf-8"><title>No page here</title></head><body><p>${NO_PAGE_NOTICE}</p></body></html>`;

const MEMBER_PAGE_OFF_HTML =
  '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Member page off</title>' +
  '<style>body{font-family:system-ui;max-width:600px;margin:100px auto;padding:20px;text-align:center;}' +
  'h1{color:#FAA61A;}p{color:#999;line-height:1.6;}</style></head><body>' +
  '<h1>Member page off</h1>' +
  '<p>The member page is not turned on for this bot.</p>' +
  "<p>Its Discord sign-in settings are set in the bot manager's Bot settings, or in /data/.env on a bot without a manager.</p>" +
  '</body></html>';

function noStoreForApi(app: Express): void {
  app.use('/api/', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    next();
  });
}

function logRequests(app: Express): void {
  app.use((req: Request, _res: Response, next) => {
    console.log(`[WebUI] ${req.method} ${req.path.slice(0, 200)}`);
    next();
  });
}

// Sanitized so a client learns nothing of the failure; the log has the context.
function answerErrors(app: Express): void {
  app.use((err: Error, req: Request, res: Response, _next: NextFunction) => {
    console.error('[WebUI] Error:', {
      message: err.message,
      stack: process.env.NODE_ENV === 'development' ? err.stack : undefined,
      path: req.path,
      method: req.method,
      ip: req.ip
    });
    if ((err as { type?: string }).type === 'entity.too.large' && isPanelSubmitPath(req.originalUrl.split('?')[0])) {
      res.status(413).json({ success: false, error: PANEL_SUBMIT_TOO_LARGE });
      return;
    }
    const isProduction = process.env.NODE_ENV === 'production';
    res.status(500).json({
      error: 'An error occurred',
      ...(isProduction ? {} : { message: err.message })
    });
  });
}

/**
 * The bot's network port: the member page and its API, the payment webhooks and the manager's token-checked hooks.
 * `migration` is the one service the manager's hook shares with the socket app's migrate route.
 */
export async function createNetworkApp(botManager: BotManager, migration: MigrationService): Promise<Express> {
  const app = express();

  // Wire the access-log dispatcher so the member page's sign-in can report to the
  // bot child (no-op unless security.accessLog is enabled).
  setAccessLogDispatcher((info) => botManager.postAccessLog(info));

  // Trust only private and loopback hops, so the rate limits key on the client's own address.
  app.set('trust proxy', TRUST_PROXY);

  // Session middleware + Passport are always installed so that the member page's
  // OAuth settings can be added or removed at runtime without restarting the bot.
  // Routes that depend on OAuth use requireGuildWebUIEnabled to gate per-request.
  const sessionConfig = await getSessionMiddleware();
  app.use(session(sessionConfig));
  app.use(passport.initialize());
  app.use(passport.session());

  // Configure OAuth strategy. Idempotent no-op when disabled / creds missing;
  // can be re-invoked later via reconfigureOAuth() from the credentials save path.
  configureOAuth();

  if (isGuildWebUIEnabled()) {
    console.log('[Server] Guild Web-UI enabled at boot');
  } else {
    console.log('[Server] Guild Web-UI disabled at boot; routes are mounted but gated and will 503 until enabled');
  }

  app.use(securityHeaders());

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
    next();
  });

  // Before every route: refuses the raw path forms middleware/pathGuard.ts lists, which a gateway could read as
  // another segment, prefix or extension.
  app.use(pathGuard);

  // No cross-origin requests are expected; this also blocks CSRF from other origins.
  app.use(cors({
    origin: false,
    credentials: false
  }));

  mountRateLimits(app);

  app.use(accessControl(accessTableFor('network', PUBLIC_DIR, BUILT_DIR)));

  // Payment provider webhooks. MUST be mounted before express.json() so the
  // raw body bytes survive intact - HMAC signature verification (Stripe,
  // PayPal) checks against the exact transmitted payload, and
  // any JSON re-serialisation breaks the signature. Public endpoint by
  // design: providers send webhooks unauthenticated and prove identity via
  // their per-provider signature scheme inside `handleWebhook`. Body is
  // capped at 1MB which is well above any provider's webhook payload size.
  app.post(
    '/webhook/:providerId',
    express.raw({ type: 'application/json', limit: '1mb' }),
    async (req: Request, res: Response) => {
      const providerId = req.params.providerId;
      try {
        const provider = getPaymentRegistry().get(providerId);
        if (!provider || !provider.handleWebhook) {
          return res.status(404).json({ error: `Unknown provider or no webhook handler: ${providerId}` });
        }
        // Flatten headers to a string-only map; providers pick out the
        // header(s) they care about (Stripe-Signature, X-Signature, etc.).
        const headerMap: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === 'string') headerMap[k] = v;
          else if (Array.isArray(v)) headerMap[k] = v.join(',');
        }
        const signature =
          headerMap['stripe-signature']
          || headerMap['x-signature']
          || headerMap['paypal-transmission-sig']
          || '';
        // Handled in the process that writes premium and answered once the change it made was judged. A refusal, or
        // no route within 5 s, answers 503, so the provider delivers it again.
        const rawBody = Buffer.isBuffer(req.body) ? (req.body as Buffer) : Buffer.alloc(0);
        let eventId: string | null = null;
        try { eventId = provider.webhookEventId?.(rawBody, headerMap) ?? null; } catch { eventId = null; }
        if (eventId !== null && webhookDeliveryAnswered(providerId, eventId)) return res.status(200).json({ received: true });
        const reply = await botManager.runSharedOp('payment.webhook', {
          providerId,
          body: rawBody.toString('base64'),
          signature,
          headers: headerMap,
        }, { routeWaitMs: 5000 });
        const answer = webhookAnswer(reply);
        if (answer.log) console.error(`[Webhook] ${providerId} ${answer.log}`);
        if (answer.status === 200 && eventId !== null) recordWebhookDelivery(providerId, eventId);
        res.status(answer.status).json(answer.body);
      } catch (err: any) {
        // Return 400 so the provider retries (their delivery system handles
        // backoff). Log full context server-side.
        console.error(`[Webhook] ${providerId} failed:`, err);
        res.status(400).json({ error: err?.message || 'Webhook handling failed' });
      }
    },
  );

  // Request body size limits to prevent DoS
  app.use('/guild/api/panels/modal', panelSubmitJson());
  app.use(express.json({ limit: '10kb' }));
  app.use(express.urlencoded({ extended: true, limit: '10kb' }));

  noStoreForApi(app);
  logRequests(app);

  // OAuth + Guild API routes are mounted UNCONDITIONALLY. Each router is
  // gated by requireGuildWebUIEnabled, which checks state at request time,
  // so the member page turns on and off without a bot restart.
  app.use('/auth', requireGuildWebUIEnabled, oauthRoutes);
  app.use('/guild/api/panels', requireGuildWebUIEnabled, createGuildPanelRoutes(botManager));
  app.use('/guild/api/subscriptions', requireGuildWebUIEnabled, createGuildSubscriptionRoutes(botManager));
  console.log('[Server] Auth + Guild API routes mounted (request-time gated by ENABLE_GUILD_WEBUI)');

  // The manager's hooks carry their own per-instance token check: the manager reaches them container-to-container
  // over the shared docker network, past no gateway.
  app.use('/api/managed', createManagedRoutes(botManager, migration));

  // The member page's own files, from the assets/ folders only.
  app.use('/assets', express.static(path.join(PUBLIC_DIR, 'assets'), {
    setHeaders: (res) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
    }
  }));

  // The member page's scripts "npm run build:webui" wrote.
  if (missingMemberFiles(BUILT_DIR).length > 0) console.error(MISSING_BUILD_LOG);
  mountFrontendBuild(app, BUILT_DIR);

  app.get('/', (_req: Request, res: Response) => {
    res.status(404).type('html').send(NO_PAGE_HTML);
  });

  // The wildcard `/guild/*` serves the same SPA shell so deep links like /guild/{id}/subscription work after a full
  // page reload (used by Stripe return URLs and refresh-restores-state browser behaviour).
  const guildHtmlHandler = (_req: Request, res: Response) => {
    if (!isGuildWebUIEnabled()) {
      res.status(503).send(MEMBER_PAGE_OFF_HTML);
      return;
    }
    res.sendFile(path.join(PUBLIC_DIR, 'guild.html'));
  };
  app.get('/guild', guildHtmlHandler);
  app.get('/guild/*', guildHtmlHandler);

  // The gateway lets /auth and /assets/ through without a login: a path there that nothing answered gets 404.
  app.use(['/auth', '/assets'], pathMiss);

  answerErrors(app);

  return app;
}

/**
 * The bot's Unix socket (a named pipe on Windows): the owner API that smdb and the manager's Bot settings use, from
 * inside the bot's container. No browser and no gateway reach it, so it has no session, CORS, path guard or rate
 * limit; every client has no address, so a limit keyed on one would hold them all in one bucket.
 */
export function createSocketApp(botManager: BotManager, migration: MigrationService): Express {
  const app = express();

  // A file that holds keys and a module's keys take the 64 KiB a body sent through smdb on stdin may have.
  app.use(['/api/keyfiles', '/api/appstore/credentials'], express.json({ limit: '64kb' }));
  app.use('/api/panels/modal', panelSubmitJson());
  app.use(express.json({ limit: '10kb' }));

  noStoreForApi(app);
  logRequests(app);

  app.use(accessControl(accessTableFor('socket', PUBLIC_DIR, BUILT_DIR)));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      bot: botManager.getStatus()
    });
  });

  app.use('/api/bot', createControlRoutes(botManager));
  app.use('/api/setup', createSetupRoutes(botManager));
  app.use('/api/config', createConfigRoutes(botManager));
  app.use('/api/appstore', createAppStoreRoutes(botManager));
  app.use('/api/panels', createPanelRoutes(botManager));
  app.use('/api/commands', createCommandRoutes(botManager));
  app.use('/api/update', createUpdateRouter(botManager));
  app.use('/api/devmodules', createDevModulesRoutes(botManager));
  app.use('/api/plugins', createPluginRoutes(botManager));
  app.use('/api/usage', createUsageRoutes(botManager));
  app.use('/api/fleet', createFleetRoutes(botManager));
  app.use('/api/data/graveyard', createGraveyardRoutes(botManager));
  app.use('/api/data/migrate', createMigrateRoutes(botManager, migration));
  app.use('/api/backups', createBackupRoutes(botManager));
  app.use('/api/keyfiles', createKeyFileRoutes(botManager));

  answerErrors(app);

  return app;
}
