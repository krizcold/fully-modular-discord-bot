/**
 * Plugin format, version 1.
 *
 * A plugin is data, not code: a list of triggers, each with a list of blocks the
 * runtime interprets. The engine/ folder imports nothing from discord.js or the
 * bot core, so it is unit-testable and shared with the Web-UI as plain JSON.
 */

export const PLUGIN_FORMAT_VERSION = 1;

export type OptionType = 'string' | 'integer' | 'number' | 'boolean' | 'user' | 'channel' | 'role';

export interface CommandOptionDef {
  name: string;
  description: string;
  type: OptionType;
  required?: boolean;
}

export interface SlashCommandTrigger {
  id: string;
  type: 'slashCommand';
  name: string;
  description: string;
  options?: CommandOptionDef[];
  /** Registered in the test server (GUILD_ID) only, instead of globally. */
  testOnly?: boolean;
  actions: Block[];
}

export type MessageMatchMode = 'contains' | 'equals' | 'startsWith' | 'regex';

export interface MessageTrigger {
  id: string;
  type: 'message';
  mode: MessageMatchMode;
  text: string;
  caseSensitive?: boolean;
  /** Default true. */
  ignoreBots?: boolean;
  /** Only messages in this channel; empty means any channel. */
  channelId?: string;
  actions: Block[];
}

export interface MemberJoinTrigger {
  id: string;
  type: 'memberJoin';
  actions: Block[];
}

export interface ButtonTrigger {
  id: string;
  type: 'button';
  /** Matches the buttonId of a button this plugin sent. */
  buttonId: string;
  actions: Block[];
}

export interface MenuTrigger {
  id: string;
  type: 'menu';
  /** Matches the menuId of a dropdown menu this plugin sent. */
  menuId: string;
  actions: Block[];
}

export type FormFieldStyle = 'short' | 'paragraph';

export interface FormFieldDef {
  /** Inserted as {form.<id>}. */
  id: string;
  label: string;
  style: FormFieldStyle;
  required?: boolean;
  placeholder?: string;
  minLength?: number;
  maxLength?: number;
}

/** Defines a form (a Discord modal) and what runs when someone sends it. */
export interface FormTrigger {
  id: string;
  type: 'form';
  formId: string;
  title: string;
  fields: FormFieldDef[];
  actions: Block[];
}

export type Trigger = SlashCommandTrigger | MessageTrigger | MemberJoinTrigger | ButtonTrigger | MenuTrigger | FormTrigger;
export type TriggerType = Trigger['type'];

export type VariableScope = 'guild' | 'user' | 'global';

export interface VariableDef {
  name: string;
  scope: VariableScope;
  default: string | number;
}

export interface EmbedDef {
  title?: string;
  description?: string;
  /** Hex, e.g. "#5865F2". */
  color?: string;
  footer?: string;
  imageUrl?: string;
}

export type ButtonStyleName = 'primary' | 'secondary' | 'success' | 'danger' | 'link';

export interface ButtonDef {
  label: string;
  style: ButtonStyleName;
  /** For every style but link: the button trigger it fires. */
  buttonId?: string;
  /** For the link style only. */
  url?: string;
}

export interface MenuChoiceDef {
  label: string;
  value: string;
  description?: string;
}

export interface MenuDef {
  /** The menu trigger it fires. */
  menuId: string;
  placeholder?: string;
  choices: MenuChoiceDef[];
  /** How many choices can be picked at once; default 1. */
  maxPick?: number;
}

export interface MessageParts {
  content?: string;
  embed?: EmbedDef;
  buttons?: ButtonDef[];
  menu?: MenuDef;
}

export type RecordFieldType = 'text' | 'number' | 'user';

export interface RecordFieldDef {
  /** Inserted as {record.<name>}. */
  name: string;
  type: RecordFieldType;
}

/** A list of saved records, kept per server, like a small table. */
export interface CollectionDef {
  name: string;
  fields: RecordFieldDef[];
}

export type RecordMatchOp = 'equals' | 'notEquals' | 'contains' | 'startsWith' | 'greaterThan' | 'lessThan' | 'isEmpty' | 'isNotEmpty';

export interface RecordMatch {
  field: string;
  op: RecordMatchOp;
  value?: string;
}

export type RecordSort = 'newest' | 'oldest' | 'highest' | 'lowest';

/** One saved record as the store keeps it. */
export interface StoredRecord {
  /** Counts up from 1 in each collection and is never reused. */
  id: number;
  createdAt: string;
  /** User id of the member whose run added it. */
  by: string;
  values: Record<string, string | number>;
}

export type ConditionOp =
  | 'equals' | 'notEquals' | 'contains' | 'startsWith'
  | 'greaterThan' | 'lessThan' | 'isEmpty' | 'isNotEmpty' | 'hasRole';

export type Block =
  | ({ type: 'reply'; ephemeral?: boolean } & MessageParts)
  | ({ type: 'sendMessage'; channelId: string } & MessageParts)
  | ({ type: 'sendDM' } & MessageParts)
  | { type: 'addRole'; roleId: string; userId?: string }
  | { type: 'removeRole'; roleId: string; userId?: string }
  | { type: 'setVariable'; name: string; op: 'set' | 'add' | 'subtract'; value: string; userId?: string }
  | { type: 'setTemp'; name: string; value: string }
  | { type: 'randomChoice'; name: string; choices: string[] }
  | { type: 'if'; left: string; op: ConditionOp; right?: string; then: Block[]; else?: Block[] }
  | { type: 'wait'; seconds: number }
  | { type: 'showForm'; formId: string }
  | { type: 'addRecord'; collection: string; values: Record<string, string> }
  | { type: 'findRecords'; collection: string; match: RecordMatch[]; sort: RecordSort; sortBy?: string; limit: number; then: Block[]; else?: Block[] }
  | { type: 'changeRecord'; collection: string; recordId: string; field: string; op: 'set' | 'add' | 'subtract'; value: string }
  | { type: 'removeRecord'; collection: string; recordId: string }
  | { type: 'countRecords'; collection: string; match: RecordMatch[]; name: string }
  | { type: 'log'; text: string }
  | { type: 'stop' };

export type BlockType = Block['type'];

export type PanelButtonAction = 'page' | 'back' | 'removeRecord';

export interface PanelButtonDef {
  label: string;
  style: Exclude<ButtonStyleName, 'link'>;
  /** page: open another page; back: return to the list (or the first page); removeRecord: remove the record a page shows. */
  action: PanelButtonAction;
  /** Page id, for action page. */
  page?: string;
}

/** A page that lists records from a saved list, a page at a time. */
export interface PanelListDef {
  collection: string;
  match: RecordMatch[];
  sort: RecordSort;
  sortBy?: string;
  /** One line per record, with {record.*} values. */
  item: string;
  /** Page an item's Open button shows, with that record in {record.*}. */
  openPage?: string;
}

export interface PanelPageDef {
  id: string;
  title: string;
  text: string;
  list?: PanelListDef;
  buttons: PanelButtonDef[];
}

/** A panel admins open from the admin panel or the web UI, built from pages. */
export interface PanelDef {
  id: string;
  name: string;
  description: string;
  pages: PanelPageDef[];
}

export interface PluginDef {
  formatVersion: number;
  id: string;
  name: string;
  description: string;
  author?: string;
  enabled: boolean;
  variables: VariableDef[];
  /** Missing on plugins saved before records existed; read as []. */
  collections?: CollectionDef[];
  /** Missing on plugins saved before panels existed; read as []. */
  panels?: PanelDef[];
  triggers: Trigger[];
  createdAt?: string;
  updatedAt?: string;
}

/** A message ready for the host to send: templates resolved, button ids made into custom ids. */
export interface OutMessage {
  content?: string;
  embed?: { title?: string; description?: string; color?: number; footer?: string; imageUrl?: string };
  buttons?: Array<{ label: string; style: ButtonStyleName; customId?: string; url?: string }>;
  menu?: { customId: string; placeholder?: string; choices: MenuChoiceDef[]; maxPick: number };
  ephemeral?: boolean;
}

/** A form ready for the host to open. */
export interface OutForm {
  customId: string;
  title: string;
  fields: Array<{ id: string; label: string; style: FormFieldStyle; required: boolean; placeholder?: string; minLength?: number; maxLength?: number }>;
}

export interface ValidationIssue {
  path: string;
  message: string;
}
