/**
 * Access-log dispatcher (web process side). Decouples the two Discord sign-ins from the
 * BotManager: server.ts wires the dispatcher to it, the member page's sign-in callback
 * calls fireAccessLog and the devs' site's calls fireDevSignIn. No-op until wired
 * and inert unless the bot's security.accessLog setting is enabled.
 */

export interface AccessLogInfo {
  ip: string;
  userAgent: string;
  when: number;
  user?: { id: string; username?: string };
}

export interface DevSignInInfo {
  account: { id: string; name: string };
  /** Why the sign-in was refused; null for an accepted one. */
  refused: string | null;
  /** Read for its country alone: it goes into no message, log line or file. */
  address: string;
}

export interface AccessLogDispatcher {
  postAccessLog(info: AccessLogInfo): void;
  postDevSignIn(info: DevSignInInfo): void;
}

let dispatcher: AccessLogDispatcher | null = null;

export function setAccessLogDispatcher(given: AccessLogDispatcher): void {
  dispatcher = given;
}

export function fireAccessLog(info: AccessLogInfo): void {
  try {
    dispatcher?.postAccessLog(info);
  } catch {
    /* access logging must never affect serving */
  }
}

export function fireDevSignIn(info: DevSignInInfo): void {
  try {
    dispatcher?.postDevSignIn(info);
  } catch {
    /* access logging must never affect serving */
  }
}
