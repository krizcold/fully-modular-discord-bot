import { Client } from 'discord.js';
import { registerButtonHandler } from '@internal/events/interactionCreate/buttonHandler';
import { registerDropdownHandler } from '@internal/events/interactionCreate/dropdownHandler';
import { registerModalHandler } from '@internal/events/interactionCreate/modalSubmitHandler';
import { logLostAnswer } from '@internal/utils/lostAnswer';
import { ModuleContext } from '../../types/moduleTypes';
import { BUTTON_PREFIX, DRAFT_PREFIX, FORM_PREFIX, MENU_PREFIX } from './engine/limits';
import { installCommands } from './runtime/commands';
import { runBotStarted, runButton, runDraftButton, runForm, runMenu, runPlanned, runRound } from './runtime/dispatch';
import { setupPluginIpc, teardownPluginIpc } from './runtime/ipc';
import { intentsForLogin } from './runtime/intents';
import { invalidateCache, recordsSignature } from './runtime/store';
import { dropPanels, syncPanels } from './runtime/panels';
import { startClock, stopClock } from './runtime/timers';

/** Other processes of a sharded bot see plugin changes after the store cache; this picks up their commands and panels. */
const PANEL_SYNC_MS = 60_000;
let panelTimer: NodeJS.Timeout | null = null;
let installedFor: string | null = null;

function install(stage: string, client: Client): void {
  try {
    invalidateCache();
    installedFor = recordsSignature();
    const { installed, skipped } = installCommands();
    console.log(`[PluginRuntime] ${stage}: ${installed.length} plugin command(s) ready`);
    for (const line of skipped) console.error(`[PluginRuntime] Skipped: ${line}`);
    syncPanels(client);
  } catch (error) {
    installedFor = null;
    console.error(`[PluginRuntime] ${stage}: could not read plugins:`, error);
  }
}

/** The 60 second sync: installs the plugin commands again when the plugins or the published commands changed, else syncs panels. */
export function syncFromStore(client: Client): void {
  try {
    if (recordsSignature() !== installedFor) {
      install('Sync', client);
      return;
    }
    syncPanels(client);
  } catch (error) {
    console.error('[PluginRuntime] Panel sync failed:', error);
  }
}

export async function onLoad(context: ModuleContext): Promise<void> {
  setupPluginIpc(context.client);
  registerButtonHandler(context.client, BUTTON_PREFIX, (client: Client, interaction) => runButton(client, interaction), { timeoutMs: null });
  registerButtonHandler(context.client, DRAFT_PREFIX, (client: Client, interaction) => runDraftButton(client, interaction), { timeoutMs: null });
  registerDropdownHandler(context.client, MENU_PREFIX, async (client: Client, interaction) => {
    if (interaction.isStringSelectMenu()) await runMenu(client, interaction);
    else await interaction.deferUpdate().catch(error => logLostAnswer(interaction, error));
  }, null);
  registerModalHandler(context.client, FORM_PREFIX, (client: Client, interaction) => runForm(client, interaction));
  install('Load', context.client);
  if (context.client.isReady()) startTime(context.client);
  if (panelTimer) clearInterval(panelTimer);
  panelTimer = setInterval(() => syncFromStore(context.client), PANEL_SYNC_MS);
  panelTimer.unref?.();
}

function startTime(client: Client): void {
  startClock(client, {
    planned: (guild, run) => runPlanned(client, guild, run),
    round: (guild, plugin, trigger) => runRound(client, guild, plugin, trigger),
  });
}

export async function onReady(context: ModuleContext): Promise<void> {
  install('Ready', context.client);
  startTime(context.client);
  runBotStarted(context.client).catch(error => console.error('[PluginRuntime] Bot started trigger failed:', error));
}

export async function onUnload(context: ModuleContext): Promise<void> {
  context.client.buttonHandlers?.delete(BUTTON_PREFIX);
  context.client.buttonHandlers?.delete(DRAFT_PREFIX);
  context.client.dropdownHandlers?.delete(MENU_PREFIX);
  context.client.modalHandlers?.delete(FORM_PREFIX);
  teardownPluginIpc();
  stopClock();
  if (panelTimer) clearInterval(panelTimer);
  panelTimer = null;
  dropPanels(context.client);
}

/** Privileged intents that turned-on plugins need and the Developer Portal allows. */
export async function requiredIntents(): Promise<string[]> {
  invalidateCache();
  const intents = await intentsForLogin();
  if (intents.length) console.log(`[PluginRuntime] Asking for ${intents.join(', ')} for plugins`);
  return intents;
}
