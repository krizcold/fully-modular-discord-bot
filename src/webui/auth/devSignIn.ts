// The devs' site's sign-in with Discord, apart from the member page's: its own passport, `state` and PKCE, and the
// scope `identify` alone. The session keeps the dev's id, name, sign-in time and token; Discord's tokens are dropped.

import crypto from 'crypto';
import { Router, Request, Response } from 'express';
import passport from 'passport';
import { Strategy as DiscordStrategy } from '@oauth-everything/passport-discord';
import { devOf, type SignedDev } from '../middleware/devGate';
import { listedDevs, type DevSite } from './devSite';
import { sessionSaveOutcome } from './fileSessionStore';
import { DEV_SESSION_COOKIE } from './sessionManager';
import { fireDevSignIn } from '../utils/accessLog';

const DISCORD = {
  authorize: 'https://discord.com/oauth2/authorize',
  token: 'https://discord.com/api/oauth2/token',
  profile: 'https://discord.com/api/users/@me',
};

export const SIGN_IN_REFUSALS = {
  'not-dev': "This Discord account is not in this bot's dev list, so you were not signed in.",
  'no-two-factor': 'Discord does not report two-factor authentication as on for this account, so you were not signed in. Turn it on in Discord, then sign in again.',
  state: 'This answer does not belong to the last sign-in started in this browser, so you were not signed in.',
  cancelled: 'The sign-in was cancelled in Discord, so you were not signed in.',
  discord: 'Discord did not confirm the sign-in, so you were not signed in.',
  unsaved: 'The sign-in could not be saved, so you were not signed in.',
};
type Refusal = keyof typeof SIGN_IN_REFUSALS;

interface Account {
  id: string;
  name: string;
}

/** Called once for each accepted (`refused` null) and each refused sign-in; the account is null when Discord named none. */
export function reportSignIn(account: Account | null, refused: Refusal | null, address: string): void {
  const who = account ? `${account.name} (${account.id})` : 'an account Discord did not name';
  console.log(refused === null ? `[DevSite] ${who} signed in` : `[DevSite] Sign-in refused for ${who}: ${refused}`);
  if (account) fireDevSignIn({ account, refused, address });
}

const plain = (text: string) => text.replace(/\p{Cc}/gu, ' ').slice(0, 100);

class DevStrategy extends DiscordStrategy {
  // The library's own method calls discordapp.com, which Discord no longer documents.
  userProfile(accessToken: string, done: (error?: Error | null, profile?: any) => void): void {
    const oauth = (this as any)._oauth2;
    oauth.useAuthorizationHeaderforGET(true);
    oauth.get(DISCORD.profile, accessToken, (error: { statusCode?: number } | null, body: string) => {
      if (error) return done(new Error(`Discord did not give the account (HTTP ${error.statusCode ?? 'no answer'})`));
      let account: any = null;
      try {
        account = JSON.parse(body);
      } catch { /* answered below */ }
      if (typeof account?.id !== 'string' || typeof account.username !== 'string') return done(new Error('Discord answered with no account'));
      done(null, account);
    });
  }
}

function refusedPage(refused: Refusal): string {
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Not signed in</title></head><body>' +
    `<h1>Not signed in</h1><p>${SIGN_IN_REFUSALS[refused]}</p><p><a href="/auth/discord">Sign in with Discord</a></p></body></html>`;
}

function refuse(req: Request, res: Response, refused: Refusal, account: Account | null = null): void {
  reportSignIn(account, refused, req.ip ?? '');
  const answer = () => res.status(refused === 'discord' ? 502 : refused === 'unsaved' ? 500 : 403).type('html').send(refusedPage(refused));
  // An answer nobody here asked for must not end the sign-in this browser already has.
  if (account && req.session) req.session.destroy(answer);
  else answer();
}

export function createDevSignInRoutes(site: DevSite): Router {
  const auth = new passport.Passport();
  auth.serializeUser((user, done) => done(null, user));
  const verify = (_accessToken: string, _refreshToken: string, profile: any, done: (error: Error | null, user: Account | false, info?: object) => void) => {
    const account: Account = { id: profile.id, name: plain(profile.username) };
    const refused: Refusal | null = !listedDevs().includes(account.id) ? 'not-dev' : profile.mfa_enabled !== true ? 'no-two-factor' : null;
    if (refused) done(null, false, { refused, account });
    else done(null, account);
  };
  auth.use(new DevStrategy({
    authorizationURL: DISCORD.authorize,
    tokenURL: DISCORD.token,
    clientID: site.clientId,
    clientSecret: site.clientSecret,
    callbackURL: site.callbackUrl,
    scope: ['identify'],
    state: true,
    pkce: true,
  } as any, verify as any));

  const router = Router();
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  router.get('/discord', (req: Request, res: Response, next) => {
    // The library redeems a code of the query or the body on whichever route it is called.
    const sent = { ...req.query, ...req.body };
    if (['code', 'state', 'error'].some(name => name in sent)) return refuse(req, res, 'state');
    auth.authenticate('discord')(req, res, next);
  });

  router.get('/discord/callback', (req: Request, res: Response, next) => {
    // Without a code or an error the library would start a new sign-in here.
    if (!req.query.code && !req.query.error) return refuse(req, res, 'state');
    auth.authenticate('discord', (error: Error | null, account: Account | false | null, info?: { refused?: Refusal; account?: Account }, status?: number) => {
      if (error) {
        console.error(`[DevSite] Discord did not confirm a sign-in: ${plain(error.message)}`);
        return refuse(req, res, 'discord');
      }
      if (!account) return refuse(req, res, info?.refused ?? (status === 403 ? 'state' : 'cancelled'), info?.account);
      const dev: SignedDev = { ...account, signedInAt: Date.now(), csrfToken: crypto.randomBytes(32).toString('hex') };
      req.logIn(dev as any, saveError => {
        if (saveError) {
          console.error(`[DevSite] The sign-in of ${account.name} (${account.id}) could not be saved: ${plain(String(saveError.message ?? saveError))}`);
          return refuse(req, res, 'unsaved', account);
        }
        reportSignIn(account, null, req.ip ?? '');
        res.redirect('/');
      });
    })(req, res, next);
  });

  router.post('/logout', (req: Request, res: Response) => {
    const session = req.session;
    const dev = devOf(res);
    // Saved without the dev first: that save says whether the sign-in is gone; the delete after it only tidies up.
    delete (session as { passport?: unknown }).passport;
    session.save(error => {
      const saved = sessionSaveOutcome(session);
      if (error || saved === 'refused') {
        console.error(`[DevSite] The sign-out of ${dev.name} (${dev.id}) could not be saved`);
        return res.status(500).json({ success: false, error: 'The sign-out could not be saved, so you may still be signed in.' });
      }
      if (saved === 'pending') return res.status(202).json({ success: false, error: "Can't confirm yet that you are signed out: the disk has not taken it." });
      session.destroy(() => {
        res.clearCookie(DEV_SESSION_COOKIE, { path: '/', secure: true, httpOnly: true, sameSite: 'lax' });
        res.json({ success: true });
      });
    });
  });

  return router;
}
