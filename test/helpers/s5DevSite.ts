import http from 'http';
import { createRequire } from 'module';
import { vi } from 'vitest';
import { gateProof } from '../../src/webui/auth/devSite';

// S5-1's rig: requests as the manager's gate passes them on, and Discord's two answers faked in the library that asks.

export const ORIGIN = 'https://bot1.dev.example.test';
export const TOKEN = 'test-only-manager-token';
export const PROOF = gateProof(TOKEN);
export const DEV = { id: '800000000000000001', username: 'alice', mfa_enabled: true };
export const DEV2 = { id: '800000000000000002', username: 'bob', mfa_enabled: true };
export const STRANGER = { id: '800000000000000009', username: 'mallory', mfa_enabled: true };
export const VALUES: Record<string, string> = {
  DEV_SITE_URL: `${ORIGIN}/`,
  BOT_MANAGER_UPDATE_TOKEN: TOKEN,
  DISCORD_CLIENT_SECRET: 'test-only-client-secret',
  CLIENT_ID: '700000000000000007',
  DEVS: `${DEV.id}, ${DEV2.id}`,
};

export interface Answer { status: number; headers: http.IncomingHttpHeaders; text: string; json: any }
export interface Sent { method?: string; url: string; headers?: Record<string, string | undefined>; body?: string }

let client = 0;
/** One request with the path as written. The gate's headers are there unless `headers` sets them to undefined. */
export function send(port: number, { method = 'GET', url, headers = {}, body }: Sent): Promise<Answer> {
  client += 1;
  // Kept alive as the gate's connections are: a refusal sent before a large body has arrived is then read, not reset.
  const all: Record<string, string | undefined> = {
    connection: 'keep-alive', 'x-dev-gate': PROOF, 'x-forwarded-proto': 'https', 'x-forwarded-for': `203.0.${client >> 8}.${client & 255}`,
    ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }), ...headers,
  };
  const given = Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined)) as Record<string, string>;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: given, agent: false }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('error', reject);
      res.on('end', () => {
        let json: any = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

function mountOf(layer: any): string {
  if (layer.regexp.fast_slash) return '';
  const m = /^\^(.*)\\\/\?\(\?=\\\/\|\$\)$/.exec(layer.regexp.source);
  return m ? m[1].replace(/\\\//g, '/') : '';
}
function routesIn(stack: any[], prefix: string): Array<{ method: string; path: string }> {
  return stack.flatMap(layer => {
    if (layer.route) return Object.keys(layer.route.methods).map(m => ({ method: m.toUpperCase(), path: `${prefix}${layer.route.path === '/' && prefix ? '' : layer.route.path}` }));
    return layer.name === 'router' && layer.handle?.stack ? routesIn(layer.handle.stack, prefix + mountOf(layer)) : [];
  });
}
/** Every route an Express app mounts, those of its routers with their prefix. */
export const routesOf = (app: unknown) => routesIn((app as any)._router.stack, '');

/** The `name=value` of the dev cookie an answer sets. */
export const cookieOf = (answer: Answer): string | undefined => answer.headers['set-cookie']?.[0]?.split(';')[0];

export interface Discord {
  account: Record<string, unknown>;
  failToken: { statusCode: number; data: string } | null;
  failProfile: { statusCode?: number } | null;
  /** What the profile call answers in place of `account`. */
  profileBody: string | null;
  tokenCalls: Array<{ url: string; code: string; params: Record<string, string> }>;
  profileCalls: Array<{ url: string; authorization: string | undefined }>;
}

export function fakeDiscord(): Discord {
  const root = createRequire(new URL('../../package.json', import.meta.url));
  const { OAuth2 } = createRequire(root.resolve('passport-oauth2'))('oauth');
  const state: Discord = { account: DEV, failToken: null, failProfile: null, profileBody: null, tokenCalls: [], profileCalls: [] };
  vi.spyOn(OAuth2.prototype, 'getOAuthAccessToken').mockImplementation(function (this: any, code: any, params: any, done: any) {
    state.tokenCalls.push({ url: this._accessTokenUrl, code, params: { ...params } });
    if (state.failToken) done(state.failToken);
    else done(null, 'discord-access-token', 'discord-refresh-token', {});
  });
  vi.spyOn(OAuth2.prototype, '_request').mockImplementation(((_method: string, url: string, headers: Record<string, string>, _body: string, _token: string | null, done: any) => {
    state.profileCalls.push({ url, authorization: headers.Authorization });
    if (state.failProfile) done(state.failProfile);
    else done(null, state.profileBody ?? JSON.stringify(state.account));
  }) as any);
  return state;
}

/** The first half of a sign-in: the address at Discord and the browser's cookie. */
export async function startSignIn(port: number, cookie?: string) {
  const start = await send(port, { url: '/auth/discord', headers: { cookie } });
  return { start, location: new URL(start.headers.location ?? 'about:blank'), cookie: cookieOf(start) ?? cookie };
}

export async function finishSignIn(port: number, started: { location: URL; cookie?: string }): Promise<Answer> {
  const state = started.location.searchParams.get('state') ?? '';
  return send(port, { url: `/auth/discord/callback?code=c1&state=${encodeURIComponent(state)}`, headers: { cookie: started.cookie } });
}

export interface Signed { cookie: string; csrfToken: string; headers: Record<string, string> }

export async function signIn(port: number, discord: Discord, account: Record<string, unknown> = DEV): Promise<Signed> {
  discord.account = account;
  const done = await finishSignIn(port, await startSignIn(port));
  const cookie = cookieOf(done);
  if (done.status !== 302 || !cookie) throw new Error(`the sign-in answered ${done.status}: ${done.text}`);
  const site = await send(port, { url: '/api/site', headers: { cookie } });
  const csrfToken = site.json.csrfToken;
  return { cookie, csrfToken, headers: { cookie, origin: ORIGIN, 'x-csrf-token': csrfToken } };
}
