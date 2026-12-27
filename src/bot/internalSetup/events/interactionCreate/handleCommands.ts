import { ActionRowBuilder, ApplicationCommandType, ButtonBuilder, ButtonStyle, Client, CommandInteraction, ContextMenuCommandInteraction, Interaction, PermissionsBitField, MessageFlags } from 'discord.js';
import getLocalCommands from '../../utils/getLocalCommands';
import { getConfigProperty } from '../../utils/configManager';
import { getPremiumManager } from '../../utils/premiumManager';
import { instrument } from '../../utils/metrics/instrument';
import { logLostAnswer } from '../../utils/lostAnswer';
import { DataBackendUnavailableError } from '../../utils/dataManager';
import { dataUnavailableMessage } from '../../utils/dataBackends/boot';
import { commandToRun, isCommandRunnable } from '../../utils/commandGate';
import { noteConsoleOutcome } from '../../utils/consoleInteraction';
import { MOD_TOOLS_NAME, MOD_TOOLS_PANEL_ID } from '../../utils/modTools';
import { getPanelManager } from '../../utils/panelManager';

/** A gate's ephemeral refusal, unawaited as before; on the console it is also the invoke's outcome. */
function refuse(interaction: CommandInteraction, payload: { content: string; components?: any[] }): void {
  interaction.reply({ ...payload, flags: MessageFlags.Ephemeral }).catch(error => logLostAnswer(interaction, error));
  noteConsoleOutcome(interaction, { refusal: payload.content });
}

const UNKNOWN_COMMAND_WAIT_MS = 1500;
/** Discord's refusals of a second answer: already acknowledged, and unknown interaction. */
const ANSWERED_ELSEWHERE = new Set<unknown>([40060, 10062]);

/** Answers the press of a command the bot does not have, after a wait: another process connected with the same token may have it. */
async function answerUnknownCommand(interaction: CommandInteraction): Promise<void> {
  await new Promise<void>(resolve => setTimeout(resolve, UNKNOWN_COMMAND_WAIT_MS));
  if (interaction.replied || interaction.deferred) return;
  try {
    await interaction.reply({ content: 'The bot does not have this command right now, so nothing was done.', flags: MessageFlags.Ephemeral });
  } catch (error) {
    if (!ANSWERED_ELSEWHERE.has((error as { code?: unknown } | null)?.code)) logLostAnswer(interaction, error);
  }
}

/**
 * Build the components array attached to a tier-blocked reply. When the host
 * has set WEBUI_BASE_URL we surface a Link button to the guild's subscription
 * page so the user can immediately go upgrade. Without WEBUI_BASE_URL we
 * cannot generate a valid link, so we omit the button (the message text
 * still appears).
 */
function buildBlockedReplyComponents(guildId: string): any[] {
  const pm = getPremiumManager();
  const url = pm.getGuildSubscriptionUrl(guildId);
  if (!url) return [];
  const label = pm.getMessages().upgradeButtonLabel || 'Upgrade your tier';
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(url).setLabel(label)
  );
  return [row];
}

/** Whether the module's user gate names this command: every command, or those in its gatedCommands. */
function userGated(commandObject: any): boolean {
  const gate = commandObject._tierRequirement?.user;
  if (!gate || typeof gate.minPriority !== 'number') return false;
  const listed = Array.isArray(gate.gatedCommands) && gate.gatedCommands.length > 0;
  return !listed || gate.gatedCommands.includes(commandObject.name);
}

const testServer = process.env.GUILD_ID || ''; // Test server ID

async function openModTools(client: Client, interaction: ContextMenuCommandInteraction): Promise<void> {
  try {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const panelManager = getPanelManager(client);
    const context = panelManager.createDirectCommandContext(MOD_TOOLS_PANEL_ID, interaction, client);
    const response = await panelManager.handlePanelInteraction(context);
    await interaction.editReply(response as any);
  } catch (error) {
    console.error('[ModTools] The Mod Tools panel could not be opened:', error);
  }
}

export default async function handleCommands(client: Client, interaction: Interaction) {
  if (!interaction.isChatInputCommand() && !interaction.isContextMenuCommand()) return;

  if (interaction.isContextMenuCommand() && interaction.commandName === MOD_TOOLS_NAME) {
    await openModTools(client, interaction);
    return;
  }

  // Get commands fresh each time (supports hot-reload; new modules are visible immediately)
  const localCommandsSets = getLocalCommands();
  let localCommands: any[] = [];

  // Flatten the local commands array
  localCommandsSets.forEach((commands: any) => {
    if (Array.isArray(commands)) {
      localCommands = [...localCommands, ...commands];
    } else {
      localCommands.push(commands);
    }
  });

  const wantedType = (interaction as any).commandType;
  const commandObject = commandToRun(localCommands.filter(
    (cmd) => cmd.name === interaction.commandName &&
      (wantedType === undefined || (cmd.type ?? ApplicationCommandType.ChatInput) === wantedType)
  ));

  if (!commandObject) {
    if (!noteConsoleOutcome(interaction, { refusal: `no such command: ${interaction.commandName}` })) await answerUnknownCommand(interaction as CommandInteraction);
    return;
  }

  await runCommand(client, interaction as CommandInteraction, commandObject);
}

export async function runCommand(client: Client, interaction: CommandInteraction, commandObject: any): Promise<void> {
  try {
    const gate = isCommandRunnable(commandObject);
    if (!gate.runnable) {
      refuse(interaction, {
        content: gate.reason === 'disabled'
          ? 'This command is switched off.'
          : 'This command cannot run right now: its on/off setting cannot be read.',
      });
      return;
    }

    // Check developer-only condition
    if (commandObject.devOnly) {
      const devs = getConfigProperty<(string | number)[]>('DEVS') || [];

      // Normalize to strings for comparison
      const userId = String(interaction.user.id);
      const isDevUser = devs.some(dev => String(dev) === userId);

      if (!isDevUser) {
        refuse(interaction, { content: 'Only developers are allowed to run this command.' });
        return;
      }
    }

    // Check test-only condition
    if (commandObject.testOnly) {
      if (interaction.guildId !== testServer) {
        refuse(interaction, { content: 'This command cannot be run here.' });
        return;
      }
    }


    // Check if the bot has required permissions
    if (commandObject.botPermissions?.length) {
      const bot = interaction.guild?.members.me;
      if (bot) {
        for (const permission of commandObject.botPermissions) {
          const permKey = permission as keyof typeof PermissionsBitField.Flags;
          if (!bot.permissions.has(PermissionsBitField.Flags[permKey])) {
            refuse(interaction, { content: "I don't have enough permissions." });
            return;
          }
        }
      }
    }

    // Check premium tier access for module commands
    if (commandObject._moduleName && interaction.guildId) {
      try {
        const pm = getPremiumManager();
        const tierOverrides = pm.getTierOverrides(interaction.guildId, commandObject._moduleName);

        const upgradeComponents = buildBlockedReplyComponents(interaction.guildId);

        if (tierOverrides._moduleEnabled === false) {
          refuse(interaction, { content: pm.getMessages().moduleBlocked, components: upgradeComponents });
          return;
        }

        if (Array.isArray(tierOverrides._disabledCommands) && tierOverrides._disabledCommands.includes(commandObject.name)) {
          refuse(interaction, { content: pm.getMessages().commandBlocked, components: upgradeComponents });
          return;
        }

        // Manifest-driven tier gate (tierRequirement on the module)
        const tr = commandObject._tierRequirement;
        if (tr && typeof tr.minPriority === 'number') {
          const gatedByCommands = Array.isArray(tr.gatedCommands) && tr.gatedCommands.length > 0;
          const commandIsGated = !gatedByCommands || tr.gatedCommands.includes(commandObject.name);
          if (commandIsGated && !pm.hasFeatureAccess(interaction.guildId, tr.minPriority)) {
            refuse(interaction, {
              content: gatedByCommands ? pm.getMessages().commandBlocked : pm.getMessages().moduleBlocked,
              components: upgradeComponents,
            });
            return;
          }
        }
      } catch { /* premium manager not available; allow command */ }
    }

    // The console's invoke with no user acts as the bot itself, which holds no personal tier.
    if (commandObject._moduleName && userGated(commandObject) && interaction.user.id !== client.user?.id) {
      try {
        const pm = getPremiumManager();
        if (!pm.hasUserFeatureAccess(interaction.user.id, commandObject._tierRequirement.user.minPriority)) {
          refuse(interaction, { content: pm.getMessages().userBlocked });
          return;
        }
      } catch { /* premium manager not available; allow command */ }
    }

    await instrument('command', interaction.guildId, commandObject._moduleName, interaction.commandName, () =>
      commandObject.callback(client, interaction as CommandInteraction | ContextMenuCommandInteraction)
    );
  } catch (error) {
    console.error(`There was an error running this command:`, error);
    noteConsoleOutcome(interaction, { error: error instanceof Error ? error.message : String(error) });
    // A refused data write must reach the user with its cause, not a silent log.
    if (error instanceof DataBackendUnavailableError) {
      const content = dataUnavailableMessage(error.causeKey);
      try {
        if (interaction.replied || interaction.deferred) {
          await interaction.followUp({ content, flags: MessageFlags.Ephemeral }).catch(() => { });
        } else {
          await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(lost => logLostAnswer(interaction, lost));
        }
      } catch { /* interaction expired */ }
    }
  }
};
