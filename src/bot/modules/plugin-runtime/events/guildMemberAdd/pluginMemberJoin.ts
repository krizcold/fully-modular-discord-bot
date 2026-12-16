import { Client, GuildMember } from 'discord.js';
import { runMemberJoin } from '../../runtime/dispatch';

export default async (client: Client, member: GuildMember): Promise<void> => {
  try {
    await runMemberJoin(client, member);
  } catch (error) {
    console.error('[PluginRuntime] Member join trigger failed:', error);
  }
};
