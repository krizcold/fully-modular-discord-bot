/**
 * HTTP/SSE/WS client for the smdb CLI. smdb reaches the bot's web process over its local socket (socketPath.ts), so
 * it runs in the bot's own container; a host and port target exists for test servers.
 */

import http from 'http';
import { createHash } from 'crypto';
import type { Readable, Writable } from 'stream';
import { WebSocket } from 'ws';
import { socketPath } from '../webui/socketPath';

export type Target = { socketPath: string } | { host: string; port: number };

export interface CliResponse {
  status: number;
  ok: boolean;
  body: unknown;
}

export class RequestTimeoutError extends Error {}

/** Nothing listens at the socket (no file, or a file nobody answers): the request never reached the bot. */
export class UnreachableError extends Error {
  constructor(public socket: string, public code: string) {
    super(`can't reach the bot at ${socket}: the bot is not running in this container, or its web process has not started`);
  }
}

/** A download whose bytes stopped before the answer's end; `bytes` were written. */
export class StreamCutError extends Error {
  constructor(message: string, public bytes: number, public timedOut = false) {
    super(message);
  }
}

/** A 200 answer written out whole with the sha256 of its bytes, or any other answer read as JSON. */
export type DownloadResult =
  | { kind: 'file'; status: number; bytes: number; sha256: string }
  | { kind: 'answer'; status: number; body: unknown };

/** The shortest wait for an answer any verb gives a request. */
export const MIN_REQUEST_MS = 3000;

/** The bot's socket, the same path the web process listens on. */
export function resolveTarget(opts: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {}): Target {
  return { socketPath: socketPath(opts.env, opts.platform) };
}

export class Client {
  constructor(private target: Target) {}

  /** A connect that found no listener at the socket becomes an UnreachableError that keeps the error's code. */
  private reached(error: Error): Error {
    const code = (error as NodeJS.ErrnoException).code;
    if ('socketPath' in this.target && (code === 'ENOENT' || code === 'ECONNREFUSED')) return new UnreachableError(this.target.socketPath, code);
    return error;
  }

  /** Whether the bot child runs, from the panel's /api/bot/status: running true is yes, running false is no, anything else (no answer, an error status, a timeout, an unreadable body) is unknown. */
  async botAnswers(timeoutMs = MIN_REQUEST_MS): Promise<'yes' | 'no' | 'unknown'> {
    return (await this.panelAnswers(timeoutMs)).bot;
  }

  /**
   * botAnswers, whether the panel runs a data migration (its status's migration: null is no, a job is yes, anything else
   * unknown) and whether a backup restore stands (backups.restoring: true is yes, false is no, anything else unknown).
   */
  panelAnswers(timeoutMs = MIN_REQUEST_MS): Promise<{ bot: 'yes' | 'no' | 'unknown'; migration: 'yes' | 'no' | 'unknown'; restoring: 'yes' | 'no' | 'unknown' }> {
    const unknown = { bot: 'unknown' as const, migration: 'unknown' as const, restoring: 'unknown' as const };
    return new Promise((resolve) => {
      const req = http.request(
        { ...this.target, method: 'GET', path: '/api/bot/status', headers: { Accept: 'application/json' } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('error', () => resolve(unknown));
          res.on('end', () => {
            if (res.statusCode !== 200) return resolve(unknown);
            try {
              const status = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { status?: { running?: unknown; migration?: unknown; backups?: { restoring?: unknown } } })?.status;
              const running = status?.running;
              const migration = status?.migration;
              const restoring = status?.backups?.restoring;
              resolve({
                bot: running === true ? 'yes' : running === false ? 'no' : 'unknown',
                migration: migration === null ? 'no' : migration && typeof migration === 'object' ? 'yes' : 'unknown',
                restoring: restoring === true ? 'yes' : restoring === false ? 'no' : 'unknown',
              });
            } catch {
              resolve(unknown);
            }
          });
        },
      );
      req.setTimeout(timeoutMs, () => {
        req.destroy();
        resolve(unknown);
      });
      req.on('error', () => resolve(unknown));
      req.end();
    });
  }

  request(
    method: string,
    path: string,
    opts: { body?: unknown; stream?: Readable; contentType?: string; headers?: Record<string, string>; timeoutMs?: number } = {},
  ): Promise<CliResponse> {
    return new Promise((resolve, reject) => {
      const payload = opts.body === undefined || opts.stream ? undefined : JSON.stringify(opts.body);
      const req = http.request(
        {
          ...this.target,
          method,
          path,
          headers: {
            Accept: 'application/json',
            ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
            ...(opts.stream ? { 'Content-Type': opts.contentType ?? 'application/octet-stream' } : {}),
            ...opts.headers,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          const cut = (error?: Error) => reject(error ?? new Error('the answer was cut off'));
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('aborted', () => cut());
          res.on('error', cut);
          res.on('close', () => { if (!res.complete) cut(); });
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let body: unknown = text;
            if (text) {
              try {
                body = JSON.parse(text);
              } catch {
                /* keep raw text */
              }
            }
            const status = res.statusCode || 0;
            resolve({ status, ok: status >= 200 && status < 300, body });
          });
        },
      );
      req.on('error', (error) => reject(this.reached(error)));
      if (opts.timeoutMs) req.setTimeout(opts.timeoutMs, () => req.destroy(new RequestTimeoutError(`no answer within ${Math.round(opts.timeoutMs! / 1000)}s`)));
      if (opts.stream) {
        opts.stream.on('error', (error) => req.destroy(error));
        opts.stream.pipe(req);
        return;
      }
      if (payload) req.write(payload);
      req.end();
    });
  }

  /**
   * GET a file: a 200 answer goes to `out` as it comes, hashed on the way, with backpressure; any other status is read
   * as JSON. Rejects with StreamCutError when the 200 answer stops before its end, and with the request's error when
   * nothing came.
   */
  download(path: string, out: Writable, opts: { timeoutMs?: number } = {}): Promise<DownloadResult> {
    return new Promise((resolve, reject) => {
      let bytes = 0;
      let settled = false;
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };
      const req = http.request({ ...this.target, method: 'GET', path, headers: { Accept: 'application/gzip, application/json' } }, (res) => {
        const status = res.statusCode || 0;
        if (status !== 200) {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('error', (error) => settle(() => reject(error)));
          res.on('close', () => { if (!res.complete) settle(() => reject(new Error('the answer was cut off'))); });
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let body: unknown = text;
            try { body = text ? JSON.parse(text) : text; } catch { /* keep raw text */ }
            settle(() => resolve({ kind: 'answer', status, body }));
          });
          return;
        }
        const hash = createHash('sha256');
        const cut = (why: string, timedOut = false) => settle(() => reject(new StreamCutError(why, bytes, timedOut)));
        out.on('error', (error) => {
          res.destroy();
          cut(`the output could not be written: ${error.message}`);
        });
        res.on('data', (chunk: Buffer) => {
          hash.update(chunk);
          bytes += chunk.length;
          if (!out.write(chunk)) {
            res.pause();
            out.once('drain', () => res.resume());
          }
        });
        res.on('aborted', () => cut('the archive was cut off'));
        res.on('error', () => cut('the archive was cut off'));
        res.on('close', () => { if (!res.complete) cut('the archive was cut off'); });
        res.on('end', () => {
          if (!res.complete) return cut('the archive was cut off');
          out.write('', () => settle(() => resolve({ kind: 'file', status, bytes, sha256: hash.digest('hex') })));
        });
      });
      req.on('error', (error) => {
        if (error instanceof RequestTimeoutError && bytes > 0) settle(() => reject(new StreamCutError(error.message, bytes, true)));
        else settle(() => reject(this.reached(error)));
      });
      if (opts.timeoutMs) req.setTimeout(opts.timeoutMs, () => req.destroy(new RequestTimeoutError(`nothing came for ${Math.round(opts.timeoutMs! / 1000)}s`)));
      req.end();
    });
  }

  /** Stream a Server-Sent Events endpoint, invoking onFrame per parsed `data:` block. */
  sse(
    path: string,
    onFrame: (frame: { event: string; data: unknown }) => void,
    opts: { timeoutMs?: number } = {},
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { ...this.target, method: 'GET', path, headers: { Accept: 'text/event-stream' } },
        (res) => {
          if ((res.statusCode || 0) >= 400) {
            reject(new Error(`SSE ${path} returned ${res.statusCode}`));
            res.resume();
            return;
          }
          let buf = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            buf += chunk;
            let sep: number;
            while ((sep = buf.indexOf('\n\n')) >= 0) {
              const block = buf.slice(0, sep);
              buf = buf.slice(sep + 2);
              let event = 'message';
              const dataLines: string[] = [];
              for (const line of block.split('\n')) {
                if (line.startsWith('event:')) event = line.slice(6).trim();
                else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
              }
              if (dataLines.length === 0) continue;
              const raw = dataLines.join('\n');
              let data: unknown = raw;
              try {
                data = JSON.parse(raw);
              } catch {
                /* keep raw */
              }
              onFrame({ event, data });
            }
          });
          res.on('end', () => resolve());
        },
      );
      req.on('error', (error) => reject(this.reached(error)));
      if (opts.timeoutMs) {
        req.setTimeout(opts.timeoutMs, () => {
          req.destroy();
          resolve();
        });
      }
      req.end();
    });
  }

  /** Open the /ws broadcast channel; onMessage fires per decoded frame, onError when it cannot open or fails. Returns a closer. */
  openWs(
    onMessage: (msg: { type: string; data: unknown }) => void,
    onOpen?: () => void,
    onError?: (error: Error) => void,
  ): { close: () => void } {
    const ws = new WebSocket('socketPath' in this.target ? `ws+unix:${this.target.socketPath}:/ws` : `ws://${this.target.host}:${this.target.port}/ws`);
    ws.on('error', (error) => onError?.(this.reached(error)));
    ws.on('open', () => onOpen?.());
    ws.on('message', (raw) => {
      try {
        const parsed = JSON.parse(raw.toString());
        if (parsed && typeof parsed.type === 'string') onMessage(parsed);
      } catch {
        /* ignore non-JSON frames */
      }
    });
    return { close: () => ws.close() };
  }
}
