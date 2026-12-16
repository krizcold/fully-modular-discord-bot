/**
 * What the editor can build, described as data. The Web-UI renders its forms
 * from this, so a new block type needs a catalog entry here, a case in
 * validate.ts and a case in executor.ts, and no change to the frontend.
 */
import { LIMITS } from './limits';
import { PLUGIN_FORMAT_VERSION } from './types';

export type FieldKind =
  | 'text' | 'textarea' | 'number' | 'boolean' | 'select'
  | 'blocks' | 'embed' | 'buttons' | 'choices' | 'options' | 'variable';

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
  fields: FieldSpec[];
  defaults: Record<string, unknown>;
}

const MESSAGE_FIELDS: FieldSpec[] = [
  { key: 'content', label: 'Text', kind: 'textarea', placeholder: 'Hello {user}!' },
  { key: 'embed', label: 'Embed', kind: 'embed' },
  { key: 'buttons', label: 'Buttons', kind: 'buttons', help: `Up to ${LIMITS.buttonsMax}. A button fires the button trigger with the same id.` },
];

export const TRIGGERS: CatalogEntry[] = [
  {
    type: 'slashCommand',
    label: 'Slash command',
    description: 'Runs when someone uses a /command. Needs Publish commands before Discord shows it.',
    fields: [
      { key: 'name', label: 'Command name', kind: 'text', placeholder: 'hello', help: 'Lowercase, no spaces.' },
      { key: 'description', label: 'Description', kind: 'text', placeholder: 'Says hello' },
      { key: 'options', label: 'Options', kind: 'options', help: 'Read them with {option.name}. A user option also gives {option.name.id} and {option.name.name}.' },
      { key: 'testOnly', label: 'Test server only', kind: 'boolean', help: 'Registered in the GUILD_ID server only. Turn off to register it in every server.' },
    ],
    defaults: { name: '', description: '', options: [], testOnly: true, actions: [] },
  },
  {
    type: 'message',
    label: 'Message received',
    description: 'Runs when a message matches. Reading message text needs the Message Content intent.',
    fields: [
      {
        key: 'mode', label: 'Match', kind: 'select',
        choices: [
          { value: 'contains', label: 'Contains' },
          { value: 'equals', label: 'Is exactly' },
          { value: 'startsWith', label: 'Starts with' },
          { value: 'regex', label: 'Regular expression' },
        ],
      },
      { key: 'text', label: 'Text', kind: 'text', placeholder: 'good morning' },
      { key: 'caseSensitive', label: 'Match letter case', kind: 'boolean' },
      { key: 'ignoreBots', label: 'Ignore bots', kind: 'boolean' },
      { key: 'channelId', label: 'Only in channel', kind: 'text', placeholder: 'Channel id, or empty for any', help: 'Optional.' },
    ],
    defaults: { mode: 'contains', text: '', caseSensitive: false, ignoreBots: true, channelId: '', actions: [] },
  },
  {
    type: 'memberJoin',
    label: 'Member joins',
    description: 'Runs when someone joins a server. Needs the Server Members intent.',
    fields: [],
    defaults: { actions: [] },
  },
  {
    type: 'button',
    label: 'Button pressed',
    description: 'Runs when someone presses a button this plugin sent.',
    fields: [{ key: 'buttonId', label: 'Button id', kind: 'text', placeholder: 'claim', help: 'Use the same id on the button in a message block.' }],
    defaults: { buttonId: '', actions: [] },
  },
];

export const BLOCKS: CatalogEntry[] = [
  {
    type: 'reply', label: 'Reply', group: 'Messages',
    description: 'Answers the command, button or message that fired the trigger.',
    fields: [...MESSAGE_FIELDS, { key: 'ephemeral', label: 'Only the user sees it', kind: 'boolean', help: 'Commands and buttons only.' }],
    defaults: { content: '', ephemeral: false },
  },
  {
    type: 'sendMessage', label: 'Send message', group: 'Messages',
    description: 'Posts in a channel.',
    fields: [{ key: 'channelId', label: 'Channel', kind: 'text', placeholder: 'Channel id or {channel.id}' }, ...MESSAGE_FIELDS],
    defaults: { channelId: '{channel.id}', content: '' },
  },
  {
    type: 'sendDM', label: 'Send DM', group: 'Messages',
    description: 'Sends a direct message to the user who fired the trigger.',
    fields: [{ key: 'content', label: 'Text', kind: 'textarea' }, { key: 'embed', label: 'Embed', kind: 'embed' }],
    defaults: { content: '' },
  },
  {
    type: 'addRole', label: 'Add role', group: 'Members',
    description: 'Gives a role. The bot needs Manage Roles and a role above it.',
    fields: [
      { key: 'roleId', label: 'Role id', kind: 'text', placeholder: '123456789012345678' },
      { key: 'userId', label: 'User', kind: 'text', placeholder: 'Empty for the user who fired it, or {option.target.id}' },
    ],
    defaults: { roleId: '', userId: '' },
  },
  {
    type: 'removeRole', label: 'Remove role', group: 'Members',
    description: 'Takes a role away.',
    fields: [
      { key: 'roleId', label: 'Role id', kind: 'text' },
      { key: 'userId', label: 'User', kind: 'text', placeholder: 'Empty for the user who fired it' },
    ],
    defaults: { roleId: '', userId: '' },
  },
  {
    type: 'setVariable', label: 'Change variable', group: 'Data',
    description: 'Sets, adds to or subtracts from a saved variable.',
    fields: [
      { key: 'name', label: 'Variable', kind: 'variable' },
      { key: 'op', label: 'Action', kind: 'select', choices: [{ value: 'set', label: 'Set to' }, { value: 'add', label: 'Add' }, { value: 'subtract', label: 'Subtract' }] },
      { key: 'value', label: 'Value', kind: 'text', placeholder: '1' },
      { key: 'userId', label: 'For user', kind: 'text', placeholder: 'Empty for the user who fired it', help: 'User-scoped variables only.' },
    ],
    defaults: { name: '', op: 'set', value: '', userId: '' },
  },
  {
    type: 'setTemp', label: 'Set temp value', group: 'Data',
    description: 'Keeps a value for the rest of this run as {temp.name}.',
    fields: [{ key: 'name', label: 'Name', kind: 'text', placeholder: 'greeting' }, { key: 'value', label: 'Value', kind: 'text' }],
    defaults: { name: '', value: '' },
  },
  {
    type: 'randomChoice', label: 'Random choice', group: 'Data',
    description: 'Picks one of the choices into {temp.name}.',
    fields: [{ key: 'name', label: 'Name', kind: 'text', placeholder: 'answer' }, { key: 'choices', label: 'Choices', kind: 'choices' }],
    defaults: { name: '', choices: [] },
  },
  {
    type: 'if', label: 'If', group: 'Logic',
    description: 'Runs one list of blocks or the other. Text comparisons ignore letter case.',
    fields: [
      { key: 'left', label: 'Value', kind: 'text', placeholder: '{var.coins}' },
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
      { key: 'right', label: 'Compared to', kind: 'text', showWhen: { key: 'op', in: ['equals', 'notEquals', 'contains', 'startsWith', 'greaterThan', 'lessThan', 'hasRole'] } },
      { key: 'then', label: 'Then', kind: 'blocks' },
      { key: 'else', label: 'Otherwise', kind: 'blocks' },
    ],
    defaults: { left: '', op: 'equals', right: '', then: [], else: [] },
  },
  {
    type: 'wait', label: 'Wait', group: 'Logic',
    description: `Pauses up to ${LIMITS.waitSecondsMax} seconds (${LIMITS.waitTotalSecondsMax} per run).`,
    fields: [{ key: 'seconds', label: 'Seconds', kind: 'number' }],
    defaults: { seconds: 2 },
  },
  {
    type: 'stop', label: 'Stop', group: 'Logic',
    description: 'Ends the run here.',
    fields: [],
    defaults: {},
  },
  {
    type: 'log', label: 'Debug log', group: 'Logic',
    description: 'Writes a line to this plugin\'s run log in Plugin Studio. Nobody in Discord sees it.',
    fields: [{ key: 'text', label: 'Text', kind: 'text', placeholder: 'coins now {var.coins}' }],
    defaults: { text: '' },
  },
];

export const PLACEHOLDERS: Array<{ token: string; meaning: string }> = [
  { token: '{user}', meaning: 'Mention of the user who fired it' },
  { token: '{user.name}', meaning: 'Their display name' },
  { token: '{user.id}', meaning: 'Their id' },
  { token: '{server.name}', meaning: 'Server name' },
  { token: '{server.memberCount}', meaning: 'Member count' },
  { token: '{channel}', meaning: 'Mention of the channel' },
  { token: '{channel.id}', meaning: 'Channel id (for member join, the server system channel)' },
  { token: '{option.NAME}', meaning: 'A slash command option' },
  { token: '{message.content}', meaning: 'Message text (message triggers)' },
  { token: '{var.NAME}', meaning: 'A saved variable' },
  { token: '{temp.NAME}', meaning: 'A temp value from this run' },
  { token: '{random:1-6}', meaning: 'A random whole number' },
];

/** Starter plugins offered by New plugin. */
export const TEMPLATES: Array<{ key: string; label: string; plugin: Record<string, unknown> }> = [
  {
    key: 'blank',
    label: 'Blank',
    plugin: { formatVersion: PLUGIN_FORMAT_VERSION, id: '', name: '', description: '', enabled: true, variables: [], triggers: [] },
  },
  {
    key: 'hello',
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
    key: 'counter',
    label: 'Cookie counter (buttons and variables)',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'cookies', name: 'Cookie counter', description: 'Users collect cookies with a button.', enabled: true,
      variables: [{ name: 'cookies', scope: 'user', default: 0 }],
      triggers: [
        {
          id: 'cookie-cmd', type: 'slashCommand', name: 'cookie', description: 'Get a cookie button', testOnly: true, options: [],
          actions: [{ type: 'reply', content: 'You have {var.cookies} cookies.', buttons: [{ label: 'Take a cookie', style: 'success', buttonId: 'take' }] }],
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
    label: 'Welcome message',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'welcome', name: 'Welcome', description: 'Greets new members in a channel.', enabled: true, variables: [],
      triggers: [{
        id: 'join', type: 'memberJoin',
        actions: [{ type: 'sendMessage', channelId: '{channel.id}', content: 'Welcome to {server.name}, {user}! You are member #{server.memberCount}.' }],
      }],
    },
  },
  {
    key: 'responder',
    label: 'Auto responder',
    plugin: {
      formatVersion: PLUGIN_FORMAT_VERSION, id: 'responder', name: 'Auto responder', description: 'Answers a phrase.', enabled: true, variables: [],
      triggers: [{
        id: 'gm', type: 'message', mode: 'contains', text: 'good morning', ignoreBots: true,
        actions: [{ type: 'randomChoice', name: 'reply', choices: ['Good morning {user}!', 'Morning! :sunny:', 'Rise and shine {user}'] }, { type: 'reply', content: '{temp.reply}' }],
      }],
    },
  },
];

export function getCatalog() {
  return { formatVersion: PLUGIN_FORMAT_VERSION, triggers: TRIGGERS, blocks: BLOCKS, placeholders: PLACEHOLDERS, templates: TEMPLATES, limits: LIMITS };
}
