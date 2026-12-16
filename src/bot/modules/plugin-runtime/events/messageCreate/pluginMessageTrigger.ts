import { Client, Message } from 'discord.js';
import { runMessage } from '../../runtime/dispatch';

export default async (client: Client, message: Message): Promise<void> => {
  try {
    await runMessage(client, message);
  } catch (error) {
    console.error('[PluginRuntime] Message trigger failed:', error);
  }
};
