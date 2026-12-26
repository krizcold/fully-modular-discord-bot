import {
  Client,
  RESTPostAPIChatInputApplicationCommandsJSONBody,
  RESTPostAPIContextMenuApplicationCommandsJSONBody,
  ApplicationCommand,
  ApplicationCommandType,
  PermissionsBitField } from 'discord.js';
import getLocalCommands from '../../utils/getLocalCommands';
import areCommandsDifferent from '../../utils/areCommandsDifferent';
import 'dotenv/config';
import { getConfigProperty } from '../../utils/configManager';
import { loadGlobalData, saveGlobalData } from '../../utils/dataManager';
import { dataPath } from '../../../../utils/dataRoot';
import * as fs from 'fs';
import { componentConfigPath, getLastAppliedDisabledCommands, readConfigFile, setLastAppliedDisabledCommands } from '../../utils/appStoreConfigFile';
import { resolveClientApplication } from '../../utils/clientApplication';
import { getHeldBack, getLoadFailures, getReloadState } from '../../utils/loadFailures';
import { MOD_TOOLS_NAME, isStaffTool, modToolsEntries } from '../../utils/modTools';
import { commandKey, moduleOfCommand, ownerText, parseComponentKey } from '../../utils/componentKey';
import { otherVersionsReason } from '../../utils/moduleMachines';

/** Check if auto-cleanup is enabled in AppStore config (default: false) */
export function isAutoCleanupEnabled(): boolean {
  return readAutoCleanup() === true;
}

/** The Auto Cleanup switch, or null when config.json cannot be read or parsed. */
function readAutoCleanup(): boolean | null {
  try {
    const configPath = dataPath('global', 'appstore', 'config.json');
    if (!fs.existsSync(configPath)) return false;
    const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    return config.autoCleanup === true;
  } catch {
    return null;
  }
}

/** Module names in installed.json, read fresh (the web UI process writes it); null when it cannot be read or parsed. */
function readInstalledNames(): string[] | null {
  const file = dataPath('global', 'appstore', 'installed.json');
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch (error: any) {
    if (error?.code === 'ENOENT') return [];
    console.error('[Cleanup] Cannot read installed.json:', error);
    return null;
  }
  try {
    const modules = JSON.parse(raw)?.modules;
    if (!modules || typeof modules !== 'object' || Array.isArray(modules)) {
      console.error('[Cleanup] installed.json has no module list');
      return null;
    }
    return Object.keys(modules);
  } catch (error) {
    console.error('[Cleanup] Cannot parse installed.json:', error);
    return null;
  }
}

/** Installed modules with neither a loaded module nor a manifest at this boot; null when that cannot be read. */
async function installedButAbsent(): Promise<string[] | null> {
  try {
    // Imported here: a static import of these closes a cycle through moduleReloader.
    const { getModuleRegistry } = await import('../../utils/moduleRegistry');
    const { findModuleManifests, getModuleInfo } = await import('../../utils/pathHelpers');
    const installed = readInstalledNames();
    if (installed === null) return null;
    const present = new Set(getModuleRegistry().getAllModules().map(m => m.manifest.name));
    for (const manifestPath of findModuleManifests()) present.add(getModuleInfo(manifestPath).moduleName);
    return installed.filter(n => !present.has(n));
  } catch (error) {
    console.error('[Cleanup] Cannot list installed or loaded modules:', error);
    return null;
  }
}

/** The keys of the disabled commands; on a read error, the last applied set, or null when none was applied yet. */
function getDisabledCommands(): Set<string> | null {
  const read = readConfigFile(componentConfigPath());
  if (!read.ok) {
    console.error(`[registerCommands] component-config.json cannot be read: ${read.error}`);
    return getLastAppliedDisabledCommands();
  }
  const disabled = new Set<string>();
  for (const [key, value] of Object.entries(read.config)) {
    if (value === false && parseComponentKey(key)?.type === 'command') disabled.add(key);
  }
  setLastAppliedDisabledCommands(disabled);
  return disabled;
}

const testMode = getConfigProperty<boolean>('testMode');
const guildId = process.env.GUILD_ID;

// Tracking for last test guild (used to clean up stale commands when test guild changes)
const TRACKING_CATEGORY = 'internalSetup';
const TRACKING_FILE = 'lastTestGuild.json';

interface LastTestGuildData {
  guildId: string | null;
}

function getLastTestGuild(): string | null {
  const data = loadGlobalData<LastTestGuildData>(TRACKING_FILE, { guildId: null }, TRACKING_CATEGORY);
  return data.guildId;
}

function saveLastTestGuild(newGuildId: string): void {
  saveGlobalData<LastTestGuildData>(TRACKING_FILE, { guildId: newGuildId }, TRACKING_CATEGORY);
}

// Discord codes meaning the bot left the guild or the command is already gone.
const GUILD_GONE_CODES = new Set([10004, 50001]);
const COMMAND_GONE_CODE = 10063;

/**
 * Clean ALL guild commands from a specific guild through REST (the guild may be
 * absent from the cache). done is false when any
 * fetch or delete failed, so the guild stays tracked and the next run retries.
 */
async function cleanStaleTestCommands(
  client: Client,
  targetGuildId: string
): Promise<{ deleted: number; done: boolean }> {
  const application = await resolveClientApplication(client);
  if (!application) {
    console.error(`[Cleanup] Stale commands in guild ${targetGuildId} not cleaned: the bot application could not be resolved`);
    return { deleted: 0, done: false };
  }

  let guildCommands;
  try {
    guildCommands = await application.commands.fetch({ guildId: targetGuildId });
  } catch (err: any) {
    if (GUILD_GONE_CODES.has(err?.code)) {
      console.log(`[Cleanup] Guild ${targetGuildId} not accessible (bot may have been removed)`);
      return { deleted: 0, done: true };
    }
    console.error(`[Cleanup] Failed to fetch commands from guild ${targetGuildId}; will retry on the next registration:`, err);
    return { deleted: 0, done: false };
  }

  if (guildCommands.size === 0) return { deleted: 0, done: true };
  console.log(`[Cleanup] Found ${guildCommands.size} stale command(s) in guild ${targetGuildId}`);

  let deleted = 0;
  let done = true;
  for (const guildCmd of guildCommands.values()) {
    try {
      await application.commands.delete(guildCmd.id, targetGuildId);
      console.log(`[Cleanup] Deleted "${guildCmd.name}" from guild ${targetGuildId}`);
      deleted++;
    } catch (err: any) {
      if (err?.code === COMMAND_GONE_CODE) continue;
      done = false;
      console.error(`[Cleanup] Failed to delete "${guildCmd.name}" from guild ${targetGuildId}; will retry on the next registration:`, err);
    }
  }
  return { deleted, done };
}

/**
 * Handle stale test command cleanup based on tracking state:
 * A) No tracked guild: Full scan all guilds (except current)
 * B) Different tracked guild: Clean only that guild
 * C) Same tracked guild: No cleanup needed
 */
async function handleStaleTestGuildCleanup(
  client: Client,
  currentGuildId: string
): Promise<boolean> {
  const lastGuildId = getLastTestGuild();

  // Case C: Same guild - no cleanup needed
  if (lastGuildId === currentGuildId) {
    return true;
  }

  // Case B: Different guild - clean only that one
  if (lastGuildId !== null) {
    console.log(`[i] Test guild changed from ${lastGuildId} to ${currentGuildId}, cleaning stale commands...`);
    const { deleted, done } = await cleanStaleTestCommands(client, lastGuildId);
    if (deleted > 0) {
      console.log(`[i] Cleaned ${deleted} stale command(s) from previous test guild`);
    }
    return done;
  }

  // Case A: No tracked guild - full scan of every guild the bot is in, read
  // through REST.
  console.log('[i] No previous test guild tracked, scanning all guilds for stale commands...');
  let guildIds: string[];
  try {
    guildIds = [];
    for (let after: string | undefined; ;) {
      const page = await client.guilds.fetch({ limit: 200, after });
      guildIds.push(...page.keys());
      if (page.size < 200) break;
      after = page.lastKey();
    }
  } catch (err) {
    console.error('[Cleanup] Could not list the bot\'s guilds; the stale command scan will retry on the next registration:', err);
    return false;
  }
  let totalDeleted = 0;
  let allDone = true;

  for (const scanGuildId of guildIds) {
    if (scanGuildId === currentGuildId) continue;

    const { deleted, done } = await cleanStaleTestCommands(client, scanGuildId);
    totalDeleted += deleted;
    if (!done) allDone = false;
  }

  if (!allDone) {
    console.warn(`[i] Full scan incomplete: cleaned ${totalDeleted} stale command(s); the rest retry on the next registration`);
  } else if (totalDeleted > 0) {
    console.log(`[i] Full scan complete: cleaned ${totalDeleted} stale command(s) across all guilds`);
  } else {
    console.log('[i] Full scan complete: no stale commands found');
  }
  return allDone;
}

const typeChat = ApplicationCommandType.ChatInput
const typeUser = ApplicationCommandType.User
const typeMessage = ApplicationCommandType.Message


// Filter out internal keys from the command object
/*
  These variables are passed from the Command scripts for internal
  purposes, or are handled in the command registration process.
  So we will filter them out before sending the command to Discord.
*/
const internalOrHandledKeys = [
  'callback',
  'requiredIntents',
  'permissionsRequired',
  'testOnly',
  'botPermissions',
  'devOnly',
  'messageTriggerSafe',
  'initialize',
  'staffTool',
  'fitsTarget',
  '_modToolsEntry',
];

/** Says why the GUILD_ID server's own commands were not registered, and returns the note for the caller. */
function serverUnreadNote(client: Client, error: any): string {
  if (GUILD_GONE_CODES.has(error?.code) && !client.guilds.cache.has(guildId as string)) {
    console.error('[registerCommands] The bot is not in the server set as GUILD_ID yet, so that server\'s own commands (the System panels among them) were not registered. Invite the bot to that server and they are registered when it joins, without a restart. If GUILD_ID names the wrong server, correct it and restart the bot.');
    return 'the bot is not in the server set as GUILD_ID yet, so that server\'s own commands were not registered; invite the bot to it';
  }
  const cause = error instanceof Error ? error.message : String(error);
  console.error(`[registerCommands] The commands of the server set as GUILD_ID could not be read from Discord, so that server's own commands were not registered: ${cause}. Restart the bot to try again.`);
  return `the commands of the server set as GUILD_ID could not be read, so that server's own commands were not registered: ${cause}; restart the bot to try again`;
}

/** What the orphan sweep did; registerCommands returns null when registration itself did not run to the end. */
export interface OrphanSweepResult {
  sweep: 'done' | 'off' | 'skipped' | 'stopped';
  deleted: number;
  failed: number;
  note?: string;
  /** The GUILD_ID server's command list could not be read, so only global commands were registered: why, and what to do. */
  serverUnread?: string;
}

export default async function registerCommands(
  client: Client,
  options: { runOrphanCleanup?: boolean; context?: PartialContext } = {}
): Promise<OrphanSweepResult | null> {
  const runOrphanCleanup = options.runOrphanCleanup !== false;
  console.log('[i] Registering commands...');

  if (!guildId) {
    console.error('GUILD_ID environment variable is not set.');
    console.error('Commands will not be registered.');
    return null;
  }

  try {
    // Clean up stale guild commands from previous test guilds
    const staleCleanupDone = await handleStaleTestGuildCleanup(client, guildId);

    // A reload in flight, or one started after this point, makes the local list incomplete for the sweep.
    const reloadAtRead = getReloadState();
    const noReloadSinceRead = (): boolean => {
      const now = getReloadState();
      return now.inFlight === 0 && now.started === reloadAtRead.started;
    };

    // Load all local commands (each file exports a command object or an array of commands)
    const localCommands = getLocalCommands();

    // Load disabled commands from component config
    const disabledCommands = getDisabledCommands();
    if (!disabledCommands) {
      console.error('[registerCommands] Commands were not registered: the disabled set cannot be read and none was applied before.');
      return null;
    }
    if (disabledCommands.size > 0) {
      console.log(`[i] ${disabledCommands.size} command(s) disabled via component config: ${[...disabledCommands].join(', ')}`);
    }

    // Fetch existing commands from Discord. If the gateway never
    // became ready, the application is resolved through REST.
    const application = await resolveClientApplication(client);
    if (!application) {
      console.error('[registerCommands] Commands were not registered: the bot application could not be resolved.');
      return null;
    }
    const globalCommands = await application.commands.fetch();
    // Test (guild) commands go through the application-commands REST API scoped
    // to guildId, NOT a cached Guild object: the test guild may be absent from
    // the cache, and this REST manager never adds it there (which would skew
    // the guild count).
    const appCommands = application.commands;
    const guildCmds = {
      fetch: () => appCommands.fetch({ guildId }),
      create: (data: any) => appCommands.create(data, guildId),
      edit: (id: string, data: any) => appCommands.edit(id, data, guildId),
      delete: (id: string) => appCommands.delete(id, guildId),
    };
    let guildCommands: Awaited<ReturnType<typeof guildCmds.fetch>> | null = null; // Test commands!
    let serverNote: string | undefined;
    try {
      guildCommands = await guildCmds.fetch();
    } catch (error) {
      serverNote = serverUnreadNote(client, error);
    }

    const result: OrphanSweepResult = { sweep: 'off', deleted: 0, failed: 0 };
    if (serverNote) result.serverUnread = serverNote;
    let disabledFailed = 0;

    // Process each local command
    for (const localCommand of localCommands) {
      // https://discord.com/developers/docs/interactions/application-commands#application-command-object-application-command-structure

      const { name, testOnly, type = typeChat } = localCommand;

      if (isStaffTool(localCommand)) continue;
      if (testOnly && !guildCommands) continue;

      if (skipCommand(localCommand)) {
        continue;
      }

      const shared = otherHolderOfEntry(localCommand, localCommands, c => disabledCommands.has(commandKey(c)));

      // Skip commands disabled via component config toggle
      if (disabledCommands.has(commandKey(localCommand))) {
        // If already registered on Discord, delete it, unless another module's command has the same entry
        const existing = shared ? undefined : (testOnly ? guildCommands : globalCommands)?.find(cmd => cmd.name === name && cmd.type === (type ?? typeChat));
        if (existing) {
          try {
            await (testOnly ? guildCmds : appCommands).delete(existing.id);
            result.deleted++;
            console.log(`[i] Unregistered disabled command: ${name}`);
          } catch (e: any) {
            if (e?.code === COMMAND_GONE_CODE) {
              console.debug(`[i] Disabled command ${name} already gone on Discord (10063)`);
            } else {
              disabledFailed++;
              console.error(`[i] Failed to unregister disabled command ${name}:`, e);
            }
          }
        }
        continue;
      }

      // A use runs the first of the commands that share an entry, so the entry is that one's.
      if (shared && localCommands.indexOf(shared) < localCommands.indexOf(localCommand)) {
        console.warn(`[registerCommands] Did not register "${name}" of ${ownerText(moduleOfCommand(localCommand))}: ${ownerText(moduleOfCommand(shared))} has a command of that name that is on too, and that one runs`);
        continue;
      }

      // Determine if the command should be registered as a test command or a global command
      // Based on command matching name AND type
      const existingCommand = (testOnly ? guildCommands : globalCommands)?.
      find(cmd => cmd.name === name && cmd.type === type);

      // --> Register either as a SLASH command, or a CONTEXT menu command
      const commandData: any = createBasePayload(localCommand)
      //commandData.description = testOnly ? `[TEST] ${description}` : description;

      await commandRegistration(commandData, localCommand, existingCommand, guildCmds, appCommands);
    }

    const layout = await layoutModTools({
      client, localCommands, disabledCommands, globalCommands, guildCommands, appCommands, guildCmds,
      noReloadSinceRead, partial: runOrphanCleanup ? null : (options.context ?? 'reload'),
    });
    const modToolsFailed = layout.createFailed;
    const modToolsDeleteFailed = layout.deleteFailed;
    const known = [...localCommands.filter((c: any) => !isStaffTool(c)), ...layout.entries];

    result.failed = disabledFailed + modToolsFailed + modToolsDeleteFailed;
    if (result.deleted > 0 || disabledFailed > 0) {
      console.log(`[i] Disabled commands: ${result.deleted} unregistered, ${disabledFailed} could not be unregistered`);
    }
    if (modToolsFailed > 0) console.log(`[ModTools] ${modToolsFailed} Mod Tools change(s) did not reach Discord`);
    if (modToolsDeleteFailed > 0) console.log(`[ModTools] ${modToolsDeleteFailed} stale Mod Tools entr(ies) could not be deleted`);


    // Remove orphan commands only if auto-cleanup is enabled (default: OFF)
    // AND the caller allows the full sweep (startup: yes; hot-reload: no).
    const switchAtStart = runOrphanCleanup ? readAutoCleanup() : false;
    let cleanupEnabled = switchAtStart === true;
    if (cleanupEnabled) result.sweep = 'done';
    let sweepDeleted = 0;
    let sweepFailed = 0;
    let sweepNote: string | undefined;
    if (runOrphanCleanup && switchAtStart !== true) {
      sweepNote = switchAtStart === null
        ? 'orphan sweep not run: the Auto Cleanup setting could not be read'
        : 'orphan sweep not run: Auto Cleanup was turned off';
    }
    const skipSweep = (note: string, why: string): void => {
      cleanupEnabled = false;
      result.sweep = 'skipped';
      sweepNote = note;
      console.warn(`[Cleanup] Orphan command sweep skipped; their commands would be deleted. ${why}`);
    };
    if (cleanupEnabled && !noReloadSinceRead()) {
      skipSweep('orphan sweep skipped: a module reload was running', 'A module reload was running.');
    }
    if (cleanupEnabled) {
      const recorded = getLoadFailures();
      const held = getHeldBack();
      const absent = recorded.length === 0 && held.length === 0 ? await installedButAbsent() : [];
      // Listing the modules can record a module.json it could not read.
      const recordedNow = getLoadFailures();
      const failed = recordedNow.join(', ');
      const heldList = held.join(', ');
      if (recordedNow.length > 0 && held.length > 0) {
        skipSweep(
          `orphan sweep skipped: these modules did not load, lack a dependency or could not be read (until the bot restarts): ${failed}; these are held back on this machine until they are updated, or uninstalled and installed again: ${heldList}`,
          `Did not load, lack a dependency or could not be read: ${failed} Held back until updated, or uninstalled and installed again: ${heldList}`
        );
      } else if (held.length > 0) {
        skipSweep(
          `orphan sweep skipped: these modules are held back on this machine until they are updated, or uninstalled and installed again: ${heldList}`,
          `Held back on this machine until updated, or uninstalled and installed again: ${heldList}`
        );
      } else if (recordedNow.length > 0) {
        skipSweep(
          `orphan sweep skipped until the bot restarts: these modules did not load, lack a dependency or could not be read: ${failed}`,
          `Did not load, lack a dependency or could not be read: ${failed}`
        );
      } else if (absent === null) {
        skipSweep('orphan sweep skipped: the installed module list could not be read', 'The installed module list could not be read.');
      } else if (absent.length > 0) {
        skipSweep(
          `orphan sweep skipped: these installed modules are missing: ${absent.join(', ')}`,
          `Installed but missing: ${absent.join(', ')}`
        );
      } else {
        const reason = await otherVersionsReason();
        if (reason !== null) skipSweep(`orphan sweep skipped: ${reason}`, `${reason[0].toUpperCase()}${reason.slice(1)}`);
      }
    }
    let halted = false;
    const sweepCounts = (): string =>
      `${sweepDeleted} deletion(s)${sweepFailed > 0 ? `, ${sweepFailed} failed (see the bot log)` : ''}`;
    const mayDelete = (): boolean => {
      if (!noReloadSinceRead()) {
        result.sweep = 'skipped';
        sweepNote = `orphan sweep skipped after ${sweepCounts()}: a module reload was running`;
        console.log(`[Cleanup] Orphan sweep skipped after ${sweepCounts()}: a module reload was running`);
        halted = true;
        return false;
      }
      const on = readAutoCleanup();
      if (on === true) return true;
      const why = on === null ? 'the Auto Cleanup setting could not be read' : 'Auto Cleanup was turned off';
      result.sweep = 'stopped';
      sweepNote = `orphan sweep stopped after ${sweepCounts()}: ${why}`;
      console.log(`[Cleanup] Orphan sweep stopped after ${sweepCounts()}: ${why}`);
      halted = true;
      return false;
    };
    const sweepDelete = async (label: string, remove: () => Promise<unknown>): Promise<void> => {
      try {
        await remove();
        sweepDeleted++;
        result.deleted++;
        console.log(`Deleted ${label} as it is no longer found locally or test mode active.`);
      } catch (deleteError: any) {
        if (deleteError?.code === COMMAND_GONE_CODE) {
          console.debug(`${label} already gone on Discord (10063)`);
        } else {
          sweepFailed++;
          result.failed++;
          console.error(`Error deleting ${label}:`, deleteError);
        }
      }
    };

    // Remove global commands that are no longer present locally
    if (cleanupEnabled && globalCommands) {
      for (const appCommand of globalCommands.values()) {
        if (testMode && appCommand.name === MOD_TOOLS_NAME && appCommand.type !== typeChat) continue;
        // Find local command matching name AND type
        const foundLocal = known.some(localCmd =>
          localCmd.name === appCommand.name &&
          (localCmd.type ?? typeChat) === appCommand.type && // Compare type
          !localCmd.testOnly // Ensure it's marked as global locally
        );

        // Also consider testMode: If testMode is ON, we shouldn't find *any* corresponding local command unless it's testOnly
        const shouldExistGlobally = !testMode || known.find(cmd => cmd.name === appCommand.name && (cmd.type ?? typeChat) === appCommand.type)?.testOnly;

        if (!foundLocal || !shouldExistGlobally) {
          // Avoid deleting if in test mode and it *should* be global (but wasn't registered)
          if (testMode && known.some(cmd => cmd.name === appCommand.name && (cmd.type ?? typeChat) === appCommand.type && !cmd.testOnly)) {
            console.log(`[Test Mode] Skipping deletion of global command: ${appCommand.name} (Type: ${ApplicationCommandType[appCommand.type]})`);
            continue;
          }
          if (!mayDelete()) break;
          await sweepDelete(`global command "${appCommand.name}" (Type: ${ApplicationCommandType[appCommand.type]})`, () => appCommands.delete(appCommand.id));
        }
      }
    } else if (result.sweep === 'off' && globalCommands) {
      if (!runOrphanCleanup) {
        console.log('[i] Skipping orphan global command sweep (hot-reload context, targeted cleanup handled per module)');
      } else {
        console.log('[i] Auto-cleanup disabled, skipping orphan global command removal');
      }
    }

    // Remove local (guild) commands that are no longer present locally or shouldn't be local
    if (cleanupEnabled && !halted && guildCommands) {
      for (const guildCommand of guildCommands.values()) {
        // Find local command matching name AND type
        const foundLocal = known.some(localCmd =>
          localCmd.name === guildCommand.name &&
          (localCmd.type ?? typeChat) === guildCommand.type && // Compare type
          localCmd.testOnly // Ensure it's marked as testOnly locally
        );

        if (!foundLocal) {
          // Don't delete if in testMode and it *should* be a global command (we handle global deletion above)
          // This check might be redundant if the above global check works correctly, but safe to keep
          const correspondingLocal = known.find(cmd => cmd.name === guildCommand.name && (cmd.type ?? typeChat) === guildCommand.type);
          if (testMode && correspondingLocal && !correspondingLocal.testOnly) {
            continue;
          }
          if (!mayDelete()) break;
          await sweepDelete(`local command "${guildCommand.name}" (Type: ${ApplicationCommandType[guildCommand.type]})`, () => guildCmds.delete(guildCommand.id));
        }
      }
    } else if (result.sweep === 'off') {
      if (!runOrphanCleanup) {
        console.log('[i] Skipping orphan guild command sweep (hot-reload context, targeted cleanup handled per module)');
      } else {
        console.log('[i] Auto-cleanup disabled, skipping orphan guild command removal');
      }
    }

    if (!sweepNote && sweepFailed > 0) {
      sweepNote = `orphan sweep done: ${sweepFailed} command(s) could not be deleted (see the bot log)`;
    }
    const disabledNote = disabledFailed > 0
      ? `${disabledFailed} disabled command(s) could not be unregistered (see the bot log)`
      : undefined;
    const modToolsNote = modToolsFailed > 0
      ? 'the Mod Tools entry could not be created or updated (see the bot log)'
      : undefined;
    const modToolsDeleteNote = modToolsDeleteFailed > 0
      ? `${modToolsDeleteFailed} stale Mod Tools entr(ies) could not be deleted (see the bot log)`
      : undefined;
    const notes = [serverNote, sweepNote, disabledNote, modToolsNote, modToolsDeleteNote].filter((n): n is string => !!n);
    if (notes.length > 0) result.note = notes.join('; ');

    // Save current test guild for future cleanup tracking; an unfinished
    // stale cleanup keeps the old guild tracked so the next run retries it.
    if (staleCleanupDone) saveLastTestGuild(guildId);
    return result;
  } catch (error) {
    console.error(`There was an error while registering commands:\n${error}`);
    return null;
  }
}

export type PartialContext = 'reload' | 'plugin';

/** Why the bot's own stale entries must stay, or null when every module's staff tools are known. */
async function keepReason(partial: PartialContext | null, noReloadSinceRead: () => boolean): Promise<string | null> {
  if (partial === 'plugin') return 'a Plugin Studio publish registers without the full module list; the next full registration decides';
  if (partial === 'reload') return 'a module was hot reloaded; the next full registration decides';
  if (!noReloadSinceRead()) return 'a module reload was running';
  const failed = getLoadFailures();
  if (failed.length > 0) return `these modules did not load, lack a dependency or could not be read: ${failed.join(', ')}`;
  const held = getHeldBack();
  if (held.length > 0) return `these modules are held back on this machine until they are updated, or uninstalled and installed again: ${held.join(', ')}`;
  const absent = await installedButAbsent();
  const failedNow = getLoadFailures();
  if (failedNow.length > 0) return `these modules did not load, lack a dependency or could not be read: ${failedNow.join(', ')}`;
  if (absent === null) return 'the installed module list could not be read';
  if (absent.length > 0) return `these installed modules are missing: ${absent.join(', ')}`;
  return otherVersionsReason();
}

interface LayoutState {
  client: Client;
  localCommands: any[];
  disabledCommands: Set<string>;
  globalCommands: any;
  guildCommands: any;
  appCommands: any;
  guildCmds: any;
  noReloadSinceRead: () => boolean;
  partial: PartialContext | null;
  types?: number[];
}

/** Deletes stale staff entries under the gates, then registers the Mod Tools entries the layout gives. */
async function layoutModTools(s: LayoutState): Promise<{ entries: any[]; createFailed: number; deleteFailed: number }> {
  const staffTools = s.localCommands.filter((c: any) => isStaffTool(c) && !skipCommand(c, true) && !s.disabledCommands.has(commandKey(c)));
  const entries = modToolsEntries(staffTools);
  const inScope = (type: number): boolean => !s.types || s.types.includes(type);
  const known = [...s.localCommands.filter((c: any) => !isStaffTool(c)), ...entries];
  let createFailed = 0;
  let deleteFailed = 0;
  let reason: string | null | undefined;
  const kept = new Set<string>();
  const lists: Array<[any, any, boolean]> = [[s.globalCommands, s.appCommands, false], [s.guildCommands, s.guildCmds, true]];
  for (const [list, manager, isTest] of lists) {
    if (!list) continue;
    for (const appCommand of list.values()) {
      if (!inScope(appCommand.type)) continue;
      if (testMode && !isTest) {
        if (appCommand.name === MOD_TOOLS_NAME && appCommand.type !== typeChat) kept.add(`false:${appCommand.type}`);
        continue;
      }
      const ownedElsewhere = known.some((c: any) =>
        c.name === appCommand.name && (c.type ?? typeChat) === appCommand.type && !!c.testOnly === isTest);
      if (ownedElsewhere) continue;
      const staffEntry = s.localCommands.some((t: any) => isStaffTool(t) && t.name === appCommand.name && t.type === appCommand.type);
      const staleGroup = appCommand.name === MOD_TOOLS_NAME && appCommand.type !== typeChat;
      if (!staffEntry && !staleGroup) continue;
      if (reason === undefined) reason = await keepReason(s.partial, s.noReloadSinceRead);
      if (reason === null && !s.noReloadSinceRead()) reason = 'a module reload was running';
      if (reason !== null) {
        if (staleGroup) kept.add(`${isTest}:${appCommand.type}`);
        console.log(`[ModTools] Kept the ${isTest ? 'local' : 'global'} entry "${appCommand.name}" (Type: ${ApplicationCommandType[appCommand.type]}): ${reason}`);
        continue;
      }
      try {
        await manager.delete(appCommand.id);
        console.log(`[ModTools] Deleted the ${isTest ? 'local' : 'global'} entry "${appCommand.name}" (Type: ${ApplicationCommandType[appCommand.type]}): it is listed in Mod Tools`);
      } catch (e: any) {
        if (e?.code !== COMMAND_GONE_CODE) {
          deleteFailed++;
          console.error(`[ModTools] Failed to delete the entry "${appCommand.name}":`, e);
        }
      }
    }
  }
  for (const entry of entries) {
    if (!inScope(entry.type) || (testMode && !entry.testOnly)) continue;
    if (entry.testOnly && !s.guildCommands) continue;
    if (kept.has(`${!entry.testOnly}:${entry.type}`)) {
      console.log(`[ModTools] Did not register the ${entry.testOnly ? 'local' : 'global'} entry "${entry.name}" (Type: ${ApplicationCommandType[entry.type]}): the ${entry.testOnly ? 'global' : 'local'} one stays until the next full registration`);
      continue;
    }
    const existing = (entry.testOnly ? s.guildCommands : s.globalCommands)?.find((cmd: any) => cmd.name === entry.name && cmd.type === entry.type);
    if (!await commandRegistration(createBasePayload(entry), entry, existing, s.guildCmds, s.appCommands)) createFailed++;
  }
  return { entries, createFailed, deleteFailed };
}

/**
 * Applies the Mod Tools layout of one context type again after a staff tool was switched on or off, through the
 * same gates as a full registration. Answers ok false when an entry it concerns was not brought up to date.
 */
export async function syncModTools(client: Client, type: number, toggled: { name: string; _moduleName?: string }, enabled: boolean): Promise<{ ok: boolean; error?: string }> {
  if (!guildId) return { ok: false };
  const reloadAtRead = getReloadState();
  const noReloadSinceRead = (): boolean => {
    const now = getReloadState();
    return now.inFlight === 0 && now.started === reloadAtRead.started;
  };
  const read = getDisabledCommands();
  if (!read) return { ok: false };
  const switchedOff = new Set(read).add(commandKey(toggled));
  const switchedOn = new Set(read);
  switchedOn.delete(commandKey(toggled));
  const disabledCommands = enabled ? switchedOn : switchedOff;
  const application = await resolveClientApplication(client);
  if (!application) return { ok: false };
  const appCommands = application.commands;
  const guildCmds = {
    fetch: () => appCommands.fetch({ guildId }),
    create: (data: any) => appCommands.create(data, guildId),
    edit: (id: string, data: any) => appCommands.edit(id, data, guildId),
    delete: (id: string) => appCommands.delete(id, guildId),
  };
  const globalCommands = await appCommands.fetch();
  let guildCommands: Awaited<ReturnType<typeof guildCmds.fetch>> | null = null;
  let serverNote: string | undefined;
  try {
    guildCommands = await guildCmds.fetch();
  } catch (error) {
    serverNote = serverUnreadNote(client, error);
  }
  const localCommands = getLocalCommands();
  const layout = await layoutModTools({
    client, localCommands, disabledCommands, globalCommands, guildCommands, appCommands, guildCmds,
    noReloadSinceRead, partial: null, types: [type],
  });
  if (layout.createFailed > 0 || layout.deleteFailed > 0) return { ok: false };
  const inServerOnly = (off: Set<string>): boolean =>
    modToolsEntries(localCommands.filter((c: any) => !off.has(commandKey(c)))).some(e => e.type === type && e.testOnly);
  if (serverNote && (inServerOnly(switchedOn) || inServerOnly(switchedOff))) {
    return { ok: false, error: `The Mod Tools entry of the server set as GUILD_ID was not updated for "${toggled.name}": ${serverNote}` };
  }
  return { ok: true };
}

export const entryOf = (c: any): string => `${c.type ?? typeChat}:${!!c.testOnly}:${c.name}`;

/** Discord holds one entry per name, type and place: the first other command that is on and registered under the same one. */
export function otherHolderOfEntry(command: any, localCommands: any[], isOff: (c: any) => boolean): any | undefined {
  return localCommands.find(c =>
    entryOf(c) === entryOf(command) && commandKey(c) !== commandKey(command) && !isStaffTool(c) && !isOff(c) && !skipCommand(c));
}

/** Registers one command that was switched on, or that keeps the entry of one switched off, by the same rules and payload as a full registration. */
export async function registerOneCommand(client: Client, localCommand: any): Promise<{ success: boolean; error?: string }> {
  const name = localCommand?.name;
  if (localCommand?.testOnly && !guildId) return { success: false, error: 'GUILD_ID is not set' };
  if (skipCommand(localCommand)) {
    console.log(`[registerCommands] Did not register "${name}": registration skips it`);
    return { success: false, error: `Command "${name}" is not registered: registration skips it (see the bot log)` };
  }
  const application = await resolveClientApplication(client);
  if (!application) return { success: false, error: 'Command manager not available' };
  const appCommands = application.commands;
  const guildCmds = {
    create: (data: any) => appCommands.create(data, guildId),
    edit: (id: string, data: any) => appCommands.edit(id, data, guildId as string),
  };
  const type = localCommand.type ?? typeChat;
  const list: any = localCommand.testOnly ? await appCommands.fetch({ guildId: guildId as string }) : await appCommands.fetch();
  const existing = list?.find((cmd: any) => cmd.name === name && cmd.type === type);
  if (!await commandRegistration(createBasePayload(localCommand), localCommand, existing, guildCmds, appCommands)) {
    return { success: false, error: `Command "${name}" did not reach Discord (see the bot log)` };
  }
  return { success: true };
}

/**
 * Creates a base payload object from localCommand, copying only properties
 * that are not internal or explicitly handled elsewhere.
 * @param localCommand The command object from the local file.
 * @returns A base payload object with potentially valid API properties.
 */
function createBasePayload(localCommand: any): any {
  const payload: any = {};
  for (const key in localCommand) {
    if (!internalOrHandledKeys.includes(key) && localCommand.hasOwnProperty(key)) {
      payload[key] = localCommand[key]; // Copy other properties
    }
  }
  return payload;
}

/**
 * Checks if the command should be skipped based on its properties.
 * @param localCommand The command object from the local file.
 * @returns True if the command should be skipped, false otherwise.
 */
/** In testMode a global command's Discord entry is left as it is: registration, the toggle and the reloader skip it. */
export function testModeLeavesGlobal(localCommand: any): boolean {
  return !!testMode && !localCommand?.testOnly;
}

export function skipCommand(localCommand: any, anyMode = false) {

  const { name, type = typeChat } = localCommand || {};

  if (!anyMode && testModeLeavesGlobal(localCommand)) {
    return true;
  }

  if (!name) {
    console.error('Command name not found in [', localCommand, ']');
    return true;
  }

  // Description check using the constant
  if (type === typeChat && !localCommand.description) {
    console.error(`Command description not found for ChatInput command "${name}". Skipping.`);
    return true;
  }
  // Name validation for User/Message context menu commands
  // Context menus allow mixed case and spaces, just 1-32 characters
  if ((type === typeUser || type === typeMessage) && (name.length < 1 || name.length > 32)) {
    console.error(`Name "${name}" is invalid for User/Message command. It must be 1-32 characters. Skipping.`);
    return true;
  }
  if ((type === typeUser || type === typeMessage) && name === MOD_TOOLS_NAME && !localCommand._modToolsEntry) {
    console.error(`[ModTools] The name "${name}" is the bot's own staff entry. Skipping.`);
    return true;
  }

  return false;
}

/**
 * Registers or updates a command based on its existence and properties.
 * @param commandData The command data to be registered or updated.
 * @param localCommand The local command object.
 * @param existingCommand The existing command object from Discord, if any.
 * @param guildCmds The guild-scoped command manager (REST) for test commands.
 * @param appCommands The application's command manager for global commands.
 * @returns False when the payload is invalid or Discord refused the create or edit.
 */
async function commandRegistration(
  commandData: any,
  localCommand: any,
  existingCommand: ApplicationCommand | undefined,
  guildCmds: any,
  appCommands: any,
): Promise<boolean> {

  const {testOnly = false, permissionsRequired, options, type = typeChat } = localCommand;

  let finalCommand: any = JSON.parse(JSON.stringify(commandData)); // Deep copy to avoid mutation
  //finalCommand.default_member_permissions = permissionsRequired ? String(permissionsRequired) : null;


  // Handle description: Overwrite if ChatInput and testOnly, Delete if not ChatInput
  if (type === typeChat) {
    // Tag test commands with [TEST] in the description
    finalCommand.description = testOnly ? `[TEST] ${localCommand.description}` : localCommand.description;
    finalCommand.options = options || [];
  } else {
    // Ensure description and options are removed for Context Menu types
    delete finalCommand.description;
    delete finalCommand.options;
  }


  // Calculate and set default_member_permissions (overwrites if present in basePayload)
  if (permissionsRequired?.length) {
    try {
      const resolvedPermissions = PermissionsBitField.resolve(permissionsRequired);
      finalCommand.default_member_permissions = String(resolvedPermissions);
    } catch (error) {
      console.error(`Error resolving permissions for command "${finalCommand.name}":`, error);
      finalCommand.default_member_permissions = null;
    }
  } else {
    // Ensure it's null if not specified, overwriting any potential copied value
    finalCommand.default_member_permissions = null;
  }


  // ---> Assert correct type before sending <---
  let finalCommandDataTyped: RESTPostAPIChatInputApplicationCommandsJSONBody | RESTPostAPIContextMenuApplicationCommandsJSONBody;

  if (type === typeChat) {
      finalCommandDataTyped = finalCommand as RESTPostAPIChatInputApplicationCommandsJSONBody;
  } else if (type === typeUser || type === typeMessage) {
      finalCommandDataTyped = finalCommand as RESTPostAPIContextMenuApplicationCommandsJSONBody;
  } else {
      console.error(`Invalid type encountered in commandRegistration for "${finalCommand.name}".`);
      return false;
  }


  // ---> Perform Registration/Edit <---
  const targetManager = localCommand.testOnly ? guildCmds : appCommands;
  if (!targetManager) return false;

  try {
      if (existingCommand) {
        // Compare existingCommand with the final typed payload
        if (areCommandsDifferent(existingCommand, finalCommandDataTyped)) {
          await targetManager.edit(existingCommand.id, finalCommandDataTyped);
          console.log(`Edited ${localCommand.testOnly ? 'local' : 'global'} command: ${finalCommand.name} (Type: ${ApplicationCommandType[type]})`);
        }
      } else {
        await targetManager.create(finalCommandDataTyped);
        console.log(`Registered ${localCommand.testOnly ? 'local' : 'global'} command: ${finalCommand.name} (Type: ${ApplicationCommandType[type]})`);
      }
      return true;
  } catch (error) {
      console.error(`Error creating/editing command "${finalCommand.name}" (Type: ${ApplicationCommandType[type]}):`, error);
      console.error('Payload causing error:', JSON.stringify(finalCommandDataTyped, null, 2));
      return false;
  }
}
