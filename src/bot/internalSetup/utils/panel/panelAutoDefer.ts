// The panel handlers' auto-defer (R13-J9). A panel handler may answer with a modal, which must be the interaction's
// first response, so it cannot defer at once; a slow handler is acknowledged 2.5 s from the interaction's emit, the
// window it had from its own start before the hold, so a press held and then admitted is acknowledged before
// Discord's 3 s run out.

import { DiscordAPIError, MessageFlags, RESTJSONErrorCodes, TextDisplayBuilder } from 'discord.js';
import type { PanelResponse } from '../../../types/panelTypes';
import { answerWrites } from '../dataBackends/replyGate';
import { ledgerOf } from '../dataBackends/writeLedger';
import { DISCORD_LIMITS, cutText } from '../settings/settingsText';

const AUTO_DEFER_MS = 2500;

/** From the interaction's emit; with no ledger (no real interaction), from the handler's start. */
function dueIn(interaction: any): number {
  const openedAt = ledgerOf(interaction)?.openedAt;
  return openedAt === undefined ? AUTO_DEFER_MS : Math.max(0, openedAt + AUTO_DEFER_MS - performance.now());
}

/** The member's text when a handler's modal came after the acknowledgement, which a modal can never follow. */
export const LATE_FORM_TEXT = 'This took too long to open its form; please try again.';

/**
 * Runs the handler against the auto-defer. expired: Discord no longer knew the interaction when it was acknowledged,
 * so nothing more can be sent; the handler's action ran all the same. deferred: the acknowledgement went out here.
 */
export async function withAutoDefer<T>(interaction: any, handler: Promise<T>): Promise<{ response: T; expired: boolean; deferred: boolean }> {
  let timer: NodeJS.Timeout | undefined;
  const due = new Promise<'due'>(resolve => {
    timer = setTimeout(() => resolve('due'), dueIn(interaction));
  });
  const first = await Promise.race([handler.then(response => ({ response })), due]);
  clearTimeout(timer);
  if (first !== 'due') return { response: first.response, expired: false, deferred: false };
  let expired = false;
  let deferred = false;
  try {
    deferred = await acknowledgeIfNone(interaction);
  } catch (error) {
    if (!(error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownInteraction)) throw error;
    expired = true;
  }
  return { response: await handler, expired, deferred };
}

// The reply gate shows its own acknowledgements in these flags from the moment they are due (replyGate.ts, the intent
// flags), so this one is never a second. An update on a component's message, else an ephemeral deferral, as the gate
// acknowledges.
async function acknowledgeIfNone(interaction: any): Promise<boolean> {
  if (interaction.deferred || interaction.replied) return false;
  if (interaction.message) await interaction.deferUpdate();
  else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  return true;
}

/**
 * A handler's null: the press is acknowledged and nothing is shown, except that the reply gate tells the presser of a
 * write that did not land; false then. deferred: withAutoDefer sent the acknowledgement. On a pop-up with no message
 * the acknowledgement is a "thinking" reply, removed here unless the handler sent or filled it.
 */
export async function acknowledgeSilently(interaction: any, where: string, deferred: boolean): Promise<boolean> {
  // Read first: answerWrites may send the acknowledgement itself.
  const ours = deferred || !(interaction.deferred || interaction.replied);
  if (!(await answerWrites(interaction))) return false;
  await acknowledgeIfNone(interaction);
  if (!ours || interaction.message || interaction.replied) return true;
  try {
    await interaction.deleteReply();
  } catch (error) {
    console.error(`[${where}] Failed to remove the empty reply:`, error);
  }
  return true;
}

/** Closes the panel the press came from, its notice first. A pop-up with no message has no panel to delete: its notice is the reply. */
export async function closePanelMessage(interaction: any, where: string, notification: PanelResponse['notification']): Promise<void> {
  await acknowledgeIfNone(interaction);
  await tellPresser(interaction, where, notification);
  if (!interaction.message && interaction.replied) return;
  try {
    await interaction.deleteReply();
  } catch (error) {
    console.error(`[${where}] Failed to delete panel:`, error);
  }
}

/** A modal that came after the acknowledgement: the member is told to try again instead of seeing nothing. */
export async function tellLateForm(interaction: any, where: string, site: string): Promise<void> {
  console.warn(`[${where}] Cannot show modal after deferring for: ${site}`);
  await interaction.followUp({ content: LATE_FORM_TEXT, flags: MessageFlags.Ephemeral }).catch((error: unknown) => {
    console.warn(`[${where}] Could not tell the member the form came too late:`, error);
  });
}

const SIGNS = { error: '❌', warning: '⚠️', success: '✅', info: 'ℹ️' };

/** Sends an answer's message to the presser alone; a silent one is shown on the web alone. */
export async function tellPresser(interaction: any, where: string, notification: PanelResponse['notification']): Promise<void> {
  if (!notification || notification.silent) return;
  const title = notification.title ? `**${notification.title}**\n` : '';
  const text = `${SIGNS[notification.type] ?? SIGNS.info} ${title}${notification.message}`;
  try {
    // A text display holds twice what a plain message does.
    await interaction.followUp(text.length <= DISCORD_LIMITS.messageContent
      ? { content: text, flags: MessageFlags.Ephemeral }
      : { components: [new TextDisplayBuilder().setContent(cutText(text, DISCORD_LIMITS.textDisplay))], flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2 });
  } catch (error) {
    console.error(`[${where}] Failed to send notification:`, error);
  }
}
