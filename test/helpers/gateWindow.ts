import { afterEach, beforeEach } from 'vitest';
import { _setConfirmWindowForTests } from '../../src/bot/internalSetup/utils/dataBackends/replyGate';
import { CONFIRM_WINDOW_MS } from './time.mjs';

/** Gives the gated ops of each test in the file CONFIRM_WINDOW_MS in place of the product's CONFIRM_MS (time.mjs). */
export function useTestConfirmWindow(): void {
  beforeEach(() => { _setConfirmWindowForTests(CONFIRM_WINDOW_MS); });
  afterEach(() => { _setConfirmWindowForTests(null); });
}
