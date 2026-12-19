import { fileURLToPath } from 'url';
import {
  Attachment,
  Collection,
  FileUploadBuilder,
  LabelBuilder,
  ModalBuilder,
  ModalSubmitFields,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
  type Client,
} from 'discord.js';
import { describe, expect, it } from 'vitest';

// NB82 round 2: getField gives what discord.js gives for every part, a user select in a label is shown and submitted,
// a text input or string select in a label keeps the label's text, an upload reaches the module byte for byte, the
// string select getter returns the values, a text display shows as text, and a part type the form does not know
// blocks the submit.
import { serializeModal } from '../../src/bot/internalSetup/utils/panelSerializer';
import { PanelWebUIAdapter } from '../../src/bot/internalSetup/utils/panel/panelWebUIAdapter';
import { mount, settle } from '../helpers/jsxRig';

const RENDERER = fileURLToPath(new URL('../../src/webui/public/assets/components/panels/PanelRenderer.jsx', import.meta.url));

const users: Record<string, { id: string; username: string }> = { '111111111111111111': { id: '111111111111111111', username: 'ann' } };
const client = {
  guilds: { cache: new Map(), fetch: async () => undefined },
  users: { fetch: async (id: string) => { if (!users[id]) throw new Error('unknown user'); return users[id]; } },
} as unknown as Client;

async function webFields(record: Record<string, unknown>): Promise<ModalSubmitFields> {
  let seen: ModalSubmitFields | undefined;
  const panel = {
    id: 'nb82r2', name: 'nb82r2', _moduleName: 'm', callback: async () => ({ content: 'v' }),
    handleModal: async (ctx: any) => { seen = ctx.interaction.fields; return { content: 'v' }; },
  };
  const answer = await new PanelWebUIAdapter(client, new Map([['nb82r2', panel]]) as never, {} as never)
    .handleWebUIModal('nb82r2', 'x', record as never, 'web-ui-owner');
  expect(answer.success).toBe(true);
  return seen!;
}

/** A real discord.js ModalSubmitFields over the components ModalSubmitInteraction builds from a Discord submit. */
function discordFields(parts: Array<Record<string, unknown>>): ModalSubmitFields {
  return new (ModalSubmitFields as any)(parts.map((component, i) => ({ type: 18, id: i * 2 + 1, component: { id: i * 2 + 2, ...component } })));
}

const noId = (field: unknown) => { const { id, ...rest } = field as Record<string, unknown>; return rest; };

function renderModal(modal: unknown) {
  const submits: Array<{ modalId: string; values: Record<string, unknown> }> = [];
  const view = mount(RENDERER, 'ModalRenderer', {
    modal, executing: false, guildId: null, onCancel: () => {},
    onSubmit: (modalId: string, values: Record<string, unknown>) => submits.push({ modalId, values }),
  }, { JsonEditor: () => ({ type: 'json', props: {}, children: [] }), parseMarkdown: (text: string) => text });
  const submit = () => view.tree!.props.onSubmit({ preventDefault() {} });
  return { view, submits, submit };
}

describe('getField gives the field discord.js gives', () => {
  const DISCORD = [
    { type: 4, customId: 'name', value: 'Ann' },
    { type: 3, customId: 'pick', values: ['b'] },
    { type: 23, customId: 'agree', value: false },
    { type: 22, customId: 'days', values: [] },
    { type: 21, customId: 'size', value: null },
    { type: 21, customId: 'shape', value: 'round' },
  ];
  const WEB = {
    name: 'Ann', _type_name: 4, pick: 'b', _type_pick: 3, agree: false, _type_agree: 23,
    days: [], _type_days: 22, size: null, _type_size: 21, shape: 'round', _type_shape: 21,
  };

  it('for a text input, a string select, a checkbox, a checkbox group and a radio group with and without a pick', async () => {
    const web = await webFields(WEB);
    const discord = discordFields(DISCORD);
    for (const { customId, type } of DISCORD) {
      expect(noId(web.getField(customId))).toEqual(noId(discord.getField(customId)));
      expect((web.getField as (id: string, type: number) => { type: number })(customId, type).type).toBe(type);
    }
    expect(web.getField('size')).toMatchObject({ type: 21, customId: 'size', value: null });
  });

  it('refuses a wrong type and a missing field as discord.js does', async () => {
    const web = await webFields(WEB);
    expect(() => web.getField('size', 6 as never)).toThrow();
    expect(() => web.getField('missing')).toThrow();
  });
});

describe('a user select in a label', () => {
  const modal = () => new ModalBuilder().setCustomId('panel_p_modal_who').setTitle('t').addLabelComponents(
    new LabelBuilder().setLabel('Who').setDescription('The winner').setUserSelectMenuComponent(
      new UserSelectMenuBuilder().setCustomId('who').setDefaultUsers('111111111111111111')));

  it('is shown with its label and the users it picked, and submits them', async () => {
    const { view, submits, submit } = renderModal(serializeModal(modal()));
    await settle();
    const text = view.text(view.tree!);
    for (const part of ['Who', 'The winner', 'User 111111111111111111']) expect(text).toContain(part);
    expect(text).not.toContain('This part works only in Discord');
    submit();
    expect(submits).toEqual([{ modalId: 'who', values: { who: ['111111111111111111'], _type_who: 5 } }]);
  });

  it('reads in the module as the same Discord submit through getSelectedUsers and getField', async () => {
    const { submits, submit } = renderModal(serializeModal(modal()));
    await settle();
    submit();
    const web = await webFields(submits[0].values);
    const discord = discordFields([{ type: 5, customId: 'who', values: ['111111111111111111'], users: new Collection([['111111111111111111', users['111111111111111111']]]) }]);
    expect(web.getSelectedUsers('who')).toEqual(discord.getSelectedUsers('who'));
    expect(noId(web.getField('who'))).toEqual(noId(discord.getField('who')));
  });

  it('a required one with no users cannot be submitted on the web', async () => {
    const empty = new ModalBuilder().setCustomId('panel_p_modal_who').setTitle('t').addLabelComponents(
      new LabelBuilder().setLabel('Who').setUserSelectMenuComponent(new UserSelectMenuBuilder().setCustomId('who')));
    const { view, submits, submit } = renderModal(serializeModal(empty));
    await settle();
    submit();
    await settle();
    expect(submits).toEqual([]);
    expect(view.text(view.tree!)).toContain('Pick a user for Who in Discord');
  });

  it('a part type the form does not know is a Discord-only item and blocks the submit', async () => {
    const serialized = { type: 'modal', customId: 'panel_p_modal_x', title: 't', components: [{ type: 'action_row', components: [{ type: 'future_part', customId: 'f', label: 'Later' }] }] };
    const { view, submits, submit } = renderModal(serialized);
    await settle();
    expect(view.text(view.tree!)).toContain('Later');
    expect(view.text(view.tree!)).toContain('This part works only in Discord');
    expect(view.button(/Submit/).props.disabled).toBe(true);
    submit();
    await settle();
    expect(submits).toEqual([]);
  });
});

describe('a text input or a string select in a label keeps the label', () => {
  const modal = () => new ModalBuilder().setCustomId('panel_p_modal_l').setTitle('t').addLabelComponents(
    new LabelBuilder().setLabel('Your name').setDescription('As shown to others').setTextInputComponent(new TextInputBuilder().setCustomId('name').setStyle(TextInputStyle.Short)),
    new LabelBuilder().setLabel('Colour').setDescription('One colour').setStringSelectMenuComponent(
      new StringSelectMenuBuilder().setCustomId('colour').setPlaceholder('Choose').addOptions({ label: 'Red', value: 'r' }, { label: 'Blue', value: 'b' })));

  it('serializes the label text and description on both', () => {
    const parts = serializeModal(modal()).components.flatMap(row => row.components);
    expect(parts[0]).toMatchObject({ type: 'text_input', customId: 'name', label: 'Your name', description: 'As shown to others' });
    expect(parts[1]).toMatchObject({ type: 'select', customId: 'colour', label: 'Colour', description: 'One colour' });
  });

  it('shows them in the form', async () => {
    const { view } = renderModal(serializeModal(modal()));
    await settle();
    const text = view.text(view.tree!);
    for (const part of ['Your name', 'As shown to others', 'Colour', 'One colour']) expect(text).toContain(part);
  });
});

describe('an upload reaches the module byte for byte', () => {
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80, 0x7f]);
  const modal = () => new ModalBuilder().setCustomId('panel_p_modal_up').setTitle('t').addLabelComponents(
    new LabelBuilder().setLabel('Picture').setFileUploadComponent(new FileUploadBuilder().setCustomId('pic').setFileTypes(['image'] as never)));

  it('the form sends the bytes and the module reads them from the attachment as from a Discord upload', async () => {
    const { view, submits, submit } = renderModal(serializeModal(modal()));
    await settle();
    const input = view.all(el => el.type === 'input' && el.props.type === 'file')[0];
    input.props.onChange({ target: { files: [new File([bytes], 'cat.png', { type: 'image/png' })] } });
    await settle();
    submit();
    expect(submits).toHaveLength(1);

    const files = (await webFields(submits[0].values)).getUploadedFiles('pic')!;
    expect(files.size).toBe(1);
    const attachment = files.first()!;
    expect(attachment).toBeInstanceOf(Attachment);
    expect({ name: attachment.name, contentType: attachment.contentType, size: attachment.size }).toEqual({ name: 'cat.png', contentType: 'image/png', size: bytes.length });
    const read = new Uint8Array(await (await fetch(attachment.url)).arrayBuffer());
    expect([...read]).toEqual([...bytes]);
  });

  it('an optional upload with no file reads as null, as discord.js gives', async () => {
    const web = await webFields({ _type_pic: 19 });
    const discord = discordFields([{ type: 19, customId: 'pic', values: [] }]);
    expect(web.getUploadedFiles('pic')).toBe(discord.getUploadedFiles('pic'));
    expect(web.getUploadedFiles('pic')).toBeNull();
  });
});

describe('getStringSelectValues gives the values', () => {
  it('for the form submit of a select and for an array, as discord.js gives', async () => {
    const modal = new ModalBuilder().setCustomId('panel_p_modal_s').setTitle('t').addLabelComponents(
      new LabelBuilder().setLabel('Colour').setStringSelectMenuComponent(
        new StringSelectMenuBuilder().setCustomId('colour').addOptions({ label: 'Red', value: 'r' }, { label: 'Blue', value: 'b' })));
    const { view, submits, submit } = renderModal(serializeModal(modal));
    await settle();
    view.selects()[0].props.onChange({ target: { value: 'b' } });
    await settle();
    submit();
    const discord = discordFields([{ type: 3, customId: 'colour', values: ['b'] }, { type: 3, customId: 'many', values: ['r', 'b'] }]);
    expect((await webFields(submits[0].values)).getStringSelectValues('colour')).toEqual(discord.getStringSelectValues('colour'));
    expect((await webFields({ many: ['r', 'b'], _type_many: 3 })).getStringSelectValues('many')).toEqual(discord.getStringSelectValues('many'));
  });
});

describe('a text display in a pop-up', () => {
  it('shows as text and does not block the submit', async () => {
    const modal = new ModalBuilder().setCustomId('panel_p_modal_t').setTitle('t')
      .addTextDisplayComponents(new TextDisplayBuilder().setContent('Read this first'))
      .addLabelComponents(new LabelBuilder().setLabel('Name').setTextInputComponent(new TextInputBuilder().setCustomId('name').setStyle(TextInputStyle.Short).setRequired(false)));
    expect(serializeModal(modal).components[0].components).toEqual([{ type: 'text_display', content: 'Read this first' }]);
    const { view, submits, submit } = renderModal(serializeModal(modal));
    await settle();
    expect(view.text(view.tree!)).toContain('Read this first');
    expect(view.text(view.tree!)).not.toContain('This part works only in Discord');
    expect(view.button(/Submit/).props.disabled).toBe(false);
    submit();
    expect(submits).toEqual([{ modalId: 't', values: { name: '', _type_name: 4 } }]);
  });
});
