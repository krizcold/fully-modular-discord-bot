// What a request to the devs' site must show (webui-rework S5.md section 2): the gate's proof first, then the sign-in,
// and for a request that changes something the site's own Origin and the session's token. No body is read before all of it.

import type { ServerResponse } from 'http';
import { Request, RequestHandler, Response } from 'express';
import { ACCESS_TEXTS, refuse, type AccessTable } from './accessTable';
import { listedDevs, SIGN_IN_MS, type DevSite } from '../auth/devSite';
import { sameSecret } from '../utils/sameSecret';

export const DEV_TEXTS = {
  gate: 'This address answers only behind its login page, so nothing was done.',
  signIn: 'Sign in with Discord to use this site.',
  ended: 'Your sign-in ended, so nothing was done. Sign in again.',
  notDev: "This account is no longer in the bot's dev list, so nothing was done.",
  origin: "This request did not come from the site's own address, so nothing was done.",
  csrf: 'This request does not carry the token of your current sign-in, so nothing was done.',
};

/** What a session holds of its dev; nothing of Discord's tokens. */
export interface SignedDev {
  id: string;
  name: string;
  signedInAt: number;
  csrfToken: string;
}

type SignInState = { dev: SignedDev } | { refused: 'signIn' | 'ended' | 'notDev' };

/** The dev a stored session signs in now: the 8 hours count from the sign-in, and DEVS is read again each time. */
function signInOf(session: unknown): SignInState {
  const user = (session as { passport?: { user?: Partial<SignedDev> } } | null | undefined)?.passport?.user;
  if (typeof user?.id !== 'string' || typeof user.name !== 'string' || typeof user.signedInAt !== 'number' || typeof user.csrfToken !== 'string') {
    return { refused: 'signIn' };
  }
  if (Date.now() - user.signedInAt >= SIGN_IN_MS) return { refused: 'ended' };
  if (!listedDevs().includes(user.id)) return { refused: 'notDev' };
  return { dev: user as SignedDev };
}

/** The signed-in dev of a request that passed devAccess. */
export function devOf(res: Response): SignedDev {
  return res.locals.dev as SignedDev;
}

/** Reads the request's session again from its store: whether it still signs its dev in. */
export function signInCheck(req: Request): () => Promise<boolean> {
  const { sessionID, sessionStore } = req;
  return () => new Promise(resolve => {
    sessionStore.get(sessionID, (error, session) => resolve(!error && 'dev' in signInOf(session)));
  });
}

/** Whether devAccess found a signed-in dev for this request. */
export const passedDevAccess = (res: ServerResponse): boolean => (res as Partial<Response>).locals?.dev !== undefined;

/** The gate's refusal on an answer that Express has not prepared. */
export function refuseBare(res: ServerResponse): void {
  if (res.headersSent) return void res.end();
  res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ success: false, error: DEV_TEXTS.gate, code: 'gate' }));
}

export function requireGate(proof: string): RequestHandler {
  return (req, res, next) => {
    if (sameSecret(String(req.headers['x-dev-gate'] ?? ''), proof)) return next();
    refuse(res, 403, DEV_TEXTS.gate, { code: 'gate' });
  };
}

function logChange(req: Request, res: Response, dev: SignedDev): void {
  const line = `[DevSite] ${dev.name} (${dev.id}) ${req.method} ${req.originalUrl.split('?', 1)[0].slice(0, 200)}`;
  res.once('close', () => {
    console.log(`${line}: ${res.writableFinished ? res.statusCode : 'the connection closed before the answer'}`);
  });
}

/** The access table of the dev port. `upgrade` is a request to open a websocket. */
export function devAccess(table: AccessTable, site: Pick<DevSite, 'origin'>, kind: 'request' | 'upgrade' = 'request'): RequestHandler {
  return (req, res, next) => {
    const upgrade = kind === 'upgrade';
    const row = table.find(upgrade ? 'WS' : req.method, req.path);
    if (!row) return refuse(res, 404, ACCESS_TEXTS.noRow);
    const changes = !upgrade && req.method !== 'GET' && req.method !== 'HEAD';
    if (row.who !== 'gate') {
      const state = signInOf(req.session);
      if ('refused' in state) return refuse(res, state.refused === 'notDev' ? 403 : 401, DEV_TEXTS[state.refused], { code: 'signin' });
      res.locals.dev = state.dev;
      if (changes) logChange(req, res, state.dev);
    }
    if ((changes || upgrade) && req.headers.origin !== site.origin) return refuse(res, 403, DEV_TEXTS.origin, { code: 'origin' });
    const token = devOf(res)?.csrfToken;
    if (changes && !(token && sameSecret(String(req.headers['x-csrf-token'] ?? ''), token))) return refuse(res, 403, DEV_TEXTS.csrf, { code: 'csrf' });
    next();
  };
}
