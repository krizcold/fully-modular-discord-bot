import { Client } from 'discord.js';
import { registerButtonHandler } from '@internal/events/interactionCreate/buttonHandler';
import { registerDropdownHandler } from '@internal/events/interactionCreate/dropdownHandler';
import { registerModalHandler } from '@internal/events/interactionCreate/modalSubmitHandler';
import { ModuleContext } from '../../types/moduleTypes';
import { BUTTON_PREFIX, FORM_PREFIX, MENU_PREFIX } from './engine/limits';
import { installCommands } from './runtime/commands';
import { runButton, runForm, runMenu } from './runtime/dispatch';
import { setupPluginIpc, teardownPluginIpc } from './runtime/ipc';
import { intentsForLogin } from './runtime/intents';
import { invalidateCache } from './runtime/store';

function install(stage: string): void {
  try {
    invalidateCache();
    const { installed, skipped } = installCommands();
    console.log(`[PluginRuntime] ${stage}: ${installed.length} plugin command(s) ready`);
    for (const line of skipped) console.warn(`[PluginRuntime] Skipped: ${line}`);
  } catch (error) {
    console.error(`[PluginRuntime] ${stage}: could not read plugins:`, error);
  }
}

export async function onLoad(context: ModuleContext): Promise<void> {
  setupPluginIpc(context.client);
  registerButtonHandler(context.client, BUTTON_PREFIX, (client: Client, interaction) => runButton(client, interaction), { timeoutMs: null });
  registerDropdownHandler(context.client, MENU_PREFIX, async (client: Client, interaction) => {
    if (interaction.isStringSelectMenu()) await runMenu(client, interaction);
    else await interaction.deferUpdate().catch(() => undefined);
  }, null);
  registerModalHandler(context.client, FORM_PREFIX, (client: Client, interaction) => runForm(client, interaction));
  install('Load');
}

export async function onReady(): Promise<void> {
  install('Ready');
}

export async function onUnload(context: ModuleContext): Promise<void> {
  context.client.buttonHandlers?.delete(BUTTON_PREFIX);
  context.client.dropdownHandlers?.delete(MENU_PREFIX);
  context.client.modalHandlers?.delete(FORM_PREFIX);
  teardownPluginIpc();
}

/** Privileged intents that turned-on plugins need and the Developer Portal allows. */
export async function requiredIntents(): Promise<string[]> {
  invalidateCache();
  const intents = await intentsForLogin();
  if (intents.length) console.log(`[PluginRuntime] Asking for ${intents.join(', ')} for plugins`);
  return intents;
}
