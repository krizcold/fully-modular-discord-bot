/**
 * Access-log channel (bot child side). When security.accessLog is enabled with a
 * channel id, posts a message for each Discord sign-in to the member page, with
 * dev-only buttons that signal the web process to shut down the bot or to stop its
 * network listener. A sign-in to the devs' site, accepted or refused, gets one line there
 * with its country. Independent of the console CLIs; inert unless configured.
 */

import { ActionRowBuilder, ButtonBuilder, ButtonStyle, Client, DiscordAPIError, EmbedBuilder, MessageFlags } from 'discord.js';
import { getConfigProperty } from './configManager';
import { confirmWrite, loadGlobalData, updateGlobalData } from './dataManager';
import { countryOf } from './ipCountry';
import { logLostAnswer } from './lostAnswer';
import { onIpcMessage } from '../../../utils/ipcRouter';
import type { DevSignInInfo } from '../../../webui/utils/accessLog';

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

/** The channel the owner set; null while the setting is off or names none. */
function accessLogChannelId(): string | null {
  if (getConfigProperty<boolean>('security.accessLog.enabled') !== true) return null;
  return (getConfigProperty<string>('security.accessLog.channelId') || '').trim() || null;
}

/** Whether the message is in the channel, 'unknown' when the answer to its send was lost; anything but 'posted' is logged. */
async function postToChannel(client: Client, channelId: string, message: () => unknown): Promise<'posted' | 'not-posted' | 'unknown'> {
  let channel;
  try {
    channel = await client.channels.fetch(channelId, { allowUnknownGuild: true });
  } catch (err) {
    console.error(`[AccessLog] Access-log message not posted: channel ${channelId} could not be fetched:`, err instanceof Error ? err.message : err);
    return 'not-posted';
  }
  if (!channel || !channel.isTextBased() || !('send' in channel)) {
    console.error(`[AccessLog] Access-log message not posted: channel ${channelId} is not a text channel the bot can send to`);
    return 'not-posted';
  }
  let sending = false;
  try {
    const content = await message();
    sending = true;
    await (channel as { send: (opts: unknown) => Promise<unknown> }).send(content);
    return 'posted';
  } catch (err) {
    const cause = err instanceof Error ? err.message : err;
    if (sending && !(err instanceof DiscordAPIError)) {
      console.error(`[AccessLog] can't confirm whether the access-log message was posted in channel ${channelId}:`, cause);
      return 'unknown';
    }
    console.error(`[AccessLog] Access-log message not posted in channel ${channelId}:`, cause);
    return 'not-posted';
  }
}

const stopButton = () => new ButtonBuilder().setCustomId(BTN_STOP_WEBUI).setStyle(ButtonStyle.Secondary).setLabel('Stop network listener');

export async function postAccessLog(client: Client, info: AccessLogInfo): Promise<void> {
  const channelId = accessLogChannelId();
  if (!channelId) return;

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
    stopButton(),
  );

  await postToChannel(client, channelId, () => ({ embeds: [embed], components: [row] }));
}

const COUNTRIES_FILE = 'countries.json';
const COUNTRIES_FOLDER = 'dev-site';
const CONFIRM_MS = 8000;

/** The country codes each dev signed in from, by Discord id. */
type DevCountries = Record<string, string[]>;

/** Adds the country to the dev's list. `known`: whether it was there before, or null when the list could not be read or saved. */
async function rememberCountry(devId: string, code: string): Promise<{ known: boolean | null; added: boolean }> {
  let known: boolean | null = null;
  let cause: string;
  try {
    const saved = updateGlobalData<DevCountries>(COUNTRIES_FILE, {}, all => {
      const own = all[devId] ?? [];
      known = own.includes(code);
      return known ? all : { ...all, [devId]: [...own, code] };
    }, COUNTRIES_FOLDER);
    cause = saved.outcome === 'saved' ? await confirmWrite(saved.ticket, CONFIRM_MS) : saved.outcome;
    if (cause === 'ok') return { known, added: known === false };
  } catch (err) {
    cause = err instanceof Error ? err.message : String(err);
  }
  console.error(`[AccessLog] can't confirm that the country of a sign-in to the devs' site was saved (${cause}), so its message says nothing about earlier ones`);
  return { known: null, added: known === false };
}

/** Takes a country out of the dev's list again, so the next sign-in from there notifies. */
async function forgetCountry(devId: string, code: string): Promise<void> {
  let cause: string;
  try {
    const saved = updateGlobalData<DevCountries>(COUNTRIES_FILE, {}, all =>
      all[devId]?.includes(code) ? { ...all, [devId]: all[devId].filter(own => own !== code) } : all, COUNTRIES_FOLDER);
    cause = saved.outcome === 'saved' ? await confirmWrite(saved.ticket, CONFIRM_MS) : saved.outcome;
    if (cause === 'ok') return;
  } catch (err) {
    cause = err instanceof Error ? err.message : String(err);
  }
  console.error(`[AccessLog] can't confirm that the country of a sign-in whose message is not confirmed as posted was taken out of the dev's list again (${cause}), so the next one from there may be silent`);
}

/** Drops the list of an account that is no longer a dev. */
function forgetCountries(accountId: string): void {
  try {
    if (!Object.hasOwn(loadGlobalData<DevCountries>(COUNTRIES_FILE, {}, COUNTRIES_FOLDER), accountId)) return;
    const saved = updateGlobalData<DevCountries>(COUNTRIES_FILE, {}, all => {
      const { [accountId]: _gone, ...others } = all;
      return others;
    }, COUNTRIES_FOLDER);
    if (saved.outcome !== 'saved') throw new Error(saved.outcome);
  } catch (err) {
    console.error('[AccessLog] The countries of an account that left the dev list were not deleted:', err instanceof Error ? err.message : err);
  }
}

const REFUSAL_QUIET_MS = 10 * 60 * 1000;
const REFUSALS_KEPT = 1000;

/** By Discord id: when its last message was due, and how many refusals since then had none. */
const refusals = new Map<string, { since: number; unsaid: number }>();

/** How many earlier refusals of the account had no message, or null when this one gets none either. */
function claimRefusal(accountId: string): number | null {
  const last = refusals.get(accountId);
  if (last && performance.now() - last.since < REFUSAL_QUIET_MS) {
    last.unsaid += 1;
    return null;
  }
  refusals.delete(accountId);
  if (refusals.size >= REFUSALS_KEPT) refusals.delete(refusals.keys().next().value!);
  refusals.set(accountId, { since: performance.now(), unsaid: 0 });
  return last?.unsaid ?? 0;
}

const REFUSED_TEXTS: Record<string, string> = {
  'not-dev': "An account that is not in the bot's dev list was refused at the devs' site",
  'no-two-factor': "A dev was refused at the devs' site because Discord does not report two-factor authentication as on",
  unsaved: "A dev was refused at the devs' site because the sign-in could not be saved",
};

// In a code span Discord shows a name as it is written: no mention, link or formatting in it takes effect.
const nameText = (name: string) => `\`${name.replace(/[\p{C}\p{Z}]+/gu, ' ').replace(/`/g, "'").trim() || 'no name'}\``;

/** One line for a sign-in to the devs' site. It notifies unless the dev signed in from that country before. */
export async function postDevSignIn(client: Client, { account, refused, address }: DevSignInInfo): Promise<void> {
  const channelId = accessLogChannelId();
  if (!channelId) return;
  if (refused === 'not-dev') forgetCountries(account.id);
  const unsaid = refused === null ? 0 : claimRefusal(account.id);
  if (unsaid === null) return;

  let takeCountryBack = async () => {};
  const outcome = await postToChannel(client, channelId, async () => {
    const country = await countryOf(address);
    const from = `from ${country?.name ?? 'an unknown country'}`;
    let known: boolean | null = null;
    let text: string;
    if (refused === null) {
      if (country) {
        const list = await rememberCountry(account.id, country.code);
        known = list.known;
        if (list.added) takeCountryBack = () => forgetCountry(account.id, country.code);
      }
      text = `${nameText(account.name)} signed in to the devs' site ${from}${known === false ? ', for the first time on record' : ''}.`;
    } else {
      text = `${REFUSED_TEXTS[refused] ?? "An account was refused at the devs' site"}: ${nameText(account.name)} (${account.id}), ${from}.`;
      if (unsaid > 0) text += ` ${unsaid} earlier refused ${unsaid === 1 ? 'sign-in' : 'sign-ins'} of this account had no message.`;
    }
    if (country) text += '\n-# [IP Geolocation by DB-IP](https://db-ip.com)';
    return {
      content: text,
      allowedMentions: { parse: [] },
      ...(known === true
        ? { flags: MessageFlags.SuppressEmbeds | MessageFlags.SuppressNotifications }
        : { flags: MessageFlags.SuppressEmbeds, components: [new ActionRowBuilder<ButtonBuilder>().addComponents(stopButton())] }),
    };
  });
  if (outcome === 'posted') return;
  await takeCountryBack();
  const claimed = refusals.get(account.id);
  if (refused !== null && claimed) {
    claimed.since = -Infinity;
    claimed.unsaid += unsaid + (outcome === 'not-posted' ? 1 : 0);
  }
}

export function setupAccessLogChannel(client: Client): void {
  if (process.send) {
    onIpcMessage((message: unknown) => {
      if (!message || typeof message !== 'object') return;
      const m = message as { type?: string; data?: unknown };
      if (m.type === 'security:access-log') void postAccessLog(client, (m.data || {}) as AccessLogInfo);
      else if (m.type === 'security:dev-sign-in') void postDevSignIn(client, m.data as DevSignInInfo);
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
