import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionFlagsBits,
  GatewayIntentBits,
  ContainerBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  Client,
} from 'discord.js';
import { PanelOptions, PanelContext, PanelResponse, PersistentPanelInstance } from '../../types/panelTypes';
import {
  requestSystemUpdate,
  getBotUpdateStatus,
  checkForAllBotUpdates,
  triggerModuleUpdate,
  triggerAllModuleUpdates,
  describeUpdateTrigger,
  setUpdateListener,
  refreshLastUpdate,
  CombinedUpdateCheckResult
} from '../utils/botManagerAPI';
import { handlerName } from '../utils/panel/panelCustomIds';
import { updatePanelDynamic } from '../utils/panel/persistentPanelResponse';
import { updatePersistentPanelState, removePersistentPanel, getAllPersistentPanels } from '../utils/panel/persistentPanelStorage';
import { stoppedServing } from '../utils/servingGate';
import { DISCORD_EPHEMERAL_FLAG } from '../../constants';
import { createV2Response, V2Colors } from '../utils/panel/v2';
import { reloadModule, reloadModules } from '../utils/moduleReloader';
import { describeBulkModuleUpdate, getUpdaterType } from '../../../updater';
import { discordTimestamp } from '../utils/discordTimestamp';

// Store panel owners for security
const panelOwners = new Map<string, string>(); // messageId -> userId

let lastCheckResult: CombinedUpdateCheckResult | null = null;

/** What the last press answered: the module step of Update Everything, and an update that did not start. */
let notices: { modules?: string; start?: string } = {};
let panelClient: Client | null = null;
const webViews = new Map<string, PanelContext>();

/** An answer to a press is shown after the press's own view, which Discord may still be applying. */
const PRESS_VIEW_MS = 3_000;

let drawing: Promise<unknown> = Promise.resolve();

/** Draws one Update panel. Draws run one after the other and each view is built at its turn, so the last one is current. */
export function drawUpdatePanel(context: PanelContext, build: () => PanelResponse, messageId?: string): Promise<boolean> {
  const drawn = drawing.then(() => updatePanelDynamic(context, 'update_manager', build(), undefined, messageId));
  drawing = drawn.catch(() => undefined);
  return drawn;
}

export function storedPanelContext(client: Client, instance: PersistentPanelInstance, guildId?: string): PanelContext {
  return {
    client,
    interaction: null,
    panelId: 'update_manager',
    userId: instance.userId || '',
    guildId: guildId || '',
    accessMethod: instance.accessMethod || 'direct_command',
    navigationStack: [],
    returnTo: instance.returnTo,
  };
}

/** Draws every stored Update panel and every open web view again, and the pressed panel when it is neither. */
async function redrawUpdatePanels(pressed?: PanelContext): Promise<void> {
  const pressedId: string | undefined = (pressed?.interaction as any)?.message?.id;
  let pressedDrawn = false;
  const draw = async (context: PanelContext, messageId?: string) => {
    try {
      await drawUpdatePanel(context, () => buildPanelView(context, 'main'), messageId);
    } catch (error) {
      console.error('[UpdateManagerPanel] An Update panel could not be drawn again:', error);
    }
  };

  const client = panelClient;
  for (const guildId of client ? [undefined, ...(client.guilds?.cache?.keys() ?? [])] : []) {
    if (stoppedServing()) break;
    let stored: PersistentPanelInstance[] = [];
    try {
      stored = await getAllPersistentPanels('update_manager', guildId);
    } catch (error) {
      console.error('[UpdateManagerPanel] The stored Update panels of a server could not be read:', error);
    }
    for (const instance of stored) {
      if (instance.messageId === pressedId) pressedDrawn = true;
      await draw(storedPanelContext(client!, instance, guildId), instance.messageId);
    }
  }
  for (const context of [...webViews.values()]) await draw(context);
  if (pressed && !pressedDrawn && pressed.accessMethod !== 'web_ui') await draw(pressed);
}

setUpdateListener(ended => {
  if (ended) notices.start = undefined;
  void redrawUpdatePanels();
});

const updateManagerPanel: PanelOptions = {
  id: 'update_manager',
  name: 'Bot Update Manager',
  description: 'Check for updates and manage bot update process',
  category: 'System',
  panelScope: 'system',
  devOnly: true,

  persistent: true,
  unique: true, // Only ONE instance can be active at once - old panels are deactivated
  persistentWarningMessage: 'Panel will be visible to everyone.',

  showInAdminPanel: true,
  adminPanelOrder: 1,
  adminPanelIcon: '🔄',

  requiredPermissions: [PermissionFlagsBits.Administrator],
  requiredIntents: [GatewayIntentBits.Guilds],

  initialize: (client) => { panelClient = client; },

  callback: async (context: PanelContext): Promise<PanelResponse> => {
    // The web UI never calls onPersistentCreated, so it checks here
    if (context.accessMethod === 'web_ui') {
      return buildPanelView(context, 'main', (await checkForAllBotUpdates()) || {
        success: false,
        lastChecked: new Date().toISOString(),
        baseCode: { checked: false, hasUpdates: false, error: 'Failed to check for updates' },
        modules: { checked: false, hasUpdates: false, totalInstalled: 0, updatesAvailable: 0, updates: [], errors: [] },
        summary: { totalUpdatesAvailable: 0, hasAnyUpdates: false }
      });
    }
    return buildPanelView(context, 'checking');
  },

  // Called after persistent panel is created and stored
  onPersistentCreated: (client, guildId: string, messageId: string, channelId: string) => {
    // Store panel owner for security checks
    panelOwners.set(messageId, ''); // Will be set on first interaction

    // Trigger async combined update check
    setImmediate(async () => {
      try {
        const combinedCheck = await checkForAllBotUpdates();

        // Create context for updating the panel
        const updateContext: PanelContext = {
          client,
          interaction: null,
          panelId: 'update_manager',
          userId: '',
          guildId,
          accessMethod: 'direct_command',
          navigationStack: []
        };

        const view = () => buildPanelView(updateContext, 'main', combinedCheck || {
          success: false,
          lastChecked: new Date().toISOString(),
          baseCode: { checked: false, hasUpdates: false, error: 'Failed to check for updates' },
          modules: { checked: false, hasUpdates: false, totalInstalled: 0, updatesAvailable: 0, updates: [], errors: [] },
          summary: { totalUpdatesAvailable: 0, hasAnyUpdates: false }
        });

        // Update the panel message with results
        const shown = await drawUpdatePanel(updateContext, view, messageId);

        if (shown && combinedCheck) {
          await updatePersistentPanelState('update_manager', 'checked', messageId, guildId, undefined, {
            lastCheckResult: combinedCheck
          });
        }
      } catch (error) {
        console.error('[UpdateManagerPanel] Auto-check error:', error);
      }
    });
  },

  handlerNames: ['update_system', 'update_modules', 'update_everything', 'update_module', 'check_updates', 'back_to_main'],

  handleButton: async (context: PanelContext, buttonId: string): Promise<PanelResponse> => {
    console.log(`[UpdateManagerPanel] Button ${handlerName(buttonId, updateManagerPanel.handlerNames)} pressed`);

    // Security check: Only panel owner can interact
    if (context.interaction && 'message' in context.interaction && context.interaction.message) {
      const messageId = context.interaction.message.id;
      const ownerId = panelOwners.get(messageId);

      if (ownerId && ownerId !== context.userId) {
        const errorContainer = new ContainerBuilder()
          .setAccentColor(V2Colors.danger)
          .addTextDisplayComponents(
            new TextDisplayBuilder().setContent('Only the user who opened this panel can interact with it.')
          );
        return createV2Response([errorContainer], true);
      }

      // Store owner if not set (for recovery after bot restart)
      if (!ownerId) {
        panelOwners.set(messageId, context.userId);
      }
    }

    if (buttonId.startsWith('update_') || buttonId === 'check_updates') notices = {};

    switch (buttonId) {
      case 'update_system':
        return await handleSystemUpdate(context);
      case 'update_modules':
        return await handleUpdateAllModules(context);
      case 'update_everything':
        return await handleUpdateEverything(context);
      case 'check_updates':
        return await handleCheckUpdates(context);
      case 'information':
        return buildInformationView(context);
      case 'close':
        return await handleClosePanel(context);
      case 'back_to_main':
        return buildPanelView(context, 'main');
      default:
        // Handle dynamic module update buttons (update_module_{name})
        if (buttonId.startsWith('update_module_')) {
          const moduleName = buttonId.replace('update_module_', '');
          return await handleUpdateSingleModule(context, moduleName);
        }
        return buildPanelView(context, 'main');
    }
  },
};

// ─── Helper Functions ───

/**
 * Get status display with emoji indicator
 */
function getStatusDisplay(status: any, isChecking: boolean = false, isUpdating: boolean = false, combinedCheck?: CombinedUpdateCheckResult | null): string {
  if (isUpdating) return '🟡 Updating...';
  if (isChecking) return '🟡 Checking...';
  if (status.inProgress) return `🟡 ${status.phaseText || 'Update in progress'}`;

  if (combinedCheck) {
    if (combinedCheck.summary.hasAnyUpdates) {
      const total = combinedCheck.summary.totalUpdatesAvailable;
      const suffix = combinedCheck.success ? '' : ' (check incomplete)';
      return `🟠 ${total} Update${total > 1 ? 's' : ''} Available${suffix}`;
    }
    if (!combinedCheck.success) return '🔴 Could not check';
    return '🟢 Up to Date';
  }

  return '⚪ Not checked yet';
}

/**
 * Truncate module name for button labels (Discord 80 char limit)
 */
function truncateModuleName(name: string, maxLength: number = 12): string {
  if (name.length <= maxLength) return name;
  return name.substring(0, maxLength - 1) + '…';
}

/**
 * Get accent color based on status string
 */
function getAccentColor(statusDisplay: string): number {
  if (statusDisplay.startsWith('🔴')) return V2Colors.danger;
  if (statusDisplay.startsWith('🟡')) return 0xF1C40F;
  if (statusDisplay.startsWith('🟠')) return 0xE67E22;
  if (statusDisplay.startsWith('🟢') && statusDisplay.includes('Up to Date')) return V2Colors.success;
  return V2Colors.primary;
}

/** Discord refuses a message whose text displays hold more than 4000 characters together. */
const MESSAGE_TEXT_LIMIT = 4000;
const NOTICE_LIMIT = 1000;

function cut(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 3).replace(/\p{Surrogate}$/u, '')}...`;
}

/** A text from the manager in a code block, so Discord shows its characters as they are. */
function verbatim(text: string): string {
  return `\`\`\`\n${cut(text.replace(/```/g, '`\u200b`\u200b`'), NOTICE_LIMIT)}\n\`\`\``;
}

// ─── Button Builders ───

/**
 * Build action buttons:
 * Row 1: Update System | Update Modules | Update Everything
 * Row 2: Individual module buttons (if updates available)
 * Row 3: Check Updates | Information | Close
 */
function buildButtons(disabled: boolean = false, combinedCheck?: CombinedUpdateCheckResult | null): ActionRowBuilder<ButtonBuilder>[] {
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];

  const hasSystemUpdate = combinedCheck?.baseCode.hasUpdates === true;
  const hasModuleUpdates = (combinedCheck?.modules.updatesAvailable || 0) > 0;

  // Row 1: Update System / Update Modules / Update Everything
  const row1 = new ActionRowBuilder<ButtonBuilder>()
    .addComponents(
      new ButtonBuilder()
        .setCustomId('panel_update_manager_btn_update_system')
        .setLabel('⬆️ Update System')
        .setStyle(ButtonStyle.Primary)
        .setDisabled(disabled || !hasSystemUpdate),
      new ButtonBuilder()
        .setCustomId('panel_update_manager_btn_update_modules')
        .setLabel('📦 Update Modules')
        .setStyle(ButtonStyle.Success)
        .setDisabled(disabled || !hasModuleUpdates),
      new ButtonBuilder()
        .setCustomId('panel_update_manager_btn_update_everything')
        .setLabel('🔄 Update Everything')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(disabled || !(hasSystemUpdate && hasModuleUpdates))
    );
  rows.push(row1);

  // Row 2: Individual module update buttons (if module updates exist)
  if (hasModuleUpdates && combinedCheck) {
    const moduleRow = new ActionRowBuilder<ButtonBuilder>();
    const modulesWithUpdates = combinedCheck.modules.updates.filter(u => u.hasUpdate).slice(0, 5);
    for (const mod of modulesWithUpdates) {
      moduleRow.addComponents(
        new ButtonBuilder()
          .setCustomId(`panel_update_manager_btn_update_module_${mod.moduleName}`)
          .setLabel(`📦 ${truncateModuleName(mod.moduleName)}`)
          .setStyle(ButtonStyle.Primary)
          .setDisabled(disabled)
      );
    }
    rows.push(moduleRow);
  }

  // Row 3: Check / Info / Close
  const row3 = new ActionRowBuilder<ButtonBuilder>()
    .addComponents(
      new ButtonBuilder()
        .setCustomId('panel_update_manager_btn_check_updates')
        .setLabel('🔍 Check Updates')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId('panel_update_manager_btn_information')
        .setLabel('ℹ️ Information')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId('panel_update_manager_btn_close')
        .setLabel('❌ Close')
        .setStyle(ButtonStyle.Danger)
    );
  rows.push(row3);

  return rows;
}

// ─── Panel Views ───

/**
 * Build main panel view
 */
export function buildPanelView(
  context: PanelContext,
  view: 'main' | 'checking' | 'updating_system' | 'updating_modules',
  combinedCheck?: CombinedUpdateCheckResult | null,
  stored: string[] = [],
  restartFollows = false
): PanelResponse {
  const status = getBotUpdateStatus();
  const managed = getUpdaterType() === 'managed';
  if (combinedCheck) {
    lastCheckResult = combinedCheck;
  } else if (view === 'main') {
    combinedCheck = lastCheckResult;
  }

  // Store panel owner
  if (context.interaction && 'message' in context.interaction && context.interaction.message) {
    panelOwners.set(context.interaction.message.id, context.userId);
  }

  if (context.client) panelClient = context.client;
  if (context.accessMethod === 'web_ui') webViews.set(context.guildId || '', { ...context, interaction: null });

  const isChecking = view === 'checking';
  const isUpdating = view === 'updating_system' || view === 'updating_modules';
  const statusDisplay = getStatusDisplay(status, isChecking, isUpdating, combinedCheck);
  const accentColor = getAccentColor(statusDisplay);

  const container = new ContainerBuilder()
    .setAccentColor(accentColor);

  // Title
  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent('## Bot Update Manager')
  );

  container.addSeparatorComponents(
    new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small)
  );

  // Status line
  const lastChecked = combinedCheck?.lastChecked ? (discordTimestamp(combinedCheck.lastChecked) || 'Unknown') : 'Not checked since the bot started';
  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      `**Status:** ${statusDisplay}\n` +
      `**Last Check:** ${lastChecked}`
    )
  );

  container.addSeparatorComponents(
    new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small)
  );

  if (status.lastUpdate) {
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(`**Last Update:**\n${verbatim(status.lastUpdate)}`)
    );
  }
  if (notices.start) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(verbatim(notices.start)));
  }
  if (notices.modules) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(cut(notices.modules, NOTICE_LIMIT)));
  }

  // Details section
  let detailsContent = '';

  if (isChecking) {
    detailsContent = 'Connecting to update server...\nChecking base code updates...\nChecking module updates...';
  } else if (view === 'updating_system') {
    detailsContent = managed
      ? 'Requesting system update from Bot Manager...'
      : 'This bot is self-hosted: the system update is applied by hand.';
  } else if (view === 'updating_modules') {
    detailsContent = stored.length > 0
      ? `Updating ${stored.length} modules: ${cut(stored.join(', '), NOTICE_LIMIT)}. Their new files are stored. They wait for one compile together, then each is loaded in turn.${restartFollows ? '' : ' No restart required.'}`
      : 'Updating modules via hot-reload...\nNo restart required.';
  } else if (combinedCheck) {
    detailsContent = '=== System (Base Code) ===\n';
    if (!combinedCheck.baseCode.checked) {
      detailsContent += `Could not check: ${combinedCheck.baseCode.error || 'no reason given'}\n`;
    } else if (combinedCheck.baseCode.hasUpdates) {
      detailsContent += combinedCheck.baseCode.commitsBehind
        ? `Update available (${combinedCheck.baseCode.commitsBehind} commits behind)\n`
        : 'Update available\n';
      detailsContent += managed ? 'Requires restart\n' : 'Apply it by hand: press Update System for the steps\n';
    } else {
      detailsContent += 'Up to date\n';
    }

    detailsContent += '\n=== Modules ===\n';
    detailsContent += `Installed: ${combinedCheck.modules.totalInstalled}\n`;
    const moduleErrors = combinedCheck.modules.errors;
    if (!combinedCheck.modules.checked && moduleErrors.length === 0) {
      detailsContent += 'Could not check modules\n';
    }
    for (const err of moduleErrors) {
      detailsContent += err.moduleName === '*'
        ? `Could not check modules: ${err.error}\n`
        : `Could not check ${err.moduleName}: ${err.error}\n`;
    }

    if (combinedCheck.modules.updatesAvailable > 0) {
      detailsContent += `Updates available: ${combinedCheck.modules.updatesAvailable}\n`;
      const modulesWithUpdates = combinedCheck.modules.updates.filter(u => u.hasUpdate);
      for (const mod of modulesWithUpdates) {
        detailsContent += `  • ${mod.moduleName}: ${mod.change ?? `${mod.installedVersion} → ${mod.availableVersion}`}\n`;
      }
      detailsContent += 'Hot-reload (no restart needed)\n';
    } else if (combinedCheck.modules.checked && combinedCheck.modules.totalInstalled === 0) {
      detailsContent += 'No modules installed\n';
    } else if (combinedCheck.modules.checked && moduleErrors.length === 0) {
      detailsContent += 'All modules up to date\n';
    }

    detailsContent += '\nCustom modules (modulesDev/) are never affected.';
  } else if (view === 'main') {
    detailsContent = 'Not checked yet. Click "Check Updates" to scan.';
  }

  const textSoFar = container.components.reduce((sum, c) => sum + (c instanceof TextDisplayBuilder ? c.data.content?.length ?? 0 : 0), 0);
  const details = (text: string) => `**Details:**\n\`\`\`\n${text}\n\`\`\``;
  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(details(cut(
      detailsContent || 'No details available. Click "Check Updates" to scan.',
      MESSAGE_TEXT_LIMIT - textSoFar - details('').length
    )))
  );

  container.addSeparatorComponents(
    new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small)
  );

  // Update buttons disabled during checking/updating
  const buttonsDisabled = isChecking || isUpdating || status.inProgress;
  const buttonRows = buildButtons(buttonsDisabled, combinedCheck);
  for (const row of buttonRows) {
    container.addActionRowComponents(row);
  }

  return createV2Response([container]);
}

/**
 * Build information view
 */
function buildInformationView(context: PanelContext): PanelResponse {
  const container = new ContainerBuilder()
    .setAccentColor(V2Colors.info);

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent('## Bot Update Manager\n**Update Types**')
  );

  container.addSeparatorComponents(
    new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small)
  );

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      '## ⬆️ Update System\n' +
      'Updates the bot\'s base code (core framework, internal events/commands)\n' +
      '• Pulls latest source from the repository\n' +
      '• Rebuilds and restarts the container\n' +
      '• All modules and custom modules are preserved\n' +
      '• **Requires restart**'
    )
  );

  container.addSeparatorComponents(
    new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(false)
  );

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      '## 📦 Update Modules\n' +
      'Updates AppStore modules to their latest versions\n' +
      '• Downloads and applies module changes\n' +
      '• Hot-reloads modules at runtime\n' +
      '• **No restart needed**, bot stays online\n' +
      '• Custom modules (modulesDev/) are never affected'
    )
  );

  container.addSeparatorComponents(
    new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(false)
  );

  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      '## 🔄 Update Everything\n' +
      'Updates both system and modules in one step\n' +
      '• System update runs first (restart)\n' +
      '• Modules are synced on boot\n' +
      '• Only available when both have updates'
    )
  );

  container.addSeparatorComponents(
    new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small)
  );

  container.addActionRowComponents(
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId('panel_update_manager_btn_back_to_main')
        .setLabel('Back')
        .setStyle(ButtonStyle.Secondary)
    )
  );

  return createV2Response([container]);
}

// ─── Button Handlers ───

/** Stamps the stored panel's state only while it is still the message the button was pressed on. */
async function stampPanelState(context: PanelContext, state: string, data?: any): Promise<void> {
  const messageId: string | undefined = (context.interaction as any)?.message?.id;
  if (!messageId) return;
  await updatePersistentPanelState('update_manager', state, messageId, context.guildId || undefined, undefined, data);
}

/**
 * Handle check updates button
 */
async function handleCheckUpdates(context: PanelContext): Promise<PanelResponse> {
  const checkingResponse = buildPanelView(context, 'checking');

  setImmediate(async () => {
    try {
      const [combinedCheck] = await Promise.all([checkForAllBotUpdates(), refreshLastUpdate()]);
      const view = () => buildPanelView(context, 'main', combinedCheck || {
        success: false,
        lastChecked: new Date().toISOString(),
        baseCode: { checked: false, hasUpdates: false, error: 'Failed to check for updates' },
        modules: { checked: false, hasUpdates: false, totalInstalled: 0, updatesAvailable: 0, updates: [], errors: [] },
        summary: { totalUpdatesAvailable: 0, hasAnyUpdates: false }
      });

      const shown = await drawUpdatePanel(context, view);

      if (shown && combinedCheck) {
        await stampPanelState(context, 'checked', {
          lastCheckResult: combinedCheck
        });
      }
    } catch (error) {
      console.error('[UpdateManagerPanel] Error checking updates:', error);
      await drawUpdatePanel(context, () => buildPanelView(context, 'main', {
        success: false,
        lastChecked: new Date().toISOString(),
        baseCode: { checked: false, hasUpdates: false, error: 'An error occurred' },
        modules: { checked: false, hasUpdates: false, totalInstalled: 0, updatesAvailable: 0, updates: [], errors: [] },
        summary: { totalUpdatesAvailable: 0, hasAnyUpdates: false }
      }));
    }
  });

  return checkingResponse;
}

/**
 * Asks Bot Manager for the system update and shows the answer. The updater follows an update that started or may have.
 * `storedOnly`: modules whose new files wait for the restart that the system update brings.
 */
async function requestAndShow(context: PanelContext, pressedAt: number, storedOnly: string[] = []): Promise<void> {
  let state = 'update_error';
  try {
    const result = await requestSystemUpdate();
    if (!result.success) notices.start = describeUpdateTrigger(result);
    if (result.success) state = 'update_triggered';
    else if (result.outcome === 'unknown') state = 'update_unconfirmed';
  } catch (error) {
    console.error('[UpdateManagerPanel] Error during system update:', error);
    notices.start = `Can't confirm whether the update started: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (state !== 'update_triggered' && storedOnly.length > 0) addNotices([`The new files of ${storedOnly.join(', ')} are stored; the bot loads them at its next restart.`]);
  await stampPanelState(context, state);
  const wait = pressedAt + PRESS_VIEW_MS - Date.now();
  if (state !== 'update_triggered' && wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
  await redrawUpdatePanels(context);
}

/**
 * Handle system update button
 */
async function handleSystemUpdate(context: PanelContext): Promise<PanelResponse> {
  const pressedAt = Date.now();
  await stampPanelState(context, 'updating');
  const updatingResponse = buildPanelView(context, 'updating_system');

  setImmediate(() => {
    requestAndShow(context, pressedAt).catch(error => console.error('[UpdateManagerPanel] Error during system update:', error));
  });

  return updatingResponse;
}

/** A throw can come after some of the modules were loaded. */
function reloadThrew(modules: string[], error: unknown): null {
  const text = `Can't confirm whether the new files of ${modules.join(', ')} were loaded: ${error instanceof Error ? error.message : String(error)}`;
  console.error(`[UpdateManagerPanel] ${text}`);
  addNotices([text]);
  return null;
}

/** Shows which modules wait for one compile together, once their files are stored. */
function showStored(context: PanelContext, modules: string[], restartFollows = false): void {
  drawUpdatePanel(context, () => buildPanelView(context, 'updating_modules', undefined, modules, restartFollows))
    .catch(error => console.error('[UpdateManagerPanel] The names of the stored modules could not be shown:', error));
}

/** The answers of the updates that this press applied, for each that did not just load. */
const answersOf = (updated: Array<{ applied?: { text: string | null } }>): string[] => updated.flatMap(u => (u.applied?.text ? [u.applied.text] : []));

/** A failure as the panel says it; a cause that names the module itself stands alone. */
const failureText = (what: string, moduleName: string, error: string): string => (error.startsWith(`${moduleName} `) ? error : `${what} ${moduleName}: ${error}`);
const notUpdatedText = ({ moduleName, error, unconfirmed }: { moduleName: string; error: string; unconfirmed?: true }): string =>
  unconfirmed ? error : moduleName === '*' ? `Failed to update the modules: ${error}` : failureText('Failed to update', moduleName, error);

function addNotices(texts: string[]): void {
  if (texts.length > 0) notices.modules = [...(notices.modules ? [notices.modules] : []), ...texts].join('\n');
}

/**
 * Handle update all modules button: download files + hot-reload
 */
async function handleUpdateAllModules(context: PanelContext): Promise<PanelResponse> {
  const updatingResponse = buildPanelView(context, 'updating_modules');

  setImmediate(async () => {
    try {
      // Step 1: Download module updates via AppStoreManager
      const result = await triggerAllModuleUpdates(modules => showStored(context, modules));

      // On a Postgres bot updateAllModules applied each update (NB6 decision 44): its answer, and no second reload
      const applied = result.updated.filter(u => u.applied);
      const answers = answersOf(applied);
      for (const text of answers) console.warn(`[UpdateManagerPanel] ${text}`);
      const notUpdated = result.failed.map(notUpdatedText);
      for (const text of notUpdated) console.error(`[UpdateManagerPanel] ${text}`);
      addNotices([...answers, ...notUpdated]);
      const loaded = applied.filter(u => u.applied!.outcome === 'applied').length;
      if (loaded > 0) console.log(`[UpdateManagerPanel] Hot-reloaded ${loaded} module(s)`);

      const toReload = result.updated.filter(u => !u.applied);
      if (toReload.length > 0) {
        console.log(`[UpdateManagerPanel] Downloaded ${toReload.length} module update(s), hot-reloading...`);

        // Step 2: Hot-reload the updated modules
        const updatedNames = toReload.map(u => u.moduleName);
        if (updatedNames.length > 0 && context.client) {
          const reloadResult = await reloadModules(context.client, updatedNames).catch(error => reloadThrew(updatedNames, error));
          if (reloadResult?.success) {
            const unconfirmed = new Set(toReload.filter(u => u.listUnconfirmed).map(u => u.moduleName));
            const confirmed = reloadResult.reloaded.filter(name => !unconfirmed.has(name)).length;
            if (confirmed > 0) console.log(`[UpdateManagerPanel] Hot-reloaded ${confirmed} module(s)`);
          } else if (reloadResult) {
            console.error(`[UpdateManagerPanel] Hot-reload partial: ${reloadResult.reloaded.length} OK, ${reloadResult.failed.length} failed`);
            addNotices(reloadResult.failed.map(f => failureText('Hot-reload failed for', f.moduleName, f.error)));
          }
        }
        for (const u of toReload) {
          if (!u.listUnconfirmed) continue;
          console.warn(`[UpdateManagerPanel] ${u.listUnconfirmed}`);
          addNotices([u.listUnconfirmed]);
        }
      }

      // Re-check for updates after updating
      const newCheck = await checkForAllBotUpdates();
      const shown = await drawUpdatePanel(context, () => buildPanelView(context, 'main', newCheck));

      if (shown && newCheck) {
        await stampPanelState(context, 'modules_updated', {
          lastCheckResult: newCheck,
          lastModuleUpdate: { updated: result.updated, failed: result.failed, skipped: result.skipped, checkErrors: result.checkErrors }
        });
      }
    } catch (error) {
      console.error('[UpdateManagerPanel] Error updating modules:', error);
      const newCheck = await checkForAllBotUpdates();
      await drawUpdatePanel(context, () => buildPanelView(context, 'main', newCheck));
    }
  });

  return updatingResponse;
}

/**
 * Handle update everything: system update first (modules sync on boot via "Update on Reboot")
 */
async function handleUpdateEverything(context: PanelContext): Promise<PanelResponse> {
  const pressedAt = Date.now();
  await stampPanelState(context, 'updating');
  const updatingResponse = buildPanelView(context, 'updating_system');

  setImmediate(async () => {
    let storedOnly: string[];
    try {
      const moduleResult = await triggerAllModuleUpdates(modules => showStored(context, modules, true));
      const listUnconfirmed = moduleResult.updated.some(u => u.listUnconfirmed);
      if (listUnconfirmed) {
        console.warn(`[UpdateManagerPanel] ${describeBulkModuleUpdate(moduleResult)}`);
      } else if (moduleResult.totalUpdated > 0) {
        console.log(`[UpdateManagerPanel] Updated ${moduleResult.totalUpdated} module(s) before system update`);
      }
      if (listUnconfirmed) notices.modules = describeBulkModuleUpdate(moduleResult);
      else {
        const count = moduleResult.totalUpdated > 0 ? [`${moduleResult.totalUpdated} module(s) updated.`] : [];
        const answers = answersOf(moduleResult.updated);
        const notUpdated = moduleResult.failed.map(notUpdatedText);
        for (const text of answers) console.warn(`[UpdateManagerPanel] ${text}`);
        for (const text of notUpdated) console.error(`[UpdateManagerPanel] ${text}`);
        addNotices([...count, ...answers, ...notUpdated]);
      }
      storedOnly = moduleResult.updated.filter(u => !u.applied).map(u => u.moduleName);
      lastCheckResult = await checkForAllBotUpdates();
    } catch (error) {
      console.error('[UpdateManagerPanel] Error during combined update:', error);
      notices.start = describeUpdateTrigger({ error: error instanceof Error ? error.message : String(error) });
      await stampPanelState(context, 'update_error');
      await redrawUpdatePanels(context);
      return;
    }
    requestAndShow(context, pressedAt, storedOnly).catch(error => console.error('[UpdateManagerPanel] Error during system update:', error));
  });

  return updatingResponse;
}

/**
 * Handle single module update button: download + hot-reload
 */
async function handleUpdateSingleModule(context: PanelContext, moduleName: string): Promise<PanelResponse> {
  const updatingResponse = buildPanelView(context, 'updating_modules');

  setImmediate(async () => {
    try {
      // Step 1: Download module update
      const result = await triggerModuleUpdate(moduleName);

      if (result.success && result.applied) {
        if (result.applied.text) {
          console.warn(`[UpdateManagerPanel] ${result.applied.text}`);
          addNotices([result.applied.text]);
        } else console.log(`[UpdateManagerPanel] Hot-reloaded ${moduleName}`);
      } else if (result.upToDate) {
        console.log(`[UpdateManagerPanel] ${moduleName} is already installed at version ${result.newVersion}, so nothing was updated`);
      } else if (result.success) {
        console.log(`[UpdateManagerPanel] Downloaded ${moduleName} update, hot-reloading...`);

        // Step 2: Hot-reload the module
        if (context.client) {
          const reloadResult = await reloadModule(context.client, moduleName).catch(error => reloadThrew([moduleName], error));
          if (reloadResult && !reloadResult.success) {
            console.error(`[UpdateManagerPanel] Hot-reload failed for ${moduleName}: ${reloadResult.error}`);
            addNotices([failureText('Hot-reload failed for', moduleName, reloadResult.error ?? 'no reason given')]);
          } else if (reloadResult && !result.listUnconfirmed) {
            console.log(`[UpdateManagerPanel] Hot-reloaded ${moduleName} (${reloadResult.duration}ms)`);
          }
        }
        if (result.listUnconfirmed) {
          console.warn(`[UpdateManagerPanel] ${result.listUnconfirmed}`);
          addNotices([result.listUnconfirmed]);
        }
      } else {
        if (result.unconfirmed) console.warn(`[UpdateManagerPanel] ${result.error}`);
        else console.error(`[UpdateManagerPanel] Failed to update ${moduleName}: ${result.error}`);
        addNotices([notUpdatedText({ moduleName, error: result.error ?? 'no reason given', unconfirmed: result.unconfirmed })]);
      }

      // Re-check for updates
      const newCheck = await checkForAllBotUpdates();
      const shown = await drawUpdatePanel(context, () => buildPanelView(context, 'main', newCheck));

      if (shown && newCheck) {
        await stampPanelState(context, 'module_updated', {
          lastCheckResult: newCheck,
          lastSingleModuleUpdate: result
        });
      }
    } catch (error) {
      console.error('[UpdateManagerPanel] Error updating module:', error);
      const newCheck = await checkForAllBotUpdates();
      await drawUpdatePanel(context, () => buildPanelView(context, 'main', newCheck));
    }
  });

  return updatingResponse;
}

/**
 * Handle close panel: deletes the persistent panel message
 */
async function handleClosePanel(context: PanelContext): Promise<PanelResponse> {
  if (context.interaction && 'message' in context.interaction && context.interaction.message) {
    try {
      await removePersistentPanel('update_manager', context.guildId || undefined, undefined, context.interaction.message.id);
      await context.interaction.message.delete();
      console.log('[UpdateManagerPanel] Panel closed and deleted');
    } catch (error) {
      console.error('[UpdateManagerPanel] Failed to delete panel:', error);
    }
  }

  return null as any;
}

export default updateManagerPanel;
