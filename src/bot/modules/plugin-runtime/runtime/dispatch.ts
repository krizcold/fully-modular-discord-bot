/** Turns a Discord event into a plugin run: finds the trigger, builds the placeholder data, runs it, logs it. */
import {
  ApplicationCommandOptionType,
  ButtonInteraction,
  ChatInputCommandInteraction,
  Client,
  ContextMenuCommandInteraction,
  DMChannel,
  Guild,
  GuildMember,
  Message,
  MessageFlags,
  MessageReaction,
  NonThreadGuildBasedChannel,
  PartialGuildMember,
  PartialMessage,
  PartialMessageReaction,
  PartialUser,
  ModalSubmitInteraction,
  StringSelectMenuInteraction,
  User,
} from 'discord.js';
import { ledgerOf } from '@internal/utils/dataBackends/writeLedger';
import { logLostAnswer } from '@internal/utils/lostAnswer';
import { buildForm, messageMatches, parseButtonCustomId, parseLocalCustomId, PatternTimeout, RunInput, runTrigger } from '../engine/executor';
import { DRAFT_PREFIX, FORM_PREFIX, MENU_PREFIX } from '../engine/limits';
import { TemplateData } from '../engine/template';
import { MemberUpdateTrigger, MessageTrigger, PluginDef, ReactionTrigger, ScheduleTrigger, SlashCommandTrigger, Trigger } from '../engine/types';
import { createDiscordHost, emojiReader, Origin, toModal } from './discordHost';
import { readAnswers } from './forms';
import { openPanelFor } from './panels';
import { getPlugin, listPlugins } from './store';
import { recordRun } from './runLog';
import { PlannedRun } from './timers';

/** Message triggers one message may fire, across all plugins; the same holds for one reaction, deletion or member change. */
const MESSAGE_RUNS_MAX = 5;

/** A run that has not answered its interaction this long after Discord sent it is deferred; Discord allows 3 s. */
const ACK_EARLY_MS = 2000;

function ackDueIn(interaction: object): number {
  const openedAt = ledgerOf(interaction)?.openedAt;
  return openedAt === undefined ? ACK_EARLY_MS : Math.max(0, openedAt + ACK_EARLY_MS - performance.now());
}

/** A regex trigger that ran out of time is skipped this long, so one pattern cannot cost the bound on every message. */
const REGEX_PAUSE_MS = 10 * 60 * 1000;
const regexPaused = new Map<string, number>();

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
    host.openPanel = panelId => openPanelFor(client, plugin.id, panelId, source, answer => host.turn(async () => {
      await answer();
      if (host.state.deferred && !host.state.answered) await source.deleteReply().catch(() => undefined);
      host.state.answered = true;
    }));
  }
  const early = 'interaction' in origin ? setTimeout(() => {
    host.deferIfSilent().catch(error => console.warn(`[PluginRuntime] ${plugin.id}/${trigger.id} could not defer the interaction:`, error));
  }, ackDueIn(origin.interaction)) : undefined;
  let result: Awaited<ReturnType<typeof runTrigger>>;
  try {
    result = await runTrigger({ plugin, trigger, data, userId, form }, host);
  } finally {
    if (early) clearTimeout(early);
  }
  try {
    if (!result.ok && 'interaction' in origin) {
      const interaction = origin.interaction;
      await host.turn(async () => {
        if (host.state.answered) return;
        const content = 'This plugin ran into a problem. The bot owner can see why in Plugin Studio.';
        if (host.state.deferred) await interaction.editReply({ content }).catch(() => undefined);
        else if (!interaction.replied) await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(error => logLostAnswer(interaction, error));
        host.state.answered = true;
      });
    }
    await host.finish();
  } catch (error) {
    console.error(`[PluginRuntime] ${plugin.id}/${trigger.id} could not acknowledge the interaction:`, error);
  }
  if (!result.ok) console.error(`[PluginRuntime] ${plugin.id}/${trigger.id} failed: ${result.error}`);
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
    await interaction.deferUpdate().catch(error => logLostAnswer(interaction, error));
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
    await interaction.deferUpdate().catch(error => logLostAnswer(interaction, error));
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
    await interaction.reply({ content: 'This form is not active right now.', flags: MessageFlags.Ephemeral }).catch(error => logLostAnswer(interaction, error));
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
    await interaction.reply({ content: 'This form is not active right now.', flags: MessageFlags.Ephemeral }).catch(error => logLostAnswer(interaction, error));
    return;
  }
  const data = baseData(interaction.guild, interaction.user, interaction.member, channelOf(interaction));
  const host = createDiscordHost(client, plugin.id, interaction.guild, { kind: 'button', interaction });
  try {
    const form = await buildForm({ plugin, trigger, data, userId: interaction.user.id }, host, parsed!.localId);
    await interaction.showModal(toModal(form));
  } catch (error) {
    console.error(`[PluginRuntime] ${plugin.id}: could not open the form ${parsed!.localId} again:`, error);
    await interaction.reply({ content: 'This form could not be opened again. Please start over.', flags: MessageFlags.Ephemeral }).catch(lost => logLostAnswer(interaction, lost));
  }
}

/** messageMatches with a regex that ran out of time logged, and its trigger skipped for REGEX_PAUSE_MS. */
export function patternMatches(plugin: PluginDef, trigger: MessageTrigger, content: string, guildId: string, now = Date.now()): boolean {
  const key = `${plugin.id}/${trigger.id}/${trigger.text}`;
  const until = regexPaused.get(key);
  if (until !== undefined) {
    if (now < until) return false;
    regexPaused.delete(key);
  }
  try {
    return messageMatches(trigger, content);
  } catch (error) {
    if (!(error instanceof PatternTimeout)) throw error;
    regexPaused.set(key, now + REGEX_PAUSE_MS);
    const minutes = REGEX_PAUSE_MS / 60000;
    const why = `The pattern took longer than ${error.ms} ms on a message, so it counted as no match, and this trigger is skipped for ${minutes} minutes. Change the pattern so no repeated group repeats again, as (a+)+ does.`;
    console.error(`[PluginRuntime] ${plugin.id}/${trigger.id}: the message pattern ran out of time and is skipped for ${minutes} minutes`);
    recordRun(plugin.id, { at: new Date(now).toISOString(), triggerId: trigger.id, triggerType: trigger.type, guildId, ok: false, steps: 0, ms: error.ms, error: why, log: [] });
    return false;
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
      if (!patternMatches(plugin, trigger, message.content, message.guildId)) continue;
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

/** The enabled triggers of one type, across all plugins, at most MESSAGE_RUNS_MAX of them. */
function triggersOf<T extends Trigger['type']>(type: T, keep: (t: Extract<Trigger, { type: T }>) => boolean = () => true): Array<{ plugin: PluginDef; trigger: Extract<Trigger, { type: T }> }> {
  const out: Array<{ plugin: PluginDef; trigger: Extract<Trigger, { type: T }> }> = [];
  for (const plugin of listPlugins()) {
    if (!plugin.enabled) continue;
    for (const trigger of plugin.triggers) {
      if (trigger.type !== type || !keep(trigger as Extract<Trigger, { type: T }>)) continue;
      out.push({ plugin, trigger: trigger as Extract<Trigger, { type: T }> });
      if (out.length >= MESSAGE_RUNS_MAX) return out;
    }
  }
  return out;
}

const VARIATION = /\uFE0F/g;

/** Whether a reaction's emoji is the one a trigger names: a standard emoji, a server emoji's name or id, or <:name:id>. */
export function emojiMatches(wanted: string | undefined, emoji: { id: string | null; name: string | null }): boolean {
  const want = (wanted ?? '').trim().replace(VARIATION, '');
  if (!want) return true;
  const custom = /^<a?:([^:]+):(\d{17,20})>$/.exec(want);
  if (custom) return emoji.id === custom[2];
  if (emoji.id && want === emoji.id) return true;
  const name = (emoji.name ?? '').replace(VARIATION, '');
  return name === want || name === want.replace(/^:|:$/g, '');
}

function emojiText(emoji: { id: string | null; name: string | null; animated?: boolean | null }): string {
  return emoji.id ? `<${emoji.animated ? 'a' : ''}:${emoji.name ?? '_'}:${emoji.id}>` : emoji.name ?? '';
}

export async function runReaction(client: Client, reaction: MessageReaction | PartialMessageReaction, user: User | PartialUser, change: ReactionTrigger['change']): Promise<void> {
  const guild = reaction.message.guildId ? client.guilds.cache.get(reaction.message.guildId) : undefined;
  if (!guild || user.id === client.user?.id) return;
  const channelId = reaction.message.channelId;
  const read = emojiReader(client, guild);
  const runs = triggersOf('reaction', t => t.change === change && (!t.channelId || t.channelId === channelId) && emojiMatches(t.emoji && (read(t.emoji) ?? t.emoji), reaction.emoji));
  if (runs.length === 0) return;
  const who = user.partial ? await user.fetch().catch(() => null) : user;
  if (!who) return;
  const message = reaction.message.partial ? await reaction.message.fetch().catch(() => null) : reaction.message;
  const member = await guild.members.fetch(who.id).catch(() => null);
  const channel = guild.channels.cache.get(channelId);
  for (const { plugin, trigger } of runs) {
    if (trigger.ignoreBots !== false && who.bot) continue;
    const data: TemplateData = {
      ...baseData(guild, who, member, channel ? { id: channel.id, name: channel.name } : { id: channelId }),
      'message.id': reaction.message.id,
      'message.content': message?.content ?? '',
      'reaction.emoji': emojiText(reaction.emoji),
      'reaction.emoji.id': reaction.emoji.id ?? '',
    };
    await execute(client, plugin, trigger, guild, who.id, data, { kind: 'event' });
  }
}

export async function runMessageDeleted(client: Client, message: Message | PartialMessage): Promise<void> {
  if (!message.guildId) return;
  const guild = client.guilds.cache.get(message.guildId);
  const author = message.author;
  if (!guild || (author && author.id === client.user?.id)) return;
  const runs = triggersOf('messageDeleted', t => (!t.channelId || t.channelId === message.channelId) && !(t.ignoreBots !== false && (author?.bot || message.webhookId)));
  if (runs.length === 0) return;
  const channel = guild.channels.cache.get(message.channelId);
  const member = author ? guild.members.cache.get(author.id) ?? null : null;
  for (const { plugin, trigger } of runs) {
    const data: TemplateData = {
      ...baseData(guild, author ?? null, member, channel ? { id: channel.id, name: channel.name } : { id: message.channelId }),
      'message.id': message.id,
      'message.content': message.content ?? '',
    };
    await execute(client, plugin, trigger, guild, author?.id ?? '', data, { kind: 'event' });
  }
}

export async function runChannelDeleted(client: Client, channel: DMChannel | NonThreadGuildBasedChannel): Promise<void> {
  if (channel.isDMBased()) return;
  const gone = channel;
  const runs = triggersOf('channelDeleted');
  for (const { plugin, trigger } of runs) {
    const data: TemplateData = { ...baseData(gone.guild, null, null, { id: gone.id, name: gone.name }), 'channel': `#${gone.name}` };
    await execute(client, plugin, trigger, gone.guild, '', data, { kind: 'event' });
  }
}

/** The server's welcome channel, where member triggers say {channel}. */
function systemChannelOf(guild: Guild): { id: string; name?: string } | null {
  const system = guild.systemChannel;
  return system ? { id: system.id, name: system.name } : null;
}

export async function runMemberLeave(client: Client, member: GuildMember | PartialGuildMember): Promise<void> {
  if (member.id === client.user?.id) return;
  const runs = triggersOf('memberLeave');
  for (const { plugin, trigger } of runs) {
    const data = baseData(member.guild, member.user, member.partial ? null : member, systemChannelOf(member.guild));
    await execute(client, plugin, trigger, member.guild, member.id, data, { kind: 'event' });
  }
}

/** What changed between two copies of a member, for one Member changed trigger. */
export function memberChanges(trigger: MemberUpdateTrigger, before: { roles: string[]; nickname: string | null }, after: { roles: string[]; nickname: string | null }): TemplateData[] {
  if (trigger.change === 'nickname') {
    return before.nickname === after.nickname ? [] : [{ 'change.before': before.nickname ?? '', 'change.after': after.nickname ?? '' }];
  }
  const [from, to] = trigger.change === 'roleAdded' ? [before.roles, after.roles] : [after.roles, before.roles];
  return to.filter(id => !from.includes(id) && (!trigger.roleId || trigger.roleId === id)).map(id => ({ 'change.role': `<@&${id}>`, 'change.role.id': id }));
}

export async function runMemberUpdate(client: Client, before: GuildMember | PartialGuildMember, after: GuildMember): Promise<void> {
  // A copy from before the bot saw this member has no roles or nickname to compare.
  if (before.partial || after.id === client.user?.id) return;
  const rolesOf = (m: GuildMember) => [...m.roles.cache.keys()].filter(id => id !== m.guild.id);
  const was = { roles: rolesOf(before), nickname: before.nickname };
  const now = { roles: rolesOf(after), nickname: after.nickname };
  const runs = triggersOf('memberUpdate', t => memberChanges(t, was, now).length > 0);
  if (runs.length === 0) return;
  let count = 0;
  for (const { plugin, trigger } of runs) {
    for (const change of memberChanges(trigger, was, now)) {
      if (++count > MESSAGE_RUNS_MAX) return;
      const roleId = change['change.role.id'];
      if (roleId) change['change.role.name'] = after.guild.roles.cache.get(roleId)?.name ?? '';
      const data = { ...baseData(after.guild, after.user, after, systemChannelOf(after.guild)), ...change };
      await execute(client, plugin, trigger, after.guild, after.id, data, { kind: 'event' });
    }
  }
}

const STARTED = Symbol.for('pluginRuntime.startedFor');

/** Bot started triggers, once per login: a module reload calls onReady again, so the login time is kept on the client. */
export async function runBotStarted(client: Client): Promise<void> {
  const holder = client as unknown as Record<symbol, number | undefined>;
  const at = client.readyTimestamp ?? 0;
  if (!at || holder[STARTED] === at) return;
  holder[STARTED] = at;
  const starters = listPlugins().flatMap(plugin => (plugin.enabled ? plugin.triggers.filter(t => t.type === 'botStarted').map(trigger => ({ plugin, trigger })) : []));
  if (starters.length === 0) return;
  for (const guild of client.guilds.cache.values()) {
    for (const { plugin, trigger } of starters) {
      await execute(client, plugin, trigger, guild, '', baseData(guild, null, null, null), { kind: 'event' });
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
