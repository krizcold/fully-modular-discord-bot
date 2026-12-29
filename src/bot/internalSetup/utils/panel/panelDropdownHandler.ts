// Panel Dropdown Handler - Handles Discord dropdown interactions for panels

import { Client, StringSelectMenuInteraction, AnySelectMenuInteraction } from 'discord.js';
import { registerDropdownHandler } from '../../events/interactionCreate/dropdownHandler';
import { PanelContext, PanelResponse } from '../../../types/panelTypes';
import { DISCORD_EPHEMERAL_FLAG } from '../../../constants';
import { getNavigationContext, storeNavigationContext, detectAccessMethodFromMessage } from './panelButtonHandler';
import { isActiveInstance } from './persistentPanelStorage';
import { panelSite, parseDropdownCustomId } from './panelCustomIds';
import { acknowledgeSilently, closePanelMessage, tellLateForm, tellPresser, withAutoDefer } from './panelAutoDefer';
import { answerWrites } from '../dataBackends/replyGate';
import { refusedOnSharedPanel } from './panelUserGate';
import { findReturnTargetInMessage } from './adminPanelReturn';

/**
 * Register the panel dropdown handler with the Discord bot
 */
export function registerPanelDropdownHandler(
  client: Client,
  handleDropdownInteraction: (context: PanelContext, values: string[], dropdownId?: string) => Promise<PanelResponse | null>,
  panels: Map<string, any>
): void {
  console.log('[PanelDropdownHandler] Registering panel dropdown handler for prefix: panel');

  // Register a prefix handler for all panel dropdowns (supports all select menu types)
  // timeoutMs: null disables expiration (panels can be persistent)
  registerDropdownHandler(
    client,
    'panel',
    async (client: Client, interaction: AnySelectMenuInteraction) => {
      console.log('[PanelDropdownHandler] Dropdown handler called!');
      await handleDropdownFromDropdownHandler(interaction, handleDropdownInteraction, panels);
    },
    null
  );

  console.log('[PanelDropdownHandler] Panel dropdown handler registered');
}

/**
 * Extract values from any select menu interaction type
 */
function extractSelectValues(interaction: AnySelectMenuInteraction): string[] {
  // For channel/user/role/mentionable selects, values are snowflake IDs
  // For string selects, values are the selected option values
  return interaction.values;
}

/**
 * Handle dropdown interaction from Discord
 */
async function handleDropdownFromDropdownHandler(
  interaction: AnySelectMenuInteraction,
  handleDropdownInteraction: (context: PanelContext, values: string[], dropdownId?: string) => Promise<PanelResponse | null>,
  panels: Map<string, any>
): Promise<void> {
  const customId = interaction.customId;

  // Parse the panel dropdown customId
  const parsed = parseDropdownCustomId(customId);
  if (!parsed) {
    return; // Invalid format, already logged
  }

  const { panelId, dropdownId } = parsed;
  const panel = panels.get(panelId);
  const site = panelSite(panel, panelId, dropdownId);
  console.log(`[PanelDropdownHandler] Handling dropdown: ${site} (type: ${interaction.componentType})`);
  const isPersistent = panel?.persistent;
  const isUnique = panel?.unique;

  // For unique persistent panels, validate this message is the current active instance
  if (isPersistent && isUnique) {
    const messageId = interaction.message.id;
    const guildId = interaction.guildId || undefined;
    const activeState = await isActiveInstance(panelId, messageId, guildId);

    if (activeState === 'missing') {
      await interaction.reply({
        content: 'This panel\'s record is missing on this node, so it cannot act on this message. Open the panel again with its command.',
        flags: DISCORD_EPHEMERAL_FLAG
      });
      return;
    }

    if (activeState === 'replaced') {
      await interaction.reply({
        content: '⚠️ This panel is no longer active. A newer instance has been opened.',
        flags: DISCORD_EPHEMERAL_FLAG
      });
      return;
    }
  }

  const navContext = getNavigationContext(interaction.message.id);

  // Determine access method:
  // 1. Use stored context if available (normal case)
  // 2. If no context (e.g., after bot restart), detect from existing message buttons
  // 3. Fall back to direct_command if neither works
  let accessMethod: 'system_panel' | 'guild_panel' | 'direct_command' | 'web_ui' = 'direct_command';

  if (navContext?.accessMethod) {
    accessMethod = navContext.accessMethod;
  } else {
    const detectedMethod = detectAccessMethodFromMessage(interaction.message);
    if (detectedMethod) {
      accessMethod = detectedMethod;
      console.log(`[PanelDropdownHandler] Recovered access method from message: ${detectedMethod}`);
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
    returnTo: navContext?.returnTo ?? findReturnTargetInMessage(interaction.message),
    data: navContext?.panelState ? { state: navContext.panelState } : undefined
  };

  if (await refusedOnSharedPanel(panel, context, interaction)) return;

  // Extract values from the select menu (works for all types)
  const values = extractSelectValues(interaction);

  try {
    const { response, expired, deferred } = await withAutoDefer(interaction, handleDropdownInteraction(context, values, dropdownId));
    if (expired) {
      console.warn(`[PanelDropdownHandler] ${site} acknowledged too late; the action ran`);
      return;
    }

    // Check if response is a modal (has modal property)
    if (response && 'modal' in response && response.modal) {
      // Show modal directly - only works if we haven't deferred yet
      if (!interaction.deferred && !interaction.replied) {
        await interaction.showModal(response.modal as any);
        console.log(`[PanelDropdownHandler] Modal shown for dropdown: ${site}`);
      } else {
        await tellLateForm(interaction, 'PanelDropdownHandler', site);
      }
      return;
    }

    if (response) {
      // For a write that did not land the reply gate tells the presser, and the panel stays with its menus.
      const landed = await answerWrites(interaction);
      if (landed && response.closePanel) {
        await closePanelMessage(interaction, 'PanelDropdownHandler', response.notification);
        return;
      }
      if (landed && response.onlyPresser) {
        if (!interaction.replied && !interaction.deferred) await interaction.deferUpdate();
      } else if (landed) {
        if (interaction.replied || interaction.deferred) await interaction.editReply(response);
        else await interaction.update(response);
      }

      storeNavigationContext(interaction.message.id, context.navigationStack || [], context.accessMethod, context.returnTo, context.data?.state);
      if (!landed) {
        console.log(`[PanelDropdownHandler] Dropdown ran, but its writes are not confirmed: ${site}`);
        return;
      }
      await tellPresser(interaction, 'PanelDropdownHandler', response.onlyPresser ?? response.notification);

      console.log(`[PanelDropdownHandler] Dropdown handled successfully: ${site}`);
    } else {
      if (!(await acknowledgeSilently(interaction, 'PanelDropdownHandler', deferred))) {
        console.log(`[PanelDropdownHandler] Dropdown ran, but its writes are not confirmed: ${site}`);
        return;
      }
      console.log(`[PanelDropdownHandler] No response from dropdown handler: ${site}`);
    }
  } catch (error) {
    console.error(`[PanelDropdownHandler] Error handling dropdown ${site}:`, error);

    const errorResponse = {
      content: '❌ An error occurred while processing the dropdown interaction.',
      flags: DISCORD_EPHEMERAL_FLAG
    };

    try {
      if (interaction.replied || interaction.deferred) {
        await interaction.editReply(errorResponse);
      } else {
        await interaction.update(errorResponse);
      }
    } catch (replyError) {
      console.error('[PanelDropdownHandler] Failed to send error response:', replyError);
    }
  }
}
