// Panel Web-UI Adapter - Handles panel execution for Web-UI interface

import { Client, ModalBuilder, ModalSubmitFields, ButtonInteraction, Guild, GuildMember, User } from 'discord.js';
import { buildWebModalFields, isConsoleSubmit, modalPartTypes, webModalId, WebModalMismatch } from './webModalFields';
import { PanelOptions, PanelContext, PanelNotification } from '../../../types/panelTypes';
import { serializePanelResponse, SerializedPanelResponse, extractUserIdsFromResponse, resolveUsers, serializeModal } from '../panelSerializer';
import { getAdminPanelList } from './adminPanelUI';
import { PanelManagerConfig, PanelListItem } from '../../../types/panelTypes';
import { loadCredentials } from '../../../../utils/envLoader';
import { panelSite, parseButtonCustomId } from './panelCustomIds';
import { checkPanelPermissions, isFromDevSite, isFromRequest, webMemberRefusal } from './panelPermissions';
import { isPanelView, noteLiveChange, viewForOthers } from '../../fleet/panelLive';
import type { RegisteredButtonInfo } from '../../../types/commandTypes';
import { withModule } from '../dataBackends/writeLedger';
import { copyOfPanel, runAsModule } from '../moduleHandlers';
import { extractModuleNameFromPanel } from '../panelManager';

/** Core's own panel button keys: panel.handleButton has already handled their custom ids. */
const CORE_PANEL_KEYS = new Set(['panel', 'persistent_warning']);
const MAX_OPEN_MODALS = 1000;

/**
 * Broadcast panel update to all WebSocket clients via IPC
 * This enables real-time updates when Web-UI users interact with panels
 */
export function broadcastWebUIPanelUpdate(
  panelId: string,
  serializedResponse: SerializedPanelResponse,
  guildId?: string | null
): void {
  sendLiveUpdate({ panelId, guildId: guildId || null, sessionId: null, response: serializedResponse });
}

/**
 * NB15 decision 15: the one sender of 'panel:live_update'. The message goes to this machine's web UI as before, and
 * a change to a guild panel that another machine's web UI watches is kept for its next fetch. The other viewers get
 * the view alone: a pop-up or a message is for the one who pressed.
 */
export function sendLiveUpdate(data: { panelId: string; guildId: string | null; sessionId: string | null; response: unknown }): void {
  if (!isPanelView(data.response)) return;
  const response = viewForOthers(data.response as object);
  if (process.send) {
    try {
      process.send({ type: 'panel:live_update', data: { ...data, response } });
    } catch (error) {
      console.error('[PanelWebUIAdapter] Error broadcasting panel update:', error);
    }
  }
  noteLiveChange(data.guildId, data.panelId, response);
}

/**
 * Modal capture container for Web-UI context
 * Used to capture modals that would be shown via interaction.showModal()
 */
interface ModalCapture {
  modal: ModalBuilder | null;
}

/**
 * Web-UI response type
 */
export interface WebUIResponse<T = any> {
  success: boolean;
  data?: T;
  error?: string;
  /** The update for every viewer of the panel, broadcast by the panel IPC handler once the run's writes are confirmed; never sent over IPC. */
  liveUpdate?: { panelId: string; guildId: string | null; response: SerializedPanelResponse };
}

/** The answer to a press that concerns only the one who pressed: the page keeps the panel it shows, and no other viewer gets it. */
function unchangedPanel(notification: PanelNotification): WebUIResponse<SerializedPanelResponse> {
  return { success: true, data: { panelUnchanged: true, notification } as any };
}

/**
 * Create a Web-UI context (no Discord interaction)
 * Accepts optional guildId parameter for guild-specific context
 * Accepts optional channelId for channel-required panels
 * Accepts optional navigationStack for nested panel navigation
 * Accepts optional modalCapture to capture modals that would be shown
 */
function createWebUIContext(
  client: Client,
  panelId: string,
  userId: string,
  guildId?: string | null,
  modalFields?: ModalSubmitFields,
  navigationStack?: string[],
  modalCapture?: ModalCapture,
  channelId?: string | null
): PanelContext {
  const contextGuildId: string | null = guildId ?? null;

  // Get the guild from client cache for role/member validation
  const guild = contextGuildId ? client.guilds.cache.get(contextGuildId) : null;

  // Create mock interaction that supports modal capture
  // This allows panel handlers to call showModal() and have it work in Web-UI
  const interaction: any = {
    // Provide guild for role validation
    guild: guild,

    // Mock member as guild owner for permission checks (Web-UI is admin-only)
    member: guild ? {
      id: guild.ownerId, // Pretend to be owner so all permission checks pass
      roles: {
        highest: {
          position: Infinity, // Highest possible position
          name: 'Web-UI Admin'
        },
        cache: new Map()
      },
      permissions: {
        has: () => true // Has all permissions
      }
    } : null,
    fields: modalFields,

    // For showing modals - captures the modal for Web-UI rendering
    showModal: async (modal: ModalBuilder) => {
      if (modalCapture) {
        modalCapture.modal = modal;
      }
    },

    // Mock other interaction properties that might be checked
    replied: false,
    deferred: false,

    // Mock deferUpdate for compatibility
    deferUpdate: async () => {
      // No-op in Web-UI
    },

    // Mock followUp for compatibility (used for ephemeral error messages in Discord)
    // In Web-UI, errors should be returned in the panel response instead
    followUp: async (options: any) => {
      // No-op in Web-UI - errors should be in panel response
    },

    // Mock reply for compatibility
    reply: async (options: any) => {
      // No-op in Web-UI
    }
  };

  return {
    client,
    interaction,
    panelId,
    userId,
    guildId: contextGuildId,
    channelId: channelId || null,
    accessMethod: 'web_ui',
    navigationStack: navigationStack || [],
    ...(isFromRequest() ? { fromRequest: true } : {}),
    ...(isFromDevSite() ? { fromDevSite: true } : {})
  };
}

/**
 * Execute a panel callback and serialize the response for Web-UI
 * @param broadcast - If true, the response carries the live update for all WebSocket clients
 * @param onNull - The answer to a handler that returned null
 */
async function executeWebUIPanel(
  panel: PanelOptions,
  context: PanelContext,
  callback: (context: PanelContext) => Promise<any>,
  broadcast: boolean = false,
  onModal?: (modal: ModalBuilder) => void,
  onNull?: () => Promise<WebUIResponse<SerializedPanelResponse>>
): Promise<WebUIResponse<SerializedPanelResponse>> {
  try {
    const response = await callback(context);
    if (!response && onNull) return await onNull();
    if (response?.modal instanceof ModalBuilder) onModal?.(response.modal);
    if (broadcast && response.onlyPresser) return unchangedPanel(response.onlyPresser);

    // Check if panel should be closed (return to panel list in Web-UI)
    if (response && response.closePanel) {
      return {
        success: true,
        data: {
          returnToPanelList: true,
          // Preserve notification for success/error messages when closing
          notification: response.notification
        } as any
      };
    }

    // Extract and resolve user mentions for Web-UI display
    const userIds = extractUserIdsFromResponse(response);
    const resolvedUsersMap = userIds.length > 0
      ? await resolveUsers(context.client, userIds)
      : undefined;

    const serialized = serializePanelResponse(response, resolvedUsersMap);

    // If requested, the update for other users viewing the same panel, broadcast once the run's writes are confirmed
    return {
      success: true,
      data: serialized,
      ...(broadcast && { liveUpdate: { panelId: context.panelId, guildId: context.guildId || null, response: serialized } })
    };
  } catch (error) {
    console.error(`[PanelWebUIAdapter] Error executing panel ${context.panelId}:`, error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    };
  }
}

/**
 * Web-UI Adapter - Provides panel functionality for web interface
 */
export class PanelWebUIAdapter {
  private client: Client;
  private panels: Map<string, PanelOptions>;
  private config: PanelManagerConfig;
  /** The last pop-up this process opened per panel, server and user: its modal id and the type of each part. */
  private openModals = new Map<string, { modalId: string; types: Map<string, number> }>();

  constructor(client: Client, panels: Map<string, PanelOptions>, config: PanelManagerConfig) {
    this.client = client;
    this.panels = panels;
    this.config = config;
  }

  private static modalKey(panelId: string, guildId: string | null | undefined, userId: string): string {
    return JSON.stringify([panelId, guildId ?? null, userId]);
  }

  private rememberModal(panelId: string, guildId: string | null | undefined, userId: string, modal: ModalBuilder): void {
    const key = PanelWebUIAdapter.modalKey(panelId, guildId, userId);
    this.openModals.delete(key);
    this.openModals.set(key, { modalId: webModalId(modal.toJSON().custom_id), types: modalPartTypes(modal) });
    if (this.openModals.size > MAX_OPEN_MODALS) this.openModals.delete(this.openModals.keys().next().value!);
  }

  private openModalTypes(panelId: string, guildId: string | null | undefined, userId: string, modalId: string): Map<string, number> | null {
    const open = this.openModals.get(PanelWebUIAdapter.modalKey(panelId, guildId, userId));
    return open && open.modalId === modalId ? open.types : null;
  }

  /**
   * Get list of panels for Web-UI (serialized format).
   * Web-UI operates in MAIN_GUILD_ID context, so system-scope panels are shown.
   * Optionally filter by panel scope (system/guild).
   */
  public getWebUIPanelList(scope?: 'system' | 'guild'): PanelListItem[] {
    // Pass MAIN_GUILD_ID as the current guild so system-scope panels pass the main-guild check
    const credentials = loadCredentials();
    const mainGuildId = credentials.MAIN_GUILD_ID || credentials.GUILD_ID;

    // Pass main guild ID and scope filter
    return getAdminPanelList(this.panels, this.config, mainGuildId, scope);
  }

  /**
   * Execute a panel for Web-UI and return serialized response
   */
  public async executePanelForWebUI(
    panelId: string,
    userId: string,
    guildId?: string | null,
    navigationStack?: string[],
    channelId?: string | null
  ): Promise<WebUIResponse<SerializedPanelResponse>> {
    const panel = this.panels.get(panelId);

    if (!panel) {
      return {
        success: false,
        error: `Panel not found: ${panelId}`
      };
    }

    // Create context for permission checking with channelId
    const context = createWebUIContext(this.client, panelId, userId, guildId, undefined, navigationStack, undefined, channelId);

    // Check permissions using the proper permission checker
    const refusal = await webMemberRefusal(panel, context);
    if (refusal) return { success: false, error: refusal };
    if (!checkPanelPermissions(panel, context)) {
      return {
        success: false,
        error: 'You do not have permission to access this panel'
      };
    }

    // Also reached from a button whose module was reloaded meanwhile: the panel runs as its own copy.
    const draw = (ctx: PanelContext) => runAsModule(extractModuleNameFromPanel(panel), () => panel.callback(ctx), copyOfPanel(panel));
    return await executeWebUIPanel(panel, context, draw, false, m => this.rememberModal(panelId, guildId, userId, m));
  }

  /**
   * Handle button interaction from Web-UI
   * Supports modal capture - if button handler shows a modal, it's captured and returned
   */
  public async handleWebUIButton(
    panelId: string,
    buttonId: string,
    userId: string,
    guildId?: string | null,
    navigationStack?: string[],
    channelId?: string | null
  ): Promise<WebUIResponse<SerializedPanelResponse>> {
    // Special handling for web_ui_refresh button
    if (buttonId === 'web_ui_refresh') {
      return this.handleWebUIReturn(userId, guildId, navigationStack);
    }

    const panel = this.panels.get(panelId);

    if (!panel) {
      return {
        success: false,
        error: `Panel not found: ${panelId}`
      };
    }

    if (!panel.handleButton) {
      return {
        success: false,
        error: 'This panel does not support button interactions'
      };
    }

    // Create modal capture container to catch modals shown by button handler
    const modalCapture: ModalCapture = { modal: null };

    // Create context for permission checking with navigation stack, modal capture, and channelId
    const context = createWebUIContext(this.client, panelId, userId, guildId, undefined, navigationStack, modalCapture, channelId);

    // Check permissions
    const refusal = await webMemberRefusal(panel, context);
    if (refusal) return { success: false, error: refusal };
    if (!checkPanelPermissions(panel, context)) {
      return {
        success: false,
        error: 'You do not have permission to access this panel'
      };
    }

    // Parse the button customId to extract the actual buttonId
    // Web-UI sends full customId like "panel_example_panel_btn_test"
    // We need to extract "test" from it
    let parsedButtonId = buttonId;
    const parsed = parseButtonCustomId(buttonId);
    if (parsed) {
      parsedButtonId = parsed.buttonId;
    } else {
      // If parsing fails, try to extract everything after last 'btn_'
      const btnIndex = buttonId.lastIndexOf('btn_');
      if (btnIndex !== -1) {
        parsedButtonId = buttonId.substring(btnIndex + 4);
      }
    }

    // Update navigation stack - push current panel
    const updatedStack = [...(navigationStack || []), panelId];
    const updatedContext = { ...context, navigationStack: updatedStack };

    try {
      // Execute the button handler
      const response = await panel.handleButton!(updatedContext, parsedButtonId);

      // Check if a modal was captured (button handler called showModal)
      if (modalCapture.modal) {
        this.rememberModal(panelId, guildId, userId, modalCapture.modal);
        const serializedModal = serializeModal(modalCapture.modal);
        return {
          success: true,
          data: {
            modal: serializedModal
          } as SerializedPanelResponse
        };
      }

      // Handle null response (button handler returned null without capturing modal)
      if (!response) {

        // Try to find and execute a registered button handler for this button
        const registeredResult = await this.tryRegisteredButtonHandler(
          buttonId,
          userId,
          guildId,
          panelId,
          modalCapture
        );

        if (registeredResult) {
          return registeredResult;
        }

        // No registered handler found or handler didn't produce result
        // Re-execute the panel to get current state
        return await this.executePanelForWebUI(panelId, userId, guildId, navigationStack, channelId);
      }

      if (response.onlyPresser) return unchangedPanel(response.onlyPresser);

      // Check if panel should be closed (return to panel list in Web-UI)
      if (response && response.closePanel) {
        return {
          success: true,
          data: {
            returnToPanelList: true,
            // Preserve notification for success/error messages when closing
            notification: response.notification
          } as any
        };
      }

      // No modal captured, serialize the regular panel response
      if (response.modal instanceof ModalBuilder) this.rememberModal(panelId, guildId, userId, response.modal);
      const userIds = extractUserIdsFromResponse(response);
      const resolvedUsersMap = userIds.length > 0
        ? await resolveUsers(this.client, userIds)
        : undefined;

      const serialized = serializePanelResponse(response, resolvedUsersMap);

      // Button interactions change panel state that should be visible to other users, once the run's writes are confirmed
      return {
        success: true,
        data: serialized,
        liveUpdate: { panelId, guildId: guildId || null, response: serialized }
      };
    } catch (error) {
      console.error(`[PanelWebUIAdapter] Error executing button ${panelSite(panel, panelId, parsedButtonId)}:`, error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error'
      };
    }
  }

  /**
   * Handle dropdown interaction from Web-UI
   */
  public async handleWebUIDropdown(
    panelId: string,
    values: string[],
    userId: string,
    guildId?: string | null,
    dropdownId?: string,
    navigationStack?: string[],
    channelId?: string | null
  ): Promise<WebUIResponse<SerializedPanelResponse>> {
    const panel = this.panels.get(panelId);

    if (!panel) {
      return {
        success: false,
        error: `Panel not found: ${panelId}`
      };
    }

    if (!panel.handleDropdown) {
      return {
        success: false,
        error: 'This panel does not support dropdown interactions'
      };
    }

    const modalCapture: ModalCapture = { modal: null };

    // Create context for permission checking with navigation stack, modal capture and channelId
    const context = createWebUIContext(this.client, panelId, userId, guildId, undefined, navigationStack, modalCapture, channelId);

    // Check permissions
    const refusal = await webMemberRefusal(panel, context);
    if (refusal) return { success: false, error: refusal };
    if (!checkPanelPermissions(panel, context)) {
      return {
        success: false,
        error: 'You do not have permission to access this panel'
      };
    }

    // Parse dropdown customId to extract the type+identifier part
    // Format: panel_{panelId}_dropdown_{type}_{identifier}
    // We need to pass just {type}_{identifier} to the panel handler
    let parsedDropdownId = dropdownId;
    if (dropdownId) {
      const dropdownPrefix = `panel_${panelId}_dropdown_`;
      if (dropdownId.startsWith(dropdownPrefix)) {
        parsedDropdownId = dropdownId.substring(dropdownPrefix.length);
      }
    }

    // Pass both values and parsed dropdownId to the panel handler
    // Broadcast=true: dropdown changes should be visible to other users viewing this panel
    return await executeWebUIPanel(panel, context, (ctx) => panel.handleDropdown!(ctx, values, parsedDropdownId), true, m => this.rememberModal(panelId, guildId, userId, m), async () => {
      if (!modalCapture.modal) return this.executePanelForWebUI(panelId, userId, guildId, navigationStack, channelId);
      this.rememberModal(panelId, guildId, userId, modalCapture.modal);
      return { success: true, data: { modal: serializeModal(modalCapture.modal) } as SerializedPanelResponse };
    });
  }

  /**
   * Handle modal submission from Web-UI
   */
  public async handleWebUIModal(
    panelId: string,
    modalId: string,
    fields: Record<string, unknown>,
    userId: string,
    guildId?: string | null,
    navigationStack?: string[],
    channelId?: string | null
  ): Promise<WebUIResponse<SerializedPanelResponse>> {
    const panel = this.panels.get(panelId);

    if (!panel) {
      return {
        success: false,
        error: `Panel not found: ${panelId}`
      };
    }

    if (!panel.handleModal) {
      return {
        success: false,
        error: 'This panel does not support modal interactions'
      };
    }

    // Create context with mock interaction that has fields, navigation stack, and channelId
    const context = createWebUIContext(this.client, panelId, userId, guildId, undefined, navigationStack, undefined, channelId);

    // Check permissions
    const refusal = await webMemberRefusal(panel, context);
    if (refusal) return { success: false, error: refusal };
    if (!checkPanelPermissions(panel, context)) {
      return {
        success: false,
        error: 'You do not have permission to access this panel'
      };
    }

    try {
      (context.interaction as { fields?: ModalSubmitFields }).fields = await buildWebModalFields(
        fields, this.client, context.interaction?.guild, this.openModalTypes(panelId, guildId, userId, modalId));
    } catch (error) {
      if (!(error instanceof WebModalMismatch)) throw error;
      return { success: false, error: `${error.message} Nothing was changed. Open the pop-up again and submit it.` };
    }

    if (isConsoleSubmit(fields)) {
      context.withoutPopUp = true;
      context.sentFields = Object.keys(fields).filter(id => fields[id] !== null && fields[id] !== undefined);
    }

    // Broadcast=true: modal submissions may change panel state visible to other users
    return await executeWebUIPanel(panel, context, (ctx) => panel.handleModal!(ctx, modalId), true, m => this.rememberModal(panelId, guildId, userId, m),
      () => this.executePanelForWebUI(panelId, userId, guildId, navigationStack, channelId));
  }

  /**
   * Try to execute a registered button handler for buttons not handled by panel.handleButton
   * This supports module buttons like ra_add_role, ra_cancel, etc. that are registered separately
   */
  private async tryRegisteredButtonHandler(
    buttonId: string,
    userId: string,
    guildId: string | null | undefined,
    panelId: string,
    modalCapture: ModalCapture
  ): Promise<WebUIResponse<SerializedPanelResponse> | null> {
    const registeredButtons = this.client.buttonHandlers as Map<string, RegisteredButtonInfo> | undefined;

    if (!registeredButtons || registeredButtons.size === 0) {
      return null;
    }

    // Find a matching handler (exact match or prefix match)
    let handlerInfo: RegisteredButtonInfo | undefined;
    let matchedKey: string | undefined;

    // Check exact match first
    if (registeredButtons.has(buttonId) && !CORE_PANEL_KEYS.has(buttonId)) {
      handlerInfo = registeredButtons.get(buttonId);
      matchedKey = buttonId;
    } else {
      // Check prefix match
      for (const [prefix, info] of registeredButtons.entries()) {
        if (CORE_PANEL_KEYS.has(prefix)) continue;
        if (buttonId.startsWith(prefix) &&
            (buttonId.length === prefix.length || buttonId.charAt(prefix.length) === '_')) {
          handlerInfo = info;
          matchedKey = prefix;
          break;
        }
      }
    }

    if (!handlerInfo || !matchedKey) {
      return null;
    }

    try {
      // Create a mock ButtonInteraction for the registered handler
      const mockInteraction = await this.createMockButtonInteraction(
        buttonId,
        userId,
        guildId || undefined,
        modalCapture
      );

      if (!mockInteraction) {
        return null;
      }

      // Execute the handler; its writes carry its own module
      const { handler, _copy: copy } = handlerInfo;
      const owner = handlerInfo._moduleName;
      await withModule(owner, () => runAsModule(owner, () => handler(this.client, mockInteraction as unknown as ButtonInteraction, -1), copy));

      // Check if a modal was captured
      if (modalCapture.modal) {
        this.rememberModal(panelId, guildId, userId, modalCapture.modal);
        const serializedModal = serializeModal(modalCapture.modal);
        return {
          success: true,
          data: {
            modal: serializedModal
          } as SerializedPanelResponse
        };
      }

      // If no modal captured, the handler might have updated the message
      // Re-execute the panel to get the new state
      return null;

    } catch (error) {
      console.error(`[PanelWebUIAdapter] Error executing registered handler ${matchedKey}:`, error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error'
      };
    }
  }

  /**
   * Create a mock ButtonInteraction for registered button handlers
   */
  private async createMockButtonInteraction(
    customId: string,
    userId: string,
    guildId?: string,
    modalCapture?: ModalCapture
  ): Promise<Partial<ButtonInteraction> | null> {
    // Get guild if guildId provided
    let guild: Guild | undefined;
    let member: GuildMember | undefined;
    let user: User | undefined;

    try {
      user = await this.client.users.fetch(userId).catch(() => undefined);
    } catch {
      // User not found
    }

    if (guildId) {
      try {
        guild = await this.client.guilds.fetch(guildId).catch(() => undefined);
        if (guild && user) {
          member = await guild.members.fetch(userId).catch(() => undefined);
        }
      } catch {
        // Guild or member not found
      }
    }

    // Create response capture
    let capturedResponse: any = null;

    // Use 'any' type for mock since we don't need full type compliance
    // The mock just needs to work at runtime with the handler functions
    const mockInteraction: any = {
      customId,
      user: user,
      member: member,
      guild: guild,
      guildId: guildId ?? null,
      replied: false,
      deferred: false,
      isButton: () => true,
      inGuild: () => !!guildId,

      // Modal capture
      showModal: async (modal: ModalBuilder) => {
        if (modalCapture) {
          modalCapture.modal = modal;
        }
        return {} as any;
      },

      // Response methods
      deferUpdate: async () => {
        mockInteraction.deferred = true;
        return {} as any;
      },

      deferReply: async () => {
        mockInteraction.deferred = true;
        return {} as any;
      },

      reply: async (options: any) => {
        mockInteraction.replied = true;
        capturedResponse = options;
        return {} as any;
      },

      editReply: async (options: any) => {
        capturedResponse = options;
        return {} as any;
      },

      update: async (options: any) => {
        capturedResponse = options;
        return {} as any;
      },

      followUp: async (options: any) => {
        // No-op in mock - follow-ups are ephemeral messages
        return {} as any;
      },

      // Message mock (for button context)
      message: {
        id: 'mock_message_id',
        createdTimestamp: Date.now(),
        components: [],
      },

      createdTimestamp: Date.now(),

      // Fields mock for modal submissions
      fields: {
        getTextInputValue: (id: string) => '',
        getField: (id: string) => null,
        getStringSelectValues: (id: string) => [],
      },
    };

    return mockInteraction as Partial<ButtonInteraction>;
  }

  /**
   * Handle return button for Web-UI
   * Always returns to panel list (injected return button behavior)
   */
  private async handleWebUIReturn(
    userId: string,
    guildId?: string | null,
    navigationStack?: string[]
  ): Promise<WebUIResponse<SerializedPanelResponse>> {
    // Injected return button ALWAYS returns to panel list
    // Individual panels should provide their own navigation buttons if needed
    return {
      success: true,
      data: {
        returnToPanelList: true // Special flag for Web-UI frontend
      } as any
    };
  }
}
