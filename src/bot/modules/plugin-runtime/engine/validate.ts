import {
  Block, ButtonDef, CollectionDef, FlowDef, FlowInputDef, InputSource, PageDef, TriggerCommon, CommandOptionDef, EmbedDef, EmbedFieldDef, FormFieldDef, ListChoices, MenuChoiceDef, MenuDef, MessagePart, MessageParts, RowDef, PanelAccess, PanelButtonDef, PanelDef, PanelListDef, PanelPageDef, PanelPermission, PluginDef, PluginSettingDef, PLUGIN_FORMAT_VERSION, RecordMatch, Trigger, TriggerAccess, ValidationIssue, VariableDef,
} from './types';
import { ROLE_SETTINGS, SETTING_ID, SETTING_TYPES, settingsUsed } from './settings';
import { PANEL_BLOCKS } from './executor';
import { upgradeLegacyPanel } from './panelUpgrade';
import { panelButtonRoom, panelKey } from './panels';

/** The longest value a button carries, as CARRIED_VALUE allows. */
const CARRIED_VALUE_MAX = 25;
import { LIMITS } from './limits';
import { MOD_TOOLS_NAME } from '@internal/utils/modTools';
import { CARRIED_VALUE, checkInputs, INPUT_SOURCES, INPUT_TYPES, triggerGives, triggerTokensUsed } from './flows';
import { countComponents, embedChars, isModern, looksLikeMessageRef, messageButtons, messageMenus, messageRows, partsText } from './message';
import { MATH_OPS, ONE_NUMBER_OPS, readNumber, TEXT_SEPARATORS } from './math';
import { readDuration, readTime, TIME_OPS } from './time';
import { EVENT_TRIGGERS, TIME_TRIGGERS, UNATTENDED_TRIGGERS } from './executor';
import { choiceCap, CHOICE_KINDS, MENTION_KINDS } from './forms';

const PLUGIN_ID = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const LOCAL_ID = /^[A-Za-z0-9_-]{1,40}$/;
const COMMAND_NAME = /^[a-z0-9_-]{1,32}$/;
const CONTEXT_MENU_NAME = /^[-_'\p{L}\p{N} ]{1,32}$/u;
const CONTEXT_TARGETS = ['message', 'user'];
const MEMBER_CHANGES = ['roleAdded', 'roleRemoved', 'nickname'];
const EMOJI_MAX = 64;
const BUTTON_ID = /^[a-z0-9-]{1,32}$/;
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/;
const HEX_COLOR = /^#?[0-9a-fA-F]{6}$/;
/** A colour, or a colour setting each server picks. */
const COLOR_VALUE = /^(?:#?[0-9a-fA-F]{6}|\{setting\.[a-z0-9-]{1,16}\})$/;

const OPTION_TYPES = ['string', 'integer', 'number', 'boolean', 'user', 'channel', 'role'];
const MATCH_MODES = ['contains', 'equals', 'startsWith', 'regex'];
const SCOPES = ['guild', 'user', 'global'];
const BUTTON_STYLES = ['primary', 'secondary', 'success', 'danger', 'link'];
const CONDITION_OPS = ['equals', 'notEquals', 'contains', 'startsWith', 'greaterThan', 'lessThan', 'isEmpty', 'isNotEmpty', 'hasRole'];
const SET_OPS = ['set', 'add', 'subtract'];
const SEPARATORS = Object.keys(TEXT_SEPARATORS);
const FIELD_STYLES = ['short', 'paragraph'];
const FIELD_KINDS = ['text', 'choice', 'radio', 'checkboxes', 'tick', 'user', 'role', 'channel'];
const FIELD_CHECKS = ['number', 'whole', 'duration', 'link'];
const RECORD_FIELD_TYPES = ['text', 'number', 'user', 'time'];
const RECORD_MATCH_OPS = ['equals', 'notEquals', 'contains', 'startsWith', 'greaterThan', 'lessThan', 'isEmpty', 'isNotEmpty'];
const RECORD_SORTS = ['newest', 'oldest', 'highest', 'lowest', 'random'];
const COLLECTION_NAME = /^[a-z0-9_-]{1,32}$/;
/** {record.id}, {record.by}, {record.number} and {record.rank} are always there, so no field may take those names. */
const RESERVED_FIELDS = ['id', 'by', 'number', 'rank'];
const PANEL_PART_ID = /^[a-z0-9](?:[a-z0-9-]{0,14}[a-z0-9])?$/;
const PANEL_BUTTON_STYLES = ['primary', 'secondary', 'success', 'danger'];
const PANEL_ACTIONS = ['page', 'back', 'removeRecord'];
/** Trigger types whose interaction can still open a form. */
const FORM_OPENERS = ['slashCommand', 'contextMenu', 'button', 'menu', 'panelButton'];
/** Trigger types whose interaction can be answered with a panel. */
const PANEL_OPENERS = ['slashCommand', 'contextMenu', 'button', 'menu'];
const PANEL_TRIGGERS = ['panelOpened', 'panelButton'];
const NOTIFY_KINDS = ['success', 'info', 'warning', 'error'];
const LIST_VIEWS = ['detailed', 'compact', 'both'];
const PANEL_PERMISSIONS: PanelPermission[] = ['none', 'manageGuild', 'administrator', 'manageRoles', 'manageMessages', 'manageChannels', 'moderateMembers'];
const SNOWFLAKE = /^\d{17,20}$/;
/** Fields every record has besides its own, for filters. */
const RECORD_KEYS = ['id', 'by'];

export interface ValidationResult {
  ok: boolean;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  /** The input with strings trimmed and defaults filled; present even when not ok, for the editor. */
  plugin: PluginDef;
}

type Bag = { errors: ValidationIssue[]; warnings: ValidationIssue[] };

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const optStr = (v: unknown): string | undefined => {
  const s = str(v);
  return s === '' ? undefined : s;
};

function need(bag: Bag, cond: boolean, path: string, message: string): void {
  if (!cond) bag.errors.push({ path, message });
}

function maxLen(bag: Bag, value: string | undefined, max: number, path: string, label: string): void {
  if (value !== undefined && value.length > max) bag.errors.push({ path, message: `${label} is longer than ${max} characters` });
}

function urlField(bag: Bag, value: string | undefined, path: string, label: string): void {
  if (value !== undefined && !value.includes('{')) need(bag, /^https:\/\//.test(value), path, `${label} must start with https://`);
}

function normEmbed(raw: unknown, bag: Bag, path: string): EmbedDef | undefined {
  if (!isObj(raw)) return undefined;
  const rawFields = Array.isArray(raw.fields) ? raw.fields : [];
  need(bag, rawFields.length <= LIMITS.embedFieldsMax, `${path}.fields`, `At most ${LIMITS.embedFieldsMax} fields in an embed`);
  const fields: EmbedFieldDef[] = rawFields.slice(0, LIMITS.embedFieldsMax).map((f: any, i: number) => {
    const p = `${path}.fields[${i}]`;
    const field: EmbedFieldDef = { name: str(f?.name), value: str(f?.value), inline: f?.inline === true };
    need(bag, field.name.length > 0, `${p}.name`, 'Give the field a name');
    need(bag, field.value.length > 0, `${p}.value`, 'Give the field some text');
    maxLen(bag, field.name, LIMITS.embedFieldNameMax, `${p}.name`, 'Field name');
    maxLen(bag, field.value, LIMITS.embedFieldValueMax, `${p}.value`, 'Field text');
    return field;
  });
  const embed: EmbedDef = {
    title: optStr(raw.title),
    url: optStr(raw.url),
    description: optStr(raw.description),
    color: optStr(raw.color),
    author: optStr(raw.author),
    authorIconUrl: optStr(raw.authorIconUrl),
    authorUrl: optStr(raw.authorUrl),
    thumbnailUrl: optStr(raw.thumbnailUrl),
    imageUrl: optStr(raw.imageUrl),
    footer: optStr(raw.footer),
    footerIconUrl: optStr(raw.footerIconUrl),
    timestamp: raw.timestamp === true ? true : undefined,
    fields: fields.length ? fields : undefined,
  };
  for (const k of Object.keys(embed) as Array<keyof EmbedDef>) if (embed[k] === undefined) delete embed[k];
  maxLen(bag, embed.title, LIMITS.embedTitleMax, `${path}.title`, 'Embed title');
  maxLen(bag, embed.description, LIMITS.embedDescriptionMax, `${path}.description`, 'Embed description');
  maxLen(bag, embed.footer, LIMITS.embedFooterMax, `${path}.footer`, 'Embed footer');
  maxLen(bag, embed.author, LIMITS.embedAuthorMax, `${path}.author`, 'Embed author');
  if (embed.color !== undefined) need(bag, COLOR_VALUE.test(embed.color), `${path}.color`, 'Embed color must be a hex color like #5865F2, or a colour setting');
  urlField(bag, embed.url, `${path}.url`, 'The title link');
  urlField(bag, embed.authorIconUrl, `${path}.authorIconUrl`, 'The author picture link');
  urlField(bag, embed.authorUrl, `${path}.authorUrl`, 'The author link');
  urlField(bag, embed.thumbnailUrl, `${path}.thumbnailUrl`, 'The small picture link');
  urlField(bag, embed.imageUrl, `${path}.imageUrl`, 'Image URL');
  urlField(bag, embed.footerIconUrl, `${path}.footerIconUrl`, 'The footer picture link');
  if (!embed.title && !embed.description && !embed.imageUrl && !embed.thumbnailUrl && !embed.author && !embed.fields) return undefined;
  return embed;
}

function normButtons(raw: unknown, bag: Bag, path: string): ButtonDef[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  need(bag, raw.length <= LIMITS.buttonsMax, path, `At most ${LIMITS.buttonsMax} buttons in a row`);
  return raw.slice(0, LIMITS.buttonsMax).map((b, i) => {
    const p = `${path}[${i}]`;
    const button: ButtonDef = {
      label: str(b?.label),
      style: BUTTON_STYLES.includes(b?.style) ? b.style : 'primary',
    };
    need(bag, button.label.length > 0 && button.label.length <= 80, `${p}.label`, 'Button label must be 1 to 80 characters');
    const emoji = optStr(b?.emoji)?.trim();
    if (emoji) {
      maxLen(bag, emoji, LIMITS.emojiMax, `${p}.emoji`, 'An emoji');
      button.emoji = emoji;
    }
    if (button.style === 'link') {
      button.url = str(b?.url);
      need(bag, /^https:\/\//.test(button.url), `${p}.url`, 'A link button needs a URL starting with https://');
    } else {
      button.buttonId = str(b?.buttonId);
      need(bag, BUTTON_ID.test(button.buttonId), `${p}.buttonId`, 'Button id must be 1 to 32 lowercase letters, digits or dashes');
      const value = optStr(b?.value);
      if (value) {
        button.value = value;
        maxLen(bag, value, 100, `${p}.value`, 'A carried value');
        if (!value.includes('{')) need(bag, CARRIED_VALUE.test(value), `${p}.value`, 'A carried value must be 1 to 25 letters, digits or dashes');
      }
    }
    return button;
  });
}

/** Choices, one per record of a saved list; the list itself is checked with the plugin's lists. */
function normListChoices(raw: unknown, bag: Bag, path: string, cap: number): ListChoices | undefined {
  if (!isObj(raw)) return undefined;
  const collection = str(raw.collection);
  need(bag, COLLECTION_NAME.test(collection), `${path}.collection`, 'Pick the saved list the choices come from');
  const label = str(raw.label);
  need(bag, label.length > 0, `${path}.label`, 'Say what each record shows, such as {record.name}');
  maxLen(bag, label, LIMITS.menuTextMax, `${path}.label`, 'What each record shows');
  const out: ListChoices = { collection, label, match: normMatch(raw.match, bag, `${path}.match`), sort: RECORD_SORTS.includes(raw.sort) ? raw.sort : 'newest' };
  const sortBy = optStr(raw.sortBy);
  if (sortBy) out.sortBy = sortBy;
  const value = optStr(raw.value);
  if (value) {
    maxLen(bag, value, LIMITS.menuTextMax, `${path}.value`, 'What a pick gives');
    out.value = value;
  }
  const description = optStr(raw.description);
  if (description) {
    maxLen(bag, description, LIMITS.menuTextMax, `${path}.description`, 'The line under each choice');
    out.description = description;
  }
  if (raw.limit !== undefined && raw.limit !== '' && raw.limit !== null) {
    const limit = Number(raw.limit);
    need(bag, Number.isInteger(limit) && limit >= 1 && limit <= cap, `${path}.limit`, `Show 1 to ${cap} records here`);
    if (Number.isInteger(limit)) out.limit = Math.max(1, Math.min(limit, cap));
  }
  return out;
}

function normChoices(raw: unknown, bag: Bag, path: string, cap: number, what: string): MenuChoiceDef[] {
  const rawChoices = Array.isArray(raw) ? raw : [];
  need(bag, rawChoices.length <= cap, path, `At most ${cap} choices in ${what}`);
  const choices = rawChoices.slice(0, cap).map((c: any, i: number) => {
    const p = `${path}[${i}]`;
    const label = str(c?.label);
    const value = str(c?.value) || label;
    const description = optStr(c?.description);
    need(bag, label.length > 0, `${p}.label`, 'Each choice needs a label');
    maxLen(bag, label, LIMITS.menuTextMax, `${p}.label`, 'Choice label');
    maxLen(bag, value, LIMITS.menuTextMax, `${p}.value`, 'Choice value');
    maxLen(bag, description, LIMITS.menuTextMax, `${p}.description`, 'Choice description');
    const emoji = optStr(c?.emoji)?.trim();
    if (emoji) maxLen(bag, emoji, LIMITS.emojiMax, `${p}.emoji`, 'An emoji');
    return emoji ? { label, value, description, emoji } : { label, value, description };
  });
  const values = choices.map((c: { value: string }) => c.value);
  need(bag, new Set(values).size === values.length, path, 'Two choices share a value');
  return choices;
}

function normMenu(raw: unknown, bag: Bag, path: string): MenuDef | undefined {
  if (!isObj(raw)) return undefined;
  const menuId = str(raw.menuId);
  need(bag, BUTTON_ID.test(menuId), `${path}.menuId`, 'Menu name must be 1 to 32 lowercase letters, digits or dashes');
  const placeholder = optStr(raw.placeholder);
  maxLen(bag, placeholder, LIMITS.menuPlaceholderMax, `${path}.placeholder`, 'Menu placeholder');
  const fromList = normListChoices(raw.fromList, bag, `${path}.fromList`, LIMITS.menuChoicesMax);
  const rawChoices = Array.isArray(raw.choices) ? raw.choices : [];
  need(bag, rawChoices.length > 0 || !!fromList, `${path}.choices`, 'A menu needs at least one choice');
  need(bag, rawChoices.length <= LIMITS.menuChoicesMax, `${path}.choices`, `At most ${LIMITS.menuChoicesMax} choices in a menu`);
  const choices = rawChoices.slice(0, LIMITS.menuChoicesMax).map((c: any, i: number) => {
    const p = `${path}.choices[${i}]`;
    const label = str(c?.label);
    const value = str(c?.value) || label;
    const description = optStr(c?.description);
    need(bag, label.length > 0, `${p}.label`, 'Each choice needs a label');
    maxLen(bag, label, LIMITS.menuTextMax, `${p}.label`, 'Choice label');
    maxLen(bag, value, LIMITS.menuTextMax, `${p}.value`, 'Choice value');
    maxLen(bag, description, LIMITS.menuTextMax, `${p}.description`, 'Choice description');
    const emoji = optStr(c?.emoji)?.trim();
    if (emoji) maxLen(bag, emoji, LIMITS.emojiMax, `${p}.emoji`, 'An emoji');
    return emoji ? { label, value, description, emoji } : { label, value, description };
  });
  const values = choices.map((c: { value: string }) => c.value);
  need(bag, new Set(values).size === values.length, `${path}.choices`, 'Two menu choices share a value');
  const pick = Number(raw.maxPick);
  const most = fromList ? LIMITS.menuChoicesMax : Math.max(1, choices.length);
  const maxPick = Number.isInteger(pick) && pick >= 1 ? Math.min(pick, most) : 1;
  return fromList ? { menuId, placeholder, choices, fromList, maxPick } : { menuId, placeholder, choices, maxPick };
}

function normRow(raw: unknown, bag: Bag, path: string): RowDef | undefined {
  if (!isObj(raw)) return undefined;
  if (isObj(raw.menu)) {
    const menu = normMenu(raw.menu, bag, `${path}.menu`);
    return menu ? { menu } : undefined;
  }
  if (isObj(raw.listButtons)) {
    const src = normListChoices(raw.listButtons, bag, `${path}.listButtons`, LIMITS.buttonsMax);
    if (!src) return undefined;
    const buttonId = str(raw.listButtons.buttonId);
    need(bag, BUTTON_ID.test(buttonId), `${path}.listButtons.buttonId`, 'Pick the button trigger the buttons start');
    const style = PANEL_BUTTON_STYLES.includes(raw.listButtons.style) ? raw.listButtons.style : 'primary';
    if (src.value && !src.value.includes('{')) {
      need(bag, CARRIED_VALUE.test(src.value), `${path}.listButtons.value`, 'A carried value must be 1 to 25 letters, digits or dashes');
    }
    return { listButtons: { ...src, buttonId, style } };
  }
  const buttons = normButtons(raw.buttons, bag, `${path}.buttons`);
  return buttons ? { buttons } : undefined;
}

const PART_TYPES = ['text', 'separator', 'gallery', 'section', 'row', 'container'];

function normPart(raw: unknown, bag: Bag, path: string, inBox: boolean): MessagePart | null {
  if (!isObj(raw) || !PART_TYPES.includes(raw.type)) {
    bag.errors.push({ path, message: 'Unknown part of the message' });
    return null;
  }
  switch (raw.type) {
    case 'text': {
      const content = str(raw.content);
      need(bag, content.length > 0, `${path}.content`, 'This text is empty');
      return { type: 'text', content };
    }
    case 'separator':
      return { type: 'separator', divider: raw.divider !== false, large: raw.large === true };
    case 'gallery': {
      const rawImages = Array.isArray(raw.images) ? raw.images : [];
      need(bag, rawImages.length > 0, `${path}.images`, 'Add at least one picture');
      need(bag, rawImages.length <= LIMITS.galleryImagesMax, `${path}.images`, `At most ${LIMITS.galleryImagesMax} pictures in a gallery`);
      const images = rawImages.slice(0, LIMITS.galleryImagesMax).map((im: any, i: number) => {
        const url = str(im?.url);
        need(bag, url.length > 0, `${path}.images[${i}].url`, 'Give the picture a link');
        urlField(bag, url || undefined, `${path}.images[${i}].url`, 'A picture link');
        const description = optStr(im?.description);
        return description ? { url, description } : { url };
      });
      return { type: 'gallery', images };
    }
    case 'section': {
      const content = str(raw.content);
      need(bag, content.length > 0, `${path}.content`, 'This text is empty');
      const part: MessagePart = { type: 'section', content };
      if (isObj(raw.button)) {
        const [button] = normButtons([raw.button], bag, `${path}.button`) ?? [];
        if (button) part.button = button;
      } else if (optStr(raw.thumbnailUrl)) {
        part.thumbnailUrl = str(raw.thumbnailUrl);
        urlField(bag, part.thumbnailUrl, `${path}.thumbnailUrl`, 'The small picture link');
      }
      return part;
    }
    case 'row': {
      const row = normRow(raw, bag, path);
      if (!row) bag.errors.push({ path, message: 'This row has no buttons or menu' });
      return row ? { type: 'row', ...row } : null;
    }
    case 'container': {
      if (inBox) {
        bag.errors.push({ path, message: 'A box cannot hold another box' });
        return null;
      }
      const parts = normParts(raw.parts, bag, `${path}.parts`, true);
      need(bag, parts.length > 0, `${path}.parts`, 'This box is empty');
      const color = optStr(raw.color);
      if (color !== undefined) need(bag, COLOR_VALUE.test(color), `${path}.color`, 'The side color must be a hex color like #5865F2, or a colour setting');
      return { type: 'container', ...(color ? { color } : {}), spoiler: raw.spoiler === true, parts };
    }
  }
  return null;
}

function normParts(raw: unknown, bag: Bag, path: string, inBox = false): MessagePart[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((p, i) => normPart(p, bag, `${path}[${i}]`, inBox)).filter((p): p is MessagePart => p !== null);
}

function checkButtonIds(m: MessageParts, bag: Bag, path: string): void {
  const seen = new Set<string>();
  for (const b of messageButtons(m)) {
    if (!b.buttonId) continue;
    const key = `${b.buttonId}|${b.value ?? ''}`;
    if (seen.has(key) && !(b.value ?? '').includes('{')) {
      bag.errors.push({ path, message: `Two "${b.buttonId}" buttons in this message carry the same value; Discord needs each button to differ, so give one another value` });
    }
    seen.add(key);
  }
}

const NOTIFY = ['mentioned', 'none', 'chosen'];

function normNotify(raw: Record<string, any>, bag: Bag, path: string): Pick<MessageParts, 'notify' | 'notifyWho'> {
  if (!NOTIFY.includes(raw.notify) || raw.notify === 'mentioned') return {};
  if (raw.notify === 'none') return { notify: 'none' };
  const who = str(raw.notifyWho);
  maxLen(bag, who, LIMITS.textMax, `${path}.notifyWho`, 'Who to notify');
  if (!who) bag.warnings.push({ path: `${path}.notifyWho`, message: 'No one is listed to notify, so no one is; list members or roles, or pick No one' });
  return { notify: 'chosen', notifyWho: who };
}

function normMessageParts(raw: Record<string, any>, bag: Bag, path: string): MessageParts {
  return { ...normMessageBody(raw, bag, path), ...normNotify(raw, bag, path) };
}

function normMessageBody(raw: Record<string, any>, bag: Bag, path: string): MessageParts {
  if (raw.layout === 'modern') {
    const parts = normParts(raw.parts, bag, `${path}.parts`);
    need(bag, parts.length > 0, path, 'The message is empty; add some text or a picture');
    const used = countComponents(parts);
    need(bag, used <= LIMITS.componentsMax, `${path}.parts`, `This message uses ${used} pieces; Discord allows ${LIMITS.componentsMax}`);
    const chars = partsText(parts);
    need(bag, chars <= LIMITS.partsTextMax, `${path}.parts`, `This message has ${chars} characters of text; Discord allows ${LIMITS.partsTextMax}`);
    const out: MessageParts = { layout: 'modern', parts };
    checkButtonIds(out, bag, path);
    return out;
  }
  const content = optStr(raw.content);
  maxLen(bag, content, LIMITS.textMax, `${path}.content`, 'Message text');
  const rawEmbeds: unknown[] = Array.isArray(raw.embeds) ? raw.embeds : raw.embed ? [raw.embed] : [];
  const embedsAt = Array.isArray(raw.embeds) ? `${path}.embeds` : `${path}.embed`;
  need(bag, rawEmbeds.length <= LIMITS.embedsMax, embedsAt, `At most ${LIMITS.embedsMax} embeds in a message`);
  const embeds = rawEmbeds.slice(0, LIMITS.embedsMax)
    .map((e, i) => normEmbed(e, bag, Array.isArray(raw.embeds) ? `${embedsAt}[${i}]` : embedsAt))
    .filter((e): e is EmbedDef => !!e);
  const chars = embedChars(embeds);
  need(bag, chars <= LIMITS.embedTotalMax, embedsAt, `The embeds hold ${chars} characters; Discord allows ${LIMITS.embedTotalMax} across a message`);
  let rows: RowDef[];
  if (Array.isArray(raw.rows)) {
    need(bag, raw.rows.length <= LIMITS.rowsMax, `${path}.rows`, `At most ${LIMITS.rowsMax} rows under a message`);
    rows = raw.rows.slice(0, LIMITS.rowsMax).map((r: unknown, i: number) => normRow(r, bag, `${path}.rows[${i}]`)).filter((r: RowDef | undefined): r is RowDef => !!r);
  } else {
    rows = [];
    const buttons = normButtons(raw.buttons, bag, `${path}.buttons`);
    if (buttons) rows.push({ buttons });
    const menu = normMenu(raw.menu, bag, `${path}.menu`);
    if (menu) rows.push({ menu });
  }
  need(bag, !!content || embeds.length > 0, path, 'A message needs text or an embed');
  const out: MessageParts = { content };
  if (embeds.length) out.embeds = embeds;
  if (rows.length) out.rows = rows;
  checkButtonIds(out, bag, path);
  return out;
}

function normFormPicks(f: Record<string, any>, field: FormFieldDef, bag: Bag, path: string, most: number): void {
  const num = (v: unknown) => (v === undefined || v === '' || v === null ? undefined : Number(v));
  const minPick = num(f.minPick);
  const maxPick = num(f.maxPick);
  if (maxPick !== undefined) {
    need(bag, Number.isInteger(maxPick) && maxPick >= 1 && maxPick <= most, `${path}.maxPick`, `Up to 1 to ${most} picks`);
    if (Number.isInteger(maxPick)) field.maxPick = Math.max(1, Math.min(maxPick, most));
  }
  if (minPick !== undefined) {
    need(bag, Number.isInteger(minPick) && minPick >= 0 && minPick <= most, `${path}.minPick`, `At least 0 to ${most} picks`);
    if (Number.isInteger(minPick)) field.minPick = Math.max(0, Math.min(minPick, most));
  }
  if (field.minPick !== undefined && field.maxPick !== undefined) need(bag, field.minPick <= field.maxPick, `${path}.minPick`, 'The fewest picks is more than the most');
}

function normFormField(raw: unknown, bag: Bag, path: string): FormFieldDef {
  const f = isObj(raw) ? raw : {};
  const kind = FIELD_KINDS.includes(f.kind) ? f.kind : 'text';
  const field: FormFieldDef = {
    id: str(f.id).toLowerCase(),
    label: str(f.label),
    style: FIELD_STYLES.includes(f.style) ? f.style : 'short',
    required: kind === 'tick' ? f.required === true : f.required !== false,
    placeholder: optStr(f.placeholder),
  };
  if (kind !== 'text') field.kind = kind;
  if (f.kind !== undefined && !FIELD_KINDS.includes(f.kind)) bag.errors.push({ path: `${path}.kind`, message: `"${f.kind}" is not a kind of form field` });
  need(bag, BUTTON_ID.test(field.id), `${path}.id`, 'Field name must be 1 to 32 lowercase letters, digits or dashes');
  need(bag, field.label.length > 0, `${path}.label`, 'Each field needs a label');
  maxLen(bag, field.label, LIMITS.formLabelMax, `${path}.label`, 'Field label');
  maxLen(bag, field.placeholder, LIMITS.formPlaceholderMax, `${path}.placeholder`, 'Field placeholder');
  const description = optStr(f.description);
  if (description) {
    maxLen(bag, description, LIMITS.formDescriptionMax, `${path}.description`, 'The line under the question');
    field.description = description;
  }
  if (kind !== 'text') {
    if (['radio', 'checkboxes', 'tick'].includes(kind)) delete field.placeholder;
    if (CHOICE_KINDS.includes(kind)) {
      const cap = choiceCap(kind);
      const what = kind === 'choice' ? 'a menu' : kind === 'radio' ? 'a set of round buttons' : 'a set of tick boxes';
      field.choices = normChoices(f.choices, bag, `${path}.choices`, cap, what);
      const fromList = normListChoices(f.fromList, bag, `${path}.fromList`, cap);
      if (fromList) field.fromList = fromList;
      const least = kind === 'radio' ? 2 : 1;
      need(bag, field.choices.length >= least || !!fromList, `${path}.choices`, kind === 'radio' ? 'Round buttons need at least 2 choices' : 'Add at least one choice');
      if (kind !== 'radio') normFormPicks(f, field, bag, path, fromList ? cap : Math.max(1, field.choices.length));
    }
    if (MENTION_KINDS.includes(kind)) normFormPicks(f, field, bag, path, LIMITS.menuChoicesMax);
    if (f.check !== undefined && f.check !== '') bag.warnings.push({ path: `${path}.check`, message: 'Checks are for typed answers, so this one was left off' });
    return field;
  }
  if (f.check !== undefined && f.check !== '') {
    if (FIELD_CHECKS.includes(f.check)) field.check = f.check;
    else bag.errors.push({ path: `${path}.check`, message: `"${f.check}" is not a check the bot knows` });
  }
  const num = (v: unknown) => (v === undefined || v === '' || v === null ? undefined : Number(v));
  if (field.check === 'number' || field.check === 'whole') {
    const lo = num(f.min);
    const hi = num(f.max);
    if (lo !== undefined) {
      need(bag, Number.isFinite(lo), `${path}.min`, 'The smallest answer must be a number');
      if (Number.isFinite(lo)) field.min = lo;
    }
    if (hi !== undefined) {
      need(bag, Number.isFinite(hi), `${path}.max`, 'The largest answer must be a number');
      if (Number.isFinite(hi)) field.max = hi;
    }
    if (field.min !== undefined && field.max !== undefined) need(bag, field.min <= field.max, `${path}.min`, 'The smallest answer is more than the largest');
  }
  const min = num(f.minLength);
  const max = num(f.maxLength);
  if (min !== undefined) {
    need(bag, Number.isInteger(min) && min >= 0 && min <= LIMITS.formAnswerMax, `${path}.minLength`, `Shortest answer must be 0 to ${LIMITS.formAnswerMax}`);
    field.minLength = min;
  }
  if (max !== undefined) {
    need(bag, Number.isInteger(max) && max >= 1 && max <= LIMITS.formAnswerMax, `${path}.maxLength`, `Longest answer must be 1 to ${LIMITS.formAnswerMax}`);
    field.maxLength = max;
  }
  if (min !== undefined && max !== undefined) need(bag, min <= max, `${path}.minLength`, 'Shortest answer is longer than the longest');
  return field;
}

function normMatch(raw: unknown, bag: Bag, path: string): RecordMatch[] {
  const list = Array.isArray(raw) ? raw : [];
  need(bag, list.length <= LIMITS.recordMatchMax, path, `At most ${LIMITS.recordMatchMax} filters`);
  return list.slice(0, LIMITS.recordMatchMax).map((m: any, i: number) => {
    const field = str(m?.field);
    need(bag, field.length > 0, `${path}[${i}].field`, 'Pick a field to filter by');
    const op = RECORD_MATCH_OPS.includes(m?.op) ? m.op : 'equals';
    return { field, op, value: op === 'isEmpty' || op === 'isNotEmpty' ? undefined : str(m?.value) };
  });
}

function normCollection(raw: unknown, bag: Bag, path: string): CollectionDef {
  const c = isObj(raw) ? raw : {};
  const name = str(c.name).toLowerCase();
  need(bag, COLLECTION_NAME.test(name), `${path}.name`, 'A list name must be 1 to 32 lowercase letters, digits, - or _');
  const rawFields = Array.isArray(c.fields) ? c.fields : [];
  need(bag, rawFields.length > 0, `${path}.fields`, `List "${name || '?'}" needs at least one field`);
  need(bag, rawFields.length <= LIMITS.collectionFieldsMax, `${path}.fields`, `At most ${LIMITS.collectionFieldsMax} fields in a list`);
  const fields = rawFields.slice(0, LIMITS.collectionFieldsMax).map((f: any, i: number) => {
    const fname = str(f?.name);
    need(bag, VAR_NAME.test(fname), `${path}.fields[${i}].name`, 'A field name must be letters, digits or _ (starting with a letter)');
    need(bag, !RESERVED_FIELDS.includes(fname), `${path}.fields[${i}].name`, `"${fname}" is always there; pick another field name`);
    return { name: fname, type: RECORD_FIELD_TYPES.includes(f?.type) ? f.type : 'text' };
  });
  const names = fields.map((f: { name: string }) => f.name);
  need(bag, new Set(names).size === names.length, `${path}.fields`, `Two fields of "${name || '?'}" share a name`);
  return { name, fields };
}

function normPanelPage(raw: unknown, bag: Bag, path: string): PanelPageDef {
  const p = isObj(raw) ? raw : {};
  const id = str(p.id).toLowerCase();
  need(bag, PANEL_PART_ID.test(id), `${path}.id`, 'A page id must be 1 to 16 lowercase letters, digits or dashes');
  const title = str(p.title);
  need(bag, title.length > 0, `${path}.title`, 'Give the page a title');
  maxLen(bag, title, LIMITS.panelTitleMax, `${path}.title`, 'Title');
  const text = typeof p.text === 'string' ? p.text : '';
  maxLen(bag, text, LIMITS.textMax, `${path}.text`, 'Text');
  let list: PanelListDef | undefined;
  if (isObj(p.list)) {
    const l = p.list;
    const collection = str(l.collection);
    need(bag, collection.length > 0, `${path}.list.collection`, 'Pick the list this page shows');
    const sort = RECORD_SORTS.includes(l.sort) ? l.sort : 'newest';
    const sortBy = sort === 'highest' || sort === 'lowest' ? str(l.sortBy) : '';
    if (sort === 'highest' || sort === 'lowest') need(bag, sortBy.length > 0, `${path}.list.sortBy`, 'Pick the field to sort by');
    const item = typeof l.item === 'string' ? l.item.trim() : '';
    need(bag, item.length > 0, `${path}.list.item`, 'Say what each line of the list shows');
    maxLen(bag, item, LIMITS.panelItemMax, `${path}.list.item`, 'A list line');
    list = { collection, match: normMatch(l.match, bag, `${path}.list.match`), sort, sortBy: sortBy || undefined, item, openPage: optStr(l.openPage)?.toLowerCase() };
  }
  const rawButtons = Array.isArray(p.buttons) ? p.buttons : [];
  need(bag, rawButtons.length <= LIMITS.panelButtonsMax, `${path}.buttons`, `At most ${LIMITS.panelButtonsMax} buttons on a page`);
  const buttons = rawButtons.slice(0, LIMITS.panelButtonsMax).map((b: any, i: number): PanelButtonDef => {
    const label = str(b?.label);
    need(bag, label.length > 0, `${path}.buttons[${i}].label`, 'Give the button a label');
    maxLen(bag, label, LIMITS.panelButtonLabelMax, `${path}.buttons[${i}].label`, 'Label');
    const action = PANEL_ACTIONS.includes(b?.action) ? b.action : 'page';
    const page = action === 'page' ? str(b?.page).toLowerCase() : '';
    if (action === 'page') need(bag, page.length > 0, `${path}.buttons[${i}].page`, 'Pick the page this button opens');
    return { label, style: PANEL_BUTTON_STYLES.includes(b?.style) ? b.style : 'secondary', action, page: page || undefined };
  });
  return { id, title, text, list, buttons };
}

function normPanel(raw: unknown, bag: Bag, path: string): PanelDef {
  const p = isObj(raw) ? raw : {};
  const id = str(p.id).toLowerCase();
  need(bag, PANEL_PART_ID.test(id), `${path}.id`, 'A panel id must be 1 to 16 lowercase letters, digits or dashes');
  const name = str(p.name);
  need(bag, name.length > 0, `${path}.name`, 'Give the panel a name');
  maxLen(bag, name, LIMITS.panelNameMax, `${path}.name`, 'Panel name');
  const description = str(p.description);
  maxLen(bag, description, LIMITS.panelDescriptionMax, `${path}.description`, 'Panel description');
  const out: PanelDef = { id, name, description };
  const category = str(p.category);
  maxLen(bag, category, LIMITS.panelCategoryMax, `${path}.category`, 'Category');
  if (category) out.category = category;
  const icon = str(p.icon);
  maxLen(bag, icon, 32, `${path}.icon`, 'Icon');
  if (icon) out.icon = icon;
  if (p.order !== undefined && p.order !== '') {
    const order = Number(p.order);
    need(bag, Number.isInteger(order) && order >= 0 && order <= 999, `${path}.order`, 'The list position is a whole number from 0 to 999');
    if (Number.isInteger(order)) out.order = order;
  }
  if (isObj(p.access)) {
    out.access = normAccess(p.access, bag, `${path}.access`);
    const rolesSetting = optStr(p.access.rolesSetting);
    if (rolesSetting) out.access.rolesSetting = rolesSetting;
  }
  if (p.requiresChannel === true) out.requiresChannel = true;
  if (p.persistent === true) out.persistent = true;
  if (!Array.isArray(p.pages)) return out;
  const rawPages = p.pages;
  need(bag, rawPages.length <= LIMITS.panelPagesMax, `${path}.pages`, `At most ${LIMITS.panelPagesMax} pages in a panel`);
  const pages = rawPages.slice(0, LIMITS.panelPagesMax).map((x: unknown, i: number) => normPanelPage(x, bag, `${path}.pages[${i}]`));
  const pageIds = pages.map((x: PanelPageDef) => x.id);
  need(bag, new Set(pageIds).size === pageIds.length, `${path}.pages`, `Two pages of "${name || id}" share an id`);
  const lists = pages.filter((x: PanelPageDef) => x.list);
  need(bag, lists.length <= 1, `${path}.pages`, 'A panel shows one list; make a second panel for another list');
  const list = lists[0]?.list;
  if (list?.openPage) {
    need(bag, pageIds.includes(list.openPage), `${path}.pages`, `The list opens page "${list.openPage}", which this panel does not have`);
    need(bag, list.openPage !== lists[0].id, `${path}.pages`, 'An item cannot open the page that lists it');
  }
  pages.forEach((pg: PanelPageDef, i: number) => {
    pg.buttons.forEach((b, k) => {
      if (b.action === 'page' && b.page && !pageIds.includes(b.page)) bag.errors.push({ path: `${path}.pages[${i}].buttons[${k}].page`, message: `Button "${b.label}" opens page "${b.page}", which this panel does not have` });
      if (b.action === 'removeRecord' && (!list?.openPage || list.openPage !== pg.id)) {
        bag.errors.push({ path: `${path}.pages[${i}].buttons[${k}]`, message: `Button "${b.label}" removes a record, so it belongs on the page a list item opens` });
      }
    });
  });
  return { ...out, pages };
}

function normAccess(raw: Record<string, any>, bag: Bag, path: string): PanelAccess {
  const out: PanelAccess = {};
  if (PANEL_PERMISSIONS.includes(raw.permission)) out.permission = raw.permission;
  const ids = (v: unknown, at: string, what: string): string[] => {
    const list = (Array.isArray(v) ? v : []).map(x => str(x).replace(/[<@&!>]/g, '')).filter(Boolean);
    need(bag, list.length <= 25, at, `At most 25 ${what}`);
    list.forEach((x, i) => need(bag, SNOWFLAKE.test(x), `${at}[${i}]`, `"${x}" is not a Discord id`));
    return [...new Set(list.filter(x => SNOWFLAKE.test(x)))].slice(0, 25);
  };
  const roles = ids(raw.roles, `${path}.roles`, 'roles');
  if (roles.length) out.roles = roles;
  const users = ids(raw.users, `${path}.users`, 'members');
  if (users.length) out.users = users;
  return out;
}

function normTriggerAccess(raw: unknown, bag: Bag, path: string): TriggerAccess | undefined {
  if (!isObj(raw)) return undefined;
  const base = normAccess({ permission: raw.permission, roles: raw.roles }, bag, path);
  const out: TriggerAccess = {};
  if (base.permission && base.permission !== 'none') out.permission = base.permission;
  if (base.roles) out.roles = base.roles;
  const rolesSetting = optStr(raw.rolesSetting);
  if (rolesSetting) out.rolesSetting = rolesSetting;
  const deny = optStr(raw.deny);
  if (deny) {
    maxLen(bag, deny, LIMITS.textMax, `${path}.deny`, 'The refusal text');
    out.deny = deny;
  }
  return Object.keys(out).length ? out : undefined;
}

const SETTING_DEFAULT_TYPES: Record<string, (v: unknown) => boolean> = {
  number: v => typeof v === 'number' && Number.isFinite(v),
  toggle: v => typeof v === 'boolean',
  roles: v => Array.isArray(v),
  channels: v => Array.isArray(v),
};

function normSetting(raw: unknown, bag: Bag, path: string): PluginSettingDef {
  const r = isObj(raw) ? raw : {};
  const id = str(r.id).toLowerCase();
  need(bag, SETTING_ID.test(id), `${path}.id`, 'A setting id is 1 to 16 lowercase letters, digits or dashes');
  const type = SETTING_TYPES.includes(r.type) ? r.type : 'text';
  if (!SETTING_TYPES.includes(r.type)) bag.errors.push({ path: `${path}.type`, message: `Unknown setting type "${String(r.type)}"` });
  const label = str(r.label);
  need(bag, label.length > 0, `${path}.label`, 'Give the setting a name');
  maxLen(bag, label, LIMITS.settingLabelMax, `${path}.label`, 'The setting name');
  const out: PluginSettingDef = { id, type, label };
  const description = optStr(r.description);
  if (description) {
    maxLen(bag, description, LIMITS.settingDescriptionMax, `${path}.description`, 'The setting help text');
    out.description = description;
  }
  const group = optStr(r.group);
  if (group) {
    maxLen(bag, group, LIMITS.settingGroupMax, `${path}.group`, 'The group name');
    out.group = group;
  }
  if (type === 'choice') {
    const options = (Array.isArray(r.options) ? r.options : [])
      .map((o: unknown) => (isObj(o) ? { value: str(o.value) || str(o.label), label: str(o.label) || str(o.value) } : null))
      .filter((o: { value: string; label: string } | null): o is { value: string; label: string } => !!o && o.value !== '');
    need(bag, options.length > 0, `${path}.options`, 'A choice needs at least one option');
    need(bag, options.length <= 25, `${path}.options`, 'At most 25 options');
    need(bag, new Set(options.map((o: { value: string }) => o.value)).size === options.length, `${path}.options`, 'Two options share a value');
    out.options = options.slice(0, 25).map((o: { value: string; label: string }) => ({ value: o.value.slice(0, 100), label: o.label.slice(0, 100) }));
  }
  if (type === 'number') {
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    const min = num(r.min);
    const max = num(r.max);
    if (min !== undefined) out.min = min;
    if (max !== undefined) out.max = max;
    need(bag, min === undefined || max === undefined || min <= max, `${path}.min`, 'The lowest value is above the highest');
  }
  if (r.default !== undefined && r.default !== null && r.default !== '') {
    const check = SETTING_DEFAULT_TYPES[type];
    if (check && !check(r.default)) bag.errors.push({ path: `${path}.default`, message: `The default of "${label || id}" does not fit a ${type} setting` });
    else if (type === 'color' && !HEX_COLOR.test(String(r.default))) bag.errors.push({ path: `${path}.default`, message: 'A colour is six hex digits, like #5865F2' });
    else if (type === 'choice' && !(out.options ?? []).some(o => o.value === r.default)) bag.errors.push({ path: `${path}.default`, message: 'The default is not one of the options' });
    else if (type === 'number' && ((out.min !== undefined && r.default < out.min) || (out.max !== undefined && r.default > out.max))) bag.errors.push({ path: `${path}.default`, message: 'The default is outside the lowest and highest values' });
    else if (Array.isArray(r.default)) out.default = r.default.map((x: unknown) => str(x).replace(/[<@&#!>]/g, '')).filter((x: string) => SNOWFLAKE.test(x)).slice(0, 25);
    else if (typeof r.default === 'string') {
      const text = type === 'role' || type === 'channel' ? r.default.trim().replace(/[<@&#!>]/g, '') : r.default;
      if ((type === 'role' || type === 'channel') && !SNOWFLAKE.test(text)) bag.errors.push({ path: `${path}.default`, message: `"${text}" is not a Discord id` });
      else {
        maxLen(bag, text, LIMITS.settingTextMax, `${path}.default`, 'The default');
        out.default = text;
      }
    } else out.default = r.default;
  }
  return out;
}

const DURATION_HINT = 'like 30s, 10m, 1.5h or 2d';

/** A length of time written without values must read as one; answers its seconds when it does. */
function fixedDuration(bag: Bag, text: string, path: string, label: string): number | null {
  if (!text || text.includes('{')) return null;
  const d = readDuration(text);
  if (d === null) bag.errors.push({ path, message: `${label}: "${text.slice(0, 40)}" is not a length of time, ${DURATION_HINT}` });
  return d;
}

function fixedTime(bag: Bag, text: string, path: string, label: string): void {
  if (!text || text.includes('{')) return;
  if (readTime(text, 0) === null) bag.errors.push({ path, message: `${label}: "${text.slice(0, 40)}" is not a time; use a time value, "now" or "in 2h"` });
}

function normBlocks(raw: unknown, bag: Bag, path: string, depth: number): Block[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    bag.errors.push({ path, message: 'Must be a list of blocks' });
    return [];
  }
  if (depth > LIMITS.nestingMax) {
    bag.errors.push({ path, message: `Blocks nest deeper than ${LIMITS.nestingMax} levels` });
    return [];
  }
  need(bag, raw.length <= LIMITS.blocksPerListMax, path, `At most ${LIMITS.blocksPerListMax} blocks in one list`);
  const out: Block[] = [];
  raw.forEach((b, i) => {
    const p = `${path}[${i}]`;
    const block = normBlock(b, bag, p, depth);
    if (block) out.push(block);
  });
  return out;
}

/** Triggers that come with a message: the one a button, menu or reaction is on, the one that was sent, or the one right-clicked. */
const hasMessage = (t: Trigger): boolean => ['button', 'menu', 'message', 'reaction'].includes(t.type) || (t.type === 'contextMenu' && t.target === 'message');

const MESSAGE_REF_HINT = 'Pick a message: one kept by an earlier block, the message a button is on, or a message link (right-click a message, Copy Message Link)';

function normMessageRef(raw: Record<string, any>, bag: Bag, path: string): string {
  const target = str(raw.target).trim();
  if (!target) bag.errors.push({ path: `${path}.target`, message: MESSAGE_REF_HINT });
  else if (!target.includes('{') && !looksLikeMessageRef(target)) bag.errors.push({ path: `${path}.target`, message: `"${target.slice(0, 40)}" is not a message link. ${MESSAGE_REF_HINT}` });
  return target;
}

function normKeepAs(raw: Record<string, any>, bag: Bag, path: string): string {
  const keepAs = str(raw.keepAs).trim();
  if (keepAs) need(bag, VAR_NAME.test(keepAs), `${path}.keepAs`, 'Name it with letters, digits or _ (starting with a letter)');
  return VAR_NAME.test(keepAs) ? keepAs : '';
}

function normBlock(raw: unknown, bag: Bag, path: string, depth: number): Block | null {
  if (!isObj(raw)) {
    bag.errors.push({ path, message: 'Block must be an object' });
    return null;
  }
  switch (raw.type) {
    case 'reply': {
      const keepAs = normKeepAs(raw, bag, path);
      if (keepAs && raw.ephemeral === true) bag.warnings.push({ path: `${path}.keepAs`, message: 'A reply only they can see cannot be found again, so it is not kept' });
      return { type: 'reply', ephemeral: raw.ephemeral === true, ...(keepAs ? { keepAs } : {}), ...normMessageParts(raw, bag, path) };
    }
    case 'sendMessage': {
      const channelId = str(raw.channelId);
      need(bag, channelId.length > 0, `${path}.channelId`, 'Pick a channel (an id or a {template})');
      const keepAs = normKeepAs(raw, bag, path);
      return { type: 'sendMessage', channelId, ...(keepAs ? { keepAs } : {}), ...normMessageParts(raw, bag, path) };
    }
    case 'editMessage':
      return { type: 'editMessage', target: normMessageRef(raw, bag, path), ...normMessageParts(raw, bag, path) };
    case 'replyToMessage': {
      const target = normMessageRef(raw, bag, path);
      const keepAs = normKeepAs(raw, bag, path);
      return { type: 'replyToMessage', target, ping: raw.ping === true, ...(keepAs ? { keepAs } : {}), ...normMessageParts(raw, bag, path) };
    }
    case 'deleteMessage':
    case 'removeButtons':
      return { type: raw.type, target: normMessageRef(raw, bag, path) };
    case 'sendDM':
      return { type: 'sendDM', ...normMessageParts(raw, bag, path) };
    case 'addRole':
    case 'removeRole': {
      const roleId = str(raw.roleId);
      need(bag, roleId.length > 0, `${path}.roleId`, 'Pick a role (an id or a {template})');
      return { type: raw.type, roleId, userId: optStr(raw.userId) };
    }
    case 'setVariable': {
      const name = str(raw.name);
      need(bag, VAR_NAME.test(name), `${path}.name`, 'Pick a variable');
      const op = SET_OPS.includes(raw.op) ? raw.op : 'set';
      return { type: 'setVariable', name, op, value: str(raw.value), userId: optStr(raw.userId) };
    }
    case 'setTemp': {
      const name = str(raw.name);
      need(bag, VAR_NAME.test(name), `${path}.name`, 'Temp name must be letters, digits or _ (starting with a letter)');
      return { type: 'setTemp', name, value: str(raw.value) };
    }
    case 'randomChoice': {
      const name = str(raw.name);
      need(bag, VAR_NAME.test(name), `${path}.name`, 'Temp name must be letters, digits or _ (starting with a letter)');
      const choices = Array.isArray(raw.choices) ? raw.choices.map(str).filter(c => c.length > 0) : [];
      need(bag, choices.length > 0, `${path}.choices`, 'Add at least one choice');
      need(bag, choices.length <= LIMITS.choicesMax, `${path}.choices`, `At most ${LIMITS.choicesMax} choices`);
      return { type: 'randomChoice', name, choices: choices.slice(0, LIMITS.choicesMax) };
    }
    case 'math': {
      const name = str(raw.name);
      need(bag, VAR_NAME.test(name), `${path}.name`, 'Name the result: letters, digits or _ (starting with a letter)');
      const op = MATH_OPS.includes(raw.op) ? raw.op : 'add';
      const left = str(raw.left);
      need(bag, left.length > 0, `${path}.left`, 'Give the first number (a number or a value)');
      const two = !ONE_NUMBER_OPS.includes(op);
      const right = two ? str(raw.right) : undefined;
      if (two) need(bag, (right ?? '').length > 0, `${path}.right`, op === 'random' ? 'Give the highest number' : 'Give the second number (a number or a value)');
      for (const [key, text] of [['left', left], ['right', right ?? '']] as const) {
        if (text && !text.includes('{') && readNumber(text) === null) bag.errors.push({ path: `${path}.${key}`, message: `"${text.slice(0, 40)}" is not a number` });
      }
      if (op === 'divide' || op === 'remainder') need(bag, right === undefined || right.includes('{') || readNumber(right) !== 0, `${path}.right`, 'Dividing by 0 gives no number');
      let decimals: number | undefined;
      if (raw.decimals !== undefined && raw.decimals !== '' && raw.decimals !== null) {
        const d = Number(raw.decimals);
        need(bag, Number.isInteger(d) && d >= 0 && d <= LIMITS.mathDecimalsMax, `${path}.decimals`, `Decimals must be 0 to ${LIMITS.mathDecimalsMax}`);
        if (Number.isInteger(d) && d >= 0 && d <= LIMITS.mathDecimalsMax) decimals = d;
      }
      return { type: 'math', name, left, op, ...(two ? { right } : {}), ...(decimals !== undefined ? { decimals } : {}) };
    }
    case 'addText': {
      const name = str(raw.name);
      need(bag, VAR_NAME.test(name), `${path}.name`, 'Name the text: letters, digits or _ (starting with a letter)');
      const separator = SEPARATORS.includes(raw.separator) ? raw.separator : 'line';
      return { type: 'addText', name, value: str(raw.value), separator };
    }
    case 'repeat': {
      const times = str(raw.times).trim();
      need(bag, times.length > 0, `${path}.times`, 'Say how many times (a number or a value)');
      if (times && !times.includes('{')) {
        const n = readNumber(times);
        need(bag, n !== null && Number.isInteger(n) && n >= 1 && n <= LIMITS.repeatMax, `${path}.times`, `Repeat 1 to ${LIMITS.repeatMax} times`);
      }
      const then = normBlocks(raw.then, bag, `${path}.then`, depth + 1);
      if (raw.then !== undefined && then.length === 0) bag.warnings.push({ path: `${path}.then`, message: 'Repeat has no blocks to run; add some under Each time' });
      return { type: 'repeat', times, then };
    }
    case 'if': {
      const op = CONDITION_OPS.includes(raw.op) ? raw.op : 'equals';
      const left = str(raw.left);
      need(bag, left.length > 0 || op === 'isEmpty' || op === 'isNotEmpty', `${path}.left`, 'The condition needs a left side');
      return {
        type: 'if',
        left,
        op,
        right: optStr(raw.right),
        then: normBlocks(raw.then, bag, `${path}.then`, depth + 1),
        else: normBlocks(raw.else, bag, `${path}.else`, depth + 1),
      };
    }
    case 'time': {
      const name = str(raw.name);
      need(bag, VAR_NAME.test(name), `${path}.name`, 'Name the result: letters, digits or _ (starting with a letter)');
      const op = TIME_OPS.includes(raw.op) ? raw.op : 'later';
      const from = str(raw.from);
      fixedTime(bag, from, `${path}.from`, 'From');
      const out: Block = { type: 'time', name, from, op };
      if (op === 'later' || op === 'earlier') {
        const amount = str(raw.amount);
        need(bag, amount.length > 0, `${path}.amount`, `Say how long, ${DURATION_HINT}`);
        fixedDuration(bag, amount, `${path}.amount`, 'How long');
        out.amount = amount;
      }
      if (op === 'between') {
        const to = str(raw.to);
        fixedTime(bag, to, `${path}.to`, 'Until');
        out.to = to;
      }
      return out;
    }
    case 'planRun': {
      const timerId = str(raw.timerId);
      need(bag, BUTTON_ID.test(timerId), `${path}.timerId`, 'Pick the Planned time reached trigger it starts');
      const when = raw.when === 'at' ? 'at' : 'after';
      const value = str(raw.value);
      maxLen(bag, value, LIMITS.timerValueMax, `${path}.value`, 'The value it carries');
      if (when === 'at') {
        const at = str(raw.at);
        need(bag, at.length > 0, `${path}.at`, 'Give the time, such as a time value or a time field of a record');
        fixedTime(bag, at, `${path}.at`, 'At');
        return { type: 'planRun', timerId, when, at, ...(value ? { value } : {}) };
      }
      const after = str(raw.after);
      need(bag, after.length > 0, `${path}.after`, `Say how long from now, ${DURATION_HINT}`);
      const d = fixedDuration(bag, after, `${path}.after`, 'After');
      if (d !== null && d > LIMITS.planDelayMaxSeconds) bag.errors.push({ path: `${path}.after`, message: `A run can be planned at most ${LIMITS.planDelayMaxSeconds / 86400} days ahead` });
      if (d !== null && d < LIMITS.planDelayMinSeconds) bag.warnings.push({ path: `${path}.after`, message: `A planned run waits at least ${LIMITS.planDelayMinSeconds} seconds` });
      return { type: 'planRun', timerId, when, after, ...(value ? { value } : {}) };
    }
    case 'cancelRun': {
      const timerId = str(raw.timerId);
      need(bag, BUTTON_ID.test(timerId), `${path}.timerId`, 'Pick the Planned time reached trigger whose runs it cancels');
      const value = str(raw.value);
      return { type: 'cancelRun', timerId, ...(value ? { value } : {}) };
    }
    case 'cooldown': {
      const name = str(raw.name);
      need(bag, VAR_NAME.test(name), `${path}.name`, 'Name the wait: letters, digits or _ (starting with a letter)');
      const duration = str(raw.duration);
      need(bag, duration.length > 0, `${path}.duration`, `Say how long to wait, ${DURATION_HINT}`);
      const d = fixedDuration(bag, duration, `${path}.duration`, 'Wait');
      if (d !== null && d > LIMITS.cooldownMaxSeconds) bag.errors.push({ path: `${path}.duration`, message: `A wait is at most ${LIMITS.cooldownMaxSeconds / 86400} days` });
      const per = raw.per === 'server' ? 'server' : 'member';
      const shorterRoles = str(raw.shorterRoles);
      const shorterDuration = str(raw.shorterDuration);
      if (per === 'member') {
        if (shorterRoles && !shorterDuration) bag.warnings.push({ path: `${path}.shorterDuration`, message: 'Say how long members with those roles wait, or they wait as long as everyone' });
        if (shorterDuration && !shorterRoles) bag.warnings.push({ path: `${path}.shorterRoles`, message: 'Pick the roles that wait less, or no one does' });
        const s2 = fixedDuration(bag, shorterDuration, `${path}.shorterDuration`, 'Shorter wait');
        if (s2 !== null && d !== null && s2 >= d) bag.warnings.push({ path: `${path}.shorterDuration`, message: 'The shorter wait is not shorter than the wait' });
      }
      const otherwise = normBlocks(raw.else, bag, `${path}.else`, depth + 1);
      return {
        type: 'cooldown', name, duration, per,
        ...(per === 'member' && shorterRoles ? { shorterRoles } : {}),
        ...(per === 'member' && shorterDuration ? { shorterDuration } : {}),
        else: otherwise,
      };
    }
    case 'wait': {
      const seconds = Number(raw.seconds);
      need(bag, Number.isFinite(seconds) && seconds > 0 && seconds <= LIMITS.waitSecondsMax, `${path}.seconds`, `Wait must be between 0 and ${LIMITS.waitSecondsMax} seconds`);
      return { type: 'wait', seconds: Number.isFinite(seconds) ? seconds : 1 };
    }
    case 'showForm': {
      const formId = str(raw.formId);
      need(bag, BUTTON_ID.test(formId), `${path}.formId`, 'Pick a form');
      return { type: 'showForm', formId };
    }
    case 'returnForm': {
      const problem = str(raw.problem);
      need(bag, problem.length > 0, `${path}.problem`, 'Say what to fix, so the member knows');
      maxLen(bag, problem, LIMITS.textMax, `${path}.problem`, 'What to fix');
      return { type: 'returnForm', problem };
    }
    case 'addRecord': {
      const collection = str(raw.collection);
      need(bag, collection.length > 0, `${path}.collection`, 'Pick a list');
      const values: Record<string, string> = {};
      if (isObj(raw.values)) for (const [k, v] of Object.entries(raw.values)) if (str(v) !== '') values[k] = str(v);
      const unless = normMatch(raw.unless, bag, `${path}.unless`).filter(m => m.field);
      const otherwise = normBlocks(raw.else, bag, `${path}.else`, depth + 1);
      if (!unless.length && otherwise.length) bag.warnings.push({ path: `${path}.else`, message: 'The Already there path never runs; add a rule under Only when no record matches' });
      return { type: 'addRecord', collection, values, ...(unless.length ? { unless } : {}), ...(unless.length || otherwise.length ? { else: otherwise } : {}) };
    }
    case 'findRecords': {
      const collection = str(raw.collection);
      need(bag, collection.length > 0, `${path}.collection`, 'Pick a list');
      const limit = Number(raw.limit);
      need(bag, raw.limit === undefined || raw.limit === '' || (Number.isInteger(limit) && limit >= 1 && limit <= LIMITS.findLimitMax), `${path}.limit`, `Show 1 to ${LIMITS.findLimitMax} records`);
      const sort = RECORD_SORTS.includes(raw.sort) ? raw.sort : 'newest';
      const sortBy = sort === 'highest' || sort === 'lowest' ? str(raw.sortBy) : '';
      if (sort === 'highest' || sort === 'lowest') need(bag, sortBy.length > 0, `${path}.sortBy`, 'Pick the field to sort by');
      return {
        type: 'findRecords', collection, match: normMatch(raw.match, bag, `${path}.match`), sort, sortBy: sortBy || undefined,
        limit: Number.isInteger(limit) && limit >= 1 ? Math.min(limit, LIMITS.findLimitMax) : 10,
        ...(raw.ties === true && (sort === 'highest' || sort === 'lowest') ? { ties: true } : {}),
        then: normBlocks(raw.then, bag, `${path}.then`, depth + 1),
        else: normBlocks(raw.else, bag, `${path}.else`, depth + 1),
      };
    }
    case 'countRecords': {
      const collection = str(raw.collection);
      need(bag, collection.length > 0, `${path}.collection`, 'Pick a list');
      const name = str(raw.name);
      need(bag, VAR_NAME.test(name), `${path}.name`, 'Name the count: letters, digits or _ (starting with a letter)');
      return { type: 'countRecords', collection, match: normMatch(raw.match, bag, `${path}.match`), name };
    }
    case 'changeRecord': {
      const collection = str(raw.collection);
      need(bag, collection.length > 0, `${path}.collection`, 'Pick a list');
      const field = str(raw.field);
      need(bag, field.length > 0, `${path}.field`, 'Pick the field to change');
      const recordId = str(raw.recordId) || '{record.id}';
      const op = SET_OPS.includes(raw.op) ? raw.op : 'set';
      const max = op === 'set' ? '' : str(raw.max);
      const min = op === 'set' ? '' : str(raw.min);
      for (const [key, text] of [['max', max], ['min', min]]) {
        need(bag, text === '' || /\{[^}]+\}/.test(text) || Number.isFinite(Number(text)), `${path}.${key}`, 'A limit is a number or an inserted value');
      }
      if (max && min && Number.isFinite(Number(max)) && Number.isFinite(Number(min)) && Number(min) > Number(max)) bag.warnings.push({ path: `${path}.min`, message: 'The lowest it can go is above the highest, so nothing can change' });
      const otherwise = normBlocks(raw.else, bag, `${path}.else`, depth + 1);
      return {
        type: 'changeRecord', collection, recordId, field, op, value: str(raw.value),
        ...(max ? { max } : {}), ...(min ? { min } : {}), ...(otherwise.length ? { else: otherwise } : {}),
      };
    }
    case 'changeRecords': {
      const collection = str(raw.collection);
      need(bag, collection.length > 0, `${path}.collection`, 'Pick a list');
      const field = str(raw.field);
      need(bag, field.length > 0, `${path}.field`, 'Pick the field to change');
      const match = normMatch(raw.match, bag, `${path}.match`);
      if (!match.some(m => m.field)) bag.warnings.push({ path: `${path}.match`, message: 'With no filter, every record in the list changes' });
      return { type: 'changeRecords', collection, match, field, op: SET_OPS.includes(raw.op) ? raw.op : 'set', value: str(raw.value) };
    }
    case 'removeRecord': {
      const collection = str(raw.collection);
      need(bag, collection.length > 0, `${path}.collection`, 'Pick a list');
      return { type: 'removeRecord', collection, recordId: str(raw.recordId) || '{record.id}' };
    }
    case 'log':
      return { type: 'log', text: str(raw.text) };
    case 'stop':
      return { type: 'stop' };
    case 'showPage':
      return { type: 'showPage', ...normMessageParts(raw, bag, path) };
    case 'showList': {
      const collection = str(raw.collection);
      need(bag, collection.length > 0, `${path}.collection`, 'Pick a list');
      const sort = RECORD_SORTS.includes(raw.sort) ? raw.sort : 'newest';
      const sortBy = sort === 'highest' || sort === 'lowest' ? str(raw.sortBy) : '';
      if (sort === 'highest' || sort === 'lowest') need(bag, sortBy.length > 0, `${path}.sortBy`, 'Pick the field to sort by');
      const item = typeof raw.item === 'string' ? raw.item.trim() : '';
      need(bag, item.length > 0, `${path}.item`, 'Say what each line of the list shows');
      maxLen(bag, item, LIMITS.panelItemMax, `${path}.item`, 'A list line');
      const openButton = str(raw.openButton);
      if (openButton) need(bag, BUTTON_ID.test(openButton), `${path}.openButton`, 'Button id must be 1 to 32 lowercase letters, digits or dashes');
      const openLabel = optStr(raw.openLabel);
      maxLen(bag, openLabel, LIMITS.panelButtonLabelMax, `${path}.openLabel`, 'Label');
      const empty = optStr(raw.empty);
      maxLen(bag, empty, LIMITS.panelItemMax, `${path}.empty`, 'The empty text');
      return {
        type: 'showList', collection, match: normMatch(raw.match, bag, `${path}.match`), sort, sortBy: sortBy || undefined, item,
        view: LIST_VIEWS.includes(raw.view) ? raw.view : 'both',
        ...(openButton ? { openButton } : {}), ...(openLabel ? { openLabel } : {}), ...(empty ? { empty } : {}),
      };
    }
    case 'notify': {
      const text = str(raw.text);
      need(bag, text.length > 0, `${path}.text`, 'Write the notice');
      maxLen(bag, text, LIMITS.textMax, `${path}.text`, 'Notice');
      const title = optStr(raw.title);
      maxLen(bag, title, LIMITS.embedTitleMax, `${path}.title`, 'Title');
      return { type: 'notify', kind: NOTIFY_KINDS.includes(raw.kind) ? raw.kind : 'info', text, ...(title ? { title } : {}) };
    }
    case 'closePanel':
      return { type: 'closePanel' };
    case 'openPanel': {
      const panelId = str(raw.panelId).toLowerCase();
      need(bag, panelId.length > 0, `${path}.panelId`, 'Pick a panel');
      return { type: 'openPanel', panelId };
    }
    default:
      bag.errors.push({ path, message: `Unknown block type "${String(raw.type)}"` });
      return null;
  }
}

function normOption(raw: unknown, bag: Bag, path: string): CommandOptionDef {
  const o = isObj(raw) ? raw : {};
  const option: CommandOptionDef = {
    name: str(o.name).toLowerCase(),
    description: str(o.description),
    type: OPTION_TYPES.includes(o.type) ? o.type : 'string',
    required: o.required === true,
  };
  need(bag, COMMAND_NAME.test(option.name), `${path}.name`, 'Option name must be 1 to 32 lowercase letters, digits, - or _');
  need(bag, option.description.length > 0 && option.description.length <= 100, `${path}.description`, 'Option description must be 1 to 100 characters');
  return option;
}

const INPUT_NAME = /^[a-z][a-z0-9_]{0,31}$/;

function normSource(raw: unknown, bag: Bag, path: string, depth = 0): InputSource | undefined {
  if (!isObj(raw)) return undefined;
  const from = INPUT_SOURCES.includes(raw.from) ? raw.from : undefined;
  if (!from) {
    bag.errors.push({ path, message: `Unknown source "${String(raw.from)}"` });
    return undefined;
  }
  const out: InputSource = { from };
  if (from === 'option') out.option = str(raw.option).toLowerCase();
  if (from === 'form') out.field = str(raw.field);
  if (from === 'value') {
    out.value = typeof raw.value === 'string' ? raw.value : '';
    maxLen(bag, out.value, LIMITS.inputValueMax, `${path}.value`, 'A written value');
  }
  if (raw.fallback !== undefined && depth < 2) out.fallback = normSource(raw.fallback, bag, `${path}.fallback`, depth + 1);
  return out;
}

function normCommon(raw: Record<string, any>, bag: Bag, path: string): TriggerCommon {
  const out: TriggerCommon = {};
  const flow = optStr(raw.flow);
  if (flow) out.flow = flow;
  const page = optStr(raw.page);
  if (page) out.page = page;
  if (isObj(raw.fill)) {
    const fill: Record<string, InputSource> = {};
    for (const [k, v] of Object.entries(raw.fill)) {
      const src = normSource(v, bag, `${path}.fill.${k}`);
      if (src) fill[k] = src;
    }
    if (Object.keys(fill).length) out.fill = fill;
  }
  const access = normTriggerAccess(raw.access, bag, `${path}.access`);
  if (access) out.access = access;
  return out;
}

function normFlow(raw: unknown, bag: Bag, path: string): FlowDef {
  const f = isObj(raw) ? raw : {};
  const id = str(f.id);
  need(bag, LOCAL_ID.test(id), `${path}.id`, 'Flow id must be 1 to 40 letters, digits, - or _');
  const name = str(f.name);
  maxLen(bag, name, LIMITS.nameMax, `${path}.name`, 'Flow name');
  const shown = name || id;
  const rawInputs = Array.isArray(f.inputs) ? f.inputs : [];
  need(bag, rawInputs.length <= LIMITS.flowInputsMax, `${path}.inputs`, `At most ${LIMITS.flowInputsMax} inputs`);
  const inputs: FlowInputDef[] = rawInputs.slice(0, LIMITS.flowInputsMax).map((x: any, i: number) => {
    const n = str(x?.name).toLowerCase();
    need(bag, INPUT_NAME.test(n), `${path}.inputs[${i}].name`, 'Input name must be 1 to 32 lowercase letters, digits or _, starting with a letter');
    const label = optStr(x?.label);
    return { name: n, type: INPUT_TYPES.includes(x?.type) ? x.type : 'text', ...(label ? { label } : {}) };
  });
  const names = inputs.map(x => x.name);
  need(bag, new Set(names).size === names.length, `${path}.inputs`, 'Two inputs share a name');
  const actions = normBlocks(f.actions, bag, `${path}.actions`, 1);
  if (actions.length === 0) bag.warnings.push({ path: `${path}.actions`, message: `Flow "${shown}" does nothing yet` });
  const page = optStr(f.page);
  return { id, name, ...(page ? { page } : {}), inputs, actions };
}

function normPage(raw: unknown, bag: Bag, path: string): PageDef {
  const p = isObj(raw) ? raw : {};
  const id = str(p.id);
  need(bag, LOCAL_ID.test(id), `${path}.id`, 'Page id must be 1 to 40 letters, digits, - or _');
  const name = str(p.name) || id;
  maxLen(bag, name, LIMITS.nameMax, `${path}.name`, 'Page name');
  return { id, name };
}

function normTrigger(raw: unknown, bag: Bag, path: string): Trigger | null {
  if (!isObj(raw)) {
    bag.errors.push({ path, message: 'Trigger must be an object' });
    return null;
  }
  const id = str(raw.id);
  need(bag, LOCAL_ID.test(id), `${path}.id`, 'Trigger id must be 1 to 40 letters, digits, - or _');
  const common = normCommon(raw, bag, path);
  const actions = common.flow ? [] : normBlocks(raw.actions, bag, `${path}.actions`, 1);
  if (!common.flow && actions.length === 0) bag.warnings.push({ path: `${path}.actions`, message: 'This trigger does nothing yet' });

  switch (raw.type) {
    case 'slashCommand': {
      const name = str(raw.name).toLowerCase();
      const description = str(raw.description);
      need(bag, COMMAND_NAME.test(name), `${path}.name`, 'Command name must be 1 to 32 lowercase letters, digits, - or _');
      const testOnly = raw.testOnly !== false;
      // registerCommands prefixes "[TEST] " to a test-only command's description.
      const descMax = testOnly ? 93 : 100;
      need(bag, description.length > 0 && description.length <= descMax, `${path}.description`, `Command description must be 1 to ${descMax} characters`);
      const rawOptions = Array.isArray(raw.options) ? raw.options : [];
      need(bag, rawOptions.length <= LIMITS.optionsMax, `${path}.options`, `At most ${LIMITS.optionsMax} options`);
      const options = rawOptions.slice(0, LIMITS.optionsMax).map((o: unknown, i: number) => normOption(o, bag, `${path}.options[${i}]`));
      const names = options.map((o: CommandOptionDef) => o.name);
      need(bag, new Set(names).size === names.length, `${path}.options`, 'Two options share a name');
      const firstOptional = options.findIndex((o: CommandOptionDef) => !o.required);
      const requiredAfter = firstOptional >= 0 && options.slice(firstOptional).some((o: CommandOptionDef) => o.required);
      need(bag, !requiredAfter, `${path}.options`, 'Discord needs required options listed before optional ones');
      return { id, type: 'slashCommand', name, description, options, testOnly, actions, ...common };
    }
    case 'contextMenu': {
      const name = str(raw.name).trim().replace(/\s+/g, ' ');
      need(bag, CONTEXT_MENU_NAME.test(name), `${path}.name`, "A right-click command's name is 1 to 32 letters, numbers, spaces, - _ or '");
      need(bag, name !== MOD_TOOLS_NAME, `${path}.name`, `"${MOD_TOOLS_NAME}" is reserved for the bot's staff tools; pick another name`);
      const target = CONTEXT_TARGETS.includes(raw.target) ? raw.target : 'message';
      return { id, type: 'contextMenu', name, target, testOnly: raw.testOnly !== false, actions, ...common };
    }
    case 'message': {
      const mode = MATCH_MODES.includes(raw.mode) ? raw.mode : 'contains';
      const text = str(raw.text);
      need(bag, text.length > 0, `${path}.text`, 'Enter the text to match');
      if (mode === 'regex') {
        need(bag, text.length <= LIMITS.regexMax, `${path}.text`, `A pattern is at most ${LIMITS.regexMax} characters`);
        try {
          new RegExp(text);
        } catch {
          bag.errors.push({ path: `${path}.text`, message: 'This is not a valid regular expression' });
        }
      }
      return {
        id, type: 'message', mode, text,
        caseSensitive: raw.caseSensitive === true,
        ignoreBots: raw.ignoreBots !== false,
        channelId: optStr(raw.channelId),
        actions,
        ...common,
      };
    }
    case 'memberJoin':
      return { id, type: 'memberJoin', actions, ...common };
    case 'reaction': {
      const emoji = str(raw.emoji).trim();
      need(bag, emoji.length <= EMOJI_MAX, `${path}.emoji`, `An emoji is at most ${EMOJI_MAX} characters`);
      return {
        id, type: 'reaction', change: raw.change === 'removed' ? 'removed' : 'added',
        emoji: emoji.slice(0, EMOJI_MAX), channelId: optStr(raw.channelId), ignoreBots: raw.ignoreBots !== false, actions, ...common,
      };
    }
    case 'messageDeleted':
      return { id, type: 'messageDeleted', channelId: optStr(raw.channelId), ignoreBots: raw.ignoreBots !== false, actions, ...common };
    case 'memberUpdate': {
      const change = MEMBER_CHANGES.includes(raw.change) ? raw.change : 'roleAdded';
      const roleId = change === 'nickname' ? undefined : optStr(raw.roleId);
      need(bag, !roleId || SNOWFLAKE.test(roleId), `${path}.roleId`, 'Pick a role');
      return { id, type: 'memberUpdate', change, ...(roleId ? { roleId } : {}), actions, ...common };
    }
    case 'channelDeleted':
    case 'memberLeave':
    case 'botStarted':
      if (common.access) {
        bag.warnings.push({ path: `${path}.access`, message: 'Who may use it does not apply to this trigger, since no member starts it, so it was left off' });
        delete common.access;
      }
      return { id, type: raw.type, actions, ...common };
    case 'button': {
      const buttonId = str(raw.buttonId);
      need(bag, BUTTON_ID.test(buttonId), `${path}.buttonId`, 'Button id must be 1 to 32 lowercase letters, digits or dashes');
      return { id, type: 'button', buttonId, actions, ...common };
    }
    case 'menu': {
      const menuId = str(raw.menuId);
      need(bag, BUTTON_ID.test(menuId), `${path}.menuId`, 'Menu name must be 1 to 32 lowercase letters, digits or dashes');
      return { id, type: 'menu', menuId, actions, ...common };
    }
    case 'panelOpened':
    case 'panelButton': {
      const panelId = str(raw.panelId).toLowerCase();
      need(bag, panelId.length > 0, `${path}.panelId`, 'Pick the panel');
      if (raw.type === 'panelOpened') return { id, type: 'panelOpened', panelId, actions, ...common };
      const buttonId = str(raw.buttonId);
      need(bag, BUTTON_ID.test(buttonId), `${path}.buttonId`, 'Button id must be 1 to 32 lowercase letters, digits or dashes');
      return { id, type: 'panelButton', panelId, buttonId, actions, ...common };
    }
    case 'timer':
    case 'schedule': {
      if (common.access) {
        bag.warnings.push({ path: `${path}.access`, message: 'Who may use it does not apply to a run that time starts, so it was left off' });
        delete common.access;
      }
      if (raw.type === 'timer') {
        const timerId = str(raw.timerId);
        need(bag, BUTTON_ID.test(timerId), `${path}.timerId`, 'Planned run name must be 1 to 32 lowercase letters, digits or dashes');
        return { id, type: 'timer', timerId, actions, ...common };
      }
      const minutes = Number(raw.minutes);
      const ok = Number.isInteger(minutes) && minutes >= LIMITS.scheduleMinutesMin && minutes <= LIMITS.scheduleMinutesMax;
      need(bag, ok, `${path}.minutes`, `Every ${LIMITS.scheduleMinutesMin} to ${LIMITS.scheduleMinutesMax} minutes (a week)`);
      return { id, type: 'schedule', minutes: ok ? minutes : Math.max(LIMITS.scheduleMinutesMin, Math.min(LIMITS.scheduleMinutesMax, Math.round(minutes) || 60)), actions, ...common };
    }
    case 'form': {
      const formId = str(raw.formId);
      need(bag, BUTTON_ID.test(formId), `${path}.formId`, 'Form name must be 1 to 32 lowercase letters, digits or dashes');
      const title = str(raw.title);
      need(bag, title.length > 0, `${path}.title`, 'Give the form a title');
      maxLen(bag, title, LIMITS.formTitleMax, `${path}.title`, 'Form title');
      const rawFields = Array.isArray(raw.fields) ? raw.fields : [];
      need(bag, rawFields.length > 0, `${path}.fields`, 'A form needs at least one field');
      need(bag, rawFields.length <= LIMITS.formFieldsMax, `${path}.fields`, `Discord allows at most ${LIMITS.formFieldsMax} fields in a form`);
      const fields = rawFields.slice(0, LIMITS.formFieldsMax).map((f: unknown, i: number) => normFormField(f, bag, `${path}.fields[${i}]`));
      const ids = fields.map((f: FormFieldDef) => f.id);
      need(bag, new Set(ids).size === ids.length, `${path}.fields`, 'Two fields share a name');
      return { id, type: 'form', formId, title, fields, actions, ...common };
    }
    default:
      bag.errors.push({ path, message: `Unknown trigger type "${String(raw.type)}"` });
      return null;
  }
}

function normVariable(raw: unknown, bag: Bag, path: string): VariableDef {
  const v = isObj(raw) ? raw : {};
  const name = str(v.name);
  need(bag, VAR_NAME.test(name), `${path}.name`, 'Variable name must be letters, digits or _ (starting with a letter)');
  const def = typeof v.default === 'number' && Number.isFinite(v.default) ? v.default : str(v.default);
  return { name, scope: SCOPES.includes(v.scope) ? v.scope : 'guild', default: def };
}

/** Walks every block list of a trigger, depth first. */
export function forEachBlock(blocks: Block[], fn: (b: Block) => void): void {
  for (const b of blocks) {
    fn(b);
    if (b.type === 'if' || b.type === 'findRecords') {
      forEachBlock(b.then, fn);
      forEachBlock(b.else ?? [], fn);
    }
    if (b.type === 'addRecord' || b.type === 'changeRecord') forEachBlock(b.else ?? [], fn);
    if (b.type === 'repeat') forEachBlock(b.then, fn);
    if (b.type === 'cooldown') forEachBlock(b.else ?? [], fn);
  }
}

/** Ids the web UI's routes use as path words. */
const RESERVED_IDS = ['catalog', 'guild-info'];

export function validatePlugin(input: unknown): ValidationResult {
  const bag: Bag = { errors: [], warnings: [] };
  const raw = isObj(input) ? input : {};
  if (!isObj(input)) bag.errors.push({ path: '', message: 'A plugin must be a JSON object' });

  const formatVersion = raw.formatVersion === undefined ? PLUGIN_FORMAT_VERSION : Number(raw.formatVersion);
  need(bag, formatVersion === PLUGIN_FORMAT_VERSION, 'formatVersion', `Only plugin format ${PLUGIN_FORMAT_VERSION} is supported`);

  const id = str(raw.id).toLowerCase();
  need(bag, PLUGIN_ID.test(id), 'id', 'Plugin id must be 1 to 32 lowercase letters, digits or dashes, not starting or ending with a dash');
  need(bag, !RESERVED_IDS.includes(id), 'id', `"${id}" is reserved by Plugin Studio; pick another id`);
  const name = str(raw.name);
  need(bag, name.length > 0, 'name', 'Give the plugin a name');
  maxLen(bag, name, LIMITS.nameMax, 'name', 'Name');
  const description = str(raw.description);
  maxLen(bag, description, LIMITS.descriptionMax, 'description', 'Description');

  const rawVars = Array.isArray(raw.variables) ? raw.variables : [];
  need(bag, rawVars.length <= LIMITS.variablesMax, 'variables', `At most ${LIMITS.variablesMax} variables`);
  const variables = rawVars.slice(0, LIMITS.variablesMax).map((v: unknown, i: number) => normVariable(v, bag, `variables[${i}]`));
  const varNames = variables.map((v: VariableDef) => v.name);
  need(bag, new Set(varNames).size === varNames.length, 'variables', 'Two variables share a name');

  const rawCollections = Array.isArray(raw.collections) ? raw.collections : [];
  need(bag, rawCollections.length <= LIMITS.collectionsMax, 'collections', `At most ${LIMITS.collectionsMax} lists`);
  const collections = rawCollections.slice(0, LIMITS.collectionsMax).map((c: unknown, i: number) => normCollection(c, bag, `collections[${i}]`));
  const collectionNames = collections.map((c: CollectionDef) => c.name);
  need(bag, new Set(collectionNames).size === collectionNames.length, 'collections', 'Two lists share a name');

  const rawSettings = Array.isArray(raw.settings) ? raw.settings : [];
  need(bag, rawSettings.length <= LIMITS.settingsMax, 'settings', `At most ${LIMITS.settingsMax} settings`);
  const settings = rawSettings.slice(0, LIMITS.settingsMax).map((x: unknown, i: number) => normSetting(x, bag, `settings[${i}]`));
  const settingIds = settings.map((x: PluginSettingDef) => x.id);
  need(bag, new Set(settingIds).size === settingIds.length, 'settings', 'Two settings share an id');
  const settingOf = (id: string) => settings.find((x: PluginSettingDef) => x.id === id);

  const rawPanels = Array.isArray(raw.panels) ? raw.panels : [];
  need(bag, rawPanels.length <= LIMITS.panelsMax, 'panels', `At most ${LIMITS.panelsMax} panels`);
  const panels = rawPanels.slice(0, LIMITS.panelsMax).map((x: unknown, i: number) => normPanel(x, bag, `panels[${i}]`));
  const panelIds = panels.map((x: PanelDef) => x.id);
  need(bag, new Set(panelIds).size === panelIds.length, 'panels', 'Two panels share an id');
  const ownFlows = Array.isArray(raw.flows) ? raw.flows : [];
  const ownTriggers = Array.isArray(raw.triggers) ? raw.triggers : [];
  // An old panel is upgraded only when its flows and triggers fit under the caps, so a later save never meets a cap
  // the owner did not pass; one that does not fit stays in the old format, and the warning says what to remove.
  const upgraded = { flows: [] as unknown[], triggers: [] as unknown[] };
  const keptOld = new Set<string>();
  panels.forEach((panel: PanelDef, i: number) => {
    if (!panel.pages) return;
    const up = upgradeLegacyPanel(panel);
    const flowCount = Math.min(ownFlows.length, LIMITS.flowsMax) + upgraded.flows.length + up.flows.length;
    const triggerCount = Math.min(ownTriggers.length, LIMITS.triggersMax) + upgraded.triggers.length + up.triggers.length;
    if (flowCount <= LIMITS.flowsMax && triggerCount <= LIMITS.triggersMax) {
      upgraded.flows.push(...up.flows);
      upgraded.triggers.push(...up.triggers);
      return;
    }
    keptOld.add(panel.id);
    const over = [
      triggerCount > LIMITS.triggersMax ? `${triggerCount - LIMITS.triggersMax} trigger${triggerCount - LIMITS.triggersMax === 1 ? '' : 's'}` : '',
      flowCount > LIMITS.flowsMax ? `${flowCount - LIMITS.flowsMax} flow${flowCount - LIMITS.flowsMax === 1 ? '' : 's'}` : '',
    ].filter(Boolean).join(' and ');
    bag.warnings.push({
      path: `panels[${i}]`,
      message: `Panel "${panel.name || panel.id}" is in an old format and shows nothing until it changes to the new one, which needs ${up.triggers.length} triggers and ${up.flows.length} flows. A plugin can have ${LIMITS.triggersMax} triggers and ${LIMITS.flowsMax} flows, so remove ${over} from this plugin and save it; the panel changes on that save.`,
    });
  });
  panels.forEach((panel: PanelDef, i: number) => {
    (panel.pages ?? []).forEach((pg, k) => {
      if (!pg.list || !pg.list.collection) return;
      const c = collections.find((x: CollectionDef) => x.name === pg.list!.collection);
      const at = `panels[${i}].pages[${k}].list`;
      if (!c) {
        bag.errors.push({ path: at, message: `List "${pg.list.collection}" is not declared; add it under Saved lists` });
        return;
      }
      const has = (f: string) => c.fields.some(x => x.name === f);
      for (const m of pg.list.match) if (m.field && !has(m.field)) bag.errors.push({ path: at, message: `List "${c.name}" has no field "${m.field}"` });
      if (pg.list.sortBy && !has(pg.list.sortBy)) bag.errors.push({ path: at, message: `List "${c.name}" has no field "${pg.list.sortBy}"` });
    });
  });

  for (const panel of panels) if (!keptOld.has(panel.id)) delete panel.pages;
  need(bag, ownFlows.length <= LIMITS.flowsMax, 'flows', `At most ${LIMITS.flowsMax} flows`);
  const rawFlows = [...ownFlows.slice(0, LIMITS.flowsMax), ...upgraded.flows];
  const flows: FlowDef[] = rawFlows.map((x: unknown, i: number) => normFlow(x, bag, `flows[${i}]`));
  const flowIds = flows.map(x => x.id);
  need(bag, new Set(flowIds).size === flowIds.length, 'flows', 'Two flows share an id');
  const rawPages = Array.isArray(raw.pages) ? raw.pages : [];
  need(bag, rawPages.length <= LIMITS.editorPagesMax, 'pages', `At most ${LIMITS.editorPagesMax} pages`);
  const pages: PageDef[] = rawPages.slice(0, LIMITS.editorPagesMax).map((x: unknown, i: number) => normPage(x, bag, `pages[${i}]`));

  need(bag, ownTriggers.length <= LIMITS.triggersMax, 'triggers', `At most ${LIMITS.triggersMax} triggers`);
  const triggers = [...ownTriggers.slice(0, LIMITS.triggersMax), ...upgraded.triggers]
    .map((t: unknown, i: number) => normTrigger(t, bag, `triggers[${i}]`))
    .filter((t: Trigger | null): t is Trigger => t !== null);

  const triggerIds = triggers.map((t: Trigger) => t.id);
  need(bag, new Set(triggerIds).size === triggerIds.length, 'triggers', 'Two triggers share an id');
  const commandNames = triggers.filter((t: Trigger) => t.type === 'slashCommand' || t.type === 'contextMenu').map((t: any) => t.name);
  need(bag, new Set(commandNames).size === commandNames.length, 'triggers', 'Two commands share a name');
  for (const target of CONTEXT_TARGETS) {
    const count = triggers.filter((t: Trigger) => t.type === 'contextMenu' && t.target === target).length;
    need(bag, count <= LIMITS.contextMenusMax, 'triggers', `Discord takes at most ${LIMITS.contextMenusMax} right-click commands on ${target === 'user' ? 'members' : 'messages'}`);
  }
  const buttonTriggers = new Set(triggers.filter((t: Trigger) => t.type === 'button').map((t: any) => t.buttonId));
  need(bag, buttonTriggers.size === triggers.filter((t: Trigger) => t.type === 'button').length, 'triggers', 'Two button triggers share a button id');
  const menuTriggers = new Set(triggers.filter((t: Trigger) => t.type === 'menu').map((t: any) => t.menuId));
  need(bag, menuTriggers.size === triggers.filter((t: Trigger) => t.type === 'menu').length, 'triggers', 'Two menu triggers share a menu name');
  const timerTriggers = triggers.filter((t: Trigger) => t.type === 'timer').map((t: any) => t.timerId as string);
  need(bag, new Set(timerTriggers).size === timerTriggers.length, 'triggers', 'Two Planned time reached triggers share a name');
  const forms = new Set(triggers.filter((t: Trigger) => t.type === 'form').map((t: any) => t.formId));
  need(bag, forms.size === triggers.filter((t: Trigger) => t.type === 'form').length, 'triggers', 'Two forms share a name');
  const panelOf = (id: string) => panels.find((x: PanelDef) => x.id === id);
  const panelButtons = new Set<string>();
  const panelOpens = new Set<string>();
  triggers.forEach((t: Trigger, i: number) => {
    if (t.type !== 'panelOpened' && t.type !== 'panelButton') return;
    const panel = panelOf(t.panelId);
    if (t.panelId && !panel) bag.errors.push({ path: `triggers[${i}].panelId`, message: `Panel "${t.panelId}" does not exist; pick a panel or make one in a Panel opened trigger` });
    if (t.type === 'panelOpened') {
      if (panelOpens.has(t.panelId)) bag.errors.push({ path: `triggers[${i}]`, message: `Panel "${panel?.name ?? t.panelId}" already has a Panel opened trigger` });
      panelOpens.add(t.panelId);
      return;
    }
    const key = `${t.panelId}/${t.buttonId}`;
    if (panelButtons.has(key)) bag.errors.push({ path: `triggers[${i}]`, message: `Two triggers of panel "${panel?.name ?? t.panelId}" share button "${t.buttonId}"` });
    panelButtons.add(key);
  });
  panels.forEach((panel: PanelDef, i: number) => {
    if (!panelOpens.has(panel.id) && !keptOld.has(panel.id)) bag.errors.push({ path: `panels[${i}]`, message: `Panel "${panel.name || panel.id}" needs a Panel opened trigger to show anything` });
    if (id.length + panel.id.length > LIMITS.panelKeyMax) bag.errors.push({ path: `panels[${i}].id`, message: `Panel id "${panel.id}" is too long for this plugin: the plugin id and the panel id can have ${LIMITS.panelKeyMax} characters together` });
  });

  const checkList = (src: ListChoices, at: string) => {
    const c = collections.find((x: CollectionDef) => x.name === src.collection);
    if (!c) {
      bag.errors.push({ path: at, message: `List "${src.collection}" is not declared; add it under Saved lists` });
      return;
    }
    const has = (f: string) => c.fields.some((x: { name: string }) => x.name === f);
    for (const m of src.match ?? []) if (m.field && !has(m.field) && !RECORD_KEYS.includes(m.field)) bag.errors.push({ path: at, message: `List "${c.name}" has no field "${m.field}"` });
    if (src.sortBy && !has(src.sortBy)) bag.errors.push({ path: at, message: `List "${c.name}" has no field "${src.sortBy}"` });
    for (const m of `${src.label} ${src.value ?? ''} ${src.description ?? ''}`.matchAll(/\{record\.([A-Za-z0-9_]+)\}/g)) {
      if (!has(m[1]) && !['id', 'by', 'number'].includes(m[1])) bag.errors.push({ path: at, message: `List "${c.name}" has no field "${m[1]}"` });
    }
  };

  triggers.forEach((t: Trigger, i: number) => {
    if (t.type === 'form') t.fields.forEach((f, k) => { if (f.fromList) checkList(f.fromList, `triggers[${i}].fields[${k}]`); });
    const flowIndex = t.flow ? flows.findIndex(f => f.id === t.flow) : -1;
    if (t.flow && flowIndex < 0) bag.errors.push({ path: `triggers[${i}].flow`, message: `Flow "${t.flow}" does not exist` });
    const flow = flowIndex >= 0 ? flows[flowIndex] : undefined;
    const acts = flow ? flow.actions : t.actions;
    const at = flow ? `flows[${flowIndex}]` : `triggers[${i}]`;
    if (flow) {
      for (const c of checkInputs(t, flow)) {
        if (c.status === 'ok') continue;
        const issue = { path: `triggers[${i}].fill.${c.input.name}`, message: c.message ?? 'This input is not filled' };
        if (c.status === 'missing') bag.warnings.push(issue);
        else bag.errors.push(issue);
      }
      for (const token of triggerTokensUsed(flow.actions)) {
        if (!triggerGives(t, token)) {
          bag.warnings.push({ path: `triggers[${i}]`, message: `Flow "${flow.name || flow.id}" uses {${token.name ? `${token.kind}.${token.name}` : token.kind}}, which this trigger does not give; make it an input so every trigger can fill it` });
        }
      }
    }
    const starters = flow ? triggers.filter((x: Trigger) => x.flow === flow.id) : [t];
    const panelIds = [...new Set(starters.flatMap((x: Trigger) => (x.type === 'panelOpened' || x.type === 'panelButton' ? [x.panelId] : [])))];
    const hasButton = (buttonId: string) => panelIds.some(id => panelButtons.has(`${id}/${buttonId}`));
    const inPanel = PANEL_TRIGGERS.includes(t.type);
    forEachBlock(acts, b => {
      if (PANEL_BLOCKS.includes(b.type) && !inPanel && t.type !== 'form') {
        bag.errors.push({ path: at, message: flow ? `Panel blocks only work when a panel starts the flow, and trigger "${t.id}" is not a panel trigger` : 'Panel blocks only work in a Panel opened or Panel button pressed trigger' });
      }
      if (PANEL_BLOCKS.includes(b.type) && t.type === 'form') {
        bag.warnings.push({ path: at, message: `Form "${t.formId}" shows a panel page, so open it from a panel button; opened anywhere else it stops at that block` });
      }
      if (b.type === 'reply' && inPanel) {
        bag.errors.push({ path: at, message: 'A panel has nothing to reply to; use Show panel page' });
      }
      if (b.type === 'showPage') {
        if (messageMenus(b).length) bag.errors.push({ path: at, message: 'Panel pages take buttons for now; move the menu to a message' });
        if (!isModern(b) && messageRows(b).length > 4) bag.warnings.push({ path: at, message: 'The panel adds a row of its own buttons, so a page has room for 4 rows' });
        for (const button of messageButtons(b)) {
          if (button.buttonId && !hasButton(button.buttonId)) {
            bag.warnings.push({ path: at, message: `Panel button "${button.buttonId}" has no Panel button pressed trigger, so pressing it does nothing` });
          }
          if (button.buttonId && button.value) {
            const valueMax = button.value.includes('{') ? CARRIED_VALUE_MAX : button.value.length;
            const tight = panelIds.find(pid => button.buttonId!.length + 1 + valueMax > panelButtonRoom(panelKey(id, pid)));
            if (tight !== undefined) {
              bag.warnings.push({ path: at, message: `Panel button "${button.buttonId}" may lose the value it carries on panel "${panelOf(tight)?.name || tight}": Discord takes 100 characters for the plugin id, panel id, button id and value together. Shorten the button id or the panel id.` });
            }
          }
        }
      }
      if (b.type === 'showList' && b.openButton && !hasButton(b.openButton)) {
        bag.warnings.push({ path: at, message: `The list's Open button "${b.openButton}" has no Panel button pressed trigger, so pressing it does nothing` });
      }
      if (b.type === 'openPanel') {
        if (b.panelId && !panelOf(b.panelId)) bag.errors.push({ path: at, message: `Panel "${b.panelId}" does not exist; pick a panel or make one in a Panel opened trigger` });
        if (!PANEL_OPENERS.includes(t.type) && !inPanel) bag.warnings.push({ path: at, message: 'Only a command, button or menu can open a panel' });
      }
      if (b.type === 'setVariable' && b.name && !varNames.includes(b.name)) {
        bag.errors.push({ path: at, message: `Variable "${b.name}" is not declared` });
      }
      if (b.type === 'reply' || b.type === 'sendMessage' || b.type === 'sendDM' || b.type === 'editMessage' || b.type === 'replyToMessage') {
        for (const button of messageButtons(b)) {
          if (button.buttonId && !buttonTriggers.has(button.buttonId)) {
            bag.warnings.push({ path: at, message: `Button "${button.buttonId}" has no button trigger, so pressing it does nothing` });
          }
        }
        for (const menu of messageMenus(b)) {
          if (menu.menuId && !menuTriggers.has(menu.menuId)) {
            bag.warnings.push({ path: at, message: `Menu "${menu.menuId}" has no menu trigger, so picking a choice does nothing` });
          }
        }
        if (b.type === 'sendDM' && (messageButtons(b).some(x => x.style !== 'link') || messageMenus(b).length)) {
          bag.warnings.push({ path: at, message: 'Buttons and menus are left off a DM, since pressing them there would not reach this server' });
        }
      }
      if ('collection' in b && b.collection) {
        const c = collections.find((x: CollectionDef) => x.name === b.collection);
        if (!c) bag.errors.push({ path: at, message: `List "${b.collection}" is not declared; add it under Saved lists` });
        else {
          const has = (f: string) => c.fields.some((x: { name: string }) => x.name === f);
          const missing = (f: string) => bag.errors.push({ path: at, message: `List "${c.name}" has no field "${f}"` });
          if (b.type === 'addRecord') Object.keys(b.values).filter(f => !has(f)).forEach(missing);
          if (b.type === 'addRecord') (b.unless ?? []).filter(m => m.field && !has(m.field) && !RECORD_KEYS.includes(m.field)).forEach(m => missing(m.field));
          if (b.type === 'findRecords' || b.type === 'countRecords' || b.type === 'showList' || b.type === 'changeRecords') b.match.filter(m => m.field && !has(m.field) && !RECORD_KEYS.includes(m.field)).forEach(m => missing(m.field));
          if ((b.type === 'findRecords' || b.type === 'showList') && b.sortBy && !has(b.sortBy)) missing(b.sortBy);
          if ((b.type === 'changeRecord' || b.type === 'changeRecords') && b.field) {
            if (!has(b.field)) missing(b.field);
            else if (b.op !== 'set' && c.fields.find((x: { name: string; type: string }) => x.name === b.field)?.type !== 'number') {
              bag.errors.push({ path: at, message: `Only a number field can be added to or taken away from; "${b.field}" is not one` });
            }
          }
        }
      }
      if (b.type === 'reply' && t.type === 'memberJoin') {
        bag.warnings.push({ path: at, message: 'A member join has nothing to reply to; use Send message instead' });
      } else if (b.type === 'reply' && EVENT_TRIGGERS.includes(t.type)) {
        bag.warnings.push({ path: at, message: t.type === 'reaction' ? 'A reaction has nothing to reply to; use Send message or Reply to a message instead' : 'This trigger has nothing to reply to; use Send message instead' });
      }
      if ((t.type === 'channelDeleted' || t.type === 'botStarted') && (b.type === 'sendDM' || (b.type === 'cooldown' && b.per === 'member'))) {
        bag.errors.push({ path: at, message: b.type === 'sendDM' ? 'This trigger has no member to send a direct message to' : 'This trigger has no member, so its wait must be for the whole server' });
      }
      if ((b.type === 'editMessage' || b.type === 'replyToMessage' || b.type === 'deleteMessage' || b.type === 'removeButtons') && /\{message\.(link|id)\}/.test(b.target) && !hasMessage(t)) {
        bag.errors.push({ path: at, message: flow ? `Trigger "${t.id}" starts this flow and has no message of its own; keep the message with an earlier block or save its link in a list` : 'This trigger has no message of its own; keep the message with an earlier block or save its link in a list' });
      }
      if (b.type === 'reply' && TIME_TRIGGERS.includes(t.type)) {
        bag.warnings.push({ path: at, message: 'A run that time starts has nothing to reply to; use Send message instead' });
      }
      if (t.type === 'schedule' && (b.type === 'sendDM' || (b.type === 'cooldown' && b.per === 'member'))) {
        bag.errors.push({ path: at, message: b.type === 'sendDM' ? 'A run every few minutes has no member to send a direct message to' : 'A run every few minutes has no member, so its wait must be for the whole server' });
      }
      if ((b.type === 'planRun' || b.type === 'cancelRun') && b.timerId && !timerTriggers.includes(b.timerId)) {
        bag.errors.push({ path: at, message: `No Planned time reached trigger is named "${b.timerId}"; add one or pick another` });
      }
      if (b.type === 'returnForm' && t.type !== 'form') {
        bag.errors.push({ path: at, message: flow ? `Trigger "${t.id}" starts this flow and is not a form; Send the form back only works after a form is sent` : 'Send the form back only works after a form is sent' });
      }
      if ('layout' in b || 'rows' in b || 'parts' in b || 'content' in b || 'embeds' in b) {
        for (const src of listSources(b as MessageParts)) checkList(src, at);
      }
      if (b.type === 'showForm') {
        if (b.formId && !forms.has(b.formId)) bag.errors.push({ path: at, message: `Form "${b.formId}" is not defined; add a "Form submitted" trigger for it` });
        if (!FORM_OPENERS.includes(t.type)) {
          bag.errors.push({ path: at, message: t.type === 'form' ? 'A form cannot open another form' : flow ? `Only a command, button, menu or panel button can open a form, and trigger "${t.id}" starts this flow` : 'Only a command, button, menu or panel button can open a form' });
        }
      }
    });
    if (FORM_OPENERS.includes(t.type)) {
      const firstAnswer = acts.findIndex(b => b.type === 'reply' || b.type === 'wait');
      const form = acts.findIndex(b => b.type === 'showForm');
      if (form >= 0 && firstAnswer >= 0 && firstAnswer < form) {
        bag.warnings.push({ path: `${at}.actions[${form}]`, message: 'Open a form must come before any Reply or Wait, or Discord will refuse it' });
      }
    }
  });

  flows.forEach((f, k) => {
    if (!triggers.some((t: Trigger) => t.flow === f.id)) bag.warnings.push({ path: `flows[${k}]`, message: `No trigger starts flow "${f.name || f.id}"` });
  });
  const unknownSettings = (thing: unknown, at: string) => {
    for (const name of settingsUsed(JSON.stringify(thing))) {
      if (!settingOf(name)) bag.warnings.push({ path: at, message: `{setting.${name}} is not a setting of this plugin; add it under Settings` });
    }
  };
  flows.forEach((f, k) => unknownSettings(f.actions, `flows[${k}]`));
  triggers.forEach((t: Trigger, i: number) => {
    unknownSettings({ ...t, access: undefined }, `triggers[${i}]`);
    const rs = t.access?.rolesSetting;
    if (!rs) return;
    const def = settingOf(rs);
    if (!def) bag.errors.push({ path: `triggers[${i}].access`, message: `Setting "${rs}" does not exist; pick a role setting or add one under Settings` });
    else if (!ROLE_SETTINGS.includes(def.type)) bag.errors.push({ path: `triggers[${i}].access`, message: `Setting "${def.label}" is not a role or a role list, so it cannot say who may use this` });
  });
  panels.forEach((panel: PanelDef, i: number) => {
    const rs = panel.access?.rolesSetting;
    if (!rs) return;
    const def = settingOf(rs);
    if (!def) bag.errors.push({ path: `panels[${i}].access`, message: `Setting "${rs}" does not exist; pick a role setting or add one under Settings` });
    else if (!ROLE_SETTINGS.includes(def.type)) bag.errors.push({ path: `panels[${i}].access`, message: `Setting "${def.label}" is not a role or a role list, so it cannot say who may open this panel` });
  });
  const pageIds = pages.map(x => x.id);
  [...triggers.map((t: Trigger, i: number) => ({ page: t.page, at: `triggers[${i}].page` })), ...flows.map((f, k) => ({ page: f.page, at: `flows[${k}].page` }))]
    .forEach(x => { if (x.page && !pageIds.includes(x.page)) bag.warnings.push({ path: x.at, message: `Page "${x.page}" does not exist; it shows on the first page` }); });

  const plugin: PluginDef = {
    formatVersion: PLUGIN_FORMAT_VERSION,
    id,
    name,
    description,
    author: optStr(raw.author),
    enabled: raw.enabled !== false,
    variables,
    collections,
    panels,
    ...(flows.length ? { flows } : {}),
    ...(pages.length ? { pages } : {}),
    ...(settings.length ? { settings } : {}),
    triggers,
    createdAt: optStr(raw.createdAt),
    updatedAt: optStr(raw.updatedAt),
  };

  const size = JSON.stringify(plugin).length;
  need(bag, size <= LIMITS.pluginBytesMax, '', `The plugin is ${size} bytes; the limit is ${LIMITS.pluginBytesMax}`);

  const uniq = (list: ValidationIssue[]) => list.filter((x, n) => list.findIndex(y => y.path === x.path && y.message === x.message) === n);
  const errors = uniq(bag.errors);
  return { ok: errors.length === 0, errors, warnings: uniq(bag.warnings), plugin };
}

/** The saved lists a message draws menus or buttons from. */
function listSources(m: MessageParts): ListChoices[] {
  return [...messageMenus(m).flatMap(x => (x.fromList ? [x.fromList] : [])), ...listRows(m)];
}

function listRows(m: MessageParts): ListChoices[] {
  const out: ListChoices[] = [];
  const visit = (parts: MessagePart[]) => {
    for (const p of parts) {
      if (p.type === 'row' && p.listButtons) out.push(p.listButtons);
      if (p.type === 'container') visit(p.parts ?? []);
    }
  };
  if (isModern(m)) visit(m.parts ?? []);
  else for (const r of messageRows(m)) if (r.listButtons) out.push(r.listButtons);
  return out;
}
