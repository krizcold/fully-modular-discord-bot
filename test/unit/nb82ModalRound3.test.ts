import http from 'http';
import { fileURLToPath } from 'url';
import {
  ChannelType,
  Collection,
  FileUploadBuilder,
  LabelBuilder,
  ModalBuilder,
  ModalSubmitFields,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  type Client,
} from 'discord.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// NB82 round 3: a multi-pick string select, a channel select submitted with its channels, Discord's required and
// min/max defaults on text inputs, selects and uploads, the size a web submit can carry, and field types taken from
// the pop-up the bot opened, so an untyped console submit of one id is read as Discord reads it.
import { serializeModal } from '../../src/bot/internalSetup/utils/panelSerializer';
import { PanelWebUIAdapter } from '../../src/bot/internalSetup/utils/panel/panelWebUIAdapter';
import { buildChannelEditModal, buildRoleEditModal, buildSelectEditModal } from '../../src/bot/internalSetup/utils/settings/settingsBuilder';
import { MAX_BODY_BYTES } from '../../src/bot/internalSetup/utils/panelRequestShape';
import { mount, settle } from '../helpers/jsxRig';
import { testSocketPath } from '../helpers/testSocket';

const store = vi.hoisted(() => ({ values: {} as Record<string, unknown> }));
vi.mock('../../src/bot/internalSetup/utils/settings/settingsStorage', async importOriginal => {
  const real = await importOriginal<typeof import('../../src/bot/internalSetup/utils/settings/settingsStorage')>();
  return {
    ...real,
    loadModuleSettings: () => ({ values: store.values, sources: {}, schema: {} }),
    getMergedHardLimits: () => ({}),
    saveModuleSettings: () => true,
  };
});

import { handleSettingsModal, type SettingsPanelState } from '../../src/bot/internalSetup/utils/settings/settingsHandlers';
import { createSocketApp } from '../../src/webui/server';

const RENDERER = fileURLToPath(new URL('../../src/webui/public/assets/components/panels/PanelRenderer.jsx', import.meta.url));
const GUILD = '123456789012345678';
const channels = new Map<string, any>([
  ['300000000000000003', { id: '300000000000000003', type: ChannelType.GuildText, name: 'three' }],
  ['400000000000000004', { id: '400000000000000004', type: ChannelType.GuildText, name: 'four' }],
]);
const guild = {
  id: GUILD, ownerId: '1', channels: { cache: channels }, roles: { cache: new Map() },
  members: { cache: new Map(), fetch: async () => { throw new Error('no member'); } },
};
const client = {
  guilds: { cache: new Map([[GUILD, guild]]), fetch: async () => guild },
  users: { cache: new Map(), fetch: async () => { throw new Error('unknown user'); } },
  buttonHandlers: new Map(),
} as unknown as Client;

function discordFields(parts: Array<Record<string, unknown>>): ModalSubmitFields {
  return new (ModalSubmitFields as any)(parts.map((component, i) => ({ type: 18, id: i * 2 + 1, component: { id: i * 2 + 2, ...component } })));
}
const noId = (field: unknown) => { const { id, ...rest } = field as Record<string, unknown>; return rest; };

async function webFields(record: Record<string, unknown>, guildId: string | null = GUILD): Promise<ModalSubmitFields> {
  let seen: ModalSubmitFields | undefined;
  const panel = {
    id: 'nb82r3', name: 'nb82r3', _moduleName: 'm', callback: async () => ({ content: 'v' }),
    handleModal: async (ctx: any) => { seen = ctx.interaction.fields; return { content: 'v' }; },
  };
  const answer = await new PanelWebUIAdapter(client, new Map([['nb82r3', panel]]) as never, {} as never)
    .handleWebUIModal('nb82r3', 'x', record as never, 'web-ui-owner', guildId);
  expect(answer.success).toBe(true);
  return seen!;
}

function renderModal(modal: unknown) {
  const submits: Array<{ modalId: string; values: Record<string, unknown> }> = [];
  const view = mount(RENDERER, 'ModalRenderer', {
    modal, executing: false, guildId: null, onCancel: () => {},
    onSubmit: (modalId: string, values: Record<string, unknown>) => submits.push({ modalId, values }),
  }, { JsonEditor: () => ({ type: 'json', props: {}, children: [] }), parseMarkdown: (text: string) => text });
  const submit = async () => { view.tree!.props.onSubmit({ preventDefault() {} }); await settle(); };
  const checkboxes = () => view.all(el => el.type === 'input' && el.props.type === 'checkbox');
  return { view, submits, submit, checkboxes, text: () => view.text(view.tree!) };
}

const OPTIONS = [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }, { label: 'C', value: 'c' }];

describe('1: a string select that takes several picks', () => {
  const multi = () => buildSelectEditModal('p', 'tags', 'm', 'c', { type: 'multiSelect', label: 'Tags', options: OPTIONS } as any, ['a', 'c']);

  it('starts with every default picked and submits them all as one array', async () => {
    const form = renderModal(serializeModal(multi()));
    await settle();
    expect(form.checkboxes().map(box => [box.props.value, box.props.checked])).toEqual([['a', true], ['b', false], ['c', true]]);
    await form.submit();
    expect(form.submits).toEqual([{ modalId: 'multiselect_tags_m_c', values: { value: ['a', 'c'], _type_value: 3 } }]);
  });

  it('adds a pick, and the module reads the array as from Discord', async () => {
    const form = renderModal(serializeModal(multi()));
    await settle();
    form.checkboxes()[1].props.onChange();
    await settle();
    await form.submit();
    const web = await webFields(form.submits[0].values);
    const discord = discordFields([{ type: 3, customId: 'value', values: ['a', 'c', 'b'] }]);
    expect(web.getStringSelectValues('value')).toEqual(discord.getStringSelectValues('value'));
    expect(noId(web.getField('value'))).toEqual(noId(discord.getField('value')));
  });

  it('honours max (no further pick once full) and min (refused under it)', async () => {
    const serialized = {
      type: 'modal', customId: 'panel_p_modal_s', title: 't', components: [{ type: 'action_row', components: [
        { type: 'select', customId: 's', label: 'Pick', options: OPTIONS.map((o, i) => ({ ...o, default: i < 2 })), minValues: 2, maxValues: 2, required: true },
      ] }],
    };
    const form = renderModal(serialized);
    await settle();
    expect(form.checkboxes().map(box => box.props.disabled)).toEqual([false, false, true]);
    form.checkboxes()[0].props.onChange();
    await settle();
    await form.submit();
    expect(form.submits).toEqual([]);
    expect(form.text()).toContain('Pick at least 2 for: Pick');
  });
});

describe('2: a channel select', () => {
  const modal = () => buildChannelEditModal('p', 'chans', 'm', 'c', { type: 'multiChannel', label: 'Chans' } as any, ['300000000000000003', '400000000000000004']);

  it('submits its channels with the channel type, read by getSelectedChannels and getField as from Discord', async () => {
    const form = renderModal(serializeModal(modal()));
    await settle();
    await form.submit();
    expect(form.submits).toEqual([{ modalId: 'multichannel_chans_m_c', values: { value: ['300000000000000003', '400000000000000004'], _type_value: 8 } }]);
    const web = await webFields(form.submits[0].values);
    const discord = discordFields([{ type: 8, customId: 'value', values: ['300000000000000003', '400000000000000004'], channels: new Collection([...channels]) }]);
    expect(web.getSelectedChannels('value')).toEqual(discord.getSelectedChannels('value'));
    expect(noId(web.getField('value'))).toEqual(noId(discord.getField('value')));
  });

  it('a required one with no channels is refused on the web', async () => {
    const form = renderModal(serializeModal(buildChannelEditModal('p', 'chan', 'm', 'c', { type: 'channel', label: 'Chan' } as any, null)));
    await settle();
    await form.submit();
    expect(form.submits).toEqual([]);
    expect(form.text()).toContain('Pick a channel for Chan in Discord');
  });
});

describe("3: Discord's defaults for a pop-up's parts", () => {
  it('a text input and a string select that set nothing are required, the select taking one pick', () => {
    const modal = new ModalBuilder().setCustomId('panel_p_modal_d').setTitle('t').addLabelComponents(
      new LabelBuilder().setLabel('Name').setTextInputComponent(new TextInputBuilder().setCustomId('name').setStyle(TextInputStyle.Short)),
      new LabelBuilder().setLabel('Colour').setStringSelectMenuComponent(new StringSelectMenuBuilder().setCustomId('colour').addOptions(OPTIONS)),
      new LabelBuilder().setLabel('Maybe').setStringSelectMenuComponent(new StringSelectMenuBuilder().setCustomId('maybe').setMinValues(0).addOptions(OPTIONS)));
    const parts = serializeModal(modal).components.flatMap(row => row.components) as any[];
    expect(parts[0]).toMatchObject({ type: 'text_input', required: true });
    expect(parts[1]).toMatchObject({ type: 'select', required: true, minValues: 1, maxValues: 1 });
    expect(parts[2]).toMatchObject({ type: 'select', required: false, minValues: 0 });
  });

  it('the form refuses an empty required text input, a short text and a required select with no pick', async () => {
    const modal = new ModalBuilder().setCustomId('panel_p_modal_d').setTitle('t').addLabelComponents(
      new LabelBuilder().setLabel('Name').setTextInputComponent(new TextInputBuilder().setCustomId('name').setStyle(TextInputStyle.Short).setMinLength(3)),
      new LabelBuilder().setLabel('Colour').setStringSelectMenuComponent(new StringSelectMenuBuilder().setCustomId('colour').addOptions(OPTIONS)));
    const form = renderModal(serializeModal(modal));
    await settle();
    await form.submit();
    expect(form.text()).toContain('Please fill in: Name');
    form.view.all(el => el.type === 'input' && el.props.type === 'text')[0].props.onChange({ target: { value: 'Al' } });
    await settle();
    await form.submit();
    expect(form.text()).toContain('Write at least 3 characters for: Name');
    form.view.all(el => el.type === 'input' && el.props.type === 'text')[0].props.onChange({ target: { value: 'Ann' } });
    await settle();
    await form.submit();
    expect(form.text()).toContain('Please pick an option for: Colour');
    expect(form.submits).toEqual([]);
    form.view.selects()[0].props.onChange({ target: { value: 'b' } });
    await settle();
    await form.submit();
    expect(form.submits).toEqual([{ modalId: 'd', values: { name: 'Ann', colour: 'b', _type_name: 4, _type_colour: 3 } }]);
  });

  it('an optional text input and an optional select may be left empty', async () => {
    const modal = new ModalBuilder().setCustomId('panel_p_modal_o').setTitle('t').addLabelComponents(
      new LabelBuilder().setLabel('Note').setTextInputComponent(new TextInputBuilder().setCustomId('note').setStyle(TextInputStyle.Short).setRequired(false)),
      new LabelBuilder().setLabel('Maybe').setStringSelectMenuComponent(new StringSelectMenuBuilder().setCustomId('maybe').setMinValues(0).setRequired(false).addOptions(OPTIONS)));
    const form = renderModal(serializeModal(modal));
    await settle();
    await form.submit();
    expect(form.submits).toEqual([{ modalId: 'o', values: { note: '', maybe: '', _type_note: 4, _type_maybe: 3 } }]);
  });

  const uploads = (min: number, max: number) => serializeModal(new ModalBuilder().setCustomId('panel_p_modal_up').setTitle('t').addLabelComponents(
    new LabelBuilder().setLabel('Files').setFileUploadComponent(new FileUploadBuilder().setCustomId('files').setMinValues(min).setMaxValues(max))));
  const pick = async (form: ReturnType<typeof renderModal>, files: File[]) => {
    form.view.all(el => el.type === 'input' && el.props.type === 'file')[0].props.onChange({ target: { files } });
    await settle();
  };
  const file = (name: string) => new File([new Uint8Array([1, 2, 3])], name, { type: 'application/octet-stream' });

  it('a file upload that takes several files lets the picker take several and checks min and max', async () => {
    const form = renderModal(uploads(2, 3));
    await settle();
    expect(form.view.all(el => el.type === 'input' && el.props.type === 'file')[0].props.multiple).toBe(true);
    await pick(form, [file('a.bin')]);
    await form.submit();
    expect(form.text()).toContain('Select at least 2 files for: Files');
    await pick(form, [file('a.bin'), file('b.bin'), file('c.bin'), file('d.bin')]);
    await form.submit();
    expect(form.text()).toContain('Select at most 3 files for: Files');
    expect(form.submits).toEqual([]);
    expect(renderModal(uploads(1, 1)).view.all(el => el.type === 'input' && el.props.type === 'file')[0].props.multiple).toBe(false);
  });

  it('two files reach the module as two attachments, as getUploadedFiles gives them', async () => {
    const form = renderModal(uploads(2, 3));
    await settle();
    await pick(form, [file('a.bin'), file('b.bin')]);
    await form.submit();
    expect(form.submits).toHaveLength(1);
    const files = (await webFields(form.submits[0].values)).getUploadedFiles('files')!;
    expect([...files.values()].map(f => [f.name, f.size])).toEqual([['a.bin', 3], ['b.bin', 3]]);
  });
});

describe('4: the size a web submit carries', () => {
  const modal = () => serializeModal(new ModalBuilder().setCustomId('panel_p_modal_up').setTitle('t').addLabelComponents(
    new LabelBuilder().setLabel('File').setFileUploadComponent(new FileUploadBuilder().setCustomId('f'))));
  const choose = async (form: ReturnType<typeof renderModal>, size: number) => {
    form.view.all(el => el.type === 'input' && el.props.type === 'file')[0].props.onChange({ target: { files: [new File([new Uint8Array(size).fill(255)], 'x.bin')] } });
    await settle();
  };

  it('a file over 10 KiB is refused before sending, with the largest size and a pointer to Discord', async () => {
    const form = renderModal(modal());
    await settle();
    await choose(form, 10 * 1024 + 1);
    expect(form.text()).toContain('at most 10 KB of files');
    expect(form.text()).toContain('in Discord');
    await form.submit();
    expect(form.submits).toEqual([]);
  });

  it('a 10 KiB file is sent, and its submit with the largest ids fits a request row', async () => {
    const form = renderModal(modal());
    await settle();
    await choose(form, 10 * 1024);
    await form.submit();
    expect(form.submits).toHaveLength(1);
    const row = JSON.stringify({
      panelId: 'p'.repeat(99), modalId: 'm'.repeat(199), fields: form.submits[0].values, userId: '1'.repeat(19),
      channelId: '1'.repeat(19), guildId: GUILD, actor: { via: 'member', userId: '1'.repeat(19) },
    });
    expect(Buffer.byteLength(row)).toBeLessThanOrEqual(MAX_BODY_BYTES);
  });

  it('a submit over 15 KB in all is refused before sending', async () => {
    const big = new ModalBuilder().setCustomId('panel_p_modal_big').setTitle('t').addLabelComponents(
      ...[1, 2, 3, 4, 5].map(i => new LabelBuilder().setLabel(`Part ${i}`).setTextInputComponent(
        new TextInputBuilder().setCustomId(`t${i}`).setStyle(TextInputStyle.Paragraph).setValue('x'.repeat(3500)))));
    const form = renderModal(serializeModal(big));
    await settle();
    await form.submit();
    expect(form.submits).toEqual([]);
    expect(form.text()).toContain('more than the 15 KB the web panel can send');
  });

  describe('the body limit of the submit routes', () => {
    const SOCK = testSocketPath('nb82r3');
    let server: http.Server;
    beforeAll(async () => {
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const manager: any = { migrationRunning: () => null, postAccessLog: () => undefined, getStatus: () => ({ running: false }), isRunning: () => false };
      const { MigrationService } = await import('../../src/bot/internalSetup/utils/dataMigration');
      server = http.createServer(createSocketApp(manager, new MigrationService(manager)));
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(SOCK, () => resolve()); });
    });
    afterAll(async () => {
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
      vi.restoreAllMocks();
    });
    const post = (url: string, bytes: number) => new Promise<{ status: number; text: string }>((resolve, reject) => {
      const body = JSON.stringify({ fields: { pad: 'x'.repeat(bytes) } });
      const req = http.request({ socketPath: SOCK, method: 'POST', path: url, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode || 0, text }));
      });
      req.on('error', reject);
      req.end(body);
    });

    it('a 14 KB pop-up submit is read, the same body to another route is refused, and one over 16 KiB is refused', async () => {
      const modal = await post('/api/panels/modal', 14 * 1024);
      expect(modal.status).toBe(400);
      expect(modal.text).toContain('Invalid panel ID format');
      for (const refused of [await post('/api/panels/button', 14 * 1024), await post('/api/panels/modal', MAX_BODY_BYTES)]) {
        expect(refused.status).toBeGreaterThanOrEqual(400);
        expect(refused.text).not.toContain('Invalid panel ID format');
      }
    });
  });
});

describe('5: field types come from the pop-up the bot opened', () => {
  const SCHEMA = { name: 'm', settings: { role: { type: 'role', label: 'Role' }, chan: { type: 'channel', label: 'Chan' } } } as any;

  function settingsWorld() {
    const state: SettingsPanelState = { currentSection: '', currentPage: 0, pendingChanges: {} as never };
    let ran = 0;
    const panel = {
      id: 'p', name: 'p', _moduleName: 'm', callback: async () => ({ content: 'v' }),
      handleButton: async (ctx: any, buttonId: string) => {
        if (buttonId === 'role') return { modal: buildRoleEditModal('p', 'role', 'm', 'c', SCHEMA.settings.role, null) };
        await ctx.interaction.showModal(buildChannelEditModal('p', 'chan', 'm', 'c', SCHEMA.settings.chan, null));
        return null;
      },
      handleModal: async (ctx: any, modalId: string) => {
        ran += 1;
        return handleSettingsModal({
          context: ctx, moduleName: 'm', category: 'c', schema: SCHEMA, panelId: 'p',
          getState: () => state, setState: () => {}, render: () => ({ content: 'view' }) as any,
        } as any, modalId);
      },
    };
    const adapter = new PanelWebUIAdapter(client, new Map([['p', panel]]) as never, {} as never);
    return { adapter, state, ran: () => ran };
  }

  it('an untyped console submit of one role id after the button is queued as that role', async () => {
    store.values = {};
    const { adapter, state } = settingsWorld();
    expect((await adapter.handleWebUIButton('p', 'role', 'web-ui-owner', GUILD)).success).toBe(true);
    expect((await adapter.handleWebUIModal('p', 'role_role_m_c', { value: '700000000000000007' }, 'web-ui-owner', GUILD)).success).toBe(true);
    expect(state.pendingChanges).toEqual({ role: '700000000000000007' });
  });

  it('an untyped console submit of one channel id after the button is queued as that channel', async () => {
    store.values = {};
    const { adapter, state } = settingsWorld();
    expect((await adapter.handleWebUIButton('p', 'chan', 'web-ui-owner', GUILD)).success).toBe(true);
    expect((await adapter.handleWebUIModal('p', 'channel_chan_m_c', { value: '300000000000000003' }, 'web-ui-owner', GUILD)).success).toBe(true);
    expect(state.pendingChanges).toEqual({ chan: '300000000000000003' });
  });

  it('a submit whose declared type or field the pop-up does not have is refused and runs nothing', async () => {
    store.values = {};
    const { adapter, state, ran } = settingsWorld();
    await adapter.handleWebUIButton('p', 'role', 'web-ui-owner', GUILD);
    const typed = await adapter.handleWebUIModal('p', 'role_role_m_c', { value: '7', _type_value: 4 }, 'web-ui-owner', GUILD);
    expect(typed.success).toBe(false);
    expect(typed.error).toContain('Nothing was changed');
    const extra = await adapter.handleWebUIModal('p', 'role_role_m_c', { value: '7', _type_value: 6, other: 'x', _type_other: 4 }, 'web-ui-owner', GUILD);
    expect(extra.success).toBe(false);
    expect(ran()).toBe(0);
    expect(state.pendingChanges).toEqual({});
  });

  it("another user's or another pop-up's submit does not take this pop-up's types", async () => {
    store.values = {};
    const { adapter } = settingsWorld();
    await adapter.handleWebUIButton('p', 'role', 'web-ui-owner', GUILD);
    expect((await adapter.handleWebUIModal('p', 'other_modal', { value: '7', other: 'x' }, 'web-ui-owner', GUILD)).success).toBe(true);
    expect((await adapter.handleWebUIModal('p', 'role_role_m_c', { value: '7', other: 'x' }, 'web-ui-owner', null)).success).toBe(true);
  });
});
