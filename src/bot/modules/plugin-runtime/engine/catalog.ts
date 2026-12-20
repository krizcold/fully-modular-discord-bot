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
  /** A message sent before: a kept one, the one a button is on, or a message link. */
  | 'messageref'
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
  | 'panel'
  /** One of this plugin's Planned time reached triggers. */
  | 'timer'
  /** One emoji: a standard one, :name:, or a server emoji. */
  | 'emoji';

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

const DURATION_HELP = 'Like 30s, 10m, 1.5h, 2d or 2 hours and 5 minutes. A plain number counts as minutes.';

const KEEP_AS: FieldSpec = {
  key: 'keepAs', label: 'Keep it as', kind: 'text', placeholder: 'post',
  help: 'Optional. Later blocks can change, answer or delete the message as {temp.<name>}. Save that value in a list to find the message in another run.',
};

const TARGET: FieldSpec = {
  key: 'target', label: 'Which message', kind: 'messageref',
  help: 'One kept by an earlier block, the message a button is on, a link saved in a list, or a link from Copy Message Link in Discord.',
};

const MESSAGE_FIELDS: FieldSpec[] = [
  {
    key: 'message', label: 'Message', kind: 'message',
    help: `Classic: text, up to ${LIMITS.embedsMax} embeds and ${LIMITS.rowsMax} rows of buttons or menus. Modern: text, pictures, boxes and buttons in any order, up to ${LIMITS.componentsMax} pieces.`,
  },
];

/** Who a message notifies, for the blocks that post to a channel. */
const NOTIFY_FIELDS: FieldSpec[] = [
  {
    key: 'notify', label: 'Who gets notified', kind: 'select',
    choices: [
      { value: 'mentioned', label: 'Every member it mentions' },
      { value: 'none', label: 'No one' },
      { value: 'chosen', label: 'Only the ones listed' },
    ],
    help: 'Mentions still show as names; this only decides who gets a notification. Roles and @everyone notify no one unless listed.',
  },
  {
    key: 'notifyWho', label: 'Notify only', kind: 'smarttext', placeholder: '{user} {record.member}',
    help: `Members and roles, as mentions or ids, up to ${LIMITS.notifyMax} of each. A role is notified only if the bot may mention it.`,
    showWhen: { key: 'notify', in: ['chosen'] },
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
    type: 'contextMenu',
    label: 'Right-click command',
    icon: 'pointer',
    description: 'Shows under Apps when someone right-clicks a message or a member. New or changed ones show up in Discord after Publish commands.',
    fields: [
      {
        key: 'target', label: 'Shows when right-clicking', kind: 'select',
        choices: [{ value: 'message', label: 'a message' }, { value: 'user', label: 'a member' }],
      },
      { key: 'name', label: 'Name in the menu', kind: 'text', placeholder: 'Save as quote', help: 'Up to 32 characters. Capitals and spaces are fine.' },
      { key: 'testOnly', label: 'Where it works', kind: 'scope' },
    ],
    defaults: { target: 'message', name: '', testOnly: true, actions: [] },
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
    type: 'memberLeave',
    label: 'Member leaves',
    icon: 'userMinus',
    description: 'Runs when someone leaves the server or is removed from it.',
    fields: [],
    defaults: { actions: [] },
  },
  {
    type: 'memberUpdate',
    label: 'Member changed',
    icon: 'tag',
    description: 'Runs when a member gets or loses a role, or changes their nickname in the server.',
    fields: [
      {
        key: 'change', label: 'When a member', kind: 'select',
        choices: [{ value: 'roleAdded', label: 'gets a role' }, { value: 'roleRemoved', label: 'loses a role' }, { value: 'nickname', label: 'changes their nickname' }],
      },
      { key: 'roleId', label: 'Only this role', kind: 'role', help: 'Leave empty for any role.', showWhen: { key: 'change', in: ['roleAdded', 'roleRemoved'] } },
    ],
    defaults: { change: 'roleAdded', roleId: '', actions: [] },
  },
  {
    type: 'reaction',
    label: 'Reaction added or removed',
    icon: 'smile',
    description: 'Runs when someone adds or takes away a reaction on a message in the server, sent by anyone.',
    fields: [
      { key: 'change', label: 'When a reaction is', kind: 'select', choices: [{ value: 'added', label: 'added' }, { value: 'removed', label: 'taken away' }] },
      { key: 'emoji', label: 'Emoji', kind: 'emoji', help: 'Leave empty for any emoji. For a server emoji, type its name.' },
      { key: 'channelId', label: 'Only in this channel', kind: 'channel', help: 'Leave on "Any channel" to listen everywhere.' },
      { key: 'ignoreBots', label: 'Ignore reactions from bots', kind: 'boolean' },
    ],
    defaults: { change: 'added', emoji: '', channelId: '', ignoreBots: true, actions: [] },
  },
  {
    type: 'messageDeleted',
    label: 'Message deleted',
    icon: 'trash',
    description: 'Runs when a message is deleted. Its text and who wrote it are known only for messages the bot saw since it last started.',
    fields: [
      { key: 'channelId', label: 'Only in this channel', kind: 'channel', help: 'Leave on "Any channel" to listen everywhere.' },
      { key: 'ignoreBots', label: 'Ignore messages from bots', kind: 'boolean' },
    ],
    defaults: { channelId: '', ignoreBots: true, actions: [] },
  },
  {
    type: 'channelDeleted',
    label: 'Channel deleted',
    icon: 'hash',
    description: 'Runs when a channel or category is deleted.',
    fields: [],
    defaults: { actions: [] },
  },
  {
    type: 'botStarted',
    label: 'Bot started',
    icon: 'power',
    description: 'Runs once in every server when the bot comes online, such as after a restart.',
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
    type: 'timer',
    label: 'Planned time reached',
    icon: 'alarm',
    description: 'Runs at a time a "Plan a run" block set, such as when a giveaway ends, in the server it was planned in. Planned runs are saved, so a restart does not lose them.',
    fields: [{ key: 'timerId', label: 'Planned run name', kind: 'text', placeholder: 'giveaway-end', help: 'Lowercase letters, numbers and dashes. Plan a run and Cancel planned runs blocks use this name.' }],
    defaults: { timerId: '', actions: [] },
  },
  {
    type: 'schedule',
    label: 'Every N minutes',
    icon: 'repeat',
    description: `Runs in every server the bot is in, every so many minutes (${LIMITS.scheduleMinutesMin} at least). The first run comes that long after the plugin is turned on, and a restart keeps the count.`,
    fields: [{ key: 'minutes', label: 'Every how many minutes', kind: 'number', help: `${LIMITS.scheduleMinutesMin} to ${LIMITS.scheduleMinutesMax} (a week). 60 is every hour, 1440 every day.` }],
    defaults: { minutes: 60, actions: [] },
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
    fields: [...MESSAGE_FIELDS, { key: 'ephemeral', label: 'Only the user who used it can see the reply', kind: 'boolean', help: 'Works for commands and buttons.' }, ...NOTIFY_FIELDS, KEEP_AS],
    defaults: { content: '', ephemeral: false },
  },
  {
    type: 'sendMessage', label: 'Send message', group: 'Messages', icon: 'send',
    description: 'Posts a message in a channel.',
    fields: [{ key: 'channelId', label: 'Channel', kind: 'channel' }, ...MESSAGE_FIELDS, ...NOTIFY_FIELDS, KEEP_AS],
    defaults: { channelId: '{channel.id}', content: '' },
  },
  {
    type: 'sendDM', label: 'Send DM', group: 'Messages', icon: 'mail',
    description: 'Sends a private message to the user who started this.',
    fields: [...MESSAGE_FIELDS],
    defaults: { content: '' },
  },
  {
    type: 'editMessage', label: 'Change a message', group: 'Messages', icon: 'edit',
    description: 'Changes a message the bot sent before, such as a poll\'s count or a giveaway that ended. The new message replaces the old one, buttons included, and keeps the same layout.',
    fields: [TARGET, ...MESSAGE_FIELDS],
    defaults: { target: '{message.link}', content: '' },
  },
  {
    type: 'replyToMessage', label: 'Reply to a message', group: 'Messages', icon: 'reply',
    description: 'Answers a message with a Discord reply, which shows the message it answers above it.',
    fields: [TARGET, ...MESSAGE_FIELDS, { key: 'ping', label: 'Notify its author', kind: 'boolean' }, ...NOTIFY_FIELDS, KEEP_AS],
    defaults: { target: '', content: '', ping: false },
  },
  {
    type: 'deleteMessage', label: 'Delete a message', group: 'Messages', icon: 'trash',
    description: 'Deletes a message. A message the bot did not send needs the Manage Messages permission in its channel.',
    fields: [TARGET],
    defaults: { target: '' },
  },
  {
    type: 'removeButtons', label: 'Remove buttons', group: 'Messages', icon: 'button',
    description: 'Takes the buttons and menus off a message the bot sent and keeps the rest, so nobody can press them any more.',
    fields: [TARGET],
    defaults: { target: '{message.link}' },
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
    type: 'time', label: 'Work out a time', group: 'Time', icon: 'calendar',
    description: 'Works out a time, such as an hour from now, or how long it is between two times, and keeps it for the blocks after it. Discord shows a time in each reader\'s own time zone.',
    fields: [
      { key: 'name', label: 'Keep it as', kind: 'text', placeholder: 'ends' },
      {
        key: 'op', label: 'Work out', kind: 'select',
        choices: [
          { value: 'later', label: 'a time later than' },
          { value: 'earlier', label: 'a time earlier than' },
          { value: 'read', label: 'a time, as it is' },
          { value: 'between', label: 'how long from one time to another' },
        ],
      },
      { key: 'from', label: 'From', kind: 'smarttext', placeholder: 'now', help: 'Empty means now. A time value, a time field of a record, "in 2h" or a date like 2026-12-25T18:00-03:00.' },
      { key: 'amount', label: 'By how long', kind: 'smarttext', placeholder: '1h', help: DURATION_HELP, showWhen: { key: 'op', in: ['later', 'earlier'] } },
      { key: 'to', label: 'Until', kind: 'smarttext', placeholder: 'now', help: 'Empty means now.', showWhen: { key: 'op', in: ['between'] } },
    ],
    defaults: { name: 'ends', op: 'later', from: '', amount: '1h' },
  },
  {
    type: 'planRun', label: 'Plan a run', group: 'Time', icon: 'alarm',
    description: `Starts a Planned time reached trigger later, in this server, with the same member and channel. It is saved, so a restart does not lose it; ${LIMITS.planDelayMinSeconds} seconds to ${LIMITS.planDelayMaxSeconds / 86400} days ahead.`,
    fields: [
      { key: 'timerId', label: 'Run', kind: 'timer' },
      {
        key: 'when', label: 'When', kind: 'select',
        choices: [{ value: 'after', label: 'after a length of time' }, { value: 'at', label: 'at a time' }],
      },
      { key: 'after', label: 'After', kind: 'smarttext', placeholder: '15s', help: DURATION_HELP, showWhen: { key: 'when', in: ['after'] } },
      { key: 'at', label: 'At', kind: 'smarttext', placeholder: '{record.ends}', help: 'A time value, such as one from Work out a time or a time field of a record.', showWhen: { key: 'when', in: ['at'] } },
      { key: 'value', label: 'Carry this value', kind: 'smarttext', placeholder: '{record.id}', help: `Up to ${LIMITS.timerValueMax} characters, given to the run as its carried value. A record number lets the run find its record.` },
    ],
    defaults: { timerId: '', when: 'after', after: '10m', value: '' },
  },
  {
    type: 'cancelRun', label: 'Cancel planned runs', group: 'Time', icon: 'alarmOff',
    description: 'Removes planned runs of a Planned time reached trigger in this server: all of them, or those carrying a value. How many went is kept as the cancelled count, so a button can tell whether it came in time.',
    fields: [
      { key: 'timerId', label: 'Run', kind: 'timer' },
      { key: 'value', label: 'Only those carrying', kind: 'smarttext', placeholder: '{button.value}', help: 'Empty cancels every planned run of it in this server.' },
    ],
    defaults: { timerId: '', value: '' },
  },
  {
    type: 'cooldown', label: 'Wait between uses', group: 'Time', icon: 'hourglass',
    description: 'Lets a member (or the whole server) use this once per wait. While the wait lasts, the blocks under While waiting run and the run stops there; with none, the member is told when they can use it again.',
    fields: [
      { key: 'name', label: 'Wait name', kind: 'text', placeholder: 'daily', help: 'Blocks with the same name share one wait.' },
      { key: 'duration', label: 'Wait', kind: 'smarttext', placeholder: '1d', help: DURATION_HELP },
      {
        key: 'per', label: 'For', kind: 'select',
        choices: [{ value: 'member', label: 'each member' }, { value: 'server', label: 'the whole server' }],
      },
      { key: 'shorterRoles', label: 'These roles wait less', kind: 'role', showWhen: { key: 'per', in: ['member'] } },
      { key: 'shorterDuration', label: 'They wait', kind: 'smarttext', placeholder: '12h', showWhen: { key: 'per', in: ['member'] } },
      { key: 'else', label: 'While waiting', kind: 'blocks' },
    ],
    defaults: { name: 'wait', duration: '1h', per: 'member', shorterRoles: '', shorterDuration: '', else: [] },
  },
  {
    type: 'showForm', label: 'Open a form', group: 'Messages', icon: 'form',
    description: 'Opens one of this plugin\'s forms. It must be the first answer to a command, button or menu, before any Reply or Wait.',
    fields: [{ key: 'formId', label: 'Form', kind: 'form' }],
    defaults: { formId: '' },
  },
  {
    type: 'returnForm', label: 'Send the form back', group: 'Messages', icon: 'form',
    description: 'Only after a form is sent. Stops here, keeps every answer and asks the member to fix them; their answers come back filled in when they press Fix my answers.',
    fields: [{ key: 'problem', label: 'What to fix', kind: 'richtext', placeholder: 'That event is full. Please pick another one.' }],
    defaults: { problem: 'Please check your answers.' },
  },
  {
    type: 'addRecord', label: 'Add to a list', group: 'Saved lists', icon: 'listadd',
    description: 'Saves a new record in one of this plugin\'s lists, kept per server. Blocks after it can insert its values.',
    fields: [
      { key: 'collection', label: 'List', kind: 'collection' },
      { key: 'values', label: 'Values', kind: 'recordvalues', help: 'Left empty, a text field stays empty and a number field starts at 0.' },
      { key: 'unless', label: 'Only when no record matches', kind: 'recordmatch', help: 'Leave it empty to always add. When a record matches, nothing is added and the Already there path runs with that record, even if two members press at the same moment.' },
      { key: 'else', label: 'Already there', kind: 'blocks' },
    ],
    defaults: { collection: '', values: {}, unless: [], else: [] },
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
          { value: 'random', label: 'In random order' },
        ],
      },
      { key: 'sortBy', label: 'Sort by', kind: 'recordfield', showWhen: { key: 'sort', in: ['highest', 'lowest'] } },
      { key: 'limit', label: 'At most', kind: 'number', help: `1 to ${LIMITS.findLimitMax} records. In random order, this many are drawn and none twice.` },
      { key: 'ties', label: 'Also show records tied with the last one', kind: 'boolean', help: `Records level with the last one shown come too, up to ${LIMITS.findLimitMax}. Place in ranking gives tied records the same place.`, showWhen: { key: 'sort', in: ['highest', 'lowest'] } },
      { key: 'then', label: 'For each record', kind: 'blocks' },
      { key: 'else', label: 'None found', kind: 'blocks' },
    ],
    defaults: { collection: '', match: [], sort: 'newest', sortBy: '', limit: 10, ties: false, then: [], else: [] },
  },
  {
    type: 'changeRecord', label: 'Change a record', group: 'Saved lists', icon: 'edit',
    description: 'Changes one field of a record. Inside Find in a list, it changes the record being looked at. With a limit, the check and the change happen together, so two members cannot both take the last seat.',
    fields: [
      { key: 'collection', label: 'List', kind: 'collection' },
      { key: 'recordId', label: 'Record number', kind: 'smarttext', placeholder: '{record.id}', help: 'Leave it as Record number to change the record found or added just before.' },
      { key: 'field', label: 'Field', kind: 'recordfield' },
      { key: 'op', label: 'Do this', kind: 'select', choices: [{ value: 'set', label: 'Set it to' }, { value: 'add', label: 'Add' }, { value: 'subtract', label: 'Take away' }] },
      { key: 'value', label: 'Amount or value', kind: 'smarttext' },
      { key: 'max', label: 'No higher than', kind: 'smarttext', placeholder: '{record.seats}', help: 'Leave it empty for no limit. A change that would go past it is left out and the Can\'t change path runs.', showWhen: { key: 'op', in: ['add', 'subtract'] } },
      { key: 'min', label: 'No lower than', kind: 'smarttext', placeholder: '0', help: 'Leave it empty for no limit.', showWhen: { key: 'op', in: ['add', 'subtract'] } },
      { key: 'else', label: 'Can\'t change', kind: 'blocks' },
    ],
    defaults: { collection: '', recordId: '{record.id}', field: '', op: 'set', value: '', max: '', min: '', else: [] },
  },
  {
    type: 'changeRecords', label: 'Change every match', group: 'Saved lists', icon: 'edit',
    description: 'Changes one field of every record that passes the filters, all in one go. Records found then says how many changed.',
    fields: [
      { key: 'collection', label: 'List', kind: 'collection' },
      { key: 'match', label: 'Only records where', kind: 'recordmatch', help: 'With no filter, every record changes.' },
      { key: 'field', label: 'Field', kind: 'recordfield' },
      { key: 'op', label: 'Do this', kind: 'select', choices: [{ value: 'set', label: 'Set it to' }, { value: 'add', label: 'Add' }, { value: 'subtract', label: 'Take away' }] },
      { key: 'value', label: 'Amount or value', kind: 'smarttext' },
    ],
    defaults: { collection: '', match: [], field: '', op: 'set', value: '' },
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
  { token: 'channel', label: 'Channel (mention)', group: 'Channel', meaning: 'Mentions the channel it happened in (for a member joining, leaving or changing, the server\'s welcome channel; for a deleted channel, its old name)', sample: '#general' },
  { token: 'channel.name', label: 'Channel name', group: 'Channel', meaning: 'The channel name', sample: 'general' },
  { token: 'channel.id', label: 'Channel ID', group: 'Channel', meaning: 'The channel ID', sample: '345678901234567890' },
  { token: 'message.link', label: 'This message (link)', group: 'Message', meaning: 'A link to the message the button, menu or reaction is on, the message that matched, or the message right-clicked', sample: 'https://discord.com/channels/1/2/3', triggers: ['button', 'menu', 'message', 'contextMenu', 'reaction'] },
  { token: 'message.content', label: 'Message text', group: 'Message', meaning: 'The text of the message that matched, was right-clicked, got the reaction or was deleted; empty for a deleted message the bot never saw', sample: 'good morning everyone', triggers: ['message', 'contextMenu', 'reaction', 'messageDeleted'] },
  { token: 'reaction.emoji', label: 'Emoji', group: 'Reaction', meaning: 'The emoji added or taken away, as it shows in a message', sample: '⭐', triggers: ['reaction'] },
  { token: 'reaction.emoji.id', label: 'Emoji ID', group: 'Reaction', meaning: 'The ID of a server emoji; empty for a standard one', sample: '678901234567890123', triggers: ['reaction'] },
  { token: 'change.role', label: 'Role (mention)', group: 'Member change', meaning: 'Mentions the role the member got or lost', sample: '@Helper', triggers: ['memberUpdate'] },
  { token: 'change.role.name', label: 'Role name', group: 'Member change', meaning: 'The name of the role the member got or lost', sample: 'Helper', triggers: ['memberUpdate'] },
  { token: 'change.role.id', label: 'Role ID', group: 'Member change', meaning: 'The ID of the role the member got or lost', sample: '789012345678901234', triggers: ['memberUpdate'] },
  { token: 'change.before', label: 'Nickname before', group: 'Member change', meaning: 'Their nickname before the change; empty when they had none', sample: 'Sammy', triggers: ['memberUpdate'] },
  { token: 'change.after', label: 'Nickname after', group: 'Member change', meaning: 'Their nickname now; empty when they removed it', sample: 'Sam the Great', triggers: ['memberUpdate'] },
  { token: 'target', label: 'Right-clicked member (mention)', group: 'Right-clicked', meaning: 'Mentions the member right-clicked, or who wrote the message right-clicked', sample: '@sam', triggers: ['contextMenu'] },
  { token: 'target.name', label: 'Right-clicked member name', group: 'Right-clicked', meaning: 'Their name on the server', sample: 'Sam', triggers: ['contextMenu'] },
  { token: 'target.id', label: 'Right-clicked member ID', group: 'Right-clicked', meaning: 'Their Discord ID', sample: '567890123456789012', triggers: ['contextMenu'] },
  { token: 'target.avatar', label: 'Right-clicked member picture', group: 'Right-clicked', meaning: 'A link to their profile picture', sample: 'https://cdn.discordapp.com/embed/avatars/3.png', triggers: ['contextMenu'] },
  { token: 'menu.value', label: 'Picked value', group: 'Menu', meaning: 'The value of the choice that was picked (the first, when several were)', sample: 'red', triggers: ['menu'] },
  { token: 'menu.label', label: 'Picked label', group: 'Menu', meaning: 'The label of the choice that was picked', sample: 'Red', triggers: ['menu'] },
  { token: 'menu.values', label: 'All picked values', group: 'Menu', meaning: 'Every picked value, separated by commas', sample: 'red, blue', triggers: ['menu'] },
  { token: 'button.value', label: 'Carried value', group: 'Button', meaning: 'The value the pressed button carries, set on the button', sample: '123456789012345678', triggers: ['button', 'panelButton'] },
  { token: 'panel.name', label: 'Panel name', group: 'Panel', meaning: 'The name of the panel', sample: 'Suggestions', triggers: ['panelOpened', 'panelButton'] },
  { token: 'panel.channel', label: 'Panel channel', group: 'Panel', meaning: 'Mentions the channel picked when the panel asks for one', sample: '#ideas', triggers: ['panelOpened', 'panelButton'] },
  { token: 'record.id', label: 'Record number', group: 'Saved lists', meaning: 'The number of the record found, added or changed just before', sample: '12' },
  { token: 'record.by', label: 'Added by', group: 'Saved lists', meaning: 'Mentions who added the record', sample: '@maya' },
  { token: 'record.number', label: 'Position in results', group: 'Saved lists', meaning: 'Inside Find in a list: 1 for the first record, 2 for the next', sample: '1' },
  { token: 'record.rank', label: 'Place in ranking', group: 'Saved lists', meaning: 'Inside Find in a list ordered by a number: tied records share a place, as in 1, 1, 3', sample: '1' },
  { token: 'found.count', label: 'Records found', group: 'Saved lists', meaning: 'How many records the last Find in a list matched, or Change every match changed', sample: '3' },
  { token: 'loop.number', label: 'Time number', group: 'Repeat', meaning: 'Inside Repeat: 1 the first time, 2 the next', sample: '1' },
  { token: 'loop.count', label: 'Times in all', group: 'Repeat', meaning: 'Inside Repeat: how many times it runs', sample: '3' },
  { token: 'now', label: 'Now', group: 'Time', meaning: 'The date and time now, shown in each reader\'s time zone', sample: 'December 18, 2026 4:20 PM' },
  { token: 'now.date', label: 'Today\'s date', group: 'Time', meaning: 'The date now, in each reader\'s time zone', sample: 'December 18, 2026' },
  { token: 'now.clock', label: 'Clock time now', group: 'Time', meaning: 'The time of day now, in each reader\'s time zone', sample: '4:20 PM' },
  { token: 'now.unix', label: 'Now (seconds)', group: 'Time', meaning: 'Now as Unix seconds, for comparing or calculating', sample: '1797600000' },
  { token: 'plan.time', label: 'Planned for', group: 'Time', meaning: 'When the last Plan a run block planned its run', sample: 'December 18, 2026 4:30 PM' },
  { token: 'plan.time.relative', label: 'Planned for (from now)', group: 'Time', meaning: 'The same time as "in 10 minutes", counting down', sample: 'in 10 minutes' },
  { token: 'cancelled.count', label: 'Runs cancelled', group: 'Time', meaning: 'How many planned runs the last Cancel planned runs block removed; 0 when it came too late', sample: '1' },
  { token: 'cooldown.left', label: 'Wait left', group: 'Time', meaning: 'Under While waiting: how long until they can use it again', sample: '4 minutes 10 seconds' },
  { token: 'cooldown.ready', label: 'Ready again', group: 'Time', meaning: 'Under While waiting: when they can use it again, as "in 4 minutes"', sample: 'in 4 minutes' },
  { token: 'timer.value', label: 'Carried value', group: 'Planned run', meaning: 'The value the Plan a run block gave this run', sample: '12', triggers: ['timer'] },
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
    key: 'reminders',
    group: 'Start',
    description: 'Reminders that survive a restart, a daily reward with a shorter wait for some roles, and a 15 second catch game.',
    label: 'Reminders and daily reward (time)',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'reminders', name: 'Reminders', description: 'Reminds members later and gives a daily reward.', enabled: true,
      variables: [{ name: 'coins', scope: 'user', default: 0 }],
      collections: [{ name: 'reminders', fields: [{ name: 'about', type: 'text' }, { name: 'due', type: 'time' }] }],
      settings: [{ id: 'fast', type: 'roles', label: 'Roles with a shorter daily wait', description: 'Members with one of these roles can claim the daily reward every 12 hours.' }],
      flows: [
        {
          id: 'remind', name: 'Set a reminder', inputs: [],
          actions: [
            { type: 'time', name: 'due', op: 'later', from: '', amount: '{option.in}' },
            {
              type: 'if', left: '{temp.due}', op: 'isEmpty',
              then: [{ type: 'reply', ephemeral: true, content: '"{option.in}" is not a length of time. Try 10m, 2h or 1d.' }, { type: 'stop' }],
            },
            { type: 'addRecord', collection: 'reminders', values: { about: '{option.about}', due: '{temp.due}' } },
            { type: 'planRun', timerId: 'remind', when: 'at', at: '{record.due}', value: '{record.id}' },
            { type: 'reply', ephemeral: true, content: 'I will remind you {record.due.relative}: {record.about}' },
          ],
        },
        {
          id: 'remind-due', name: 'Send the reminder', inputs: [],
          actions: [{
            type: 'findRecords', collection: 'reminders', match: [{ field: 'id', op: 'equals', value: '{timer.value}' }], sort: 'newest', limit: 1,
            then: [
              { type: 'sendMessage', channelId: '{channel.id}', content: '{record.by}, a reminder: {record.about}' },
              { type: 'removeRecord', collection: 'reminders', recordId: '{record.id}' },
            ],
          }],
        },
        {
          id: 'daily', name: 'Daily reward', inputs: [],
          actions: [
            {
              type: 'cooldown', name: 'daily', duration: '1d', per: 'member', shorterRoles: '{setting.fast}', shorterDuration: '12h',
              else: [{ type: 'reply', ephemeral: true, content: 'You already claimed it. Come back {cooldown.ready}.' }],
            },
            { type: 'setVariable', name: 'coins', op: 'add', value: '{random:10-50}' },
            { type: 'reply', content: '{user} claimed the daily reward and now has {var.coins} coins.' },
          ],
        },
        {
          id: 'catch', name: 'Catch game', inputs: [],
          actions: [
            { type: 'reply', keepAs: 'fish', content: 'A fish jumps! Press Catch within 15 seconds.', rows: [{ buttons: [{ label: 'Catch', style: 'success', buttonId: 'catch', value: '{user.id}' }] }] },
            { type: 'planRun', timerId: 'escaped', when: 'after', after: '15s', value: '{temp.fish}' },
          ],
        },
        {
          id: 'caught', name: 'Caught it', inputs: [],
          actions: [
            { type: 'cancelRun', timerId: 'escaped', value: '{message.link}' },
            {
              type: 'if', left: '{cancelled.count}', op: 'equals', right: '0',
              then: [{ type: 'reply', ephemeral: true, content: 'Too late, it got away.' }],
              else: [{ type: 'editMessage', target: '{message.link}', content: '{user} caught the fish!' }],
            },
          ],
        },
        {
          id: 'escaped', name: 'It got away', inputs: [],
          actions: [
            { type: 'removeButtons', target: '{timer.value}' },
            { type: 'replyToMessage', target: '{timer.value}', content: 'The fish got away from {user}.' },
          ],
        },
      ],
      triggers: [
        {
          id: 'remind-cmd', type: 'slashCommand', name: 'remind', description: 'Remind me later', testOnly: true, flow: 'remind',
          options: [
            { name: 'in', description: 'How long from now, like 10m, 2h or 1d', type: 'string', required: true },
            { name: 'about', description: 'What to remind you about', type: 'string', required: true },
          ],
        },
        { id: 'remind-time', type: 'timer', timerId: 'remind', flow: 'remind-due' },
        { id: 'daily-cmd', type: 'slashCommand', name: 'daily', description: 'Claim your daily reward', testOnly: true, flow: 'daily', options: [] },
        { id: 'fish-cmd', type: 'slashCommand', name: 'fish', description: 'Try to catch a fish', testOnly: true, flow: 'catch', options: [] },
        { id: 'catch-btn', type: 'button', buttonId: 'catch', flow: 'caught' },
        { id: 'escaped-time', type: 'timer', timerId: 'escaped', flow: 'escaped' },
      ],
    },
  },
  {
    key: 'poll',
    group: 'Start',
    description: 'A yes or no poll whose message counts the votes as they come in, and closes itself on time.',
    label: 'Poll with a closing time (change messages)',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'poll', name: 'Poll', description: 'Yes or no polls that close on time.', enabled: true, variables: [],
      collections: [
        { name: 'polls', fields: [{ name: 'question', type: 'text' }, { name: 'yes', type: 'number' }, { name: 'no', type: 'number' }, { name: 'post', type: 'text' }, { name: 'ends', type: 'time' }] },
        { name: 'votes', fields: [{ name: 'poll', type: 'number' }, { name: 'member', type: 'user' }] },
      ],
      flows: [
        {
          id: 'start', name: 'Start a poll', inputs: [],
          actions: [
            { type: 'time', name: 'ends', op: 'later', from: '', amount: '{option.minutes}m' },
            { type: 'addRecord', collection: 'polls', values: { question: '{option.question}', yes: '0', no: '0', ends: '{temp.ends}' } },
            {
              type: 'reply', keepAs: 'post', content: '**{record.question}**\nYes: 0, No: 0\nCloses {record.ends.relative}.',
              rows: [{ buttons: [{ label: 'Yes', style: 'success', buttonId: 'yes', value: '{record.id}' }, { label: 'No', style: 'danger', buttonId: 'no', value: '{record.id}' }] }],
            },
            { type: 'changeRecord', collection: 'polls', recordId: '{record.id}', field: 'post', op: 'set', value: '{temp.post}' },
            { type: 'planRun', timerId: 'close', when: 'at', at: '{record.ends}', value: '{record.id}' },
          ],
        },
        {
          id: 'vote', name: 'Count a vote', inputs: [{ name: 'pick', type: 'text', label: 'Yes or no' }, { name: 'poll', type: 'number', label: 'Poll number' }],
          actions: [
            {
              type: 'addRecord', collection: 'votes', values: { poll: '{input.poll}', member: '{user.id}' },
              unless: [{ field: 'poll', op: 'equals', value: '{input.poll}' }, { field: 'member', op: 'equals', value: '{user.id}' }],
              else: [{ type: 'reply', ephemeral: true, content: 'You already voted in this poll.' }, { type: 'stop' }],
            },
            {
              type: 'if', left: '{input.pick}', op: 'equals', right: 'yes',
              then: [{ type: 'changeRecord', collection: 'polls', recordId: '{input.poll}', field: 'yes', op: 'add', value: '1' }],
              else: [{ type: 'changeRecord', collection: 'polls', recordId: '{input.poll}', field: 'no', op: 'add', value: '1' }],
            },
            {
              type: 'editMessage', target: '{message.link}', content: '**{record.question}**\nYes: {record.yes}, No: {record.no}\nCloses {record.ends.relative}.',
              rows: [{ buttons: [{ label: 'Yes', style: 'success', buttonId: 'yes', value: '{record.id}' }, { label: 'No', style: 'danger', buttonId: 'no', value: '{record.id}' }] }],
            },
          ],
        },
        {
          id: 'close', name: 'Close the poll', inputs: [],
          actions: [{
            type: 'findRecords', collection: 'polls', match: [{ field: 'id', op: 'equals', value: '{timer.value}' }], sort: 'newest', limit: 1,
            then: [
              { type: 'editMessage', target: '{record.post}', content: '**{record.question}**\nYes: {record.yes}, No: {record.no}\nThis poll is closed.' },
              { type: 'replyToMessage', target: '{record.post}', content: 'The poll is closed: {record.yes} yes and {record.no} no.' },
            ],
          }],
        },
      ],
      triggers: [
        {
          id: 'poll-cmd', type: 'slashCommand', name: 'poll', description: 'Start a yes or no poll', testOnly: true, flow: 'start',
          options: [
            { name: 'question', description: 'What to ask', type: 'string', required: true },
            { name: 'minutes', description: 'How many minutes it stays open', type: 'integer', required: true },
          ],
        },
        { id: 'yes-btn', type: 'button', buttonId: 'yes', flow: 'vote', fill: { pick: { from: 'value', value: 'yes' }, poll: { from: 'carried' } } },
        { id: 'no-btn', type: 'button', buttonId: 'no', flow: 'vote', fill: { pick: { from: 'value', value: 'no' }, poll: { from: 'carried' } } },
        { id: 'close-time', type: 'timer', timerId: 'close', flow: 'close' },
      ],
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
    key: 'event-signup',
    group: 'Start',
    description: 'Members sign up for events from a saved list with a form of round buttons, a member menu and a tick box. A full event sends the form back with the answers kept.',
    label: 'Event sign-up (form from a list)',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'events', name: 'Event sign-up', description: 'Lists events and signs members up with a form.', enabled: true, variables: [],
      collections: [
        { name: 'events', fields: [{ name: 'name', type: 'text' }, { name: 'seats', type: 'number' }, { name: 'taken', type: 'number' }] },
        { name: 'signups', fields: [{ name: 'event', type: 'number' }, { name: 'member', type: 'user' }, { name: 'guests', type: 'number' }, { name: 'friend', type: 'text' }] },
      ],
      triggers: [
        {
          id: 'event-add-cmd', type: 'slashCommand', name: 'event-add', description: 'Add an event members can sign up for', testOnly: true,
          options: [
            { name: 'name', description: 'What the event is called', type: 'string', required: true },
            { name: 'seats', description: 'How many people can come', type: 'integer', required: true },
          ],
          actions: [
            { type: 'addRecord', collection: 'events', values: { name: '{option.name}', seats: '{option.seats}', taken: '0' } },
            { type: 'reply', ephemeral: true, content: 'Added **{record.name}** with {record.seats} seats.' },
          ],
        },
        {
          id: 'events-cmd', type: 'slashCommand', name: 'events', description: 'See the events and sign up', testOnly: true, options: [],
          actions: [{
            type: 'reply', content: '**Coming up**\nPress an event to sign up.',
            rows: [{ listButtons: { collection: 'events', sort: 'oldest', limit: 5, label: '{record.name}', buttonId: 'join', style: 'primary' } }],
          }],
        },
        { id: 'join-btn', type: 'button', buttonId: 'join', actions: [{ type: 'showForm', formId: 'signup' }] },
        {
          id: 'signup-form', type: 'form', formId: 'signup', title: 'Sign up for an event',
          fields: [
            { id: 'event', kind: 'radio', label: 'Which event?', style: 'short', required: true, choices: [], fromList: { collection: 'events', sort: 'oldest', limit: 10, label: '{record.name}', description: '{record.taken} of {record.seats} seats taken' } },
            { id: 'guests', label: 'How many guests are you bringing?', style: 'short', required: false, placeholder: '0', check: 'whole', min: 0, max: 3 },
            { id: 'friend', kind: 'user', label: 'Coming with a member?', description: 'Pick them so we can seat you together', style: 'short', required: false },
            { id: 'agree', kind: 'tick', label: 'I will follow the event rules', style: 'short', required: true },
          ],
          actions: [{
            type: 'findRecords', collection: 'events', match: [{ field: 'id', op: 'equals', value: '{form.event}' }], sort: 'newest', limit: 1,
            then: [
              {
                type: 'changeRecord', collection: 'events', recordId: '{record.id}', field: 'taken', op: 'add', value: '1', max: '{record.seats}',
                else: [{ type: 'returnForm', problem: '**{form.event.label}** is full. Please pick another event.' }],
              },
              {
                type: 'addRecord', collection: 'signups', values: { event: '{form.event}', member: '{user.id}', guests: '{form.guests}', friend: '{form.friend.id}' },
                unless: [{ field: 'event', op: 'equals', value: '{form.event}' }, { field: 'member', op: 'equals', value: '{user.id}' }],
                else: [
                  { type: 'changeRecord', collection: 'events', recordId: '{form.event}', field: 'taken', op: 'subtract', value: '1' },
                  { type: 'reply', ephemeral: true, content: 'You are already signed up for **{form.event.label}**.' },
                  { type: 'stop' },
                ],
              },
              { type: 'reply', ephemeral: true, content: 'You are signed up for **{form.event.label}**. See you there, {user}!' },
            ],
          }],
        },
      ],
    },
  },
  {
    key: 'giveaway',
    group: 'Start',
    description: 'Members enter once with a button and /draw picks winners at random. Pressing Enter twice is caught, even when both presses land together.',
    label: 'Giveaway (random draw)',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'giveaway', name: 'Giveaway', description: 'Runs a giveaway with an Enter button and a random draw.', enabled: true, variables: [],
      collections: [{ name: 'entries', fields: [{ name: 'member', type: 'user' }] }],
      triggers: [
        {
          id: 'giveaway-cmd', type: 'slashCommand', name: 'giveaway', description: 'Start a giveaway with an Enter button', testOnly: true,
          options: [{ name: 'prize', description: 'What the winner gets', type: 'string', required: true }],
          actions: [{ type: 'reply', content: '**Giveaway: {option.prize}**\nPress Enter to join. Winners are drawn with /draw.', rows: [{ buttons: [{ label: 'Enter', style: 'success', buttonId: 'enter' }] }] }],
        },
        {
          id: 'enter-btn', type: 'button', buttonId: 'enter',
          actions: [
            {
              type: 'addRecord', collection: 'entries', values: { member: '{user.id}' },
              unless: [{ field: 'member', op: 'equals', value: '{user.id}' }],
              else: [{ type: 'reply', ephemeral: true, content: 'You are already in. Good luck!' }, { type: 'stop' }],
            },
            { type: 'reply', ephemeral: true, content: 'You are in, {user}. Good luck!' },
          ],
        },
        {
          id: 'draw-cmd', type: 'slashCommand', name: 'draw', description: 'Draw three winners at random', testOnly: true, options: [],
          actions: [
            {
              type: 'findRecords', collection: 'entries', match: [], sort: 'random', limit: 3,
              then: [{ type: 'addText', name: 'winners', value: '{record.number}. {record.member}', separator: 'line' }],
              else: [{ type: 'reply', ephemeral: true, content: 'No one has entered yet.' }, { type: 'stop' }],
            },
            { type: 'reply', content: '**The winners are**\n{temp.winners}\nOut of {found.count} entries. Congratulations!' },
          ],
        },
      ],
    },
  },
  {
    key: 'quotes',
    group: 'Start',
    description: 'Right-click a message and pick Save as quote; /quote shows one at random. The same text is saved only once.',
    label: 'Quote book (right-click)',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'quotes', name: 'Quote book', description: 'Saves messages as quotes from the right-click menu.', enabled: true, variables: [],
      collections: [{ name: 'quotes', fields: [{ name: 'text', type: 'text' }, { name: 'author', type: 'user' }] }],
      triggers: [
        {
          id: 'save-quote', type: 'contextMenu', name: 'Save as quote', target: 'message', testOnly: true,
          actions: [
            {
              type: 'if', left: '{message.content}', op: 'isEmpty', right: '',
              then: [{ type: 'reply', ephemeral: true, content: 'That message has no text to save.' }, { type: 'stop' }],
              else: [],
            },
            {
              type: 'addRecord', collection: 'quotes', values: { text: '{message.content}', author: '{target.id}' },
              unless: [{ field: 'text', op: 'equals', value: '{message.content}' }],
              else: [{ type: 'reply', ephemeral: true, content: 'That quote is already saved as number {record.id}.' }, { type: 'stop' }],
            },
            { type: 'reply', ephemeral: true, content: 'Saved quote number {record.id} by {target.name}.' },
          ],
        },
        {
          id: 'quote-cmd', type: 'slashCommand', name: 'quote', description: 'Show a saved quote at random', testOnly: true, options: [],
          actions: [{
            type: 'findRecords', collection: 'quotes', match: [], sort: 'random', limit: 1,
            then: [{ type: 'reply', notify: 'none', content: '> {record.text}\n{record.author}, quote number {record.id}' }],
            else: [{ type: 'reply', ephemeral: true, content: 'No quotes yet. Right-click a message and pick Apps, then Save as quote.' }],
          }],
        },
      ],
    },
  },
  {
    key: 'star-board',
    group: 'Start',
    description: 'A star reaction copies the message into a channel you pick, once per message.',
    label: 'Star board (reactions)',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'star-board', name: 'Star board', description: 'Copies starred messages into a channel.', enabled: true, variables: [],
      settings: [{ id: 'board', type: 'channel', label: 'Star board channel' }],
      collections: [{ name: 'starred', fields: [{ name: 'message', type: 'text' }] }],
      triggers: [{
        id: 'star', type: 'reaction', change: 'added', emoji: '⭐', ignoreBots: true,
        actions: [
          {
            type: 'if', left: '{setting.board}', op: 'isEmpty', right: '',
            then: [{ type: 'stop' }],
            else: [],
          },
          {
            type: 'addRecord', collection: 'starred', values: { message: '{message.id}' },
            unless: [{ field: 'message', op: 'equals', value: '{message.id}' }],
            else: [{ type: 'stop' }],
          },
          { type: 'sendMessage', channelId: '{setting.board}', notify: 'none', content: '⭐ {message.content}\n{message.link}' },
        ],
      }],
    },
  },
  {
    key: 'member-log',
    group: 'Start',
    description: 'Posts in a log channel when a member leaves, gets or loses a role, or a channel is deleted.',
    label: 'Server log',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'server-log', name: 'Server log', description: 'Logs members leaving, role changes and deleted channels.', enabled: true, variables: [],
      settings: [{ id: 'log', type: 'channel', label: 'Log channel' }],
      triggers: [
        { id: 'left', type: 'memberLeave', actions: [{ type: 'sendMessage', channelId: '{setting.log}', notify: 'none', content: '{user.name} ({user}) left the server.' }] },
        { id: 'got-role', type: 'memberUpdate', change: 'roleAdded', actions: [{ type: 'sendMessage', channelId: '{setting.log}', notify: 'none', content: '{user} got {change.role}.' }] },
        { id: 'lost-role', type: 'memberUpdate', change: 'roleRemoved', actions: [{ type: 'sendMessage', channelId: '{setting.log}', notify: 'none', content: '{user} lost {change.role}.' }] },
        { id: 'channel-gone', type: 'channelDeleted', actions: [{ type: 'sendMessage', channelId: '{setting.log}', content: 'The channel {channel.name} was deleted.' }] },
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
