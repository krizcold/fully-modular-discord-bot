/**
 * Access-log dispatcher (web process side). Decouples the OAuth hook from the
 * BotManager: server.ts wires the dispatcher to botManager.postAccessLog, and the
 * member page's Discord sign-in callback calls fireAccessLog. No-op until wired
 * and inert unless the bot's security.accessLog setting is enabled.
 */

export interface AccessLogInfo {
  ip: string;
  userAgent: string;
  when: number;
  user?: { id: string; username?: string };
}

let dispatcher: ((info: AccessLogInfo) => void) | null = null;

export function setAccessLogDispatcher(fn: (info: AccessLogInfo) => void): void {
  dispatcher = fn;
}

export function fireAccessLog(info: AccessLogInfo): void {
  try {
    dispatcher?.(info);
  } catch {
    /* access logging must never affect serving */
  }
}
