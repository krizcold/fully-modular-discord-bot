/**
 * IPC Toggle Handler
 *
 * Handles component:toggle and component:list IPC messages from the web server process.
 * A toggle immediately registers/unregisters commands, events, and panels at runtime.
 *
 * Also exports applyComponentToggleState() for use after hot-reload
 * to re-disable components that should stay off.
 */

import { ApplicationCommandType, Client } from 'discord.js';
import { getModuleRegistry } from './moduleRegistry';
import { getModuleEventManager } from './moduleEventManager';
import { extractModuleNameFromPanel, getPanelManager } from './panelManager';
import getLocalCommands from './getLocalCommands';
import { resolveClientApplication } from './clientApplication';
import { LoadedModule } from '../../types/moduleTypes';
import { maintenanceIpcRefusal } from './maintenance';
import { componentConfigPath, getLastAppliedDisabledCommands, readConfigFile, setLastAppliedDisabledCommands } from './appStoreConfigFile';
import { onSharedApplied } from './dataManager';
import { onIpcMessage } from '../../../utils/ipcRouter';
import { isStaffTool } from './modTools';
import { startOfPanel, type PanelStart } from './moduleHandlers';
import { isCommandRunnable } from './commandGate';
import { INTERNAL_MODULE, commandKey, componentKey, moduleOfCommand, ownerText, parseComponentKey, type ComponentType } from './componentKey';
import { partsOfModule } from './componentList';

const componentConfigKey = 'global/appstore/component-config.json';

let clientRef: Client | null = null;

let lastAppliedDisabled: Record<string, false> | null = null;

// NB6 decision 62: the event and panel keys this process last applied as disabled; null before the boot applied a set.
let appliedDisabled: Record<string, false> | null = null;

// One chain per key, so a local toggle and the shared hook of one part run one after the other; commands of one name
// share a chain, as they can share an entry on Discord.
const toggleChains = new Map<string, Promise<void>>();

function chainToggle(key: string, run: () => Promise<void>): Promise<void> {
  const next = (toggleChains.get(key) ?? Promise.resolve()).then(run).catch(() => undefined);
  toggleChains.set(key, next);
  void next.finally(() => { if (toggleChains.get(key) === next) toggleChains.delete(key); });
  return next;
}

const isEventOrPanel = (key: string): boolean => {
  const type = parseComponentKey(key)?.type;
  return type === 'event' || type === 'panel';
};

function eventAndPanelKeys(set: Record<string, false>): Record<string, false> {
  const out: Record<string, false> = {};
  for (const key of Object.keys(set)) if (isEventOrPanel(key)) out[key] = false;
  return out;
}

/**
 * Read component-config.json and return disabled entries; on a read error, the last applied entries.
 */
function loadDisabledComponents(): Record<string, false> {
  const read = readConfigFile(componentConfigPath());
  if (!read.ok) {
    if (lastAppliedDisabled) {
      console.error(`[Toggle] component-config.json cannot be read, keeping the last applied disabled set: ${read.error}`);
      return lastAppliedDisabled;
    }
    console.error(`[Toggle] component-config.json cannot be read and no disabled set was applied yet: disabled events and panels stay on until it is fixed: ${read.error}`);
    return {};
  }
  const disabled: Record<string, false> = {};
  for (const [key, value] of Object.entries(read.config)) {
    if (value === false) disabled[key] = false;
  }
  lastAppliedDisabled = disabled;
  return disabled;
}

function recordAppliedToggle(moduleName: string, componentType: ComponentType, name: string, enabled: boolean): void {
  const key = componentKey(moduleName, componentType, name);
  if (componentType === 'command') {
    const current = getLastAppliedDisabledCommands();
    if (!current) return;
    const next = new Set(current);
    if (enabled) next.delete(key); else next.add(key);
    setLastAppliedDisabledCommands(next);
    return;
  }
  if (appliedDisabled && isEventOrPanel(key)) appliedDisabled = withKey(appliedDisabled, key, enabled);
  if (!lastAppliedDisabled) return;
  lastAppliedDisabled = withKey(lastAppliedDisabled, key, enabled);
}

function withKey(set: Record<string, false>, key: string, enabled: boolean): Record<string, false> {
  const next = { ...set };
  if (enabled) delete next[key]; else next[key] = false;
  return next;
}

/**
 * NB6 decisions 55 and 62: once the applier wrote component-config.json from another machine's row, each event and
 * panel whose state differs from the set this process last applied is toggled to match, on its key's chain. Commands
 * are left alone: their list on Discord is one per application, and the machine whose route ran the toggle changed it.
 */
export function reapplyComponentToggles(): Promise<void> {
  if (!appliedDisabled) return Promise.resolve();
  const now = eventAndPanelKeys(loadDisabledComponents());
  const before = appliedDisabled;
  const runs: Promise<void>[] = [];
  for (const key of [...new Set([...Object.keys(before), ...Object.keys(now)])]) {
    const enabled = !(key in now);
    if (enabled === !(key in before)) continue;
    const { module: moduleName, type: componentType, name } = parseComponentKey(key)!;
    runs.push(chainToggle(key, async () => {
      const result = componentType === 'event' ? await toggleEvent(moduleName, name, enabled) : await togglePanel(moduleName, name, enabled);
      // A toggle that did not switch leaves the key as it was applied, so the next hook tries it again.
      // With its module gone there is nothing to switch on, and the module's next load reads the file.
      const gone = enabled && moduleName !== INTERNAL_MODULE && !getModuleRegistry().getModule(moduleName);
      if ((result.success || result.switched || gone) && appliedDisabled) appliedDisabled = withKey(appliedDisabled, key, enabled);
    }));
  }
  return Promise.all(runs).then(() => undefined);
}

// ─── Toggle Handlers ───

function leftInTestMode(commandName: string, enabled: boolean): { success: true; message: string } {
  console.log(`[Toggle] Switched ${enabled ? 'on' : 'off'} global command ${commandName} in test mode; its Discord entry is left for the next registration outside test mode`);
  return { success: true, message: `Command "${commandName}" is switched ${enabled ? 'on' : 'off'}; in test mode its global Discord entry is left for the next registration outside test mode` };
}

function skippedByRegistration(commandName: string): { success: true; message: string } {
  console.log(`[Toggle] Switched off command ${commandName}; registration skips it, so it has no Discord entry of its own`);
  return { success: true, message: `Command "${commandName}" is switched off; registration skips it, so it has no Discord entry of its own` };
}

type CommandToggleResult = { success: boolean; error?: string; message?: string };

function kindOfCommand(command: any): string {
  const kind = command.type === ApplicationCommandType.User ? 'Right-click command on members'
    : command.type === ApplicationCommandType.Message ? 'Right-click command on messages' : 'Slash command';
  return command.testOnly ? `${kind} in the test server` : kind;
}

/** Switches every command the key names: a module can have a slash and a right-click command of one name. */
export async function toggleCommand(
  client: Client,
  moduleName: string,
  commandName: string,
  enabled: boolean
): Promise<CommandToggleResult> {
  try {
    const { entryOf } = await import('../events/clientReady/registerCommands');
    const localCommands = getLocalCommands();
    const named = localCommands.filter((c: any) => commandKey(c) === componentKey(moduleName, 'command', commandName));
    const commandDefs = named.filter((c: any, i: number) => named.findIndex((o: any) => entryOf(o) === entryOf(c)) === i);
    if (commandDefs.length < 2) return await toggleOneCommand(client, moduleName, commandName, commandDefs[0] ?? null, localCommands, enabled);

    const failures: string[] = [];
    const messages: string[] = [];
    for (const commandDef of commandDefs) {
      const result = await toggleOneCommand(client, moduleName, commandName, commandDef, localCommands, enabled);
      if (!result.success) failures.push(`${kindOfCommand(commandDef)}: ${result.error}`);
      else if (result.message) messages.push(`${kindOfCommand(commandDef)}: ${result.message}`);
    }
    if (failures.length > 0) return { success: false, error: [...failures, ...messages].join('; ') };
    return messages.length > 0 ? { success: true, message: messages.join('; ') } : { success: true };
  } catch (error: any) {
    return { success: false, error: error.message || String(error) };
  }
}

async function toggleOneCommand(
  client: Client,
  moduleName: string,
  commandName: string,
  commandDef: any,
  localCommands: any[],
  enabled: boolean
): Promise<CommandToggleResult> {
  try {
    const guildId = process.env.GUILD_ID;
    // Test commands go through the application-commands REST API scoped to
    // guildId, NOT a cached Guild object: the test guild may be absent from the
    // cache, and a cache lookup here would silently fall back to
    // the GLOBAL registry (see registerCommands.ts).
    const appCommands = (await resolveClientApplication(client))?.commands;
    if (!appCommands) return { success: false, error: 'Command manager not available' };

    if (isStaffTool(commandDef)) {
      const { syncModTools } = await import('../events/clientReady/registerCommands');
      const synced = await syncModTools(client, commandDef.type, commandDef, enabled);
      if (!synced.ok) {
        return { success: false, error: synced.error ?? `The Mod Tools entry on Discord was not updated for "${commandName}" (see the bot log)` };
      }
      console.log(`[Toggle] Applied the Mod Tools layout for staff tool: ${commandName}`);
      return { success: true };
    }

    const isOff = (c: any): boolean => {
      const gate = isCommandRunnable(c);
      return !gate.runnable && gate.reason === 'disabled';
    };

    if (enabled) {
      // RE-REGISTER with Discord
      if (!commandDef) {
        return { success: false, error: `Command definition not found for "${commandName}"` };
      }

      const { otherHolderOfEntry, registerOneCommand, skipCommand, testModeLeavesGlobal } = await import('../events/clientReady/registerCommands');
      if (testModeLeavesGlobal(commandDef)) return leftInTestMode(commandName, true);
      const other = otherHolderOfEntry(commandDef, localCommands, isOff);
      if (other && !skipCommand(commandDef) && localCommands.indexOf(other) < localCommands.indexOf(commandDef)) {
        const kept = await registerOneCommand(client, other);
        if (!kept.success) return kept;
        const message = `Command "${commandName}" of ${ownerText(moduleName)} is switched on, but ${ownerText(moduleOfCommand(other))} has a command of that name that is on too, and that one runs`;
        console.log(`[Toggle] ${message}`);
        return { success: true, message };
      }
      const registered = await registerOneCommand(client, commandDef);
      if (!registered.success) return registered;
      console.log(`[Toggle] Registered command: ${commandName}`);
      return { success: true };
    } else {
      // UNREGISTER from Discord
      const { otherHolderOfEntry, registerOneCommand, testModeLeavesGlobal, skipCommand } = await import('../events/clientReady/registerCommands');
      if (testModeLeavesGlobal(commandDef)) return leftInTestMode(commandName, false);
      if (commandDef && skipCommand(commandDef)) {
        return skippedByRegistration(commandName);
      }
      const other = otherHolderOfEntry(commandDef ?? { name: commandName, _moduleName: moduleName }, localCommands, isOff);
      if (other) {
        const owner = ownerText(moduleOfCommand(other));
        const kept = await registerOneCommand(client, other);
        if (!kept.success) {
          return { success: false, error: `Command "${commandName}" of ${ownerText(moduleName)} is stored as switched off, but its entry on Discord was not changed to the command of that name of ${owner}: ${kept.error}` };
        }
        const message = `Command "${commandName}" of ${ownerText(moduleName)} is switched off; its entry on Discord stays for the command of that name of ${owner}`;
        console.log(`[Toggle] ${message}`);
        return { success: true, message };
      }
      const commandType = commandDef?.type ?? 1; // ChatInput default
      const isTestOnly = commandDef?.testOnly === true;

      // Fetch current commands to find the ID
      const commands = isTestOnly && guildId
        ? await appCommands.fetch({ guildId })
        : await appCommands.fetch();

      const existing = commands?.find(
        (cmd: any) => cmd.name === commandName && cmd.type === commandType
      );

      if (existing) {
        if (isTestOnly && guildId) {
          await appCommands.delete(existing.id, guildId);
        } else {
          await appCommands.delete(existing.id);
        }
        console.log(`[Toggle] Unregistered command: ${commandName}`);
      }
      return { success: true };
    }
  } catch (error: any) {
    return { success: false, error: error.message || String(error) };
  }
}

/** `switched`: the component is in the state asked for, though the answer is a failure. */
type ToggleResult = { success: boolean; error?: string; switched?: true };

async function toggleEvent(
  moduleName: string,
  eventName: string,
  enabled: boolean
): Promise<ToggleResult> {
  const eventManager = getModuleEventManager();
  const registry = getModuleRegistry();

  if (enabled) {
    // Re-attach from stored module event handlers
    const module = registry.getModule(moduleName);
    if (!module) return { success: false, error: `Module ${moduleName} not loaded` };

    if (eventManager.hasEventListeners(moduleName, eventName)) {
      console.log(`[Toggle] ${moduleName}:${eventName} is already attached`);
      return { success: true };
    }

    const handlers = module.events.get(eventName);
    if (!handlers || handlers.length === 0) {
      return { success: false, error: `No handlers for event ${eventName} in ${moduleName}` };
    }

    for (const handler of handlers) {
      if (typeof handler === 'function') {
        eventManager.registerListener(moduleName, eventName, handler);
      }
    }
    console.log(`[Toggle] Re-attached ${handlers.length} listener(s) for ${moduleName}:${eventName}`);
    return { success: true };
  } else {
    const removed = eventManager.removeEventListeners(moduleName, eventName);
    console.log(`[Toggle] Detached ${removed} listener(s) for ${moduleName}:${eventName}`);
    return { success: true };
  }
}

// Disabled panel definitions by key (so they can be re-registered on enable), each with its module's copy at the switch-off; the framework's have none
const disabledPanelCache: Map<string, { panel: any; copy: LoadedModule | undefined }> = new Map();

const moduleOfPanel = (panel: any): string => extractModuleNameFromPanel(panel) ?? INTERNAL_MODULE;

/** Unregisters the module's panel and keeps its definition; false when it is not registered. Another module's panel of the same id stays. */
function takePanelOff(moduleName: string, panelId: string): boolean {
  const panelManager = getPanelManager();
  const panel = panelManager.getPanel(panelId);
  if (!panel || moduleOfPanel(panel) !== moduleName) return false;
  disabledPanelCache.set(componentKey(moduleName, 'panel', panelId), { panel, copy: getModuleRegistry().getModule(moduleName) });
  panelManager.unregisterPanel(panelId);
  return true;
}

const PANEL_START_LIMIT_MS = 5_000;

/** The answer for a panel that is registered: how its start went, or that it cannot be confirmed. */
async function answerStart(panel: any, start: PanelStart): Promise<ToggleResult> {
  const switched = (error: string): ToggleResult => ({ success: false, switched: true, error });
  let failure: string | undefined;
  if (start instanceof Promise) {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<'late'>(resolve => { timer = setTimeout(() => resolve('late'), PANEL_START_LIMIT_MS); });
    const ended = await Promise.race([start.then(reason => ({ reason })), limit]);
    clearTimeout(timer);
    if (getPanelManager().getPanel(panel.id) !== panel) return switched(`Panel ${panel.id} was switched on, but it was unloaded or registered again before its start was confirmed`);
    if (ended === 'late') return switched(`Panel ${panel.id} is switched on, but can't confirm its start: it had not finished after ${PANEL_START_LIMIT_MS / 1000} seconds`);
    failure = ended.reason;
  } else {
    failure = start;
  }
  return failure === undefined ? { success: true } : switched(`Panel ${panel.id} is switched on, but its start failed: ${failure}`);
}

function switchPanelOn(panel: any, from = ''): Promise<ToggleResult> {
  const start = getPanelManager().registerPanel(panel);
  console.log(`[Toggle] Re-registered panel: ${panel.id}${from}`);
  return answerStart(panel, start);
}

async function togglePanel(
  moduleName: string,
  panelId: string,
  enabled: boolean
): Promise<ToggleResult> {
  if (enabled) {
    const registry = getModuleRegistry();
    const standing: any = getPanelManager()?.getPanel(panelId);
    if (standing && moduleOfPanel(standing) !== moduleName) {
      return { success: false, error: `Panel ${panelId} of ${ownerText(moduleName)} was not registered: ${ownerText(moduleOfPanel(standing))} has a panel with that id` };
    }
    // Try the disabled cache first (works for both internal and module panels), unless its module was unloaded or reloaded since
    const key = componentKey(moduleName, 'panel', panelId);
    const cached = disabledPanelCache.get(key);
    disabledPanelCache.delete(key);
    if (cached && registry.getModule(moduleName) === cached.copy) {
      return switchPanelOn(cached.panel, ' (from cache)');
    }

    // Fallback: try the module registry
    const module = registry.getModule(moduleName);
    if (module) {
      const panelDef = module.panels.find((p: any) => p.id === panelId);
      if (panelDef) {
        return switchPanelOn(panelDef);
      }
    }

    // A settings panel is not among its module's panels; the reload of the module registered a new one
    if (standing) {
      console.log(`[Toggle] Panel ${panelId} is already registered`);
      return answerStart(standing, startOfPanel(standing));
    }

    return { success: false, error: `Panel ${panelId} definition not found` };
  } else {
    let removed = false;
    try {
      removed = takePanelOff(moduleName, panelId);
    } catch { /* panelManager may not exist */ }
    console.log(`[Toggle] ${removed ? 'Unregistered panel' : 'Switched off a panel that was not registered'}: ${panelId}`);
    return { success: true };
  }
}

// ─── IPC Setup ───

let unhook: (() => void) | null = null;

export function setupToggleIPCHandlers(client: Client): void {
  unhook ??= onSharedApplied(componentConfigKey, () => { void reapplyComponentToggles(); });
  if (!process.send) {
    console.warn('[IPCToggleHandler] process.send not available');
    return;
  }

  clientRef = client;
  console.log('[IPCToggleHandler] Setting up IPC handlers for component toggle');

  onIpcMessage((message: any) => {
    if (!message || typeof message !== 'object') return;
    if (!clientRef) return;

    const { type, requestId, data } = message;
    if (type === 'component:list' && requestId) {
      answerList(requestId);
      return;
    }
    if (type !== 'component:toggle' || !requestId) return;
    const refusal = maintenanceIpcRefusal(type);
    if (refusal) {
      process.send!({ requestId, data: refusal });
      return;
    }

    void chainToggle(data?.componentType === 'command' ? `command:${data.name}` : componentKey(data?.module, data?.componentType, data?.name), () => applyToggle(requestId, data));
  });
}

/** The parts of every module this process has loaded now. */
function answerList(requestId: string): void {
  try {
    process.send!({ requestId, data: { success: true, modules: getModuleRegistry().getAllModules().map(partsOfModule) } });
  } catch (error: any) {
    process.send!({ requestId, data: { success: false, error: error.message || String(error) } });
  }
}

async function applyToggle(requestId: string, data: any): Promise<void> {
    if (!clientRef) return;
    try {
      const { module: moduleName, componentType, name, enabled } = data;
      let response: any;

      switch (componentType) {
        case 'command':
          response = await toggleCommand(clientRef, moduleName, name, enabled);
          break;
        case 'event':
          response = await toggleEvent(moduleName, name, enabled);
          break;
        case 'panel':
          response = await togglePanel(moduleName, name, enabled);
          break;
        default:
          response = { success: false, error: `Unknown component type: ${componentType}` };
      }

      if (response?.success || response?.switched) recordAppliedToggle(moduleName, componentType, name, enabled);
      process.send!({ requestId, data: response });
    } catch (error: any) {
      process.send!({
        requestId,
        data: { success: false, error: error.message || String(error) }
      });
    }
}

// ─── Hot-Reload Compatibility ───

/**
 * After a module is hot-reloaded, re-apply disabled state for its components.
 * Commands are handled by registerCommands (already reads config).
 * This handles events and panels.
 */
export async function applyComponentToggleState(
  client: Client,
  module: LoadedModule
): Promise<void> {
  const disabled = loadDisabledComponents();
  const moduleName = module.manifest.name;
  // A load follows the file, whatever was switched while the module had no loaded copy.
  if (appliedDisabled) {
    const own = (key: string) => parseComponentKey(key)?.module === moduleName;
    appliedDisabled = Object.fromEntries([
      ...Object.entries(appliedDisabled).filter(([key]) => !own(key)), ...Object.entries(eventAndPanelKeys(disabled)).filter(([key]) => own(key)),
    ]);
  }

  for (const key of Object.keys(disabled)) {
    const part = parseComponentKey(key);
    if (!part || part.module !== moduleName) continue;
    const keyName = part.name;

    switch (part.type) {
      case 'event':
        getModuleEventManager().removeEventListeners(moduleName, keyName);
        console.log(`[Toggle] Re-applied disabled state for event ${moduleName}:${keyName}`);
        break;
      case 'panel':
        try {
          if (takePanelOff(moduleName, keyName)) console.log(`[Toggle] Re-applied disabled state for panel ${keyName}`);
        } catch { /* ignore */ }
        break;
      // Commands handled by registerCommands; no action needed here
    }
  }
}

/**
 * On boot, apply disabled states for ALL components (internal + module).
 * Called after panels and module events are registered, before clientReady.
 * Commands are handled separately by registerCommands on clientReady.
 */
export function applyAllDisabledStatesOnBoot(): void {
  const disabled = loadDisabledComponents();
  appliedDisabled = eventAndPanelKeys(disabled);
  let count = 0;

  for (const key of Object.keys(disabled)) {
    const part = parseComponentKey(key);
    if (!part) continue;
    const { module: moduleName, name: keyName } = part;

    switch (part.type) {
      case 'event':
        // Only works for module events (tracked by moduleEventManager)
        if (moduleName !== INTERNAL_MODULE) {
          const removed = getModuleEventManager().removeEventListeners(moduleName, keyName);
          if (removed > 0) count++;
        }
        break;
      case 'panel':
        // Works for all panels (internal + module)
        try {
          if (takePanelOff(moduleName, keyName)) count++;
        } catch { /* ignore */ }
        break;
    }
  }

  if (count > 0) {
    console.log(`[Toggle] Applied ${count} disabled component state(s) on boot`);
  }
}
