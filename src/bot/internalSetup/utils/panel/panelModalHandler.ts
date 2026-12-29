// Panel Modal Handler - Handles Discord modal submit interactions for panels

import { Client, ModalSubmitInteraction } from 'discord.js';
import { registerModalHandler } from '../../events/interactionCreate/modalSubmitHandler';
import { PanelContext, PanelResponse } from '../../../types/panelTypes';
import { DISCORD_EPHEMERAL_FLAG } from '../../../constants';
import { getNavigationContext, storeNavigationContext, detectAccessMethodFromMessage } from './panelButtonHandler';
import { panelSite, parseModalCustomId } from './panelCustomIds';
import { acknowledgeSilently, closePanelMessage, tellPresser, withAutoDefer } from './panelAutoDefer';
import { answerWrites } from '../dataBackends/replyGate';
import { refusedOnSharedPanel } from './panelUserGate';
import { findReturnTargetInMessage } from './adminPanelReturn';

/**
 * Register the panel modal handler with the Discord bot
 */
export function registerPanelModalHandler(
  client: Client,
  handleModalInteraction: (context: PanelContext, modalId: string) => Promise<PanelResponse | null>,
  panels: Map<string, any>
): void {
  console.log('[PanelModalHandler] Registering panel modal handler for prefix: panel');

  // Register a prefix handler for all panel modals
  registerModalHandler(
    client,
    'panel',
    async (client: Client, interaction: ModalSubmitInteraction) => {
      console.log('[PanelModalHandler] Modal handler called!');
      await handleModalFromModalHandler(interaction, handleModalInteraction, panels);
    }
  );

  console.log('[PanelModalHandler] Panel modal handler registered');
}

/**
 * Handle modal interaction from Discord
 */
async function handleModalFromModalHandler(
  interaction: ModalSubmitInteraction,
  handleModalInteraction: (context: PanelContext, modalId: string) => Promise<PanelResponse | null>,
  panels: Map<string, any>
): Promise<void> {
  const customId = interaction.customId;

  // Parse the panel modal customId
  const parsed = parseModalCustomId(customId);
  if (!parsed) {
    return; // Invalid format, already logged
  }

  const { panelId, modalId } = parsed;
  const site = panelSite(panels.get(panelId), panelId, modalId);
  console.log(`[PanelModalHandler] Handling modal: ${site}`);

  const navContext = interaction.message ? getNavigationContext(interaction.message.id) : null;

  // Determine access method:
  // 1. Use stored context if available (normal case)
  // 2. If no context but has message (e.g., after bot restart), detect from message buttons
  // 3. Fall back to direct_command if neither works
  let accessMethod: 'system_panel' | 'guild_panel' | 'direct_command' | 'web_ui' = 'direct_command';

  if (navContext?.accessMethod) {
    accessMethod = navContext.accessMethod;
  } else if (interaction.message) {
    const detectedMethod = detectAccessMethodFromMessage(interaction.message);
    if (detectedMethod) {
      accessMethod = detectedMethod;
      console.log(`[PanelModalHandler] Recovered access method from message: ${detectedMethod}`);
    }
  }

  const context: PanelContext = {
    client: interaction.client,
    interaction,
    panelId,
    userId: interaction.user.id,
    guildId: interaction.guildId || null,
    accessMethod,
    navigationStack: navContext?.navigationStack || [],
    returnTo: navContext?.returnTo ?? findReturnTargetInMessage(interaction.message)
  };

  if (await refusedOnSharedPanel(panels.get(panelId), context, interaction)) return;

  try {
    const { response, expired, deferred } = await withAutoDefer(interaction, handleModalInteraction(context, modalId));
    if (expired) {
      console.warn(`[PanelModalHandler] ${site} acknowledged too late; the action ran`);
      return;
    }

    if (response) {
      // If modal came from a button (has message), update the original message
      if (interaction.message) {
        if (!interaction.replied && !interaction.deferred) {
          await interaction.deferUpdate();
        }
        // For a write that did not land the reply gate tells the presser, and the panel stays with its buttons.
        const landed = await answerWrites(interaction);
        if (landed && response.closePanel) {
          await closePanelMessage(interaction, 'PanelModalHandler', response.notification);
          return;
        }
        if (landed && !response.onlyPresser) await interaction.editReply(response);
        storeNavigationContext(interaction.message.id, context.navigationStack || [], context.accessMethod, context.returnTo);
        if (!landed) {
          console.log(`[PanelModalHandler] Modal ran, but its writes are not confirmed: ${site}`);
          return;
        }
      } else if (response.closePanel) {
        if (await answerWrites(interaction)) await closePanelMessage(interaction, 'PanelModalHandler', response.notification);
        return;
      } else {
        // Modal came from slash command - use regular reply
        if (interaction.replied || interaction.deferred) {
          await interaction.editReply(response);
        } else {
          await interaction.reply(response);

          // Auto-delete after 2 seconds if it's an ephemeral success/error message
          if (response.flags && (response.embeds?.[0]?.data?.title?.startsWith('✅') ||
                                 response.embeds?.[0]?.data?.title?.startsWith('❌'))) {
            setTimeout(async () => {
              try {
                await interaction.deleteReply();
              } catch (err) {
                // Ignore errors (message may already be deleted)
              }
            }, 2000);
          }
        }
      }

      await tellPresser(interaction, 'PanelModalHandler', (interaction.message && response.onlyPresser) || response.notification);

      console.log(`[PanelModalHandler] Modal handled successfully: ${site}`);
    } else {
      if (!(await acknowledgeSilently(interaction, 'PanelModalHandler', deferred))) {
        console.log(`[PanelModalHandler] Modal ran, but its writes are not confirmed: ${site}`);
        return;
      }
      console.log(`[PanelModalHandler] No response from modal handler: ${site}`);
    }
  } catch (error) {
    console.error(`[PanelModalHandler] Error handling modal ${site}:`, error);

    const errorResponse = {
      content: '❌ An error occurred while processing the modal submission.',
      flags: DISCORD_EPHEMERAL_FLAG
    };

    try {
      if (interaction.replied || interaction.deferred) {
        await interaction.editReply(errorResponse);
      } else if (interaction.message) {
        await interaction.deferUpdate();
        await interaction.editReply(errorResponse);
      } else {
        await interaction.reply(errorResponse);
      }
    } catch (replyError) {
      console.error('[PanelModalHandler] Failed to send error response:', replyError);
    }
  }
}
