// src/webui/server.ts

import express, { Express, NextFunction, Request, RequestHandler, Response, Router } from 'express';
import cors from 'cors';
import { securityHeaders } from './securityHeaders';
import { BUILT_DIR, MISSING_BUILD_LOG, MISSING_BUILD_MESSAGE, missingDevFiles, missingMemberFiles, mountFrontendBuild } from './frontendBuild';
import { mountDevRateLimits, mountRateLimits, TRUST_PROXY } from './middleware/tokenLimiter';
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
import { getDevSessionOptions, getSessionMiddleware } from './auth/sessionManager';
import oauthRoutes from './auth/oauthRoutes';
import type { IncomingMessage, ServerResponse } from 'http';
import type { DevSite } from './auth/devSite';
import { createDevSignInRoutes } from './auth/devSignIn';
import { devAccess, devOf, passedDevAccess, refuseBare, requireGate, signInCheck } from './middleware/devGate';
import { createSiteRoutes } from './routes/site';
import type { AuthorizeUpgrade } from './websocketManager';
import { STORE_MAX_BYTES } from '../bot/internalSetup/utils/storableData';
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

function pageHeaders(app: Express): void {
  app.use(securityHeaders());
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
    next();
  });
}

/** `limitBytes` is the limit of the parser that refused the body: some routes have one of their own. */
function requestTooLarge(urlPath: string, limitBytes: number, taker: 'bot' | 'site' = 'bot'): string {
  if (isPanelSubmitPath(urlPath)) return PANEL_SUBMIT_TOO_LARGE;
  return `This request is larger than the ${limitBytes / 1024} KB the ${taker} takes, so nothing was changed.`;
}

const NOT_JSON = "This request's body is not a valid JSON object or list, so nothing was changed.";

// Sanitized so a client learns nothing of the failure; the log has the context.
function answerErrors(app: Express, tooLarge: (urlPath: string, limitBytes: number) => string = requestTooLarge): void {
  app.use((err: Error, req: Request, res: Response, _next: NextFunction) => {
    console.error('[WebUI] Error:', {
      message: err.message,
      stack: process.env.NODE_ENV === 'development' ? err.stack : undefined,
      path: req.path,
      method: req.method,
      ip: req.ip
    });
    const { type, limit } = err as { type?: string; limit?: number };
    if (type === 'entity.too.large') {
      res.status(413).json({ success: false, error: tooLarge(req.originalUrl.split('?')[0], Number(limit)) });
      return;
    }
    if (type === 'entity.parse.failed') {
      res.status(400).json({ success: false, error: NOT_JSON });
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

  // Wire the access-log dispatcher so the member page's and the devs' site's sign-ins can report to the
  // bot child (no-op unless security.accessLog is enabled).
  setAccessLogDispatcher(botManager);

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

  pageHeaders(app);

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
 * The owner API without the panel routes: each app mounts its own, since the socket's act as the user its caller names
 * and the dev port's as the signed-in dev. Both apps mount the one instance startWebUI makes: a route keeps what it has
 * under way (a component switch, for one) in its own closure. Each app's access table decides what of it answers there.
 */
export function createOwnerApi(botManager: BotManager, migration: MigrationService): Router {
  const api = Router();

  api.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      bot: botManager.getStatus()
    });
  });

  api.use('/api/bot', createControlRoutes(botManager));
  api.use('/api/setup', createSetupRoutes(botManager));
  api.use('/api/config', createConfigRoutes(botManager));
  api.use('/api/appstore', createAppStoreRoutes(botManager));
  api.use('/api/commands', createCommandRoutes(botManager));
  api.use('/api/update', createUpdateRouter(botManager));
  api.use('/api/devmodules', createDevModulesRoutes(botManager));
  api.use('/api/plugins', createPluginRoutes(botManager));
  api.use('/api/usage', createUsageRoutes(botManager));
  api.use('/api/fleet', createFleetRoutes(botManager));
  api.use('/api/data/graveyard', createGraveyardRoutes(botManager));
  api.use('/api/data/migrate', createMigrateRoutes(botManager, migration));
  api.use('/api/backups', createBackupRoutes(botManager));
  api.use('/api/keyfiles', createKeyFileRoutes(botManager));

  return api;
}

/**
 * The bot's Unix socket (a named pipe on Windows): the owner API that smdb and the manager's Bot settings use, from
 * inside the bot's container. No browser and no gateway reach it, so it has no session, CORS, path guard or rate
 * limit; every client has no address, so a limit keyed on one would hold them all in one bucket.
 */
export function createSocketApp(botManager: BotManager, migration: MigrationService, ownerApi: Router = createOwnerApi(botManager, migration)): Express {
  const app = express();

  app.use('/api/panels/modal', panelSubmitJson());
  // The most smdb sends of a body read with --stdin (STDIN_BODY_MAX), which any route may be given.
  app.use(express.json({ limit: '64kb' }));

  noStoreForApi(app);
  logRequests(app);

  app.use(accessControl(accessTableFor('socket', PUBLIC_DIR, BUILT_DIR)));

  app.use(ownerApi);
  app.use('/api/panels', createPanelRoutes(botManager));

  answerErrors(app);

  return app;
}

const CONFIG_SAVE_PATHS = ['/api/config/update', '/api/config/data/update'];

/** A config or data file as large as one write may be, and 64 KiB for the other fields of the request. */
const CONFIG_SAVE_BYTES = STORE_MAX_BYTES + 64 * 1024;

function devTooLarge(urlPath: string, limitBytes: number): string {
  if (CONFIG_SAVE_PATHS.includes(urlPath.toLowerCase().replace(/\/+$/, ''))) {
    return `This file is larger than the ${STORE_MAX_BYTES / (1024 * 1024)} MB the site can save, so nothing was changed.`;
  }
  return requestTooLarge(urlPath, limitBytes, 'site');
}

/** What every request to the dev port passes before its access table: the manager's gate first, then as on the network port. */
function guardDevApp(site: DevSite, sessions: RequestHandler): Express {
  const app = express();
  app.set('trust proxy', TRUST_PROXY);
  app.use(requireGate(site.proof));
  pageHeaders(app);
  app.use(pathGuard);
  mountDevRateLimits(app);
  app.use(sessions);
  return app;
}

/**
 * The devs' site, on a port of its own behind the manager's gate (webui-rework S5.md section 2). `upgrade` is its /ws:
 * a request to open a websocket passes the same steps.
 */
export function createDevApp(botManager: BotManager, site: DevSite, ownerApi: Router): { app: Express; upgrade: AuthorizeUpgrade } {
  const table = accessTableFor('dev', PUBLIC_DIR, BUILT_DIR);
  const sessions = session(getDevSessionOptions());

  const app = guardDevApp(site, sessions);
  noStoreForApi(app);
  app.use(devAccess(table, site));

  app.use(CONFIG_SAVE_PATHS, express.json({ limit: CONFIG_SAVE_BYTES }));
  app.use('/api/panels/modal', panelSubmitJson());
  app.use(express.json({ limit: '10kb' }));

  app.use('/auth', createDevSignInRoutes(site));
  app.use('/api/site', createSiteRoutes());
  app.use(ownerApi);
  app.use('/api/panels', createPanelRoutes(botManager, devOf));
  app.use('/api', pathMiss);

  for (const dir of [PUBLIC_DIR, BUILT_DIR]) app.use(express.static(dir, { index: false, redirect: false }));
  app.use('/assets', pathMiss);

  // The page's tabs are paths, so each of them serves the page.
  app.get('*', (_req: Request, res: Response) => {
    if (missingDevFiles(BUILT_DIR).length > 0) {
      res.status(503).type('text/plain').send(MISSING_BUILD_MESSAGE);
      return;
    }
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });
  answerErrors(app, devTooLarge);

  const upgrades = guardDevApp(site, sessions);
  upgrades.use(devAccess(table, site, 'upgrade'));
  answerErrors(upgrades);
  // An Express app calls its third argument for a request that no handler of its own answered. That is one that passed them
  // all, or one whose target has no path (GET foo://x), which Express hands back before the first of them.
  const handed = upgrades as unknown as (req: IncomingMessage, res: ServerResponse, next: (error?: unknown) => void) => void;
  return { app, upgrade: (req, res, admit) => handed(req, res, error => {
    if (error || !passedDevAccess(res)) return refuseBare(res);
    admit(signInCheck(req as Request));
  }) };
}
