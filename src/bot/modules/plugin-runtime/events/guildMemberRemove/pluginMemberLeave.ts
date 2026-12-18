import { Client, GuildMember, PartialGuildMember } from 'discord.js';
import { runMemberLeave } from '../../runtime/dispatch';

export default async (client: Client, member: GuildMember | PartialGuildMember): Promise<void> => {
  try {
    await runMemberLeave(client, member);
  } catch (error) {
    console.error('[PluginRuntime] Member leave trigger failed:', error);
  }
};
