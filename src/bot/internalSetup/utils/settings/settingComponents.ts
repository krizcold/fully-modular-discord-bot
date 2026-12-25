/**
 * Setting Components - Builds UI components for settings
 */

import { SectionBuilder, TextDisplayBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import type { SettingDefinition, SettingValue, SelectOption, HardLimitOverride } from '@bot/types/settingsTypes';
import { COLOR_PRESETS } from '@bot/types/settingsTypes';
import { getEffectiveLimits } from './settingsValidation';
import { DISCORD_LIMITS, cutText, selectValueProblem } from './settingsText';

export type SettingComponent = SectionBuilder;

export interface SettingComponentOptions {
  panelId: string;
  settingKey: string;
  definition: SettingDefinition;
  value: SettingValue;
  source: 'default' | 'global' | 'tier' | 'guild';
  defaultValue: SettingValue;
  disabled?: boolean;
  moduleName?: string;
  category?: string;
  /** Whether this is the System panel (shows absolute limits, enables hard limit editing) */
  isSystemPanel?: boolean;
  /** Hard limit overrides from global settings */
  hardLimitOverride?: HardLimitOverride;
  /**
   * Set when the stored value was clamped down to the effective value at
   * read time. Drives the strikethrough warning in the info line so the
   * guild admin sees both the saved value and what's actually being used.
   */
  clampedInfo?: { stored: SettingValue; effective: SettingValue };
  /** Length the row's text is cut to; the text display's own limit when absent */
  textLimit?: number;
}

function buildCustomId(panelId: string, action: string, key: string, moduleName?: string, category?: string): string {
  return moduleName && category
    ? `panel_${panelId}_btn_${action}_${key}_${moduleName}_${category}`
    : `panel_${panelId}_btn_${action}_${key}`;
}

function formatColorValue(hex: string): string {
  const preset = COLOR_PRESETS.find(p => p.hex.toUpperCase() === hex.toUpperCase());
  if (preset) {
    return `${preset.emoji} \`${preset.hex}\` ${preset.name}`;
  }
  return `🎨 \`${hex}\` Custom`;
}

function formatDisplayValue(value: SettingValue, type: string): string {
  if (value === null || value === undefined) return '_Not set_';

  switch (type) {
    case 'boolean':
      return value ? '`Enabled`' : '`Disabled`';
    case 'number':
      return `\`${value}\``;
    case 'string':
      if (typeof value === 'string') {
        if (value.length === 0) return '_Empty_';
        return `\`${cutText(value, 33)}\``;
      }
      return String(value);
    case 'color':
      if (typeof value === 'string' && value) {
        return formatColorValue(value);
      }
      return '_Not set_';
    case 'channel':
      return value ? `<#${value}>` : '_None_';
    case 'role':
      return value ? `<@&${value}>` : '_None_';
    case 'multiChannel':
      if (Array.isArray(value) && value.length > 0) {
        return value.length <= 2 ? value.map(id => `<#${id}>`).join(', ') : `${value.length} channels`;
      }
      return '_None_';
    case 'multiRole':
      if (Array.isArray(value) && value.length > 0) {
        return value.length <= 2 ? value.map(id => `<@&${id}>`).join(', ') : `${value.length} roles`;
      }
      return '_None_';
    case 'select':
      return value ? `\`${value}\`` : '_Not selected_';
    case 'multiSelect':
      if (Array.isArray(value) && value.length > 0) {
        return value.length <= 2 ? value.map(v => `\`${v}\``).join(', ') : `${value.length} selected`;
      }
      return '_None_';
    default:
      return String(value);
  }
}

interface FormatConstraintsOptions {
  definition: SettingDefinition;
  hardLimitOverride?: HardLimitOverride;
  isSystemPanel?: boolean;
}

function formatConstraints(options: FormatConstraintsOptions): string {
  const { definition, hardLimitOverride, isSystemPanel } = options;
  const parts: string[] = [];
  const v = definition.validation;
  if (!v) return '';

  // Get effective limits (hard limit overrides applied)
  const effective = getEffectiveLimits(definition, hardLimitOverride);

  if (definition.type === 'number') {
    // Show effective limits
    if (effective.min !== undefined && effective.max !== undefined) {
      parts.push(`${effective.min} → ${effective.max}`);
    } else if (effective.min !== undefined) {
      parts.push(`min: ${effective.min}`);
    } else if (effective.max !== undefined) {
      parts.push(`max: ${effective.max}`);
    }

    // Show absolute limits for System panel
    if (isSystemPanel && (v.absoluteMin !== undefined || v.absoluteMax !== undefined)) {
      const absLimits: string[] = [];
      if (v.absoluteMin !== undefined) absLimits.push(`min: ${v.absoluteMin}`);
      if (v.absoluteMax !== undefined) absLimits.push(`max: ${v.absoluteMax}`);
      parts.push(`Absolute: ${absLimits.join(', ')}`);
    }
  }

  if (definition.type === 'string') {
    // Show effective limits
    if (effective.minLength !== undefined && effective.maxLength !== undefined) {
      parts.push(`${effective.minLength}-${effective.maxLength} chars`);
    } else if (effective.minLength !== undefined) {
      parts.push(`min: ${effective.minLength} chars`);
    } else if (effective.maxLength !== undefined) {
      parts.push(`max: ${effective.maxLength} chars`);
    }

    // Show absolute limits for System panel
    if (isSystemPanel && (v.absoluteMinLength !== undefined || v.absoluteMaxLength !== undefined)) {
      const absLimits: string[] = [];
      if (v.absoluteMinLength !== undefined) absLimits.push(`min: ${v.absoluteMinLength}`);
      if (v.absoluteMaxLength !== undefined) absLimits.push(`max: ${v.absoluteMaxLength}`);
      parts.push(`Absolute: ${absLimits.join(', ')}`);
    }
  }

  if (['multiSelect', 'multiChannel', 'multiRole'].includes(definition.type)) {
    // Show effective limits
    if (effective.minItems !== undefined && effective.maxItems !== undefined) {
      parts.push(`${effective.minItems}-${effective.maxItems} items`);
    } else if (effective.minItems !== undefined) {
      parts.push(`min: ${effective.minItems} items`);
    } else if (effective.maxItems !== undefined) {
      parts.push(`max: ${effective.maxItems} items`);
    }

    // Show absolute limits for System panel
    if (isSystemPanel && (v.absoluteMinItems !== undefined || v.absoluteMaxItems !== undefined)) {
      const absLimits: string[] = [];
      if (v.absoluteMinItems !== undefined) absLimits.push(`min: ${v.absoluteMinItems}`);
      if (v.absoluteMaxItems !== undefined) absLimits.push(`max: ${v.absoluteMaxItems}`);
      parts.push(`Absolute: ${absLimits.join(', ')}`);
    }
  }

  return parts.length > 0 ? `[${parts.join(', ')}]` : '';
}

function formatDefault(defaultValue: SettingValue, type: string): string {
  if (defaultValue === null || defaultValue === undefined) return '';
  if (type === 'boolean') return `[Default: ${defaultValue ? 'Enabled' : 'Disabled'}]`;
  if (['channel', 'role', 'multiChannel', 'multiRole'].includes(type)) return '';
  if (type === 'color' && typeof defaultValue === 'string') {
    const preset = COLOR_PRESETS.find(p => p.hex.toUpperCase() === defaultValue.toUpperCase());
    return preset ? `[Default: ${preset.emoji} ${preset.name}]` : `[Default: ${defaultValue}]`;
  }
  if (Array.isArray(defaultValue)) {
    return defaultValue.length === 0 ? '[Default: None]' : `[Default: ${defaultValue.length} items]`;
  }
  return `[Default: ${defaultValue}]`;
}

function buildInfoLine(options: SettingComponentOptions): string {
  const { definition, value, defaultValue, hardLimitOverride, isSystemPanel, clampedInfo } = options;

  // Always show effective value and constraints
  const displayValue = formatDisplayValue(value, definition.type);
  const constraints = formatConstraints({ definition, hardLimitOverride, isSystemPanel });
  const defaultStr = formatDefault(defaultValue, definition.type);

  // When the stored value got capped down, prepend `⚠ ~~stored~~ ` so the
  // guild admin can see both what they saved and what's actually being
  // applied. Reuses formatDisplayValue so all types format consistently.
  const prefix = clampedInfo !== undefined
    ? `⚠ ~~${formatDisplayValue(clampedInfo.stored, definition.type)}~~ `
    : '';

  const parts = [prefix + displayValue];
  const meta = [constraints, defaultStr].filter(Boolean);
  if (meta.length > 0) parts.push(`*${meta.join(' ')}*`);

  return parts.join(' ');
}

const LIMIT_EDITING_TYPES = ['number', 'string', 'multiSelect', 'multiChannel', 'multiRole'];
/** The types whose Edit pop-up has the type, not "edit", in its id. */
export const PICKER_TYPES = ['select', 'multiSelect', 'channel', 'multiChannel', 'role', 'multiRole', 'color'];

function buttonAction(definition: SettingDefinition, isSystemPanel: boolean | undefined, value: SettingValue): string {
  // The id says what the button offers, so a press does that whatever was saved since
  if (definition.type === 'boolean') return value ? 'off' : 'on';
  // System panel uses 'sysedit' for types with limit editing
  return isSystemPanel && LIMIT_EDITING_TYPES.includes(definition.type) ? 'sysedit' : 'edit';
}

/** Characters that mark one opening of a setting's pop-up in its id; they may take the place of the category's end. */
export const OPENING_MARK_LENGTH = 4;

/** The custom ids a setting's row needs: its button's (the longer one of an on/off button), and the id of the pop-up that button opens, with the part of its opening's mark the category has no room for. */
export function settingCustomIds(
  panelId: string, key: string, definition: SettingDefinition,
  moduleName: string, category: string, isSystemPanel?: boolean
): string[] {
  const action = buttonAction(definition, isSystemPanel, true);
  const button = buildCustomId(panelId, action, key, moduleName, category);
  if (definition.type === 'boolean') return [button];
  const popup = action === 'edit' && PICKER_TYPES.includes(definition.type) ? definition.type.toLowerCase() : action;
  const mark = '0'.repeat(Math.max(0, OPENING_MARK_LENGTH - category.length));
  return [button, `panel_${panelId}_modal_${popup}${mark}_${key}_${moduleName}_${category}`];
}

/** The options of a setting; none when the schema wrote something else than a list. */
export function settingOptions(definition: SettingDefinition): SelectOption[] {
  return Array.isArray(definition.options) ? definition.options : [];
}

function editPicksOptions(definition: SettingDefinition, isSystemPanel?: boolean): boolean {
  return definition.type === 'select' || (definition.type === 'multiSelect' && !isSystemPanel);
}

/** Whether a setting's Edit pop-up picks from options the schema does not list. */
export function lacksOptions(definition: SettingDefinition, isSystemPanel?: boolean): boolean {
  return editPicksOptions(definition, isSystemPanel) && settingOptions(definition).length === 0;
}

/** The options of a setting that its Edit pop-up cannot list, because Discord refuses their value. */
export function unlistableOptions(definition: SettingDefinition, isSystemPanel?: boolean): SelectOption[] {
  if (!editPicksOptions(definition, isSystemPanel)) return [];
  return settingOptions(definition).filter(option => selectValueProblem('value', option?.value) !== undefined);
}

const usableOptions = (definition: SettingDefinition) =>
  settingOptions(definition).filter(option => selectValueProblem('value', option?.value) === undefined);

const isFirstOfItsValue = (option: SelectOption, position: number, options: SelectOption[]) =>
  options.findIndex(other => other.value === option.value) === position;

function pickableOptions(definition: SettingDefinition): SelectOption[] {
  return usableOptions(definition).filter(isFirstOfItsValue);
}

/** The options whose value an earlier option has too; Discord refuses a menu that lists both. */
export function repeatedOptions(definition: SettingDefinition, isSystemPanel?: boolean): SelectOption[] {
  return editPicksOptions(definition, isSystemPanel)
    ? usableOptions(definition).filter((option, position, options) => !isFirstOfItsValue(option, position, options))
    : [];
}

/** The options a setting's Edit pop-up lists: the first ones Discord can take. */
export function listedOptions(definition: SettingDefinition): SelectOption[] {
  return pickableOptions(definition).slice(0, DISCORD_LIMITS.selectOptions);
}

/** The options past the number one select menu holds. */
export function overflowOptions(definition: SettingDefinition, isSystemPanel?: boolean): SelectOption[] {
  return editPicksOptions(definition, isSystemPanel) ? pickableOptions(definition).slice(DISCORD_LIMITS.selectOptions) : [];
}

/** The text of a setting's row, uncut. */
export function buildSettingText(options: SettingComponentOptions): string {
  const { definition } = options;
  const text = `**${definition.label || options.settingKey}**\n${buildInfoLine(options)}`;
  return definition.description ? `${text}\n-# ${definition.description}` : text;
}

/** Build a setting component - generic for all types */
export function buildSettingComponent(options: SettingComponentOptions): SettingComponent[] {
  const { panelId, settingKey, definition, value, disabled, moduleName, category, isSystemPanel } = options;
  const isBoolean = definition.type === 'boolean';

  // Errors are shown via ephemeral messages, not inline
  const content = cutText(buildSettingText(options), options.textLimit ?? DISCORD_LIMITS.textDisplay);

  const nothingToPick = editPicksOptions(definition, isSystemPanel)
    && unlistableOptions(definition, isSystemPanel).length === settingOptions(definition).length;

  const section = new SectionBuilder()
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(content)
    )
    .setButtonAccessory(
      new ButtonBuilder()
        .setCustomId(buildCustomId(panelId, buttonAction(definition, isSystemPanel, value), settingKey, moduleName, category))
        .setLabel(isBoolean ? (value ? 'Disable' : 'Enable') : 'Edit')
        .setStyle(isBoolean ? (value ? ButtonStyle.Secondary : ButtonStyle.Primary) : ButtonStyle.Secondary)
        .setDisabled(disabled || nothingToPick)
    );

  return [section];
}
