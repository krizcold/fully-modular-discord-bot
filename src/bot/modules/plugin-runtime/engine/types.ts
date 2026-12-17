/**
 * Plugin format, version 1.
 *
 * A plugin is data, not code: a list of triggers, each with a list of blocks the
 * runtime interprets. The engine/ folder imports nothing from discord.js or the
 * bot core, so it is unit-testable and shared with the Web-UI as plain JSON.
 */

export const PLUGIN_FORMAT_VERSION = 1;

export type OptionType = 'string' | 'integer' | 'number' | 'boolean' | 'user' | 'channel' | 'role';

/** The kinds of value a flow input holds. */
export type InputType = 'user' | 'channel' | 'role' | 'text' | 'number' | 'boolean';

export interface FlowInputDef {
  /** Inserted as {input.<name>}. */
  name: string;
  type: InputType;
  label?: string;
}

/** Where a trigger takes one input of its flow from. `fallback` is used when this one is empty. */
export interface InputSource {
  from: 'option' | 'actor' | 'here' | 'form' | 'menu' | 'carried' | 'value';
  /** For 'option'. */
  option?: string;
  /** For 'form'. */
  field?: string;
  /** For 'value': a written value, placeholders allowed. */
  value?: string;
  fallback?: InputSource;
}

/** Fields every trigger may have. */
export interface TriggerCommon {
  /** The flow this trigger starts; when set, the trigger's own actions are unused. */
  flow?: string;
  /** How this trigger fills its flow's inputs, by input name. */
  fill?: Record<string, InputSource>;
  /** The editor page it sits on. */
  page?: string;
}

/** One chain of blocks that one or more triggers start. */
export interface FlowDef {
  id: string;
  name: string;
  page?: string;
  inputs: FlowInputDef[];
  actions: Block[];
}

/** A named group of triggers and flows in the editor. It changes nothing at run time. */
export interface PageDef {
  id: string;
  name: string;
}

export interface CommandOptionDef {
  name: string;
  description: string;
  type: OptionType;
  required?: boolean;
}

export interface SlashCommandTrigger extends TriggerCommon {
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

export interface MessageTrigger extends TriggerCommon {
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

export interface MemberJoinTrigger extends TriggerCommon {
  id: string;
  type: 'memberJoin';
  actions: Block[];
}

export interface ButtonTrigger extends TriggerCommon {
  id: string;
  type: 'button';
  /** Matches the buttonId of a button this plugin sent. */
  buttonId: string;
  actions: Block[];
}

export interface MenuTrigger extends TriggerCommon {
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
export interface FormTrigger extends TriggerCommon {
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

export interface EmbedFieldDef {
  name: string;
  value: string;
  /** Side by side with the fields next to it. */
  inline?: boolean;
}

export interface EmbedDef {
  title?: string;
  /** Link on the title. */
  url?: string;
  description?: string;
  /** Hex, e.g. "#5865F2". */
  color?: string;
  author?: string;
  authorIconUrl?: string;
  authorUrl?: string;
  thumbnailUrl?: string;
  imageUrl?: string;
  footer?: string;
  footerIconUrl?: string;
  /** Shows the time the message was sent beside the footer. */
  timestamp?: boolean;
  fields?: EmbedFieldDef[];
}

export type ButtonStyleName = 'primary' | 'secondary' | 'success' | 'danger' | 'link';

export interface ButtonDef {
  label: string;
  style: ButtonStyleName;
  /** For every style but link: the button trigger it fires. */
  buttonId?: string;
  /** For every style but link: a short value the button carries to its trigger, as {button.value}. Placeholders allowed. */
  value?: string;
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

/** One row under a message: up to five buttons, or one menu. */
export interface RowDef {
  buttons?: ButtonDef[];
  menu?: MenuDef;
}

/** Classic is text, embeds and rows. Modern is Discord's newer layout of parts, where text, pictures and buttons sit in any order. */
export type MessageLayout = 'classic' | 'modern';

export type MessagePart =
  | { type: 'text'; content: string }
  | { type: 'separator'; divider?: boolean; large?: boolean }
  | { type: 'gallery'; images: Array<{ url: string; description?: string }> }
  /** Text with a button or a small picture beside it. */
  | { type: 'section'; content: string; button?: ButtonDef; thumbnailUrl?: string }
  | ({ type: 'row' } & RowDef)
  /** A box with a side color holding other parts; boxes do not nest. */
  | { type: 'container'; color?: string; spoiler?: boolean; parts: MessagePart[] };

export type MessagePartType = MessagePart['type'];

export interface MessageParts {
  layout?: MessageLayout;
  content?: string;
  embeds?: EmbedDef[];
  rows?: RowDef[];
  /** The modern layout's parts; a modern message has no content, embeds or rows. */
  parts?: MessagePart[];
  /** Older format, read as embeds[0]. */
  embed?: EmbedDef;
  /** Older format, read as the first row. */
  buttons?: ButtonDef[];
  /** Older format, read as a row of its own. */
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
  /** Chains of blocks shared by triggers; missing on older plugins. */
  flows?: FlowDef[];
  /** Editor pages; missing on older plugins. */
  pages?: PageDef[];
  triggers: Trigger[];
  createdAt?: string;
  updatedAt?: string;
}

export interface OutButton { label: string; style: ButtonStyleName; customId?: string; url?: string }
export interface OutMenu { customId: string; placeholder?: string; choices: MenuChoiceDef[]; maxPick: number }
export interface OutRow { buttons?: OutButton[]; menu?: OutMenu }

export interface OutEmbed {
  title?: string;
  url?: string;
  description?: string;
  color?: number;
  author?: { name: string; iconUrl?: string; url?: string };
  thumbnailUrl?: string;
  imageUrl?: string;
  footer?: { text: string; iconUrl?: string };
  timestamp?: boolean;
  fields?: Array<{ name: string; value: string; inline: boolean }>;
}

export type OutPart =
  | { type: 'text'; content: string }
  | { type: 'separator'; divider: boolean; large: boolean }
  | { type: 'gallery'; images: Array<{ url: string; description?: string }> }
  | { type: 'section'; content: string; button?: OutButton; thumbnailUrl?: string }
  | ({ type: 'row' } & OutRow)
  | { type: 'container'; color?: number; spoiler: boolean; parts: OutPart[] };

/** A message ready for the host to send: templates resolved, button ids made into custom ids. With parts it uses the modern layout. */
export interface OutMessage {
  content?: string;
  embeds?: OutEmbed[];
  rows?: OutRow[];
  parts?: OutPart[];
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
