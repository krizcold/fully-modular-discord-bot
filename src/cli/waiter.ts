/**
 * The two async-observability primitives: block on a terminal WS broadcast (--wait
 * on async verbs) and poll a GET route until a condition holds (`wait --until`).
 */

import { Client, RequestTimeoutError } from './client';

export interface WaitOutcome {
  ok: boolean;
  event: { type: string; data: unknown };
}

/**
 * Subscribe to /ws, then run `trigger` (which fires the request). Resolve with the
 * first broadcast whose type is in successTypes/failTypes and whose moduleName (if
 * given) matches. Subscribing before triggering avoids missing a fast completion.
 */
export function waitForEvent(
  client: Client,
  opts: { successTypes: string[]; failTypes: string[]; matchName?: string; timeoutMs: number },
  trigger: () => Promise<void>,
): Promise<WaitOutcome> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (r: WaitOutcome | Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.close();
      if (r instanceof Error) reject(r);
      else resolve(r);
    };

    const timer = setTimeout(() => finish(new Error('timed out waiting for completion event')), opts.timeoutMs);

    const matches = (msg: { type: string; data: unknown }): 'ok' | 'fail' | null => {
      const isSuccess = opts.successTypes.includes(msg.type);
      const isFail = opts.failTypes.includes(msg.type);
      if (!isSuccess && !isFail) return null;
      if (opts.matchName) {
        const d = msg.data as { moduleName?: string } | null;
        if (!d || d.moduleName !== opts.matchName) return null;
      }
      return isSuccess ? 'ok' : 'fail';
    };

    const conn = client.openWs(
      (msg) => {
        const verdict = matches(msg);
        if (verdict) finish({ ok: verdict === 'ok', event: msg });
      },
      () => {
        trigger().catch((err) => finish(err instanceof Error ? err : new Error(String(err))));
      },
      (error) => finish(error),
    );
  });
}

/** Evaluate a `--until` expression against a response body. `data` is the JSON body. */
function evalCondition(expr: string, data: unknown): boolean {
  // Test-tool only: the expression is operator-supplied, never untrusted input.
  const fn = new Function('data', `"use strict"; return (${expr});`) as (d: unknown) => unknown;
  return Boolean(fn(data));
}

/**
 * With `requestMinMs`, each GET waits for its answer until the deadline, or `requestMinMs` when less is left, and a
 * GET that gets no answer in that time ends the poll unmatched with `timedOut` and the last body read.
 */
export async function pollUntil(
  client: Client,
  opts: { path: string; expr: string; intervalMs: number; timeoutMs: number; requestMinMs?: number },
): Promise<{ ok: boolean; body: unknown; timedOut?: boolean }> {
  const deadline = Date.now() + opts.timeoutMs;
  let last: unknown;
  for (;;) {
    let res;
    try {
      res = opts.requestMinMs
        ? await client.request('GET', opts.path, { timeoutMs: Math.max(opts.requestMinMs, deadline - Date.now()) })
        : await client.request('GET', opts.path);
    } catch (err) {
      if (err instanceof RequestTimeoutError) return { ok: false, body: last, timedOut: true };
      throw err;
    }
    last = res.body;
    let matched = false;
    try {
      matched = evalCondition(opts.expr, res.body);
    } catch (err) {
      throw new Error(`--until expression error: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (matched) return { ok: true, body: res.body };
    if (Date.now() >= deadline) return { ok: false, body: res.body };
    await new Promise((r) => setTimeout(r, opts.intervalMs));
  }
}
