// The log line for an interaction's first answer that failed, and the name a log line gives an interaction.

import { DiscordAPIError, DiscordjsError, DiscordjsRangeError, DiscordjsTypeError } from 'discord.js';
import { connectionNeverOpened } from './discordAgent';
import { parseButtonCustomId, parseDropdownCustomId, parseModalCustomId } from './panel/panelCustomIds';

/** The key a component or modal was dispatched by, as the internal handlers match it; never its custom id, which carries ids. */
function handlerKey(handlers: unknown, customId: string): string {
  if (!(handlers instanceof Map)) return 'unregistered';
  if (handlers.has(customId)) return customId;
  for (const key of handlers.keys()) {
    if (customId.startsWith(key) && (customId.length === key.length || customId.charAt(key.length) === '_')) return key;
  }
  return 'unregistered';
}

const PANEL_IDS = { button: parseButtonCustomId, dropdown: parseDropdownCustomId, modal: parseModalCustomId };

/** Core's panel dispatcher holds every panel's components under one key, so a panel's site is its panel id instead. */
function componentSite(kind: keyof typeof PANEL_IDS, handlers: unknown, customId: string): { kind: string; name: string } {
  const key = handlerKey(handlers, customId);
  return { kind, name: (key === 'panel' && PANEL_IDS[kind](customId)?.panelId) || key };
}

export function siteOf(interaction: Record<string, any>): { kind: string; name: string } {
  if (typeof interaction.commandName === 'string') return { kind: interaction.isAutocomplete?.() ? 'autocomplete' : 'command', name: interaction.commandName };
  const client = interaction.client ?? {};
  if (interaction.isButton?.()) return componentSite('button', client.buttonHandlers, interaction.customId);
  if (interaction.isAnySelectMenu?.()) return componentSite('dropdown', client.dropdownHandlers, interaction.customId);
  if (interaction.isModalSubmit?.()) return componentSite('modal', client.modalHandlers, interaction.customId);
  return { kind: 'interaction', name: 'unknown' };
}

/** The error's text on one line, with its code when the text does not hold it. An AbortError is the REST client's own time limit. */
function detailOf(error: unknown): string {
  const { name, message, code, status } = (error ?? {}) as { name?: unknown; message?: unknown; code?: unknown; status?: unknown };
  if (name === 'AbortError') return 'Discord did not answer in time';
  const text = String(message ?? '').replace(/\s+/g, ' ').trim();
  const mark = code !== undefined ? String(code) : status !== undefined ? `HTTP ${status}` : '';
  if (!text) return mark || 'unknown';
  return !mark || text.includes(mark) ? text : `${text} (${mark})`;
}

const logged = new WeakSet<object>();

/**
 * Logs that an interaction's first answer (reply, update, deferReply, deferUpdate, showModal, respond) failed, once per
 * interaction: a handler whose answer failed often tries another, which fails the same way.
 */
export function logLostAnswer(interaction: object, error: unknown, where?: string): void {
  if (logged.has(interaction)) return;
  logged.add(interaction);
  const { kind, name } = siteOf(interaction);
  const site = where ?? `${kind} ${name}`;
  const detail = detailOf(error);
  if (connectionNeverOpened(error)) {
    console.warn(`[Interaction] Can't confirm that an interaction was acknowledged (${site}): the last try opened no connection to Discord (${detail}). If this repeats, check this machine's internet connection and its DNS lookups.`);
  } else if (error instanceof DiscordAPIError) {
    console.warn(`[Interaction] Discord refused the answer to an interaction (${site}): ${detail}`);
  } else if (error instanceof DiscordjsError || error instanceof DiscordjsTypeError || error instanceof DiscordjsRangeError) {
    console.warn(`[Interaction] The answer to an interaction was not sent (${site}): ${detail}`);
  } else {
    console.warn(`[Interaction] Can't confirm that an interaction was acknowledged (${site}): ${detail}`);
  }
}
