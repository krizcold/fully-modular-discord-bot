import { ComponentType, DiscordjsError, GuildMember, HTTPError, InteractionType, type Client } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB123: a first answer that failed (reply, deferUpdate, deferReply, respond) leaves one [Interaction] line with
// Discord's code or the connection's error and the command or component it was for, and its handler goes on. Real
// interactions of a gateway client whose REST refuses every first answer.

const h = vi.hoisted(() => ({ commands: [] as any[], premium: {} as Record<string, unknown>, devs: [] as string[], runnable: { runnable: true } as { runnable: boolean; reason?: string } }));

vi.mock('../../src/bot/internalSetup/utils/getLocalCommands', () => ({ default: () => h.commands }));
vi.mock('../../src/bot/internalSetup/utils/premiumManager', async orig => ({ ...(await orig<object>()), getPremiumManager: () => h.premium }));
vi.mock('../../src/bot/internalSetup/utils/commandGate', async orig => ({ ...(await orig<object>()), isCommandRunnable: () => h.runnable }));
vi.mock('../../src/bot/internalSetup/utils/configManager', async orig => {
  const real = await orig<typeof import('../../src/bot/internalSetup/utils/configManager')>();
  return { ...real, getConfigProperty: (key: string) => (key === 'DEVS' ? h.devs : real.getConfigProperty(key)) };
});
vi.mock('../../src/bot/internalSetup/utils/settings/settingsStorage', async orig => ({
  ...(await orig<object>()),
  loadModuleSettings: () => ({ values: {}, sources: {}, schema: {} }),
  getMergedHardLimits: () => ({}),
  saveModuleSettings: () => false,
}));

import handleAutocomplete from '../../src/bot/internalSetup/events/interactionCreate/autocompleteHandler';
import handleButton, { registerButtonHandler } from '../../src/bot/internalSetup/events/interactionCreate/buttonHandler';
import { runCommand } from '../../src/bot/internalSetup/events/interactionCreate/handleCommands';
import handleDropdown, { registerDropdownHandler } from '../../src/bot/internalSetup/events/interactionCreate/dropdownHandler';
import handleModal, { registerModalHandler } from '../../src/bot/internalSetup/events/interactionCreate/modalSubmitHandler';
import { setupAccessLogChannel } from '../../src/bot/internalSetup/utils/accessLogChannel';
import { DataBackendUnavailableError } from '../../src/bot/internalSetup/utils/dataManager';
import { logLostAnswer } from '../../src/bot/internalSetup/utils/lostAnswer';
import { registerAdminPanelCloseHandler } from '../../src/bot/internalSetup/utils/panel/adminPanelHandlers';
import { registerPanelButtonHandler } from '../../src/bot/internalSetup/utils/panel/panelButtonHandler';
import { handleSettingsButton } from '../../src/bot/internalSetup/utils/settings/settingsHandlers';
import { rawButton, rawCommand, rawModal, rig, tick, user } from '../helpers/gateRig';
import { lostLines, unknownInteraction } from '../helpers/lostAnswer';

const refusedLine = (site: string) => `[Interaction] Discord refused the answer to an interaction (${site}): Unknown interaction (10062)`;

let lines: () => string[];
let errors: () => unknown[][];
beforeEach(() => {
  h.commands = [];
  h.premium = {};
  h.devs = [];
  h.runnable = { runnable: true };
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  errors = () => error.mock.calls;
  lines = lostLines();
});
afterEach(() => { vi.restoreAllMocks(); });

/** The gate rig with every first answer refused; `sent` holds the bodies that were tried, `r.wire` the later calls. */
function refusing() {
  const r = rig();
  const client = r.client as Client & Record<string, any>;
  client.buttonHandlers = new Map();
  client.dropdownHandlers = new Map();
  client.modalHandlers = new Map();
  const rest = client.rest as unknown as Record<string, (route: string, options?: { body?: any }) => Promise<unknown>>;
  const post = rest.post;
  const sent: any[] = [];
  rest.post = async (route, options = {}) => {
    if (!route.includes('/callback')) return post(route, options);
    sent.push(options.body);
    throw unknownInteraction();
  };
  return { client, sent, wire: r.wire, emit: r.emit };
}

let ids = 0;
const pressed = (customId: string, over: object = {}) => ({ ...rawButton(`${1_300_000_000_000_000_000n + BigInt(++ids)}`), data: { custom_id: customId, component_type: ComponentType.Button }, ...over });
const typed = () => ({
  ...rawCommand(`ac-${++ids}`),
  guild_id: '77',
  type: InteractionType.ApplicationCommandAutocomplete,
  data: { id: '12', name: 'ping', type: 1, options: [] },
});

describe('the line', () => {
  const interaction = () => ({ commandName: 'ping' });
  it.each<[string, unknown, string]>([
    ['a lost connection', Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }), "Can't confirm that an interaction was acknowledged (command ping): other side closed (UND_ERR_SOCKET)"],
    ['a code the text holds already', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }), "Can't confirm that an interaction was acknowledged (command ping): read ECONNRESET"],
    ['a server error', new HTTPError(502, 'Bad Gateway', 'POST', 'http://x', {}), "Can't confirm that an interaction was acknowledged (command ping): Bad Gateway (HTTP 502)"],
    ['an error without a text', undefined, "Can't confirm that an interaction was acknowledged (command ping): unknown"],
    ['a request that ran into its own time limit', new DOMException('This operation was aborted', 'AbortError'), "Can't confirm that an interaction was acknowledged (command ping): Discord did not answer in time"],
    ['a refusal', unknownInteraction(), 'Discord refused the answer to an interaction (command ping): Unknown interaction (10062)'],
  ])('names %s', (_what, error, text) => {
    logLostAnswer(interaction(), error);
    expect(lines()).toEqual([`[Interaction] ${text}`]);
  });

  it('says that an answer discord.js held back was not sent', async () => {
    const { client, emit } = rig();
    await emit(rawCommand(`l-${++ids}`), async i => {
      await i.deferReply();
      const error = await i.deferReply().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DiscordjsError);
      logLostAnswer(i, error);
    });
    expect(client).toBeDefined();
    expect(lines()).toEqual(['[Interaction] The answer to an interaction was not sent (command ping): The reply to this interaction has already been sent or deferred. (InteractionAlreadyReplied)']);
  });

  it('comes once for an interaction, and again for the next one', () => {
    const first = interaction();
    logLostAnswer(first, unknownInteraction());
    logLostAnswer(first, new Error('later'));
    expect(lines()).toHaveLength(1);
    logLostAnswer(interaction(), unknownInteraction());
    expect(lines()).toHaveLength(2);
  });
});

describe('an autocomplete whose list is lost', () => {
  const command = (over: object = {}) => ({ name: 'ping', _moduleName: 'm', autocomplete: () => [{ name: 'a', value: 'a' }], ...over });
  const premium = (over: object = {}) => ({ getTierOverrides: () => ({}), hasFeatureAccess: () => false, hasUserFeatureAccess: () => false, ...over });
  const EMPTY: number[] = [0];

  it.each<[string, any[], object, number[]]>([
    ['of a command the bot does not have', [], premium(), EMPTY],
    ['of a module that is off', [command()], premium({ getTierOverrides: () => ({ _moduleEnabled: false }) }), EMPTY],
    ['of a command that is off', [command()], premium({ getTierOverrides: () => ({ _disabledCommands: ['ping'] }) }), EMPTY],
    ["above the server's tier", [command({ _tierRequirement: { minPriority: 2 } })], premium(), EMPTY],
    ["above the user's tier", [command({ _tierRequirement: { user: { minPriority: 2 } } })], premium(), EMPTY],
    ['of choices, with the empty list tried after it', [command()], premium(), [1, 0]],
  ])('%s', async (_what, commands, pm, tried) => {
    h.commands = commands;
    h.premium = pm as Record<string, unknown>;
    const { client, sent, emit } = refusing();
    const { error } = await emit(typed(), i => handleAutocomplete(client, i));
    expect(error).toBeUndefined();
    expect(sent.map(body => body.data.choices.length)).toEqual(tried);
    expect(lines()).toEqual([refusedLine('autocomplete ping')]);
    expect(errors()).toEqual([]);
  });

  it('after the module code threw, which is logged as before', async () => {
    h.commands = [command({ autocomplete: () => { throw new Error('module bug'); } })];
    h.premium = premium() as Record<string, unknown>;
    const { client, emit } = refusing();
    await emit(typed(), i => handleAutocomplete(client, i));
    expect(errors()).toEqual([['[Autocomplete] Error in autocomplete handler:', expect.objectContaining({ message: 'module bug' })]]);
    expect(lines()).toEqual([refusedLine('autocomplete ping')]);
  });
});

const asMember = (i: any) => {
  Object.defineProperty(i, 'member', { value: Object.create(GuildMember.prototype, { permissions: { value: { has: () => false } } }) });
  i.inGuild = () => true;
};

describe('a button whose answer is lost', () => {
  it.each<[string, object, (i: any) => void]>([
    ['pressed outside a server though it needs a permission', { permissionsRequired: ['BanMembers'], timeoutMs: null }, () => undefined],
    ['pressed without the permission it needs', { permissionsRequired: ['BanMembers'], timeoutMs: null }, asMember],
    ['pressed after its time', { timeoutMs: 1 }, () => undefined],
  ])('%s', async (_what, options, prepare) => {
    const { client, sent, emit } = refusing();
    const ran = vi.fn(async () => undefined);
    registerButtonHandler(client, 'go', ran, options as any);
    const { error } = await emit(pressed('go'), async i => { prepare(i); await handleButton(client, i); });
    expect(error).toBeUndefined();
    expect(ran).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
    expect(lines()).toEqual([refusedLine('button go')]);
  });

  it('after its handler threw', async () => {
    const { client, sent, emit } = refusing();
    registerButtonHandler(client, 'go', async () => { throw new Error('module bug'); }, { timeoutMs: null });
    const { error } = await emit(pressed('go'), i => handleButton(client, i));
    expect(error).toBeUndefined();
    expect(sent).toHaveLength(1);
    expect(lines()).toEqual([refusedLine('button go')]);
  });

  it('on a panel, whose error message is still tried', async () => {
    const { client, sent, emit } = refusing();
    registerPanelButtonHandler(client, async () => { throw new Error('panel bug'); }, new Map());
    await emit(pressed('panel_p1_btn_x'), i => handleButton(client, i));
    expect(sent).toHaveLength(1);
    expect(lines()).toEqual([refusedLine('button p1')]);
    expect(errors().map(call => call[0])).toContain('[PanelButtonHandler] Failed to send error response:');
  });

  it("that closes an admin panel, and the panel is not deleted", async () => {
    const { client, sent, wire, emit } = refusing();
    registerAdminPanelCloseHandler(client);
    const { error } = await emit(pressed('admin_panel_close'), i => handleButton(client, i));
    expect(error).toBeUndefined();
    expect(sent).toHaveLength(1);
    expect(wire).toEqual([]);
    expect(lines()).toEqual([refusedLine('button admin_panel_close')]);
    expect(errors()).toEqual([]);
  });

  it('that saves settings which could not be written: the panel comes back with its reason, and sends nothing itself', async () => {
    const { client, wire, emit } = refusing();
    let drawn: unknown;
    await emit(pressed('panel_settings_m_btn_save'), async interaction => {
      const state: any = { pendingChanges: { title: 'x' }, bases: new Map([['title', { saved: undefined, limit: {} }]]) };
      drawn = await handleSettingsButton({
        context: { interaction, client, guildId: '77' }, moduleName: 'm', category: 'c', panelId: 'settings_m',
        schema: { settings: {} }, getState: () => state, setState: () => undefined, render: () => ({ content: 'drawn' }),
      } as any, 'save');
    });
    expect(drawn).toMatchObject({ content: 'drawn', notification: { type: 'error', message: expect.stringMatching(/^Save not applied: /) } });
    expect(wire).toEqual([]);
    expect(lines()).toEqual([]);
  });

  it.each([
    ['seclog:shutdown-bot', false, null],
    ['seclog:shutdown-bot', true, 'control:shutdown-bot'],
    ['seclog:stop-webui', true, 'control:stop-webui'],
  ])('of the access log (%s, a developer: %s), and its signal goes out as before', async (customId, dev, signal) => {
    const realSend = process.send;
    const signals: any[] = [];
    (process as { send?: unknown }).send = (message: any) => { signals.push(message.type); return true; };
    try {
      h.devs = dev ? [user.id] : [];
      const { client, sent, emit } = refusing();
      setupAccessLogChannel(client);
      await emit(pressed(customId), async () => { await tick(10); });
      expect(sent).toHaveLength(1);
      expect(signals).toEqual(signal ? [signal] : []);
      expect(lines()).toEqual([refusedLine('button unregistered')]);
    } finally {
      (process as { send?: unknown }).send = realSend;
    }
  });
});

it('a form no handler takes: its lost acknowledgment is logged and the rest is tried as before', async () => {
  const { client, sent, emit } = refusing();
  client.modalHandlers!.set('other', { handler: async () => undefined } as any);
  const { error } = await emit(rawModal(`m-${++ids}`, false), i => handleModal(client, i));
  expect(error).toBeUndefined();
  expect(sent).toHaveLength(1);
  expect(lines()).toEqual([refusedLine('modal unregistered')]);
});

describe('NB128: the handlers log the key a component is registered under, never its custom id', () => {
  const USER = '880000000000000128';
  const boom = async () => { throw new Error('module bug'); };
  const asSelect = (customId: string) => pressed(customId, { data: { custom_id: customId, component_type: ComponentType.StringSelect, values: ['a'] } });
  const asModal = (customId: string) => { const raw = rawModal(`k-${++ids}`, false); return { ...raw, data: { ...raw.data, custom_id: customId } }; };
  const kinds = {
    button: { raw: (id: string) => pressed(id), handle: handleButton, tag: '[ButtonHandler]' },
    dropdown: { raw: asSelect, handle: handleDropdown, tag: '[DropdownHandler]' },
    modal: { raw: asModal, handle: handleModal, tag: '[ModalHandler]' },
  } as const;
  const press = async (kind: keyof typeof kinds, customId: string, register: (client: Client) => void, prepare: (i: any) => void = () => undefined) => {
    const { client, emit } = refusing();
    register(client);
    const spies = [vi.mocked(console.log), vi.mocked(console.warn), vi.mocked(console.error)];
    for (const spy of spies) spy.mockClear();
    await emit(kinds[kind].raw(customId) as any, async i => { prepare(i); await kinds[kind].handle(client, i); });
    const said = spies.flatMap(spy => spy.mock.calls).map(call => call.filter(part => typeof part === 'string').join(' '));
    expect(said.join('\n')).not.toContain(USER);
    return said.filter(line => line.startsWith(kinds[kind].tag));
  };

  it.each<[keyof typeof kinds, (client: Client, key: string) => void, string]>([
    ['button', (client, key) => registerButtonHandler(client, key, boom, { timeoutMs: null }), '[ButtonHandler] Error executing the handler of button KEY (UserLevel: -1):'],
    ['dropdown', (client, key) => registerDropdownHandler(client, key, boom, null), '[DropdownHandler] Error executing the handler of dropdown KEY:'],
    ['modal', (client, key) => registerModalHandler(client, key, boom), '[ModalHandler] Error executing the handler of modal KEY:'],
  ])('a %s whose handler threw, by its key and, for a panel, by the panel', async (kind, register, line) => {
    expect(await press(kind, `go_${USER}`, client => register(client, 'go'))).toEqual([line.replace('KEY', 'go')]);
    const part = kind === 'button' ? 'btn' : kind;
    expect(await press(kind, `panel_p1_${part}_${USER}`, client => register(client, 'panel'))).toContain(line.replace('KEY', 'p1'));
  });

  it.each(['button', 'dropdown', 'modal'] as const)('a %s no handler takes', async kind => {
    const other = (client: any) => { client[`${kind}Handlers`].set('other', { handler: boom, timeoutMs: null }); };
    expect(await press(kind, `go_${USER}`, other)).toEqual([`${kinds[kind].tag} No handler found for a ${kind}: its custom id matches no registered key.`]);
  });

  it('a button and a dropdown used after their time', async () => {
    expect(await press('button', `go_${USER}`, client => registerButtonHandler(client, 'go', boom, { timeoutMs: 1 }))).toEqual(['[ButtonHandler] Button interaction expired and ignored: go']);
    expect(await press('dropdown', `go_${USER}`, client => registerDropdownHandler(client, 'go', boom, 1))).toEqual(['[DropdownHandler] Dropdown interaction expired and ignored: go']);
  });

  it('a button that needs a permission, outside a server and without it', async () => {
    const register = (client: Client) => registerButtonHandler(client, 'go', boom, { permissionsRequired: ['BanMembers'], timeoutMs: null });
    expect(await press('button', `go_${USER}`, register)).toEqual(['[ButtonHandler] Button go requires permissions, but interaction is not in a guild or member data is unavailable.']);
    expect(await press('button', `go_${USER}`, register, asMember)).toEqual(["[ButtonHandler] User user lacks permission 'BanMembers' for button go"]);
  });
});

describe('a command whose answer is lost', () => {
  const run = async (command: object) => {
    const { client, sent, emit } = refusing();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const { error } = await emit(rawCommand(`c-${++ids}`), i => runCommand(client, i, { name: 'ping', ...command }));
      await tick(10);
      expect(error).toBeUndefined();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
    expect(sent).toHaveLength(1);
    expect(lines()).toEqual([refusedLine('command ping')]);
  };

  it('because the bot refused to run it, which ends no process', async () => {
    h.runnable = { runnable: false, reason: 'disabled' };
    await run({ callback: () => undefined });
  });

  it('after a write was refused', () => run({ callback: () => { throw new DataBackendUnavailableError('database-unreachable' as never); } }));

  it('of /ping, which ends no process', async () => {
    const ping = await vi.importActual<{ default: { callback: unknown } }>('../../src/bot/internalSetup/commands/ping');
    await run({ callback: ping.default.callback });
  });
});
