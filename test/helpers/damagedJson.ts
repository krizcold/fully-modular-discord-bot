// A stored text damaged right after a made-up token, which Node's parse error quotes, and what of the token a text holds.
import { expect } from 'vitest';

export const TOKEN = 'Zq7Wk2Xv9Lp4Rt8Nc3Bh';
export const DAMAGED = `{"credentials": ["${TOKEN}",x]}`;

/** Every 6 character piece of the token that text holds. */
export function tokenPieces(text: string): string[] {
  return Array.from({ length: TOKEN.length - 5 }, (_, i) => TOKEN.slice(i, i + 6)).filter(piece => text.includes(piece));
}

/** Everything the given console spies were handed, an error with its message and stack. */
export function saidBy(...spies: Array<{ mock: { calls: unknown[][] } }>): string {
  return spies.flatMap(spy => spy.mock.calls)
    .map(call => call.map(arg => (arg instanceof Error ? `${arg.message} ${arg.stack}` : String(arg))).join(' '))
    .join('\n');
}

/** Node's own message for DAMAGED quotes the token: without this a case would pass with nothing to hide. */
export function expectNodeQuotesToken(): void {
  let message = '';
  try { JSON.parse(DAMAGED); } catch (error) { message = (error as Error).message; }
  expect(tokenPieces(message)).not.toEqual([]);
}
