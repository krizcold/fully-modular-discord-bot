import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { parentSlotAsker } from '../../src/bot/internalSetup/fleet/identifySlots';

// NB78: identify asks on the real process share the IPC router's one 'message' listener.

const savedSend = process.send;
let messageBefore: Function[];

beforeEach(() => {
  messageBefore = process.listeners('message');
});

afterEach(() => {
  vi.useRealTimers();
  for (const fn of process.listeners('message')) if (!messageBefore.includes(fn)) process.off('message', fn as any);
  process.send = savedSend;
});

describe('parentSlotAsker on the process', () => {
  it('12 open asks add no message listener, each takes the answer of its nonce, and a silent one gets null at 5 s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const sent: any[] = [];
    process.send = ((m: unknown) => { sent.push(m); return true; }) as any;
    const before = process.listeners('message').length;

    const ask = parentSlotAsker();
    const settled: (number | null | 'pending')[] = Array(12).fill('pending');
    const asks = Array.from({ length: 12 }, (_, i) => ask(i).then(v => { settled[i] = v; return v; }));

    const after = process.listeners('message').length;
    expect(after).toBeLessThanOrEqual(before + 1);
    expect(sent).toHaveLength(12);
    expect(ask.open()).toBe(12);

    process.emit('message' as any, { type: 'identify:slot', data: { nonce: 'not-any-ask', waitMs: 99 } } as any);
    await Promise.resolve();
    expect(settled.every(v => v === 'pending')).toBe(true);

    for (let i = 0; i < 11; i++) {
      process.emit('message' as any, { type: 'identify:slot', data: { nonce: sent[i].data.nonce, waitMs: 100 + i } } as any);
    }
    for (let i = 0; i < 11; i++) expect(await asks[i]).toBe(100 + i);
    expect(settled[11]).toBe('pending');
    expect(ask.open()).toBe(1);

    await vi.advanceTimersByTimeAsync(5000);
    expect(await asks[11]).toBeNull();
    expect(ask.open()).toBe(0);
    expect(process.listeners('message').length).toBe(after);
  });

  it('an ask whose send is missing, returns false or throws answers null and leaves no open ask', async () => {
    const ask = parentSlotAsker();
    delete (process as any).send;
    await expect(ask(0)).resolves.toBeNull();
    process.send = (() => false) as any;
    await expect(ask(0)).resolves.toBeNull();
    process.send = (() => { throw new Error('channel closed'); }) as any;
    await expect(ask(0)).resolves.toBeNull();
    expect(ask.open()).toBe(0);
  });

  it('a malformed or non-positive wait answers 0', async () => {
    const sent: any[] = [];
    process.send = ((m: unknown) => { sent.push(m); return true; }) as any;
    const ask = parentSlotAsker();
    for (const waitMs of [-5, 'abc', undefined, Infinity, 0]) {
      const p = ask(0);
      process.emit('message' as any, { type: 'identify:slot', data: { nonce: sent[sent.length - 1].data.nonce, waitMs } } as any);
      expect(await p).toBe(0);
    }
    expect(ask.open()).toBe(0);
  });
});
