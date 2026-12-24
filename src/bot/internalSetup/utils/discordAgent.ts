// How a discord.js client that answers interactions connects to Discord's REST API. Discord drops an interaction not
// answered within 3 seconds, so an answer reuses an open connection and never waits on one slow connect alone.

import { Agent, buildConnector } from 'undici';

/** Cloudflare, in front of discord.com, closes a connection idle for 400 s; the bot closes its own 10 s before. */
export const IDLE_CONNECTION_MS = 390_000;
/** A connection still not open by then gets a second try beside it, and the first of the two to open is used. */
export const SECOND_CONNECT_MS = 1_000;
/** undici's own limit, kept for both tries together. */
const CONNECT_LIMIT_MS = 10_000;

const neverOpened = new WeakSet<object>();

function connector(): buildConnector.connector {
  const first = buildConnector({ timeout: CONNECT_LIMIT_MS });
  const second = buildConnector({ timeout: CONNECT_LIMIT_MS - SECOND_CONNECT_MS });
  return (options, callback) => {
    let running = 1;
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    const settle: buildConnector.Callback = (error, socket) => {
      running -= 1;
      if (done) {
        socket?.destroy();
        return;
      }
      if (error && running > 0) return;
      done = true;
      clearTimeout(timer);
      if (error) {
        neverOpened.add(error);
        callback(error, null);
      } else {
        callback(null, socket);
      }
    };
    first(options, settle);
    timer = setTimeout(() => {
      running += 1;
      second(options, settle);
    }, SECOND_CONNECT_MS);
  };
}

/** The REST agent of a discord.js client that answers interactions. */
export function discordAgent(): Agent {
  return new Agent({ keepAliveTimeout: IDLE_CONNECTION_MS, connect: connector() });
}

/** Logs an interaction's failed first answer when no connection opened for it; any other failure is the caller's. */
export function logUnopenedConnection(error: unknown, site?: string): void {
  if (!neverOpened.has(error as object)) return;
  const { message, code } = error as NodeJS.ErrnoException;
  console.warn(`[Interaction] Can't confirm that an interaction was acknowledged${site ? ` (${site})` : ''}: the last try opened no connection to Discord (${message || code || 'unknown'}). If this repeats, check this machine's internet connection and its DNS lookups.`);
}
