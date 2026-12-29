import { ButtonBuilder, ButtonStyle, Client } from 'discord.js';
import { getConfigProperty } from './configManager';
import { getPremiumManager } from './premiumManager';
import { userGateText } from './panel/panelUserGate';
import { dropPanelHandlers, mayChangePanel, panelRegistered, runAsModule, startPanel, type PanelStart } from './moduleHandlers';
import { getModuleRegistry } from './moduleRegistry';
import {
  PanelOptions,
  PanelContext,
  PanelResponse,
  PanelManagerConfig,
  PanelListItem
} from '../../types/panelTypes';
import { DISCORD_EPHEMERAL_FLAG } from '../../constants';

import { PanelLoader } from './panel/panelLoader';
import { panelSite } from './panel/panelCustomIds';
import { checkPanelPermissions } from './panel/panelPermissions';
import { generateAdminPanel, getAdminPanelList } from './panel/adminPanelUI';
import { registerPanelButtonHandler } from './panel/panelButtonHandler';
import { registerPanelDropdownHandler } from './panel/panelDropdownHandler';
import { registerPanelModalHandler } from './panel/panelModalHandler';
import {
  injectReturnButtonIfNeeded,
  createReturnButton,
  createPanelError
} from './panel/panelResponseUtils';
import { PanelWebUIAdapter, WebUIResponse } from './panel/panelWebUIAdapter';
import { SerializedPanelResponse } from './panelSerializer';

import {
  createPersistentPanelWarning,
  shouldShowPersistentWarning
} from './panel/persistentPanelWarning';
import {
  createPersistentPanel,
  updatePersistentPanel,
  handlePersistentPanelButton,
  handlePersistentPanelModal,
  shouldBePersistent
} from './panel/persistentPanelResponse';
import { cleanupPersistentPanelsOnStartup } from './panel/persistentPanelStorage';
import { recoverPersistentPanels } from './panel/persistentPanelRecovery';

/**
 * Build the optional "Upgrade your tier" Link button list for a tier-blocked
 * panel response. Returns an empty array when `WEBUI_BASE_URL` is not set
 * (we cannot generate a valid link in that case) or the premium manager
 * is unavailable - callers should pass the result straight to
 * `createPanelError`'s `actions` parameter, which no-ops on empty.
 */
function buildUpgradeButtons(guildId: string): ButtonBuilder[] {
  try {
    const pm = getPremiumManager();
    const url = pm.getGuildSubscriptionUrl(guildId);
    if (!url) return [];
    const label = pm.getMessages().upgradeButtonLabel || 'Upgrade your tier';
    return [new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(url).setLabel(label)];
  } catch {
    return [];
  }
}

/**
 * Extract module name from a panel, if it belongs to a module.
 * Settings panels use IDs like "settings_moduleName" or "settings_global_moduleName".
 * Module panels may have _moduleName set during registration.
 */
export function extractModuleNameFromPanel(panel: PanelOptions): string | null {
  if ((panel as any)._moduleName) return (panel as any)._moduleName;
  const id = panel.id;
  if (id.startsWith('settings_global_')) return id.replace('settings_global_', '');
  if (id.startsWith('settings_')) return id.replace('settings_', '');
  return null;
}

/** The module's user gate for the acting user of any panel interaction: 'Tier Restricted' below its priority. */
function userGateRefusal(panel: PanelOptions, context: PanelContext): PanelResponse | null {
  const text = userGateText(panel, context);
  return text === null ? null : createPanelError('Tier Restricted', text);
}

const NO_USE = 'You do not have permission to use this panel.';

/** The refusal of a press: told to the one who pressed, while the panel stays for the others. */
const accessDenied = (): PanelResponse => ({ ...createPanelError('Access Denied', NO_USE), onlyPresser: { type: 'error', title: 'Access Denied', message: NO_USE } });

/**
 * Main Panel Manager - Orchestrates panel loading, execution, and interactions
 */
export class PanelManager {
  private client: Client;
  private panels: Map<string, PanelOptions> = new Map();
  private config: PanelManagerConfig;
  private loader: PanelLoader;
  private webUIAdapter: PanelWebUIAdapter;

  constructor(client: Client) {
    this.client = client;
    this.config = this.loadConfig();
    this.loader = new PanelLoader(client, this.panels);
    this.webUIAdapter = new PanelWebUIAdapter(client, this.panels, this.config);

    client.panels = this.panels;
    client.panelManager = this;
  }

  /**
   * Load configuration from config.json
   */
  private loadConfig(): PanelManagerConfig {
    return {
      itemsPerPage: getConfigProperty('adminPanel.itemsPerPage'),
      enablePagination: getConfigProperty('adminPanel.enablePagination'),
      defaultCategory: getConfigProperty('adminPanel.defaultCategory')
    };
  }

  /**
   * Load all panels and register button/dropdown/modal handlers
   * Note: Does NOT recover persistent panels - call recoverPanels() after client is ready
   */
  public async loadPanels(): Promise<void> {
    await this.loader.loadPanels();
    this.registerButtonHandler();
    this.registerDropdownHandler();
    this.registerModalHandler();

    await cleanupPersistentPanelsOnStartup(this.client);
    // Note: recoverPersistentPanels is called separately after client is ready
  }

  /**
   * Recover persistent panels after bot restart
   * Must be called AFTER client is ready (logged in and connected)
   */
  public async recoverPanels(): Promise<void> {
    await recoverPersistentPanels(this.client);
  }

  /**
   * Register Discord button handler for panels
   */
  private registerButtonHandler(): void {
    registerPanelButtonHandler(this.client, this.handleButtonInteraction.bind(this), this.panels);
  }

  /**
   * Register Discord dropdown handler for panels
   */
  private registerDropdownHandler(): void {
    registerPanelDropdownHandler(this.client, this.handleDropdownInteraction.bind(this), this.panels);
  }

  /**
   * Register Discord modal handler for panels
   */
  private registerModalHandler(): void {
    registerPanelModalHandler(this.client, this.handleModalInteraction.bind(this), this.panels);
  }

  /**
   * Register a panel (used for module panels). Answers why its initialize failed, or undefined, and for one that waits a promise of that; the panel is registered either way, except by code of a module's copy that is gone.
   */
  public registerPanel(panel: PanelOptions): PanelStart {
    if (!panel || !panel.id) {
      console.error('[PanelManager] Cannot register panel: Invalid panel object');
      return 'invalid panel object';
    }
    if (!mayChangePanel(panel.id, 'registered', panel)) return 'the module was unloaded or reloaded, or its load failed';

    if (this.panels.has(panel.id)) {
      console.warn(`[PanelManager] Panel '${panel.id}' already registered, overwriting`);
    }

    this.panels.set(panel.id, panel);
    dropPanelHandlers(this.client, panel);

    const module = extractModuleNameFromPanel(panel);
    panelRegistered(panel, module);
    return startPanel(this.client, panel, module, `[PanelManager] Error initializing panel ${panel.id}`);
  }

  /**
   * Unregister a panel by ID, with the handlers its initialize registered.
   */
  public unregisterPanel(id: string): boolean {
    const panel = this.panels.get(id);
    if (!panel || !mayChangePanel(id, 'unregistered')) return false;
    dropPanelHandlers(this.client, panel);
    return this.panels.delete(id);
  }

  /**
   * Get a panel by ID
   */
  public getPanel(id: string): PanelOptions | undefined {
    return this.panels.get(id);
  }

  /**
   * Get list of panels for admin panel
   */
  public getAdminPanelList(guildId?: string | null): PanelListItem[] {
    return getAdminPanelList(this.panels, this.config, guildId);
  }

  /**
   * Generate admin panel UI
   */
  public generateAdminPanel(
    page: number = 0,
    category?: string,
    guildId?: string | null,
    scope?: 'system' | 'guild',
    viewerId?: string,
    menuPage: number = 0
  ): PanelResponse {
    return generateAdminPanel(this.panels, this.config, page, category, guildId, scope, viewerId, menuPage);
  }

  /**
   * Handle panel interaction (initial panel execution)
   */
  public async handlePanelInteraction(context: PanelContext): Promise<PanelResponse> {
    const panel = this.getPanel(context.panelId);

    if (!panel) {
      return createPanelError(
        'Panel Not Found',
        `The panel '${context.panelId}' could not be found.`
      );
    }

    // Check premium tier access for module panels
    if (context.guildId && panel.panelScope !== 'system') {
      const moduleName = extractModuleNameFromPanel(panel);
      if (moduleName) {
        try {
          const pm = getPremiumManager();
          const tierOverrides = pm.getTierOverrides(context.guildId, moduleName);
          const upgrade = buildUpgradeButtons(context.guildId);
          if (tierOverrides._moduleEnabled === false) {
            return createPanelError('Tier Restricted', pm.getMessages().panelBlocked, undefined, upgrade);
          }

          // Manifest-driven tier gate
          try {
            const registry = getModuleRegistry();
            const mod = registry.getModule(moduleName);
            const tr = mod?.manifest?.tierRequirement;
            if (tr && typeof tr.minPriority === 'number' && !pm.hasFeatureAccess(context.guildId, tr.minPriority)) {
              return createPanelError('Tier Restricted', pm.getMessages().panelBlocked, undefined, upgrade);
            }
          } catch { /* module registry unavailable */ }
        } catch { /* premium manager not available; allow panel */ }
      }
    }

    const userRefusal = userGateRefusal(panel, context);
    if (userRefusal) return userRefusal;

    if (!checkPanelPermissions(panel, context)) {
      return createPanelError(
        'Access Denied',
        'You do not have permission to access this panel.'
      );
    }

    if (shouldShowPersistentWarning(panel, context)) {
      return createPersistentPanelWarning(panel, context);
    }

    try {
      let response = await runAsModule(extractModuleNameFromPanel(panel), () => panel.callback(context));

      if (shouldBePersistent(panel, context) && context.interaction && !response.onlyPresser) {
        await createPersistentPanel(context, panel, response);
      }

      return injectReturnButtonIfNeeded(response, context);
    } catch (error) {
      console.error(`[PanelManager] Error in panel ${context.panelId}:`, error);
      return createPanelError(
        'Panel Error',
        'An error occurred while loading the panel.',
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  /**
   * Handle button interaction within a panel
   * Returns null if the handler handled the interaction directly
   */
  public async handleButtonInteraction(context: PanelContext, buttonId: string): Promise<PanelResponse | null> {
    const panel = this.getPanel(context.panelId);

    if (!panel?.handleButton) {
      return createPanelError(
        'Button Not Supported',
        'This panel does not support button interactions.'
      );
    }

    const userRefusal = userGateRefusal(panel, context);
    if (userRefusal) return userRefusal;

    if (!checkPanelPermissions(panel, context)) {
      return accessDenied();
    }

    try {
      const response = await runAsModule(extractModuleNameFromPanel(panel), () =>
        panel.persistent && context.accessMethod !== 'web_ui'
          ? handlePersistentPanelButton(context, panel, buttonId)
          : panel.handleButton!(context, buttonId)
      );

      // null means the handler handled the interaction directly (e.g., file download/upload)
      if (!response) {
        return null;
      }

      return injectReturnButtonIfNeeded(response, context);
    } catch (error) {
      console.error(`[PanelManager] Error in panel button ${panelSite(panel, context.panelId, buttonId)}:`, error);
      return createPanelError(
        'Button Error',
        'An error occurred while processing the button interaction.',
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  /**
   * Handle dropdown interaction within a panel
   * The types let only a button handler return null, so that module code which calls a menu or pop-up handler can use
   * its result as it is; at run time a null from any of the three passes through without an error.
   */
  public async handleDropdownInteraction(context: PanelContext, values: string[], dropdownId?: string): Promise<PanelResponse> {
    const panel = this.getPanel(context.panelId);

    if (!panel?.handleDropdown) {
      return createPanelError(
        'Dropdown Not Supported',
        'This panel does not support dropdown interactions.'
      );
    }

    const userRefusal = userGateRefusal(panel, context);
    if (userRefusal) return userRefusal;

    if (!checkPanelPermissions(panel, context)) {
      return accessDenied();
    }

    try {
      const response = await runAsModule(extractModuleNameFromPanel(panel), () => panel.handleDropdown!(context, values, dropdownId));

      return injectReturnButtonIfNeeded(response, context);
    } catch (error) {
      console.error(`[PanelManager] Error in panel dropdown ${context.panelId}:`, error);
      return createPanelError(
        'Dropdown Error',
        'An error occurred while processing the dropdown interaction.',
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  /**
   * Handle modal interaction within a panel
   * Returns null if the handler handled the interaction directly
   */
  public async handleModalInteraction(context: PanelContext, modalId: string): Promise<PanelResponse | null> {
    const panel = this.getPanel(context.panelId);

    if (!panel?.handleModal) {
      return createPanelError(
        'Modal Not Supported',
        'This panel does not support modal interactions.'
      );
    }

    const userRefusal = userGateRefusal(panel, context);
    if (userRefusal) return userRefusal;

    if (!checkPanelPermissions(panel, context)) {
      return accessDenied();
    }

    try {
      const response = await runAsModule(extractModuleNameFromPanel(panel), () =>
        panel.persistent && context.accessMethod !== 'web_ui'
          ? handlePersistentPanelModal(context, panel, modalId)
          : panel.handleModal!(context, modalId)
      );

      // null means the handler handled the interaction directly (e.g., file download/upload)
      if (!response) {
        return null;
      }

      return injectReturnButtonIfNeeded(response, context);
    } catch (error) {
      console.error(`[PanelManager] Error in panel modal ${panelSite(panel, context.panelId, modalId)}:`, error);
      return createPanelError(
        'Modal Error',
        'An error occurred while processing the modal submission.',
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  /**
   * Get manager configuration
   */
  public getConfig(): PanelManagerConfig {
    return { ...this.config };
  }

  /**
   * Get Discord client instance
   */
  public getClient(): Client {
    return this.client;
  }

  /**
   * Create a context for direct command access
   */
  public createDirectCommandContext(panelId: string, interaction: any, client: Client): PanelContext {
    return {
      client,
      interaction,
      panelId,
      userId: interaction.user.id,
      guildId: interaction.guildId || null,
      accessMethod: 'direct_command'
    };
  }

  /**
   * Create return button utility (exposed for external use)
   */
  public createReturnButton(context: PanelContext) {
    return createReturnButton(context);
  }

  /**
   * Web-UI Methods - Delegated to PanelWebUIAdapter
   */

  private asPanelModule<T>(panelId: string, run: () => T): T {
    const panel = this.panels.get(panelId);
    return runAsModule(panel && extractModuleNameFromPanel(panel), run);
  }

  public getWebUIPanelList(): PanelListItem[] {
    return this.webUIAdapter.getWebUIPanelList();
  }

  public async executePanelForWebUI(
    panelId: string,
    userId: string,
    guildId?: string | null,
    navigationStack?: string[],
    channelId?: string | null
  ): Promise<WebUIResponse<SerializedPanelResponse>> {
    return await this.asPanelModule(panelId, () => this.webUIAdapter.executePanelForWebUI(panelId, userId, guildId, navigationStack, channelId));
  }

  public async handleWebUIButton(
    panelId: string,
    buttonId: string,
    userId: string,
    guildId?: string | null,
    navigationStack?: string[],
    channelId?: string | null
  ): Promise<WebUIResponse<SerializedPanelResponse>> {
    return await this.asPanelModule(panelId, () => this.webUIAdapter.handleWebUIButton(panelId, buttonId, userId, guildId, navigationStack, channelId));
  }

  public async handleWebUIDropdown(
    panelId: string,
    values: string[],
    userId: string,
    guildId?: string | null,
    dropdownId?: string,
    navigationStack?: string[],
    channelId?: string | null
  ): Promise<WebUIResponse<SerializedPanelResponse>> {
    return await this.asPanelModule(panelId, () => this.webUIAdapter.handleWebUIDropdown(panelId, values, userId, guildId, dropdownId, navigationStack, channelId));
  }

  public async handleWebUIModal(
    panelId: string,
    modalId: string,
    fields: Record<string, string>,
    userId: string,
    guildId?: string | null,
    navigationStack?: string[],
    channelId?: string | null
  ): Promise<WebUIResponse<SerializedPanelResponse>> {
    return await this.asPanelModule(panelId, () => this.webUIAdapter.handleWebUIModal(panelId, modalId, fields, userId, guildId, navigationStack, channelId));
  }
}

let panelManagerInstance: PanelManager | null = null;

export function getPanelManager(client?: Client): PanelManager {
  if (!panelManagerInstance && client) {
    panelManagerInstance = new PanelManager(client);
  }
  return panelManagerInstance!;
}
