import { ApplicationCommandOptionType, ChatInputCommandInteraction, Client, CommandInteraction, MessageFlags } from 'discord.js';
import { CommandOptions } from '@bot/types/commandTypes';
import { START_LISTENER_TEXT, STOP_LISTENER_TEXT } from '@internal/utils/accessLogChannel';

/**
 * Dev-only control for the bot's network listener (the member page, payment webhooks and the manager's hooks).
 * `stop` closes it and the devs' site, `start` opens both again; the bot stays connected to Discord and smdb keeps its socket.
 * This is the Discord-side way back after the access-log channel's "Stop network listener" button.
 */
const webuiCommand: CommandOptions = {
  name: 'webui',
  description: "Start or stop the bot's network listener (developers only)",
  devOnly: true,
  options: [
    {
      name: 'action',
      description: "start or stop the bot's network listener",
      type: ApplicationCommandOptionType.String,
      required: true,
      choices: [
        { name: 'start', value: 'start' },
        { name: 'stop', value: 'stop' },
      ],
    },
  ],

  callback: async (_client: Client, interaction: CommandInteraction) => {
    const action = (interaction as ChatInputCommandInteraction).options.getString('action') === 'stop' ? 'stop' : 'start';
    process.send?.({ type: action === 'stop' ? 'control:stop-webui' : 'control:start-webui' });
    await interaction.reply({
      content: action === 'stop' ? STOP_LISTENER_TEXT : START_LISTENER_TEXT,
      flags: MessageFlags.Ephemeral,
    });
  },
};

export = webuiCommand;
