import { Client, MessageReaction, PartialMessageReaction, PartialUser, User } from 'discord.js';
import { runReaction } from '../../runtime/dispatch';

export default async (client: Client, reaction: MessageReaction | PartialMessageReaction, user: User | PartialUser): Promise<void> => {
  try {
    await runReaction(client, reaction, user, 'added');
  } catch (error) {
    console.error('[PluginRuntime] Reaction added trigger failed:', error);
  }
};
