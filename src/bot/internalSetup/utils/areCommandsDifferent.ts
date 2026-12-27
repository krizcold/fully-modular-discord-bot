import { isDeepStrictEqual } from 'util';
import { ApplicationCommand, ApplicationCommandType, ApplicationIntegrationType } from 'discord.js';
import type { CommandPayload } from './commandPayload';

/**
 * Whether what Discord holds of a command differs from the payload commandPayload built for it.
 * discord.js's own ApplicationCommand.equals is not used: it takes a missing autocomplete and false, or a missing
 * choice list and an empty one, for a difference, which an edit never removes.
 *
 * @param existingCommand The command as fetchHeldCommands read it from Discord.
 */
export default function areCommandsDifferent(existingCommand: ApplicationCommand, newPayload: CommandPayload): boolean {
  return !isDeepStrictEqual(heldForm(existingCommand, newPayload), payloadForm(newPayload));
}

function heldForm(held: ApplicationCommand, payload: any): object {
  return {
    type: held.type,
    name: held.name,
    description: held.description || '',
    permissions: held.defaultMemberPermissions?.bitfield.toString() ?? null,
    nsfw: held.nsfw ?? false,
    nameLocalizations: localizationsForm(held.nameLocalizations),
    descriptionLocalizations: localizationsForm(held.descriptionLocalizations),
    options: optionsForm(held.options),
    // The payload names these for a global command only, and dm_permission only without contexts.
    ...('integration_types' in payload ? { integrationTypes: setForm(held.integrationTypes ?? [ApplicationIntegrationType.GuildInstall]) } : {}),
    ...('contexts' in payload ? { contexts: held.contexts ? setForm(held.contexts) : null } : {}),
    ...('dm_permission' in payload ? { dmPermission: held.dmPermission ?? true } : {}),
  };
}

function payloadForm(payload: any): object {
  return {
    type: payload.type ?? ApplicationCommandType.ChatInput,
    name: payload.name,
    description: payload.description || '',
    permissions: payload.default_member_permissions,
    nsfw: payload.nsfw,
    nameLocalizations: localizationsForm(payload.name_localizations),
    descriptionLocalizations: localizationsForm(payload.description_localizations),
    options: optionsForm(payload.options),
    ...('integration_types' in payload ? { integrationTypes: setForm(payload.integration_types) } : {}),
    ...('contexts' in payload ? { contexts: payload.contexts ? setForm(payload.contexts) : null } : {}),
    ...('dm_permission' in payload ? { dmPermission: payload.dm_permission } : {}),
  };
}

/** One form for options read from Discord (camelCase) and options a module wrote (either case). Their order counts: people see it. */
function optionsForm(options: readonly any[] | null | undefined): object[] {
  return (options ?? []).map(option => ({
    type: option.type,
    name: option.name,
    nameLocalizations: localizationsForm(option.nameLocalizations ?? option.name_localizations),
    description: option.description,
    descriptionLocalizations: localizationsForm(option.descriptionLocalizations ?? option.description_localizations),
    required: option.required ?? false,
    autocomplete: option.autocomplete ?? false,
    choices: (option.choices ?? []).map((choice: any) => ({
      name: choice.name,
      nameLocalizations: localizationsForm(choice.nameLocalizations ?? choice.name_localizations),
      value: choice.value,
    })),
    options: optionsForm(option.options),
    channelTypes: setForm(option.channelTypes ?? option.channel_types ?? []),
    fileTypes: setForm(option.fileTypes ?? option.file_types ?? []),
    minValue: option.minValue ?? option.min_value ?? null,
    maxValue: option.maxValue ?? option.max_value ?? null,
    minLength: option.minLength ?? option.min_length ?? null,
    maxLength: option.maxLength ?? option.max_length ?? null,
  }));
}

/** Without the locales set to null, which name no text. */
function localizationsForm(localizations: object | null | undefined): object {
  return Object.fromEntries(Object.entries(localizations ?? {}).filter(([, text]) => text != null));
}

function setForm(values: readonly (number | string)[]): Array<number | string> {
  return [...new Set(values)].sort();
}
