/**
 * The executor's RunHost for Discord: one per run, built from what fired the
 * trigger. Every channel, member and role it touches must belong to the server
 * the trigger fired in, whatever a placeholder resolved to.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  ContextMenuCommandInteraction,
  Client,
  ContainerBuilder,
  EmbedBuilder,
  Guild,
  GuildMember,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  Message,
  MessageCreateOptions,
  MessageFlags,
  ModalSubmitInteraction,
  PermissionFlagsBits,
  PermissionResolvable,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
  TextDisplayBuilder,
  ThumbnailBuilder,
} from 'discord.js';
import { parseEmoji, resolveEmojisInText } from '@internal/utils/emojiHandler';
import { logLostAnswer } from '@internal/utils/lostAnswer';
import { MessageRef, OutButton, OutEmbed, OutMenu, OutMessage, OutPart, OutRow, PanelPermission, VariableDef } from '../engine/types';
import { settingsFor } from './settings';
import { RunHost } from '../engine/executor';
import { addRecord, addRecordUnless, changeManyRecords, changeRecord, changeVar, listRecords, readVar, removeRecord } from './store';
import { cancelRuns, planRun, readWait, setWait } from './timers';
import { clearDraft, readDraft, setDraft } from './drafts';
import { toModal } from './forms';

export type Origin =
  | { kind: 'command'; interaction: ChatInputCommandInteraction | ContextMenuCommandInteraction }
  | { kind: 'button'; interaction: ButtonInteraction }
  | { kind: 'menu'; interaction: StringSelectMenuInteraction }
  | { kind: 'form'; interaction: ModalSubmitInteraction }
  | { kind: 'message'; message: Message }
  | { kind: 'memberJoin'; member: GuildMember }
  /** A panel press: runtime/panels.ts answers it with a PanelResponse, so the host replies to nothing. */
  | { kind: 'panel' }
  /** A planned run or an Every N minutes round: nothing to reply to. */
  | { kind: 'time' }
  /** A reaction, a deletion, a member leaving or changing, or the bot starting: nothing to reply to. */
  | { kind: 'event' };

const BUTTON_STYLES: Record<string, ButtonStyle> = {
  primary: ButtonStyle.Primary,
  secondary: ButtonStyle.Secondary,
  success: ButtonStyle.Success,
  danger: ButtonStyle.Danger,
  link: ButtonStyle.Link,
};

const SNOWFLAKE = /^\d{17,20}$/;

/** Users may be pinged; roles, @everyone and @here never are, whatever a placeholder put in the text. */
const ALLOWED_MENTIONS = { parse: ['users' as const] };

/** Every member a message mentions, no one, or only the members and roles chosen; @everyone never. */
export function allowedMentionsOf(msg: OutMessage): MessageCreateOptions['allowedMentions'] {
  if (msg.mentions === 'none') return { parse: [] };
  if (msg.mentions) return { parse: [], users: msg.mentions.users, roles: msg.mentions.roles };
  return ALLOWED_MENTIONS;
}

/** In a DM only link buttons stay, since a press there would not reach the server the plugin runs in. */
interface PayloadOptions { dm?: boolean; emoji?: (raw: string) => string | undefined }

/** A server emoji, or one standard emoji: the shared reader takes any short text as a standard emoji, and Discord refuses a message whose button has a word for one. */
const SHOWABLE_EMOJI = /^(?:<a?:\w{2,32}:\d{17,20}>|[0-9#*]\uFE0F?\u20E3|(?:\p{Extended_Pictographic}|\p{Regional_Indicator})[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\uFE0F\u200D]*)$/u;

/** Reads an emoji with the bot's shared emoji reader; undefined when it is not one Discord can show. */
export function emojiReader(client: Client, guild: Guild | null): (raw: string) => string | undefined {
  return raw => {
    try {
      const found = parseEmoji(raw, client, guild);
      return found.success && found.displayEmoji && SHOWABLE_EMOJI.test(found.displayEmoji) ? found.displayEmoji : undefined;
    } catch {
      return undefined;
    }
  };
}

function buttonOf(b: OutButton, opts: PayloadOptions = {}): ButtonBuilder {
  const button = new ButtonBuilder().setLabel(b.label).setStyle(BUTTON_STYLES[b.style] ?? ButtonStyle.Primary);
  const emoji = b.emoji && opts.emoji ? opts.emoji(b.emoji) : undefined;
  if (emoji) button.setEmoji(emoji);
  if (b.style === 'link' && b.url) button.setURL(b.url);
  else if (b.customId) button.setCustomId(b.customId);
  return button;
}

function menuOf(m: OutMenu, opts: PayloadOptions = {}): StringSelectMenuBuilder {
  const emojiOf = (raw?: string) => {
    const emoji = raw && opts.emoji ? opts.emoji(raw) : undefined;
    return emoji ? { emoji } : {};
  };
  const menu = new StringSelectMenuBuilder()
    .setCustomId(m.customId)
    .setMinValues(1)
    .setMaxValues(m.maxPick)
    .addOptions(m.choices.map(c => ({ label: c.label, value: c.value, ...(c.description ? { description: c.description } : {}), ...emojiOf(c.emoji) })));
  if (m.placeholder) menu.setPlaceholder(m.placeholder);
  return menu;
}

function rowOf(row: OutRow, opts: PayloadOptions): ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder> | null {
  if (row.menu) return opts.dm ? null : new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menuOf(row.menu, opts));
  const buttons = (row.buttons ?? []).filter(b => !opts.dm || b.style === 'link');
  return buttons.length ? new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.map(b => buttonOf(b, opts))) : null;
}

function embedOf(e: OutEmbed, text: (s: string) => string): EmbedBuilder {
  const embed = new EmbedBuilder();
  if (e.title) embed.setTitle(text(e.title));
  if (e.url) embed.setURL(e.url);
  if (e.description) embed.setDescription(text(e.description));
  if (e.color !== undefined) embed.setColor(e.color);
  if (e.author) embed.setAuthor({ name: text(e.author.name), ...(e.author.iconUrl ? { iconURL: e.author.iconUrl } : {}), ...(e.author.url ? { url: e.author.url } : {}) });
  if (e.thumbnailUrl) embed.setThumbnail(e.thumbnailUrl);
  if (e.imageUrl) embed.setImage(e.imageUrl);
  if (e.footer) embed.setFooter({ text: text(e.footer.text), ...(e.footer.iconUrl ? { iconURL: e.footer.iconUrl } : {}) });
  if (e.timestamp) embed.setTimestamp(new Date());
  if (e.fields?.length) embed.addFields(e.fields.map(f => ({ name: text(f.name), value: text(f.value), inline: f.inline })));
  return embed;
}

type PartTarget = {
  addTextDisplayComponents(...c: TextDisplayBuilder[]): unknown;
  addSeparatorComponents(...c: SeparatorBuilder[]): unknown;
  addMediaGalleryComponents(...c: MediaGalleryBuilder[]): unknown;
  addSectionComponents(...c: SectionBuilder[]): unknown;
  addActionRowComponents(...c: any[]): unknown;
};

function addPart(target: PartTarget, p: OutPart, opts: PayloadOptions, text: (s: string) => string): void {
  switch (p.type) {
    case 'text':
      target.addTextDisplayComponents(new TextDisplayBuilder().setContent(text(p.content)));
      break;
    case 'separator':
      target.addSeparatorComponents(new SeparatorBuilder().setDivider(p.divider).setSpacing(p.large ? SeparatorSpacingSize.Large : SeparatorSpacingSize.Small));
      break;
    case 'gallery':
      target.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(p.images.map(im => {
        const item = new MediaGalleryItemBuilder().setURL(im.url);
        if (im.description) item.setDescription(im.description);
        return item;
      })));
      break;
    case 'section': {
      const keepButton = p.button && (!opts.dm || p.button.style === 'link');
      if (!keepButton && !p.thumbnailUrl) {
        target.addTextDisplayComponents(new TextDisplayBuilder().setContent(text(p.content)));
        break;
      }
      const section = new SectionBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent(text(p.content)));
      if (keepButton && p.button) section.setButtonAccessory(buttonOf(p.button, opts));
      else if (p.thumbnailUrl) section.setThumbnailAccessory(new ThumbnailBuilder().setURL(p.thumbnailUrl));
      target.addSectionComponents(section);
      break;
    }
    case 'row': {
      const row = rowOf(p, opts);
      if (row) target.addActionRowComponents(row);
      break;
    }
    case 'container': {
      const box = new ContainerBuilder().setSpoiler(p.spoiler);
      if (p.color !== undefined) box.setAccentColor(p.color);
      for (const inner of p.parts) addPart(box, inner, opts, text);
      (target as any).addContainerComponents?.(box);
      break;
    }
  }
}

export function toPayload(client: Client, guild: Guild | null, msg: OutMessage, given: PayloadOptions = {}): MessageCreateOptions {
  const text = (s: string) => resolveEmojisInText(s, client, guild);
  const opts: PayloadOptions = { emoji: emojiReader(client, guild), ...given };
  const payload: MessageCreateOptions = { allowedMentions: allowedMentionsOf(msg) };
  if (msg.parts) {
    const top: any[] = [];
    const collector: PartTarget & { addContainerComponents(c: ContainerBuilder): void } = {
      addTextDisplayComponents: (...c) => { top.push(...c); },
      addSeparatorComponents: (...c) => { top.push(...c); },
      addMediaGalleryComponents: (...c) => { top.push(...c); },
      addSectionComponents: (...c) => { top.push(...c); },
      addActionRowComponents: (...c) => { top.push(...c); },
      addContainerComponents: c => { top.push(c); },
    };
    for (const p of msg.parts) addPart(collector, p, opts, text);
    if (top.length === 0) top.push(new TextDisplayBuilder().setContent('\u200b'));
    payload.components = top;
    payload.flags = MessageFlags.IsComponentsV2;
    return payload;
  }
  if (msg.content) payload.content = text(msg.content);
  if (msg.embeds?.length) payload.embeds = msg.embeds.map(e => embedOf(e, text));
  const rows = (msg.rows ?? []).map(r => rowOf(r, opts)).filter((r): r is NonNullable<typeof r> => r !== null);
  if (rows.length) payload.components = rows;
  if (!payload.content && !payload.embeds) payload.content = '\u200b';
  return payload;
}

/** Flags for an interaction answer: the message's own, and Ephemeral when asked. */
function withFlags(payload: MessageCreateOptions, ephemeral: boolean | undefined): any {
  const own = typeof payload.flags === 'number' ? payload.flags : 0;
  const flags = own | (ephemeral ? MessageFlags.Ephemeral : 0);
  return { ...payload, flags: flags || undefined };
}

export { toModal } from './forms';

const refOf = (m: Message): MessageRef => ({ channelId: m.channelId, messageId: m.id });

/** Takes buttons and menus out of a modern layout message's components, keeping its text and pictures. */
export function withoutButtons(components: any[]): any[] {
  const out: any[] = [];
  for (const c of components) {
    if (c.type === 1) continue;
    if (c.type === 9 && c.accessory && c.accessory.type === 2) {
      out.push(...(c.components ?? []));
      continue;
    }
    if (c.type === 17) {
      out.push({ ...c, components: withoutButtons(c.components ?? []) });
      continue;
    }
    out.push(c);
  }
  return out;
}

/** An edit replaces the whole message: what the new one leaves out is cleared. */
export function editPayload(payload: MessageCreateOptions): any {
  if (typeof payload.flags === 'number' && (payload.flags & MessageFlags.IsComponentsV2)) {
    return { components: payload.components ?? [], flags: MessageFlags.IsComponentsV2, allowedMentions: payload.allowedMentions };
  }
  return { content: payload.content ?? '', embeds: payload.embeds ?? [], components: payload.components ?? [], allowedMentions: payload.allowedMentions };
}

/** Component interactions are acknowledged by updating their message; commands and forms by a reply. */
const isComponent = (origin: Origin): boolean => origin.kind === 'button' || origin.kind === 'menu';

export const PERMISSIONS: Record<Exclude<PanelPermission, 'none'>, PermissionResolvable> = {
  manageGuild: PermissionFlagsBits.ManageGuild,
  administrator: PermissionFlagsBits.Administrator,
  manageRoles: PermissionFlagsBits.ManageRoles,
  manageMessages: PermissionFlagsBits.ManageMessages,
  manageChannels: PermissionFlagsBits.ManageChannels,
  moderateMembers: PermissionFlagsBits.ModerateMembers,
};

export interface DiscordHostState {
  answered: boolean;
  deferred: boolean;
}

export type DiscordHost = RunHost & {
  state: DiscordHostState;
  finish(): Promise<void>;
  /** Runs work that answers the interaction after any answer already on its way, so two never cross. */
  turn<T>(work: () => Promise<T>): Promise<T>;
  /** Defers the interaction when nothing has answered it yet: for a run still busy close to Discord's 3 s. */
  deferIfSilent(): Promise<void>;
};

export function createDiscordHost(client: Client, pluginId: string, guild: Guild, origin: Origin): DiscordHost {
  const state: DiscordHostState = { answered: false, deferred: false };
  const interaction = origin.kind === 'command' || origin.kind === 'button' || origin.kind === 'menu' || origin.kind === 'form'
    ? origin.interaction
    : null;

  /** True once the button or menu was answered by updating its message, or by deferring that update. */
  let ownAcknowledged = false;

  let queue: Promise<unknown> = Promise.resolve();
  const turn = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  const defer = async (): Promise<void> => {
    if (!interaction || state.answered || state.deferred || interaction.deferred || interaction.replied) return;
    if (isComponent(origin)) await (interaction as ButtonInteraction | StringSelectMenuInteraction).deferUpdate();
    else await interaction.deferReply();
    state.deferred = true;
    if (isComponent(origin)) {
      state.answered = true;
      ownAcknowledged = true;
    }
  };

  const member = async (userId: string): Promise<GuildMember> => {
    if (!SNOWFLAKE.test(userId)) throw new Error(`"${userId}" is not a user id`);
    return guild.members.fetch(userId);
  };

  const role = (roleId: string) => {
    if (!SNOWFLAKE.test(roleId)) throw new Error(`"${roleId}" is not a role id`);
    const found = guild.roles.cache.get(roleId);
    if (!found) throw new Error(`role ${roleId} is not in this server`);
    return found;
  };

  const fetchMessage = async (ref: MessageRef): Promise<Message> => {
    if (!SNOWFLAKE.test(ref.channelId) || !SNOWFLAKE.test(ref.messageId)) throw new Error('that is not a message link');
    const channel = await client.channels.fetch(ref.channelId).catch(() => null);
    if (!channel || !('guildId' in channel) || channel.guildId !== guild.id) throw new Error('that message is not in this server');
    if (!channel.isTextBased() || !('messages' in channel)) throw new Error('that channel has no messages');
    const found = await (channel as any).messages.fetch(ref.messageId).catch(() => null);
    if (!found) throw new Error('that message was not found; it may have been deleted');
    return found as Message;
  };

  const botsOwn = (m: Message): void => {
    if (m.author.id !== client.user?.id) throw new Error('that message was not sent by the bot, so it cannot be changed');
  };

  /** The button or menu interaction when the change is to the message it is on. */
  const ownComponent = (ref: MessageRef): ButtonInteraction | StringSelectMenuInteraction | null => {
    if (!interaction || !isComponent(origin)) return null;
    const component = interaction as ButtonInteraction | StringSelectMenuInteraction;
    return component.message?.id === ref.messageId ? component : null;
  };

  /**
   * Changes a message. The component's own message is updated as the answer when nothing answered yet, and edited
   * through the interaction after an update or a deferred one, since an ephemeral message cannot be fetched by id.
   * Any other message is fetched and edited outside the answer queue, so a slow edit never holds back the deferral.
   */
  const changeMessage = async (ref: MessageRef, build: (found: Message) => any): Promise<void> => {
    const own = ownComponent(ref);
    if (!own) {
      const found = await fetchMessage(ref);
      botsOwn(found);
      await found.edit(build(found));
      return;
    }
    const found = own.message as Message;
    botsOwn(found);
    const body = build(found);
    const updated = await turn(async () => {
      if (state.answered || state.deferred || own.replied || own.deferred) return false;
      await own.update(body);
      state.answered = true;
      ownAcknowledged = true;
      return true;
    });
    if (updated) return;
    if (ownAcknowledged || (own.deferred && !own.replied)) {
      await own.editReply(body);
      return;
    }
    const fetched = await fetchMessage(ref);
    botsOwn(fetched);
    await fetched.edit(body);
  };

  const host: DiscordHost = {
    state,
    turn,
    deferIfSilent: () => turn(defer),

    messages: {
      async edit(ref, msg) {
        const payload = toPayload(client, guild, msg);
        const modern = typeof payload.flags === 'number' && (payload.flags & MessageFlags.IsComponentsV2) !== 0;
        await changeMessage(ref, found => {
          if (found.flags.has(MessageFlags.IsComponentsV2) && !modern) throw new Error('that message uses the modern layout, so the new one must too');
          return editPayload(payload);
        });
      },
      async replyTo(ref, msg, ping) {
        const found = await fetchMessage(ref);
        const sent = await found.reply({ ...toPayload(client, guild, msg), allowedMentions: { ...allowedMentionsOf(msg), repliedUser: ping } });
        return refOf(sent);
      },
      async remove(ref) {
        const found = await fetchMessage(ref);
        if (found.author.id !== client.user?.id && !found.deletable) throw new Error('the bot may not delete that message; it needs Manage Messages in that channel');
        await found.delete();
      },
      async removeButtons(ref) {
        await changeMessage(ref, found => (found.flags.has(MessageFlags.IsComponentsV2)
          ? { components: withoutButtons(found.components.map(c => c.toJSON())) }
          : { components: [] }));
      },
    },

    reply: msg => turn(async () => {
      const payload = toPayload(client, guild, msg);
      if (interaction) {
        const answer = withFlags(payload, msg.ephemeral);
        let sent: Message | null = null;
        if (state.deferred && !state.answered) {
          if (msg.ephemeral || msg.parts) {
            await interaction.deleteReply().catch(() => undefined);
            sent = await interaction.followUp(answer);
          } else {
            sent = await interaction.editReply(payload as any);
          }
        } else if (state.answered || interaction.replied) {
          sent = await interaction.followUp(answer);
        } else {
          await interaction.reply(answer);
          if (msg.keep) sent = await interaction.fetchReply().catch(() => null);
        }
        state.answered = true;
        return sent && !msg.ephemeral ? refOf(sent) : true;
      }
      if (origin.kind === 'message') {
        const sent = await origin.message.reply({ ...payload, allowedMentions: { ...payload.allowedMentions, repliedUser: msg.mentions === undefined } });
        state.answered = true;
        return refOf(sent);
      }
      return false;
    }),

    async send(channelId, msg) {
      if (!SNOWFLAKE.test(channelId)) throw new Error(`"${channelId}" is not a channel id`);
      const channel = await client.channels.fetch(channelId);
      if (!channel || !('guildId' in channel) || channel.guildId !== guild.id) throw new Error(`channel ${channelId} is not in this server`);
      if (!channel.isTextBased() || !('send' in channel)) throw new Error(`channel ${channelId} is not a text channel`);
      const sent: Message = await (channel as any).send(toPayload(client, guild, msg));
      return refOf(sent);
    },

    async dm(userId, msg) {
      const user = await client.users.fetch(userId);
      await user.send(toPayload(client, guild, msg, { dm: true }));
    },

    async addRole(userId, roleId) {
      await (await member(userId)).roles.add(role(roleId));
    },

    async removeRole(userId, roleId) {
      await (await member(userId)).roles.remove(role(roleId));
    },

    async hasRole(userId, roleId) {
      const cleanUser = userId.replace(/[<@!>]/g, '');
      const cleanRole = roleId.replace(/[<@&>]/g, '');
      if (!SNOWFLAKE.test(cleanUser) || !SNOWFLAKE.test(cleanRole)) return false;
      try {
        return (await member(cleanUser)).roles.cache.has(cleanRole);
      } catch {
        return false;
      }
    },

    async hasPermission(userId, permission) {
      const flag = permission === 'none' ? null : PERMISSIONS[permission];
      if (!flag) return true;
      try {
        return (await member(userId.replace(/[<@!>]/g, ''))).permissions.has(flag);
      } catch {
        return false;
      }
    },

    async settings() {
      return settingsFor(pluginId, guild.id);
    },

    async nameOf(kind, id) {
      if (!SNOWFLAKE.test(id)) return undefined;
      if (kind === 'channel') {
        const c = guild.channels.cache.get(id);
        return c && 'name' in c ? c.name : undefined;
      }
      if (kind === 'role') return guild.roles.cache.get(id)?.name;
      const m = guild.members.cache.get(id) ?? await guild.members.fetch(id).catch(() => null);
      return m ? m.displayName : undefined;
    },

    async getVar(def: VariableDef, userId: string) {
      return readVar(pluginId, def, guild.id, userId);
    },

    async updateVar(def, userId, change) {
      if (def.scope === 'user' && !SNOWFLAKE.test(userId)) throw new Error(`"${userId}" is not a user id`);
      return changeVar(pluginId, def, guild.id, userId, change);
    },

    records: {
      async list(collection) {
        return listRecords(pluginId, guild.id, collection);
      },
      async add(collection, by, values) {
        return addRecord(pluginId, guild.id, collection, by, values);
      },
      async change(collection, id, change) {
        return changeRecord(pluginId, guild.id, collection, id, change);
      },
      async remove(collection, id) {
        return removeRecord(pluginId, guild.id, collection, id);
      },
      async changeMany(collection, keep, change) {
        return changeManyRecords(pluginId, guild.id, collection, keep, change);
      },
      async addUnless(collection, by, values, clash) {
        return addRecordUnless(pluginId, guild.id, collection, by, values, clash);
      },
    },

    now: () => Date.now(),

    timers: {
      async plan(request) {
        planRun(guild.id, pluginId, request);
      },
      async cancel(timerId, value) {
        return cancelRuns(guild.id, pluginId, timerId, value);
      },
    },

    waits: {
      async until(key) {
        return readWait(pluginId, guild.id, key);
      },
      async set(key, until) {
        setWait(pluginId, guild.id, key, until);
      },
    },

    drafts: {
      async get(formId, userId) {
        return readDraft(pluginId, guild.id, formId, userId);
      },
      async set(formId, userId, answers) {
        setDraft(pluginId, guild.id, formId, userId, answers);
      },
      async clear(formId, userId) {
        clearDraft(pluginId, guild.id, formId, userId);
      },
    },

    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),

    showForm: form => turn(async () => {
      if (origin.kind !== 'command' && origin.kind !== 'button' && origin.kind !== 'menu') return false;
      const source = origin.interaction;
      if (state.answered || state.deferred || source.replied || source.deferred) return false;
      await source.showModal(toModal(form));
      state.answered = true;
      return true;
    }),

    beforeWait: () => turn(defer),

    /** An interaction nothing answered is acknowledged without a message, as DEV.md's silent acknowledgment. */
    finish: () => turn(async () => {
      if (!interaction) return;
      if (isComponent(origin)) {
        if (!state.answered && !interaction.replied && !interaction.deferred) await (interaction as ButtonInteraction | StringSelectMenuInteraction).deferUpdate().catch(error => logLostAnswer(interaction, error));
        return;
      }
      if (state.answered) return;
      if (state.deferred) {
        await interaction.deleteReply().catch(() => undefined);
        return;
      }
      if (!interaction.replied && !interaction.deferred) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral }).catch(error => logLostAnswer(interaction, error));
        await interaction.deleteReply().catch(() => undefined);
      }
    }),
  };
  return host;
}
