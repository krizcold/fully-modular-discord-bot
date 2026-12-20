import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { ContainerBuilder, TextDisplayBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, Message, type Client } from 'discord.js';

vi.mock('../../src/bot/internalSetup/utils/panel/panelPermissions', async orig => ({
  ...(await orig<any>()),
  checkPanelPermissions: () => true,
}));

const records = vi.hoisted(() => new Map<string, any>());
vi.mock('../../src/bot/internalSetup/utils/panel/persistentPanelStorage', async orig => ({
  ...(await orig<any>()),
  storePersistentPanel: async (panelId: string, instance: any) => {
    records.set(panelId, JSON.parse(JSON.stringify(instance)));
    return { success: true };
  },
  getPersistentPanel: async (panelId: string) => records.get(panelId) ?? null,
  updatePersistentPanelState: async () => true,
  recordPersistentPanelResponse: async () => true,
  removePersistentPanel: async () => true,
}));

import buttonEvent from '../../src/bot/internalSetup/events/interactionCreate/buttonHandler';
import dropdownEvent from '../../src/bot/internalSetup/events/interactionCreate/dropdownHandler';
import modalEvent from '../../src/bot/internalSetup/events/interactionCreate/modalSubmitHandler';
import { getPanelManager } from '../../src/bot/internalSetup/utils/panelManager';
import { registerAdminPanelHandlers } from '../../src/bot/internalSetup/utils/panel/adminPanelHandlers';
import { registerPanelButtonHandler } from '../../src/bot/internalSetup/utils/panel/panelButtonHandler';
import { registerPanelDropdownHandler } from '../../src/bot/internalSetup/utils/panel/panelDropdownHandler';
import { registerPanelModalHandler } from '../../src/bot/internalSetup/utils/panel/panelModalHandler';
import { buildBackId, buildOpenId, parseOpenId, DISCORD_MAX_CUSTOM_ID, buildPersistentWarningId, parsePersistentWarningId } from '../../src/bot/internalSetup/utils/panel/adminPanelReturn';
import { updatePanelDynamic } from '../../src/bot/internalSetup/utils/panel/persistentPanelResponse';

// NB90 (owner, 2026-12-20: "if I go to the second image of Settings, then open a setting there, go back, I'm now on
// page 1 instead of page 2"): Back returns to the list and the page the panel was opened from, also after buttons,
// dropdowns and modals inside it and when the stored navigation context is gone.

const GUILD = '555555555555555555';
const USER = '222222222222222222';
const LONG_ID = 'x'.repeat(62);
const FITS_72 = `z${'q'.repeat(71)}`;
const FALLS_77 = `z${'r'.repeat(76)}`;
const TOO_LONG_78 = `y${'s'.repeat(77)}`;
const EMOJI_CAT = '\u{1F600}\u{1F601}\u{1F602}';
const EMOJI_PANEL = `e_${'z'.repeat(50)}`;

const client = {
  buttonHandlers: new Map(),
  dropdownHandlers: new Map(),
  modalHandlers: new Map(),
  guilds: { cache: new Map() },
  users: { cache: new Map() },
  channels: {
    fetch: async () => ({
      isTextBased: () => true,
      messages: { edit: async (_id: string, payload: any) => { show(payload); } },
    }),
  },
} as unknown as Client & Record<string, any>;

function view(id: string, title: string) {
  const c = new ContainerBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent(title));
  c.addActionRowComponents(new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`panel_${id}_btn_noop`).setLabel('x').setStyle(ButtonStyle.Secondary)));
  return { components: [c], flags: 32768 } as any;
}

function panel(id: string, category: string) {
  return {
    id, name: id, description: id, category, showInAdminPanel: true, panelScope: 'guild',
    callback: async () => view(id, `open ${id}`),
    handleButton: async () => view(id, `button ${id}`),
    handleDropdown: async () => view(id, `dropdown ${id}`),
    handleModal: async () => view(id, `modal ${id}`),
  };
}

let lastIds: string[] = [];
let message: any;

function idsOf(response: any): string[] {
  const out: string[] = [];
  const walk = (c: any) => {
    if (!c || typeof c !== 'object') return;
    if (c.type === 2 && c.custom_id) out.push(c.custom_id);
    for (const x of c.components || []) walk(x);
    if (c.accessory) walk(c.accessory);
  };
  for (const c of response.components || []) walk(typeof c.toJSON === 'function' ? c.toJSON() : c);
  return out;
}

function show(response: any) {
  message.components = (response.components || []).map((c: any) => (typeof c.toJSON === 'function' ? c.toJSON() : c));
  lastIds = idsOf(response);
}

function base(customId: string) {
  const i: any = {
    customId, user: { id: USER, tag: 'u' }, guildId: GUILD, member: null, client, message,
    createdTimestamp: Date.now(), deferred: false, replied: false,
    inGuild: () => true,
    isButton: () => false, isAnySelectMenu: () => false, isModalSubmit: () => false,
    update: async (r: any) => { i.replied = true; show(r); },
    deferUpdate: async () => { i.deferred = true; },
    editReply: async (r: any) => { show(r); },
    reply: async () => { i.replied = true; },
    followUp: async () => undefined,
    showModal: async () => undefined,
  };
  return i;
}

async function press(customId: string) {
  expect(lastIds).toContain(customId);
  const i = base(customId);
  i.isButton = () => true;
  await buttonEvent(client, i);
}

async function choose(customId: string) {
  const i = base(customId);
  i.isAnySelectMenu = () => true;
  i.values = ['a'];
  i.componentType = 3;
  await dropdownEvent(client, i);
}

async function submit(customId: string) {
  const i = base(customId);
  i.isModalSubmit = () => true;
  i.fields = { fields: new Map(), getTextInputValue: () => '' };
  await modalEvent(client, i);
}

const backId = () => lastIds.find(id => id.startsWith('admin_panel_guild_back'))!;
const isOpenId = (id: string) => id.startsWith('admin_panel_guild_go_') || id.startsWith('admin_panel_guild_open_');
const openOf = (panelId: string) => lastIds.find(id => isOpenId(id) && parseOpenId('guild', id).panelId === panelId)!;

let nextMessage = 0;
function freshMessage() {
  message = { id: `m-${++nextMessage}`, createdTimestamp: Date.now(), components: [] };
}

beforeAll(() => {
  const manager = getPanelManager(client);
  for (let n = 0; n < 20; n++) manager.registerPanel(panel(`s${String(n).padStart(2, '0')}`, 'Settings') as any);
  for (let n = 0; n < 8; n++) manager.registerPanel(panel(`solo${n}`, `Cat ${n}`) as any);
  manager.registerPanel({ ...panel('szz', 'Settings'), persistent: true } as any);
  manager.registerPanel(panel(LONG_ID, 'Long') as any);
  for (let n = 0; n < 8; n++) manager.registerPanel(panel(`long${n}`, 'Long') as any);
  for (let n = 0; n < 16; n++) manager.registerPanel(panel(`w${String(n).padStart(2, '0')}`, 'W') as any);
  manager.registerPanel(panel(FITS_72, 'W') as any);
  manager.registerPanel(panel(FALLS_77, 'W') as any);
  manager.registerPanel(panel(TOO_LONG_78, 'Y') as any);
  manager.registerPanel(panel('y1', 'Y') as any);
  manager.registerPanel(panel(EMOJI_PANEL, EMOJI_CAT) as any);
  manager.registerPanel(panel('e2', EMOJI_CAT) as any);
  registerAdminPanelHandlers(client, 'guild');
  registerPanelButtonHandler(client, manager.handleButtonInteraction.bind(manager), (client as any).panels);
  registerPanelDropdownHandler(client, manager.handleDropdownInteraction.bind(manager), (client as any).panels);
  registerPanelModalHandler(client, manager.handleModalInteraction.bind(manager), (client as any).panels);
});

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  freshMessage();
});
afterEach(() => vi.restoreAllMocks());

function list(page: number, category?: string) {
  show(getPanelManager(client).generateAdminPanel(page, category, GUILD, 'guild', USER));
}

const onSettingsPage2 = () => expect(lastIds).toContain(openOf('s08'));

describe('Back from a panel', () => {
  it('returns to page 2 of the category it was opened from', async () => {
    list(1, 'Settings');
    await press(openOf('s09'));
    expect(lastIds).not.toContain(openOf('s09'));
    await press(backId());
    onSettingsPage2();
  });

  it('returns to page 2 of the main menu', async () => {
    list(1);
    expect(openOf('solo5')).toBeTruthy();
    await press(openOf('solo5'));
    await press(backId());
    expect(openOf('solo5')).toBeTruthy();
    expect(openOf('solo0')).toBeUndefined();
  });

  it('returns to page 2 after a button and a dropdown inside the panel', async () => {
    list(1, 'Settings');
    await press(openOf('s10'));
    await press('panel_s10_btn_noop');
    await choose('panel_s10_dropdown_d');
    await press(backId());
    onSettingsPage2();
  });

  it('returns to page 2 after a modal inside the panel', async () => {
    list(1, 'Settings');
    await press(openOf('s11'));
    await submit('panel_s11_modal_m');
    await press(backId());
    onSettingsPage2();
  });

  it('returns to page 2 when the stored navigation context is gone (a restart)', async () => {
    list(1, 'Settings');
    await press(openOf('s12'));
    const components = message.components;
    freshMessage();
    message.components = components;
    await choose('panel_s12_dropdown_d');
    freshMessage();
    message.components = components;
    await press(backId());
    onSettingsPage2();
  });

  it('shows the last page that exists when the stored page is past the end', async () => {
    list(1, 'Settings');
    const back = buildBackId('guild', { category: 'Settings', page: 7 });
    lastIds.push(back);
    await press(back);
    expect(lastIds).toContain(openOf('s16'));
    expect(lastIds.some(isOpenId)).toBe(true);
  });

  it('keeps a long panel id within 100 characters and still returns to its page', async () => {
    list(1, 'Long');
    const open = openOf(LONG_ID);
    expect(open).toBeTruthy();
    expect(open.length).toBeLessThanOrEqual(DISCORD_MAX_CUSTOM_ID);
    expect(parseOpenId('guild', open).target).toEqual({ category: 'Long', page: 1, menuPage: 0 });
    for (const id of lastIds) expect(id.length).toBeLessThanOrEqual(DISCORD_MAX_CUSTOM_ID);
    await press(open);
    expect(backId().length).toBeLessThanOrEqual(DISCORD_MAX_CUSTOM_ID);
    await press(backId());
    expect(lastIds).toContain(open);
    expect(buildBackId('guild', { category: 'c'.repeat(90), page: 3 }).length).toBeLessThanOrEqual(DISCORD_MAX_CUSTOM_ID);
  });
});

describe('Back from a persistent panel opened from the list', () => {
  async function postFromPage3(restartFirst = false) {
    list(2, 'Settings');
    await press(openOf('szz'));
    const confirm = lastIds.find(id => parsePersistentWarningId(id)?.panelId === 'szz')!;
    expect(confirm).toBeTruthy();
    expect(lastIds).toContain(confirm);
    if (restartFirst) {
      const components = message.components;
      freshMessage();
      message.components = components;
    }
    const i = base(confirm);
    i.isButton = () => true;
    const posted = Object.assign(Object.create(Message.prototype), { id: 'posted-1', channelId: 'c1' });
    i.channel = { send: async (payload: any) => { freshMessage(); message.id = posted.id; show(payload); return posted; } };
    i.deleteReply = async () => undefined;
    await buttonEvent(client, i);
    expect(message.id).toBe('posted-1');
  }

  const onSettingsPage3 = () => expect(lastIds).toContain(openOf('s16'));

  it('returns to page 3 of the category from the posted panel', async () => {
    await postFromPage3();
    await press(backId());
    onSettingsPage3();
  });

  it('returns to page 3 when the navigation context is gone before "Open Persistent Panel"', async () => {
    await postFromPage3(true);
    await press(backId());
    onSettingsPage3();
  });

  it('reads the confirm id for any panel id, category and access method within 100 characters', () => {
    const panelId = `p_${'x'.repeat(70)}_n`;
    for (const accessMethod of ['system_panel', 'guild_panel', 'direct_command', 'web_ui'] as const) {
      for (const target of [undefined, { page: 4 }, { category: 'A_b~c', page: 2 }, { category: '\u{1F600}'.repeat(20), page: 9 }]) {
        const id = buildPersistentWarningId(panelId, accessMethod, target);
        expect(id.length).toBeLessThanOrEqual(DISCORD_MAX_CUSTOM_ID);
        const parsed = parsePersistentWarningId(id)!;
        expect(parsed.panelId).toBe(panelId);
        expect(parsed.accessMethod).toBe(accessMethod);
      }
    }
    expect(parsePersistentWarningId(buildPersistentWarningId('n_1', 'guild_panel', { category: 'S', page: 2 })))
      .toEqual({ panelId: 'n_1', accessMethod: 'guild_panel', target: { category: 'S', page: 2 } });
  });

  it('returns to page 3 after a refresh through updatePanelDynamic and a restart', async () => {
    await postFromPage3();
    const ok = await updatePanelDynamic(
      { client, interaction: null, panelId: 'szz', userId: USER, guildId: GUILD, accessMethod: 'guild_panel', navigationStack: [] } as any,
      'szz', view('szz', 'refreshed szz'));
    expect(ok).toBe(true);
    expect(lastIds).toContain('panel_szz_btn_noop');
    const components = message.components;
    freshMessage();
    message.components = components;
    await press(backId());
    onSettingsPage3();
  });
});

describe('Open ids within 100 characters', () => {
  const opened = (panelId: string) => expect(lastIds).toContain(`panel_${panelId}_btn_noop`);

  it('carries page 3 for a 72-character panel id and Back returns there with no stored context', async () => {
    list(2, 'W');
    const open = openOf(FITS_72);
    expect(open.startsWith('admin_panel_guild_go_2~W~0_')).toBe(true);
    expect(open.length).toBeLessThanOrEqual(DISCORD_MAX_CUSTOM_ID);
    await press(open);
    opened(FITS_72);
    const components = message.components;
    freshMessage();
    message.components = components;
    await press(backId());
    expect(lastIds).toContain(openOf(FITS_72));
  });

  it('falls back to the main menu as the return target for a 77-character panel id and still opens it', async () => {
    list(2, 'W');
    const open = openOf(FALLS_77);
    expect(open).toBe(`admin_panel_guild_go_0_${FALLS_77}`);
    expect(open.length).toBe(DISCORD_MAX_CUSTOM_ID);
    await press(open);
    opened(FALLS_77);
  });

  it('drops an emoji category that cannot fit and opens the right panel', async () => {
    list(0, EMOJI_CAT);
    const open = openOf(EMOJI_PANEL);
    expect(open).toBe(`admin_panel_guild_go_0_${EMOJI_PANEL}`);
    await press(open);
    opened(EMOJI_PANEL);
  });

  it('leaves out the button of a 78-character panel id and logs it once', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const lines = () => errors.mock.calls.filter(c => String(c[0]).startsWith('[Panel]') && String(c[0]).includes(TOO_LONG_78));
    list(0, 'Y');
    expect(openOf('y1')).toBeTruthy();
    expect(openOf(TOO_LONG_78)).toBeUndefined();
    for (const id of lastIds) expect(id.length).toBeLessThanOrEqual(DISCORD_MAX_CUSTOM_ID);
    expect(lines()).toHaveLength(1);
    expect(String(lines()[0][0])).toContain('78');
    list(0, 'Y');
    expect(openOf('y1')).toBeTruthy();
    expect(lines()).toHaveLength(1);
  });

  it.each([
    ['shop_pg_2', undefined, 0], ['shop_pg_2', undefined, 1], ['shop_pg_2', 'Tools_pg_1', 0], ['shop', 'Tools_pg_1', 1],
    ['a_fromcat_b', 'x~y_pg_3', 1], ['a~b_fromcat_c', 'c_fromcat_d', 4], ['42_7', '12_3', 11],
    ['\u{1F600}_x', '\u{1F601}~_pg_2', 2], ['p~1', '~', 3],
  ])('reads panel %s from category %s on page index %i', (panelId, category, page) => {
    const target = category ? { category, page } : { page };
    const id = buildOpenId('guild', panelId, target)!;
    expect(id.startsWith('admin_panel_guild_go_')).toBe(true);
    expect(parseOpenId('guild', id)).toEqual({ panelId, target });
  });

  it('keeps the panel id and category when the page is dropped for the length limit', () => {
    const panelId = `p${'x'.repeat(50)}_pg_9`;
    const id = buildOpenId('guild', panelId, { category: 'Tools_pg_1', page: 12345678901 })!;
    expect(id.length).toBeLessThanOrEqual(DISCORD_MAX_CUSTOM_ID);
    expect(parseOpenId('guild', id)).toEqual({ panelId, target: { category: 'Tools_pg_1', page: 0 } });
  });

  it("reads today's Open id as a panel id with no return target", () => {
    expect(parseOpenId('system', 'admin_panel_system_open_a_fromcat_b')).toEqual({ panelId: 'a_fromcat_b' });
  });
});
