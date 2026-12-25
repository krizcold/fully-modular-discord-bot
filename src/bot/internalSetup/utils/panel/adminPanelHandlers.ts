/**
 * Shared admin panel button handlers
 * Used by both guildPanel.ts and systemPanel.ts
 */

import { Client, ButtonInteraction } from 'discord.js';
import { registerButtonHandler } from '../../events/interactionCreate/buttonHandler';
import { getPanelManager } from '../panelManager';
import { logLostAnswer } from '../lostAnswer';
import { PanelContext } from '../../../types/panelTypes';
import { storeNavigationContext, getNavigationContext } from './panelButtonHandler';
import { parseBackId, parseOpenId, parseCategoryId, parseCategoryAction, buildCategoryAction, parseTrailingPage } from './adminPanelReturn';
import {
  categoryRequiresWarning,
  createCategoryWarning,
  handleCategoryWarningCancel
} from './categoryWarning';

let closeHandlerRegistered = false;
let categoryWarningHandlersRegistered = false;

/**
 * Register button handlers for admin panel navigation
 * All handlers use timeoutMs: null since admin panels should never expire
 */
export function registerAdminPanelHandlers(client: Client, scope: 'guild' | 'system') {
  // Page navigation: admin_panel_{scope}_page_{number}
  registerButtonHandler(client, `admin_panel_${scope}_page`, async (client, interaction) => {
    const customId = interaction.customId;
    const pageMatch = customId.match(/admin_panel_\w+_page_(-?\d+)/);
    if (!pageMatch) return;

    const page = parseInt(pageMatch[1], 10);
    if (page < 0) return;

    const panelManager = getPanelManager(client);
    const response = panelManager.generateAdminPanel(page, undefined, interaction.guildId, scope, interaction.user.id);
    await interaction.update(response);
  }, { timeoutMs: null });

  // Category navigation: admin_panel_{scope}_cat_{category}_{page}_{menuPage}
  registerButtonHandler(client, `admin_panel_${scope}_cat`, async (client, interaction) => {
    const parsed = parseCategoryId(scope, interaction.customId);
    if (!parsed) return;
    const { category: categoryName, page, menuPage } = parsed;
    if (page < 0) return;

    // Check if category requires warning and this is the first access (page 0)
    if (page === 0 && categoryRequiresWarning(categoryName)) {
      const warningResponse = createCategoryWarning(categoryName, buildCategoryAction(categoryName, 0, menuPage), scope, menuPage);
      await interaction.update(warningResponse);
      return;
    }

    const panelManager = getPanelManager(client);
    const response = panelManager.generateAdminPanel(page, categoryName, interaction.guildId, scope, interaction.user.id, menuPage);
    await interaction.update(response);
  }, { timeoutMs: null });

  // Open specific panel: admin_panel_{scope}_go_{page}[~{category}]_{panelId}, or admin_panel_{scope}_open_{panelId} with no return target
  const openPanel = async (client: Client, interaction: ButtonInteraction) => {
    const { panelId, target } = parseOpenId(scope, interaction.customId);

    const context: PanelContext = {
      client,
      interaction,
      panelId,
      userId: interaction.user.id,
      guildId: interaction.guildId || undefined,
      accessMethod: `${scope}_panel`,
      navigationStack: [],
      returnTo: target,
    };

    const panelManager = getPanelManager(client);
    const response = await panelManager.handlePanelInteraction(context);
    await interaction.update(response);

    storeNavigationContext(interaction.message.id, context.navigationStack || [], context.accessMethod, target);
  };
  registerButtonHandler(client, `admin_panel_${scope}_open`, openPanel, { timeoutMs: null });
  registerButtonHandler(client, `admin_panel_${scope}_go`, openPanel, { timeoutMs: null });

  // Back button from panels: admin_panel_{scope}_back[_{page}[~{category}[~{menuPage}]]]; the plain id falls back to the stored context
  registerButtonHandler(client, `admin_panel_${scope}_back`, async (client, interaction) => {
    const target = parseBackId(interaction.customId)?.target
      ?? getNavigationContext(interaction.message.id)?.returnTo
      ?? { page: 0 };
    const panelManager = getPanelManager(client);
    const response = panelManager.generateAdminPanel(target.page, target.category, interaction.guildId, scope, interaction.user.id, target.menuPage);
    await interaction.update(response);
  }, { timeoutMs: null });

  // Menu button from category view: admin_panel_{scope}_menu_{menuPage}
  registerButtonHandler(client, `admin_panel_${scope}_menu`, async (client, interaction) => {
    const menuPage = parseTrailingPage(interaction.customId);
    const panelManager = getPanelManager(client);
    const response = panelManager.generateAdminPanel(menuPage, undefined, interaction.guildId, scope, interaction.user.id);
    await interaction.update(response);
  }, { timeoutMs: null });
}

/**
 * Register the shared close button handler (only once)
 * Uses deferUpdate + deleteReply pattern for ephemeral message compatibility
 */
export function registerAdminPanelCloseHandler(client: Client) {
  if (closeHandlerRegistered) return;
  closeHandlerRegistered = true;

  registerButtonHandler(client, 'admin_panel_close', async (client, interaction) => {
    try {
      await interaction.deferUpdate();
    } catch (error) {
      logLostAnswer(interaction, error);
      return;
    }
    await interaction.deleteReply().catch(() => undefined);
  }, { timeoutMs: null });
}

/**
 * Register category warning button handlers (only once)
 * Handles confirm and cancel buttons from category warnings
 */
export function registerCategoryWarningHandlers(client: Client) {
  if (categoryWarningHandlersRegistered) return;
  categoryWarningHandlersRegistered = true;

  // Confirm warning button: category_warning_confirm_{scope}_{targetButtonId}
  registerButtonHandler(client, 'category_warning_confirm', async (client, interaction) => {
    const customId = interaction.customId;
    // Parse: category_warning_confirm_{scope}_{targetAction}
    const match = customId.match(/^category_warning_confirm_(guild|system)_(.+)$/);
    if (!match) return;

    const scope = match[1] as 'guild' | 'system';
    const targetAction = match[2];

    // Handle category navigation: cat_{category}_{page}_{menuPage}
    const cat = parseCategoryAction(targetAction);
    if (cat && cat.page >= 0) {
      const panelManager = getPanelManager(client);
      const response = panelManager.generateAdminPanel(cat.page, cat.category, interaction.guildId, scope, interaction.user.id, cat.menuPage);
      await interaction.update(response);
      return;
    }
  }, { timeoutMs: null });

  // Cancel warning button: category_warning_cancel_{scope}_{menuPage}
  registerButtonHandler(client, 'category_warning_cancel', async (client, interaction) => {
    const customId = interaction.customId;
    const match = customId.match(/^category_warning_cancel_(guild|system)_(\d+)$/);
    if (!match) return;

    const scope = match[1] as 'guild' | 'system';
    const panelManager = getPanelManager(client);
    await handleCategoryWarningCancel(
      interaction,
      scope,
      parseInt(match[2], 10),
      (page, category, guildId, scope, viewerId) => panelManager.generateAdminPanel(page, category, guildId, scope, viewerId)
    );
  }, { timeoutMs: null });
}
