/**
 * Plugin panels as real panels: each one is registered with PanelManager, so it is listed in
 * the admin panel and the web UI like a module's, gets the panel system's Return and Close
 * buttons, and checks who may open it. What it shows comes from the flows its Panel opened
 * and Panel button pressed triggers start; lists use listUtils.
 */
import {
  ButtonInteraction,
  ChatInputCommandInteraction,
  ContextMenuCommandInteraction,
  Client,
  ContainerBuilder,
  Guild,
  GuildMember,
  MessageFlags,
  ModalSubmitInteraction,
  StringSelectMenuInteraction,
  TextDisplayBuilder,
} from 'discord.js';
import { PanelContext, PanelNotification, PanelOptions, PanelResponse } from '@bot/types/panelTypes';
import { createV2Response, V2Colors } from '@internal/utils/panel/v2';
import { MEMBER_PANEL_TEXTS } from '@internal/utils/panel/panelPermissions';
import { buildListView, createListState } from '@internal/utils/panel/listUtils';
import { loadCredentials } from '../../../../utils/envLoader';
import { NotifyKind, OutEmbed, OutForm, OutList, OutMessage, OutPart, PanelDef, PanelPermission, PluginDef, Trigger } from '../engine/types';
import { TemplateData } from '../engine/template';
import { parseLocalCustomId, RunInput, runTrigger, RunResult } from '../engine/executor';
import { FORM_PREFIX } from '../engine/limits';
import {
  formModalCustomId, listDropdownCustomId, listPanelId, panelButtonCustomId, panelKey, PanelView, parseFormModal, parseListDropdown, parsePanelPress,
} from '../engine/panels';
import { createDiscordHost, PERMISSIONS, toModal, toPayload } from './discordHost';
import { readAnswers } from './forms';
import { getPlugin, listPlugins } from './store';
import { recordRun } from './runLog';
import { dropSettingsSchema, settingsFor, settingsPanelFor } from './settings';
import { idsIn, settingData } from '../engine/settings';

export { panelKey };


/** Per panel manager: registered panel ids, with the settings they were registered with. */
const registeredBy = new WeakMap<object, Map<string, string>>();

function registeredFor(manager: object): Map<string, string> {
  let map = registeredBy.get(manager);
  if (!map) registeredBy.set(manager, (map = new Map()));
  return map;
}

function guildOf(client: Client, context: PanelContext): Guild | null {
  const credentials = loadCredentials();
  const id = context.guildId || credentials.MAIN_GUILD_ID || credentials.GUILD_ID || null;
  return id ? client.guilds.cache.get(id) ?? null : null;
}

function baseData(client: Client, guild: Guild, panel: PanelDef, context: PanelContext): TemplateData {
  const userId = context.userId;
  const user = client.users.cache.get(userId);
  const member = guild.members.cache.get(userId);
  const data: TemplateData = {
    'user': `<@${userId}>`,
    'user.id': userId,
    'user.name': member?.displayName ?? user?.globalName ?? user?.username ?? '',
    'user.username': user?.username ?? '',
    'user.avatar': (member ?? user)?.displayAvatarURL({ extension: 'png', size: 256 }) ?? '',
    'server.id': guild.id,
    'server.name': guild.name,
    'server.memberCount': String(guild.memberCount),
    'server.icon': guild.iconURL({ extension: 'png', size: 256 }) ?? '',
    'bot.name': guild.members.me?.displayName ?? client.user?.username ?? '',
    'bot.avatar': client.user?.displayAvatarURL({ extension: 'png', size: 256 }) ?? '',
    'bot.ping': String(Math.max(0, Math.round(client.ws.ping))),
    'panel.name': panel.name,
  };
  const channelId = context.channelId || context.interaction?.channelId || '';
  if (channelId) {
    const channel = guild.channels.cache.get(channelId);
    data['channel'] = `<#${channelId}>`;
    data['channel.id'] = channelId;
    data['channel.name'] = channel && 'name' in channel ? channel.name : '';
  }
  if (panel.requiresChannel && context.channelId) {
    data['panel.channel'] = `<#${context.channelId}>`;
    data['panel.channel.id'] = context.channelId;
  }
  return data;
}

function errorResponse(message: string): PanelResponse {
  const container = new ContainerBuilder().setAccentColor(V2Colors.danger);
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(message));
  return createV2Response([container]);
}

/** An error that concerns only the member who pressed, or tries to open the panel. */
function refusal(message: string): PanelResponse {
  return { ...errorResponse(message), onlyPresser: { type: 'error', message } };
}

const UNAVAILABLE = 'This panel is not available right now. Its plugin may be off or deleted.';
const NO_SERVER = 'This panel needs a server. Open it from inside the server it is for.';
const FAILED = 'This panel ran into a problem. The bot owner can see why in Plugin Studio.';
const UNKNOWN_MEMBER = 10007;

function find(pluginId: string, panelId: string): { plugin: PluginDef; panel: PanelDef } | null {
  const plugin = getPlugin(pluginId);
  const panel = plugin?.enabled ? (plugin.panels ?? []).find(p => p.id === panelId) : undefined;
  return plugin && panel ? { plugin, panel } : null;
}

/** What one run put on the panel. */
interface Shown {
  page?: OutMessage;
  list?: OutList;
  notice?: { kind: NotifyKind; text: string; title?: string };
  /** What the member reads when the run stopped for them alone and showed nothing. */
  stopped?: string;
  close?: boolean;
  modal?: OutForm;
  open?: string;
}

interface RunAsk {
  trigger: Trigger;
  value?: string;
  redraw?: boolean;
  form?: RunInput['form'];
  /** Only a button press can still be answered with a form. */
  canOpenForm?: boolean;
  listAt?: { page: number; view?: PanelView };
}

async function runOnPanel(client: Client, plugin: PluginDef, panel: PanelDef, guild: Guild, context: PanelContext, ask: RunAsk): Promise<{ shown: Shown; result: RunResult }> {
  const key = panelKey(plugin.id, panel.id);
  const shown: Shown = {};
  const host = createDiscordHost(client, plugin.id, guild, { kind: 'panel' });
  host.panel = {
    page: message => { shown.page = message; },
    list: list => { shown.list = list; },
    notify: (kind, text, title) => { shown.notice = { kind, text, title }; },
    stopped: text => { shown.stopped = text; },
    close: () => { shown.close = true; },
    buttonId: (buttonId, value) => panelButtonCustomId(key, buttonId, value),
    open: async panelId => { shown.open = panelId; },
  };
  host.showForm = async form => {
    if (!ask.canOpenForm || shown.modal) return false;
    const formId = parseLocalCustomId(form.customId, FORM_PREFIX)?.localId;
    if (!formId) return false;
    shown.modal = { ...form, customId: formModalCustomId(key, formId) };
    return true;
  };
  const data: TemplateData = baseData(client, guild, panel, context);
  if (ask.trigger.type === 'panelButton') data['button.value'] = ask.value ?? '';
  const started = Date.now();
  const result = await runTrigger({ plugin, trigger: ask.trigger, data, userId: context.userId, redraw: ask.redraw, form: ask.form }, host);
  if (!result.ok) console.error(`[PluginRuntime] Panel ${key} trigger ${ask.trigger.id} failed: ${result.error}`);
  if (!ask.redraw || !result.ok) {
    recordRun(plugin.id, {
      at: new Date(started).toISOString(),
      triggerId: ask.trigger.id,
      triggerType: ask.trigger.type,
      guildId: guild.id,
      ok: result.ok,
      steps: result.steps,
      ms: Date.now() - started,
      error: result.error,
      log: result.log,
    });
  }
  return { shown, result };
}

function embedBox(e: OutEmbed): OutPart {
  const head: string[] = [];
  if (e.author) head.push(`-# ${e.author.name}`);
  if (e.title) head.push(`### ${e.url ? `[${e.title}](${e.url})` : e.title}`);
  if (e.description) head.push(e.description);
  const parts: OutPart[] = [];
  const text = head.join('\n');
  if (text) parts.push(e.thumbnailUrl ? { type: 'section', content: text, thumbnailUrl: e.thumbnailUrl } : { type: 'text', content: text });
  for (const f of e.fields ?? []) parts.push({ type: 'text', content: `**${f.name}**\n${f.value}` });
  if (e.imageUrl) parts.push({ type: 'gallery', images: [{ url: e.imageUrl }] });
  if (e.footer) parts.push({ type: 'text', content: `-# ${e.footer.text}` });
  return { type: 'container', color: e.color, spoiler: false, parts };
}

/** A page in the modern layout, ending in a box so the panel system can add its Return and Close row there. */
export function panelParts(page: OutMessage | undefined): OutPart[] {
  let parts: OutPart[];
  if (!page) parts = [];
  else if (page.parts) parts = [...page.parts];
  else {
    parts = [];
    if (page.content) parts.push({ type: 'text', content: page.content });
    for (const e of page.embeds ?? []) parts.push(embedBox(e));
    for (const r of page.rows ?? []) parts.push({ type: 'row', ...r });
  }
  let loose = parts.length;
  while (loose > 0 && parts[loose - 1].type !== 'container') loose--;
  if (loose === parts.length && parts.length) return parts;
  return [...parts.slice(0, loose), { type: 'container', spoiler: false, parts: parts.slice(loose) }];
}

const messageOf = (notice: NonNullable<Shown['notice']>): PanelNotification => ({ type: notice.kind, message: notice.text, title: notice.title });

interface ListAt { trigger: number; value?: string; page: number; view?: PanelView }

const ROW_TYPE = 1;

function render(client: Client, guild: Guild, plugin: PluginDef, panel: PanelDef, shown: Shown, listAt: ListAt): PanelResponse {
  const key = panelKey(plugin.id, panel.id);
  const ephemeral = !panel.persistent;
  let response: PanelResponse;
  if (!shown.list && shown.page && !shown.page.parts) {
    const payload = toPayload(client, guild, shown.page);
    response = { content: payload.content, embeds: payload.embeds as any, components: payload.components as any[], flags: ephemeral ? MessageFlags.Ephemeral : 0 };
  } else {
    let parts = panelParts(shown.page);
    if (!parts.length) parts = [{ type: 'container', spoiler: false, parts: [] }];
    const top = [...((toPayload(client, guild, { parts }).components ?? []) as any[])];
    let box = top[top.length - 1];
    if (!(box instanceof ContainerBuilder)) top.push((box = new ContainerBuilder()));
    const container = box as ContainerBuilder;
    if (shown.list) {
      const list = shown.list;
      const rows: any[] = [];
      while (container.components.length && (container.components[container.components.length - 1] as any).data?.type === ROW_TYPE) rows.unshift(container.components.pop());
      const viewMode = list.openButton ? list.view : 'simple';
      const state = createListState(listAt.view ?? (list.view === 'compact' ? 'compact' : 'detailed'));
      state.currentPage = listAt.page;
      buildListView(container, list.items, state, {
        panelId: listPanelId(key, listAt.trigger, listAt.value),
        viewMode,
        formatDetailed: item => ({ lines: [item.line], buttonLabel: list.openLabel }),
        formatCompact: item => item.line,
        formatDropdownOption: (item, index) => ({ label: item.label, value: String(index) }),
        dropdownPlaceholder: `${list.openLabel}...`.slice(0, 150),
        dropdownCustomId: listDropdownCustomId(key, listAt.trigger, listAt.value),
        emptyMessage: list.empty,
        client,
        guild,
      });
      container.components.push(...rows);
    }
    if (container.components.length === 0) {
      container.addTextDisplayComponents(new TextDisplayBuilder().setContent(shown.notice ? shown.notice.text : 'This page is empty.'));
    }
    response = { components: top, flags: MessageFlags.IsComponentsV2 | (ephemeral ? MessageFlags.Ephemeral : 0) };
  }
  if (shown.notice) response.notification = messageOf(shown.notice);
  return response;
}

function isPanelTrigger(t: Trigger | undefined, panelId: string): t is Trigger {
  return !!t && (t.type === 'panelOpened' || t.type === 'panelButton') && t.panelId === panelId;
}

/** The roles that may open a panel in this server: its own and the ones its role setting holds there. */
export function panelRoles(plugin: PluginDef, panel: PanelDef, guildId: string, read: (pluginId: string, guildId: string) => ReturnType<typeof settingsFor> = settingsFor): string[] {
  const own = panel.access?.roles ?? [];
  const rs = panel.access?.rolesSetting;
  if (!rs || !plugin.settings?.some(d => d.id === rs)) return own;
  const picked = idsIn(settingData(plugin, read(plugin.id, guildId))[`setting.${rs}`] ?? '');
  return [...new Set([...own, ...picked])];
}

async function roleRefusal(plugin: PluginDef, panel: PanelDef, guild: Guild, context: PanelContext): Promise<PanelResponse | null> {
  if (context.accessMethod === 'web_ui' && (context.userId === 'web-ui-owner' || context.fromDevSite)) return null;
  const roles = panelRoles(plugin, panel, guild.id);
  if (!roles.length) return null;
  let member: GuildMember | null;
  try {
    member = await guild.members.fetch(context.userId);
  } catch (error) {
    if ((error as { code?: unknown })?.code === UNKNOWN_MEMBER) return refusal(MEMBER_PANEL_TEXTS.notMember);
    return refusal(MEMBER_PANEL_TEXTS.cantConfirm(error instanceof Error ? error.message : String(error)));
  }
  if (!member) return refusal(MEMBER_PANEL_TEXTS.notMember);
  if (roles.some(r => member!.roles.cache.has(r))) return null;
  return refusal('You need one of the roles this panel is for to open it.');
}

/** Runs a trigger on the panel and draws what it showed; an Open a panel block draws that panel instead. */
async function show(client: Client, pluginId: string, panelId: string, context: PanelContext, ask: RunAsk, depth = 0): Promise<PanelResponse> {
  const found = find(pluginId, panelId);
  if (!found) return errorResponse(UNAVAILABLE);
  const guild = guildOf(client, context);
  if (!guild) return refusal(NO_SERVER);
  const refused = await roleRefusal(found.plugin, found.panel, guild, context);
  if (refused) return refused;
  const { shown, result } = await runOnPanel(client, found.plugin, found.panel, guild, context, ask);
  if (!result.ok && !shown.page && !shown.list) return refusal(FAILED);
  if (shown.modal) return { modal: toModal(shown.modal) };
  if (shown.close) return { closePanel: true, notification: shown.notice ? messageOf(shown.notice) : undefined };
  if (shown.open && depth === 0 && shown.open !== panelId) return opened(client, pluginId, shown.open, context, depth + 1);
  const drewNothing = !shown.page && !shown.list;
  if (drewNothing && shown.stopped !== undefined) shown.notice ??= { kind: 'warning', text: shown.stopped };
  const trigger = found.plugin.triggers.findIndex(t => t.id === ask.trigger.id);
  const response = render(client, guild, found.plugin, found.panel, shown, { trigger, value: ask.value, page: ask.listAt?.page ?? 0, view: ask.listAt?.view });
  // A notice alone is what an opening shows; a press that gives only a notice puts nothing on the panel.
  if (drewNothing && shown.notice && (shown.stopped !== undefined || ask.trigger.type !== 'panelOpened')) response.onlyPresser = messageOf(shown.notice);
  return response;
}

async function opened(client: Client, pluginId: string, panelId: string, context: PanelContext, depth = 0): Promise<PanelResponse> {
  const found = find(pluginId, panelId);
  if (!found) return errorResponse(UNAVAILABLE);
  const trigger = found.plugin.triggers.find(t => isPanelTrigger(t, panelId) && t.type === 'panelOpened');
  if (!trigger) return errorResponse('This panel has no Panel opened trigger yet, so it has nothing to show.');
  return show(client, pluginId, panelId, context, { trigger }, depth);
}

async function pressButton(client: Client, pluginId: string, panelId: string, context: PanelContext, buttonId: string, value: string | undefined): Promise<PanelResponse> {
  const found = find(pluginId, panelId);
  if (!found) return errorResponse(UNAVAILABLE);
  const trigger = found.plugin.triggers.find(t => isPanelTrigger(t, panelId) && t.type === 'panelButton' && t.buttonId === buttonId);
  if (!trigger) {
    const back = await opened(client, pluginId, panelId, context);
    return back.closePanel || back.modal ? back : { ...back, notification: { type: 'warning', message: `Button "${buttonId}" does nothing yet.` } };
  }
  return show(client, pluginId, panelId, context, { trigger, value, canOpenForm: true });
}

/** A list's Open press: draws the list again to find the record at that place, then starts the Open button's trigger with its number. */
async function openItem(client: Client, pluginId: string, panelId: string, context: PanelContext, triggerIndex: number, value: string | undefined, index: number): Promise<PanelResponse> {
  const found = find(pluginId, panelId);
  const trigger = found?.plugin.triggers[triggerIndex];
  if (!found || !isPanelTrigger(trigger, panelId)) return opened(client, pluginId, panelId, context);
  const guild = guildOf(client, context);
  if (!guild) return refusal(NO_SERVER);
  const { shown } = await runOnPanel(client, found.plugin, found.panel, guild, context, { trigger, value, redraw: true });
  const item = shown.list?.items[index];
  if (shown.list?.openButton && item) return pressButton(client, pluginId, panelId, context, shown.list.openButton, String(item.id));
  const again = await show(client, pluginId, panelId, context, { trigger, value, redraw: true });
  return shown.list?.openButton ? { ...again, notification: { type: 'info', message: 'That record is gone; here is the list again.' } } : again;
}

async function press(client: Client, pluginId: string, panelId: string, context: PanelContext, buttonId: string): Promise<PanelResponse> {
  const p = parsePanelPress(buttonId);
  if (!p) return opened(client, pluginId, panelId, context);
  if (p.kind === 'button') return pressButton(client, pluginId, panelId, context, p.buttonId, p.value);
  if (p.kind === 'listOpen') return openItem(client, pluginId, panelId, context, p.trigger, p.value, p.index);
  const found = find(pluginId, panelId);
  const trigger = found?.plugin.triggers[p.trigger];
  if (!found || !isPanelTrigger(trigger, panelId)) return opened(client, pluginId, panelId, context);
  const listAt = p.kind === 'listPage' ? { page: p.page, view: p.view } : { page: 0, view: p.view };
  return show(client, pluginId, panelId, context, { trigger, value: p.value, redraw: true, listAt });
}

async function submitForm(client: Client, pluginId: string, panelId: string, context: PanelContext, modalId: string): Promise<PanelResponse> {
  const found = find(pluginId, panelId);
  if (!found) return errorResponse(UNAVAILABLE);
  const formId = parseFormModal(modalId);
  const trigger = formId ? found.plugin.triggers.find(t => t.type === 'form' && t.formId === formId) : undefined;
  if (!trigger || trigger.type !== 'form') return refusal('This form is not active right now.');
  const interaction = context.interaction as ModalSubmitInteraction | null;
  const form = readAnswers(trigger.fields, interaction?.fields as never);
  return show(client, pluginId, panelId, context, { trigger, form });
}

function dropdownIdOf(context: PanelContext, given: string | undefined): string | undefined {
  if (given) return given;
  const customId = context.interaction && 'customId' in context.interaction ? String(context.interaction.customId) : '';
  return customId.split('_dropdown_')[1];
}

/** A press for a log line, without the value or the place its id carries; a button is named only as the plugin names it. */
function pressSite(plugin: PluginDef, buttonId: string): string {
  const p = parsePanelPress(buttonId);
  if (p?.kind !== 'button') return p ? `button of a list (${p.kind})` : 'button';
  return plugin.triggers.some(t => t.type === 'panelButton' && t.buttonId === p.buttonId) ? `button ${p.buttonId}` : 'button';
}

function formSite(plugin: PluginDef, modalId: string): string {
  const formId = parseFormModal(modalId);
  return plugin.triggers.some(t => t.type === 'form' && t.formId === formId) ? `form ${formId}` : 'form';
}

function build(client: Client, plugin: PluginDef, panel: PanelDef): PanelOptions {
  const pluginId = plugin.id;
  const panelId = panel.id;
  const key = panelKey(pluginId, panelId);
  const guard = async (what: string, run: () => Promise<PanelResponse>): Promise<PanelResponse> => {
    try {
      return await run();
    } catch (error) {
      console.error(`[PluginRuntime] Panel ${key} ${what} failed:`, error);
      return refusal(FAILED);
    }
  };
  const permission = panel.access?.permission ?? 'manageGuild';
  return {
    id: key,
    name: panel.name,
    description: panel.description || `From the ${plugin.name} plugin`,
    category: panel.category || 'Plugins',
    panelScope: 'guild',
    showInAdminPanel: true,
    adminPanelIcon: panel.icon || '🧩',
    ...(panel.order !== undefined ? { adminPanelOrder: panel.order } : {}),
    requiredPermissions: permission === 'none' ? [] : [PERMISSIONS[permission]],
    ...(panel.access?.users?.length ? { allowedUsers: panel.access.users } : {}),
    // With a role setting, roleRefusal checks the fixed roles and each server's picks together; the panel system knows only the fixed ones.
    ...(panel.access?.roles?.length && !panel.access.rolesSetting ? { allowedRoles: panel.access.roles } : {}),
    ...(panel.requiresChannel ? { requiresChannel: true } : {}),
    ...(panel.persistent ? { persistent: true } : {}),
    callback: context => guard('open', () => opened(client, pluginId, panelId, context)),
    handleButton: (context, buttonId) => guard(pressSite(plugin, buttonId), () => press(client, pluginId, panelId, context, buttonId)),
    handleDropdown: (context, values, dropdownId) => guard('menu', () => {
      const id = dropdownIdOf(context, dropdownId);
      const list = id ? parseListDropdown(id) : null;
      const index = Number(values[0]);
      return list && Number.isInteger(index) ? openItem(client, pluginId, panelId, context, list.trigger, list.value, index) : opened(client, pluginId, panelId, context);
    }),
    handleModal: (context, modalId) => guard(formSite(plugin, modalId), () => submitForm(client, pluginId, panelId, context, modalId)),
  };
}

type Answerable = ChatInputCommandInteraction | ContextMenuCommandInteraction | ButtonInteraction | StringSelectMenuInteraction;

/**
 * Answers a command, button or menu with one of a plugin's panels, through the panel system's own checks. The panel's
 * run happens first; only the answer goes through `inTurn`, the caller's answer queue, so a slow panel holds nothing.
 */
export async function openPanelFor(client: Client, pluginId: string, panelId: string, interaction: Answerable, inTurn: (answer: () => Promise<void>) => Promise<void> = answer => answer()): Promise<boolean> {
  const manager = client.panelManager;
  if (!manager || typeof manager.handlePanelInteraction !== 'function') return false;
  const key = panelKey(pluginId, panelId);
  if (!manager.getPanel?.(key)) syncPanels(client);
  const context = manager.createDirectCommandContext(key, interaction, client);
  const response: PanelResponse = await manager.handlePanelInteraction(context);
  if (response.modal || response.closePanel) return false;
  const { notification, closePanel: _close, modal: _modal, ...payload } = response;
  const answer = { ...payload, flags: (payload.flags ?? 0) | MessageFlags.Ephemeral } as any;
  await inTurn(async () => {
    if (interaction.deferred || interaction.replied) await interaction.followUp(answer);
    else await interaction.reply(answer);
  });
  if (notification && !notification.silent) {
    await interaction.followUp({ content: notification.message.slice(0, 2000), flags: MessageFlags.Ephemeral }).catch(() => undefined);
  }
  return true;
}

function signatureOf(options: PanelOptions, panel: PanelDef): string {
  return JSON.stringify([options.name, options.description, panel.category, panel.icon, panel.order, panel.access, panel.requiresChannel, panel.persistent]);
}

/** Registers the panels of turned-on plugins and drops the ones that are gone. */
export function syncPanels(client: Client): { registered: string[]; removed: string[] } {
  const manager = client.panelManager;
  if (!manager || typeof manager.registerPanel !== 'function') return { registered: [], removed: [] };
  const registered = registeredFor(manager);
  const wanted = new Map<string, { options: PanelOptions; signature: string }>();
  for (const plugin of listPlugins()) {
    if (!plugin.enabled) continue;
    for (const panel of plugin.panels ?? []) {
      const options = build(client, plugin, panel);
      wanted.set(panelKey(plugin.id, panel.id), { options, signature: signatureOf(options, panel) });
    }
    const settings = settingsPanelFor(plugin);
    if (settings) wanted.set(settings.options.id, settings);
  }
  const removed: string[] = [];
  for (const key of [...registered.keys()]) {
    if (wanted.has(key)) continue;
    manager.unregisterPanel?.(key);
    registered.delete(key);
    dropSettingsSchema(key);
    removed.push(key);
  }
  const added: string[] = [];
  for (const [key, { options, signature }] of wanted) {
    if (registered.get(key) === signature) continue;
    if (registered.has(key)) manager.unregisterPanel?.(key);
    manager.registerPanel(options);
    registered.set(key, signature);
    added.push(key);
  }
  if (added.length || removed.length) console.log(`[PluginRuntime] Panels: ${added.length} registered, ${removed.length} removed`);
  return { registered: added, removed };
}

export function dropPanels(client: Client): void {
  const manager = client.panelManager;
  if (!manager) return;
  const registered = registeredFor(manager);
  for (const key of registered.keys()) {
    manager.unregisterPanel?.(key);
    dropSettingsSchema(key);
  }
  registered.clear();
}
