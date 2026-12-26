// The access table (webui-rework PLAN.md section 3): the first row matching a request decides; no row, no answer.

import express, { NextFunction, Request, RequestHandler, Response } from 'express';
import * as fs from 'fs';
import * as path from 'path';
import { BUILT_FILES } from '../frontendBuild';
import { requireGuildWebUIEnabled, checkGuildAdmin, answerGuildListError } from '../auth/oauthMiddleware';
import { MAX_BODY_BYTES, validGuildId } from '../../bot/internalSetup/utils/panelRequestShape';

export type AccessKind = 'public' | 'manager' | 'signed-in' | 'admin' | 'operator' | 'console' | 'dev' | 'signed-dev' | 'gate';
export type AccessMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'WS';
export type Listener = 'network' | 'socket' | 'dev';

// operator: the owner's settings, never on a TCP listener. console: routes no screen of the devs' site calls.
// signed-dev: a signed-in dev, on the dev port alone. gate: anyone the manager's gate let through, before the sign-in.
export const LISTENER_OF: Record<AccessKind, Listener[]> = {
  public: ['network'],
  manager: ['network'],
  'signed-in': ['network'],
  admin: ['network'],
  operator: ['socket'],
  console: ['socket'],
  dev: ['socket', 'dev'],
  'signed-dev': ['dev'],
  gate: ['dev'],
};

export interface AccessRow {
  method: AccessMethod;
  /** Express syntax: ':name' is one segment, a trailing '*' the rest; '*' alone is the devs' page (isPagePath). */
  path: string;
  who: AccessKind;
  guildFrom?: 'param' | 'query' | 'body';
  /** The websocket answers before Express. */
  served?: 'file' | 'ws';
  except?: string;
}

export interface AccessTable {
  rows: AccessRow[];
  find(method: string, urlPath: string): AccessRow | undefined;
  match(method: string, urlPath: string): { row: AccessRow; params: Record<string, string> } | undefined;
}

export const ACCESS_TEXTS = {
  noRow: 'This address is not part of the web panel, so nothing was done.',
  signIn: 'Sign in with Discord to use this page.',
  noServer: 'The request does not name a server, so nothing was done.',
  notAdmin: "Only this server's administrators and its owner can do this, and Discord's list of your servers does not show your account as either there, so nothing was done. That list can take a few minutes to catch up after a change.",
};

type Entry = [Exclude<AccessMethod, 'WS'>, string];

function under(prefix: string, who: AccessKind, entries: Entry[], guildFrom?: AccessRow['guildFrom']): AccessRow[] {
  return entries.map(([method, p]) => ({ method, path: p === '/' ? prefix : `${prefix}${p}`, who, ...(guildFrom ? { guildFrom } : {}) }));
}

const SUB = '/guild/api/subscriptions';

export const ROUTE_ROWS: AccessRow[] = [
  { method: 'POST', path: '/webhook/:providerId', who: 'public' },
  ...under('/auth', 'public', [['GET', '/discord'], ['GET', '/discord/callback'], ['GET', '/logout'], ['GET', '/me'], ['GET', '/status']]),
  { method: 'GET', path: '/guild/api/panels/guilds', who: 'signed-in' },
  ...under('/guild/api/panels', 'admin', [['GET', '/list'], ['GET', '/channels'], ['GET', '/roles']], 'query'),
  ...under('/guild/api/panels', 'admin', [['POST', '/execute'], ['POST', '/button'], ['POST', '/dropdown'], ['POST', '/modal']], 'body'),
  ...under(SUB, 'public', [['GET', '/patreon/start'], ['GET', '/patreon/callback']]),
  { method: 'DELETE', path: `${SUB}/patreon/link`, who: 'signed-in' },
  ...under(SUB, 'admin', [
    ['GET', '/:guildId'],
    ['POST', '/:guildId/coupon/preview'],
    ['POST', '/:guildId/paid'],
    ['DELETE', '/:guildId/paid'],
    ['POST', '/:guildId/paid/reactivate'],
    ['POST', '/:guildId/paid/expire-now'],
    ['GET', '/:guildId/orphans'],
    ['POST', '/:guildId/orphans/:providerId/:providerSubId/adopt'],
    ['DELETE', '/:guildId/orphans/:providerId/:providerSubId'],
    ['POST', '/:guildId/paid/billing-portal'],
    ['DELETE', '/:guildId/paused/:subscriptionId'],
    ['DELETE', '/:guildId/provider-links/:providerId'],
    ['GET', '/:guildId/migrations'],
    ['PUT', '/:guildId/migrations/:migrationId'],
    ['PUT', '/:guildId/notifications-channel'],
  ], 'param'),
  ...under('/api/managed', 'manager', [
    ['POST', '/migrate'], ['GET', '/migrate'], ['POST', '/maintenance'], ['POST', '/notify-owner'], ['POST', '/switch-notice'],
    ['GET', '/switch-notice'], ['POST', '/addresses'], ['POST', '/memory'],
  ]),
  { method: 'GET', path: '/', who: 'public' },
  { method: 'GET', path: '/guild', who: 'public' },
  { method: 'GET', path: '/guild/*', who: 'public', except: '/guild/api' },
  ...under('/auth', 'gate', [['GET', '/discord'], ['GET', '/discord/callback']]),
  { method: 'POST', path: '/auth/logout', who: 'signed-dev' },
  { method: 'GET', path: '/api/site', who: 'signed-dev' },
  { method: 'GET', path: '*', who: 'gate' },
  ...under('/api/setup', 'operator', [['GET', '/status'], ['POST', '/credentials']]),
  ...under('/api/appstore', 'operator', [
    ['POST', '/repos'], ['PUT', '/repos/:id'], ['DELETE', '/repos/:id'],
    ['GET', '/credentials/:name'], ['PATCH', '/credentials/:name'], ['DELETE', '/credentials/:name'],
    ['GET', '/premium/providers/:providerId/credentials'], ['PUT', '/premium/providers/:providerId/credentials'],
  ]),
  ...under('/api/backups', 'operator', [['POST', '/restore'], ['PUT', '/settings'], ['GET', '/:name/archive'], ['POST', '/restore-file']]),
  ...under('/api/keyfiles', 'operator', [['GET', '/'], ['GET', '/file'], ['PUT', '/file']]),
  { method: 'GET', path: '/api/health', who: 'console' },
  { method: 'POST', path: '/api/bot/restart-server', who: 'console' },
  { method: 'GET', path: '/api/setup/deployment-mode', who: 'console' },
  ...under('/api/bot', 'dev', [
    ['GET', '/status'], ['POST', '/start'], ['POST', '/restart'], ['POST', '/shutdown'], ['GET', '/logs'],
    ['GET', '/logs/webui'], ['POST', '/logs/clear'],
  ]),
  ...under('/api/setup', 'dev', [['GET', '/owner-channel'], ['PUT', '/owner-channel']]),
  ...under('/api/config', 'dev', [
    ['GET', '/list'], ['GET', '/get'], ['POST', '/update'], ['GET', '/backups'], ['POST', '/restore'],
  ]),
  ...under('/api/config/data', 'dev', [['GET', '/get'], ['POST', '/update'], ['POST', '/delete'], ['POST', '/delete-guild']]),
  ...under('/api/appstore', 'dev', [
    ['GET', '/bundle'], ['POST', '/repos/:id/refresh'],
    ['GET', '/modules/:name'], ['POST', '/modules/:name/install'], ['DELETE', '/modules/:name/install'],
    ['DELETE', '/modules/:name/uninstall'], ['DELETE', '/modules/:name'], ['GET', '/installed'],
    ['GET', '/components'], ['PUT', '/components/:module/:type/:name'], ['GET', '/components/:module/:type/:name/switch'], ['GET', '/config'], ['PUT', '/config'],
  ]),
  ...under('/api/appstore', 'console', [
    ['GET', '/repos'], ['GET', '/modules'], ['GET', '/install-queue'], ['GET', '/credentials'],
    ['GET', '/premium/tiers'], ['PUT', '/premium/tiers/:id'], ['DELETE', '/premium/tiers/:id'],
    ['GET', '/premium/messages'], ['PUT', '/premium/messages'], ['POST', '/premium/messages/reset'],
    ['GET', '/global-config/:moduleName'], ['PUT', '/global-config/:moduleName'],
    ['GET', '/premium/module-schemas'], ['GET', '/premium/bot-guilds'],
    ['GET', '/premium/providers/dummy/variants'], ['PUT', '/premium/providers/dummy/variants/:variantId'],
    ['DELETE', '/premium/providers/dummy/variants/:variantId'],
    ['GET', '/premium/providers/dummy/products'], ['PUT', '/premium/providers/dummy/products/:productId'],
    ['DELETE', '/premium/providers/dummy/products/:productId'],
    ['GET', '/premium/providers/dummy/coupons'], ['PUT', '/premium/providers/dummy/coupons/:code'],
    ['DELETE', '/premium/providers/dummy/coupons/:code'],
    ['POST', '/premium/users/:userId/manual'], ['POST', '/premium/users/:userId/manual/extend'], ['DELETE', '/premium/users/:userId/manual'],
    ['GET', '/premium/users/:userId'], ['POST', '/premium/users/:userId/paid'], ['DELETE', '/premium/users/:userId/paid'],
    ['POST', '/premium/users/:userId/paid/reactivate'], ['POST', '/premium/users/:userId/paid/expire-now'],
    ['DELETE', '/premium/users/:userId/paused/:subscriptionId'], ['GET', '/premium/users/:userId/orphans'],
    ['POST', '/premium/users/:userId/orphans/:providerId/:providerSubId/adopt'],
    ['DELETE', '/premium/users/:userId/orphans/:providerId/:providerSubId'],
    ['GET', '/premium/subscriptions'], ['GET', '/premium/subscriptions/:guildId'],
    ['POST', '/premium/subscriptions/:guildId/manual'], ['POST', '/premium/subscriptions/:guildId/manual/extend'],
    ['DELETE', '/premium/subscriptions/:guildId/manual'], ['POST', '/premium/subscriptions/:guildId/paid'],
    ['DELETE', '/premium/subscriptions/:guildId/paid'], ['POST', '/premium/subscriptions/:guildId/paid/reactivate'],
    ['GET', '/premium/providers'], ['POST', '/premium/providers/:providerId/variant-lookup'],
    ['POST', '/premium/providers/:providerId/product-lookup'], ['GET', '/premium/audit'],
    ['GET', '/premium/migrations'], ['POST', '/premium/migrations'], ['DELETE', '/premium/migrations/:migrationId'],
    ['GET', '/premium/migration-silence-policy'], ['PUT', '/premium/migration-silence-policy'],
    ['PUT', '/premium/providers/:providerId/activation'],
  ]),
  ...under('/api/panels', 'dev', [
    ['GET', '/list'], ['POST', '/execute'], ['POST', '/button'], ['POST', '/dropdown'], ['POST', '/modal'], ['GET', '/roles'],
    ['GET', '/channels'], ['POST', '/watch'],
  ]),
  ...under('/api/commands', 'console', [['POST', '/invoke']]),
  ...under('/api/update', 'dev', [
    ['GET', '/status'], ['POST', '/trigger'], ['GET', '/progress'], ['POST', '/check-all'], ['POST', '/modules'],
    ['POST', '/modules-and-reload'], ['POST', '/module-and-reload/:name'],
    ['GET', '/backups'], ['POST', '/backup'], ['POST', '/rollback/:timestamp'], ['DELETE', '/backup/:timestamp'],
    ['POST', '/clear-crash-history'],
  ]),
  ...under('/api/update', 'console', [
    ['POST', '/check'], ['POST', '/modules/:name'], ['POST', '/reload/:name'], ['POST', '/reload'], ['GET', '/loaded-modules'],
  ]),
  ...under('/api/devmodules', 'dev', [['GET', '/list'], ['POST', '/:name/reload'], ['POST', '/reload-all']]),
  ...under('/api/plugins', 'dev', [
    ['GET', '/catalog'], ['GET', '/'], ['GET', '/guild-info'], ['GET', '/:id'], ['GET', '/:id/runs'],
    ['POST', '/validate'], ['POST', '/save'], ['POST', '/publish'], ['DELETE', '/:id'],
  ]),
  ...under('/api/usage', 'dev', [['GET', '/global'], ['GET', '/guilds'], ['GET', '/guild/:guildId']]),
  ...under('/api/fleet', 'dev', [['GET', '/state']]),
  ...under('/api/data/graveyard', 'dev', [['GET', '/'], ['POST', '/restore']]),
  ...under('/api/data/migrate', 'console', [['POST', '/'], ['GET', '/']]),
  ...under('/api/backups', 'dev', [['GET', '/']]),
];

const WS_ROW: AccessRow = { method: 'WS', path: '/ws', who: 'dev', served: 'ws' };

function filesUnder(dir: string, rel = ''): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...filesUnder(dir, next));
    else if (entry.isFile()) out.push(next);
  }
  return out;
}

/** The GET rows of the files the static handlers serve: those under assets/ on the network port, every one on the dev port. */
export function fileRows(publicDir: string, builtDir: string): AccessRow[] {
  const files = [...new Set([...filesUnder(publicDir), ...filesUnder(builtDir), ...BUILT_FILES])].sort();
  const row = (file: string, who: AccessKind): AccessRow => ({ method: 'GET', path: `/${file}`, who, served: 'file' });
  return [...files.filter(file => file.startsWith('assets/')).map(file => row(file, 'public')), ...files.map(file => row(file, 'gate'))];
}

/** First segments that are never a tab of the devs' page. */
const NOT_A_TAB = new Set(['api', 'auth', 'assets', 'guild', 'webhook', 'ws']);

/** "/" and the page's tabs: plain segments of letters, digits, "-" and "_". */
function isPagePath(urlPath: string): boolean {
  return /^\/(?:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\/?)?$/.test(urlPath) && !NOT_A_TAB.has(segmentsOf(urlPath.toLowerCase())[0]);
}

const segmentsOf = (p: string) => p.split('/').filter(s => s.length > 0);

function matchRow(row: AccessRow, urlPath: string): Record<string, string> | null {
  if (row.path === '*') return isPagePath(urlPath) ? {} : null;
  const lower = urlPath.toLowerCase();
  if (row.except && (lower === row.except || lower.startsWith(`${row.except}/`))) return null;
  const pattern = segmentsOf(row.path);
  const actual = segmentsOf(urlPath);
  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.length; i++) {
    const part = pattern[i];
    if (part === '*' && i === pattern.length - 1) return actual.length > i ? params : null;
    if (i >= actual.length) return null;
    if (part.startsWith(':')) params[part.slice(1)] = actual[i];
    else if (part.toLowerCase() !== actual[i].toLowerCase()) return null;
  }
  return actual.length === pattern.length ? params : null;
}

/** The rows one listener serves; its app answers no other path. */
export function accessTableFor(listener: Listener, publicDir: string, builtDir: string): AccessTable {
  const rows = [...ROUTE_ROWS, ...fileRows(publicDir, builtDir), WS_ROW].filter(row => LISTENER_OF[row.who].includes(listener));
  const match = (method: string, urlPath: string) => {
    const m = method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase();
    for (const row of rows) {
      if (row.method !== m) continue;
      const params = matchRow(row, urlPath);
      if (params) return { row, params };
    }
    return undefined;
  };
  return { rows, match, find: (method, urlPath) => match(method, urlPath)?.row };
}

export function refuse(res: Response, status: number, error: string, extra: Record<string, unknown> = {}): void {
  res.setHeader('Cache-Control', 'no-store');
  res.status(status).json({ success: false, error, ...extra });
}

const readJsonBody = express.json({ limit: '10kb' });

/** The pop-up submit routes: the member page's, and the one of the owner socket and the devs' site. */
const PANEL_SUBMIT_PATHS = ['/guild/api/panels/modal', '/api/panels/modal'];

/** A pop-up submit (an upload in it as base64) may take what a request row to another machine carries. */
export function panelSubmitJson() {
  return express.json({ limit: MAX_BODY_BYTES });
}
const readPanelSubmit = panelSubmitJson();

export function isPanelSubmitPath(urlPath: string): boolean {
  const lower = urlPath.toLowerCase().replace(/\/+$/, '');
  return PANEL_SUBMIT_PATHS.includes(lower);
}

export const PANEL_SUBMIT_TOO_LARGE =
  `This pop-up's answer is larger than the ${MAX_BODY_BYTES / 1024} KB the web panel takes, so nothing was changed. Submit the pop-up in Discord instead.`;

function guildIdOf(row: AccessRow, req: Request, params: Record<string, string>): unknown {
  if (row.guildFrom === 'param') return params.guildId;
  if (row.guildFrom === 'query') return req.query.guildId;
  return (req.body as { guildId?: unknown } | undefined)?.guildId;
}

/** For the network port and the socket; the dev port's check is devGate.ts's devAccess. */
export function accessControl(table: AccessTable): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const found = table.match(req.method, req.path);
    if (!found) return refuse(res, 404, ACCESS_TEXTS.noRow);
    const { row, params } = found;
    if (row.who === 'public' || row.who === 'manager' || row.who === 'operator' || row.who === 'console' || row.who === 'dev') return next();
    requireGuildWebUIEnabled(req, res, () => {
      if (typeof req.isAuthenticated !== 'function' || !req.isAuthenticated() || !req.user) {
        return refuse(res, 401, ACCESS_TEXTS.signIn, { redirectTo: '/auth/discord' });
      }
      if (row.who === 'signed-in') return next();
      const decide = () => {
        const guildId = guildIdOf(row, req, params);
        if (!validGuildId(guildId)) return refuse(res, 400, ACCESS_TEXTS.noServer);
        checkGuildAdmin(req, guildId).then(
          admin => (admin ? next() : refuse(res, 403, ACCESS_TEXTS.notAdmin)),
          error => (answerGuildListError(req, res, error) ? undefined : next(error)),
        );
      };
      const readBody = isPanelSubmitPath(row.path) ? readPanelSubmit : readJsonBody;
      if (row.guildFrom === 'body') readBody(req, res, error => (error ? next(error) : decide()));
      else decide();
    });
  };
}
