// The access table (webui-rework PLAN.md section 3): the first row matching a request decides; no row, no answer.

import express, { NextFunction, Request, RequestHandler, Response } from 'express';
import * as fs from 'fs';
import * as path from 'path';
import { BUILT_FILES } from '../frontendBuild';
import { isAdminPagePath } from './pathGuard';
import { requireGuildWebUIEnabled, checkGuildAdmin, answerGuildListError } from '../auth/oauthMiddleware';
import { validGuildId } from '../../bot/internalSetup/utils/panelRequestShape';

// gate: the owner page behind the deployment gate, which the bot does not check itself (S5 replaces it).
export type AccessKind = 'public' | 'gate' | 'manager' | 'signed-in' | 'admin';
export type AccessMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'WS';

export interface AccessRow {
  method: AccessMethod;
  /** Express syntax: ':name' is one segment, a trailing '*' the rest; '*' alone is the owner page's tabs. */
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
    ['POST', '/addresses'], ['POST', '/memory'],
  ]),
  { method: 'GET', path: '/api/health', who: 'gate' },
  ...under('/api/bot', 'gate', [
    ['GET', '/status'], ['POST', '/start'], ['POST', '/restart'], ['POST', '/shutdown'], ['POST', '/restart-server'], ['GET', '/logs'],
    ['GET', '/logs/webui'], ['POST', '/logs/clear'],
  ]),
  ...under('/api/setup', 'gate', [
    ['GET', '/status'], ['POST', '/credentials'], ['GET', '/deployment-mode'], ['GET', '/owner-channel'], ['PUT', '/owner-channel'],
    ['GET', '/instructions'],
  ]),
  ...under('/api/config', 'gate', [
    ['GET', '/list'], ['GET', '/get'], ['POST', '/update'], ['GET', '/backups'], ['POST', '/restore'],
  ]),
  ...under('/api/config/data', 'gate', [['GET', '/get'], ['POST', '/update'], ['POST', '/delete'], ['POST', '/delete-guild']]),
  ...under('/api/appstore', 'gate', [
    ['GET', '/bundle'], ['GET', '/repos'], ['POST', '/repos'], ['PUT', '/repos/:id'], ['DELETE', '/repos/:id'], ['POST', '/repos/:id/refresh'],
    ['GET', '/modules'], ['GET', '/modules/:name'], ['POST', '/modules/:name/install'], ['DELETE', '/modules/:name/install'],
    ['DELETE', '/modules/:name/uninstall'], ['GET', '/install-queue'], ['DELETE', '/modules/:name'], ['GET', '/installed'],
    ['GET', '/credentials'], ['GET', '/credentials/:name'], ['PATCH', '/credentials/:name'], ['DELETE', '/credentials/:name'],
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
    ['GET', '/premium/providers/:providerId/credentials'], ['PUT', '/premium/providers/:providerId/credentials'],
    ['PUT', '/premium/providers/:providerId/activation'],
    ['GET', '/components'], ['PUT', '/components/:module/:type/:name'], ['GET', '/config'], ['PUT', '/config'],
  ]),
  ...under('/api/panels', 'gate', [
    ['GET', '/list'], ['POST', '/execute'], ['POST', '/button'], ['POST', '/dropdown'], ['POST', '/modal'], ['GET', '/roles'],
    ['GET', '/channels'], ['POST', '/watch'],
  ]),
  ...under('/api/commands', 'gate', [['POST', '/invoke']]),
  ...under('/api/update', 'gate', [
    ['GET', '/status'], ['POST', '/check'], ['POST', '/trigger'], ['POST', '/check-all'], ['POST', '/modules/:name'], ['POST', '/modules'],
    ['POST', '/modules-and-reload'], ['POST', '/module-and-reload/:name'], ['POST', '/reload/:name'], ['POST', '/reload'],
    ['GET', '/loaded-modules'], ['GET', '/backups'], ['POST', '/backup'], ['POST', '/rollback/:timestamp'], ['DELETE', '/backup/:timestamp'],
    ['POST', '/clear-crash-history'],
  ]),
  ...under('/api/devmodules', 'gate', [['GET', '/list'], ['POST', '/:name/reload'], ['POST', '/reload-all']]),
  ...under('/api/usage', 'gate', [['GET', '/global'], ['GET', '/guilds'], ['GET', '/guild/:guildId']]),
  ...under('/api/fleet', 'gate', [['GET', '/state']]),
  ...under('/api/data/graveyard', 'gate', [['GET', '/'], ['POST', '/restore']]),
  ...under('/api/data/migrate', 'gate', [['POST', '/'], ['GET', '/']]),
  ...under('/api/backups', 'gate', [['GET', '/'], ['POST', '/restore'], ['PUT', '/settings'], ['GET', '/:name/archive'], ['POST', '/restore-file']]),
  ...under('/api/keyfiles', 'gate', [['GET', '/'], ['GET', '/file'], ['PUT', '/file']]),
  { method: 'GET', path: '/', who: 'gate' },
  { method: 'GET', path: '/guild', who: 'public' },
  { method: 'GET', path: '/guild/*', who: 'public', except: '/guild/api' },
];

/** First path segments that never reach the owner page's tabs. */
const NOT_A_TAB = new Set(['api', 'guild', 'auth', 'assets', 'webhook', 'ws']);

const PAGE_ROW: AccessRow = { method: 'GET', path: '*', who: 'gate' };
const WS_ROW: AccessRow = { method: 'WS', path: '/ws', who: 'gate', served: 'ws' };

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

/** One GET row per file the static handlers serve: the member page's under assets/, the owner page's elsewhere. */
export function fileRows(publicDir: string, builtDir: string): AccessRow[] {
  const files = new Set([...filesUnder(publicDir), ...filesUnder(builtDir), ...BUILT_FILES]);
  return [...files].sort().map(file => ({ method: 'GET', path: `/${file}`, who: file.startsWith('assets/') ? 'public' : 'gate', served: 'file' }));
}

const segmentsOf = (p: string) => p.split('/').filter(s => s.length > 0);

function matchRow(row: AccessRow, urlPath: string): Record<string, string> | null {
  const lower = urlPath.toLowerCase();
  if (row.path === '*') {
    const first = segmentsOf(lower)[0] ?? '';
    return isAdminPagePath(urlPath) && !NOT_A_TAB.has(first) ? {} : null;
  }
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

export function accessTableFor(publicDir: string, builtDir: string): AccessTable {
  const rows = [...ROUTE_ROWS, ...fileRows(publicDir, builtDir), PAGE_ROW, WS_ROW];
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

function refuse(res: Response, status: number, error: string, extra: Record<string, unknown> = {}): void {
  res.setHeader('Cache-Control', 'no-store');
  res.status(status).json({ success: false, error, ...extra });
}

const readJsonBody = express.json({ limit: '10kb' });

function guildIdOf(row: AccessRow, req: Request, params: Record<string, string>): unknown {
  if (row.guildFrom === 'param') return params.guildId;
  if (row.guildFrom === 'query') return req.query.guildId;
  return (req.body as { guildId?: unknown } | undefined)?.guildId;
}

export function accessControl(table: AccessTable): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const found = table.match(req.method, req.path);
    if (!found) return refuse(res, 404, ACCESS_TEXTS.noRow);
    const { row, params } = found;
    if (row.who === 'public' || row.who === 'gate' || row.who === 'manager') return next();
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
      if (row.guildFrom === 'body') readJsonBody(req, res, error => (error ? next(error) : decide()));
      else decide();
    });
  };
}
