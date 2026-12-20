import { Client, DMChannel, NonThreadGuildBasedChannel } from 'discord.js';
import { runChannelDeleted } from '../../runtime/dispatch';

export default async (client: Client, channel: DMChannel | NonThreadGuildBasedChannel): Promise<void> => {
  try {
    await runChannelDeleted(client, channel);
  } catch (error) {
    console.error('[PluginRuntime] Channel deleted trigger failed:', error);
  }
};
