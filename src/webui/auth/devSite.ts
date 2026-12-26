// The devs' site: the values it needs, and the proof that a request came through the manager's gate.

import crypto from 'crypto';
import { loadCredentials } from '../../utils/envLoader';
import { getConfigProperty } from '../../bot/internalSetup/utils/configManager';

/** Inside the container only: never published on the host. The manager's gate names the same port. */
export const DEV_SITE_PORT = 8081;

/** A sign-in ends this long after it was made, however active the dev is. */
export const SIGN_IN_MS = 8 * 60 * 60 * 1000;

export interface DevSite {
  /** The site's own address, as a browser sends it in Origin. */
  origin: string;
  callbackUrl: string;
  clientId: string;
  clientSecret: string;
  proof: string;
}

/** What the manager's gate puts in X-Dev-Gate; the manager computes the same value from the same token. */
export function gateProof(token: string): string {
  return crypto.createHmac('sha256', token).update('dev-site-gate').digest('hex');
}

/** The ids in DEVS now, /data/.env read again. */
export function listedDevs(): string[] {
  loadCredentials({ quiet: true });
  return getConfigProperty<string[]>('DEVS');
}

/** The site, or why it stays off. */
export function readDevSite(): { site: DevSite } | { off: string } {
  const credentials = loadCredentials({ quiet: true });
  const text = (value: string | undefined) => (value ?? '').trim();
  const values = {
    DEV_SITE_URL: text(process.env.DEV_SITE_URL),
    BOT_MANAGER_UPDATE_TOKEN: text(process.env.BOT_MANAGER_UPDATE_TOKEN),
    DISCORD_CLIENT_SECRET: text(credentials.DISCORD_CLIENT_SECRET),
    CLIENT_ID: text(credentials.CLIENT_ID),
    DEVS: listedDevs().join(','),
  };
  const missing = Object.entries(values).filter(([, value]) => value === '').map(([name]) => name);
  if (missing.length > 0) return { off: `no value for ${missing.join(', ')}` };
  let url: URL | null = null;
  try {
    url = new URL(values.DEV_SITE_URL);
  } catch { /* answered below */ }
  if (url?.protocol !== 'https:') return { off: 'DEV_SITE_URL is not an https address' };
  return {
    site: {
      origin: url.origin,
      callbackUrl: `${url.origin}/auth/discord/callback`,
      clientId: text(credentials.DISCORD_CLIENT_ID) || values.CLIENT_ID,
      clientSecret: values.DISCORD_CLIENT_SECRET,
      proof: gateProof(values.BOT_MANAGER_UPDATE_TOKEN),
    },
  };
}
