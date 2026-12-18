import { Client, Message, PartialMessage } from 'discord.js';
import { runMessageDeleted } from '../../runtime/dispatch';

export default async (client: Client, message: Message | PartialMessage): Promise<void> => {
  try {
    await runMessageDeleted(client, message);
  } catch (error) {
    console.error('[PluginRuntime] Message deleted trigger failed:', error);
  }
};
