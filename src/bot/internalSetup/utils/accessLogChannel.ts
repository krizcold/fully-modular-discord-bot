/**
 * Access-log channel (bot child side). When security.accessLog is enabled with a
 * channel id, posts a message for each Discord sign-in to the member page, with
 * dev-only buttons that signal the web process to shut down the bot or to stop its
 * network listener. Independent of the console CLIs; inert unless configured.
 */

import { ActionRowBuilder, ButtonBuilder, ButtonStyle, Client, EmbedBuilder, MessageFlags } from 'discord.js';
import { getConfigProperty } from './configManager';
import { logLostAnswer } from './lostAnswer';
import { onIpcMessage } from '../../../utils/ipcRouter';

const BTN_SHUTDOWN_BOT = 'seclog:shutdown-bot';
const BTN_STOP_WEBUI = 'seclog:stop-webui';

export const STOP_LISTENER_TEXT = "Stopping the bot's network listener: the member page, payment webhooks and the manager's hooks stop answering. If this bot has a devs' site, that closes too and everyone on it is cut off. smdb keeps working. Start it again with `/webui start`.";
export const START_LISTENER_TEXT = "Starting the bot's network listener: the member page, payment webhooks and the manager's hooks answer again once it opens. If this bot has a devs' site, that opens again too.";

interface AccessLogInfo {
  ip?: string;
  userAgent?: string;
  when?: number;
  user?: { id: string; username?: string };
}

function isDev(userId: string): boolean {
  const devs = getConfigProperty<(string | number)[]>('DEVS') || [];
  return Array.isArray(devs) && devs.some((d) => String(d) === String(userId));
}

export async function postAccessLog(client: Client, info: AccessLogInfo): Promise<void> {
  if (getConfigProperty<boolean>('security.accessLog.enabled') !== true) return;
  const channelId = (getConfigProperty<string>('security.accessLog.channelId') || '').trim();
  if (!channelId) return;

  let channel;
  try {
    channel = await client.channels.fetch(channelId, { allowUnknownGuild: true });
  } catch (err) {
    console.error(`[AccessLog] Access-log message not posted: channel ${channelId} could not be fetched:`, err instanceof Error ? err.message : err);
    return;
  }
  if (!channel || !channel.isTextBased() || !('send' in channel)) {
    console.error(`[AccessLog] Access-log message not posted: channel ${channelId} is not a text channel the bot can send to`);
    return;
  }

  const embed = new EmbedBuilder()
    .setTitle('New member page sign-in')
    .setColor(0xfaa61a)
    .addFields(
      { name: 'IP', value: info.ip || 'unknown', inline: true },
      { name: 'When', value: info.when ? `<t:${Math.floor(info.when / 1000)}:F>` : 'now', inline: true },
      { name: 'Browser', value: (info.userAgent || 'unknown').slice(0, 300) },
    );
  if (info.user) embed.addFields({ name: 'Discord user', value: `${info.user.username || 'unknown'} (${info.user.id})` });

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(BTN_SHUTDOWN_BOT).setStyle(ButtonStyle.Danger).setLabel('Shut down bot'),
    new ButtonBuilder().setCustomId(BTN_STOP_WEBUI).setStyle(ButtonStyle.Secondary).setLabel('Stop network listener'),
  );

  await (channel as { send: (opts: unknown) => Promise<unknown> }).send({ embeds: [embed], components: [row] }).catch((err: unknown) => {
    console.error(`[AccessLog] Access-log message not posted in channel ${channelId}:`, err instanceof Error ? err.message : err);
  });
}

export function setupAccessLogChannel(client: Client): void {
  if (process.send) {
    onIpcMessage((message: unknown) => {
      if (!message || typeof message !== 'object') return;
      const m = message as { type?: string; data?: AccessLogInfo };
      if (m.type !== 'security:access-log') return;
      void postAccessLog(client, m.data || {});
    });
  }

  // Dev-only buttons: signal the web process to stop the bot or its network listener.
  client.on('interactionCreate', async (interaction) => {
    if (!interaction.isButton()) return;
    if (interaction.customId !== BTN_SHUTDOWN_BOT && interaction.customId !== BTN_STOP_WEBUI) return;
    if (!isDev(interaction.user.id)) {
      await interaction.reply({ content: 'Only developers can use this control.', flags: MessageFlags.Ephemeral }).catch((error: unknown) => logLostAnswer(interaction, error));
      return;
    }
    if (interaction.customId === BTN_SHUTDOWN_BOT) {
      await interaction.reply({ content: 'Shutting down the bot...', flags: MessageFlags.Ephemeral }).catch((error: unknown) => logLostAnswer(interaction, error));
      process.send?.({ type: 'control:shutdown-bot' });
    } else {
      await interaction
        .reply({ content: STOP_LISTENER_TEXT, flags: MessageFlags.Ephemeral })
        .catch((error: unknown) => logLostAnswer(interaction, error));
      process.send?.({ type: 'control:stop-webui' });
    }
  });
}
