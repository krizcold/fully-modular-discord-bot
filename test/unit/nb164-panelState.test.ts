import { afterAll, beforeAll, expect, it, vi } from 'vitest';

// NB164: how long a settings panel keeps a member's unsaved changes, and for whom. The clean-up starts with the module,
// so the clock is replaced before the module is read.

vi.mock('../../src/bot/internalSetup/utils/payment/paymentRegistry', () => ({
  getPaymentRegistry: () => ({ on: () => undefined, get: () => undefined }),
}));

const MODULE = 'nb164state';
const schema: any = {
  id: 's', version: '1', name: 'Mod', scope: 'both', sections: [{ id: 'main', name: 'Main', order: 0 }],
  settings: { n: { type: 'number', label: 'Count', section: 'main', order: 0, default: 0 } },
};
const MINUTE = 60 * 1000;
let panels: Record<'guild' | 'system', any>;
let fieldsOf: typeof import('../../src/bot/internalSetup/utils/panel/webModalFields')['buildWebModalFields'];

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const { createSettingsPanel } = await import('../../src/bot/internalSetup/utils/settings/settingsPanelFactory');
  const { registerSettingsSchema } = await import('../../src/bot/internalSetup/utils/settings/settingsDiscovery');
  ({ buildWebModalFields: fieldsOf } = await import('../../src/bot/internalSetup/utils/panel/webModalFields'));
  registerSettingsSchema(MODULE, schema);
  const moduleInfo = { name: MODULE, displayName: 'Mod', category: 'cat', path: '', schema } as never;
  panels = { guild: createSettingsPanel({ moduleInfo, panelScope: 'guild' }), system: createSettingsPanel({ moduleInfo, panelScope: 'system' }) };
});
afterAll(() => { vi.useRealTimers(); });

/** A member at the panel of a server, or with no server at the one of the shared settings. */
function member(guildId: string | null, userId: string) {
  const panel = panels[guildId ? 'guild' : 'system'];
  const context = (interaction: unknown = {}) => ({ client: { emojis: { cache: new Map() } }, guildId, userId, interaction });
  const popUp = async () => (await panel.handleButton(context(), `edit_n_${MODULE}_cat`)).modal.toJSON();
  return {
    async change(value: string) {
      const id = (await popUp()).custom_id.split('_modal_')[1];
      await panel.handleModal(context({ fields: await fieldsOf({ value, _type_value: 4 }, {} as never, null) }), id);
    },
    /** The value the pop-up of the setting opens with: the unsaved change, or else the saved 0. */
    shown: async () => /"value":"([^"]*)"/.exec(JSON.stringify(await popUp()))?.[1],
  };
}

it('unsaved changes are kept for 30 minutes after the last use and are gone at the next clean-up', async () => {
  const [ann, bob] = [member('1', 'ann'), member('1', 'bob')];
  await ann.change('7');
  await bob.change('8');
  vi.advanceTimersByTime(30 * MINUTE);
  expect(await ann.shown()).toBe('7');
  vi.advanceTimersByTime(5 * MINUTE);
  expect(await bob.shown()).toBe('0');
  expect(await ann.shown()).toBe('7');
});

it('one person has unsaved changes of their own in each server and in the shared settings', async () => {
  const places = [member('1', 'eve'), member('2', 'eve'), member(null, 'eve')];
  for (const [i, place] of places.entries()) await place.change(String(i + 1));
  expect([await places[0].shown(), await places[1].shown(), await places[2].shown()]).toEqual(['1', '2', '3']);
});
