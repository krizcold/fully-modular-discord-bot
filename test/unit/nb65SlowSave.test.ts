import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB65: a test world's op on a machine that takes longer than the reply gate's 8 s to land a save. Every rename onto
// premium-tiers.json waits SLOW_MS while armed, as a busy disk makes it wait. With the product's window the op answers
// that the change is not confirmed (the reset to null puts back the 8 s window, which this save outlasts; nb10Verdict
// and bt4Verdict check the window the bot starts with); with the world's window (helpers/time.mjs CONFIRM_WINDOW_MS)
// the same op answers ok, and the change is stored.

const SLOW_MS = 9_000;
const slow = vi.hoisted(() => ({ target: '' }));
vi.mock('fs', async orig => {
  const real = await orig<any>();
  const nodePath = await import('path');
  const promises = {
    ...real.promises,
    rename: async (from: any, to: any) => {
      if (slow.target && nodePath.resolve(String(to)) === slow.target) await new Promise(resolve => setTimeout(resolve, SLOW_MS));
      return real.promises.rename(from, to);
    },
  };
  const wrapped = { ...real, promises };
  return { ...wrapped, default: wrapped };
});
vi.mock('../../src/bot/internalSetup/utils/payment/paymentRegistry', async orig => (await import('../helpers/p1Mocks')).bareRegistry(await orig<any>()));
vi.mock('../../src/bot/internalSetup/utils/premiumNotifications', async () => (await import('../helpers/p1Mocks')).noticeModule());

import { CONFIRM_MS, _setConfirmWindowForTests } from '../../src/bot/internalSetup/utils/dataBackends/replyGate';
import { PREMIUM, p1World } from '../helpers/p1World';

describe('NB65: a world op whose save lands after CONFIRM_MS', () => {
  const w = p1World('json');
  beforeEach(async () => {
    await w.setup();
  });
  afterEach(async () => {
    slow.target = '';
    await w.teardown();
  });

  it('answers not confirmed with the product window, which a save this slow passes', async () => {
    expect(SLOW_MS).toBeGreaterThan(CONFIRM_MS);
    _setConfirmWindowForTests(null);
    slow.target = path.resolve(PREMIUM);
    const reply = await w.setTier('low', 'Slow Low');
    expect(reply.ok).toBe(false);
    expect(reply.error).toContain('not confirmed as saved');
  });

  it("answers ok with the world's window, and the change is stored", async () => {
    slow.target = path.resolve(PREMIUM);
    const reply = await w.setTier('low', 'Slow Low');
    expect(reply).toMatchObject({ ok: true });
    expect(w.stored().tiers.low.displayName).toBe('Slow Low');
  });
});
