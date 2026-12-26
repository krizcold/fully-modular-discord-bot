// Session Manager - file-backed session storage with in-memory fallback

import session from 'express-session';
import crypto from 'crypto';
import { loadCredentials } from '../../utils/envLoader';
import { dataPath } from '../../utils/dataRoot';
import { SIGN_IN_MS } from './devSite';
import { FileSessionStore, type FileSessionStoreOptions } from './fileSessionStore';

let sessionStore: FileSessionStore | undefined;
let sessionStoreConfigured = false;
let devSessionStore: FileSessionStore | undefined;

/** "__Host-" makes a browser refuse this cookie from any other host, a neighbour bot's among them. */
export const DEV_SESSION_COOKIE = '__Host-smdb-dev';

/**
 * Last-resort fallback session secret. ensureDurableSessionSecret() persists
 * one to /data/.env at startup, so this only triggers when /data is not
 * writable; sessions then last for this process's lifetime only.
 */
let bootFallbackSecret: string | null = null;
function getBootFallbackSecret(): string {
  if (!bootFallbackSecret) {
    bootFallbackSecret = crypto.randomBytes(32).toString('hex');
    console.log('[SessionManager] Using an in-memory boot-time session secret (/data not writable?); sessions will not survive a restart.');
  }
  return bootFallbackSecret;
}

/**
 * Configure session store (file-backed, memory fallback when /data is not writable)
 */
export async function configureSessionStore(): Promise<session.Store | undefined> {
  if (sessionStoreConfigured) return sessionStore;
  sessionStoreConfigured = true;
  sessionStore = openStore();
  return sessionStore;
}

function openStore(options?: FileSessionStoreOptions): FileSessionStore | undefined {
  const store = new FileSessionStore(options);
  if (store.probeOk) return store;
  store.stop();
  console.warn('[SessionManager] Session directory not writable - using in-memory session store; sessions will not survive a restart.');
  return undefined;
}

/** Stop the session stores' sweep timers (clean shutdown). */
export function stopSessionStore(): void {
  sessionStore?.stop();
  devSessionStore?.stop();
}

function sessionSecret(): string {
  return loadCredentials().SESSION_SECRET || getBootFallbackSecret();
}

/**
 * Get session middleware configuration
 */
export async function getSessionMiddleware(): Promise<session.SessionOptions> {
  const secret = sessionSecret();
  const store = await configureSessionStore();

  return {
    store,
    secret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      secure: process.env.NODE_ENV === 'production', // HTTPS only in production
      httpOnly: true,
      maxAge: 1000 * 60 * 60 * 24 * 7, // 7 days
      sameSite: 'lax'
    },
    name: 'smdb.sid' // Custom session cookie name
  };
}

/** The devs' site's sessions, in a folder of their own, so neither page can read a session of the other. */
export function getDevSessionOptions(): session.SessionOptions {
  devSessionStore?.stop();
  devSessionStore = openStore({ dir: dataPath('_sessions', 'dev'), defaultTtlMs: SIGN_IN_MS });
  return {
    store: devSessionStore,
    secret: sessionSecret(),
    resave: false,
    saveUninitialized: false,
    cookie: { secure: true, httpOnly: true, sameSite: 'lax', path: '/', maxAge: SIGN_IN_MS },
    name: DEV_SESSION_COOKIE,
  };
}
