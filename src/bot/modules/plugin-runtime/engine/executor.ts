import * as vm from 'vm';
import {
  Block, BlockType, ButtonDef, CollectionDef, ConditionOp, EmbedDef, FormAnswers, FormFieldDef, FormTrigger, ListChoices, MenuChoiceDef, MenuDef, MessagePart, MessageParts, MessageRef, NotifyKind, OutButton, OutEmbed, OutForm, OutFormField, OutList, OutMenu, OutMessage, OutPart, OutRow, RowDef, PanelPermission, PluginDef, RecordMatch, SettingValues, StoredRecord, Trigger, TriggerAccess, VariableDef,
} from './types';
import { renderTemplate, TemplateData } from './template';
import { actionsOf, CARRIED_VALUE, flowOf, resolveInputs } from './flows';
import { BUTTON_PREFIX, FORM_PREFIX, LIMITS, MENU_PREFIX } from './limits';
import { isModern, messageEmbeds, messageLink, messageRows, readMessageRef, sentData } from './message';
import { plainLabel } from './panels';
import { idsIn, settingData } from './settings';
import { calculate, joinText, readNumber } from './math';
import { formatDuration, readDuration, readTime, timeData } from './time';
import { CHOICE_KINDS, checkAnswers, choiceCap, cleanAnswers, draftCustomId, FormProblem, formData, kindOf, MENTION_KINDS, problemText } from './forms';

/**
 * What the executor needs from the outside world. The Discord side lives in
 * runtime/discordHost.ts; tests pass a fake.
 */
/** Saved records for the plugin that runs, in the server it runs in. */
export interface RecordHost {
  list(collection: string): Promise<StoredRecord[]>;
  /** Throws when the collection is full. */
  add(collection: string, by: string, values: Record<string, string | number>): Promise<StoredRecord>;
  /** Changes one record in place; null when there is no record with that id. */
  change(collection: string, id: number, change: (values: Record<string, string | number>) => Record<string, string | number>): Promise<StoredRecord | null>;
  remove(collection: string, id: number): Promise<boolean>;
  /** Changes every record keep accepts in one save, so no other run comes between; the changed records. */
  changeMany?(collection: string, keep: (r: StoredRecord) => boolean, change: (values: Record<string, string | number>) => Record<string, string | number>): Promise<StoredRecord[]>;
  /** Adds the record unless one passes clash, in one save; the record that clashed otherwise. */
  addUnless?(collection: string, by: string, values: Record<string, string | number>, clash: (r: StoredRecord) => boolean): Promise<{ added: StoredRecord } | { existing: StoredRecord }>;
}

/** Where a run started from a panel puts what the panel shows. */
export interface PanelOutput {
  page(message: OutMessage): void;
  list(list: OutList): void;
  notify(kind: NotifyKind, text: string, title?: string): void;
  /** The run stopped for the member who started it alone: the text they read when the run showed nothing itself. */
  stopped(text: string): void;
  close(): void;
  /** The custom id of a button on a panel page. */
  buttonId(buttonId: string, value?: string): string;
  /** Shows another of this plugin's panels in place of this one. */
  open(panelId: string): Promise<void>;
}

/** A run of a Planned time reached trigger, saved until its time. */
export interface PlanRequest {
  timerId: string;
  /** When it runs, in ms. */
  at: number;
  value: string;
  userId: string;
  channelId: string;
}

/** Planned runs of the plugin that runs, in the server it runs in. */
export interface TimerHost {
  /** Throws when the plugin has too many planned runs here. */
  plan(request: PlanRequest): Promise<void>;
  /** How many planned runs were removed. */
  cancel(timerId: string, value?: string): Promise<number>;
}

/** Waits between uses for the plugin that runs, in the server it runs in. */
export interface WaitHost {
  /** When the wait ends, in ms; undefined when there is none. */
  until(key: string): Promise<number | undefined>;
  set(key: string, until: number): Promise<void>;
}

/** Answers kept for a member who has to fix a form. */
export interface DraftHost {
  get(formId: string, userId: string): Promise<FormAnswers | undefined>;
  set(formId: string, userId: string, answers: FormAnswers): Promise<void>;
  clear(formId: string, userId: string): Promise<void>;
}

/** Messages the bot sent before, found by where they are. */
export interface MessageHost {
  edit(ref: MessageRef, message: OutMessage): Promise<void>;
  /** A Discord reply to the message; answers where the reply went. */
  replyTo(ref: MessageRef, message: OutMessage, ping: boolean): Promise<MessageRef | void>;
  remove(ref: MessageRef): Promise<void>;
  removeButtons(ref: MessageRef): Promise<void>;
}

export interface RunHost {
  /**
   * Answer what fired the trigger; false when there is nothing to answer (a member join).
   * A host may answer where the answer went, and should when the message asks to be kept.
   */
  reply(message: OutMessage): Promise<boolean | MessageRef>;
  send(channelId: string, message: OutMessage): Promise<void | MessageRef>;
  dm(userId: string, message: OutMessage): Promise<void>;
  addRole(userId: string, roleId: string): Promise<void>;
  removeRole(userId: string, roleId: string): Promise<void>;
  hasRole(userId: string, roleId: string): Promise<boolean>;
  getVar(def: VariableDef, userId: string): Promise<string | number>;
  /** Read, change and store in one step; answers the stored value. */
  updateVar(def: VariableDef, userId: string, change: (current: string | number) => string | number): Promise<string | number>;
  sleep(ms: number): Promise<void>;
  /** Called before a wait, so an interaction can be deferred inside its 3 s window. */
  beforeWait?(): Promise<void>;
  /** Opens a form; false when Discord would refuse it (no interaction, or it was already answered). */
  showForm?(form: OutForm): Promise<boolean>;
  records?: RecordHost;
  /** The name of a member, channel or role by id, for {input.x.name}. */
  nameOf?(kind: 'user' | 'channel' | 'role', id: string): Promise<string | undefined>;
  /** Set when the run was started from a panel. */
  panel?: PanelOutput;
  /** Answers what fired the trigger with one of this plugin's panels; false when there is nothing to answer. */
  openPanel?(panelId: string): Promise<boolean>;
  /** This server's values for the plugin's settings. */
  settings?(): Promise<SettingValues>;
  /** Whether the member has a Discord permission in this server. */
  hasPermission?(userId: string, permission: PanelPermission): Promise<boolean>;
  /** The time now in ms; Date.now() when missing. */
  now?(): number;
  /** A number from 0 up to 1 for random picks; Math.random() when missing. */
  random?(): number;
  timers?: TimerHost;
  waits?: WaitHost;
  messages?: MessageHost;
  drafts?: DraftHost;
}

export interface RunInput {
  plugin: PluginDef;
  trigger: Trigger;
  data: TemplateData;
  /** The member who fired the trigger. */
  userId: string;
  /**
   * Draws a panel again (a list page turn) without changing anything: blocks that save,
   * send, change roles or wait are skipped.
   */
  redraw?: boolean;
  /** For a form trigger: what the member sent, from which the run makes {form.*}. */
  form?: { answers: FormAnswers; names?: Record<string, string> };
}

export interface RunResult {
  ok: boolean;
  steps: number;
  log: string[];
  error?: string;
}

export function buttonCustomId(pluginId: string, buttonId: string, value?: string): string {
  const base = `${BUTTON_PREFIX}_${pluginId}_${buttonId}`;
  return value && CARRIED_VALUE.test(value) ? `${base}_${value}` : base;
}

/** The plugin id, button id and carried value a custom id holds, or null when it is not a plugin button. */
export function parseButtonCustomId(customId: string): { pluginId: string; buttonId: string; value?: string } | null {
  const m = /^plg_([a-z0-9-]{1,32})_([a-z0-9-]{1,32})(?:_([A-Za-z0-9-]{1,25}))?$/.exec(customId);
  return m ? { pluginId: m[1], buttonId: m[2], value: m[3] } : null;
}

export function menuCustomId(pluginId: string, menuId: string): string {
  return `${MENU_PREFIX}_${pluginId}_${menuId}`;
}

export function formCustomId(pluginId: string, formId: string): string {
  return `${FORM_PREFIX}_${pluginId}_${formId}`;
}

/** The plugin id and the menu or form id a custom id carries, or null when it has another prefix. */
export function parseLocalCustomId(customId: string, prefix: string): { pluginId: string; localId: string } | null {
  if (!customId.startsWith(`${prefix}_`)) return null;
  const m = /^([a-z0-9-]{1,32})_([a-z0-9-]{1,32})$/.exec(customId.slice(prefix.length + 1));
  return m ? { pluginId: m[1], localId: m[2] } : null;
}

export function hexToInt(hex: string | undefined): number | undefined {
  if (!hex) return undefined;
  const clean = hex.replace(/^#/, '');
  return /^[0-9a-fA-F]{6}$/.test(clean) ? parseInt(clean, 16) : undefined;
}

/** The one number reader of the engine, as the form's number check and Calculate read numbers. */
const asNumber = (v: string | number): number | null => (typeof v === 'number' ? (Number.isFinite(v) ? v : null) : readNumber(v));

/** Stores numbers as numbers, so {var.x} prints 3 and not "3.0"; "1,000" stays text, since it would print as 1000. */
const normalizeValue = (v: string): string | number => {
  const n = v.includes(',') ? null : asNumber(v);
  return n === null ? v : n;
};

/** Text comparisons used by Check a condition and by record filters; capital letters are ignored. */
export function compare(l: string, op: string, r: string): boolean {
  const ll = l.toLowerCase();
  const rl = r.toLowerCase();
  switch (op) {
    case 'equals': return ll === rl;
    case 'notEquals': return ll !== rl;
    case 'contains': return ll.includes(rl);
    case 'startsWith': return ll.startsWith(rl);
    case 'isEmpty': return l === '';
    case 'isNotEmpty': return l !== '';
    case 'greaterThan':
    case 'lessThan': {
      const a = asNumber(l);
      const b = asNumber(r);
      if (a === null || b === null) return false;
      return op === 'greaterThan' ? a > b : a < b;
    }
    default:
      return false;
  }
}

export const userIdOf = (text: string): string => text.replace(/[<@!>]/g, '').trim();

/** The members and roles a Notify only list names, as mentions or bare ids; bare ids are members. */
export function notifyList(text: string): { users: string[]; roles: string[] } {
  const users: string[] = [];
  const roles: string[] = [];
  for (const m of text.matchAll(/<@(&|!)?(\d{17,20})>|(?<![\d<@&!#:])(\d{17,20})(?![\d>])/g)) {
    const list = m[1] === '&' ? roles : users;
    const id = m[2] ?? m[3];
    if (!list.includes(id) && list.length < LIMITS.notifyMax) list.push(id);
  }
  return { users, roles };
}

/** {record.*} values for one record. */
export function recordData(c: CollectionDef, r: StoredRecord, number?: number): TemplateData {
  const data: TemplateData = { 'record.id': String(r.id), 'record.by': r.by ? `<@${r.by}>` : '' };
  for (const f of c.fields) {
    const v = r.values[f.name];
    if (f.type === 'user') data[`record.${f.name}`] = v ? `<@${v}>` : '';
    else if (f.type === 'time') Object.assign(data, timeData(`record.${f.name}`, typeof v === 'number' && v > 0 ? v : null));
    else data[`record.${f.name}`] = v === undefined ? (f.type === 'number' ? '0' : '') : String(v);
  }
  if (number !== undefined) data['record.number'] = String(number);
  return data;
}

/** Keeps the records every rule matches; rule values are already filled in. "id" and "by" match the record number and who added it. */
export function matchRecords(c: CollectionDef, records: StoredRecord[], rules: Array<{ field: string; op: string; value: string }>, nowSeconds = Math.floor(Date.now() / 1000)): StoredRecord[] {
  const ready = rules.map(rule => {
    if (rule.field === 'id') return { get: (r: StoredRecord) => String(r.id), op: rule.op, value: rule.value.trim().replace(/^#/, '') };
    if (rule.field === 'by') return { get: (r: StoredRecord) => r.by ?? '', op: rule.op, value: userIdOf(rule.value) };
    const f = c.fields.find(x => x.name === rule.field);
    if (!f) throw new Error(`collection "${c.name}" has no field "${rule.field}"`);
    const value = f.type === 'user' ? userIdOf(rule.value) : f.type === 'time' ? String(readTime(rule.value, nowSeconds) ?? rule.value.trim()) : rule.value.trim();
    return { get: (r: StoredRecord) => String(r.values[f.name] ?? '').trim(), op: rule.op, value };
  });
  return records.filter(r => ready.every(rule => compare(rule.get(r), rule.op, rule.value)));
}

/** Blocks a redraw skips, since they change something or answer someone. */
export const REDRAW_SKIPS: BlockType[] = [
  'reply', 'sendMessage', 'sendDM', 'addRole', 'removeRole', 'setVariable', 'addRecord', 'changeRecord', 'changeRecords', 'removeRecord', 'wait', 'showForm', 'notify', 'closePanel', 'openPanel',
  'planRun', 'cancelRun', 'cooldown', 'editMessage', 'replyToMessage', 'deleteMessage', 'removeButtons', 'returnForm',
];

/** Triggers that time starts, with no member or interaction behind them. */
export const TIME_TRIGGERS = ['timer', 'schedule'];
/** Triggers no member starts, so who may use it does not apply. */
export const UNATTENDED_TRIGGERS = [...TIME_TRIGGERS, 'channelDeleted', 'botStarted', 'memberLeave'];
/** Triggers with no interaction: a member who may not use one is not told. */
export const QUIET_TRIGGERS = ['message', 'memberJoin', 'reaction', 'messageDeleted', 'memberUpdate'];
/** Triggers with nothing to reply to, apart from the time ones. */
export const EVENT_TRIGGERS = ['memberJoin', 'reaction', 'messageDeleted', 'channelDeleted', 'memberLeave', 'memberUpdate', 'botStarted'];

/** Blocks that only work in a run started from a panel. */
export const PANEL_BLOCKS: BlockType[] = ['showPage', 'showList', 'notify', 'closePanel'];

const sortKey = (r: StoredRecord, sortBy: string) => asNumber(r.values[sortBy] ?? '') ?? Number.NEGATIVE_INFINITY;

/** Newest first unless told otherwise; highest and lowest go by a number field, then by age. */
export function sortRecords(found: StoredRecord[], sort: string | undefined, sortBy?: string, rand: () => number = Math.random): StoredRecord[] {
  if (sort === 'oldest') return found.sort((x, y) => x.id - y.id);
  if (sort === 'random') {
    for (let i = found.length - 1; i > 0; i--) {
      const j = Math.min(i, Math.floor(rand() * (i + 1)));
      [found[i], found[j]] = [found[j], found[i]];
    }
    return found;
  }
  if (sort === 'newest' || !sortBy || (sort !== 'highest' && sort !== 'lowest')) return found.sort((x, y) => y.id - x.id);
  const key = (r: StoredRecord) => sortKey(r, sortBy);
  return found.sort((x, y) => (sort === 'highest' ? key(y) - key(x) : key(x) - key(y)) || x.id - y.id);
}

/**
 * The records Find in a list shows from a sorted list, each with its place.
 * Going by a number, tied records share a place (1, 1, 3) and, with ties, the ones level with the last one shown come too.
 */
export function pickRecords(found: StoredRecord[], limit: number, sort: string | undefined, sortBy?: string, ties = false): Array<{ record: StoredRecord; rank: number }> {
  const ranked = (sort === 'highest' || sort === 'lowest') && !!sortBy;
  let end = Math.min(limit, found.length);
  if (ranked && ties && end > 0) {
    const last = sortKey(found[end - 1], sortBy!);
    while (end < found.length && end < LIMITS.findLimitMax && sortKey(found[end], sortBy!) === last) end++;
  }
  const out: Array<{ record: StoredRecord; rank: number }> = [];
  for (let i = 0; i < end; i++) {
    const tied = ranked && i > 0 && sortKey(found[i], sortBy!) === sortKey(found[i - 1], sortBy!);
    out.push({ record: found[i], rank: tied ? out[i - 1].rank : i + 1 });
  }
  return out;
}

/** What Change a record and Change every match do to a field; past is set when a limit stops it. */
function fieldChange(field: string, op: 'set' | 'add' | 'subtract', value: string | number, max: number | null = null, min: number | null = null) {
  const state = { past: false };
  const apply = (current: Record<string, string | number>): Record<string, string | number> => {
    if (op === 'set') return { ...current, [field]: value };
    const base = asNumber(current[field] ?? 0) ?? 0;
    const next = op === 'add' ? base + (value as number) : base - (value as number);
    if ((max !== null && next > max) || (min !== null && next < min)) {
      state.past = true;
      return current;
    }
    return { ...current, [field]: next };
  };
  return { apply, state };
}

class StopRun {}

class Run {
  steps = 0;
  waited = 0;
  log: string[] = [];
  data: TemplateData;

  constructor(private input: RunInput, private host: RunHost) {
    this.data = { ...input.data };
  }

  private varDef(name: string): VariableDef | undefined {
    return this.input.plugin.variables.find(v => v.name === name);
  }

  resolveVar = async (name: string): Promise<string | undefined> => {
    const def = this.varDef(name);
    if (!def) return undefined;
    return String(await this.host.getVar(def, this.input.userId));
  };

  rand = (): number => {
    const n = this.host.random?.() ?? Math.random();
    return Number.isFinite(n) && n >= 0 && n < 1 ? n : 0;
  };

  render = (text: string | undefined): Promise<string> => renderTemplate(text ?? '', this.data, this.resolveVar, this.rand);

  nowMs(): number {
    return this.host.now?.() ?? Date.now();
  }

  nowSeconds(): number {
    return Math.floor(this.nowMs() / 1000);
  }

  private async renderUrl(url: string | undefined): Promise<string | undefined> {
    if (!url) return undefined;
    const out = (await this.render(url)).trim();
    return /^https:\/\/\S+$/.test(out) ? out : undefined;
  }

  private async renderEmbed(embed: EmbedDef): Promise<OutEmbed | undefined> {
    const text = async (v: string | undefined, max: number) => (v ? (await this.render(v)).slice(0, max) || undefined : undefined);
    const out: OutEmbed = {
      title: await text(embed.title, LIMITS.embedTitleMax),
      url: await this.renderUrl(embed.url),
      description: await text(embed.description, LIMITS.embedDescriptionMax),
      color: hexToInt(await this.render(embed.color)),
      thumbnailUrl: await this.renderUrl(embed.thumbnailUrl),
      imageUrl: await this.renderUrl(embed.imageUrl),
      timestamp: embed.timestamp === true || undefined,
    };
    const author = await text(embed.author, LIMITS.embedAuthorMax);
    if (author) out.author = { name: author, iconUrl: await this.renderUrl(embed.authorIconUrl), url: await this.renderUrl(embed.authorUrl) };
    const footer = await text(embed.footer, LIMITS.embedFooterMax);
    if (footer) out.footer = { text: footer, iconUrl: await this.renderUrl(embed.footerIconUrl) };
    const fields: NonNullable<OutEmbed['fields']> = [];
    for (const f of (embed.fields ?? []).slice(0, LIMITS.embedFieldsMax)) {
      const name = await text(f.name, LIMITS.embedFieldNameMax);
      const value = await text(f.value, LIMITS.embedFieldValueMax);
      if (name && value) fields.push({ name, value, inline: f.inline === true });
    }
    if (fields.length) out.fields = fields;
    if (!out.title && !out.description && !out.imageUrl && !out.thumbnailUrl && !out.author && !out.fields) return undefined;
    return out;
  }

  /** True while a panel page renders, so its buttons start Panel button triggers. */
  private inPage = false;

  private async renderEmoji(raw: string | undefined): Promise<{ emoji?: string }> {
    const emoji = raw ? (await this.render(raw)).trim().slice(0, LIMITS.emojiMax) : '';
    return emoji ? { emoji } : {};
  }

  /** `rendered`: the label and value were already filled in, as for buttons made from a list, so text a member saved is not read again. */
  private async renderButton(b: ButtonDef, rendered = false): Promise<OutButton | undefined> {
    const text = (s: string) => (rendered ? Promise.resolve(s) : this.render(s));
    const label = (await text(b.label)).slice(0, 80) || 'Button';
    const emoji = await this.renderEmoji(b.emoji);
    if (b.style === 'link') {
      const url = await this.renderUrl(b.url);
      return url ? { label, style: 'link', url, ...emoji } : undefined;
    }
    if (!b.buttonId) return undefined;
    let carried: string | undefined;
    if (b.value) {
      const v = (await text(b.value)).trim();
      if (CARRIED_VALUE.test(v)) carried = v;
      else if (v) this.log.push(`Button "${b.buttonId}" cannot carry "${v.slice(0, 40)}": up to 25 letters, digits or dashes`);
    }
    const onPanel = this.inPage && !!this.host.panel;
    const customId = onPanel ? this.host.panel!.buttonId(b.buttonId, carried) : buttonCustomId(this.input.plugin.id, b.buttonId, carried);
    if (onPanel && carried && !customId.endsWith(`:${carried}`)) this.log.push(`Button "${b.buttonId}" was shown without its value "${carried}": the plugin, panel and button ids leave no room for it in Discord's 100 characters`);
    return { label, style: b.style, customId, ...emoji };
  }

  /** The records a list source names, filtered, sorted and cut to `cap`. */
  private async listRecords(src: ListChoices, cap: number): Promise<{ c: CollectionDef; records: StoredRecord[] }> {
    const c = this.collection(src.collection);
    const keep = await this.filter(c, src.match ?? []);
    const found = sortRecords((await this.records().list(c.name)).filter(keep), src.sort, src.sortBy);
    return { c, records: found.slice(0, Math.max(0, Math.min(src.limit ?? cap, cap))) };
  }

  /** Runs `each` with one record at a time in {record.*}, then puts back what {record.*} held. */
  private async eachRecord<T>(src: ListChoices, cap: number, each: () => Promise<T | undefined>): Promise<T[]> {
    const { c, records } = await this.listRecords(src, cap);
    const before = Object.entries(this.data).filter(([k]) => k.startsWith('record.'));
    const out: T[] = [];
    try {
      for (const [i, r] of records.entries()) {
        for (const k of Object.keys(this.data)) if (k.startsWith('record.')) delete this.data[k];
        this.show(c, r, i + 1);
        const v = await each();
        if (v !== undefined) out.push(v);
      }
    } finally {
      for (const k of Object.keys(this.data)) if (k.startsWith('record.')) delete this.data[k];
      Object.assign(this.data, Object.fromEntries(before));
    }
    return out;
  }

  /** Fixed choices, then one per record of the list, without empty or repeated values. */
  private async renderChoices(fixed: MenuChoiceDef[] | undefined, src: ListChoices | undefined, cap: number): Promise<MenuChoiceDef[]> {
    const choices: MenuChoiceDef[] = [];
    const one = async (c: MenuChoiceDef): Promise<MenuChoiceDef | undefined> => {
      const label = (await this.render(c.label)).slice(0, LIMITS.menuTextMax);
      const value = (await this.render(c.value || c.label)).slice(0, LIMITS.menuTextMax);
      if (!label || !value || choices.some(x => x.value === value)) return undefined;
      const description = c.description ? (await this.render(c.description)).slice(0, LIMITS.menuTextMax) : undefined;
      return { label, value, description: description || undefined, ...(await this.renderEmoji(c.emoji)) };
    };
    for (const c of (fixed ?? []).slice(0, cap)) {
      const out = await one(c);
      if (out) choices.push(out);
    }
    if (src && choices.length < cap) {
      await this.eachRecord(src, cap - choices.length, async () => {
        const out = await one({ label: src.label, value: src.value || '{record.id}', description: src.description });
        if (out) choices.push(out);
        return undefined;
      });
    }
    return choices;
  }

  private async renderMenu(menu: MenuDef | undefined): Promise<OutMenu | undefined> {
    if (!menu || !menu.menuId || (!menu.choices?.length && !menu.fromList)) return undefined;
    const choices = await this.renderChoices(menu.choices, menu.fromList, LIMITS.menuChoicesMax);
    if (choices.length === 0) {
      if (menu.fromList) this.log.push(`Menu "${menu.menuId}" was left off: the list "${menu.fromList.collection}" gave no choices`);
      return undefined;
    }
    const placeholder = menu.placeholder ? (await this.render(menu.placeholder)).slice(0, LIMITS.menuPlaceholderMax) : undefined;
    const maxPick = Math.max(1, Math.min(menu.maxPick ?? 1, choices.length));
    return { customId: menuCustomId(this.input.plugin.id, menu.menuId), placeholder: placeholder || undefined, choices, maxPick };
  }

  /** Discord refuses a message where two buttons share a custom id, so a repeat is dropped and logged. */
  private seen = new Set<string>();

  private async renderRow(row: RowDef): Promise<OutRow | undefined> {
    if (row.menu) {
      if (this.inPage) {
        this.log.push(`Menu "${row.menu.menuId}" was left off the panel page; panels take buttons for now`);
        return undefined;
      }
      const menu = await this.renderMenu(row.menu);
      return menu ? { menu } : undefined;
    }
    const buttons: OutButton[] = [];
    let defs = (row.buttons ?? []).slice(0, LIMITS.buttonsMax);
    if (row.listButtons) {
      const src = row.listButtons;
      defs = await this.eachRecord(src, LIMITS.buttonsMax, async () => {
        const label = await this.render(src.label);
        const value = await this.render(src.value || '{record.id}');
        return { label, value, style: src.style, buttonId: src.buttonId } as ButtonDef;
      });
      if (defs.length === 0) this.log.push(`Buttons from the list "${src.collection}" were left off: it gave no records`);
    }
    for (const b of defs) {
      const out = await this.renderButton(b, !!row.listButtons);
      if (!out) continue;
      if (out.customId && this.seen.has(out.customId)) {
        this.log.push(`Button "${b.buttonId}" shows twice with the same value, so the second was left off`);
        continue;
      }
      if (out.customId) this.seen.add(out.customId);
      buttons.push(out);
    }
    return buttons.length ? { buttons } : undefined;
  }

  private async renderParts(parts: MessagePart[], inBox: boolean): Promise<OutPart[]> {
    const out: OutPart[] = [];
    for (const p of parts) {
      switch (p.type) {
        case 'text': {
          const content = (await this.render(p.content)).slice(0, LIMITS.partsTextMax);
          if (content) out.push({ type: 'text', content });
          break;
        }
        case 'separator':
          out.push({ type: 'separator', divider: p.divider !== false, large: p.large === true });
          break;
        case 'gallery': {
          const images: Array<{ url: string; description?: string }> = [];
          for (const im of p.images.slice(0, LIMITS.galleryImagesMax)) {
            const url = await this.renderUrl(im.url);
            if (url) images.push(im.description ? { url, description: (await this.render(im.description)).slice(0, 1000) } : { url });
          }
          if (images.length) out.push({ type: 'gallery', images });
          break;
        }
        case 'section': {
          const content = (await this.render(p.content)).slice(0, LIMITS.partsTextMax);
          if (!content) break;
          const part: OutPart = { type: 'section', content };
          if (p.button) {
            const row = await this.renderRow({ buttons: [p.button] });
            if (row?.buttons?.[0]) part.button = row.buttons[0];
          } else if (p.thumbnailUrl) {
            part.thumbnailUrl = await this.renderUrl(p.thumbnailUrl);
          }
          out.push(part.button || part.thumbnailUrl ? part : { type: 'text', content });
          break;
        }
        case 'row': {
          const row = await this.renderRow(p);
          if (row) out.push({ type: 'row', ...row });
          break;
        }
        case 'container': {
          if (inBox) break;
          const inner = await this.renderParts(p.parts ?? [], true);
          if (inner.length) out.push({ type: 'container', color: hexToInt(await this.render(p.color)), spoiler: p.spoiler === true, parts: inner });
          break;
        }
      }
    }
    return out;
  }

  private async message(b: MessageParts): Promise<OutMessage> {
    const out = await this.messageBody(b);
    if (b.notify === 'none') out.mentions = 'none';
    else if (b.notify === 'chosen') out.mentions = notifyList(await this.render(b.notifyWho ?? ''));
    return out;
  }

  private async messageBody(b: MessageParts): Promise<OutMessage> {
    this.seen = new Set();
    if (isModern(b)) {
      const parts = await this.renderParts(b.parts ?? [], false);
      return { parts: parts.length ? parts : [{ type: 'text', content: '\u200b' }] };
    }
    const content = b.content ? (await this.render(b.content)).slice(0, LIMITS.textMax) : undefined;
    const embeds: OutEmbed[] = [];
    for (const e of messageEmbeds(b).slice(0, LIMITS.embedsMax)) {
      const out = await this.renderEmbed(e);
      if (out) embeds.push(out);
    }
    const rows: OutRow[] = [];
    for (const r of messageRows(b).slice(0, LIMITS.rowsMax)) {
      const out = await this.renderRow(r);
      if (out) rows.push(out);
    }
    return {
      content: content || undefined,
      embeds: embeds.length ? embeds : undefined,
      rows: rows.length ? rows : undefined,
    };
  }

  private formDef(formId: string): FormTrigger {
    const def = this.input.plugin.triggers.find(t => t.type === 'form' && t.formId === formId);
    if (!def || def.type !== 'form') throw new Error(`form "${formId}" is not defined in this plugin`);
    return def;
  }

  private async formField(f: FormFieldDef, kept: FormAnswers | undefined): Promise<OutFormField> {
    const kind = kindOf(f);
    const before = kept?.[f.id];
    const out: OutFormField = {
      id: f.id,
      kind,
      label: ((await this.render(f.label)).slice(0, LIMITS.formLabelMax)) || f.id,
      style: f.style,
      required: f.required === true,
    };
    if (f.description) out.description = (await this.render(f.description)).slice(0, LIMITS.formDescriptionMax) || undefined;
    if (kind === 'text') {
      if (f.placeholder) out.placeholder = (await this.render(f.placeholder)).slice(0, LIMITS.formPlaceholderMax) || undefined;
      out.minLength = f.minLength;
      out.maxLength = f.maxLength;
      if (typeof before === 'string' && before !== '') out.value = before.slice(0, f.maxLength ?? LIMITS.formAnswerMax);
      return out;
    }
    if (kind === 'tick') {
      out.ticked = before === true;
      return out;
    }
    const picked = Array.isArray(before) ? before : typeof before === 'string' && before ? [before] : [];
    if (CHOICE_KINDS.includes(kind)) {
      const choices = await this.renderChoices(f.choices, f.fromList, choiceCap(kind));
      if (choices.length === 0) throw new Error(`the form field "${f.label || f.id}" has no choices${f.fromList ? `: the list "${f.fromList.collection}" is empty` : ''}`);
      out.choices = choices.map(c => (picked.includes(c.value) ? { ...c, picked: true } : c));
      if (kind === 'radio' && choices.length < 2) out.kind = 'choice';
    } else if (f.placeholder) {
      out.placeholder = (await this.render(f.placeholder)).slice(0, LIMITS.formPlaceholderMax) || undefined;
    }
    if (MENTION_KINDS.includes(kind)) out.picked = picked.filter(id => /^\d{17,20}$/.test(id));
    if (out.kind !== 'radio') {
      const most = out.choices ? out.choices.length : LIMITS.menuChoicesMax;
      const maxPick = Math.max(1, Math.min(f.maxPick ?? (kind === 'checkboxes' ? most : 1), most));
      out.maxPick = maxPick;
      out.minPick = Math.min(Math.max(f.required ? 1 : 0, f.minPick ?? 0), maxPick);
    }
    return out;
  }

  /** The form ready to open, filled in with the member's draft when there is one. */
  async form(formId: string): Promise<OutForm> {
    const def = this.formDef(formId);
    const kept = this.host.drafts ? await this.host.drafts.get(def.formId, this.input.userId) : undefined;
    const fields: OutFormField[] = [];
    for (const f of def.fields.slice(0, LIMITS.formFieldsMax)) fields.push(await this.formField(f, kept));
    return {
      customId: formCustomId(this.input.plugin.id, def.formId),
      title: ((await this.render(def.title)).slice(0, LIMITS.formTitleMax)) || 'Form',
      fields,
    };
  }

  /** Makes {form.*} from what the member sent, the labels of their picks included. */
  async readForm(): Promise<FormProblem[]> {
    const trigger = this.input.trigger;
    if (trigger.type !== 'form' || !this.input.form) return [];
    const choices = new Map<string, MenuChoiceDef[]>();
    for (const f of trigger.fields) {
      if (!CHOICE_KINDS.includes(kindOf(f))) continue;
      try {
        choices.set(f.id, await this.renderChoices(f.choices, f.fromList, choiceCap(kindOf(f))));
      } catch {
        choices.set(f.id, []);
      }
    }
    Object.assign(this.data, formData(trigger.fields, this.input.form.answers, id => choices.get(id) ?? [], this.input.form.names));
    return checkAnswers(trigger.fields, this.input.form.answers);
  }

  /** Keeps the answers, tells the member what is wrong with a button to open the form again, and stops. */
  async sendBack(problems: FormProblem[]): Promise<never> {
    const trigger = this.input.trigger;
    if (trigger.type !== 'form' || !this.input.form) throw new Error('Send the form back works only in a run started by a form');
    let kept = false;
    if (this.host.drafts) {
      await this.host.drafts.set(trigger.formId, this.input.userId, cleanAnswers(trigger.fields, this.input.form.answers));
      kept = true;
    } else {
      this.log.push('The answers could not be kept here');
    }
    const content = problemText(problems);
    if (this.host.panel) {
      this.host.panel.notify('warning', kept ? `${content}\nOpen the form again to fix your answers.` : content, 'Please check your answers');
    } else {
      const rows = kept ? [{ buttons: [{ label: 'Fix my answers', style: 'primary' as const, customId: draftCustomId(this.input.plugin.id, trigger.formId) }] }] : undefined;
      await this.host.reply({ content, ephemeral: true, rows });
    }
    this.sentBack = true;
    this.log.push(`Form sent back: ${problems.map(p => (p.label ? `${p.label} ${p.text}` : p.text)).join('; ').slice(0, 200)}`);
    throw new StopRun();
  }

  sentBack = false;

  /** A form run that went through no longer needs the member's draft. */
  async forgetDraft(): Promise<void> {
    const t = this.input.trigger;
    if (t.type !== 'form' || !this.input.form || !this.host.drafts) return;
    await this.host.drafts.clear(t.formId, this.input.userId).catch(() => undefined);
  }

  private async condition(left: string, op: ConditionOp, right: string): Promise<boolean> {
    const l = (await this.render(left)).trim();
    const r = (await this.render(right)).trim();
    if (op === 'hasRole') return this.hasAnyRole(l.replace(/[<@!>]/g, ''), idsIn(r));
    return compare(l, op, r);
  }

  async hasAnyRole(userId: string, roleIds: string[]): Promise<boolean> {
    if (!userId) return false;
    for (const roleId of roleIds) if (await this.host.hasRole(userId, roleId)) return true;
    return false;
  }

  /** Why the member may not start this trigger, or null when they may. */
  async refused(access: TriggerAccess | undefined): Promise<string | null> {
    if (!access) return null;
    const userId = this.input.userId;
    if (access.permission && access.permission !== 'none') {
      if (!this.host.hasPermission || !(await this.host.hasPermission(userId, access.permission))) return `needs the ${access.permission} permission`;
    }
    const roles = [...(access.roles ?? []), ...(access.rolesSetting ? idsIn(this.data[`setting.${access.rolesSetting}`] ?? '') : [])];
    if (roles.length && !(await this.hasAnyRole(userId, roles))) return 'needs one of the allowed roles';
    return null;
  }

  private collection(name: string): CollectionDef {
    const c = (this.input.plugin.collections ?? []).find(x => x.name === name);
    if (!c) throw new Error(`collection "${name}" is not declared`);
    return c;
  }

  private records() {
    if (!this.host.records) throw new Error('saved records are not available here');
    return this.host.records;
  }

  /** A field value as stored: numbers as numbers, users as ids. */
  private async fieldValue(c: CollectionDef, field: string, raw: string): Promise<string | number> {
    const f = c.fields.find(x => x.name === field);
    if (!f) throw new Error(`collection "${c.name}" has no field "${field}"`);
    const text = (await this.render(raw)).slice(0, LIMITS.recordValueMax);
    if (f.type === 'number') {
      if (text.trim() === '') return 0;
      const n = asNumber(text);
      if (n === null) throw new Error(`"${field}" needs a number, not "${text.slice(0, 40)}"`);
      return n;
    }
    if (f.type === 'user') return userIdOf(text);
    if (f.type === 'time') {
      if (text.trim() === '') return 0;
      const t = readTime(text, this.nowSeconds());
      if (t === null) throw new Error(`"${field}" needs a time, not "${text.slice(0, 40)}"`);
      return t;
    }
    return text;
  }

  /** Puts a record into {record.*} for the blocks that follow. */
  private show(c: CollectionDef, r: StoredRecord, number?: number): void {
    Object.assign(this.data, recordData(c, r, number));
  }

  private async filter(c: CollectionDef, match: RecordMatch[]): Promise<(r: StoredRecord) => boolean> {
    const rules = await Promise.all(match.map(async m => ({ field: m.field, op: m.op, value: await this.render(m.value ?? '') })));
    const now = this.nowSeconds();
    return r => matchRecords(c, [r], rules, now).length === 1;
  }

  private async recordId(raw: string): Promise<number | null> {
    const text = (await this.render(raw)).trim().replace(/^#/, '');
    const n = Number(text);
    return Number.isInteger(n) && n > 0 ? n : null;
  }

  async blocks(list: Block[]): Promise<void> {
    for (const block of list) {
      this.steps++;
      if (this.steps > LIMITS.stepsPerRunMax) throw new Error(`stopped after ${LIMITS.stepsPerRunMax} steps`);
      if (this.input.redraw && REDRAW_SKIPS.includes(block.type)) continue;
      await this.block(block);
    }
  }

  private panelOut(what: string) {
    if (!this.host.panel) throw new Error(`${what} only works in a flow started from a panel`);
    return this.host.panel;
  }

  private async list(b: Extract<Block, { type: 'showList' }>): Promise<OutList> {
    const c = this.collection(b.collection);
    const keep = await this.filter(c, b.match);
    const found = sortRecords((await this.records().list(c.name)).filter(keep), b.sort, b.sortBy);
    this.data['found.count'] = String(found.length);
    const items: OutList['items'] = [];
    for (const [i, r] of found.slice(0, LIMITS.recordsMax).entries()) {
      const line = (await renderTemplate(b.item, { ...this.data, ...recordData(c, r, i + 1) }, this.resolveVar)).slice(0, LIMITS.panelItemMax);
      items.push({ id: r.id, line: line || `#${r.id}`, label: plainLabel(line) || `#${r.id}` });
    }
    const openLabel = (await this.render(b.openLabel)).slice(0, 80) || 'Open';
    const empty = (await this.render(b.empty)).slice(0, LIMITS.panelItemMax) || `Nothing in "${c.name}" yet.`;
    return { items, view: b.view, openLabel, openButton: b.openButton || undefined, empty };
  }

  /** Keeps where a message went as {temp.<name>}, a message link, with .id and .channel. */
  private keepSent(name: string, ref: MessageRef | null): void {
    Object.assign(this.data, sentData(`temp.${name}`, this.data['server.id'] ?? '', ref));
    if (!ref) this.log.push(`Not kept as ${name}: the bot could not tell where the message went`);
  }

  private async block(b: Block): Promise<void> {
    switch (b.type) {
      case 'reply': {
        const keep = b.keepAs && b.ephemeral !== true ? b.keepAs : '';
        const msg = { ...(await this.message(b)), ephemeral: b.ephemeral === true, ...(keep ? { keep: true } : {}) };
        const sent = await this.host.reply(msg);
        if (!sent) this.log.push('Reply skipped: this trigger has nothing to reply to');
        if (b.keepAs && b.ephemeral === true) this.log.push(`Not kept as ${b.keepAs}: a reply only they can see cannot be found again`);
        if (keep) this.keepSent(keep, typeof sent === 'object' ? sent : null);
        return;
      }
      case 'sendMessage': {
        const channelId = idsIn(await this.render(b.channelId))[0] ?? '';
        const sent = await this.host.send(channelId, { ...(await this.message(b)), ...(b.keepAs ? { keep: true } : {}) });
        if (b.keepAs) this.keepSent(b.keepAs, sent || null);
        return;
      }
      case 'editMessage':
      case 'replyToMessage':
      case 'deleteMessage':
      case 'removeButtons': {
        if (!this.host.messages) throw new Error('changing earlier messages is not available here');
        const text = await this.render(b.target);
        const ref = readMessageRef(text, this.data['channel.id'] ?? '');
        const what = { editMessage: 'Change a message', replyToMessage: 'Reply to a message', deleteMessage: 'Delete a message', removeButtons: 'Remove buttons' }[b.type];
        if (!ref) throw new Error(text ? `${what}: "${text.slice(0, 60)}" is not a message link` : `${what}: no message given`);
        if (ref.guildId && this.data['server.id'] && ref.guildId !== this.data['server.id']) throw new Error(`${what}: that message is in another server`);
        const at = { channelId: ref.channelId, messageId: ref.messageId };
        if (b.type === 'editMessage') await this.host.messages.edit(at, await this.message(b));
        else if (b.type === 'deleteMessage') await this.host.messages.remove(at);
        else if (b.type === 'removeButtons') await this.host.messages.removeButtons(at);
        else {
          const sent = await this.host.messages.replyTo(at, { ...(await this.message(b)), ...(b.keepAs ? { keep: true } : {}) }, b.ping === true);
          if (b.keepAs) this.keepSent(b.keepAs, sent || null);
        }
        return;
      }
      case 'sendDM':
        await this.host.dm(this.input.userId, await this.message(b));
        return;
      case 'addRole':
      case 'removeRole': {
        const userId = b.userId ? (await this.render(b.userId)).replace(/[<@!>]/g, '') : this.input.userId;
        for (const roleId of idsIn(await this.render(b.roleId)).slice(0, LIMITS.rolesPerBlockMax)) {
          if (b.type === 'addRole') await this.host.addRole(userId, roleId);
          else await this.host.removeRole(userId, roleId);
        }
        return;
      }
      case 'setVariable': {
        const def = this.varDef(b.name);
        if (!def) throw new Error(`variable "${b.name}" is not declared`);
        const userId = b.userId ? (await this.render(b.userId)).replace(/[<@!>]/g, '') : this.input.userId;
        const value = await this.render(b.value);
        await this.host.updateVar(def, userId, current => {
          if (b.op === 'set') return normalizeValue(value);
          const base = asNumber(current) ?? 0;
          const delta = asNumber(value) ?? 0;
          return b.op === 'add' ? base + delta : base - delta;
        });
        return;
      }
      case 'setTemp':
        this.data[`temp.${b.name}`] = await this.render(b.value);
        return;
      case 'randomChoice': {
        const pick = b.choices[Math.floor(this.rand() * b.choices.length)] ?? '';
        this.data[`temp.${b.name}`] = await this.render(pick);
        return;
      }
      case 'math': {
        const result = calculate(b.op, await this.render(b.left), await this.render(b.right ?? ''), b.decimals, this.rand);
        if (result.note) this.log.push(`Calculate ${b.name}: ${result.note}`);
        this.data[`temp.${b.name}`] = result.value;
        return;
      }
      case 'addText':
        this.data[`temp.${b.name}`] = joinText(this.data[`temp.${b.name}`] ?? '', await this.render(b.value), b.separator);
        return;
      case 'repeat': {
        const asked = Math.floor(asNumber(await this.render(b.times)) ?? 0);
        const times = Math.max(0, Math.min(asked, LIMITS.repeatMax));
        if (asked > LIMITS.repeatMax) this.log.push(`Repeat ran ${LIMITS.repeatMax} times, the most it may, not ${asked}`);
        const outer = { number: this.data['loop.number'], count: this.data['loop.count'] };
        for (let i = 1; i <= times; i++) {
          this.data['loop.number'] = String(i);
          this.data['loop.count'] = String(times);
          await this.blocks(b.then);
        }
        if (outer.number === undefined) delete this.data['loop.number'];
        else this.data['loop.number'] = outer.number;
        if (outer.count === undefined) delete this.data['loop.count'];
        else this.data['loop.count'] = outer.count;
        return;
      }
      case 'if': {
        const yes = await this.condition(b.left, b.op, b.right ?? '');
        await this.blocks(yes ? b.then : b.else ?? []);
        return;
      }
      case 'time': {
        const key = `temp.${b.name}`;
        const now = this.nowSeconds();
        const fromText = (await this.render(b.from)).trim();
        const from = fromText === '' ? now : readTime(fromText, now);
        const fail = (why: string) => {
          this.log.push(`Work out a time ${b.name}: ${why}, so the result is empty`);
          Object.assign(this.data, timeData(key, null), { [`${key}.seconds`]: '' });
        };
        if (from === null) return fail(`"${fromText.slice(0, 40)}" is not a time`);
        if (b.op === 'between') {
          const toText = (await this.render(b.to)).trim();
          const to = toText === '' ? now : readTime(toText, now);
          if (to === null) return fail(`"${toText.slice(0, 40)}" is not a time`);
          this.data[key] = formatDuration(Math.abs(to - from));
          this.data[`${key}.seconds`] = String(to - from);
          return;
        }
        let at = from;
        if (b.op === 'later' || b.op === 'earlier') {
          const amountText = (await this.render(b.amount)).trim();
          const d = readDuration(amountText);
          if (d === null) return fail(`"${amountText.slice(0, 40)}" is not a length of time`);
          at = b.op === 'later' ? from + d : from - d;
        }
        Object.assign(this.data, timeData(key, at));
        return;
      }
      case 'planRun': {
        if (!this.host.timers) throw new Error('planned runs are not available here');
        const now = this.nowSeconds();
        let at: number | null;
        if (b.when === 'at') {
          const text = (await this.render(b.at)).trim();
          at = readTime(text, now);
          if (at === null) throw new Error(`Plan a run: "${text.slice(0, 40)}" is not a time`);
        } else {
          const text = (await this.render(b.after)).trim();
          const d = readDuration(text);
          if (d === null) throw new Error(`Plan a run: "${text.slice(0, 40)}" is not a length of time`);
          at = now + d;
        }
        if (at - now > LIMITS.planDelayMaxSeconds) throw new Error(`Plan a run: ${formatDuration(at - now)} away is more than the ${LIMITS.planDelayMaxSeconds / 86400} days allowed`);
        if (at - now < LIMITS.planDelayMinSeconds) {
          this.log.push(`Plan a run ${b.timerId}: planned ${LIMITS.planDelayMinSeconds} seconds from now, the soonest it may run`);
          at = now + LIMITS.planDelayMinSeconds;
        }
        const value = (await this.render(b.value)).trim().slice(0, LIMITS.timerValueMax);
        await this.host.timers.plan({ timerId: b.timerId, at: at * 1000, value, userId: this.input.userId, channelId: this.data['channel.id'] ?? '' });
        Object.assign(this.data, timeData('plan.time', at));
        return;
      }
      case 'cancelRun': {
        if (!this.host.timers) throw new Error('planned runs are not available here');
        const value = b.value ? (await this.render(b.value)).trim() : '';
        const count = await this.host.timers.cancel(b.timerId, value === '' ? undefined : value);
        this.data['cancelled.count'] = String(count);
        return;
      }
      case 'cooldown': {
        if (!this.host.waits) throw new Error('waits between uses are not available here');
        const who = b.per === 'server' ? 'server' : this.input.userId;
        if (!who) throw new Error('a wait per member needs a member, and no member started this run');
        const key = `${b.name}:${who}`;
        const now = this.nowMs();
        const until = await this.host.waits.until(key);
        if (until !== undefined && until > now) {
          this.data['cooldown.left'] = formatDuration(Math.ceil((until - now) / 1000));
          this.data['cooldown.ready'] = `<t:${Math.ceil(until / 1000)}:R>`;
          this.log.push(`Wait ${b.name}: ${this.data['cooldown.left']} left`);
          // A web panel shows no Discord timestamp, so the panel's text gives the length of the wait.
          const left = `You can use this again in ${this.data['cooldown.left']}.`;
          // Said first: one of the author's own blocks can stop the run.
          this.host.panel?.stopped(left);
          if (b.else?.length) await this.blocks(b.else);
          else if (this.host.panel) this.host.panel.notify('warning', left);
          else if (!(await this.host.reply({ content: `You can use this again ${this.data['cooldown.ready']}.`, ephemeral: true }))) this.log.push('Reply skipped: this trigger has nothing to reply to');
          throw new StopRun();
        }
        const durationText = (await this.render(b.duration)).trim();
        let seconds = readDuration(durationText);
        if (seconds === null) throw new Error(`Wait ${b.name}: "${durationText.slice(0, 40)}" is not a length of time`);
        if (b.shorterRoles && b.shorterDuration && who !== 'server') {
          const roles = idsIn(await this.render(b.shorterRoles));
          if (roles.length && (await this.hasAnyRole(who, roles))) {
            const shorter = readDuration((await this.render(b.shorterDuration)).trim());
            if (shorter !== null && shorter < seconds) seconds = shorter;
          }
        }
        seconds = Math.min(seconds, LIMITS.cooldownMaxSeconds);
        if (seconds > 0) await this.host.waits.set(key, now + seconds * 1000);
        return;
      }
      case 'wait': {
        const seconds = Math.min(b.seconds, LIMITS.waitSecondsMax, LIMITS.waitTotalSecondsMax - this.waited);
        if (seconds <= 0) throw new Error(`waits add up to more than ${LIMITS.waitTotalSecondsMax} seconds`);
        this.waited += seconds;
        await this.host.beforeWait?.();
        await this.host.sleep(seconds * 1000);
        return;
      }
      case 'returnForm': {
        const problem = (await this.render(b.problem)).trim().slice(0, LIMITS.textMax) || 'Please check your answers.';
        await this.sendBack([{ text: problem }]);
        return;
      }
      case 'showForm': {
        const form = await this.form(b.formId);
        if (!this.host.showForm || !(await this.host.showForm(form))) {
          throw new Error('a form can only open as the first answer to a command, button or menu, before any reply or wait');
        }
        return;
      }
      case 'addRecord': {
        const c = this.collection(b.collection);
        const values: Record<string, string | number> = {};
        for (const f of c.fields) {
          if (b.values[f.name] !== undefined && b.values[f.name] !== '') values[f.name] = await this.fieldValue(c, f.name, b.values[f.name]);
        }
        if (!b.unless?.length) {
          this.show(c, await this.records().add(c.name, this.input.userId, values));
          return;
        }
        const clash = await this.filter(c, b.unless);
        const host = this.records();
        let result: { added: StoredRecord } | { existing: StoredRecord };
        if (host.addUnless) result = await host.addUnless(c.name, this.input.userId, values, clash);
        else {
          const existing = (await host.list(c.name)).find(clash);
          result = existing ? { existing } : { added: await host.add(c.name, this.input.userId, values) };
        }
        if ('added' in result) {
          this.show(c, result.added);
          return;
        }
        this.show(c, result.existing);
        await this.blocks(b.else ?? []);
        return;
      }
      case 'findRecords':
      case 'countRecords': {
        const c = this.collection(b.collection);
        const keep = await this.filter(c, b.match);
        const found = (await this.records().list(c.name)).filter(keep);
        if (b.type === 'countRecords') {
          this.data[`temp.${b.name}`] = String(found.length);
          return;
        }
        sortRecords(found, b.sort, b.sortBy, this.rand);
        this.data['found.count'] = String(found.length);
        if (found.length === 0) {
          await this.blocks(b.else ?? []);
          return;
        }
        const limit = Math.max(1, Math.min(b.limit, LIMITS.findLimitMax));
        for (const [i, { record, rank }] of pickRecords(found, limit, b.sort, b.sortBy, b.ties).entries()) {
          this.show(c, record, i + 1);
          this.data['record.rank'] = String(rank);
          await this.blocks(b.then);
        }
        return;
      }
      case 'changeRecord': {
        const c = this.collection(b.collection);
        const id = await this.recordId(b.recordId);
        const f = c.fields.find(x => x.name === b.field);
        if (!f) throw new Error(`collection "${c.name}" has no field "${b.field}"`);
        const value = b.op === 'set' ? await this.fieldValue(c, f.name, b.value) : asNumber(await this.render(b.value)) ?? 0;
        const bound = async (text: string | undefined) => (b.op === 'set' || !text ? null : asNumber(await this.render(text)));
        const { apply, state } = fieldChange(f.name, b.op, value, await bound(b.max), await bound(b.min));
        const changed = id === null ? null : await this.records().change(c.name, id, apply);
        if (changed) this.show(c, changed);
        if (changed && !state.past) return;
        if (!b.else?.length) this.log.push(changed ? `Record #${id} in "${c.name}" was left as it is, since ${f.name} would pass its limit` : `No record ${id === null ? 'number was given' : `#${id}`} in "${c.name}" to change`);
        await this.blocks(b.else ?? []);
        return;
      }
      case 'changeRecords': {
        const c = this.collection(b.collection);
        const f = c.fields.find(x => x.name === b.field);
        if (!f) throw new Error(`collection "${c.name}" has no field "${b.field}"`);
        const value = b.op === 'set' ? await this.fieldValue(c, f.name, b.value) : asNumber(await this.render(b.value)) ?? 0;
        const keep = await this.filter(c, b.match);
        const { apply } = fieldChange(f.name, b.op, value);
        const host = this.records();
        let changed: StoredRecord[];
        if (host.changeMany) changed = await host.changeMany(c.name, keep, apply);
        else {
          changed = [];
          for (const r of (await host.list(c.name)).filter(keep)) {
            const next = await host.change(c.name, r.id, apply);
            if (next) changed.push(next);
          }
        }
        this.data['found.count'] = String(changed.length);
        return;
      }
      case 'removeRecord': {
        const c = this.collection(b.collection);
        const id = await this.recordId(b.recordId);
        if (id === null || !(await this.records().remove(c.name, id))) this.log.push(`No record ${id === null ? 'number was given' : `#${id}`} in "${c.name}" to remove`);
        return;
      }
      case 'log':
        this.log.push(await this.render(b.text));
        return;
      case 'stop':
        throw new StopRun();
      case 'showPage': {
        const panel = this.panelOut('Show panel page');
        this.inPage = true;
        try {
          panel.page(await this.message(b));
        } finally {
          this.inPage = false;
        }
        return;
      }
      case 'showList': {
        const panel = this.panelOut('Show a list');
        panel.list(await this.list(b));
        return;
      }
      case 'notify': {
        const panel = this.panelOut('Show a notice');
        const text = (await this.render(b.text)).slice(0, LIMITS.textMax);
        const title = b.title ? (await this.render(b.title)).slice(0, LIMITS.embedTitleMax) : undefined;
        if (text) panel.notify(b.kind, text, title || undefined);
        return;
      }
      case 'closePanel':
        this.panelOut('Close the panel').close();
        return;
      case 'openPanel': {
        if (!(this.input.plugin.panels ?? []).some(p => p.id === b.panelId)) throw new Error(`panel "${b.panelId}" is not in this plugin`);
        if (this.host.panel) {
          await this.host.panel.open(b.panelId);
          return;
        }
        if (!this.host.openPanel || !(await this.host.openPanel(b.panelId))) this.log.push('Open a panel skipped: only a command, button or menu can open a panel');
        return;
      }
    }
  }
}

export async function runTrigger(input: RunInput, host: RunHost): Promise<RunResult> {
  const run = new Run(input, host);
  try {
    Object.assign(run.data, timeData('now', run.nowSeconds()));
    const here = input.data['message.id'] && input.data['channel.id'] && input.data['server.id'];
    if (here && !input.data['message.link']) run.data['message.link'] = messageLink(input.data['server.id'], { channelId: input.data['channel.id'], messageId: input.data['message.id'] });
    if (host.settings && input.plugin.settings?.length) {
      Object.assign(run.data, settingData(input.plugin, await host.settings()));
      for (const def of input.plugin.settings) {
        if (def.type === 'text' || def.type === 'texts') run.data[`setting.${def.id}`] = await run.render(run.data[`setting.${def.id}`]);
      }
    }
    const why = UNATTENDED_TRIGGERS.includes(input.trigger.type) ? null : await run.refused(input.trigger.access);
    if (why) {
      if (!QUIET_TRIGGERS.includes(input.trigger.type)) {
        const text = (await run.render(input.trigger.access?.deny)).slice(0, LIMITS.textMax) || 'You are not allowed to use this.';
        if (host.panel) host.panel.stopped(text);
        else await host.reply({ content: text, ephemeral: true });
      }
      return { ok: true, steps: 0, log: [`Not started: the member ${why}`] };
    }
    const problems = await run.readForm();
    if (problems.length) await run.sendBack(problems);
    const flow = flowOf(input.plugin, input.trigger);
    if (input.trigger.flow && !flow) throw new Error(`Flow "${input.trigger.flow}" is missing`);
    if (flow) {
      const inputs = await resolveInputs(input.trigger, flow, run.data, run.resolveVar);
      if (host.nameOf) {
        for (const def of flow.inputs) {
          const key = `input.${def.name}`;
          if ((def.type === 'user' || def.type === 'channel' || def.type === 'role') && inputs[`${key}.id`] && !inputs[`${key}.name`]) {
            inputs[`${key}.name`] = (await host.nameOf(def.type, inputs[`${key}.id`])) ?? '';
          }
        }
      }
      Object.assign(run.data, inputs);
    }
    await run.blocks(actionsOf(input.plugin, input.trigger));
    await run.forgetDraft();
    return { ok: true, steps: run.steps, log: run.log };
  } catch (error) {
    if (error instanceof StopRun) {
      if (!run.sentBack) await run.forgetDraft();
      return { ok: true, steps: run.steps, log: [...run.log, 'Stopped'] };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, steps: run.steps, log: run.log, error: message };
  }
}

/** The longest a regex trigger may run on one message. */
export const REGEX_TIME_MS = 50;

/** A regex trigger that ran past REGEX_TIME_MS on a message and was stopped. */
export class PatternTimeout extends Error {
  constructor(readonly ms: number) {
    super(`the pattern ran longer than ${ms} ms`);
  }
}

// V8's RegExp backtracks with no bound on the main thread; vm's timeout is the one way Node stops it.
const regexContext = vm.createContext(Object.create(null));
const regexTest = new vm.Script('new RegExp(source, flags).test(input)');

/** Test seam: each count above zero makes one run report a timeout without running. */
export const regexTimeoutSeam = { forced: 0 };

const TIMED_OUT = Symbol('timed out');

function runOnce(ms: number): boolean | typeof TIMED_OUT {
  if (regexTimeoutSeam.forced > 0) {
    regexTimeoutSeam.forced -= 1;
    return TIMED_OUT;
  }
  try {
    return regexTest.runInContext(regexContext, { timeout: ms }) === true;
  } catch (error) {
    if ((error as { code?: string })?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return TIMED_OUT;
    return false;
  }
}

// vm's timeout is wall time, so a loaded host can stop a harmless pattern once; only two timeouts in a row count.
function boundedTest(source: string, flags: string, input: string, ms: number): boolean {
  Object.assign(regexContext, { source, flags, input });
  try {
    const first = runOnce(ms);
    if (first !== TIMED_OUT) return first;
    const second = runOnce(ms);
    if (second === TIMED_OUT) throw new PatternTimeout(ms);
    return second;
  } finally {
    Object.assign(regexContext, { source: '', flags: '', input: '' });
  }
}

/** Whether a message trigger matches this text. A regex that runs past `ms` throws PatternTimeout. */
export function messageMatches(trigger: { mode: string; text: string; caseSensitive?: boolean }, content: string, ms = REGEX_TIME_MS): boolean {
  const flags = trigger.caseSensitive ? '' : 'i';
  if (trigger.mode === 'regex') return boundedTest(trigger.text, flags, content.slice(0, LIMITS.regexInputMax), ms);
  const a = trigger.caseSensitive ? content : content.toLowerCase();
  const b = trigger.caseSensitive ? trigger.text : trigger.text.toLowerCase();
  if (trigger.mode === 'equals') return a.trim() === b;
  if (trigger.mode === 'startsWith') return a.trimStart().startsWith(b);
  return a.includes(b);
}

/** A form drawn outside a run, for the button that opens it again with the member's answers. */
export async function buildForm(input: RunInput, host: RunHost, formId: string): Promise<OutForm> {
  const run = new Run(input, host);
  Object.assign(run.data, timeData('now', run.nowSeconds()));
  if (host.settings && input.plugin.settings?.length) Object.assign(run.data, settingData(input.plugin, await host.settings()));
  return run.form(formId);
}
