import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { heldApi, mount, settle } from '../helpers/jsxRig';

// NB161: while a press updates more than one module, the App Store tab and the Update tab say how it goes.

const at = (rel: string) => path.join(__dirname, '../../src/webui/public/components', rel);
const text = (n: number) => `Updating ${n} modules. Their new files are stored first and compiled together, then each module is loaded in turn.`;
const updatesOf = (names: string[]) => names.map(moduleName => ({ moduleName, hasUpdate: true, installedVersion: '1.0.0', availableVersion: '2.0.0' }));

function rig() {
  const held = heldApi();
  const answer = async (url: string, value: unknown) => {
    held.calls.find(c => c.url === url && !c.done)!.answer(value);
    await settle();
  };
  return { held, answer };
}

describe('the App Store tab', () => {
  async function shown(names: string[]) {
    const { held, answer } = rig();
    const view = mount(at('AppStorePanel.jsx'), 'ModulesView', {
      modules: names.map(name => ({ name, version: '2.0.0', repoId: 'r1' })), installed: Object.fromEntries(names.map(name => [name, { name, version: '1.0.0', loaded: true }])),
      installJobs: {}, ownJobIds: new Set(), onJobQueued: () => undefined, categories: ['all'], categoryFilter: 'all', onCategoryChange: () => undefined,
      onSelectModule: () => undefined, onModuleChanged: () => undefined, repositories: [{ id: 'r1' }], tiers: {},
    }, { api: held.api, showToast: vi.fn(), wsClient: { on: () => () => undefined }, window: { location: { hash: '' }, addEventListener: () => undefined, removeEventListener: () => undefined } });
    view.button(/^Check Updates$/).props.onClick();
    await answer('/update/check-all', { success: true, modules: { updates: updatesOf(names) } });
    const lines = () => view.all(el => el.type === 'p').map(view.text).filter(line => line.startsWith('Updating '));
    return { view, answer, lines };
  }

  it('two updates: the line from the press until the answer', async () => {
    const { view, answer, lines } = await shown(['a', 'b']);
    expect(lines()).toEqual([]);
    view.button(/^Update All/).props.onClick();
    await settle();
    expect(lines()).toEqual([text(2)]);
    await answer('/update/modules-and-reload', { success: true, download: { updated: [{ moduleName: 'a' }, { moduleName: 'b' }] } });
    expect(lines()).toEqual([]);
  });

  it('one update, and the Update button of one card among two: no line', async () => {
    const one = await shown(['a']);
    one.view.button(/^Update All/).props.onClick();
    await settle();
    expect(one.lines()).toEqual([]);
    const two = await shown(['a', 'b']);
    two.view.button(/^Update$/).props.onClick({ stopPropagation: () => undefined });
    await settle();
    expect(two.lines()).toEqual([]);
  });
});

describe('the Update tab', () => {
  async function pressed(names: string[], button: RegExp): Promise<string[]> {
    const { held, answer } = rig();
    const view = mount(at('update/UpdateStatus.jsx'), 'UpdateStatus', { api: held.api, status: null, onRefresh: () => undefined },
      { window: { location: {} }, disabledButtonStyle: () => ({}), confirm: () => true });
    view.button(/^Check for Updates$/).props.onClick();
    await answer('/update/check-all', { success: true, updaterType: 'managed', baseCode: { checked: true, hasUpdates: true }, modules: { checked: true, updatesAvailable: names.length, updates: updatesOf(names), errors: [] } });
    view.button(button).props.onClick();
    await settle();
    return view.all(el => /action-message-/.test(el.props.className ?? '')).map(view.text);
  }

  it('Update Modules with two updates tells how they go; with one it says nothing', async () => {
    expect(await pressed(['a', 'b'], /^Update Modules$/)).toEqual([text(2)]);
    expect(await pressed(['a'], /^Update Modules$/)).toEqual([]);
  });

  it('Update Everything promises no load: a bot that keeps its data in files loads them at the restart', async () => {
    expect(await pressed(['a', 'b'], /^Update Everything$/)).toEqual(['Updating 2 modules. The system update is requested after them.']);
    expect(await pressed(['a'], /^Update Everything$/)).toEqual([]);
  });
});
