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
  from: 'option' | 'actor' | 'here' | 'form' | 'menu' | 'carried' | 'target' | 'value';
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
  /** Who may start it; empty means anyone. */
  access?: TriggerAccess;
}

/** Who may start a trigger. A member needs the permission and, when any roles are named, one of them. */
export interface TriggerAccess {
  permission?: PanelPermission;
  /** Role ids. */
  roles?: string[];
  /** A role or role list setting; the roles each server picks join the ones above. */
  rolesSetting?: string;
  /** What a member who may not use it is told; a default text when empty. */
  deny?: string;
}

/** What a server can change, edited in the bot's settings panel for the plugin. */
export type PluginSettingType = 'text' | 'texts' | 'number' | 'toggle' | 'color' | 'choice' | 'role' | 'roles' | 'channel' | 'channels';

export interface PluginSettingDef {
  id: string;
  type: PluginSettingType;
  label: string;
  description?: string;
  /** Settings with the same group share a section of the settings panel. */
  group?: string;
  default?: string | number | boolean | string[];
  /** For a choice. */
  options?: Array<{ value: string; label: string }>;
  /** For a number. */
  min?: number;
  max?: number;
}

export type SettingValues = Record<string, string | number | boolean | string[] | null | undefined>;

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

/** What a right-click command shows on: a message or a member. */
export type ContextMenuTarget = 'message' | 'user';

/** A command in the Apps menu when someone right-clicks a message or a member. */
export interface ContextMenuTrigger extends TriggerCommon {
  id: string;
  type: 'contextMenu';
  /** Shown in the menu; capitals and spaces allowed. */
  name: string;
  target: ContextMenuTarget;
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

export interface ReactionTrigger extends TriggerCommon {
  id: string;
  type: 'reaction';
  change: 'added' | 'removed';
  /** A standard emoji, a server emoji's name or id, or <:name:id>; empty means any. */
  emoji?: string;
  /** Only reactions in this channel; empty means any channel. */
  channelId?: string;
  /** Default true. */
  ignoreBots?: boolean;
  actions: Block[];
}

export interface MessageDeletedTrigger extends TriggerCommon {
  id: string;
  type: 'messageDeleted';
  channelId?: string;
  /** Default true. A message the bot never saw has no known writer and still runs it. */
  ignoreBots?: boolean;
  actions: Block[];
}

export interface ChannelDeletedTrigger extends TriggerCommon {
  id: string;
  type: 'channelDeleted';
  actions: Block[];
}

export interface MemberLeaveTrigger extends TriggerCommon {
  id: string;
  type: 'memberLeave';
  actions: Block[];
}

export type MemberChange = 'roleAdded' | 'roleRemoved' | 'nickname';

export interface MemberUpdateTrigger extends TriggerCommon {
  id: string;
  type: 'memberUpdate';
  change: MemberChange;
  /** For a role change: only this role; empty means any role. */
  roleId?: string;
  actions: Block[];
}

/** Runs in each server when the bot has logged in. */
export interface BotStartedTrigger extends TriggerCommon {
  id: string;
  type: 'botStarted';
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

/** What a form field asks for: typed text, a pick from choices, a tick, or a member, role or channel. */
export type FormFieldKind = 'text' | 'choice' | 'radio' | 'checkboxes' | 'tick' | 'user' | 'role' | 'channel';

/** A check the bot makes on typed text before the form's blocks run. */
export type FormFieldCheck = 'number' | 'whole' | 'duration' | 'link';

export interface FormFieldDef {
  /** Inserted as {form.<id>}. */
  id: string;
  label: string;
  /** Default text. */
  kind?: FormFieldKind;
  /** A line under the label. */
  description?: string;
  style: FormFieldStyle;
  /** For a tick, it must be ticked. */
  required?: boolean;
  placeholder?: string;
  minLength?: number;
  maxLength?: number;
  /** Text only. */
  check?: FormFieldCheck;
  /** With the number checks: the smallest and largest answer allowed. */
  min?: number;
  max?: number;
  /** For choice, radio and checkboxes; list choices come after these. */
  choices?: MenuChoiceDef[];
  fromList?: ListChoices;
  /** For choice, checkboxes, user, role and channel: how many may be picked. */
  minPick?: number;
  maxPick?: number;
}

/** What a member sent in a form, kept as a draft when the form goes back to them. Text and picks as values or ids, a tick as true or false. */
export type FormAnswers = Record<string, string | string[] | boolean>;

/** Defines a form (a Discord modal) and what runs when someone sends it. */
export interface FormTrigger extends TriggerCommon {
  id: string;
  type: 'form';
  formId: string;
  title: string;
  fields: FormFieldDef[];
  actions: Block[];
}

/** Someone opened one of this plugin's panels, from the panel list, the web UI or an Open a panel block. */
export interface PanelOpenedTrigger extends TriggerCommon {
  id: string;
  type: 'panelOpened';
  panelId: string;
  actions: Block[];
}

/** A button on a page of one of this plugin's panels was pressed. */
export interface PanelButtonTrigger extends TriggerCommon {
  id: string;
  type: 'panelButton';
  panelId: string;
  /** Matches the buttonId of a button on a panel page. */
  buttonId: string;
  actions: Block[];
}

/** Runs at a time a Plan a run block set, in the server it was planned in. */
export interface TimerTrigger extends TriggerCommon {
  id: string;
  type: 'timer';
  /** Matches the timerId of a Plan a run block. */
  timerId: string;
  actions: Block[];
}

/** Runs every N minutes in every server the bot is in. */
export interface ScheduleTrigger extends TriggerCommon {
  id: string;
  type: 'schedule';
  minutes: number;
  actions: Block[];
}

export type Trigger = SlashCommandTrigger | ContextMenuTrigger | MessageTrigger | MemberJoinTrigger | ReactionTrigger | MessageDeletedTrigger | ChannelDeletedTrigger | MemberLeaveTrigger | MemberUpdateTrigger | BotStartedTrigger | ButtonTrigger | MenuTrigger | FormTrigger | PanelOpenedTrigger | PanelButtonTrigger | TimerTrigger | ScheduleTrigger;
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
  /** Beside the label: a standard emoji, :name:, or a server emoji by name or as <:name:id>. */
  emoji?: string;
}

export interface MenuChoiceDef {
  label: string;
  value: string;
  description?: string;
  /** Beside the label in a dropdown menu; read like a button's. */
  emoji?: string;
}

/** Choices read from a saved list each time the message or form is drawn, one per record. */
export interface ListChoices {
  collection: string;
  match?: RecordMatch[];
  sort?: RecordSort;
  sortBy?: string;
  /** How many records at most; where they go may allow fewer. */
  limit?: number;
  /** Shown for each record, with {record.x}. */
  label: string;
  /** What a pick gives; {record.id} when empty. */
  value?: string;
  description?: string;
}

export interface MenuDef {
  /** The menu trigger it fires. */
  menuId: string;
  placeholder?: string;
  choices: MenuChoiceDef[];
  /** More choices, one per record of a saved list, after the fixed ones. */
  fromList?: ListChoices;
  /** How many choices can be picked at once; default 1. */
  maxPick?: number;
}

/** A button for each record of a saved list, each carrying its own value. */
export interface ListButtons extends ListChoices {
  buttonId: string;
  style: Exclude<ButtonStyleName, 'link'>;
}

/** One row under a message: up to five buttons, buttons made from a saved list, or one menu. */
export interface RowDef {
  buttons?: ButtonDef[];
  listButtons?: ListButtons;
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

/** Who a message notifies: the members it mentions (the default), no one, or only those listed. */
export type MessageNotify = 'mentioned' | 'none' | 'chosen';

export interface MessageParts {
  layout?: MessageLayout;
  notify?: MessageNotify;
  /** With notify chosen: members and roles, as mentions or ids, that may be inserted. */
  notifyWho?: string;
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

/** A time field holds Unix seconds. */
export type RecordFieldType = 'text' | 'number' | 'user' | 'time';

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

export type RecordSort = 'newest' | 'oldest' | 'highest' | 'lowest' | 'random';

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

export type MathOp =
  | 'add' | 'subtract' | 'multiply' | 'divide' | 'remainder' | 'power'
  | 'min' | 'max' | 'random' | 'round' | 'floor' | 'ceil' | 'abs';

export type TextSeparator = 'line' | 'space' | 'comma' | 'none';

/** later and earlier move a time by a length of time; read only reads it; between measures from one time to another. */
export type TimeOp = 'later' | 'earlier' | 'read' | 'between';

export type Block =
  /** keepAs keeps the sent message as {temp.<keepAs>} (a message link) for later blocks. */
  | ({ type: 'reply'; ephemeral?: boolean; keepAs?: string } & MessageParts)
  | ({ type: 'sendMessage'; channelId: string; keepAs?: string } & MessageParts)
  /** Changes a message the bot sent; `target` is a message link, "channel/message" or a message id here. */
  | ({ type: 'editMessage'; target: string } & MessageParts)
  /** Answers a message with a Discord reply, pinging its author when ping is true. */
  | ({ type: 'replyToMessage'; target: string; ping?: boolean; keepAs?: string } & MessageParts)
  | { type: 'deleteMessage'; target: string }
  /** Takes the buttons and menus off a message the bot sent, keeping its text. */
  | { type: 'removeButtons'; target: string }
  | ({ type: 'sendDM' } & MessageParts)
  | { type: 'addRole'; roleId: string; userId?: string }
  | { type: 'removeRole'; roleId: string; userId?: string }
  | { type: 'setVariable'; name: string; op: 'set' | 'add' | 'subtract'; value: string; userId?: string }
  | { type: 'setTemp'; name: string; value: string }
  | { type: 'randomChoice'; name: string; choices: string[] }
  /** Works out a number and keeps it as {temp.<name>}. */
  | { type: 'math'; name: string; left: string; op: MathOp; right?: string; decimals?: number }
  /** Adds a piece to the text kept as {temp.<name>}, such as one line per record. */
  | { type: 'addText'; name: string; value: string; separator: TextSeparator }
  /** Runs its blocks a number of times, with {loop.number} and {loop.count}. */
  | { type: 'repeat'; times: string; then: Block[] }
  | { type: 'if'; left: string; op: ConditionOp; right?: string; then: Block[]; else?: Block[] }
  /** Works out a time, or the time between two times, and keeps it as {temp.<name>}. */
  | { type: 'time'; name: string; from: string; op: TimeOp; amount?: string; to?: string }
  /** Saves a run of a Planned time reached trigger for later; it survives a restart. */
  | { type: 'planRun'; timerId: string; when: 'after' | 'at'; after?: string; at?: string; value?: string }
  /** Removes planned runs of a trigger in this server, those carrying `value` when one is given. */
  | { type: 'cancelRun'; timerId: string; value?: string }
  /** A wait between uses: while it lasts, `else` runs and the run stops. */
  | { type: 'cooldown'; name: string; duration: string; per: 'member' | 'server'; shorterRoles?: string; shorterDuration?: string; else?: Block[] }
  | { type: 'wait'; seconds: number }
  | { type: 'showForm'; formId: string }
  /** Sends the form back to the member with what is wrong, keeping their answers to fix; the run stops. */
  | { type: 'returnForm'; problem: string }
  /** With unless, adds only when no record passes those filters; else runs with the record that did. */
  | { type: 'addRecord'; collection: string; values: Record<string, string>; unless?: RecordMatch[]; else?: Block[] }
  /** With ties, records level with the last one shown come too; {record.rank} gives tied records the same place. */
  | { type: 'findRecords'; collection: string; match: RecordMatch[]; sort: RecordSort; sortBy?: string; limit: number; ties?: boolean; then: Block[]; else?: Block[] }
  /** max and min stop an add or take-away that would pass them; else runs then, or when there is no such record. */
  | { type: 'changeRecord'; collection: string; recordId: string; field: string; op: 'set' | 'add' | 'subtract'; value: string; max?: string; min?: string; else?: Block[] }
  /** Changes every record that passes the filters in one save; {found.count} says how many. */
  | { type: 'changeRecords'; collection: string; match: RecordMatch[]; field: string; op: 'set' | 'add' | 'subtract'; value: string }
  | { type: 'removeRecord'; collection: string; recordId: string }
  | { type: 'countRecords'; collection: string; match: RecordMatch[]; name: string }
  | { type: 'log'; text: string }
  | { type: 'stop' }
  /** What the panel shows: a message from the designer. */
  | ({ type: 'showPage' } & MessageParts)
  /** Records from a saved list on the panel page, a page at a time, with Open buttons that start a panel button trigger. */
  | ({ type: 'showList' } & PanelListBlock)
  /** A short notice beside the panel. */
  | { type: 'notify'; kind: NotifyKind; text: string; title?: string }
  | { type: 'closePanel' }
  /** Answers a command, button or menu with one of this plugin's panels. */
  | { type: 'openPanel'; panelId: string };

export type BlockType = Block['type'];

export type NotifyKind = 'success' | 'info' | 'warning' | 'error';

export type PanelListView = 'detailed' | 'compact' | 'both';

export interface PanelListBlock {
  collection: string;
  match: RecordMatch[];
  sort: RecordSort;
  sortBy?: string;
  /** One line per record, with {record.*} values. */
  item: string;
  /** detailed: a line and an Open button each; compact: short lines and a dropdown; both: a switch between the two. */
  view: PanelListView;
  /** The panel button trigger an Open press starts, with the record's number as {button.value}. */
  openButton?: string;
  openLabel?: string;
  /** Shown when the list is empty. */
  empty?: string;
}

/** Who may open a panel, on top of the panel system's own checks. */
export type PanelPermission = 'none' | 'manageGuild' | 'administrator' | 'manageRoles' | 'manageMessages' | 'manageChannels' | 'moderateMembers';

export interface PanelAccess {
  /** A Discord permission the member needs; default manageGuild. */
  permission?: PanelPermission;
  /** Members with any of these roles may open it; empty means no role is needed. */
  roles?: string[];
  /** Only these members may open it; empty means anyone who passes the other checks. */
  users?: string[];
  /** A role or role list setting; the roles each server picks join the ones above. */
  rolesSetting?: string;
}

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

/**
 * A panel, listed in the admin panel and the web UI like a module's. What it shows comes from
 * the flows its Panel opened and Panel button pressed triggers start.
 */
export interface PanelDef {
  id: string;
  name: string;
  description: string;
  /** Where it is listed; default "Plugins". */
  category?: string;
  /** An emoji beside its name in the list. */
  icon?: string;
  /** Lower comes first in the list. */
  order?: number;
  access?: PanelAccess;
  /** The web UI asks which channel it is for, as {panel.channel}. */
  requiresChannel?: boolean;
  /** Stays as a message that can be updated, instead of a private one. */
  persistent?: boolean;
  /** Round 5 format, turned into triggers and flows on load (engine/panelUpgrade.ts). */
  pages?: PanelPageDef[];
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
  /** What each server can change; missing on older plugins. */
  settings?: PluginSettingDef[];
  triggers: Trigger[];
  createdAt?: string;
  updatedAt?: string;
}

export interface OutButton { label: string; style: ButtonStyleName; customId?: string; url?: string; emoji?: string }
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
  /** Set when a block keeps the message, so the host finds out where it went. */
  keep?: boolean;
  /** Who it may notify; left out, every member it mentions and no role. */
  mentions?: 'none' | { users: string[]; roles: string[] };
}

/** Where a message is: its channel and its own id. */
export interface MessageRef {
  channelId: string;
  messageId: string;
}

/** A Show a list block, ready for the host to draw. */
export interface OutList {
  items: Array<{ id: number; line: string; label: string }>;
  view: PanelListView;
  openLabel: string;
  /** The Panel button pressed trigger an Open press starts. */
  openButton?: string;
  empty: string;
}

export interface OutFormField {
  id: string;
  kind: FormFieldKind;
  label: string;
  description?: string;
  style: FormFieldStyle;
  required: boolean;
  placeholder?: string;
  minLength?: number;
  maxLength?: number;
  /** Text filled in from a draft. */
  value?: string;
  /** Choice, radio and checkboxes, with the ones picked before marked. */
  choices?: Array<MenuChoiceDef & { picked?: boolean }>;
  minPick?: number;
  maxPick?: number;
  /** A tick, or the ids of members, roles or channels picked before. */
  ticked?: boolean;
  picked?: string[];
}

/** A form ready for the host to open. */
export interface OutForm {
  customId: string;
  title: string;
  fields: OutFormField[];
}

export interface ValidationIssue {
  path: string;
  message: string;
}
