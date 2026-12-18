import { Client, MessageReaction, PartialMessageReaction, PartialUser, User } from 'discord.js';
import { runReaction } from '../../runtime/dispatch';

export default async (client: Client, reaction: MessageReaction | PartialMessageReaction, user: User | PartialUser): Promise<void> => {
  try {
    await runReaction(client, reaction, user, 'removed');
  } catch (error) {
    console.error('[PluginRuntime] Reaction removed trigger failed:', error);
  }
};
