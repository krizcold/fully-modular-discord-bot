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
  Client,
  EmbedBuilder,
  Guild,
  GuildMember,
  Message,
  MessageCreateOptions,
  MessageFlags,
  ModalBuilder,
  ModalSubmitInteraction,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import { resolveEmojisInText } from '@internal/utils/emojiHandler';
import { OutForm, OutMessage, VariableDef } from '../engine/types';
import { RunHost } from '../engine/executor';
import { addRecord, changeRecord, changeVar, listRecords, readVar, removeRecord } from './store';

export type Origin =
  | { kind: 'command'; interaction: ChatInputCommandInteraction }
  | { kind: 'button'; interaction: ButtonInteraction }
  | { kind: 'menu'; interaction: StringSelectMenuInteraction }
  | { kind: 'form'; interaction: ModalSubmitInteraction }
  | { kind: 'message'; message: Message }
  | { kind: 'memberJoin'; member: GuildMember };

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

export function toPayload(client: Client, guild: Guild | null, msg: OutMessage): MessageCreateOptions {
  const payload: MessageCreateOptions = { allowedMentions: ALLOWED_MENTIONS };
  if (msg.content) payload.content = resolveEmojisInText(msg.content, client, guild);
  if (msg.embed) {
    const embed = new EmbedBuilder();
    if (msg.embed.title) embed.setTitle(resolveEmojisInText(msg.embed.title, client, guild));
    if (msg.embed.description) embed.setDescription(resolveEmojisInText(msg.embed.description, client, guild));
    if (msg.embed.color !== undefined) embed.setColor(msg.embed.color);
    if (msg.embed.footer) embed.setFooter({ text: msg.embed.footer });
    if (msg.embed.imageUrl) embed.setImage(msg.embed.imageUrl);
    payload.embeds = [embed];
  }
  if (msg.buttons?.length) {
    const row = new ActionRowBuilder<ButtonBuilder>();
    for (const b of msg.buttons) {
      const button = new ButtonBuilder().setLabel(b.label).setStyle(BUTTON_STYLES[b.style] ?? ButtonStyle.Primary);
      if (b.style === 'link' && b.url) button.setURL(b.url);
      else if (b.customId) button.setCustomId(b.customId);
      row.addComponents(button);
    }
    payload.components = [row];
  }
  if (msg.menu?.choices.length) {
    const menu = new StringSelectMenuBuilder()
      .setCustomId(msg.menu.customId)
      .setMinValues(1)
      .setMaxValues(msg.menu.maxPick)
      .addOptions(msg.menu.choices.map(c => ({ label: c.label, value: c.value, ...(c.description ? { description: c.description } : {}) })));
    if (msg.menu.placeholder) menu.setPlaceholder(msg.menu.placeholder);
    payload.components = [...(payload.components ?? []), new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)];
  }
  if (!payload.content && !payload.embeds) payload.content = '​';
  return payload;
}

export function toModal(form: OutForm): ModalBuilder {
  const modal = new ModalBuilder().setCustomId(form.customId).setTitle(form.title);
  for (const f of form.fields) {
    const input = new TextInputBuilder()
      .setCustomId(f.id)
      .setLabel(f.label)
      .setStyle(f.style === 'paragraph' ? TextInputStyle.Paragraph : TextInputStyle.Short)
      .setRequired(f.required);
    if (f.placeholder) input.setPlaceholder(f.placeholder);
    if (f.minLength !== undefined) input.setMinLength(f.minLength);
    if (f.maxLength !== undefined) input.setMaxLength(f.maxLength);
    modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
  }
  return modal;
}

/** Component interactions are acknowledged by updating their message; commands and forms by a reply. */
const isComponent = (origin: Origin): boolean => origin.kind === 'button' || origin.kind === 'menu';

export interface DiscordHostState {
  answered: boolean;
  deferred: boolean;
}

export function createDiscordHost(client: Client, pluginId: string, guild: Guild, origin: Origin): RunHost & { state: DiscordHostState; finish(): Promise<void> } {
  const state: DiscordHostState = { answered: false, deferred: false };
  const interaction = origin.kind === 'command' || origin.kind === 'button' || origin.kind === 'menu' || origin.kind === 'form'
    ? origin.interaction
    : null;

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

  const host: RunHost & { state: DiscordHostState; finish(): Promise<void> } = {
    state,

    async reply(msg) {
      const payload = toPayload(client, guild, msg);
      if (interaction) {
        const flags = msg.ephemeral ? MessageFlags.Ephemeral : undefined;
        if (state.deferred && !state.answered) {
          if (msg.ephemeral) {
            await interaction.deleteReply().catch(() => undefined);
            await interaction.followUp({ ...payload, flags } as any);
          } else {
            await interaction.editReply(payload as any);
          }
        } else if (state.answered || interaction.replied) {
          await interaction.followUp({ ...payload, flags } as any);
        } else {
          await interaction.reply({ ...payload, flags } as any);
        }
        state.answered = true;
        return true;
      }
      if (origin.kind === 'message') {
        await origin.message.reply({ ...payload, allowedMentions: { ...ALLOWED_MENTIONS, repliedUser: true } });
        state.answered = true;
        return true;
      }
      return false;
    },

    async send(channelId, msg) {
      if (!SNOWFLAKE.test(channelId)) throw new Error(`"${channelId}" is not a channel id`);
      const channel = await client.channels.fetch(channelId);
      if (!channel || !('guildId' in channel) || channel.guildId !== guild.id) throw new Error(`channel ${channelId} is not in this server`);
      if (!channel.isTextBased() || !('send' in channel)) throw new Error(`channel ${channelId} is not a text channel`);
      await (channel as any).send(toPayload(client, guild, msg));
    },

    async dm(userId, msg) {
      const user = await client.users.fetch(userId);
      await user.send({ ...toPayload(client, guild, msg), components: [] });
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
    },

    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),

    async showForm(form) {
      if (origin.kind !== 'command' && origin.kind !== 'button' && origin.kind !== 'menu') return false;
      const source = origin.interaction;
      if (state.answered || state.deferred || source.replied || source.deferred) return false;
      await source.showModal(toModal(form));
      state.answered = true;
      return true;
    },

    async beforeWait() {
      if (!interaction || state.answered || state.deferred) return;
      if (isComponent(origin)) await (interaction as ButtonInteraction | StringSelectMenuInteraction).deferUpdate();
      else await interaction.deferReply();
      state.deferred = true;
      if (isComponent(origin)) state.answered = true;
    },

    /** An interaction nothing answered is acknowledged without a message, as DEV.md's silent acknowledgment. */
    async finish() {
      if (!interaction) return;
      if (isComponent(origin)) {
        if (!state.answered && !interaction.replied && !interaction.deferred) await (interaction as ButtonInteraction | StringSelectMenuInteraction).deferUpdate().catch(() => undefined);
        return;
      }
      if (state.answered) return;
      if (state.deferred) {
        await interaction.deleteReply().catch(() => undefined);
        return;
      }
      if (!interaction.replied && !interaction.deferred) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral }).catch(() => undefined);
        await interaction.deleteReply().catch(() => undefined);
      }
    },
  };
  return host;
}
