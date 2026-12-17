/**
 * Plugin panels as real panels: each one is registered with PanelManager, so it is listed in
 * the admin panel and the web UI like a module's, and its list pages use listUtils.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  ContainerBuilder,
  PermissionFlagsBits,
  TextDisplayBuilder,
} from 'discord.js';
import { PanelContext, PanelOptions, PanelResponse } from '@bot/types/panelTypes';
import { createV2Response, V2Colors } from '@internal/utils/panel/v2';
import { buildListView, createListState } from '@internal/utils/panel/listUtils';
import { resolveEmojisInText } from '@internal/utils/emojiHandler';
import { loadCredentials } from '../../../../utils/envLoader';
import { PanelDef, PluginDef } from '../engine/types';
import { TemplateData } from '../engine/template';
import {
  buildPageView, dropdownButtonId, firstState, listPageIndex, listRecordsFor, PageView, PanelState, resolvePanelButton,
} from '../engine/panels';
import { getPlugin, listPlugins, listRecords, readVar, removeRecord } from './store';

const STYLES: Record<string, ButtonStyle> = {
  primary: ButtonStyle.Primary,
  secondary: ButtonStyle.Secondary,
  success: ButtonStyle.Success,
  danger: ButtonStyle.Danger,
};

/** Panel ids hold no underscore, so the panel system's `_btn_` split always finds the button. */
export function panelKey(pluginId: string, panelId: string): string {
  return `plg-${pluginId}-${panelId}`;
}

/** Per panel manager: registered panel ids, with the name and description they were registered with. */
const registeredBy = new WeakMap<object, Map<string, string>>();

function registeredFor(manager: object): Map<string, string> {
  let map = registeredBy.get(manager);
  if (!map) registeredBy.set(manager, (map = new Map()));
  return map;
}

function guildOf(context: PanelContext): string | null {
  if (context.guildId) return context.guildId;
  const credentials = loadCredentials();
  return credentials.MAIN_GUILD_ID || credentials.GUILD_ID || null;
}

function baseData(client: Client, guildId: string | null, userId: string): TemplateData {
  const guild = guildId ? client.guilds.cache.get(guildId) : undefined;
  const user = client.users.cache.get(userId);
  const member = guild?.members.cache.get(userId);
  return {
    'user': `<@${userId}>`,
    'user.id': userId,
    'user.name': member?.displayName ?? user?.globalName ?? user?.username ?? '',
    'user.username': user?.username ?? '',
    'server.id': guild?.id ?? '',
    'server.name': guild?.name ?? '',
    'server.memberCount': guild ? String(guild.memberCount) : '',
    'bot.name': guild?.members.me?.displayName ?? client.user?.username ?? '',
  };
}

function errorResponse(message: string): PanelResponse {
  const container = new ContainerBuilder().setAccentColor(V2Colors.danger);
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(message));
  return createV2Response([container]);
}

function find(pluginId: string, panelId: string): { plugin: PluginDef; panel: PanelDef } | null {
  const plugin = getPlugin(pluginId);
  const panel = plugin?.enabled ? (plugin.panels ?? []).find(p => p.id === panelId) : undefined;
  return plugin && panel ? { plugin, panel } : null;
}

function render(client: Client, key: string, view: PageView, guildId: string | null): PanelResponse {
  const guild = guildId ? client.guilds.cache.get(guildId) ?? null : null;
  const container = new ContainerBuilder();
  const title = view.title.trim() ? `## ${view.title.trim()}` : '';
  const body = [title, view.text.trim()].filter(Boolean).join('\n');
  if (body) container.addTextDisplayComponents(new TextDisplayBuilder().setContent(resolveEmojisInText(body.slice(0, 3900), client, guild)));
  if (view.notice) container.addTextDisplayComponents(new TextDisplayBuilder().setContent(`**${view.notice}**`));
  if (view.list) {
    const state = createListState(view.state.view);
    state.currentPage = view.state.listPage;
    buildListView(container, view.list.items, state, {
      panelId: key,
      viewMode: view.list.canOpen ? 'both' : 'simple',
      formatDetailed: item => ({ lines: [item.line], buttonLabel: 'Open' }),
      formatCompact: item => item.line,
      formatDropdownOption: (item, index) => ({ label: item.label, value: String(index) }),
      dropdownPlaceholder: 'Open a record...',
      emptyMessage: view.list.empty,
      client,
      guild,
    });
  }
  if (view.buttons.length) {
    container.addActionRowComponents(new ActionRowBuilder<ButtonBuilder>().addComponents(view.buttons.map(b =>
      new ButtonBuilder().setCustomId(`panel_${key}_btn_${b.id}`).setLabel(b.label.slice(0, 80)).setStyle(STYLES[b.style] ?? ButtonStyle.Secondary))));
  }
  if (!body && !view.list && !view.buttons.length) container.addTextDisplayComponents(new TextDisplayBuilder().setContent('This page is empty.'));
  return createV2Response([container]);
}

async function show(client: Client, pluginId: string, panelId: string, context: PanelContext, state: PanelState, notice?: string): Promise<PanelResponse> {
  const found = find(pluginId, panelId);
  if (!found) return errorResponse('This panel is not available right now. Its plugin may be off or deleted.');
  const guildId = guildOf(context);
  const vars = found.plugin.variables;
  const view = await buildPageView({
    plugin: found.plugin,
    panel: found.panel,
    state,
    records: collection => listRecords(pluginId, guildId, collection),
    base: baseData(client, guildId, context.userId),
    resolveVar: async name => {
      const def = vars.find(v => v.name === name);
      return def ? String(readVar(pluginId, def, guildId, context.userId)) : undefined;
    },
  });
  if (notice && !view.notice) view.notice = notice;
  return render(client, panelKey(pluginId, panelId), view, guildId);
}

async function press(client: Client, pluginId: string, panelId: string, context: PanelContext, buttonId: string): Promise<PanelResponse> {
  const found = find(pluginId, panelId);
  if (!found) return errorResponse('This panel is not available right now. Its plugin may be off or deleted.');
  const guildId = guildOf(context);
  const base = baseData(client, guildId, context.userId);
  const listPage = found.panel.pages[listPageIndex(found.panel)];
  const step = await resolvePanelButton(found.panel, buttonId, firstState(), async () => {
    if (!listPage) return [];
    return (await listRecordsFor(found.plugin, listPage, c => listRecords(pluginId, guildId, c), base)).map(r => r.id);
  });
  if (!step) return show(client, pluginId, panelId, context, firstState());
  if (step.type === 'remove') {
    const removed = removeRecord(pluginId, guildId, step.collection, step.record);
    console.log(`[PluginRuntime] Panel ${panelKey(pluginId, panelId)}: ${removed ? 'removed' : 'could not find'} record #${step.record} in "${step.collection}"`);
    return show(client, pluginId, panelId, context, step.state, removed ? `Removed record #${step.record}.` : `Record #${step.record} was already gone.`);
  }
  return show(client, pluginId, panelId, context, step.state, step.notice);
}

function build(client: Client, plugin: PluginDef, panel: PanelDef): PanelOptions {
  const pluginId = plugin.id;
  const panelId = panel.id;
  const guard = async (what: string, run: () => Promise<PanelResponse>): Promise<PanelResponse> => {
    try {
      return await run();
    } catch (error) {
      console.error(`[PluginRuntime] Panel ${panelKey(pluginId, panelId)} ${what} failed:`, error);
      return errorResponse('This panel ran into a problem. The bot owner can see why in the bot log.');
    }
  };
  return {
    id: panelKey(pluginId, panelId),
    name: panel.name,
    description: panel.description || `From the ${plugin.name} plugin`,
    category: 'Plugins',
    panelScope: 'guild',
    showInAdminPanel: true,
    adminPanelIcon: '🧩',
    requiredPermissions: [PermissionFlagsBits.ManageGuild],
    callback: context => guard('open', () => show(client, pluginId, panelId, context, firstState())),
    handleButton: (context, buttonId) => guard(`button ${buttonId}`, () => press(client, pluginId, panelId, context, buttonId)),
    handleDropdown: (context, values) => guard('menu', () => {
      const id = dropdownButtonId(values[0] ?? '');
      return id ? press(client, pluginId, panelId, context, id) : show(client, pluginId, panelId, context, firstState());
    }),
  };
}

/** Registers the panels of turned-on plugins and drops the ones that are gone. */
export function syncPanels(client: Client): { registered: string[]; removed: string[] } {
  const manager = client.panelManager;
  if (!manager || typeof manager.registerPanel !== 'function') return { registered: [], removed: [] };
  const registered = registeredFor(manager);
  const wanted = new Map<string, PanelOptions>();
  for (const plugin of listPlugins()) {
    if (!plugin.enabled) continue;
    for (const panel of plugin.panels ?? []) wanted.set(panelKey(plugin.id, panel.id), build(client, plugin, panel));
  }
  const removed: string[] = [];
  for (const key of [...registered.keys()]) {
    if (wanted.has(key)) continue;
    manager.unregisterPanel?.(key);
    registered.delete(key);
    removed.push(key);
  }
  const added: string[] = [];
  for (const [key, options] of wanted) {
    const signature = `${options.name}\n${options.description}`;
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
  for (const key of registered.keys()) manager.unregisterPanel?.(key);
  registered.clear();
}
