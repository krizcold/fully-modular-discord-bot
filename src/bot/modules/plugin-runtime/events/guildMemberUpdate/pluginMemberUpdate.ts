import { Client, GuildMember, PartialGuildMember } from 'discord.js';
import { runMemberUpdate } from '../../runtime/dispatch';

export default async (client: Client, before: GuildMember | PartialGuildMember, after: GuildMember): Promise<void> => {
  try {
    await runMemberUpdate(client, before, after);
  } catch (error) {
    console.error('[PluginRuntime] Member changed trigger failed:', error);
  }
};
