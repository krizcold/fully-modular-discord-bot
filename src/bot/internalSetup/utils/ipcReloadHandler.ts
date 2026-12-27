/**
 * IPC Reload Handler
 *
 * Handles module reload IPC messages from the Web-UI process.
 * Runs in the bot process where the Discord client lives.
 * Uses the same { type, requestId, data } → { requestId, data } pattern as ipcPanelHandler.
 */

import { Client } from 'discord.js';
import { reloadModule, reloadModules, unloadModuleFromMemory } from './moduleReloader';
import { getModuleRegistry } from './moduleRegistry';
import { reRegisterSlashCommands } from './commandUtils';
import { maintenanceIpcRefusal } from './maintenance';
import { applyModuleChange, applyModuleChanges, type ModuleChange } from './moduleApply';
import { onIpcMessage } from '../../../utils/ipcRouter';

let clientRef: Client | null = null;

/** NB6 decisions 44, 58 and 61: the web UI's publish landed; the change this machine makes to apply the row. */
const changeOf = (data: any): ModuleChange => ({
  module: data.module,
  to: data.to,
  source: typeof data.staged === 'string' ? data.staged : 'rows',
  displaced: 'backups',
  reason: data.reason === 'install' || data.reason === 'update' || data.reason === 'uninstall' ? data.reason : 'remote',
  tag: data.tag ?? null,
  version: data.version ?? null,
  updatedBy: data.updatedBy ?? null,
});

const failure = (error: any) => ({ success: false, error: error?.message || String(error) });

/**
 * Set up IPC message handlers for module hot-reload.
 * Must be called after the Discord client is created.
 */
export function setupReloadIPCHandlers(client: Client): void {
  if (!process.send) {
    console.warn('[IPCReloadHandler] process.send not available; IPC handlers not registered');
    return;
  }

  clientRef = client;
  console.log('[IPCReloadHandler] Setting up IPC handlers for module hot-reload');

  onIpcMessage(async (message: any) => {
    if (!message || typeof message !== 'object') return;
    if (!clientRef) return;

    const { type, requestId, data } = message;
    if (!type || !requestId) return;

    // Only handle module/commands-related messages
    if (!type.startsWith('module:') && type !== 'commands:reregister') return;
    const refusal = maintenanceIpcRefusal(type);
    if (refusal) {
      process.send!({ requestId, data: refusal });
      return;
    }

    try {
      let response: any;

      switch (type) {
        case 'module:reload': {
          const result = await reloadModule(clientRef, data.moduleName);
          response = result;
          break;
        }

        case 'module:reload-all': {
          const result = await reloadModules(clientRef, data.moduleNames);
          response = result;
          break;
        }

        case 'module:load': {
          // Load a newly installed module into memory (fresh install, not reload)
          const loadResult = await reloadModule(clientRef, data.moduleName);
          response = loadResult;
          break;
        }

        case 'module:apply': {
          response = await applyModuleChange(changeOf(data));
          break;
        }

        case 'module:apply-all': {
          const results = await applyModuleChanges(data.changes.map(changeOf));
          response = { results: results.map(r => (r.status === 'fulfilled' ? r.value : failure(r.reason))) };
          break;
        }

        case 'module:unload': {
          // Unload a module from memory (uninstall)
          const unloadResult = await unloadModuleFromMemory(clientRef, data.moduleName);
          response = unloadResult;
          break;
        }

        case 'module:list-loaded': {
          const registry = getModuleRegistry();
          const modules = registry.getAllModules().map(m => ({
            name: m.manifest.name,
            displayName: m.manifest.displayName,
            version: m.manifest.version,
            path: m.path,
            commands: m.commands.length,
            events: m.events.size,
            panels: m.panels.length,
            commandDetails: (m.commands || []).map((cmd: any) => ({
              name: cmd.name,
              type: cmd.type === 2 ? 'User' : cmd.type === 3 ? 'Message' : 'ChatInput',
            })),
          }));
          response = { success: true, modules };
          break;
        }

        case 'commands:reregister': {
          try {
            const result = await reRegisterSlashCommands(clientRef);
            response = result
              ? { success: true, ...(result.note ? { note: result.note } : {}) }
              : { success: false, error: 'commands were not registered; see the bot log' };
          } catch (err: any) {
            response = { success: false, error: err.message || String(err) };
          }
          break;
        }

        default:
          return; // Unknown type, let other handlers deal with it
      }

      process.send!({ requestId, data: response });
    } catch (error: any) {
      process.send!({ requestId, data: failure(error) });
    }
  });
}
