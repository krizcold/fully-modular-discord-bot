import { expect } from 'vitest';
import { PG_READY_MS } from './time.mjs';

export async function untilReady(backend: { connectionState(): { state: string } }, ms: number = PG_READY_MS): Promise<void> {
  const until = Date.now() + ms;
  while (backend.connectionState().state !== 'ready' && Date.now() < until) {
    await new Promise(resolve => { setTimeout(resolve, 100); });
  }
  expect(backend.connectionState().state).toBe('ready');
}
