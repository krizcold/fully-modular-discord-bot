/**
 * What the editor can build, described as data. The Web-UI renders its forms
 * from this, so a new block type needs a catalog entry here, a case in
 * validate.ts and a case in executor.ts, and no change to the frontend.
 */
import { LIMITS } from './limits';
import { PLUGIN_FORMAT_VERSION } from './types';

export type FieldKind =
  | 'text' | 'number' | 'boolean' | 'select' | 'choices'
  /** Message text with formatting and inserted values. */
  | 'richtext'
  /** One line of text that may hold inserted values. */
  | 'smarttext'
  | 'channel' | 'role' | 'user'
  | 'blocks' | 'embed' | 'buttons' | 'options' | 'variable' | 'scope'
  /** A whole message: layout, text, embeds, rows of buttons and menus, or the modern layout's parts. */
  | 'message'
  /** A dropdown menu on a message. */
  | 'menu'
  /** The fields of a form. */
  | 'formfields'
  /** One of this plugin's forms. */
  | 'form'
  /** One of this plugin's saved lists. */
  | 'collection'
  /** A value for each field of the picked list. */
  | 'recordvalues'
  /** Filters on the fields of the picked list. */
  | 'recordmatch'
  /** One field of the picked list. */
  | 'recordfield'
  /** One of this plugin's panels, with its settings. */
  | 'panel';

export interface FieldSpec {
  key: string;
  label: string;
  kind: FieldKind;
  help?: string;
  placeholder?: string;
  choices?: Array<{ value: string; label: string }>;
  /** Shown only when another field has one of these values. */
  showWhen?: { key: string; in: string[] };
}

export interface CatalogEntry {
  type: string;
  label: string;
  description: string;
  group?: string;
  /** Icon name the editor draws. */
  icon?: string;
  fields: FieldSpec[];
  defaults: Record<string, unknown>;
}

const MESSAGE_FIELDS: FieldSpec[] = [
  {
    key: 'message', label: 'Message', kind: 'message',
    help: `Classic: text, up to ${LIMITS.embedsMax} embeds and ${LIMITS.rowsMax} rows of buttons or menus. Modern: text, pictures, boxes and buttons in any order, up to ${LIMITS.componentsMax} pieces.`,
  },
];

export const TRIGGERS: CatalogEntry[] = [
  {
    type: 'slashCommand',
    label: 'Slash command',
    icon: 'slash',
    description: 'Runs when someone uses a /command. New or changed commands show up in Discord after Publish commands.',
    fields: [
      { key: 'name', label: 'Command name', kind: 'text', placeholder: 'hello', help: 'Lowercase letters, numbers and dashes.' },
      { key: 'description', label: 'Description', kind: 'text', placeholder: 'Says hello' },
      { key: 'options', label: 'Options', kind: 'options', help: 'Things the user fills in when they use the command.' },
      { key: 'testOnly', label: 'Where it works', kind: 'scope' },
    ],
    defaults: { name: '', description: '', options: [], testOnly: true, actions: [] },
  },
  {
    type: 'message',
    label: 'Message received',
    icon: 'message',
    description: 'Runs when someone sends a matching message.',
    fields: [
      {
        key: 'mode', label: 'When the message', kind: 'select',
        choices: [
          { value: 'contains', label: 'contains' },
          { value: 'equals', label: 'is exactly' },
          { value: 'startsWith', label: 'starts with' },
          { value: 'regex', label: 'matches a pattern (regular expression)' },
        ],
      },
      { key: 'text', label: 'Text', kind: 'text', placeholder: 'good morning' },
      { key: 'caseSensitive', label: 'Match capital letters exactly', kind: 'boolean' },
      { key: 'ignoreBots', label: 'Ignore messages from bots', kind: 'boolean' },
      { key: 'channelId', label: 'Only in this channel', kind: 'channel', help: 'Leave on "Any channel" to listen everywhere.' },
    ],
    defaults: { mode: 'contains', text: '', caseSensitive: false, ignoreBots: true, channelId: '', actions: [] },
  },
  {
    type: 'memberJoin',
    label: 'Member joins',
    icon: 'userPlus',
    description: 'Runs when someone joins the server.',
    fields: [],
    defaults: { actions: [] },
  },
  {
    type: 'button',
    label: 'Button pressed',
    icon: 'button',
    description: 'Runs when someone presses a button that this plugin sent.',
    fields: [{ key: 'buttonId', label: 'Button', kind: 'text', placeholder: 'claim', help: 'The same button name you gave the button in a message.' }],
    defaults: { buttonId: '', actions: [] },
  },
  {
    type: 'menu',
    label: 'Menu choice picked',
    icon: 'menu',
    description: 'Runs when someone picks from a dropdown menu that this plugin sent.',
    fields: [{ key: 'menuId', label: 'Menu', kind: 'text', placeholder: 'colors', help: 'The same menu name you gave the menu in a message.' }],
    defaults: { menuId: '', actions: [] },
  },
  {
    type: 'form',
    label: 'Form submitted',
    icon: 'form',
    description: 'Defines a form (a pop-up with up to 5 text fields) and runs when someone sends it. Open it with the "Open a form" block.',
    fields: [
      { key: 'formId', label: 'Form name', kind: 'text', placeholder: 'feedback', help: 'Lowercase letters, numbers and dashes.' },
      { key: 'title', label: 'Title', kind: 'text', placeholder: 'Send us feedback', help: `Shown at the top of the form, up to ${LIMITS.formTitleMax} characters.` },
      { key: 'fields', label: 'Fields', kind: 'formfields', help: `Up to ${LIMITS.formFieldsMax}. Each answer can be inserted in the blocks below.` },
    ],
    defaults: { formId: '', title: '', fields: [{ id: 'answer', label: 'Your answer', style: 'short', required: true }], actions: [] },
  },
  {
    type: 'panelOpened',
    label: 'Panel opened',
    icon: 'page',
    description: 'Runs when someone opens one of this plugin\'s panels, from the panel list, the web UI or an Open a panel block. Its blocks draw the first page.',
    fields: [{ key: 'panelId', label: 'Panel', kind: 'panel', help: 'Its name, where it is listed and who may open it.' }],
    defaults: { panelId: '', actions: [] },
  },
  {
    type: 'panelButton',
    label: 'Panel button pressed',
    icon: 'button',
    description: 'Runs when someone presses a button on a page of this panel. Its blocks draw the next page.',
    fields: [
      { key: 'panelId', label: 'Panel', kind: 'panel' },
      { key: 'buttonId', label: 'Button', kind: 'text', placeholder: 'settings', help: 'The same button name you gave a button on a panel page.' },
    ],
    defaults: { panelId: '', buttonId: '', actions: [] },
  },
];

export const BLOCKS: CatalogEntry[] = [
  {
    type: 'reply', label: 'Reply', group: 'Messages', icon: 'reply',
    description: 'Answers the command, button or message that started this.',
    fields: [...MESSAGE_FIELDS, { key: 'ephemeral', label: 'Only the user who used it can see the reply', kind: 'boolean', help: 'Works for commands and buttons.' }],
    defaults: { content: '', ephemeral: false },
  },
  {
    type: 'sendMessage', label: 'Send message', group: 'Messages', icon: 'send',
    description: 'Posts a message in a channel.',
    fields: [{ key: 'channelId', label: 'Channel', kind: 'channel' }, ...MESSAGE_FIELDS],
    defaults: { channelId: '{channel.id}', content: '' },
  },
  {
    type: 'sendDM', label: 'Send DM', group: 'Messages', icon: 'mail',
    description: 'Sends a private message to the user who started this.',
    fields: [...MESSAGE_FIELDS],
    defaults: { content: '' },
  },
  {
    type: 'addRole', label: 'Add role', group: 'Members', icon: 'userPlus',
    description: 'Gives someone a role. The bot needs Manage Roles, and its own role must be above that role.',
    fields: [
      { key: 'roleId', label: 'Role', kind: 'role' },
      { key: 'userId', label: 'Give it to', kind: 'user' },
    ],
    defaults: { roleId: '', userId: '' },
  },
  {
    type: 'removeRole', label: 'Remove role', group: 'Members', icon: 'userMinus',
    description: 'Takes a role away from someone.',
    fields: [
      { key: 'roleId', label: 'Role', kind: 'role' },
      { key: 'userId', label: 'Take it from', kind: 'user' },
    ],
    defaults: { roleId: '', userId: '' },
  },
  {
    type: 'setVariable', label: 'Change saved value', group: 'Data', icon: 'database',
    description: 'Sets, adds to or takes away from a value the bot remembers.',
    fields: [
      { key: 'name', label: 'Saved value', kind: 'variable' },
      { key: 'op', label: 'Do this', kind: 'select', choices: [{ value: 'set', label: 'Set it to' }, { value: 'add', label: 'Add' }, { value: 'subtract', label: 'Take away' }] },
      { key: 'value', label: 'Amount or value', kind: 'smarttext', placeholder: '1' },
      { key: 'userId', label: 'For', kind: 'user', help: 'Only for values kept per user.' },
    ],
    defaults: { name: '', op: 'set', value: '', userId: '' },
  },
  {
    type: 'setTemp', label: 'Remember for this run', group: 'Data', icon: 'tag',
    description: 'Keeps a value until this run ends, so later blocks can insert it.',
    fields: [{ key: 'name', label: 'Name', kind: 'text', placeholder: 'greeting' }, { key: 'value', label: 'Value', kind: 'smarttext' }],
    defaults: { name: '', value: '' },
  },
  {
    type: 'randomChoice', label: 'Random choice', group: 'Data', icon: 'shuffle',
    description: 'Picks one of the choices at random, so later blocks can insert it.',
    fields: [{ key: 'name', label: 'Name', kind: 'text', placeholder: 'answer' }, { key: 'choices', label: 'Choices', kind: 'choices' }],
    defaults: { name: '', choices: [] },
  },
  {
    type: 'math', label: 'Calculate', group: 'Data', icon: 'calc',
    description: 'Works out a number from two numbers or values, and keeps it for this run. Text that is not a number counts as 0.',
    fields: [
      { key: 'name', label: 'Keep the result as', kind: 'text', placeholder: 'total' },
      { key: 'left', label: 'First number', kind: 'smarttext', placeholder: '{var.points}' },
      {
        key: 'op', label: 'Do this', kind: 'select',
        choices: [
          { value: 'add', label: 'Add' },
          { value: 'subtract', label: 'Take away' },
          { value: 'multiply', label: 'Multiply by' },
          { value: 'divide', label: 'Divide by' },
          { value: 'remainder', label: 'Remainder after dividing by' },
          { value: 'power', label: 'To the power of' },
          { value: 'min', label: 'The lower of it and' },
          { value: 'max', label: 'The higher of it and' },
          { value: 'random', label: 'A random whole number up to' },
          { value: 'round', label: 'Round it' },
          { value: 'floor', label: 'Round it down' },
          { value: 'ceil', label: 'Round it up' },
          { value: 'abs', label: 'Drop its minus sign' },
        ],
      },
      { key: 'right', label: 'Second number', kind: 'smarttext', placeholder: '1', showWhen: { key: 'op', in: ['add', 'subtract', 'multiply', 'divide', 'remainder', 'power', 'min', 'max', 'random'] } },
      { key: 'decimals', label: 'Decimals', kind: 'number', help: `Empty keeps up to ${LIMITS.mathDecimalsMax} and drops trailing zeros. 2 always shows two, like 4.50.` },
    ],
    defaults: { name: '', left: '', op: 'add', right: '', decimals: '' },
  },
  {
    type: 'addText', label: 'Add to a text', group: 'Data', icon: 'textadd',
    description: 'Adds a piece to a text kept for this run. Inside Find in a list or Repeat it builds one line per record or per time.',
    fields: [
      { key: 'name', label: 'Text name', kind: 'text', placeholder: 'lines' },
      { key: 'value', label: 'Add this', kind: 'smarttext', placeholder: '{record.number}. {record.name}' },
      {
        key: 'separator', label: 'Between pieces', kind: 'select',
        choices: [{ value: 'line', label: 'A new line' }, { value: 'space', label: 'A space' }, { value: 'comma', label: 'A comma' }, { value: 'none', label: 'Nothing' }],
      },
    ],
    defaults: { name: '', value: '', separator: 'line' },
  },
  {
    type: 'if', label: 'Check a condition', group: 'Logic', icon: 'branch',
    description: 'Runs the Yes blocks or the No blocks. Text comparisons ignore capital letters.',
    fields: [
      { key: 'left', label: 'If', kind: 'smarttext', placeholder: 'Insert a value' },
      {
        key: 'op', label: 'Is', kind: 'select',
        choices: [
          { value: 'equals', label: 'equal to' },
          { value: 'notEquals', label: 'not equal to' },
          { value: 'contains', label: 'containing' },
          { value: 'startsWith', label: 'starting with' },
          { value: 'greaterThan', label: 'greater than' },
          { value: 'lessThan', label: 'less than' },
          { value: 'isEmpty', label: 'empty' },
          { value: 'isNotEmpty', label: 'not empty' },
          { value: 'hasRole', label: 'a user with the role' },
        ],
      },
      { key: 'right', label: 'This', kind: 'smarttext', showWhen: { key: 'op', in: ['equals', 'notEquals', 'contains', 'startsWith', 'greaterThan', 'lessThan', 'hasRole'] } },
      { key: 'then', label: 'Yes', kind: 'blocks' },
      { key: 'else', label: 'No', kind: 'blocks' },
    ],
    defaults: { left: '', op: 'equals', right: '', then: [], else: [] },
  },
  {
    type: 'repeat', label: 'Repeat', group: 'Logic', icon: 'repeat',
    description: `Runs the blocks inside it a number of times, up to ${LIMITS.repeatMax}. Inside, Time number counts 1, 2, 3.`,
    fields: [
      { key: 'times', label: 'How many times', kind: 'smarttext', placeholder: '3' },
      { key: 'then', label: 'Each time', kind: 'blocks' },
    ],
    defaults: { times: '3', then: [] },
  },
  {
    type: 'wait', label: 'Wait', group: 'Logic', icon: 'clock',
    description: `Pauses up to ${LIMITS.waitSecondsMax} seconds (${LIMITS.waitTotalSecondsMax} per run).`,
    fields: [{ key: 'seconds', label: 'Seconds', kind: 'number' }],
    defaults: { seconds: 2 },
  },
  {
    type: 'showForm', label: 'Open a form', group: 'Messages', icon: 'form',
    description: 'Opens one of this plugin\'s forms. It must be the first answer to a command, button or menu, before any Reply or Wait.',
    fields: [{ key: 'formId', label: 'Form', kind: 'form' }],
    defaults: { formId: '' },
  },
  {
    type: 'addRecord', label: 'Add to a list', group: 'Saved lists', icon: 'listadd',
    description: 'Saves a new record in one of this plugin\'s lists, kept per server. Blocks after it can insert its values.',
    fields: [
      { key: 'collection', label: 'List', kind: 'collection' },
      { key: 'values', label: 'Values', kind: 'recordvalues', help: 'Left empty, a text field stays empty and a number field starts at 0.' },
    ],
    defaults: { collection: '', values: {} },
  },
  {
    type: 'findRecords', label: 'Find in a list', group: 'Saved lists', icon: 'search',
    description: `Finds the records that pass the filters and runs the first blocks once for each, up to ${LIMITS.findLimitMax}. The other blocks run when nothing is found.`,
    fields: [
      { key: 'collection', label: 'List', kind: 'collection' },
      { key: 'match', label: 'Only records where', kind: 'recordmatch', help: 'With no filter, every record counts.' },
      {
        key: 'sort', label: 'Order', kind: 'select',
        choices: [
          { value: 'newest', label: 'Newest first' },
          { value: 'oldest', label: 'Oldest first' },
          { value: 'highest', label: 'Highest number first' },
          { value: 'lowest', label: 'Lowest number first' },
        ],
      },
      { key: 'sortBy', label: 'Sort by', kind: 'recordfield', showWhen: { key: 'sort', in: ['highest', 'lowest'] } },
      { key: 'limit', label: 'At most', kind: 'number', help: `1 to ${LIMITS.findLimitMax} records.` },
      { key: 'then', label: 'For each record', kind: 'blocks' },
      { key: 'else', label: 'None found', kind: 'blocks' },
    ],
    defaults: { collection: '', match: [], sort: 'newest', sortBy: '', limit: 10, then: [], else: [] },
  },
  {
    type: 'changeRecord', label: 'Change a record', group: 'Saved lists', icon: 'edit',
    description: 'Changes one field of a record. Inside Find in a list, it changes the record being looked at.',
    fields: [
      { key: 'collection', label: 'List', kind: 'collection' },
      { key: 'recordId', label: 'Record number', kind: 'smarttext', placeholder: '{record.id}', help: 'Leave it as Record number to change the record found or added just before.' },
      { key: 'field', label: 'Field', kind: 'recordfield' },
      { key: 'op', label: 'Do this', kind: 'select', choices: [{ value: 'set', label: 'Set it to' }, { value: 'add', label: 'Add' }, { value: 'subtract', label: 'Take away' }] },
      { key: 'value', label: 'Amount or value', kind: 'smarttext' },
    ],
    defaults: { collection: '', recordId: '{record.id}', field: '', op: 'set', value: '' },
  },
  {
    type: 'removeRecord', label: 'Remove a record', group: 'Saved lists', icon: 'trash',
    description: 'Deletes one record from a list. A number that is not there is noted in the run log.',
    fields: [
      { key: 'collection', label: 'List', kind: 'collection' },
      { key: 'recordId', label: 'Record number', kind: 'smarttext', placeholder: '{record.id}' },
    ],
    defaults: { collection: '', recordId: '{record.id}' },
  },
  {
    type: 'countRecords', label: 'Count records', group: 'Saved lists', icon: 'hash',
    description: 'Counts the records that pass the filters and keeps the number for this run.',
    fields: [
      { key: 'collection', label: 'List', kind: 'collection' },
      { key: 'match', label: 'Only records where', kind: 'recordmatch' },
      { key: 'name', label: 'Keep the count as', kind: 'text', placeholder: 'total' },
    ],
    defaults: { collection: '', match: [], name: 'total' },
  },
  {
    type: 'stop', label: 'Stop', group: 'Logic', icon: 'stop',
    description: 'Ends the run here; blocks after it do not run.',
    fields: [],
    defaults: {},
  },
  {
    type: 'log', label: 'Note in run log', group: 'Logic', icon: 'note',
    description: 'Writes a line to this plugin\'s run log in Plugin Studio. Nobody in Discord sees it.',
    fields: [{ key: 'text', label: 'Note', kind: 'smarttext' }],
    defaults: { text: '' },
  },
  {
    type: 'showPage', label: 'Show panel page', group: 'Panels', icon: 'page',
    description: 'What the panel shows. The panel system adds its Return and Close buttons under it. Buttons here start Panel button pressed triggers.',
    fields: [...MESSAGE_FIELDS],
    defaults: { layout: 'modern', content: '', parts: [{ type: 'container', parts: [{ type: 'text', content: '## Title' }] }] },
  },
  {
    type: 'showList', label: 'Show a list', group: 'Panels', icon: 'list',
    description: 'Shows records from a saved list on the panel page, a page at a time, with page buttons. Put it after Show panel page.',
    fields: [
      { key: 'collection', label: 'List', kind: 'collection' },
      { key: 'match', label: 'Only records where', kind: 'recordmatch', help: 'With no filter, every record is shown.' },
      {
        key: 'sort', label: 'Order', kind: 'select',
        choices: [
          { value: 'newest', label: 'Newest first' },
          { value: 'oldest', label: 'Oldest first' },
          { value: 'highest', label: 'Highest number first' },
          { value: 'lowest', label: 'Lowest number first' },
        ],
      },
      { key: 'sortBy', label: 'Sort by', kind: 'recordfield', showWhen: { key: 'sort', in: ['highest', 'lowest'] } },
      { key: 'item', label: 'Each line', kind: 'smarttext', placeholder: '**#{record.id}** {record.name}' },
      {
        key: 'view', label: 'Show it as', kind: 'select',
        choices: [
          { value: 'detailed', label: '5 at a time, each with an Open button' },
          { value: 'compact', label: '15 at a time, with a dropdown to open one' },
          { value: 'both', label: 'Both, with a button to switch' },
        ],
      },
      { key: 'openButton', label: 'Opening one presses', kind: 'text', placeholder: 'open', help: 'A Panel button pressed trigger with this button name runs, with the record number as {button.value}. Leave empty for a list without Open.' },
      { key: 'openLabel', label: 'Open button text', kind: 'text', placeholder: 'Open' },
      { key: 'empty', label: 'When the list is empty', kind: 'smarttext', placeholder: 'Nothing here yet.' },
    ],
    defaults: { collection: '', match: [], sort: 'newest', sortBy: '', item: '**#{record.id}**', view: 'detailed', openButton: '', openLabel: 'Open', empty: '' },
  },
  {
    type: 'notify', label: 'Show a notice', group: 'Panels', icon: 'check',
    description: 'A short notice beside the panel, such as "Saved".',
    fields: [
      {
        key: 'kind', label: 'Kind', kind: 'select',
        choices: [
          { value: 'success', label: 'Done' },
          { value: 'info', label: 'Information' },
          { value: 'warning', label: 'Warning' },
          { value: 'error', label: 'Error' },
        ],
      },
      { key: 'title', label: 'Title', kind: 'smarttext', placeholder: 'Saved' },
      { key: 'text', label: 'Text', kind: 'smarttext' },
    ],
    defaults: { kind: 'success', title: '', text: '' },
  },
  {
    type: 'closePanel', label: 'Close the panel', group: 'Panels', icon: 'stop',
    description: 'Closes the panel, as its Close button does.',
    fields: [],
    defaults: {},
  },
  {
    type: 'openPanel', label: 'Open a panel', group: 'Panels', icon: 'page',
    description: 'Answers a command, button or menu with one of this plugin\'s panels, for the person who used it.',
    fields: [{ key: 'panelId', label: 'Panel', kind: 'panel' }],
    defaults: { panelId: '' },
  },
];

export interface PlaceholderSpec {
  token: string;
  label: string;
  group: string;
  meaning: string;
  /** What the editor's preview shows in its place. */
  sample: string;
  /** Trigger types that have it; every trigger when left out. */
  triggers?: string[];
}

/** Values the editor offers in its Insert menu. Option, saved and temp values are added per plugin. */
export const PLACEHOLDERS: PlaceholderSpec[] = [
  { token: 'user', label: 'User (mention)', group: 'Who started it', meaning: 'Mentions the user who started this', sample: '@maya' },
  { token: 'user.name', label: 'User name', group: 'Who started it', meaning: 'Their name on the server', sample: 'Maya' },
  { token: 'user.username', label: 'Username', group: 'Who started it', meaning: 'Their Discord username', sample: 'maya_01' },
  { token: 'user.avatar', label: 'User picture', group: 'Who started it', meaning: 'A link to their profile picture, for an embed or a picture part', sample: 'https://cdn.discordapp.com/embed/avatars/0.png' },
  { token: 'user.id', label: 'User ID', group: 'Who started it', meaning: 'Their Discord ID', sample: '123456789012345678' },
  { token: 'server.name', label: 'Server name', group: 'Server', meaning: 'The server name', sample: 'Cookie Club' },
  { token: 'server.memberCount', label: 'Member count', group: 'Server', meaning: 'How many members the server has', sample: '42' },
  { token: 'server.icon', label: 'Server icon', group: 'Server', meaning: 'A link to the server icon; empty when the server has none', sample: 'https://cdn.discordapp.com/embed/avatars/1.png' },
  { token: 'server.id', label: 'Server ID', group: 'Server', meaning: 'The server ID', sample: '234567890123456789' },
  { token: 'channel', label: 'Channel (mention)', group: 'Channel', meaning: 'Mentions the channel it happened in (for a member join, the server\'s welcome channel)', sample: '#general' },
  { token: 'channel.name', label: 'Channel name', group: 'Channel', meaning: 'The channel name', sample: 'general' },
  { token: 'channel.id', label: 'Channel ID', group: 'Channel', meaning: 'The channel ID', sample: '345678901234567890' },
  { token: 'message.content', label: 'Message text', group: 'Message', meaning: 'The text of the message that matched', sample: 'good morning everyone', triggers: ['message'] },
  { token: 'menu.value', label: 'Picked value', group: 'Menu', meaning: 'The value of the choice that was picked (the first, when several were)', sample: 'red', triggers: ['menu'] },
  { token: 'menu.label', label: 'Picked label', group: 'Menu', meaning: 'The label of the choice that was picked', sample: 'Red', triggers: ['menu'] },
  { token: 'menu.values', label: 'All picked values', group: 'Menu', meaning: 'Every picked value, separated by commas', sample: 'red, blue', triggers: ['menu'] },
  { token: 'button.value', label: 'Carried value', group: 'Button', meaning: 'The value the pressed button carries, set on the button', sample: '123456789012345678', triggers: ['button', 'panelButton'] },
  { token: 'panel.name', label: 'Panel name', group: 'Panel', meaning: 'The name of the panel', sample: 'Suggestions', triggers: ['panelOpened', 'panelButton'] },
  { token: 'panel.channel', label: 'Panel channel', group: 'Panel', meaning: 'Mentions the channel picked when the panel asks for one', sample: '#ideas', triggers: ['panelOpened', 'panelButton'] },
  { token: 'record.id', label: 'Record number', group: 'Saved lists', meaning: 'The number of the record found, added or changed just before', sample: '12' },
  { token: 'record.by', label: 'Added by', group: 'Saved lists', meaning: 'Mentions who added the record', sample: '@maya' },
  { token: 'record.number', label: 'Position in results', group: 'Saved lists', meaning: 'Inside Find in a list: 1 for the first record, 2 for the next', sample: '1' },
  { token: 'found.count', label: 'Records found', group: 'Saved lists', meaning: 'How many records the last Find in a list matched', sample: '3' },
  { token: 'loop.number', label: 'Time number', group: 'Repeat', meaning: 'Inside Repeat: 1 the first time, 2 the next', sample: '1' },
  { token: 'loop.count', label: 'Times in all', group: 'Repeat', meaning: 'Inside Repeat: how many times it runs', sample: '3' },
  { token: 'bot.name', label: 'Bot name', group: 'Bot', meaning: 'The bot\'s name on the server', sample: 'Cookie Bot' },
  { token: 'bot.avatar', label: 'Bot picture', group: 'Bot', meaning: 'A link to the bot\'s profile picture', sample: 'https://cdn.discordapp.com/embed/avatars/2.png' },
  { token: 'bot.ping', label: 'Bot ping (ms)', group: 'Bot', meaning: 'The bot\'s connection delay in milliseconds', sample: '48' },
  { token: 'random:1-6', label: 'Random number', group: 'Random', meaning: 'A random whole number; change the range in the text', sample: '4' },
];

/** Starter plugins offered by New plugin. */
export interface TemplateSpec {
  key: string;
  label: string;
  group: 'Start' | 'From Example Commands';
  description: string;
  plugin: Record<string, unknown>;
}

export const TEMPLATES: TemplateSpec[] = [
  {
    key: 'blank',
    group: 'Start',
    description: 'An empty plugin.',
    label: 'Blank',
    plugin: { formatVersion: PLUGIN_FORMAT_VERSION, id: '', name: '', description: '', enabled: true, variables: [], triggers: [] },
  },
  {
    key: 'hello',
    group: 'Start',
    description: 'A command with an option and a condition.',
    label: 'Hello command',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'hello', name: 'Hello', description: 'A /hello command that greets someone.', enabled: true, variables: [],
      triggers: [{
        id: 'hello-cmd', type: 'slashCommand', name: 'hello', description: 'Say hello', testOnly: true,
        options: [{ name: 'who', description: 'Who to greet', type: 'user', required: false }],
        actions: [{
          type: 'if', left: '{option.who}', op: 'isEmpty', right: '',
          then: [{ type: 'reply', content: 'Hello {user}!' }],
          else: [{ type: 'reply', content: '{user} says hello to {option.who}!' }],
        }],
      }],
    },
  },
  {
    key: 'suggestions',
    group: 'Start',
    description: 'A saved list: people add ideas and vote; admins page through them in a panel.',
    label: 'Suggestion box (saved lists, panel)',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'suggestions', name: 'Suggestion box', description: 'Collects ideas from members.', enabled: true, variables: [],
      collections: [{ name: 'ideas', fields: [{ name: 'idea', type: 'text' }, { name: 'from', type: 'user' }, { name: 'votes', type: 'number' }] }],
      panels: [{ id: 'ideas', name: 'Suggestions', description: 'Page through the ideas and remove the ones that are done.', category: 'Plugins', icon: '\u{1F4A1}', access: { permission: 'manageGuild' } }],
      flows: [
        {
          id: 'ideas-list', name: 'Idea list', inputs: [],
          actions: [
            { type: 'countRecords', collection: 'ideas', match: [], name: 'total' },
            { type: 'showPage', layout: 'modern', content: '', parts: [{ type: 'container', parts: [{ type: 'text', content: '## Suggestions\n{temp.total} ideas, most votes first.' }] }] },
            { type: 'showList', collection: 'ideas', match: [], sort: 'highest', sortBy: 'votes', item: '**#{record.id}** {record.idea}\n-# {record.votes} votes, from {record.from}', view: 'both', openButton: 'open', openLabel: 'Open', empty: 'No ideas yet. Members add them with /suggest.' },
          ],
        },
        {
          id: 'idea-page', name: 'One idea', inputs: [],
          actions: [{
            type: 'findRecords', collection: 'ideas', match: [{ field: 'id', op: 'equals', value: '{button.value}' }], sort: 'newest', limit: 1,
            then: [{
              type: 'showPage', layout: 'modern', content: '', parts: [{
                type: 'container', parts: [
                  { type: 'text', content: '## Idea #{record.id}\n{record.idea}\n\nFrom {record.from}, with **{record.votes}** votes.' },
                  { type: 'row', buttons: [{ label: 'Remove idea', style: 'danger', buttonId: 'remove', value: '{record.id}' }, { label: 'Back to the list', style: 'secondary', buttonId: 'list' }] },
                ],
              }],
            }],
            else: [{ type: 'showPage', layout: 'modern', content: '', parts: [{ type: 'container', parts: [{ type: 'text', content: 'That idea is not in the list any more.' }, { type: 'row', buttons: [{ label: 'Back to the list', style: 'secondary', buttonId: 'list' }] }] }] }],
          }],
        },
        {
          id: 'idea-remove', name: 'Remove an idea', inputs: [],
          actions: [
            { type: 'removeRecord', collection: 'ideas', recordId: '{button.value}' },
            { type: 'notify', kind: 'success', title: 'Removed', text: 'Idea #{button.value} is gone.' },
            { type: 'countRecords', collection: 'ideas', match: [], name: 'total' },
            { type: 'showPage', layout: 'modern', content: '', parts: [{ type: 'container', parts: [{ type: 'text', content: '## Suggestions\n{temp.total} ideas, most votes first.' }] }] },
            { type: 'showList', collection: 'ideas', match: [], sort: 'highest', sortBy: 'votes', item: '**#{record.id}** {record.idea}\n-# {record.votes} votes, from {record.from}', view: 'both', openButton: 'open', openLabel: 'Open', empty: 'No ideas yet. Members add them with /suggest.' },
          ],
        },
      ],
      triggers: [
        { id: 'ideas-open', type: 'panelOpened', panelId: 'ideas', flow: 'ideas-list', actions: [] },
        { id: 'ideas-back', type: 'panelButton', panelId: 'ideas', buttonId: 'list', flow: 'ideas-list', actions: [] },
        { id: 'idea-open', type: 'panelButton', panelId: 'ideas', buttonId: 'open', flow: 'idea-page', actions: [] },
        { id: 'idea-remove-btn', type: 'panelButton', panelId: 'ideas', buttonId: 'remove', flow: 'idea-remove', actions: [] },
        {
          id: 'suggest-cmd', type: 'slashCommand', name: 'suggest', description: 'Suggest an idea', testOnly: true,
          options: [{ name: 'idea', description: 'Your idea', type: 'string', required: true }],
          actions: [
            { type: 'addRecord', collection: 'ideas', values: { idea: '{option.idea}', from: '{user}' } },
            { type: 'reply', ephemeral: true, content: 'Thanks {user}! Your idea is saved as **#{record.id}**.' },
          ],
        },
        {
          id: 'ideas-cmd', type: 'slashCommand', name: 'ideas', description: 'Show the latest ideas', testOnly: true, options: [],
          actions: [
            {
              type: 'findRecords', collection: 'ideas', match: [], sort: 'newest', limit: 5,
              then: [{ type: 'addText', name: 'list', value: '**#{record.id}** {record.idea} ({record.votes} votes, from {record.from})', separator: 'line' }],
              else: [{ type: 'reply', content: 'No ideas yet. Add one with /suggest.' }, { type: 'stop' }],
            },
            { type: 'reply', content: '**Latest ideas** ({found.count} in all)\n{temp.list}' },
          ],
        },
        {
          id: 'vote-cmd', type: 'slashCommand', name: 'vote', description: 'Vote for an idea', testOnly: true,
          options: [{ name: 'number', description: 'The idea number', type: 'integer', required: true }],
          actions: [
            { type: 'changeRecord', collection: 'ideas', recordId: '{option.number}', field: 'votes', op: 'add', value: '1' },
            {
              type: 'if', left: '{record.id}', op: 'equals', right: '{option.number}',
              then: [{ type: 'reply', ephemeral: true, content: 'Voted! Idea #{record.id} has {record.votes} votes now.' }],
              else: [{ type: 'reply', ephemeral: true, content: 'There is no idea #{option.number}.' }],
            },
          ],
        },
      ],
    },
  },
  {
    key: 'counter',
    group: 'Start',
    description: 'A button and a value saved per user.',
    label: 'Cookie counter (buttons and variables)',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'cookies', name: 'Cookie counter', description: 'Users collect cookies with a button.', enabled: true,
      variables: [{ name: 'cookies', scope: 'user', default: 0 }],
      triggers: [
        {
          id: 'cookie-cmd', type: 'slashCommand', name: 'cookie', description: 'Get a cookie button', testOnly: true, options: [],
          actions: [{ type: 'reply', content: 'You have {var.cookies} cookies.', rows: [{ buttons: [{ label: 'Take a cookie', style: 'success', buttonId: 'take' }] }] }],
        },
        {
          id: 'take-btn', type: 'button', buttonId: 'take',
          actions: [
            { type: 'setVariable', name: 'cookies', op: 'add', value: '1' },
            { type: 'reply', ephemeral: true, content: 'Yum! You now have {var.cookies} cookies.' },
          ],
        },
      ],
    },
  },
  {
    key: 'welcome',
    group: 'Start',
    description: 'A message when someone joins, with a channel, texts, a colour and a role each server sets.',
    label: 'Welcome message',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'welcome', name: 'Welcome', description: 'Greets new members in a channel.', enabled: true, variables: [],
      settings: [
        { id: 'channel', type: 'channel', label: 'Welcome channel', description: "Empty means the server's own welcome channel." },
        { id: 'texts', type: 'texts', label: 'Welcome texts', default: 'Welcome to {server.name}, {user}!\nGlad you are here, {user}.\n{user} just joined. Say hi!' },
        { id: 'color', type: 'color', label: 'Colour', default: '#57F287' },
        { id: 'role', type: 'role', label: 'Role for new members', description: 'Empty gives no role.', group: 'Roles' },
      ],
      flows: [{
        id: 'greet', name: 'Greet', inputs: [],
        actions: [
          { type: 'setTemp', name: 'where', value: '{setting.channel}' },
          { type: 'if', left: '{temp.where}', op: 'isEmpty', then: [{ type: 'setTemp', name: 'where', value: '{channel.id}' }] },
          { type: 'sendMessage', channelId: '{temp.where}', embeds: [{ description: '{setting.texts}', color: '{setting.color}', footer: 'Member #{server.memberCount}' }] },
          { type: 'if', left: '{setting.role}', op: 'isNotEmpty', then: [{ type: 'addRole', roleId: '{setting.role}' }] },
        ],
      }],
      triggers: [{ id: 'join', type: 'memberJoin', flow: 'greet', actions: [] }],
    },
  },
  {
    key: 'dice',
    group: 'Start',
    description: 'Rolls dice with Repeat, adds them up with Calculate and lists each roll with Add to a text.',
    label: 'Dice roller',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'dice', name: 'Dice roller', description: 'A /roll command that rolls several dice.', enabled: true, variables: [],
      flows: [{
        id: 'roll', name: 'Roll', inputs: [],
        actions: [
          { type: 'math', name: 'dice', left: '{option.dice}', op: 'max', right: '1' },
          { type: 'math', name: 'sides', left: '{option.sides}', op: 'max', right: '2' },
          { type: 'setTemp', name: 'total', value: '0' },
          {
            type: 'repeat', times: '{temp.dice}',
            then: [
              { type: 'math', name: 'roll', left: '1', op: 'random', right: '{temp.sides}' },
              { type: 'math', name: 'total', left: '{temp.total}', op: 'add', right: '{temp.roll}' },
              { type: 'addText', name: 'rolls', value: '{temp.roll}', separator: 'comma' },
            ],
          },
          { type: 'reply', content: '{user} rolled {temp.dice}d{temp.sides}: {temp.rolls}\n**Total: {temp.total}**' },
        ],
      }],
      triggers: [{
        id: 'roll-cmd', type: 'slashCommand', name: 'roll', description: 'Roll some dice', testOnly: true, flow: 'roll',
        options: [
          { name: 'dice', description: `How many dice (1 to ${LIMITS.repeatMax})`, type: 'integer', required: true },
          { name: 'sides', description: 'Sides on each die', type: 'integer', required: true },
        ],
      }],
    },
  },
  {
    key: 'responder',
    group: 'Start',
    description: 'Answers a phrase with a random reply.',
    label: 'Auto responder',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'responder', name: 'Auto responder', description: 'Answers a phrase.', enabled: true, variables: [],
      triggers: [{
        id: 'gm', type: 'message', mode: 'contains', text: 'good morning', ignoreBots: true,
        actions: [{ type: 'randomChoice', name: 'reply', choices: ['Good morning {user}!', 'Morning! :sunny:', 'Rise and shine {user}'] }, { type: 'reply', content: '{temp.reply}' }],
      }],
    },
  },
  {
    key: 'shoutout',
    group: 'Start',
    description: 'A command and a button that share one flow; the button passes on the member it is about.',
    label: 'Shout-out (one flow, two triggers)',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'shoutout', name: 'Shout-out', description: 'Thanks a member, and lets others add their thanks.', enabled: true, variables: [],
      flows: [{
        id: 'thanks', name: 'Thank a member', inputs: [{ name: 'member', type: 'user', label: 'Member' }],
        actions: [{
          type: 'reply', content: 'Big thanks to {input.member}, from {user}!',
          rows: [{ buttons: [{ label: 'Thank them too', style: 'success', buttonId: 'thanks', value: '{input.member.id}' }] }],
        }],
      }],
      triggers: [
        {
          id: 'shoutout-cmd', type: 'slashCommand', name: 'shoutout', description: 'Thank a member in public', testOnly: true, flow: 'thanks',
          options: [{ name: 'member', description: 'Who to thank', type: 'user', required: true }],
        },
        { id: 'thanks-btn', type: 'button', buttonId: 'thanks', flow: 'thanks', fill: { member: { from: 'carried' } } },
      ],
    },
  },
  {
    key: 'topics',
    group: 'Start',
    description: 'Two rows of buttons under one message; every button starts the same trigger with its own value.',
    label: 'Topic picker (button rows)',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'topics', name: 'Topic picker', description: 'A /topics command with six buttons in two rows.', enabled: true,
      variables: [{ name: 'topic', scope: 'user', default: '' }],
      triggers: [
        {
          id: 'topics-cmd', type: 'slashCommand', name: 'topics', description: 'Pick what you want to hear about', testOnly: true, options: [],
          actions: [{
            type: 'reply', ephemeral: true,
            embeds: [{ title: 'What do you want to hear about?', description: 'Pick one. You can change it any time.', color: '#5865F2', footer: '{server.name}', timestamp: true }],
            rows: [
              { buttons: [
                { label: 'News', style: 'primary', buttonId: 'topic', value: 'news' },
                { label: 'Events', style: 'primary', buttonId: 'topic', value: 'events' },
                { label: 'Art', style: 'primary', buttonId: 'topic', value: 'art' },
              ] },
              { buttons: [
                { label: 'Music', style: 'secondary', buttonId: 'topic', value: 'music' },
                { label: 'Games', style: 'secondary', buttonId: 'topic', value: 'games' },
                { label: 'Movies', style: 'secondary', buttonId: 'topic', value: 'movies' },
              ] },
            ],
          }],
        },
        {
          id: 'topic-btn', type: 'button', buttonId: 'topic',
          actions: [{ type: 'setVariable', name: 'topic', op: 'set', value: '{button.value}' }, { type: 'reply', ephemeral: true, content: 'Saved: you picked **{button.value}**.' }],
        },
      ],
    },
  },
  {
    key: 'info-card',
    group: 'Start',
    description: 'A message in the modern layout: a colored box with a heading, a picture beside the text, a line and a button.',
    label: 'Server card (modern layout)',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'server-card', name: 'Server card', description: 'A /card command that shows the server in the modern layout.', enabled: true, variables: [],
      triggers: [
        {
          id: 'card-cmd', type: 'slashCommand', name: 'card', description: 'Show the server card', testOnly: true, options: [],
          actions: [{
            type: 'reply', layout: 'modern',
            parts: [{
              type: 'container', color: '#3BA55D',
              parts: [
                { type: 'section', content: '## {server.name}\n{server.memberCount} members and counting.', thumbnailUrl: '{bot.avatar}' },
                { type: 'separator', divider: true },
                { type: 'section', content: 'New here? Say hi to the server.', button: { label: 'Say hi', style: 'success', buttonId: 'say-hi' } },
              ],
            }],
          }],
        },
        { id: 'say-hi-btn', type: 'button', buttonId: 'say-hi', actions: [{ type: 'reply', content: '{user} says hi to everyone!' }] },
      ],
    },
  },
  {
    key: 'feedback',
    group: 'Start',
    description: 'A command that opens a form and posts the answers.',
    label: 'Feedback form',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'feedback', name: 'Feedback', description: 'A /feedback command with a form.', enabled: true, variables: [],
      triggers: [
        { id: 'feedback-cmd', type: 'slashCommand', name: 'feedback', description: 'Send feedback to the team', testOnly: true, options: [], actions: [{ type: 'showForm', formId: 'feedback' }] },
        {
          id: 'feedback-form', type: 'form', formId: 'feedback', title: 'Send us feedback',
          fields: [
            { id: 'topic', label: 'What is it about?', style: 'short', required: true, placeholder: 'The new channel' },
            { id: 'details', label: 'Tell us more', style: 'paragraph', required: false, maxLength: 1000 },
          ],
          actions: [{ type: 'reply', ephemeral: true, content: 'Thanks {user}! We got your feedback about **{form.topic}**.' }],
        },
      ],
    },
  },
  {
    key: 'color-menu',
    group: 'Start',
    description: 'A dropdown menu that answers with the pick.',
    label: 'Favorite color menu',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'colors', name: 'Favorite color', description: 'A /color command with a dropdown menu.', enabled: true,
      variables: [{ name: 'color', scope: 'user', default: '' }],
      triggers: [
        {
          id: 'color-cmd', type: 'slashCommand', name: 'color', description: 'Pick your favorite color', testOnly: true, options: [],
          actions: [{
            type: 'reply', ephemeral: true, content: 'Which color do you like best?',
            rows: [{ menu: { menuId: 'color', placeholder: 'Pick a color', maxPick: 1, choices: [{ label: 'Red', value: 'red' }, { label: 'Green', value: 'green' }, { label: 'Blue', value: 'blue' }] } }],
          }],
        },
        {
          id: 'color-pick', type: 'menu', menuId: 'color',
          actions: [{ type: 'setVariable', name: 'color', op: 'set', value: '{menu.value}' }, { type: 'reply', ephemeral: true, content: 'Saved: you like **{menu.label}**.' }],
        },
      ],
    },
  },
  {
    key: 'example-ping',
    group: 'From Example Commands',
    label: 'Ping',
    description: 'Like the Example Commands ping: answers with the bot\'s delay.',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'plugin-ping', name: 'Ping', description: 'Answers /plugin-ping with the bot\'s delay. The bot already has its own /ping.', enabled: true, variables: [],
      triggers: [{
        id: 'ping-cmd', type: 'slashCommand', name: 'plugin-ping', description: 'Check that the bot answers', testOnly: true, options: [],
        actions: [{ type: 'reply', content: '**Pong!** {bot.ping} ms' }],
      }],
    },
  },
  {
    key: 'example-button',
    group: 'From Example Commands',
    label: 'Ping button',
    description: 'Like the Example Commands ping-button: a message with a button that answers.',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'button-test', name: 'Button test', description: 'A message with a button that answers Pong.', enabled: true, variables: [],
      triggers: [
        {
          id: 'button-test-cmd', type: 'slashCommand', name: 'button-test', description: 'Shows a button to press', testOnly: true, options: [],
          actions: [{ type: 'reply', content: 'Click the button below to test!', rows: [{ buttons: [{ label: 'Click me!', style: 'primary', buttonId: 'ping' }] }] }],
        },
        { id: 'ping-btn', type: 'button', buttonId: 'ping', actions: [{ type: 'reply', ephemeral: true, content: 'Pong! {bot.ping} ms' }] },
      ],
    },
  },
  {
    key: 'example-user',
    group: 'From Example Commands',
    label: 'Ping a user',
    description: 'Like the Example Commands Ping User: mentions someone you pick.',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'ping-someone', name: 'Ping someone', description: 'Mentions the member you pick.', enabled: true, variables: [],
      triggers: [{
        id: 'ping-someone-cmd', type: 'slashCommand', name: 'ping-someone', description: 'Mention a member', testOnly: true,
        options: [{ name: 'member', description: 'Who to ping', type: 'user', required: true }],
        actions: [{ type: 'reply', content: 'Pong! {option.member} ({bot.ping} ms)' }],
      }],
    },
  },
  {
    key: 'example-modal',
    group: 'From Example Commands',
    label: 'Modal',
    description: 'Like the Example Commands modal-example: a form with a short and a long answer.',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'form-test', name: 'Form test', description: 'Opens a form and thanks the user.', enabled: true, variables: [],
      triggers: [
        { id: 'form-test-cmd', type: 'slashCommand', name: 'form-test', description: 'Shows an example form', testOnly: true, options: [], actions: [{ type: 'showForm', formId: 'example' }] },
        {
          id: 'example-form', type: 'form', formId: 'example', title: 'My example form',
          fields: [
            { id: 'color', label: "What's your favorite color?", style: 'short', required: true, placeholder: 'e.g., Blue' },
            { id: 'feedback', label: 'Any feedback for us?', style: 'paragraph', required: false, placeholder: 'Enter your feedback here...' },
          ],
          actions: [{
            type: 'if', left: '{form.feedback}', op: 'isEmpty', right: '',
            then: [{ type: 'reply', ephemeral: true, content: 'Thanks for submitting! Your favorite color is {form.color}.\nNo feedback provided.' }],
            else: [{ type: 'reply', ephemeral: true, content: 'Thanks for submitting! Your favorite color is {form.color}.\nWe appreciate your feedback: "{form.feedback}"' }],
          }],
        },
      ],
    },
  },
  {
    key: 'example-dropdown',
    group: 'From Example Commands',
    label: 'Dropdown',
    description: 'Like the Example Commands dropdown-example: three options and an answer.',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'menu-test', name: 'Menu test', description: 'A dropdown with three options.', enabled: true, variables: [],
      triggers: [
        {
          id: 'menu-test-cmd', type: 'slashCommand', name: 'menu-test', description: 'Shows a simple dropdown menu', testOnly: true, options: [],
          actions: [{
            type: 'reply', ephemeral: true, content: 'Please choose one:',
            rows: [{
              menu: {
                menuId: 'example', placeholder: 'Choose an option', maxPick: 1,
                choices: [
                  { label: 'Option 1', value: 'option_1', description: 'This is the first option.' },
                  { label: 'Option 2', value: 'option_2', description: 'This is the second option.' },
                  { label: 'Option 3', value: 'option_3', description: 'This is the third option.' },
                ],
              },
            }],
          }],
        },
        { id: 'menu-test-pick', type: 'menu', menuId: 'example', actions: [{ type: 'reply', ephemeral: true, content: 'You selected: {menu.value}' }] },
      ],
    },
  },
];

export function getCatalog() {
  return { formatVersion: PLUGIN_FORMAT_VERSION, triggers: TRIGGERS, blocks: BLOCKS, placeholders: PLACEHOLDERS, templates: TEMPLATES, limits: LIMITS };
}
