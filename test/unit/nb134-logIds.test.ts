import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

const store = vi.hoisted(() => ({ plugins: [] as any[], read: (): any => { throw new Error('broken'); } }));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/store', () => ({ MODULE_NAME: 'plugin-runtime', listPlugins: () => store.plugins, getPlugin: () => store.read() }));

import systemInfo from '../../src/bot/internalSetup/panels/systemInfo';
import updateManager from '../../src/bot/internalSetup/panels/updateManager';
import { PanelManager } from '../../src/bot/internalSetup/utils/panelManager';
import { panelSite } from '../../src/bot/internalSetup/utils/panel/panelCustomIds';
import { PanelWebUIAdapter } from '../../src/bot/internalSetup/utils/panel/panelWebUIAdapter';
import { syncPanels } from '../../src/bot/modules/plugin-runtime/runtime/panels';

// NB137: a panel's button, menu and pop-up ids can hold user ids and values. The log lines of the web panel's adapter,
// the panel manager, the Update panel, plugin panels and the example pop-up name where a press went, never the id. The Discord
// handlers' lines are in r1j2PanelAck.test.ts.

const ID = '123456789012345678';
const EXAMPLE_MODAL = path.resolve(__dirname, '../../src/bot/modules/examples/commands/exampleModal.ts');
let spies: MockInstance[];
beforeEach(() => { spies = (['log', 'warn', 'error'] as const).map(level => vi.spyOn(console, level).mockImplementation(() => undefined)); });
afterEach(() => { vi.restoreAllMocks(); });
const said = () => spies.flatMap(spy => spy.mock.calls.map(call => String(call[0])));

const broken = async () => { throw new Error('broken'); };
const client = { guilds: { cache: new Map(), fetch: async () => undefined }, users: { cache: new Map(), fetch: async () => undefined } };
const panel = (handlers: object) => ({ id: 'p', name: 'p', _moduleName: 'mod', callback: async () => ({ content: 'View' }), ...handlers });

describe('NB137: a failed press', () => {
  it('in the web panel is logged with the panel, the handler and the module', async () => {
    const adapter = new PanelWebUIAdapter(client as never, new Map([['p', panel({ handleButton: broken })]]) as never, {} as never);
    expect(await adapter.handleWebUIButton('p', `panel_p_btn_view_${ID}`, 'web-ui-owner')).toEqual({ success: false, error: 'broken' });
    expect(said()).toContain('[PanelWebUIAdapter] Error executing button p/view (module mod):');
    expect(said().join('\n')).not.toContain(ID);
  });

  it("on a module's own button in the web panel is logged with the key the module registered", async () => {
    const own = { ...client, buttonHandlers: new Map([['give_away', { handler: broken }]]) };
    const adapter = new PanelWebUIAdapter(own as never, new Map([['p', panel({ handleButton: async () => null })]]) as never, {} as never);
    expect(await adapter.handleWebUIButton('p', `give_away_${ID}`, 'web-ui-owner')).toEqual({ success: false, error: 'broken' });
    expect(said()).toContain('[PanelWebUIAdapter] Error executing registered handler give_away:');
    expect(said().join('\n')).not.toContain(ID);
  });

  it.each(['button', 'modal'] as const)('of a %s in the panel manager is logged the same way', async kind => {
    const own = panel({ handleButton: broken, handleModal: broken });
    const manager = Object.assign(Object.create(PanelManager.prototype), { getPanel: () => own }) as PanelManager;
    const context = { panelId: 'p', userId: 'web-ui-owner', guildId: null, accessMethod: 'web_ui', interaction: null, client } as never;
    await (kind === 'button' ? manager.handleButtonInteraction(context, `view_${ID}`) : manager.handleModalInteraction(context, `view_${ID}`));
    expect(said()).toContain(`[PanelManager] Error in panel ${kind} p/view (module mod):`);
    expect(said().join('\n')).not.toContain(ID);
  });
});

describe('NB137: a failed press on a plugin panel', () => {
  const SITE = '[PluginRuntime] Panel plg-desk-main';
  it.each([
    ['handleButton', `b:take:${ID}`, 'button take'], ['handleButton', `b:${ID}`, 'button'], ['handleButton', `b:take:${ID}_more`, 'button'],
    ['handleButton', `l:0:${ID}_btn_list_d_next_2`, 'button of a list (listPage)'], ['handleButton', `l:0:${ID}_btn_list_edit_3`, 'button of a list (listOpen)'],
    ['handleModal', 'f:ask', 'form ask'], ['handleModal', `f:${ID}`, 'form'], ['handleModal', `x:${ID}`, 'form'],
  ] as const)('%s %s is logged as its kind and the name the plugin gave it, without the value (%#)', async (handler, id, name) => {
    store.plugins = [{
      id: 'desk', name: 'Desk', enabled: true, panels: [{ id: 'main', name: 'Main', description: '' }],
      triggers: [{ id: 't', type: 'panelButton', panelId: 'main', buttonId: 'take', actions: [] }, { id: 'f', type: 'form', formId: 'ask', fields: [], actions: [] }],
    }];
    const registered = new Map<string, any>();
    syncPanels({ panelManager: { registerPanel: (options: any) => { registered.set(options.id, options); } } } as never);
    await registered.get('plg-desk-main')[handler]({ userId: 'web-ui-owner' }, id);
    expect(said()).toContain(`${SITE} ${name} failed:`);
    expect(said().join('\n')).not.toContain(ID);
  });
});

describe('NB137: the actions of one panel', () => {
  it.each([
    ...['guild_detail', 'guild_leave', 'guild_blacklist', 'confirm_leave', 'confirm_blacklist', 'show_note_modal', 'unblacklist', 'note'].map(name => [systemInfo, name, ID]),
    ...['guilds_page', 'guilds_filtered_page', 'blacklist_page'].map(name => [systemInfo, name, '3']),
    ...['clear_search', 'show_search_modal', 'blacklist', 'guilds'].map(name => [systemInfo, name, '']),
    ...['update_system', 'update_modules', 'update_everything', 'check_updates', 'back_to_main'].map(name => [updateManager, name, '']),
    [updateManager, 'update_module', 'other'],
  ] as Array<[typeof systemInfo, string, string]>)('are told apart in the log, without the id (%#)', (own, name, value) => {
    expect(panelSite(own, own.id, value ? `${name}_${value}` : name)).toBe(`${own.id}/${name}`);
  });

  it('are named by their first word when the panel declares its names as something else than a list', () => {
    expect(panelSite({ handlerNames: 'view_all' }, 'p', `view_all_${ID}`)).toBe('p/view');
  });
});

describe('NB137: a press or a submit that worked', () => {
  it('on the Update panel names the button and not who pressed it', async () => {
    await updateManager.handleButton!({ panelId: 'update_manager', userId: ID, guildId: null, accessMethod: 'web_ui', interaction: null, client } as never, 'close');
    expect(said()).toContain('[UpdateManagerPanel] Button close pressed');
    expect(said().join('\n')).not.toContain(ID);
  });

  it('on the Update panel leaves out what follows the name of the button', async () => {
    await updateManager.handleButton!({ panelId: 'update_manager', userId: ID, guildId: null, accessMethod: 'web_ui', interaction: null, client } as never, `close_${ID}`);
    expect(said()).toContain('[UpdateManagerPanel] Button close pressed');
    expect(said().join('\n')).not.toContain(ID);
  });

  it('of the example pop-up names the pop-up and none of what was typed', async () => {
    const handlers = new Map<string, any>();
    const bot = { modalHandlers: handlers };
    const loaded: any = await import(/* @vite-ignore */ EXAMPLE_MODAL);
    (loaded.default ?? loaded).initialize(bot);
    const [entry] = handlers.values();
    const handler = typeof entry === 'function' ? entry : entry.handler;
    const reply = vi.fn(async () => undefined);
    await handler(bot, { customId: `example_feedback_modal_${ID}`, fields: { getTextInputValue: () => 'typed text' }, reply });
    expect(reply).toHaveBeenCalledTimes(1);
    expect(said()).toContain('[ExampleModal] Pop-up submitted: example_feedback_modal');
    expect(said().join('\n')).not.toMatch(new RegExp(`${ID}|typed text`));
  });
});
