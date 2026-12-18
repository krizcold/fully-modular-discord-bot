import { fileURLToPath } from 'url';
import {
  CheckboxBuilder,
  CheckboxGroupBuilder,
  FileUploadBuilder,
  LabelBuilder,
  MentionableSelectMenuBuilder,
  ModalBuilder,
  ModalSubmitFields,
  RadioGroupBuilder,
  TextDisplayBuilder,
  type Client,
} from 'discord.js';
import { describe, expect, it } from 'vitest';

// NB82: a pop-up with a checkbox, a checkbox group or a radio group reaches the web panel whole, its web submit reads
// in the module as a Discord submit does, a file upload carries its declared types, and a part the web cannot show
// stops the web submit.
import { serializeModal } from '../../src/bot/internalSetup/utils/panelSerializer';
import { PanelWebUIAdapter } from '../../src/bot/internalSetup/utils/panel/panelWebUIAdapter';
import { mount, settle } from '../helpers/jsxRig';

const RENDERER = fileURLToPath(new URL('../../src/webui/public/assets/components/panels/PanelRenderer.jsx', import.meta.url));

function choiceModal() {
  return new ModalBuilder()
    .setCustomId('panel_p_modal_choices')
    .setTitle('Choices')
    .addLabelComponents(
      new LabelBuilder().setLabel('Agree').setDescription('Tick to agree').setCheckboxComponent(new CheckboxBuilder().setCustomId('agree').setDefault(true)),
      new LabelBuilder().setLabel('Days').setDescription('Pick days').setCheckboxGroupComponent(
        new CheckboxGroupBuilder({
          custom_id: 'days',
          min_values: 1,
          max_values: 2,
          required: false,
          options: [
            { value: 'mon', label: 'Monday', description: 'Start', default: true },
            { value: 'tue', label: 'Tuesday' },
            { value: 'wed', label: 'Wednesday' },
          ],
        })),
      new LabelBuilder().setLabel('Size').setRadioGroupComponent(
        new RadioGroupBuilder({
          custom_id: 'size',
          options: [
            { value: 's', label: 'Small' },
            { value: 'l', label: 'Large', description: 'Big', default: true },
          ],
        })),
    );
}

const parts = (modal: ModalBuilder) => serializeModal(modal).components.flatMap(row => row.components) as any[];

describe('serializeModal keeps the new modal components', () => {
  it('a checkbox carries its label, description and default', () => {
    expect(parts(choiceModal())[0]).toEqual({ type: 'checkbox', customId: 'agree', label: 'Agree', description: 'Tick to agree', default: true });
  });

  it('a checkbox with no default is unticked', () => {
    const modal = new ModalBuilder().setCustomId('m').setTitle('t')
      .addLabelComponents(new LabelBuilder().setLabel('A').setCheckboxComponent(new CheckboxBuilder().setCustomId('a')));
    expect(parts(modal)[0]).toMatchObject({ type: 'checkbox', default: false });
  });

  it('a checkbox group carries its options, defaults, required, min and max', () => {
    expect(parts(choiceModal())[1]).toEqual({
      type: 'checkbox_group', customId: 'days', label: 'Days', description: 'Pick days', required: false, minValues: 1, maxValues: 2,
      options: [
        { value: 'mon', label: 'Monday', description: 'Start', default: true },
        { value: 'tue', label: 'Tuesday', description: undefined, default: undefined },
        { value: 'wed', label: 'Wednesday', description: undefined, default: undefined },
      ],
    });
  });

  it('a checkbox group without bounds takes Discord defaults: required, at least 1, at most every option', () => {
    const modal = new ModalBuilder().setCustomId('m').setTitle('t').addLabelComponents(new LabelBuilder().setLabel('G').setCheckboxGroupComponent(
      new CheckboxGroupBuilder({ custom_id: 'g', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }, { value: 'c', label: 'C' }] })));
    expect(parts(modal)[0]).toMatchObject({ required: true, minValues: 1, maxValues: 3 });
  });

  it('a radio group carries its options, default and required', () => {
    expect(parts(choiceModal())[2]).toEqual({
      type: 'radio_group', customId: 'size', label: 'Size', description: undefined, required: true,
      options: [
        { value: 's', label: 'Small', description: undefined, default: undefined },
        { value: 'l', label: 'Large', description: 'Big', default: true },
      ],
    });
  });

  it('a file upload carries the file types it declares', () => {
    const modal = new ModalBuilder().setCustomId('m').setTitle('t').addLabelComponents(
      new LabelBuilder().setLabel('F').setFileUploadComponent(new FileUploadBuilder().setCustomId('f').setFileTypes(['image', '.pdf'] as never)));
    expect(parts(modal)[0]).toMatchObject({ type: 'file_upload', customId: 'f', accept: 'image/*,.pdf' });
  });

  it('a file upload that declares no types keeps .json', () => {
    const modal = new ModalBuilder().setCustomId('m').setTitle('t').addLabelComponents(
      new LabelBuilder().setLabel('F').setFileUploadComponent(new FileUploadBuilder().setCustomId('f')));
    expect(parts(modal)[0]).toMatchObject({ type: 'file_upload', customId: 'f', label: 'F', accept: '.json' });
  });
});

describe('a part serializeModal does not know is shown, never dropped', () => {
  it('a mentionable select in a label becomes a Discord-only item, and a text display stays text', () => {
    const modal = new ModalBuilder().setCustomId('m').setTitle('t')
      .addLabelComponents(new LabelBuilder().setLabel('Who').setDescription('Anyone').setMentionableSelectMenuComponent(new MentionableSelectMenuBuilder().setCustomId('who')))
      .addTextDisplayComponents(new TextDisplayBuilder().setContent('Read me'));
    expect(parts(modal)).toEqual([
      { type: 'discord_only', componentType: 7, label: 'Who', description: 'Anyone' },
      { type: 'text_display', content: 'Read me' },
    ]);
  });
});

function renderModal(modal: unknown) {
  const submits: Array<{ modalId: string; values: Record<string, unknown> }> = [];
  const view = mount(RENDERER, 'ModalRenderer', {
    modal, executing: false, guildId: null, onCancel: () => {},
    onSubmit: (modalId: string, values: Record<string, unknown>) => submits.push({ modalId, values }),
  }, { JsonEditor: () => ({ type: 'json', props: {}, children: [] }) });
  const inputs = (type: string) => view.all(el => el.type === 'input' && el.props.type === type);
  const submit = () => view.tree!.props.onSubmit({ preventDefault() {} });
  return { view, submits, inputs, submit };
}

describe('the web form shows and submits the new components', () => {
  it('shows each option and submits the defaults when nothing is touched', async () => {
    const { view, submits, inputs, submit } = renderModal(serializeModal(choiceModal()));
    await settle();
    expect(inputs('checkbox')).toHaveLength(4);
    expect(inputs('radio')).toHaveLength(2);
    for (const text of ['Agree', 'Tick to agree', 'Days', 'Monday', 'Tuesday', 'Wednesday', 'Size', 'Small', 'Large', 'Big']) {
      expect(view.text(view.tree!)).toContain(text);
    }
    submit();
    expect(submits).toEqual([{ modalId: 'choices', values: { agree: true, days: ['mon'], size: 'l', _type_agree: 23, _type_days: 22, _type_size: 21 } }]);
  });

  it('submits what the user changed', async () => {
    const { submits, inputs, submit } = renderModal(serializeModal(choiceModal()));
    await settle();
    inputs('checkbox')[0].props.onChange({ target: { checked: false } });
    await settle();
    inputs('checkbox')[1].props.onChange();
    await settle();
    inputs('checkbox')[2].props.onChange();
    await settle();
    inputs('radio')[0].props.onChange();
    await settle();
    submit();
    expect(submits).toEqual([{ modalId: 'choices', values: { agree: false, days: ['tue'], size: 's', _type_agree: 23, _type_days: 22, _type_size: 21 } }]);
  });

  it('refuses a required radio group with no pick, and a checkbox group over its max', async () => {
    const modal = new ModalBuilder().setCustomId('panel_p_modal_x').setTitle('t').addLabelComponents(
      new LabelBuilder().setLabel('Size').setRadioGroupComponent(new RadioGroupBuilder({ custom_id: 'size', options: [{ value: 's', label: 'S' }, { value: 'l', label: 'L' }] })));
    const radio = renderModal(serializeModal(modal));
    await settle();
    radio.submit();
    await settle();
    expect(radio.submits).toEqual([]);
    expect(radio.view.text(radio.view.tree!)).toContain('Please pick an option for: Size');

    const group = renderModal(serializeModal(choiceModal()));
    await settle();
    group.inputs('checkbox')[2].props.onChange();
    await settle();
    group.inputs('checkbox')[3].props.onChange();
    await settle();
    group.submit();
    await settle();
    expect(group.submits).toEqual([]);
    expect(group.view.text(group.view.tree!)).toContain('Pick at most 2 for: Days');
  });

  it('a checkbox group under its min is refused when required or partly picked, and an optional empty one submits', async () => {
    const groupModal = (required: boolean) => new ModalBuilder().setCustomId('panel_p_modal_x').setTitle('t').addLabelComponents(
      new LabelBuilder().setLabel('Days').setCheckboxGroupComponent(new CheckboxGroupBuilder({
        custom_id: 'days', min_values: required ? 2 : 0, max_values: 3, required,
        options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }, { value: 'c', label: 'C' }],
      })));
    const required = renderModal(serializeModal(groupModal(true)));
    await settle();
    required.inputs('checkbox')[0].props.onChange();
    await settle();
    required.submit();
    await settle();
    expect(required.submits).toEqual([]);
    expect(required.view.text(required.view.tree!)).toContain('Pick at least 2 for: Days');

    const optional = renderModal(serializeModal(groupModal(false)));
    await settle();
    optional.submit();
    expect(optional.submits).toEqual([{ modalId: 'x', values: { days: [], _type_days: 22 } }]);
  });

  it('a pop-up with a Discord-only part says so and does not submit', async () => {
    const modal = new ModalBuilder().setCustomId('panel_p_modal_x').setTitle('t')
      .addLabelComponents(new LabelBuilder().setLabel('Who').setMentionableSelectMenuComponent(new MentionableSelectMenuBuilder().setCustomId('who')));
    const { view, submits, submit } = renderModal(serializeModal(modal));
    await settle();
    expect(view.text(view.tree!)).toContain('Who');
    expect(view.text(view.tree!)).toContain('This part works only in Discord');
    expect(view.button(/Submit/).props.disabled).toBe(true);
    submit();
    await settle();
    expect(submits).toEqual([]);
  });
});

describe('a web submit reads in the module as a Discord submit', () => {
  async function readThroughWeb(fields: Record<string, unknown>) {
    let seen: unknown;
    const panel = {
      id: 'nb82', name: 'nb82', _moduleName: 'm', callback: async () => ({ content: 'v' }),
      handleModal: async (ctx: any) => {
        const f = ctx.interaction.fields as ModalSubmitFields;
        seen = { agree: f.getCheckbox('agree'), days: f.getCheckboxGroup('days'), size: f.getRadioGroup('size') };
        return { content: 'v' };
      },
    };
    const client = { guilds: { cache: new Map(), fetch: async () => undefined }, users: { fetch: async () => undefined } } as unknown as Client;
    const adapter = new PanelWebUIAdapter(client, new Map([['nb82', panel]]) as never, {} as never);
    const answer = await adapter.handleWebUIModal('nb82', 'choices', fields as never, 'web-ui-owner');
    expect(answer.success).toBe(true);
    return seen;
  }

  function readThroughDiscord(agree: boolean, days: string[], size: string | null) {
    const f = new (ModalSubmitFields as any)([
      { type: 18, component: { type: 23, id: 2, customId: 'agree', value: agree } },
      { type: 18, component: { type: 22, id: 4, customId: 'days', values: days } },
      { type: 18, component: { type: 21, id: 6, customId: 'size', value: size } },
    ]) as ModalSubmitFields;
    return { agree: f.getCheckbox('agree'), days: f.getCheckboxGroup('days'), size: f.getRadioGroup('size') };
  }

  it('the form submit of the serialized pop-up reads as the same Discord submit', async () => {
    const { submits, submit } = renderModal(serializeModal(choiceModal()));
    await settle();
    submit();
    expect(await readThroughWeb(submits[0].values)).toEqual(readThroughDiscord(true, ['mon'], 'l'));
  });

  it('an unticked box, an empty group and no radio pick read as false, [] and null', async () => {
    const web = await readThroughWeb({ agree: false, days: [], size: null, _type_agree: 23, _type_days: 22, _type_size: 21 });
    expect(web).toEqual(readThroughDiscord(false, [], null));
    expect(web).toEqual({ agree: false, days: [], size: null });
  });

  it('getField of an unticked box is the field with value false, as in Discord', async () => {
    let seen: unknown;
    const panel = {
      id: 'nb82f', name: 'nb82f', _moduleName: 'm', callback: async () => ({ content: 'v' }),
      handleModal: async (ctx: any) => { seen = ctx.interaction.fields.getField('agree')?.value; return { content: 'v' }; },
    };
    const client = { guilds: { cache: new Map(), fetch: async () => undefined }, users: { fetch: async () => undefined } } as unknown as Client;
    await new PanelWebUIAdapter(client, new Map([['nb82f', panel]]) as never, {} as never).handleWebUIModal('nb82f', 'x', { agree: false, _type_agree: 23 } as never, 'web-ui-owner');
    expect(seen).toBe(false);
  });
});
