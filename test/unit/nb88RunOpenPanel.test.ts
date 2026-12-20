import { describe, expect, it, vi } from 'vitest';

// NB88: Open a panel runs the panel before it enters the caller's answer queue, so a slow panel holds back no deferral.

vi.mock('../../src/bot/modules/plugin-runtime/runtime/store', () => ({ MODULE_NAME: 'plugin-runtime', listPlugins: () => [], getPlugin: () => undefined }));

import { openPanelFor } from '../../src/bot/modules/plugin-runtime/runtime/panels';

describe('openPanelFor', () => {
  it('enters the answer queue only after the panel has run', async () => {
    const events: string[] = [];
    const manager = {
      getPanel: () => ({}),
      createDirectCommandContext: () => ({}),
      handlePanelInteraction: async () => {
        events.push('panel start');
        await new Promise(resolve => setTimeout(resolve, 50));
        events.push('panel end');
        return { components: [] };
      },
    };
    const interaction: any = {
      deferred: false, replied: false,
      reply: async () => { events.push('reply'); },
      followUp: async () => { events.push('followUp'); },
    };
    const inTurn = vi.fn(async (answer: () => Promise<void>) => {
      events.push('queue');
      await answer();
    });
    const ok = await openPanelFor({ panelManager: manager } as any, 'desk', 'desk', interaction, inTurn);
    expect(ok).toBe(true);
    expect(inTurn).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['panel start', 'panel end', 'queue', 'reply']);
  });
});
