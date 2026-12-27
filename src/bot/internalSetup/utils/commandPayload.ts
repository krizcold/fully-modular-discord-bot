import {
  ApplicationCommand,
  ApplicationCommandManager,
  ApplicationCommandType,
  ApplicationIntegrationType,
  Collection,
  PermissionsBitField,
  RESTPostAPIChatInputApplicationCommandsJSONBody,
  RESTPostAPIContextMenuApplicationCommandsJSONBody,
} from 'discord.js';

export type CommandPayload = RESTPostAPIChatInputApplicationCommandsJSONBody | RESTPostAPIContextMenuApplicationCommandsJSONBody;

function permissionBits(command: any): string | null {
  const required = command.defaultMemberPermissions ?? (command.permissionsRequired?.length ? command.permissionsRequired : null);
  if (required === null) return null;
  try {
    return String(PermissionsBitField.resolve(required));
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    console.error(`[registerCommands] The permissions of the command "${command.name}" could not be read (${cause}), so only administrators can use it until its module names permissions that exist`);
    return '0';
  }
}

/**
 * What the bot sends to Discord for a command object. An edit leaves a field that is left out as it was, so every
 * field with a default is stated. A camelCase key wins over its snake_case one, as in discord.js.
 */
export function commandPayload(command: any): CommandPayload {
  const payload: any = {
    name: command.name,
    name_localizations: command.nameLocalizations ?? command.name_localizations ?? null,
    nsfw: command.nsfw ?? false,
    default_member_permissions: permissionBits(command),
  };
  if (command.type !== undefined) payload.type = command.type;

  if ((command.type ?? ApplicationCommandType.ChatInput) === ApplicationCommandType.ChatInput) {
    payload.description = command.testOnly ? `[TEST] ${command.description}` : command.description;
    payload.description_localizations = command.descriptionLocalizations ?? command.description_localizations ?? null;
    payload.options = command.options ?? [];
  }

  // Discord takes these three for global commands only.
  if (!command.testOnly) {
    payload.integration_types = command.integrationTypes ?? command.integration_types ?? [ApplicationIntegrationType.GuildInstall];
    payload.contexts = command.contexts ?? null;
    // Discord derives dm_permission from contexts when they are named.
    if (payload.contexts === null) payload.dm_permission = command.dmPermission ?? command.dm_permission ?? true;
  }
  return payload;
}

/** The commands Discord holds for all servers, or for one server, with every field that areCommandsDifferent compares. */
export async function fetchHeldCommands(
  commands: ApplicationCommandManager,
  guildId?: string
): Promise<Collection<string, ApplicationCommand>> {
  // discord.js patches a cached command, which keeps its old nsfw and every field the answer leaves out.
  commands.cache?.sweep(c => c.guildId === (guildId ?? null));
  return commands.fetch({ guildId, withLocalizations: true }) as Promise<Collection<string, ApplicationCommand>>;
}
