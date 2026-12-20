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
  loadPersistentPanels: async (guildId?: string) => (guildId ? Object.fromEntries(records) : {}),
  updatePersistentPanelState: async () => true,
  recordPersistentPanelResponse: async () => true,
  removePersistentPanel: async () => true,
}));

import buttonEvent from '../../src/bot/internalSetup/events/interactionCreate/buttonHandler';
import modalEvent from '../../src/bot/internalSetup/events/interactionCreate/modalSubmitHandler';
import { getPanelManager } from '../../src/bot/internalSetup/utils/panelManager';
import { registerAdminPanelHandlers, registerCategoryWarningHandlers } from '../../src/bot/internalSetup/utils/panel/adminPanelHandlers';
import { registerPanelButtonHandler } from '../../src/bot/internalSetup/utils/panel/panelButtonHandler';
import { registerPanelModalHandler } from '../../src/bot/internalSetup/utils/panel/panelModalHandler';
import { recoverPersistentPanels } from '../../src/bot/internalSetup/utils/panel/persistentPanelRecovery';
import {
  DISCORD_MAX_CUSTOM_ID, parseOpenId, buildBackId, buildPersistentWarningId, parsePersistentWarningId, categoryKey, encodeCategoryPart,
  buildCategoryId, parseCategoryId,
} from '../../src/bot/internalSetup/utils/panel/adminPanelReturn';

// NB91: the main-menu page a category was browsed from travels with the category, and every id carrying a category fits.

const GUILD = '555555555555555555';
const USER = '222222222222222222';
const EMOJI_100 = '\u{1F600}'.repeat(100);
const ASCII_100 = 'abcdefghij'.repeat(10);
const SPECIAL = 'a_b~c#d';
const KEY_NAME = '#0123456789ab';
const LONG_CATS: [string, string][] = [['em', EMOJI_100], ['as', ASCII_100], ['sp', SPECIAL], ['ky', KEY_NAME]];

const client = {
  buttonHandlers: new Map(),
  dropdownHandlers: new Map(),
  modalHandlers: new Map(),
  guilds: { cache: new Map([[GUILD, {}]]) },
  users: { cache: new Map() },
  channels: {
    fetch: async () => ({
      isTextBased: () => true,
      messages: {
        edit: async (_id: string, payload: any) => { show(payload); },
        fetch: async (id: string) => Object.assign(Object.create(Message.prototype), { id, channelId: 'c1', components: [] }),
      },
    }),
  },
} as unknown as Client & Record<string, any>;

function view(id: string) {
  const c = new ContainerBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent(`open ${id}`));
  c.addActionRowComponents(new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`panel_${id}_btn_noop`).setLabel('x').setStyle(ButtonStyle.Secondary)));
  return { components: [c], flags: 32768 } as any;
}

function panel(id: string, category: string, order: number, extra: Record<string, unknown> = {}) {
  return {
    id, name: id, description: id, category, showInAdminPanel: true, panelScope: 'guild', adminPanelOrder: order,
    callback: async () => view(id),
    handleButton: async () => view(id),
    handleModal: async () => view(id),
    ...extra,
  };
}

let lastIds: string[] = [];
let texts: string[] = [];
let message: any;

function walk(response: any) {
  const ids: string[] = [];
  const contents: string[] = [];
  const go = (c: any) => {
    if (!c || typeof c !== 'object') return;
    if (c.type === 2 && c.custom_id) ids.push(c.custom_id);
    if (c.type === 10 && typeof c.content === 'string') contents.push(c.content);
    for (const x of c.components || []) go(x);
    if (c.accessory) go(c.accessory);
  };
  for (const c of response.components || []) go(typeof c.toJSON === 'function' ? c.toJSON() : c);
  return { ids, contents };
}

function show(response: any) {
  message.components = (response.components || []).map((c: any) => (typeof c.toJSON === 'function' ? c.toJSON() : c));
  ({ ids: lastIds, contents: texts } = walk(response));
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

async function press(customId: string, check = true) {
  if (check) expect(lastIds).toContain(customId);
  const i = base(customId);
  i.isButton = () => true;
  await buttonEvent(client, i);
}

async function submit(customId: string) {
  const i = base(customId);
  i.isModalSubmit = () => true;
  i.fields = { fields: new Map(), getTextInputValue: () => '' };
  await modalEvent(client, i);
}

let nextMessage = 0;
function freshMessage(keep = false) {
  const components = message?.components ?? [];
  message = { id: `m-${++nextMessage}`, createdTimestamp: Date.now(), components: keep ? components : [] };
}

const browseOf = (category: string) => lastIds.find(id => {
  const parsed = parseCategoryId('guild', id);
  return parsed?.page === 0 && id === buildCategoryId('guild', category, 0, parsed.menuPage);
});
const openOf = (panelId: string) => lastIds.find(id => (id.startsWith('admin_panel_guild_go_') || id.startsWith('admin_panel_guild_open_')) && parseOpenId('guild', id).panelId === panelId);
const backId = () => lastIds.find(id => id.startsWith('admin_panel_guild_back'))!;
const menuBack = () => lastIds.find(id => id.startsWith('admin_panel_guild_menu'))!;
const nextPage = () => lastIds.filter(id => id.startsWith('admin_panel_guild_cat_')).pop()!;

const onMenuPage4 = () => { expect(browseOf('Big')).toBeTruthy(); expect(texts.some(t => t.startsWith('## Guild Panel'))).toBe(true); };
const onCategory = (name: string) => expect(texts).toContain(`# ${name}`);
const onBigPage2 = () => { onCategory('Big'); expect(openOf('b08')).toBeTruthy(); expect(openOf('b00')).toBeUndefined(); };
const onBigPage3 = () => { onCategory('Big'); expect(openOf('b16')).toBeTruthy(); };

function list(page: number, category?: string, menuPage?: number) {
  show(getPanelManager(client).generateAdminPanel(page, category, GUILD, 'guild', USER, menuPage));
}

beforeAll(() => {
  const manager = getPanelManager(client);
  for (let n = 0; n < 18; n++) manager.registerPanel(panel(`f${String(n).padStart(2, '0')}`, `Filler ${String(n).padStart(2, '0')}`, n + 1) as any);
  for (let n = 0; n < 20; n++) manager.registerPanel(panel(`b${String(n).padStart(2, '0')}`, 'Big', 100) as any);
  manager.registerPanel(panel('bp', 'Big', 100, { persistent: true }) as any);
  for (let n = 0; n < 9; n++) manager.registerPanel(panel(`m${n}`, 'Filler 07', 8) as any);
  for (let n = 0; n < 9; n++) manager.registerPanel(panel(`m${n}`, 'Filler 07', 8) as any);
  manager.registerPanel(panel('adv1', 'Advanced', 101) as any);
  manager.registerPanel(panel('adv2', 'Advanced', 101) as any);
  LONG_CATS.forEach(([tag, name], k) => {
    manager.registerPanel(panel(`${tag}1`, name, 102 + k, { persistent: true }) as any);
    manager.registerPanel(panel(`${tag}2`, name, 102 + k) as any);
  });
  registerAdminPanelHandlers(client, 'guild');
  registerCategoryWarningHandlers(client);
  registerPanelButtonHandler(client, manager.handleButtonInteraction.bind(manager), (client as any).panels);
  registerPanelModalHandler(client, manager.handleModalInteraction.bind(manager), (client as any).panels);
});

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  records.clear();
  freshMessage();
});
afterEach(() => vi.restoreAllMocks());

describe('Back from a category returns to the main-menu page it was browsed from', () => {
  it('after paging inside the category', async () => {
    list(3);
    onMenuPage4();
    await press(browseOf('Big')!);
    onCategory('Big');
    await press(nextPage());
    onBigPage2();
    await press(menuBack());
    onMenuPage4();
  });

  it("through the warning's Proceed", async () => {
    list(3);
    await press(browseOf('Advanced')!);
    const proceed = lastIds.find(id => id.startsWith('category_warning_confirm_'))!;
    expect(proceed).toBeTruthy();
    await press(proceed);
    onCategory('\u26A0\uFE0F Advanced');
    await press(menuBack());
    onMenuPage4();
  });

  it("through the warning's Go Back", async () => {
    list(3);
    await press(browseOf('Advanced')!);
    await press(lastIds.find(id => id.startsWith('category_warning_cancel_'))!);
    onMenuPage4();
  });

  it("after a panel opened from category page 2: the panel's Back, then the category's Back", async () => {
    list(3);
    await press(browseOf('Big')!);
    await press(nextPage());
    await press(openOf('b09')!);
    expect(lastIds).toContain('panel_b09_btn_noop');
    await press(backId());
    onBigPage2();
    await press(menuBack());
    onMenuPage4();
  });

  it('from the ids alone, with no stored context, as after a restart', async () => {
    list(3);
    await press(browseOf('Big')!);
    freshMessage(true);
    await press(nextPage());
    freshMessage(true);
    await press(openOf('b10')!);
    freshMessage(true);
    await press(backId());
    onBigPage2();
    freshMessage(true);
    await press(menuBack());
    onMenuPage4();
  });

  it('after a button inside the panel with no stored context', async () => {
    list(1, 'Big', 3);
    await press(openOf('b11')!);
    freshMessage(true);
    await press('panel_b11_btn_noop');
    expect(lastIds).toContain('panel_b11_btn_noop');
    freshMessage(true);
    await press(backId());
    onBigPage2();
    await press(menuBack());
    onMenuPage4();
  });

  it('after a modal submit inside the panel with no stored context', async () => {
    list(1, 'Big', 3);
    await press(openOf('b12')!);
    freshMessage(true);
    await submit('panel_b12_modal_m');
    expect(lastIds).toContain('panel_b12_btn_noop');
    freshMessage(true);
    await press(backId());
    onBigPage2();
    await press(menuBack());
    onMenuPage4();
  });

  it('after a persistent panel is recovered from storage with no stored context', async () => {
    list(2, 'Big', 3);
    await press(openOf('bp')!);
    const confirm = lastIds.find(id => parsePersistentWarningId(id)?.panelId === 'bp')!;
    expect(parsePersistentWarningId(confirm)!.target).toEqual({ category: 'Big', page: 2, menuPage: 3 });
    const i = base(confirm);
    i.isButton = () => true;
    const posted = Object.assign(Object.create(Message.prototype), { id: 'posted-1', channelId: 'c1' });
    i.channel = { send: async (payload: any) => { freshMessage(); message.id = posted.id; show(payload); return posted; } };
    i.deleteReply = async () => undefined;
    await buttonEvent(client, i);
    expect(records.get('bp')?.returnTo).toEqual({ category: 'Big', page: 2, menuPage: 3 });

    records.get('bp').messageId = 'recovered-1';
    await recoverPersistentPanels(client);
    message = { id: 'recovered-1', createdTimestamp: Date.now(), components: [] };
    await press('admin_panel_guild_back', false);
    onBigPage3();
    await press(menuBack());
    onMenuPage4();
  });

  it('from a middle main-menu page, through a panel opened from category page 2', async () => {
    list(1);
    expect(browseOf('Filler 07')).toBeTruthy();
    expect(browseOf('Big')).toBeUndefined();
    await press(browseOf('Filler 07')!);
    onCategory('Filler 07');
    await press(nextPage());
    expect(openOf('m8')).toBeTruthy();
    await press(openOf('m8')!);
    expect(lastIds).toContain('panel_m8_btn_noop');
    await press(backId());
    onCategory('Filler 07');
    expect(openOf('m8')).toBeTruthy();
    await press(menuBack());
    expect(browseOf('Filler 07')).toBeTruthy();
    expect(browseOf('Big')).toBeUndefined();
  });

  it('from a middle main-menu page, through a panel opened from category page 2', async () => {
    list(1);
    expect(browseOf('Filler 07')).toBeTruthy();
    expect(browseOf('Big')).toBeUndefined();
    await press(browseOf('Filler 07')!);
    onCategory('Filler 07');
    await press(nextPage());
    expect(openOf('m8')).toBeTruthy();
    await press(openOf('m8')!);
    expect(lastIds).toContain('panel_m8_btn_noop');
    await press(backId());
    onCategory('Filler 07');
    expect(openOf('m8')).toBeTruthy();
    await press(menuBack());
    expect(browseOf('Filler 07')).toBeTruthy();
    expect(browseOf('Big')).toBeUndefined();
  });

  it('shows the last main-menu page when the menu page is past the end', async () => {
    list(0, 'Big', 9);
    await press(menuBack());
    onMenuPage4();
  });
});

describe('Ids that carry a category fit within 100 characters', () => {
  const allFit = () => { for (const id of lastIds) expect(id.length).toBeLessThanOrEqual(DISCORD_MAX_CUSTOM_ID); };

  it('keeps the category part at most 40 characters', () => {
    for (const [, name] of LONG_CATS) expect(encodeCategoryPart(name).length).toBeLessThanOrEqual(40);
    expect(encodeCategoryPart(EMOJI_100)).toBe(categoryKey(EMOJI_100));
    expect(encodeCategoryPart(SPECIAL)).toBe('a%5Fb%7Ec%23d');
    expect(encodeCategoryPart(KEY_NAME)).toBe('%230123456789ab');
    for (const scope of ['guild', 'system'] as const) {
      expect(buildCategoryId(scope, EMOJI_100, 999, 999).length).toBeLessThanOrEqual(DISCORD_MAX_CUSTOM_ID);
      expect(`category_warning_confirm_${scope}_${buildCategoryId(scope, 'x'.repeat(40), 999, 999).slice(`admin_panel_${scope}_`.length)}`.length)
        .toBeLessThanOrEqual(DISCORD_MAX_CUSTOM_ID);
    }
  });

  it.each(LONG_CATS)('opens category %s and its panels from every id', async (tag, name) => {
    list(3);
    allFit();
    await press(browseOf(name)!);
    allFit();
    onCategory(name);
    await press(menuBack());
    onMenuPage4();

    await press(browseOf(name)!);
    await press(openOf(`${tag}2`)!);
    allFit();
    expect(lastIds).toContain(`panel_${tag}2_btn_noop`);
    expect(backId().length).toBeLessThanOrEqual(DISCORD_MAX_CUSTOM_ID);
    freshMessage(true);
    await press(backId());
    onCategory(name);
    await press(menuBack());
    onMenuPage4();

    await press(browseOf(name)!);
    await press(openOf(`${tag}1`)!);
    allFit();
    const confirm = lastIds.find(id => parsePersistentWarningId(id)?.panelId === `${tag}1`)!;
    expect(confirm).toBeTruthy();
    const target = parsePersistentWarningId(confirm)!.target!;
    expect(target.menuPage).toBe(3);
    list(target.page, target.category, target.menuPage);
    onCategory(name);
  });

  it('keeps the warning ids within 100 characters for a long panel id and a long category', () => {
    for (const [, name] of LONG_CATS) {
      for (const access of ['system_panel', 'guild_panel', 'direct_command', 'web_ui'] as const) {
        const id = buildPersistentWarningId(`p_${'x'.repeat(40)}`, access, { category: name, page: 999, menuPage: 999 });
        expect(id.length).toBeLessThanOrEqual(DISCORD_MAX_CUSTOM_ID);
        expect(parsePersistentWarningId(id)!.panelId).toBe(`p_${'x'.repeat(40)}`);
      }
      expect(buildBackId('system', { category: name, page: 999, menuPage: 999 }).length).toBeLessThanOrEqual(DISCORD_MAX_CUSTOM_ID);
    }
  });

  it('shows the main menu at the menu page for a key that matches no category', async () => {
    list(0, '#ffffffffffff', 2);
    expect(openOf('f12')).toBeTruthy();
    const back = 'admin_panel_guild_back_0~#ffffffffffff~1';
    await press(back, false);
    expect(openOf('f06')).toBeTruthy();
  });
});
