/** Turns a Discord event into a plugin run: finds the trigger, builds the placeholder data, runs it, logs it. */
import {
  ApplicationCommandOptionType,
  ButtonInteraction,
  ChatInputCommandInteraction,
  Client,
  ContextMenuCommandInteraction,
  Guild,
  GuildMember,
  Message,
  MessageFlags,
  ModalSubmitInteraction,
  StringSelectMenuInteraction,
  User,
} from 'discord.js';
import { buildForm, messageMatches, parseButtonCustomId, parseLocalCustomId, RunInput, runTrigger } from '../engine/executor';
import { DRAFT_PREFIX, FORM_PREFIX, MENU_PREFIX } from '../engine/limits';
import { TemplateData } from '../engine/template';
import { PluginDef, ScheduleTrigger, SlashCommandTrigger, Trigger } from '../engine/types';
import { createDiscordHost, Origin, toModal } from './discordHost';
import { readAnswers } from './forms';
import { openPanelFor } from './panels';
import { getPlugin, listPlugins } from './store';
import { recordRun } from './runLog';
import { PlannedRun } from './timers';

/** Message triggers one message may fire, across all plugins. */
const MESSAGE_RUNS_MAX = 5;

function baseData(guild: Guild, user: User | null, member: GuildMember | null, channel: { id: string; name?: string } | null): TemplateData {
  const data: TemplateData = {
    'user': user ? `<@${user.id}>` : '',
    'user.id': user?.id ?? '',
    'user.name': user ? member?.displayName ?? user.globalName ?? user.username : '',
    'user.username': user?.username ?? '',
    'user.avatar': user ? (member ?? user).displayAvatarURL({ extension: 'png', size: 256 }) : '',
    'server.id': guild.id,
    'server.name': guild.name,
    'server.memberCount': String(guild.memberCount),
    'server.icon': guild.iconURL({ extension: 'png', size: 256 }) ?? '',
    'bot.name': guild.members.me?.displayName ?? guild.client.user?.username ?? '',
    'bot.avatar': guild.client.user?.displayAvatarURL({ extension: 'png', size: 256 }) ?? '',
    'bot.ping': String(Math.max(0, Math.round(guild.client.ws.ping))),
  };
  if (channel) {
    data['channel'] = `<#${channel.id}>`;
    data['channel.id'] = channel.id;
    data['channel.name'] = channel.name ?? '';
  }
  return data;
}

function optionData(interaction: ChatInputCommandInteraction, trigger: SlashCommandTrigger): TemplateData {
  const data: TemplateData = {};
  for (const def of trigger.options ?? []) {
    const key = `option.${def.name}`;
    const opt = interaction.options.get(def.name);
    data[key] = '';
    if (!opt) continue;
    switch (opt.type) {
      case ApplicationCommandOptionType.User: {
        const user = opt.user;
        if (!user) break;
        data[key] = `<@${user.id}>`;
        data[`${key}.id`] = user.id;
        data[`${key}.name`] = (opt.member as GuildMember | undefined)?.displayName ?? user.globalName ?? user.username;
        break;
      }
      case ApplicationCommandOptionType.Channel: {
        const channel = opt.channel;
        if (!channel) break;
        data[key] = `<#${channel.id}>`;
        data[`${key}.id`] = channel.id;
        data[`${key}.name`] = 'name' in channel && channel.name ? channel.name : '';
        break;
      }
      case ApplicationCommandOptionType.Role: {
        const role = opt.role;
        if (!role) break;
        data[key] = `<@&${role.id}>`;
        data[`${key}.id`] = role.id;
        data[`${key}.name`] = role.name;
        break;
      }
      default:
        data[key] = opt.value === undefined || opt.value === null ? '' : String(opt.value);
    }
  }
  return data;
}

async function execute(client: Client, plugin: PluginDef, trigger: Trigger, guild: Guild, userId: string, data: TemplateData, origin: Origin, form?: RunInput['form']): Promise<void> {
  const started = Date.now();
  const host = createDiscordHost(client, plugin.id, guild, origin);
  if (origin.kind === 'command' || origin.kind === 'button' || origin.kind === 'menu') {
    const source = origin.interaction;
    host.openPanel = async panelId => {
      const ok = await openPanelFor(client, plugin.id, panelId, source);
      if (ok) host.state.answered = true;
      return ok;
    };
  }
  const result = await runTrigger({ plugin, trigger, data, userId, form }, host);
  try {
    if (!result.ok && 'interaction' in origin && !host.state.answered) {
      const interaction = origin.interaction;
      const content = 'This plugin ran into a problem. The bot owner can see why in Plugin Studio.';
      if (host.state.deferred) await interaction.editReply({ content }).catch(() => undefined);
      else if (!interaction.replied) await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => undefined);
      host.state.answered = true;
    }
    await host.finish();
  } catch (error) {
    console.error(`[PluginRuntime] ${plugin.id}/${trigger.id} could not acknowledge the interaction:`, error);
  }
  if (!result.ok) console.warn(`[PluginRuntime] ${plugin.id}/${trigger.id} failed: ${result.error}`);
  recordRun(plugin.id, {
    at: new Date(started).toISOString(),
    triggerId: trigger.id,
    triggerType: trigger.type,
    guildId: guild.id,
    ok: result.ok,
    steps: result.steps,
    ms: Date.now() - started,
    error: result.error,
    log: result.log,
  });
}

export async function runSlashCommand(client: Client, interaction: ChatInputCommandInteraction, pluginId: string, triggerId: string): Promise<void> {
  const plugin = getPlugin(pluginId);
  const trigger = plugin?.triggers.find(t => t.id === triggerId);
  if (!plugin || !plugin.enabled || !trigger || trigger.type !== 'slashCommand') {
    await interaction.reply({ content: 'This command is not active right now.', flags: MessageFlags.Ephemeral });
    return;
  }
  if (!interaction.inCachedGuild()) {
    await interaction.reply({ content: 'This command works in servers only.', flags: MessageFlags.Ephemeral });
    return;
  }
  const data = {
    ...baseData(interaction.guild, interaction.user, interaction.member, interaction.channel ? { id: interaction.channel.id, name: (interaction.channel as any).name } : null),
    ...optionData(interaction, trigger),
  };
  await execute(client, plugin, trigger, interaction.guild, interaction.user.id, data, { kind: 'command', interaction });
}

/** Who a right-click command was used on, and the message for one on a message. */
export function targetData(interaction: ContextMenuCommandInteraction<'cached'>): TemplateData {
  const data: TemplateData = {};
  const user = interaction.isUserContextMenuCommand() ? interaction.targetUser : interaction.isMessageContextMenuCommand() ? interaction.targetMessage.author : null;
  const member = interaction.isUserContextMenuCommand() ? interaction.targetMember : interaction.isMessageContextMenuCommand() ? interaction.targetMessage.member : null;
  if (user) {
    data['target'] = `<@${user.id}>`;
    data['target.id'] = user.id;
    data['target.name'] = member?.displayName ?? user.globalName ?? user.username;
    data['target.avatar'] = (member ?? user).displayAvatarURL({ extension: 'png', size: 256 });
  }
  if (interaction.isMessageContextMenuCommand()) {
    const message = interaction.targetMessage;
    data['message.id'] = message.id;
    data['message.content'] = message.content;
  }
  return data;
}

export async function runContextMenu(client: Client, interaction: ContextMenuCommandInteraction, pluginId: string, triggerId: string): Promise<void> {
  const plugin = getPlugin(pluginId);
  const trigger = plugin?.triggers.find(t => t.id === triggerId);
  if (!plugin || !plugin.enabled || !trigger || trigger.type !== 'contextMenu') {
    await interaction.reply({ content: 'This command is not active right now.', flags: MessageFlags.Ephemeral });
    return;
  }
  if (!interaction.inCachedGuild()) {
    await interaction.reply({ content: 'This command works in servers only.', flags: MessageFlags.Ephemeral });
    return;
  }
  const data = {
    ...baseData(interaction.guild, interaction.user, interaction.member, channelOf(interaction)),
    ...targetData(interaction),
  };
  await execute(client, plugin, trigger, interaction.guild, interaction.user.id, data, { kind: 'command', interaction });
}

export async function runButton(client: Client, interaction: ButtonInteraction): Promise<void> {
  const parsed = parseButtonCustomId(interaction.customId);
  const plugin = parsed ? getPlugin(parsed.pluginId) : undefined;
  const trigger = plugin?.triggers.find(t => t.type === 'button' && t.buttonId === parsed!.buttonId);
  if (!plugin || !plugin.enabled || !trigger || !interaction.inCachedGuild()) {
    await interaction.deferUpdate().catch(() => undefined);
    return;
  }
  const data = {
    ...baseData(interaction.guild, interaction.user, interaction.member, interaction.channel ? { id: interaction.channel.id, name: (interaction.channel as any).name } : null),
    'message.id': interaction.message.id,
    'button.value': parsed!.value ?? '',
  };
  await execute(client, plugin, trigger, interaction.guild, interaction.user.id, data, { kind: 'button', interaction });
}

function channelOf(interaction: { channel: unknown }): { id: string; name?: string } | null {
  const channel = interaction.channel as { id: string; name?: string } | null;
  return channel ? { id: channel.id, name: channel.name } : null;
}

export async function runMenu(client: Client, interaction: StringSelectMenuInteraction): Promise<void> {
  const parsed = parseLocalCustomId(interaction.customId, MENU_PREFIX);
  const plugin = parsed ? getPlugin(parsed.pluginId) : undefined;
  const trigger = plugin?.triggers.find(t => t.type === 'menu' && t.menuId === parsed!.localId);
  if (!plugin || !plugin.enabled || !trigger || !interaction.inCachedGuild()) {
    await interaction.deferUpdate().catch(() => undefined);
    return;
  }
  const options = (interaction.component as { options?: Array<{ label: string; value: string }> }).options ?? [];
  const first = interaction.values[0] ?? '';
  const data = {
    ...baseData(interaction.guild, interaction.user, interaction.member, channelOf(interaction)),
    'message.id': interaction.message.id,
    'menu.value': first,
    'menu.label': options.find(o => o.value === first)?.label ?? first,
    'menu.values': interaction.values.join(', '),
  };
  await execute(client, plugin, trigger, interaction.guild, interaction.user.id, data, { kind: 'menu', interaction });
}

export async function runForm(client: Client, interaction: ModalSubmitInteraction): Promise<void> {
  const parsed = parseLocalCustomId(interaction.customId, FORM_PREFIX);
  const plugin = parsed ? getPlugin(parsed.pluginId) : undefined;
  const trigger = plugin?.triggers.find(t => t.type === 'form' && t.formId === parsed!.localId);
  if (!plugin || !plugin.enabled || !trigger || trigger.type !== 'form' || !interaction.inCachedGuild()) {
    await interaction.reply({ content: 'This form is not active right now.', flags: MessageFlags.Ephemeral }).catch(() => undefined);
    return;
  }
  const data: TemplateData = baseData(interaction.guild, interaction.user, interaction.member, channelOf(interaction));
  const form = readAnswers(trigger.fields, interaction.fields as never);
  await execute(client, plugin, trigger, interaction.guild, interaction.user.id, data, { kind: 'form', interaction }, form);
}

/** The Fix my answers button under a form that went back: opens the form again with the answers kept. */
export async function runDraftButton(client: Client, interaction: ButtonInteraction): Promise<void> {
  const parsed = parseLocalCustomId(interaction.customId, DRAFT_PREFIX);
  const plugin = parsed ? getPlugin(parsed.pluginId) : undefined;
  const trigger = plugin?.triggers.find(t => t.type === 'form' && t.formId === parsed!.localId);
  if (!plugin || !plugin.enabled || !trigger || !interaction.inCachedGuild()) {
    await interaction.reply({ content: 'This form is not active right now.', flags: MessageFlags.Ephemeral }).catch(() => undefined);
    return;
  }
  const data = baseData(interaction.guild, interaction.user, interaction.member, channelOf(interaction));
  const host = createDiscordHost(client, plugin.id, interaction.guild, { kind: 'button', interaction });
  try {
    const form = await buildForm({ plugin, trigger, data, userId: interaction.user.id }, host, parsed!.localId);
    await interaction.showModal(toModal(form));
  } catch (error) {
    console.warn(`[PluginRuntime] ${plugin.id}: could not open the form ${parsed!.localId} again:`, error);
    await interaction.reply({ content: 'This form could not be opened again. Please start over.', flags: MessageFlags.Ephemeral }).catch(() => undefined);
  }
}

export async function runMessage(client: Client, message: Message): Promise<void> {
  if (!message.inGuild() || message.author.id === client.user?.id || message.system) return;
  let runs = 0;
  for (const plugin of listPlugins()) {
    if (!plugin.enabled) continue;
    for (const trigger of plugin.triggers) {
      if (trigger.type !== 'message') continue;
      if (trigger.ignoreBots !== false && (message.author.bot || message.webhookId)) continue;
      if (trigger.channelId && trigger.channelId !== message.channelId) continue;
      if (!messageMatches(trigger, message.content)) continue;
      if (++runs > MESSAGE_RUNS_MAX) return;
      const data = {
        ...baseData(message.guild, message.author, message.member, { id: message.channelId, name: (message.channel as any).name }),
        'message.content': message.content,
        'message.id': message.id,
      };
      await execute(client, plugin, trigger, message.guild, message.author.id, data, { kind: 'message', message });
    }
  }
}

export async function runMemberJoin(client: Client, member: GuildMember): Promise<void> {
  const system = member.guild.systemChannel;
  for (const plugin of listPlugins()) {
    if (!plugin.enabled) continue;
    for (const trigger of plugin.triggers) {
      if (trigger.type !== 'memberJoin') continue;
      const data = baseData(member.guild, member.user, member, system ? { id: system.id, name: system.name } : null);
      await execute(client, plugin, trigger, member.guild, member.id, data, { kind: 'memberJoin', member });
    }
  }
}

/** A planned run whose time has come. Its plugin or trigger may be gone or off by now; then it is dropped. */
export async function runPlanned(client: Client, guild: Guild, run: PlannedRun): Promise<void> {
  const plugin = getPlugin(run.pluginId);
  const trigger = plugin?.triggers.find(t => t.type === 'timer' && t.timerId === run.timerId);
  if (!plugin || !plugin.enabled || !trigger) {
    console.log(`[PluginRuntime] Dropped planned run ${run.pluginId}/${run.timerId}: the plugin is off or has no such trigger`);
    return;
  }
  const member = /^\d{17,20}$/.test(run.userId) ? await guild.members.fetch(run.userId).catch(() => null) : null;
  const user = member?.user ?? (/^\d{17,20}$/.test(run.userId) ? await client.users.fetch(run.userId).catch(() => null) : null);
  const channel = run.channelId ? guild.channels.cache.get(run.channelId) : undefined;
  const data: TemplateData = {
    ...baseData(guild, user, member, channel ? { id: channel.id, name: channel.name } : null),
    'timer.value': run.value,
  };
  if (!user && run.userId) Object.assign(data, { 'user': `<@${run.userId}>`, 'user.id': run.userId });
  await execute(client, plugin, trigger, guild, run.userId, data, { kind: 'time' });
}

/** One round of an Every N minutes trigger in one server. */
export async function runRound(client: Client, guild: Guild, plugin: PluginDef, trigger: ScheduleTrigger): Promise<void> {
  const current = getPlugin(plugin.id);
  const live = current?.triggers.find(t => t.id === trigger.id);
  if (!current || !current.enabled || !live || live.type !== 'schedule') return;
  await execute(client, current, live, guild, '', baseData(guild, null, null, null), { kind: 'time' });
}
