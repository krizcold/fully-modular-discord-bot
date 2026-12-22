import { Client, Guild } from 'discord.js';
import { isGuildBlacklisted } from '../../panels/systemInfo';
import { awaitDataStartupBarrier } from '../../utils/dataBackends/boot';
import registerCommands from '../clientReady/registerCommands';

export default async function (client: Client, guild: Guild) {
  if (guild.id !== process.env.GUILD_ID || isGuildBlacklisted(guild.id)) return;
  await awaitDataStartupBarrier();
  console.log('[registerCommands] The bot joined the server set as GUILD_ID; registering its commands.');
  await registerCommands(client);
}
