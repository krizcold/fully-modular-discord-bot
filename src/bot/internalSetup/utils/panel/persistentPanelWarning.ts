/**
 * Persistent Panel Warning System
 */

import {
  ButtonInteraction,
  ButtonBuilder,
  ButtonStyle,
  InteractionResponse,
  Message,
  CommandInteraction,
  StringSelectMenuInteraction,
  ModalSubmitInteraction,
  MessageFlags,
} from 'discord.js';
import { PanelContext, PanelOptions, PanelResponse, PanelInteraction } from '@bot/types/panelTypes';
import { copyOfPanel, runAsModule } from '../moduleHandlers';
import { extractModuleNameFromPanel, getPanelManager } from '../panelManager';
import { storePersistentPanel } from './persistentPanelStorage';
import { PanelNotRecordedError } from './persistentPanelResponse';
import { storeNavigationContext, getNavigationContext } from './panelButtonHandler';
import { answerWrites } from '../dataBackends/replyGate';
import { injectReturnButtonIfNeeded } from './panelResponseUtils';
import { buildPersistentWarningId, PanelReturnTarget } from './adminPanelReturn';
import { retireReplacedPanel } from './persistentPanelResponse';
import {
  createTitledContainer,
  createText,
  createButtonRow,
  createSeparator,
  createV2Response,
  V2Colors,
} from './v2';

/**
 * Create the warning message for a persistent panel
 */
export function createPersistentPanelWarning(
  panel: PanelOptions,
  context: PanelContext
): PanelResponse {
  const warningMessage = panel.persistentWarningMessage ||
    'This panel will be visible to everyone in this channel and will persist even after you close Discord.';

  const container = createTitledContainer('⚠️ Persistent Panel Warning', undefined, V2Colors.warning);
  container.addTextDisplayComponents(createText(warningMessage));
  container.addTextDisplayComponents(createText(
    `**Panel Information**\n**Name:** ${panel.name}\n**Description:** ${panel.description}`
  ));
  container.addTextDisplayComponents(createText('-# Click the button below to open the persistent panel'));
  container.addSeparatorComponents(createSeparator());
  container.addActionRowComponents(createButtonRow(
    new ButtonBuilder()
      .setCustomId(buildPersistentWarningId(panel.id, context.accessMethod, context.returnTo))
      .setLabel('Open Persistent Panel')
      .setStyle(ButtonStyle.Primary)
      .setEmoji('📋'),
    new ButtonBuilder()
      .setCustomId('persistent_warning_cancel')
      .setLabel('Cancel')
      .setStyle(ButtonStyle.Secondary)
  ));

  return createV2Response([container]);
}

/**
 * Handle the warning button click
 */
export async function handlePersistentWarningButton(
  interaction: ButtonInteraction,
  panelId: string,
  accessMethod: 'system_panel' | 'guild_panel' | 'direct_command' | 'web_ui' = 'direct_command',
  returnTo?: PanelReturnTarget
): Promise<void> {
  const panel = getPanelManager().getPanel(panelId);
  if (!panel) {
    const c = createTitledContainer('❌ Panel not found', undefined, V2Colors.danger);
    c.addTextDisplayComponents(createText(`No panel registered for id \`${panelId}\`.`));
    await interaction.update({
      content: '',
      embeds: [],
      components: [c],
      flags: MessageFlags.IsComponentsV2,
    });
    return;
  }

  const copy = copyOfPanel(panel);
  const context: PanelContext = {
    client: interaction.client,
    interaction: interaction as PanelInteraction,
    panelId,
    userId: interaction.user.id,
    guildId: interaction.guildId,
    accessMethod,
    navigationStack: [],
    returnTo: returnTo ?? getNavigationContext(interaction.message.id)?.returnTo,
  };

  try {
    await interaction.deferUpdate();

    let response = await runAsModule(extractModuleNameFromPanel(panel), () => panel.callback(context), copy);

    response = injectReturnButtonIfNeeded(response, context);

    const channel = interaction.channel;
    if (!channel || !('send' in channel)) {
      const c = createTitledContainer('❌ Failed to create persistent panel', undefined, V2Colors.danger);
      c.addTextDisplayComponents(createText('The channel where this interaction came from is not text-based; cannot post a persistent panel here.'));
      // editReply on a deferUpdate-ed V2 message must keep the V2 flag set.
      await interaction.editReply({
        content: '',
        embeds: [],
        components: [c],
      } as any);
      return;
    }

    // Not posted until the callback's writes are confirmed; otherwise the member has the truth.
    if (!(await answerWrites(interaction))) return;

    if (response.onlyPresser) {
      await interaction.editReply(response);
      return;
    }

    const message = await channel.send({
      ...response,
      flags: MessageFlags.IsComponentsV2 as number
    });

    if (message instanceof Message) {
      const stored = await storePersistentPanel(
        panelId,
        {
          messageId: message.id,
          channelId: message.channelId,
          userId: interaction.user.id,
          guildId: interaction.guildId || undefined,
          createdAt: Date.now(),
          lastUpdated: Date.now(),
          state: 'active',
          accessMethod,
          ...(context.returnTo ? { returnTo: context.returnTo } : {})
        },
        interaction.guildId || undefined,
        undefined,
        panel.maxActiveInstances
      );
      if (!stored.success) {
        let removed = true;
        try { await message.delete(); } catch { removed = false; }
        throw new PanelNotRecordedError(removed);
      }

      if (stored.replacedInstance && stored.replacedInstance.messageId !== message.id) {
        await retireReplacedPanel(interaction.client, panel, stored.replacedInstance);
      }

      storeNavigationContext(message.id, [], accessMethod, context.returnTo);

      // Call the panel's onPersistentCreated callback if defined (for dynamic update registration)
      const { guildId } = interaction;
      if (panel.onPersistentCreated && guildId) {
        const failed = (error: unknown) => console.error(`[PersistentPanelWarning] Error in onPersistentCreated callback for ${panelId}:`, error);
        try {
          const returned = runAsModule(extractModuleNameFromPanel(panel), () => panel.onPersistentCreated!(interaction.client, guildId, message.id, message.channelId), copy);
          void Promise.resolve(returned).catch(failed);
        } catch (error) {
          failed(error);
        }
      }

      try {
        await interaction.deleteReply();
      } catch {}
    }
  } catch (error) {
    console.error(`Error opening persistent panel ${panelId}:`, error);
    try {
      const c = createTitledContainer('❌ Failed to open persistent panel', undefined, V2Colors.danger);
      c.addTextDisplayComponents(createText(error instanceof Error ? error.message : 'Unknown error.'));
      await interaction.editReply({
        content: '',
        embeds: [],
        components: [c],
      } as any);
    } catch (e) {
      console.error('[PersistentPanelWarning] Failed to send error message:', e);
    }
  }
}

/**
 * Handle cancel button
 */
export async function handlePersistentWarningCancel(interaction: ButtonInteraction): Promise<void> {
  await interaction.deferUpdate();
  await interaction.deleteReply();
}

/**
 * Check if panel should show warning
 */
export function shouldShowPersistentWarning(
  panel: PanelOptions,
  context: PanelContext
): boolean {
  if (!panel.persistent) {
    return false;
  }

  if (context.accessMethod === 'web_ui') {
    return false;
  }

  if (context.interaction &&
      (context.interaction instanceof ButtonInteraction ||
       context.interaction instanceof StringSelectMenuInteraction ||
       context.interaction instanceof ModalSubmitInteraction) &&
       context.interaction.customId.includes(`panel_${panel.id}_`)) {
    return false;
  }

  return true;
}

/**
 * Initialize persistent panel
 */
export async function initializePersistentPanel(
  panel: PanelOptions,
  context: PanelContext,
  sessionId?: string
): Promise<PanelResponse> {
  if (panel.maxActiveInstances === 1 && !sessionId) {
  }

  return await panel.callback(context);
}

/**
 * Convert response to persistent (set V2 flag, clearing the ephemeral bit).
 */
export function makePersistentResponse(response: PanelResponse): PanelResponse {
  return {
    ...response,
    flags: MessageFlags.IsComponentsV2 as number,
  };
}

/**
 * Register persistent warning handlers
 */
export function registerPersistentWarningHandlers(client: any): void {
  console.log('Persistent panel warning handlers registered');
}