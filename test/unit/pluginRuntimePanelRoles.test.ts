import { describe, expect, it, vi } from 'vitest';

import { PluginDef } from '../../src/bot/modules/plugin-runtime/engine/types';
import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';

// Who may open a panel by a role setting: what the editor saves and the roles each server ends up with.

vi.mock('../../src/bot/modules/plugin-runtime/runtime/store', () => ({
  MODULE_NAME: 'plugin-runtime',
  listPlugins: () => [],
  getPlugin: () => undefined,
}));

import { panelRoles } from '../../src/bot/modules/plugin-runtime/runtime/panels';

const ROLE = '111111111111111111';
const ROLE2 = '222222222222222222';
const GUILD = '333333333333333333';

function withPanel(access: object, settings: object[] = [{ id: 'staff', type: 'roles', label: 'Staff roles' }]) {
  return validatePlugin({
    formatVersion: 1, id: 'desk', name: 'Desk', description: '', enabled: true, variables: [], settings,
    panels: [{ id: 'desk', name: 'Desk', description: '', access }],
    triggers: [{ id: 'open', type: 'panelOpened', panelId: 'desk', actions: [{ type: 'showPage', content: 'Hi' }] }],
  });
}

describe('panel access by a role setting', () => {
  it('saves the setting and checks it is a role setting', () => {
    const ok = withPanel({ permission: 'none', rolesSetting: 'staff' });
    expect(ok.errors).toEqual([]);
    expect(ok.plugin.panels?.[0].access).toEqual({ permission: 'none', rolesSetting: 'staff' });
    expect(withPanel({ rolesSetting: 'gone' }).errors.map(e => e.message)).toContain('Setting "gone" does not exist; pick a role setting or add one under Settings');
    const wrong = withPanel({ rolesSetting: 'staff' }, [{ id: 'staff', type: 'text', label: 'Staff' }]);
    expect(wrong.errors.map(e => e.message)).toContain('Setting "Staff" is not a role or a role list, so it cannot say who may open this panel');
  });

  it('adds the roles each server picked to the fixed ones', () => {
    const plugin = withPanel({ roles: [ROLE], rolesSetting: 'staff' }).plugin as PluginDef;
    const panel = plugin.panels![0];
    const read = vi.fn(() => ({ staff: [ROLE2, ROLE] }));
    expect(panelRoles(plugin, panel, GUILD, read)).toEqual([ROLE, ROLE2]);
    expect(read).toHaveBeenCalledWith('desk', GUILD);
    expect(panelRoles(plugin, panel, GUILD, () => ({}))).toEqual([ROLE]);
    const open = withPanel({ rolesSetting: 'staff' }).plugin as PluginDef;
    expect(panelRoles(open, open.panels![0], GUILD, () => ({}))).toEqual([]);
  });
});
