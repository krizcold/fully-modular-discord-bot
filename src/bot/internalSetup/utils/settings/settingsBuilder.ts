/**
 * Settings Builder
 *
 * Builds UI components for the Module Settings Panel.
 */

import {
  type Client,
  ContainerBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  ChannelSelectMenuBuilder,
  RoleSelectMenuBuilder,
  ChannelType,
  SectionBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  FileUploadBuilder,
  LabelBuilder,
} from 'discord.js';
import type {
  SettingsSchema,
  SectionDefinition,
  SettingDefinition,
  SelectOption,
  MergedSettings,
} from '@bot/types/settingsTypes';
import { COLOR_PRESETS } from '@bot/types/settingsTypes';
import { V2Colors } from '../panel/v2';
import { buildSettingComponent, buildSettingText, lacksOptions, listedOptions, overflowOptions, repeatedOptions, settingCustomIds, settingOptions, unlistableOptions, SettingComponentOptions } from './settingComponents';
import { DISCORD_LIMITS, cutText, selectValueProblem, sharedTextLimit } from './settingsText';
import { evaluateConditions } from './settingsValidation';
import { isComponentEmoji } from '../emojiHandler';
import { paginate, PAGINATION_DEFAULTS, PaginatedResult } from '../panel/paginationUtils';

/** Max settings per page under Discord's 40 component limit.
 * Each setting = 3 components (Section + TextDisplay + Button). The worst page
 * (section select, dirty line, injected return row) has 22 fixed components on
 * the guild panel and 23 on the System panel, whose action row has a 5th button.
 */
const SETTINGS_PER_PAGE = 6;
const SYSTEM_SETTINGS_PER_PAGE = 5;

export interface SettingsPanelOptions {
  schema: SettingsSchema;
  settings: MergedSettings;
  currentSection: string;
  currentPage: number;
  moduleName: string;
  category: string;
  panelId: string;
  isDirty?: boolean;
  /** Whether this is the System panel (shows absolute limits, enables hard limit editing) */
  isSystemPanel?: boolean;
  /** Hard limit overrides from global settings */
  hardLimits?: Record<string, import('@bot/types/settingsTypes').HardLimitOverride>;
  /**
   * Current `_moduleEnabled` state from the Global module config. Drives
   * the toggle button label on the System Panel. Ignored on the guild
   * panel.
   */
  moduleEnabled?: boolean;
  /** Tells which custom emojis the bot can use as a section icon; without it none is shown */
  client?: Client;
  /** The mark of the saved values this panel is drawn from; the Reset All and Upload buttons carry it */
  drawnFrom?: string;
}

function getSortedSections(schema: SettingsSchema): SectionDefinition[] {
  return [...schema.sections].sort((a, b) => a.order - b.order);
}

function getSettingsForSection(
  schema: SettingsSchema,
  sectionId: string
): Array<{ key: string; definition: SettingDefinition }> {
  const settings: Array<{ key: string; definition: SettingDefinition }> = [];
  for (const [key, definition] of Object.entries(schema.settings)) {
    if (definition.section === sectionId) {
      settings.push({ key, definition });
    }
  }
  return settings.sort((a, b) => a.definition.order - b.definition.order);
}

const MAX_NOTICES = 5;

const fitsCustomId = (id: string) => id.length <= DISCORD_LIMITS.customId;

export function quoted(name: string, limit = 100): string {
  return `\`${cutText(name.replace(/[`\r\n]/g, ' '), limit)}\``;
}

const LEFT_OUT_NAMES_LIMIT = 200;

function leftOutNotice(noun: string, owner: string, reason: string, names: string[]): string {
  return `${names.length} ${noun}${names.length === 1 ? '' : 's'} of ${owner} cannot be picked, because ${reason}: ${quoted(names.join(', '), LEFT_OUT_NAMES_LIMIT)}.`;
}

const overflowReason = (list: string) => `${list} holds at most ${DISCORD_LIMITS.selectOptions}`;

function optionName(option: unknown, position: number): string {
  const { value, label } = (option ?? {}) as { value?: unknown; label?: unknown };
  const name = [option, value, label].find((text): text is string => typeof text === 'string' && text !== '');
  return name ? quoted(name) : `number ${position}`;
}

function settingNotice(key: string, ids: string[], moduleName: string): string {
  const room = key.length - (Math.max(...ids.map(id => id.length)) - DISCORD_LIMITS.customId);
  const start = `Setting ${quoted(key)} of module ${quoted(moduleName)} is not shown: `;
  return room > 0
    ? `${start}its key is too long for Discord. Shorten the key to at most ${room} characters in the module's settingsSchema.json.`
    : `${start}the module's name is too long for Discord and leaves no room for the key. Shorten the module's name.`;
}

function noticeLines(notices: string[]): string {
  const lines = notices.slice(0, MAX_NOTICES);
  const more = notices.length - lines.length;
  if (more > 0) lines.push(`${more} more problems of this kind are not listed here.`);
  return lines.map(line => `\n${line}`).join('');
}

export function buildSettingsPanel(options: SettingsPanelOptions): ContainerBuilder[] {
  const {
    schema, settings, currentSection, currentPage,
    moduleName, category, panelId,
    isDirty = false, isSystemPanel = false, hardLimits = {},
    moduleEnabled = true, client, drawnFrom = '',
  } = options;

  // Determine color based on state:
  // - Unsaved changes = success (lime green)
  // - Any customized values (saved) = primary (blue)
  // - All default = secondary (gray)
  let accentColor: number = V2Colors.secondary; // Gray for all defaults

  // Check if any settings are customized (source is 'guild' or 'global')
  const hasCustomized = Object.values(settings.sources).some(
    source => source === 'guild' || source === 'global'
  );
  if (hasCustomized) {
    accentColor = V2Colors.primary; // Blue for customized
  }
  if (isDirty) {
    accentColor = V2Colors.success; // Lime green for unsaved changes
  }

  const container = new ContainerBuilder()
    .setAccentColor(accentColor);

  const sortedSections = getSortedSections(schema);
  const sectionInfo = sortedSections.find(s => s.id === currentSection);

  // Get visible settings for this section
  const allSectionSettings = getSettingsForSection(schema, currentSection);
  const visibleSettings = allSectionSettings.filter(({ definition }) => {
    const conditionState = evaluateConditions(definition.conditions, settings.values);
    return conditionState.visible;
  });

  const moduleControlsLeftOut: string[] = [];
  const overflowNotices: string[] = [];
  const sectionNotices: string[] = [];
  const settingNotices: string[] = [];
  const optionNotices: string[] = [];

  const showableSettings = visibleSettings.filter(({ key, definition }) => {
    const ids = settingCustomIds(panelId, key, definition, moduleName, category, isSystemPanel);
    if (ids.every(fitsCustomId)) return true;
    settingNotices.push(settingNotice(key, ids, moduleName));
    return false;
  });

  // Pagination using shared utility
  // Button format: panel_{panelId}_btn_nav_{moduleName}_{category}_{prev|next}_{page}
  const navPrefix = `panel_${panelId}_btn_nav_${moduleName}_${category}`;
  const paginated = paginate(showableSettings, currentPage, {
    itemsPerPage: isSystemPanel ? SYSTEM_SETTINGS_PER_PAGE : SETTINGS_PER_PAGE,
    buttonPrefix: navPrefix,
  });

  const rows = paginated.items.map(({ key, definition }): SettingComponentOptions => {
    const conditionState = evaluateConditions(definition.conditions, settings.values);
    if (lacksOptions(definition, isSystemPanel)) {
      optionNotices.push(`Setting ${quoted(key)} of module ${quoted(moduleName)} cannot be edited: it has no list of options to pick from. Write its options as a list in the module's settingsSchema.json.`);
    }
    for (const option of unlistableOptions(definition, isSystemPanel)) {
      const name = optionName(option, settingOptions(definition).indexOf(option) + 1);
      optionNotices.push(`Option ${name} of setting ${quoted(key)} of module ${quoted(moduleName)} cannot be picked: ${selectValueProblem('value', option?.value)} in the module's settingsSchema.json.`);
    }
    const leftOut = (reason: string, options: SelectOption[]) => {
      if (options.length === 0) return;
      overflowNotices.push(leftOutNotice('option', `setting ${quoted(key)} of module ${quoted(moduleName)}`, reason, options.map(option => String(option.label || option.value))));
    };
    leftOut(overflowReason('its list'), overflowOptions(definition, isSystemPanel));
    leftOut('an earlier option has the same value', repeatedOptions(definition, isSystemPanel));
    return {
      panelId, settingKey: key, definition,
      value: settings.values[key],
      source: settings.sources[key],
      defaultValue: definition.default,
      disabled: conditionState.disabled,
      moduleName, category,
      isSystemPanel,
      hardLimitOverride: hardLimits[key],
      // Pass the per-key clamp diff so the renderer can surface a
      // strikethrough warning when the stored value got capped down
      // at read time. Absent when stored === effective.
      clampedInfo: settings.clamped?.[key],
    };
  });

  const sectionSelectId = `panel_${panelId}_dropdown_section_${moduleName}_${category}`;
  const listedSections: SectionDefinition[] = [];
  const repeatedSections: SectionDefinition[] = [];
  if (sortedSections.length > 1) {
    if (fitsCustomId(sectionSelectId)) {
      for (const s of sortedSections) {
        const problem = selectValueProblem('id', s.id);
        if (problem) sectionNotices.push(`Section ${s.id || s.name ? quoted(String(s.id || s.name)) : `number ${schema.sections.indexOf(s) + 1}`} of module ${quoted(moduleName)} is not in the section list: ${problem} in the module's settingsSchema.json.`);
        else if (listedSections.some(listed => listed.id === s.id)) repeatedSections.push(s);
        else listedSections.push(s);
      }
      const leftOut = (reason: string, sections: SectionDefinition[]) => {
        if (sections.length === 0) return;
        overflowNotices.unshift(leftOutNotice('section', `module ${quoted(moduleName)}`, reason, sections.map(s => String(s.name || s.id))));
      };
      leftOut('an earlier section has the same id', repeatedSections);
      leftOut(overflowReason('the section list'), listedSections.splice(DISCORD_LIMITS.selectOptions));
    } else {
      moduleControlsLeftOut.push('the section list');
    }
  }

  const navId = (action: string) => `${navPrefix}_${action}_${paginated.currentPage}`;
  const showNav = ['prev', 'page', 'next'].map(navId).every(fitsCustomId);
  if (!showNav) moduleControlsLeftOut.push('the page buttons');

  // Action buttons - single row. On the System Panel we add a 5th "Module:
  // Enabled/Disabled" button that sets the global `_moduleEnabled` flag
  // for this module (the deployment-wide on/off switch).
  const actionButtons: ButtonBuilder[] = [];
  const addAction = (action: string, label: string, style: ButtonStyle, extra: { popup?: boolean; disabled?: boolean; longest?: string; mark?: string } = {}) => {
    const id = (kind: string, name = action) => `panel_${panelId}_${kind}_${name}_${moduleName}_${category}`;
    if (!fitsCustomId(id('btn', extra.longest)) || (extra.popup && !fitsCustomId(id('modal')))) {
      moduleControlsLeftOut.push(`the "${label}" button`);
      return;
    }
    // Where the mark does not fit, the id loses its end, which no press needs
    const marked = id('btn', `${action}${extra.mark ?? ''}`).slice(0, DISCORD_LIMITS.customId);
    actionButtons.push(new ButtonBuilder().setCustomId(marked).setLabel(label).setStyle(style).setDisabled(extra.disabled ?? false));
  };
  addAction('save', 'Save', ButtonStyle.Success, { disabled: !isDirty });
  addAction('reset', 'Reset All', ButtonStyle.Danger, { popup: true, mark: drawnFrom });
  addAction('upload', 'Upload', ButtonStyle.Secondary, { popup: true, mark: drawnFrom });
  addAction('download', 'Download', ButtonStyle.Secondary);
  if (isSystemPanel) {
    // Shown only when the longer id fits, so a module this button turns on can be turned off again
    addAction(moduleEnabled ? 'modoff' : 'modon', moduleEnabled ? 'Module: Enabled' : 'Module: Disabled', moduleEnabled ? ButtonStyle.Primary : ButtonStyle.Secondary, { longest: 'modoff' });
  }

  const moduleNotices = moduleControlsLeftOut.length > 0
    ? [`The name of module ${quoted(moduleName)} is too long for Discord, so this panel is missing ${moduleControlsLeftOut.join(', ')}. Shorten the module's name.`]
    : [];
  const listsNoSettings = Object.keys(schema.settings).length === 0;
  const emptyNotices = allSectionSettings.length === 0 && (listsNoSettings || schema.sections.length === 0)
    ? [`Module ${quoted(moduleName)} has no settings to show: its settingsSchema.json lists no ${listsNoSettings ? 'settings' : 'sections'}.`]
    : [];
  const notices = noticeLines([...moduleNotices, ...emptyNotices, ...overflowNotices, ...sectionNotices, ...settingNotices, ...optionNotices]);

  const headerText = `## ${schema.name} Settings\n-# ${schema.description || 'Configure module settings'}`;
  const iconOf = (section: SectionDefinition) => (isComponentEmoji(section.icon, client) ? section.icon : '');
  const sectionText = sectionInfo ? `**${[iconOf(sectionInfo), sectionInfo.name || sectionInfo.id].filter(Boolean).join(' ')}**` : '';
  const dirtyText = isDirty ? '-# *Unsaved changes*' : '';
  const textLimit = sharedTextLimit(
    [headerText, sectionText, ...rows.map(buildSettingText)].map(text => text.length),
    DISCORD_LIMITS.messageText - notices.length - dirtyText.length
  );

  // Header and notices share one TextDisplay: a full page has no component to spare
  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(cutText(headerText, textLimit) + notices)
  );
  container.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small));

  // Section selector (only if multiple sections)
  if (listedSections.length > 0) {
    const sectionOptions = listedSections.map(s => {
      const opt = new StringSelectMenuOptionBuilder()
        .setLabel(cutText(s.name || s.id, DISCORD_LIMITS.optionLabel)).setValue(s.id).setDefault(s.id === currentSection);
      if (s.description) opt.setDescription(cutText(s.description, DISCORD_LIMITS.optionDescription));
      const icon = iconOf(s);
      if (icon) opt.setEmoji(icon);
      return opt;
    });
    container.addActionRowComponents(
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(sectionSelectId)
          .setPlaceholder('Select section...')
          .addOptions(sectionOptions)
      )
    );
    container.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small));
  }

  // Section header
  if (sectionText) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(cutText(sectionText, textLimit)));
  }

  // Render settings for current page
  for (const row of rows) {
    for (const component of buildSettingComponent({ ...row, textLimit })) {
      container.addSectionComponents(component);
    }
  }

  container.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small));

  // Pagination controls - always shown, buttons disabled at boundaries
  if (showNav) {
    container.addActionRowComponents(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(navId('prev'))
          .setLabel(PAGINATION_DEFAULTS.prevLabel)
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(!paginated.hasPrev),
        new ButtonBuilder()
          .setCustomId(navId('page'))
          .setLabel(PAGINATION_DEFAULTS.pageFormat(paginated.currentPage + 1, paginated.totalPages))
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(true),
        new ButtonBuilder()
          .setCustomId(navId('next'))
          .setLabel(PAGINATION_DEFAULTS.nextLabel)
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(!paginated.hasNext)
      )
    );
  }

  // Dirty indicator
  if (dirtyText) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(dirtyText));
  }

  if (actionButtons.length > 0) {
    container.addActionRowComponents(new ActionRowBuilder<ButtonBuilder>().addComponents(actionButtons));
  }

  return [container];
}

/** The text a pop-up's value field starts with. */
export function valueFieldText(currentValue: unknown): string {
  return cutText(String(currentValue ?? ''), DISCORD_LIMITS.inputValue);
}

export function buildEditModal(
  panelId: string, settingKey: string, moduleName: string, category: string,
  definition: SettingDefinition, currentValue: any
): ModalBuilder {
  const valueStr = String(currentValue ?? '');
  const style = definition.multiline || valueStr.includes('\n') ? TextInputStyle.Paragraph : TextInputStyle.Short;
  return new ModalBuilder()
    .setCustomId(`panel_${panelId}_modal_edit_${settingKey}_${moduleName}_${category}`)
    .setTitle(cutText(`Edit ${definition.label || settingKey}`, DISCORD_LIMITS.modalTitle))
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId('value')
          .setLabel(cutText(definition.label || settingKey, DISCORD_LIMITS.inputLabel))
          .setStyle(style)
          .setPlaceholder(cutText(definition.placeholder || `Enter ${definition.type}...`, DISCORD_LIMITS.inputPlaceholder))
          .setValue(valueFieldText(currentValue))
          .setRequired(definition.validation?.required ?? false)
      )
    );
}

export function buildResetModal(panelId: string, moduleName: string, category: string, system = false): ModalBuilder {
  return new ModalBuilder()
    .setCustomId(`panel_${panelId}_modal_reset_${moduleName}_${category}`)
    .setTitle(system ? 'Reset Values to Defaults' : 'Confirm Reset to Defaults')
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId('confirm_text')
          .setLabel(system ? 'Type RESET; caps/switches/commands kept' : 'Type RESET to confirm')
          .setStyle(TextInputStyle.Short)
          .setPlaceholder('RESET')
          .setRequired(true).setMinLength(5).setMaxLength(5)
      )
    );
}

export function buildUploadModal(
  panelId: string, moduleName: string, category: string, schemaName: string,
  /** The settings with unsaved changes, which an upload drops */
  unsaved = ''
): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(`panel_${panelId}_modal_upload_${moduleName}_${category}`)
    .setTitle(cutText(`Upload ${schemaName} Settings`, DISCORD_LIMITS.modalTitle));

  if (unsaved) {
    modal.addComponents(new TextDisplayBuilder().setContent(`This panel holds unsaved changes to ${unsaved}. They are dropped when the upload is applied. To keep them, close this and press Save first.`));
  }

  const fileUpload = new FileUploadBuilder()
    .setCustomId('json_file')
    .setMinValues(1)
    .setMaxValues(1)
    .setRequired(true);

  const fileLabel = new LabelBuilder()
    .setLabel('JSON File')
    .setDescription('Select a .json settings file to upload')
    .setFileUploadComponent(fileUpload);

  modal.addLabelComponents(fileLabel);
  return modal;
}

export function buildErrorPanel(message: string): ContainerBuilder[] {
  const container = new ContainerBuilder()
    .setAccentColor(V2Colors.danger)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(cutText(`## Error\n${message}`, DISCORD_LIMITS.textDisplay)));
  return [container];
}

/**
 * Build a select edit modal for select/multiSelect types
 */
export function buildSelectEditModal(
  panelId: string, settingKey: string, moduleName: string, category: string,
  definition: SettingDefinition, currentValue: any
): ModalBuilder {
  const isMulti = definition.type === 'multiSelect';
  const options = listedOptions(definition);
  const currentValues = isMulti
    ? (Array.isArray(currentValue) ? currentValue : [])
    : (currentValue ? [currentValue] : []);

  const modal = new ModalBuilder()
    .setCustomId(`panel_${panelId}_modal_${isMulti ? 'multiselect' : 'select'}_${settingKey}_${moduleName}_${category}`)
    .setTitle(cutText(`Edit ${definition.label || settingKey}`, DISCORD_LIMITS.modalTitle));

  const selectOptions = options.map(opt => {
    const optBuilder = new StringSelectMenuOptionBuilder()
      .setLabel(cutText(opt.label || opt.value, DISCORD_LIMITS.optionLabel))
      .setValue(opt.value)
      .setDefault(currentValues.includes(opt.value));
    if (opt.description) optBuilder.setDescription(cutText(opt.description, DISCORD_LIMITS.optionDescription));
    return optBuilder;
  });

  if (selectOptions.length > 0) {
    const selectMenu = new StringSelectMenuBuilder()
      .setCustomId('value')
      .setPlaceholder(cutText(definition.placeholder || 'Select...', DISCORD_LIMITS.selectPlaceholder))
      .addOptions(selectOptions);

    if (isMulti) {
      selectMenu.setMinValues(0).setMaxValues(selectOptions.length);
    }

    const selectLabel = new LabelBuilder()
      .setLabel(cutText(definition.label || settingKey, DISCORD_LIMITS.labelText))
      .setDescription(cutText(definition.description || 'Select a value', DISCORD_LIMITS.labelDescription))
      .setStringSelectMenuComponent(selectMenu);

    modal.addLabelComponents(selectLabel);
  }

  return modal;
}

const CHANNEL_TYPES: unknown[] = Object.values(ChannelType).filter(type => typeof type === 'number');

/** The channel types a pop-up offers: those of the schema that Discord knows; an empty list offers every type. */
function offeredChannelTypes(definition: SettingDefinition): ChannelType[] {
  if (definition.channelTypes === undefined || definition.channelTypes === null) return [ChannelType.GuildText];
  const wanted: unknown[] = Array.isArray(definition.channelTypes) ? definition.channelTypes : [];
  return wanted.filter((type): type is ChannelType => CHANNEL_TYPES.includes(type));
}

function storedIds(value: any): string[] {
  const ids = Array.isArray(value) ? value : [value];
  return ids.filter((id): id is string => typeof id === 'string' && id !== '');
}

/**
 * Build a channel edit modal for channel/multiChannel types
 */
export function buildChannelEditModal(
  panelId: string, settingKey: string, moduleName: string, category: string,
  definition: SettingDefinition, currentValue: any
): ModalBuilder {
  const isMulti = definition.type === 'multiChannel';

  const modal = new ModalBuilder()
    .setCustomId(`panel_${panelId}_modal_${isMulti ? 'multichannel' : 'channel'}_${settingKey}_${moduleName}_${category}`)
    .setTitle(cutText(`Edit ${definition.label || settingKey}`, DISCORD_LIMITS.modalTitle));

  const selectMenu = new ChannelSelectMenuBuilder()
    .setCustomId('value')
    .setPlaceholder(cutText(definition.placeholder || 'Select channel...', DISCORD_LIMITS.selectPlaceholder))
    .setChannelTypes(offeredChannelTypes(definition));

  if (isMulti) {
    selectMenu.setMinValues(0).setMaxValues(25);
  }
  const stored = storedIds(currentValue);
  if (stored.length > 0) selectMenu.setDefaultChannels(stored);

  const selectLabel = new LabelBuilder()
    .setLabel(cutText(definition.label || settingKey, DISCORD_LIMITS.labelText))
    .setDescription(cutText(definition.description || 'Select a channel', DISCORD_LIMITS.labelDescription))
    .setChannelSelectMenuComponent(selectMenu);

  modal.addLabelComponents(selectLabel);

  return modal;
}

/**
 * Build a role edit modal for role/multiRole types
 */
export function buildRoleEditModal(
  panelId: string, settingKey: string, moduleName: string, category: string,
  definition: SettingDefinition, currentValue: any
): ModalBuilder {
  const isMulti = definition.type === 'multiRole';

  const modal = new ModalBuilder()
    .setCustomId(`panel_${panelId}_modal_${isMulti ? 'multirole' : 'role'}_${settingKey}_${moduleName}_${category}`)
    .setTitle(cutText(`Edit ${definition.label || settingKey}`, DISCORD_LIMITS.modalTitle));

  const selectMenu = new RoleSelectMenuBuilder()
    .setCustomId('value')
    .setPlaceholder(cutText(definition.placeholder || 'Select role...', DISCORD_LIMITS.selectPlaceholder));

  if (isMulti) {
    selectMenu.setMinValues(0).setMaxValues(25);
  }
  const stored = storedIds(currentValue);
  if (stored.length > 0) selectMenu.setDefaultRoles(stored);

  const selectLabel = new LabelBuilder()
    .setLabel(cutText(definition.label || settingKey, DISCORD_LIMITS.labelText))
    .setDescription(cutText(definition.description || 'Select a role', DISCORD_LIMITS.labelDescription))
    .setRoleSelectMenuComponent(selectMenu);

  modal.addLabelComponents(selectLabel);

  return modal;
}

const CUSTOM_HEX_LENGTH = 8;

export const CUSTOM_COLOR = '__custom__';

/** What a color pop-up starts with: the preset the value matches, or the value in the hex field. */
export function colorFields(currentValue: unknown): { preset: string; customHex: string } {
  const currentHex = String(currentValue || '').toUpperCase();
  const preset = findColorPreset(currentHex);
  return preset ? { preset: preset.hex, customHex: '' } : { preset: CUSTOM_COLOR, customHex: cutText(currentHex, CUSTOM_HEX_LENGTH) };
}

/**
 * Build a color edit modal with preset dropdown + custom hex input
 */
export function buildColorEditModal(
  panelId: string, settingKey: string, moduleName: string, category: string,
  definition: SettingDefinition, currentValue: any
): ModalBuilder {
  const shown = colorFields(currentValue);

  const modal = new ModalBuilder()
    .setCustomId(`panel_${panelId}_modal_color_${settingKey}_${moduleName}_${category}`)
    .setTitle(cutText(`Edit ${definition.label || settingKey}`, DISCORD_LIMITS.modalTitle));

  // Build dropdown options: "Custom" option first, then presets
  const selectOptions = [
    new StringSelectMenuOptionBuilder()
      .setLabel('Custom Hex')
      .setValue(CUSTOM_COLOR)
      .setDescription('Use the custom hex input below')
      .setEmoji('🎨')
      .setDefault(shown.preset === CUSTOM_COLOR),
    ...COLOR_PRESETS.map(preset => {
      return new StringSelectMenuOptionBuilder()
        .setLabel(`${preset.hex} - ${preset.name}`)
        .setValue(preset.hex)
        .setEmoji(preset.emoji)
        .setDefault(shown.preset === preset.hex);
    }),
  ];

  const selectMenu = new StringSelectMenuBuilder()
    .setCustomId('color_preset')
    .setPlaceholder('Select a color...')
    .addOptions(selectOptions);

  const selectLabel = new LabelBuilder()
    .setLabel('Color Preset')
    .setDescription('Choose a preset or use custom hex below')
    .setStringSelectMenuComponent(selectMenu);

  modal.addLabelComponents(selectLabel);

  // Custom hex input - only filled if no preset matches
  modal.addComponents(
    new ActionRowBuilder<TextInputBuilder>().addComponents(
      new TextInputBuilder()
        .setCustomId('custom_hex')
        .setLabel('Custom Hex (a change overrides the preset)')
        .setStyle(TextInputStyle.Short)
        .setPlaceholder('0xRRGGBB')
        .setValue(shown.customHex)
        .setRequired(false)
        .setMaxLength(CUSTOM_HEX_LENGTH)
    )
  );

  return modal;
}

// ============================================================================
// System Panel Edit Modals (with Hard Limit editing)
// ============================================================================

import type { HardLimitOverride, ValidationRules } from '@bot/types/settingsTypes';

/**
 * Build System panel edit modal for number types
 * Includes Default Value + Hard Limit Min + Hard Limit Max fields
 */
export function buildSystemNumberEditModal(
  panelId: string,
  settingKey: string,
  moduleName: string,
  category: string,
  definition: SettingDefinition,
  currentValue: any,
  currentHardLimits: HardLimitOverride,
  schemaValidation: ValidationRules | undefined
): ModalBuilder {
  const v = schemaValidation || {};

  // Build placeholder with absolute limit info if defined
  let minPlaceholder = 'Leave empty for schema default';
  let maxPlaceholder = 'Leave empty for schema default';

  if (v.absoluteMin !== undefined) {
    minPlaceholder = `Min allowed: ${v.absoluteMin}`;
  }
  if (v.absoluteMax !== undefined) {
    maxPlaceholder = `Max allowed: ${v.absoluteMax}`;
  }

  return new ModalBuilder()
    .setCustomId(`panel_${panelId}_modal_sysedit_${settingKey}_${moduleName}_${category}`)
    .setTitle(cutText(`System: ${definition.label || settingKey}`, DISCORD_LIMITS.modalTitle))
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId('value')
          .setLabel('Default Value')
          .setStyle(TextInputStyle.Short)
          .setPlaceholder(cutText(definition.placeholder || `Enter ${definition.type}...`, DISCORD_LIMITS.inputPlaceholder))
          .setValue(valueFieldText(currentValue))
          .setRequired(false)
      ),
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId('hard_min')
          .setLabel(cutText(`Hard Limit: Minimum${v.min !== undefined ? ` (Schema: ${v.min})` : ''}`, DISCORD_LIMITS.inputLabel))
          .setStyle(TextInputStyle.Short)
          .setPlaceholder(cutText(minPlaceholder, DISCORD_LIMITS.inputPlaceholder))
          .setValue(currentHardLimits.min !== undefined ? cutText(String(currentHardLimits.min), DISCORD_LIMITS.inputValue) : '')
          .setRequired(false)
      ),
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId('hard_max')
          .setLabel(cutText(`Hard Limit: Maximum${v.max !== undefined ? ` (Schema: ${v.max})` : ''}`, DISCORD_LIMITS.inputLabel))
          .setStyle(TextInputStyle.Short)
          .setPlaceholder(cutText(maxPlaceholder, DISCORD_LIMITS.inputPlaceholder))
          .setValue(currentHardLimits.max !== undefined ? cutText(String(currentHardLimits.max), DISCORD_LIMITS.inputValue) : '')
          .setRequired(false)
      )
    );
}

/**
 * Build System panel edit modal for string types
 * Includes Default Value + Hard Limit MinLength + Hard Limit MaxLength fields
 */
export function buildSystemStringEditModal(
  panelId: string,
  settingKey: string,
  moduleName: string,
  category: string,
  definition: SettingDefinition,
  currentValue: any,
  currentHardLimits: HardLimitOverride,
  schemaValidation: ValidationRules | undefined,
  /** Whether a hard limit shortened currentValue, so that it is only the start of the default value */
  shortened = false
): ModalBuilder {
  const v = schemaValidation || {};

  // Build placeholder with absolute limit info if defined
  let minPlaceholder = 'Leave empty for schema default';
  let maxPlaceholder = 'Leave empty for schema default';

  if (v.absoluteMinLength !== undefined) {
    minPlaceholder = `Min allowed: ${v.absoluteMinLength}`;
  }
  if (v.absoluteMaxLength !== undefined) {
    maxPlaceholder = `Max allowed: ${v.absoluteMaxLength}`;
  }

  const valueStr = String(currentValue ?? '');
  // Without the value field a submit leaves the saved text as it is
  const tooLongFor = shortened
    ? `its hard limit of ${valueStr.length} characters`
    : valueStr.length > DISCORD_LIMITS.inputValue ? `Discord can edit (at most ${DISCORD_LIMITS.inputValue} characters)` : '';
  const valueField = tooLongFor
    ? new TextDisplayBuilder().setContent(`The default value is longer than ${tooLongFor}, so it is not shown here. Change it with Upload.`)
    : new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId('value')
          .setLabel('Default Value')
          .setStyle(TextInputStyle.Paragraph)
          .setPlaceholder(cutText(definition.placeholder || 'Enter value...', DISCORD_LIMITS.inputPlaceholder))
          .setValue(valueStr)
          .setRequired(false)
      );

  return new ModalBuilder()
    .setCustomId(`panel_${panelId}_modal_sysedit_${settingKey}_${moduleName}_${category}`)
    .setTitle(cutText(`System: ${definition.label || settingKey}`, DISCORD_LIMITS.modalTitle))
    .addComponents(
      valueField,
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId('hard_min_length')
          .setLabel(cutText(`Hard Limit: Min Length${v.minLength !== undefined ? ` (Schema: ${v.minLength})` : ''}`, DISCORD_LIMITS.inputLabel))
          .setStyle(TextInputStyle.Short)
          .setPlaceholder(cutText(minPlaceholder, DISCORD_LIMITS.inputPlaceholder))
          .setValue(currentHardLimits.minLength !== undefined ? cutText(String(currentHardLimits.minLength), DISCORD_LIMITS.inputValue) : '')
          .setRequired(false)
      ),
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId('hard_max_length')
          .setLabel(cutText(`Hard Limit: Max Length${v.maxLength !== undefined ? ` (Schema: ${v.maxLength})` : ''}`, DISCORD_LIMITS.inputLabel))
          .setStyle(TextInputStyle.Short)
          .setPlaceholder(cutText(maxPlaceholder, DISCORD_LIMITS.inputPlaceholder))
          .setValue(currentHardLimits.maxLength !== undefined ? cutText(String(currentHardLimits.maxLength), DISCORD_LIMITS.inputValue) : '')
          .setRequired(false)
      )
    );
}

/**
 * Build System panel edit modal for multi-select types
 * Includes Hard Limit MinItems + Hard Limit MaxItems fields
 */
export function buildSystemMultiSelectEditModal(
  panelId: string,
  settingKey: string,
  moduleName: string,
  category: string,
  definition: SettingDefinition,
  currentHardLimits: HardLimitOverride,
  schemaValidation: ValidationRules | undefined
): ModalBuilder {
  const v = schemaValidation || {};

  // Build placeholder with absolute limit info if defined
  let minPlaceholder = 'Leave empty for schema default';
  let maxPlaceholder = 'Leave empty for schema default';

  if (v.absoluteMinItems !== undefined) {
    minPlaceholder = `Min allowed: ${v.absoluteMinItems}`;
  }
  if (v.absoluteMaxItems !== undefined) {
    maxPlaceholder = `Max allowed: ${v.absoluteMaxItems}`;
  }

  return new ModalBuilder()
    .setCustomId(`panel_${panelId}_modal_sysedit_${settingKey}_${moduleName}_${category}`)
    .setTitle(cutText(`System: ${definition.label || settingKey}`, DISCORD_LIMITS.modalTitle))
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId('hard_min_items')
          .setLabel(cutText(`Hard Limit: Min Items${v.minItems !== undefined ? ` (Schema: ${v.minItems})` : ''}`, DISCORD_LIMITS.inputLabel))
          .setStyle(TextInputStyle.Short)
          .setPlaceholder(cutText(minPlaceholder, DISCORD_LIMITS.inputPlaceholder))
          .setValue(currentHardLimits.minItems !== undefined ? cutText(String(currentHardLimits.minItems), DISCORD_LIMITS.inputValue) : '')
          .setRequired(false)
      ),
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId('hard_max_items')
          .setLabel(cutText(`Hard Limit: Max Items${v.maxItems !== undefined ? ` (Schema: ${v.maxItems})` : ''}`, DISCORD_LIMITS.inputLabel))
          .setStyle(TextInputStyle.Short)
          .setPlaceholder(cutText(maxPlaceholder, DISCORD_LIMITS.inputPlaceholder))
          .setValue(currentHardLimits.maxItems !== undefined ? cutText(String(currentHardLimits.maxItems), DISCORD_LIMITS.inputValue) : '')
          .setRequired(false)
      )
    );
}

/**
 * Find a color preset by hex value
 */
export function findColorPreset(hex: string): typeof COLOR_PRESETS[0] | undefined {
  return COLOR_PRESETS.find(p => p.hex.toUpperCase() === hex.toUpperCase());
}

/**
 * Format a color value for display
 */
export function formatColorDisplay(hex: string): string {
  const preset = findColorPreset(hex);
  if (preset) {
    return `${preset.emoji} \`${preset.hex}\` ${preset.name}`;
  }
  return `🎨 \`${hex}\` Custom`;
}
