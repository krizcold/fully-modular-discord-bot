/**
 * Settings Handlers
 *
 * Button, dropdown, and modal handlers for settings panels.
 * Extracted from settingsPanelFactory for better organization.
 */

import { randomInt } from 'crypto';
import { isDeepStrictEqual } from 'util';
import {
  AttachmentBuilder,
  type ModalBuilder,
  ModalSubmitInteraction,
  MessageFlags,
} from 'discord.js';
import type { PanelContext, PanelResponse } from '@bot/types/panelTypes';
import type { SettingsSchema, SettingDefinition, SettingValue, SingleValidationResult, HardLimitOverride } from '@bot/types/settingsTypes';
import { createV2Response } from '../panel/v2';
import { parsePageFromCustomId } from '../panel/paginationUtils';
import { validateAndSanitizeJson } from '../json';
import {
  buildEditModal,
  buildResetModal,
  buildUploadModal,
  buildErrorPanel,
  buildSelectEditModal,
  buildChannelEditModal,
  buildRoleEditModal,
  buildColorEditModal,
  buildSystemNumberEditModal,
  buildSystemStringEditModal,
  buildSystemMultiSelectEditModal,
  CUSTOM_COLOR,
  colorFields,
  quoted,
  valueFieldText,
} from './settingsBuilder';
import {
  loadModuleSettings,
  saveModuleSettings,
  resetAllModuleSettings,
  exportModuleSettings,
  loadHardLimits,
  saveHardLimit,
  getMergedHardLimits,
  loadGlobalModuleConfig,
  clampValueByHardLimit,
} from './settingsStorage';
import { OPENING_MARK_LENGTH, PICKER_TYPES, listedOptions } from './settingComponents';
import { DISCORD_LIMITS, cutText } from './settingsText';
import { getPremiumManager } from '../premiumManager';
import { logLostAnswer } from '../lostAnswer';
import { parseSettingValue, parseWholeNumber, validateSettingValue, validateValueWithEffectiveLimits, validateHardLimits, getEffectiveLimits } from './settingsValidation';

// Types duplicated here to avoid circular dependency with settingsPanelFactory
export interface SettingsPanelState {
  currentSection: string;
  currentPage: number;
  pendingChanges: Record<string, SettingValue>;
  /** What was saved for a setting when its unsaved change was made */
  bases?: Map<string, SettingBasis>;
  /** The pop-ups opened from this panel, by modal id */
  openings?: Map<string, PopUpOpening>;
}

/** The saved value of a setting, before a limit lowers it, and the hard limit in force. */
export interface SettingBasis {
  saved: SettingValue | undefined;
  limit: HardLimitOverride;
}

/** What one opening of a pop-up started from: its setting, the value in its fields, and what was saved then. */
export interface PopUpOpening {
  key: string;
  value: SettingValue | undefined;
  basis: SettingBasis;
}

const MAX_OPENINGS = 25;
const SETTING_POPUPS = new Set(['edit', 'sysedit', 'select', 'multiselect', 'channel', 'multichannel', 'role', 'multirole', 'color']);
/** Marks one opening of a pop-up, right after the action in its modal id */
const OPENING_MARK = new RegExp(`[0-9A-Z]{${OPENING_MARK_LENGTH}}$`);

const SYSTEM_CAP_FIELDS: Record<string, Array<{ id: string; key: keyof HardLimitOverride; label: string; integer: boolean }>> = {
  number: [
    { id: 'hard_min', key: 'min', label: 'Hard Limit Min', integer: false },
    { id: 'hard_max', key: 'max', label: 'Hard Limit Max', integer: false },
  ],
  string: [
    { id: 'hard_min_length', key: 'minLength', label: 'Hard Limit Min Length', integer: true },
    { id: 'hard_max_length', key: 'maxLength', label: 'Hard Limit Max Length', integer: true },
  ],
  multiSelect: [
    { id: 'hard_min_items', key: 'minItems', label: 'Hard Limit Min Items', integer: true },
    { id: 'hard_max_items', key: 'maxItems', label: 'Hard Limit Max Items', integer: true },
  ],
};
SYSTEM_CAP_FIELDS.multiChannel = SYSTEM_CAP_FIELDS.multiSelect;
SYSTEM_CAP_FIELDS.multiRole = SYSTEM_CAP_FIELDS.multiSelect;

export type RenderFunction = (state: SettingsPanelState) => PanelResponse;

/** The setting a custom id names: what stands between its action and the module name, underscores included. */
function settingKeyOf(ctx: HandlerContext, id: string): string {
  const rest = id.slice(id.indexOf('_') + 1);
  const suffix = `_${ctx.moduleName}_${ctx.category}`;
  if (rest.endsWith(suffix)) return rest.slice(0, -suffix.length);
  // A panel posted before the module changed its category
  const end = rest.lastIndexOf(`_${ctx.moduleName}_`);
  return end === -1 ? rest : rest.slice(0, end);
}

/** The value a setting's pop-up starts from: the unsaved change, or else the value in effect. */
function currentValueOf(ctx: HandlerContext, state: SettingsPanelState, key: string): SettingValue | undefined {
  return Object.prototype.hasOwnProperty.call(state.pendingChanges, key)
    ? state.pendingChanges[key]
    : loadModuleSettings(ctx.moduleName, ctx.context.guildId)?.values[key];
}

function basisOf(ctx: HandlerContext, key: string): SettingBasis {
  const { moduleName, context: { guildId } } = ctx;
  const settings = loadModuleSettings(moduleName, guildId);
  const clamped = settings?.clamped?.[key];
  return structuredClone({
    saved: clamped ? clamped.stored : settings?.values[key],
    limit: getMergedHardLimits(moduleName, guildId)[key] ?? {},
  });
}

function sameBasis(a: SettingBasis, b: SettingBasis): boolean {
  return isDeepStrictEqual(a.saved, b.saved) && sameHardLimits(a.limit, b.limit);
}

/**
 * Remembers what a pop-up shows, under a modal id of this opening. A mark that does not fit takes the place of the
 * category's end, which no submit needs; the panel leaves out a setting whose category is too short for that.
 */
function rememberOpening(ctx: HandlerContext, state: SettingsPanelState, modal: ModalBuilder, key: string, value: SettingValue | undefined): void {
  const prefix = `panel_${ctx.panelId}_modal_`;
  const plain = modal.data.custom_id!.slice(prefix.length);
  const actionEnd = plain.indexOf('_');
  const openings = (state.openings ??= new Map());
  let modalId: string;
  do {
    const mark = randomInt(36 ** OPENING_MARK_LENGTH).toString(36).toUpperCase().padStart(OPENING_MARK_LENGTH, '0');
    modalId = `${plain.slice(0, actionEnd)}${mark}${plain.slice(actionEnd)}`.slice(0, DISCORD_LIMITS.customId - prefix.length);
  } while (openings.has(modalId));
  modal.setCustomId(prefix + modalId);

  openings.set(modalId, { key, value: structuredClone(value), basis: basisOf(ctx, key) });
  if (openings.size > MAX_OPENINGS) openings.delete(openings.keys().next().value!);
  ctx.setState(state);
}

function record(state: SettingsPanelState, key: string, value: SettingValue, basis: SettingBasis): void {
  state.pendingChanges[key] = value;
  (state.bases ??= new Map()).set(key, basis);
}

function forget(state: SettingsPanelState, key: string): void {
  delete state.pendingChanges[key];
  state.bases?.delete(key);
}

function clearChanges(state: SettingsPanelState): void {
  state.pendingChanges = {};
  state.bases = undefined;
}

const NAME_LIMIT = 45;
const REPEATED_LIMIT = 700;

function quotedName(key: string, definition: SettingDefinition | undefined): string {
  return `"${cutText(definition?.label || key, NAME_LIMIT)}"`;
}

/** The operator's own entries, one line each, so that a refusal does not lose them. */
function repeated(entries: Array<[name: string, text: string]>): string {
  const share = Math.floor(REPEATED_LIMIT / entries.length);
  return entries.map(([name, text]) =>
    `\n${name}: ${text.length > share ? `${text.length} characters, too long to repeat here` : text || '(empty)'}`).join('');
}

function changeText(value: SettingValue, type: string): string {
  if (typeof value === 'boolean') return value ? 'Enabled' : 'Disabled';
  const mention = type === 'channel' || type === 'multiChannel' ? '#' : type === 'role' || type === 'multiRole' ? '@&' : '';
  const entries: unknown[] = Array.isArray(value) ? value : [value ?? ''];
  return entries.map(entry => (mention && entry !== '' ? `<${mention}${entry}>` : String(entry))).join(', ');
}

/** Takes out the unsaved changes of these settings that were made on a value or a limit no longer in force, and says so. */
function dropStale(ctx: HandlerContext, state: SettingsPanelState, keys: string[]): string | undefined {
  const stale = keys.filter(key => {
    if (!Object.prototype.hasOwnProperty.call(state.pendingChanges, key)) return false;
    const basis = state.bases?.get(key);
    return !basis || !sameBasis(basis, basisOf(ctx, key));
  });
  if (stale.length === 0) return undefined;
  const names = stale.map(key => quotedName(key, ctx.schema.settings[key]));
  const lost = stale.map((key, i): [string, string] => [names[i], changeText(state.pendingChanges[key], ctx.schema.settings[key]?.type)]);
  for (const key of stale) forget(state, key);
  ctx.setState(state);
  const one = stale.length === 1;
  return `Not saved: ${names.join(', ')}. The saved value or the limit changed after ${one ? 'this change was made, so it was' : 'these changes were made, so they were'} dropped. The panel shows what is saved now.\nThe dropped ${one ? 'change' : 'changes'}:${repeated(lost)}`;
}

/** Answers with a message beside the panel, which the web panel and the console show too. */
function withNotice(response: PanelResponse, message: string): PanelResponse {
  return { ...response, notification: { type: 'error', message: cutText(message, DISCORD_LIMITS.messageContent - 2) } };
}

/** Whether a submitted value field still holds what the pop-up showed. */
function leftAsShown(submitted: string, shownValue: SettingValue | undefined, type: string): boolean {
  const lines = (text: string) => text.replace(/\r\n?/g, '\n');
  const shown = valueFieldText(shownValue);
  if (lines(submitted) === lines(shown)) return true;
  const number = type === 'number' ? parseWholeNumber(submitted) : null;
  return number !== null && number === parseWholeNumber(shown);
}

/**
 * Parse hex color from various formats and normalize to 0xRRGGBB
 * Accepts: 0xFFFFFF, 0xFFF, FFFFFF, FFF, #FFFFFF, #FFF, $FFFFFF, $FFF
 */
function parseHexColor(input: string): string | null {
  // Remove common prefixes and normalize
  let hex = input.trim().toUpperCase();

  // Remove prefix if present
  if (hex.startsWith('0X')) {
    hex = hex.slice(2);
  } else if (hex.startsWith('#') || hex.startsWith('$')) {
    hex = hex.slice(1);
  }

  // Validate hex characters
  if (!/^[0-9A-F]+$/.test(hex)) {
    return null;
  }

  // Expand shorthand (FFF -> FFFFFF)
  if (hex.length === 3) {
    hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
  }

  // Must be exactly 6 characters after expansion
  if (hex.length !== 6) {
    return null;
  }

  return `0x${hex}`;
}

/**
 * Get modal field value from context (text input)
 */
function getModalFieldValue(context: PanelContext, fieldId: string): string {
  const interaction = context.interaction as ModalSubmitInteraction | null;
  if (!interaction || !('fields' in interaction)) return '';
  try {
    return interaction.fields.getTextInputValue(fieldId) || '';
  } catch {
    return '';
  }
}

/**
 * Get modal select values from context (string select menus)
 */
function getModalSelectValues(context: PanelContext, fieldId: string): string[] {
  const interaction = context.interaction as ModalSubmitInteraction | null;
  if (!interaction || !('fields' in interaction)) return [];
  try {
    const values = interaction.fields.getStringSelectValues(fieldId);
    return values ? [...values] : [];
  } catch {
    return [];
  }
}

/**
 * Get modal entity select values from context (channel/role select menus)
 */
function getModalEntityValues(context: PanelContext, fieldId: string): string[] | null {
  const interaction = context.interaction as ModalSubmitInteraction | null;
  if (!interaction || !('fields' in interaction)) return null;
  try {
    const field = interaction.fields.getField(fieldId);
    if (!field) return null;
    const values = (field as any).values;
    return Array.isArray(values) ? values : (values ? [values] : []);
  } catch {
    return null;
  }
}

const NUMBER_FOR_TEXT = 'a number must be sent as text, in quotes, or it can lose digits';

/** Whether the console sent this field as a JSON number, whose text can differ from what the operator typed. */
function sentAsNumber(context: PanelContext, fieldId: string): boolean {
  if (!context.withoutPopUp) return false;
  try {
    const field = (context.interaction as ModalSubmitInteraction).fields.getField(fieldId);
    return typeof (field as { value?: unknown } | null)?.value === 'number';
  } catch {
    return false;
  }
}

/** Whether a submit holds this field; only one sent without its pop-up can lack it. */
function wasSent(context: PanelContext, fieldId: string): boolean {
  return !context.sentFields || context.sentFields.includes(fieldId);
}

/** The fields a setting's pop-up has, by custom id. */
function popUpFields(action: string, definition: SettingDefinition): string[] {
  if (action === 'color') return ['color_preset', 'custom_hex'];
  if (action !== 'sysedit') return ['value'];
  const limits = (SYSTEM_CAP_FIELDS[definition.type] ?? []).map(field => field.id);
  return isList(definition.type) ? limits : ['value', ...limits];
}

/** The texts a refused pop-up was sent with, without those it showed already. */
function sentTexts(context: PanelContext, action: string, definition: SettingDefinition, opening: PopUpOpening | undefined): Array<[string, string]> {
  const sent: Array<[string, string]> = [];
  const add = (name: string, text: string, leftAlone: boolean) => {
    if (opening ? !leftAlone : text !== '') sent.push([name, text]);
  };
  if (action === 'edit' || (action === 'sysedit' && !isList(definition.type))) {
    const text = getModalFieldValue(context, 'value');
    add('Value', text, leftAsShown(text, opening?.value, definition.type) || (action === 'sysedit' && text === ''));
  }
  if (action === 'sysedit') {
    for (const field of SYSTEM_CAP_FIELDS[definition.type] ?? []) {
      const text = getModalFieldValue(context, field.id).trim();
      add(field.label, text, text === String(opening?.basis.limit[field.key] ?? ''));
    }
  }
  if (action === 'color') {
    const text = getModalFieldValue(context, 'custom_hex').trim();
    add('Custom hex', text, text.toUpperCase() === colorFields(opening?.value).customHex);
  }
  return sent;
}

const DISCORD_SELECT_MAX = DISCORD_LIMITS.selectOptions;

const isEntityList = (type: string) => type === 'multiRole' || type === 'multiChannel';
const isList = (type: string) => type === 'multiSelect' || isEntityList(type);

function sameEntityValue(a: SettingValue | undefined, b: SettingValue | undefined): boolean {
  const ids = (v: SettingValue | undefined) => (Array.isArray(v) ? v : (v === null || v === undefined || v === '' ? [] : [v])).map(String);
  const left = ids(a);
  const right = ids(b);
  return left.length === right.length && left.every(id => right.includes(id));
}

/** The saved text a hard limit shortened on read, when the editor would show only its start. */
function shortenedText(settings: ReturnType<typeof loadModuleSettings>, state: SettingsPanelState, key: string): string | undefined {
  const stored = settings?.clamped?.[key]?.stored;
  return typeof stored === 'string' && !Object.prototype.hasOwnProperty.call(state.pendingChanges, key) ? stored : undefined;
}

/** The stored guild entries of a list that the read-time clamp hid from the editor. */
function clampHiddenIds(settings: ReturnType<typeof loadModuleSettings>, key: string): string[] {
  const clamped = settings?.clamped?.[key];
  if (!clamped || settings?.sources[key] !== 'guild') return [];
  if (!Array.isArray(clamped.stored) || !Array.isArray(clamped.effective)) return [];
  const shown = clamped.effective.map(String);
  return clamped.stored.map(String).filter(id => !shown.includes(id));
}

/** The picks in a multiSelect value that its pop-up can list. */
function listedPicks(value: string[], definition: SettingDefinition): string[] {
  const listed = listedOptions(definition).map(option => option.value);
  return value.filter(pick => listed.includes(pick));
}

/** Validates an unsaved value; saved values a pop-up could not list refuse a pick only when they would take effect over the limit. */
function validateUnsaved(value: SettingValue, definition: SettingDefinition, limit: HardLimitOverride | undefined): SingleValidationResult {
  const whole = validateValueWithEffectiveLimits(value, definition, limit);
  if (whole.valid || definition.type !== 'multiSelect' || !Array.isArray(value)) return whole;
  const picks = listedPicks(value, definition);
  const own = validateValueWithEffectiveLimits(picks, definition, limit);
  if (!own.valid || validateValueWithEffectiveLimits(clampValueByHardLimit(value, definition.type, limit), definition, limit).valid) return own;
  const unlisted = value.filter(entry => !picks.includes(entry));
  return { valid: false, error: `${whole.error}, counting ${unlisted.length} saved value${unlisted.length === 1 ? '' : 's'} the pop-up cannot list: ${quoted(unlisted.join(', '))}. Change the list with Upload to remove ${unlisted.length === 1 ? 'it' : 'them'}.` };
}

export interface HandlerContext {
  context: PanelContext;
  moduleName: string;
  category: string;
  schema: SettingsSchema;
  defaultSection: string;
  panelId: string;
  getState: () => SettingsPanelState;
  setState: (state: SettingsPanelState) => void;
  render: RenderFunction;
}

function rangeText(limits: { min?: number; max?: number }): string {
  if (limits.min !== undefined && limits.max !== undefined) return ` (allowed ${limits.min} to ${limits.max})`;
  if (limits.min !== undefined) return ` (allowed ${limits.min} or more)`;
  if (limits.max !== undefined) return ` (allowed up to ${limits.max})`;
  return '';
}

function sameHardLimits(a: HardLimitOverride, b: HardLimitOverride): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)] as (keyof HardLimitOverride)[]);
  return [...keys].every(k => a[k] === b[k]);
}

/**
 * Send an ephemeral error message to the user
 * Following the pattern from jsonEditorSubpanel.ts
 */
async function sendEphemeralError(context: PanelContext, message: string): Promise<void> {
  const interaction = context.interaction as any;
  if (!interaction) return;

  try {
    // Defer the update first so the panel can be updated afterward
    if (!interaction.deferred && !interaction.replied) {
      try {
        await interaction.deferUpdate();
      } catch (error) {
        logLostAnswer(interaction, error);
        return;
      }
    }
    // Send error as ephemeral followUp
    await interaction.followUp({ content: cutText(`❌ ${message}`, DISCORD_LIMITS.messageContent), flags: MessageFlags.Ephemeral });
  } catch {
    // Ignore errors - ephemeral message is best-effort
  }
}

/**
 * Handle button interactions
 */
export async function handleSettingsButton(
  ctx: HandlerContext,
  buttonId: string
): Promise<PanelResponse | null> {
  const { context, moduleName, category, schema, panelId, getState, setState, render } = ctx;
  const state = getState();
  const action = buttonId.split('_')[0];

  switch (action) {
    case 'nav': {
      const navButtonPrefix = `nav_${moduleName}_${category}`;
      const newPage = parsePageFromCustomId(buttonId, navButtonPrefix);
      if (newPage !== null && newPage >= 0) {
        state.currentPage = newPage;
        setState(state);
      }
      return render(state);
    }

    case 'on':
    case 'off':
    // An on/off button posted before its id said which of the two it offers
    case 'toggle': {
      const settingKey = settingKeyOf(ctx, buttonId);
      if (!schema.settings[settingKey]) return createV2Response(buildErrorPanel(`Setting "${settingKey}" not found.`));
      if (!loadModuleSettings(moduleName, context.guildId)) return createV2Response(buildErrorPanel('Failed to load settings.'));
      const dropped = dropStale(ctx, state, [settingKey]);
      if (dropped) return withNotice(render(state), dropped);

      const enabled = Boolean(currentValueOf(ctx, state, settingKey));
      const wanted = action === 'toggle' ? !enabled : action === 'on';
      if (wanted === enabled) return render(state);
      record(state, settingKey, wanted, basisOf(ctx, settingKey));
      setState(state);
      return render(state);
    }

    case 'edit': {
      const settingKey = settingKeyOf(ctx, buttonId);
      const definition = schema.settings[settingKey];
      if (!definition) return createV2Response(buildErrorPanel(`Setting "${settingKey}" not found.`));
      const dropped = dropStale(ctx, state, [settingKey]);
      if (dropped) return withNotice(render(state), dropped);

      const settings = loadModuleSettings(moduleName, context.guildId);
      const currentValue = state.pendingChanges.hasOwnProperty(settingKey)
        ? state.pendingChanges[settingKey]
        : settings?.values[settingKey];

      let modal;
      switch (definition.type) {
        case 'select':
        case 'multiSelect':
          modal = buildSelectEditModal(panelId, settingKey, moduleName, category, definition, currentValue);
          break;
        case 'channel':
        case 'multiChannel':
        case 'role':
        case 'multiRole':
          if (Array.isArray(currentValue) && currentValue.length > DISCORD_SELECT_MAX) {
            return createV2Response(buildErrorPanel(`**${definition.label || settingKey}** holds more entries than Discord can edit (at most ${DISCORD_SELECT_MAX}). Change it with Upload.`));
          }
          modal = definition.type === 'channel' || definition.type === 'multiChannel'
            ? buildChannelEditModal(panelId, settingKey, moduleName, category, definition, currentValue)
            : buildRoleEditModal(panelId, settingKey, moduleName, category, definition, currentValue);
          break;
        case 'color':
          modal = buildColorEditModal(panelId, settingKey, moduleName, category, definition, currentValue);
          break;
        default: {
          const saved = settings?.sources[settingKey] === 'guild' ? shortenedText(settings, state, settingKey) : undefined;
          if (saved !== undefined) {
            return createV2Response(buildErrorPanel(`**${definition.label || settingKey}** is saved with ${saved.length} characters, more than its limit of ${String(currentValue).length}. An edit here would lose the rest. Change it with Upload.`));
          }
          if (String(currentValue ?? '').length > DISCORD_LIMITS.inputValue) {
            return createV2Response(buildErrorPanel(`**${definition.label || settingKey}** is longer than Discord can edit (at most ${DISCORD_LIMITS.inputValue} characters). Change it with Upload.`));
          }
          modal = buildEditModal(panelId, settingKey, moduleName, category, definition, currentValue);
        }
      }
      rememberOpening(ctx, state, modal, settingKey, currentValue);
      return { modal } as any;
    }

    // System panel edit with hard limit editing
    case 'sysedit': {
      const settingKey = settingKeyOf(ctx, buttonId);
      const definition = schema.settings[settingKey];
      if (!definition) return createV2Response(buildErrorPanel(`Setting "${settingKey}" not found.`));
      const dropped = dropStale(ctx, state, [settingKey]);
      if (dropped) return withNotice(render(state), dropped);

      const settings = loadModuleSettings(moduleName, null); // System uses global settings
      const currentValue = state.pendingChanges.hasOwnProperty(settingKey)
        ? state.pendingChanges[settingKey]
        : settings?.values[settingKey];
      const currentHardLimits = loadHardLimits(moduleName)[settingKey] || {};

      let modal;
      switch (definition.type) {
        case 'number':
          modal = buildSystemNumberEditModal(
            panelId, settingKey, moduleName, category,
            definition, currentValue, currentHardLimits, definition.validation
          );
          break;
        case 'string':
          modal = buildSystemStringEditModal(
            panelId, settingKey, moduleName, category,
            definition, currentValue, currentHardLimits, definition.validation,
            shortenedText(settings, state, settingKey) !== undefined
          );
          break;
        case 'multiSelect':
        case 'multiChannel':
        case 'multiRole':
          modal = buildSystemMultiSelectEditModal(
            panelId, settingKey, moduleName, category,
            definition, currentHardLimits, definition.validation
          );
          break;
        default:
          // Fall back to regular edit modal for other types
          modal = buildEditModal(panelId, settingKey, moduleName, category, definition, currentValue);
      }
      rememberOpening(ctx, state, modal, settingKey, currentValue);
      return { modal } as any;
    }

    case 'save': {
      const dropped = dropStale(ctx, state, Object.keys(state.pendingChanges));
      const answer = () => (dropped ? withNotice(render(state), dropped) : render(state));
      if (Object.keys(state.pendingChanges).length === 0) {
        return dropped ? answer() : withNotice(render(state), 'Nothing was saved: this panel holds no unsaved changes. Changes made before the bot restarted, or left for more than 30 minutes, are forgotten.');
      }

      // Validate all pending changes against effective limits (schema +
      // system-panel hard limits + tier-supplied hard limits). Without this
      // a guild user could save a value above the cap they see in the UI.
      const mergedLimits = getMergedHardLimits(moduleName, context.guildId);
      const stored = loadModuleSettings(moduleName, context.guildId);
      const updates: Record<string, SettingValue> = { ...state.pendingChanges };
      const errorMessages: string[] = [];
      for (const [key, value] of Object.entries(state.pendingChanges)) {
        const definition = schema.settings[key];
        if (definition && Array.isArray(value)) {
          const hidden = clampHiddenIds(stored, key).filter(id => !value.includes(id));
          // Emptying a multiSelect says nothing about the entries its pop-up cannot list
          const kept = isEntityList(definition.type)
            ? (value.length > 0 ? hidden : [])
            : listedPicks(value, definition).length > 0 ? hidden : hidden.filter(id => !listedPicks(hidden, definition).includes(id));
          if (kept.length > 0) updates[key] = [...value, ...kept];
        }
        if (definition) {
          const result = validateUnsaved(value, definition, mergedLimits[key]);
          if (!result.valid && result.error) {
            errorMessages.push(`**${definition.label || key}**: ${result.error}`);
          }
        }
      }

      if (errorMessages.length > 0) {
        // Send ephemeral error with all validation errors
        await sendEphemeralError(context, errorMessages.join('\n'));
        return answer();
      }

      if (Object.keys(updates).length > 0 && !saveModuleSettings(moduleName, updates, context.guildId)) {
        await sendEphemeralError(context, 'Save not applied: the settings could not be written now (the data is not ready or the database is unavailable); your changes are kept, try again shortly.');
        return answer();
      }

      clearChanges(state);
      setState(state);
      return answer();
    }

    case 'reset':
      return { modal: buildResetModal(panelId, moduleName, category, !context.guildId) } as any;

    case 'upload':
      return { modal: buildUploadModal(panelId, moduleName, category, schema.name) } as any;

    case 'download': {
      const exported = exportModuleSettings(moduleName, context.guildId);
      if (!exported) return createV2Response(buildErrorPanel('Failed to export settings.'));

      const interaction = context.interaction as any;
      if (!interaction) return createV2Response(buildErrorPanel('Cannot send download in this context.'));

      const filename = context.guildId
        ? `${moduleName}_settings_${context.guildId}.json`
        : `${moduleName}_settings_global.json`;

      const attachment = new AttachmentBuilder(
        Buffer.from(exported, 'utf-8'),
        { name: filename, description: `Settings export for ${moduleName}` }
      );

      if (!interaction.deferred && !interaction.replied) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      }
      await interaction.followUp({
        content: `📥 **Download:** \`${filename}\``,
        files: [attachment],
        flags: MessageFlags.Ephemeral,
      });
      return null;
    }

    case 'modon':
    case 'modoff':
    // A module button posted before its id said which of the two it offers
    case 'modtoggle': {
      // System Panel-only button for the module's `_moduleEnabled` flag in
      // Global config (the deployment baseline). Saves what the button offers
      // and re-renders so its label updates. Per-guild and tier
      // edits use other surfaces; this one is the host's quick on/off.
      try {
        const enabled = loadGlobalModuleConfig(moduleName).moduleEnabled;
        const wanted = action === 'modtoggle' ? !enabled : action === 'modon';
        if (wanted !== enabled) getPremiumManager().setGlobalModuleConfig(moduleName, { moduleEnabled: wanted });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to toggle module';
        await sendEphemeralError(context, msg);
      }
      return render(state);
    }

    default:
      return createV2Response(buildErrorPanel(`Unknown action: ${action}`));
  }
}

/**
 * Handle dropdown interactions
 */
export async function handleSettingsDropdown(
  ctx: HandlerContext,
  values: string[],
  dropdownId: string | undefined
): Promise<PanelResponse> {
  const { defaultSection, getState, setState, render } = ctx;
  const state = getState();

  if (!dropdownId) return createV2Response(buildErrorPanel('Missing dropdown ID'));

  const type = dropdownId.split('_')[0];
  if (type !== 'section') return createV2Response(buildErrorPanel(`Unknown menu: ${type}`));

  state.currentSection = values[0] || defaultSection;
  state.currentPage = 0;
  setState(state);
  return render(state);
}

/** Records what a pop-up of one setting was sent with, compared with what this opening of it showed; `refuse` tells the operator why a value was not taken. */
async function submitSetting(
  ctx: HandlerContext,
  state: SettingsPanelState,
  action: string,
  settingKey: string,
  definition: SettingDefinition,
  opening: PopUpOpening,
  refuse: (reason: string) => Promise<void>
): Promise<PanelResponse> {
  const { context, moduleName, setState, render } = ctx;
  const name = context.withoutPopUp ? quotedName(settingKey, definition) : `**${definition.label || settingKey}**`;

  switch (action) {
    case 'edit': {
      const rawValue = getModalFieldValue(context, 'value');
      const parsed = parseSettingValue(rawValue, definition.type);
      if (definition.type === 'boolean' && parsed === null) {
        await refuse(`${name}: ${rawValue === '' ? 'an empty text' : `"${rawValue}"`} is neither true nor false; the value was not changed.`);
        return render(state);
      }
      if (definition.type === 'string' && sentAsNumber(context, 'value')) {
        await refuse(`${name}: ${NUMBER_FOR_TEXT}; the value was not changed.`);
        return render(state);
      }
      if (leftAsShown(rawValue, opening.value, definition.type)) return render(state);
      // Validate against effective limits (schema + system + tier) so the cap
      // shown in the modal label is also enforced on submit.
      const mergedLimits = getMergedHardLimits(moduleName, context.guildId);
      if (definition.type === 'number' && rawValue.trim() !== '' && parsed === null) {
        await refuse(`${name}: "${rawValue.trim()}" is not a number${rangeText(getEffectiveLimits(definition, mergedLimits[settingKey]))}; the value was not changed.`);
        return render(state);
      }
      const result = validateValueWithEffectiveLimits(parsed, definition, mergedLimits[settingKey]);

      if (!result.valid && result.error) {
        await refuse(definition.type === 'number'
          ? `${name}: "${rawValue.trim()}" refused: ${result.error}${rangeText(getEffectiveLimits(definition, mergedLimits[settingKey]))}; the value was not changed.`
          : result.error);
      } else {
        record(state, settingKey, parsed, opening.basis);
      }
      setState(state);
      return render(state);
    }

    // System edit modal - handles value + hard limits
    case 'sysedit': {
      const capFields = SYSTEM_CAP_FIELDS[definition.type];
      if (!capFields) {
        setState(state);
        return render(state);
      }

      const errors: string[] = [];
      const notes: string[] = [];

      if (definition.type === 'number' || definition.type === 'string') {
        const rawValue = getModalFieldValue(context, 'value');
        if (definition.type === 'string' && sentAsNumber(context, 'value')) {
          errors.push(`Value: ${NUMBER_FOR_TEXT}; the value was not changed`);
        } else if (rawValue.trim() !== '' && !leftAsShown(rawValue, opening.value, definition.type)) {
          const parsed = definition.type === 'number' ? parseWholeNumber(rawValue) : rawValue;
          if (parsed === null) {
            errors.push(`Value: "${rawValue.trim()}" is not a number${rangeText(getEffectiveLimits(definition, loadHardLimits(moduleName)[settingKey]))}; the value was not changed`);
          } else {
            const result = validateSettingValue(parsed, definition);
            if (!result.valid && result.error) {
              errors.push(definition.type === 'number'
                ? `Value: "${rawValue.trim()}" refused: ${result.error}${rangeText(getEffectiveLimits(definition, loadHardLimits(moduleName)[settingKey]))}; the value was not changed`
                : `Value: ${result.error}; the value was not changed`);
            } else {
              record(state, settingKey, parsed, opening.basis);
            }
          }
        }
      }

      const savedLimits = opening.basis.limit;
      const unsavedBasis = state.bases?.get(settingKey);
      const newHardLimits: HardLimitOverride = {};
      let capsParsed = true;
      for (const field of capFields) {
        const raw = getModalFieldValue(context, field.id).trim();
        if (!wasSent(context, field.id) || raw === String(savedLimits[field.key] ?? '')) {
          if (savedLimits[field.key] !== undefined) newHardLimits[field.key] = savedLimits[field.key];
          continue;
        }
        if (raw === '') continue;
        const parsed = parseWholeNumber(raw);
        const whole = field.integer || definition.validation?.integer === true;
        if (parsed === null || (whole && !Number.isInteger(parsed))) {
          errors.push(`${field.label}: "${raw}" is not ${whole ? 'a whole number' : 'a number'}`);
          capsParsed = false;
        } else {
          newHardLimits[field.key] = parsed;
        }
      }

      if (!capsParsed) {
        notes.push('Hard limits were not changed.');
      } else {
        const hardLimitError = validateHardLimits(newHardLimits, definition.validation, definition.type);
        if (hardLimitError) {
          errors.push(hardLimitError);
          notes.push('Hard limits were not changed.');
        } else if (!sameHardLimits(newHardLimits, savedLimits)) {
          if (!saveHardLimit(moduleName, settingKey, newHardLimits)) {
            errors.push('Hard limits not saved: the settings could not be written now; try again shortly.');
          } else if (state.bases && unsavedBasis && sameBasis(unsavedBasis, opening.basis)) {
            state.bases.set(settingKey, basisOf(ctx, settingKey));
          }
        }
      }

      if (errors.length > 0) {
        await refuse([...errors, ...notes].join('\n'));
      }

      setState(state);
      return render(state);
    }

    // Select menus from modals
    case 'select':
    case 'multiselect': {
      const values = getModalSelectValues(context, 'value');
      const listed = listedOptions(definition).map(option => option.value);
      const shownValues: unknown[] = Array.isArray(opening.value) ? opening.value : [opening.value];
      const submitted = action === 'select' ? values.slice(0, 1) : values;
      if (sameEntityValue(submitted, listed.filter(value => shownValues.includes(value)))) return render(state);

      // The pop-up could not show these, so its submit says nothing about them
      const kept = shownValues.filter((value): value is string => typeof value === 'string' && !listed.includes(value));
      record(state, settingKey, action === 'select' ? (submitted[0] || null) : [...submitted, ...kept], opening.basis);
      setState(state);
      return render(state);
    }

    case 'channel':
    case 'multichannel':
    case 'role':
    case 'multirole': {
      // The console empties a pick with an empty text, which reads as no field
      const values = getModalEntityValues(context, 'value') ?? (context.sentFields?.includes('value') ? [] : null);
      if (values === null) return render(state);
      // A JSON number cannot hold a whole id
      if (values.some(id => typeof id !== 'string')) {
        await refuse(`${name}: an id must be sent as text, in quotes; the value was not changed.`);
        return render(state);
      }
      const isSingle = action === 'channel' || action === 'role';
      const submitted = isSingle ? (values[0] || null) : values;
      if (sameEntityValue(submitted, opening.value)) return render(state);
      if (sameEntityValue(submitted, loadModuleSettings(moduleName, context.guildId)?.values[settingKey])) {
        forget(state, settingKey);
      } else {
        record(state, settingKey, submitted, opening.basis);
      }
      setState(state);
      return render(state);
    }

    case 'color': {
      const shown = colorFields(opening.value);
      const customHex = getModalFieldValue(context, 'custom_hex').trim().toUpperCase();
      const presetValues = getModalSelectValues(context, 'color_preset');
      const presetHex = presetValues[0] || '';

      // Determine final hex value
      let finalHex: string | null = null;

      const presetPicked = presetHex !== '' && presetHex !== CUSTOM_COLOR;
      // The hex field opens filled with a custom color, so it takes priority over a picked preset only when it was changed
      if (customHex !== '' && (customHex !== shown.customHex || !presetPicked)) {
        if (customHex === shown.customHex) return render(state);
        const normalized = parseHexColor(customHex);
        if (!normalized) {
          await refuse('Invalid hex color format');
          return render(state);
        }
        finalHex = normalized;
      } else if (presetPicked) {
        if (presetHex === shown.preset) return render(state);
        // Use preset if selected and not the "Custom" placeholder
        finalHex = parseHexColor(presetHex);
        if (!finalHex) {
          await refuse('Invalid preset color; the value was not changed');
          return render(state);
        }
      } else {
        // "Custom" selected but no hex entered
        await refuse('Please enter a custom hex value');
        return render(state);
      }

      record(state, settingKey, finalHex, opening.basis);
      setState(state);
      return render(state);
    }

    default:
      return render(state);
  }
}

/**
 * Handle modal submissions
 */
export async function handleSettingsModal(
  ctx: HandlerContext,
  modalId: string
): Promise<PanelResponse> {
  const { context, moduleName, schema, getState, setState, render } = ctx;
  const state = getState();
  const action = modalId.split('_')[0].replace(OPENING_MARK, '');

  if (SETTING_POPUPS.has(action)) {
    const settingKey = state.openings?.get(modalId)?.key ?? settingKeyOf(ctx, modalId);
    const definition = schema.settings[settingKey];
    if (!definition) return createV2Response(buildErrorPanel(`Setting "${settingKey}" not found.`));

    const basis = basisOf(ctx, settingKey);
    if (context.withoutPopUp) {
      const own = PICKER_TYPES.includes(definition.type) ? definition.type.toLowerCase() : 'edit';
      if (action !== own && !(action === 'sysedit' && SYSTEM_CAP_FIELDS[definition.type])) {
        return withNotice(render(state), `Nothing was recorded: a ${definition.type} setting takes its value through ${own}${modalId.slice(modalId.indexOf('_'))}, not through ${action}. Its fields: ${popUpFields(own, definition).join(', ')}.`);
      }
      const known = popUpFields(action, definition);
      if (!known.some(id => wasSent(context, id))) {
        return withNotice(render(state), `Nothing was recorded: the submit holds no field of this pop-up. Its fields: ${known.join(', ')}.`);
      }
      const dropped = dropStale(ctx, state, [settingKey]);
      const reasons: string[] = [];
      const present = { key: settingKey, value: currentValueOf(ctx, state, settingKey), basis };
      const answer = await submitSetting(ctx, state, action, settingKey, definition, present, async reason => { reasons.push(reason); });
      if (dropped) reasons.push(dropped);
      return reasons.length > 0 ? withNotice(answer, reasons.join('\n')) : answer;
    }

    const opening = state.openings?.get(modalId);
    if (!opening || !sameBasis(opening.basis, basis)) {
      const name = quotedName(settingKey, definition);
      const why = opening
        ? `The saved value or the limit of ${name} changed after this pop-up was opened.`
        : `The panel does not know what this pop-up showed for ${name}. It may have been opened long ago, before the bot restarted or by someone else.`;
      const sent = sentTexts(context, action, definition, opening);
      const notice = `${why} Nothing was recorded; open it again.${sent.length > 0 ? `\nYou sent:${repeated(sent)}` : ''}`;
      const dropped = dropStale(ctx, state, [settingKey]);
      return withNotice(render(state), dropped ? `${notice}\n${dropped}` : notice);
    }
    return submitSetting(ctx, state, action, settingKey, definition, opening, reason => sendEphemeralError(context, reason));
  }

  switch (action) {
    case 'reset': {
      const confirmText = getModalFieldValue(context, 'confirm_text');
      if (confirmText.toUpperCase() !== 'RESET') {
        await sendEphemeralError(context, 'Reset cancelled. Type RESET to confirm.');
        return render(state);
      }
      const reset = context.guildId
        ? resetAllModuleSettings(moduleName, context.guildId)
        : getPremiumManager().setGlobalModuleConfig(moduleName, { values: {} });
      if (!reset) {
        await sendEphemeralError(context, 'Reset not applied: the settings could not be deleted now (the data is not ready or the database is unavailable); nothing was changed, try again shortly.');
        return render(state);
      }
      clearChanges(state);
      setState(state);
      return render(state);
    }

    case 'upload': {
      const interaction = context.interaction as ModalSubmitInteraction;
      const modalFields = interaction.fields as any;
      const uploadedFiles = modalFields.getUploadedFiles?.('json_file');

      if (!uploadedFiles || uploadedFiles.size === 0) {
        return createV2Response(buildErrorPanel('No file uploaded. Please select a JSON file.'));
      }

      const attachment = uploadedFiles.first();
      if (!attachment?.url) {
        return createV2Response(buildErrorPanel('Could not access uploaded file.'));
      }

      try {
        const response = await fetch(attachment.url);
        if (!response.ok) return createV2Response(buildErrorPanel('Failed to download the uploaded file.'));

        const jsonText = await response.text();
        const result = validateAndSanitizeJson<Record<string, any>>(jsonText, { requiredType: 'object' });
        if (!result.valid) {
          return createV2Response(buildErrorPanel(result.error));
        }
        const parsedSettings = result.data;

        // Validate each imported value against effective limits so a JSON
        // upload cannot bypass the caps the user sees in the panel UI.
        for (const [key, value] of Object.entries(parsedSettings)) {
          const definition = schema.settings[key];
          if (definition && isEntityList(definition.type) && Array.isArray(value) && value.length > DISCORD_SELECT_MAX) {
            return createV2Response(buildErrorPanel(`Upload refused: **${definition.label || key}** lists ${value.length} entries; Discord allows at most ${DISCORD_SELECT_MAX}. Nothing was changed.`));
          }
        }

        const mergedLimits = getMergedHardLimits(moduleName, context.guildId);
        const accepted: Record<string, any> = {};
        const notRestored: string[] = [];
        for (const [key, value] of Object.entries(parsedSettings)) {
          const definition = schema.settings[key];
          if (definition && validateValueWithEffectiveLimits(value, definition, mergedLimits[key]).valid) accepted[key] = value;
          else notRestored.push(key);
        }
        if (Object.keys(accepted).length > 0 && !saveModuleSettings(moduleName, accepted, context.guildId)) {
          return createV2Response(buildErrorPanel('Upload failed: the settings could not be written now (the data is not ready or the database is unavailable); nothing was changed, try again shortly.'));
        }

        if (Object.keys(parsedSettings).length === 0) {
          await sendEphemeralError(context, 'Upload not applied: the file holds no settings; nothing was changed.');
          return render(state);
        }
        if (Object.keys(accepted).length === 0) {
          await sendEphemeralError(context, `Upload not applied: none of the keys could be restored (no matching setting, or the value is invalid): ${notRestored.join(', ')}; nothing was changed.`);
          return render(state);
        }
        if (notRestored.length > 0) {
          await sendEphemeralError(context, `Upload applied, but these keys were not restored (no matching setting, or the value is invalid): ${notRestored.join(', ')}`);
        }
        clearChanges(state);
        setState(state);
        return render(state);
      } catch (error) {
        console.error('[SettingsPanel] Upload error:', error);
        return createV2Response(buildErrorPanel(`Upload failed: ${error instanceof Error ? error.message : 'Unknown error'}`));
      }
    }

    default:
      return createV2Response(buildErrorPanel(`Unknown modal action: ${action}`));
  }
}
