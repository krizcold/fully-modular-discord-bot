// The onLoad and onReady hooks of the modules the start of the bot loads. The loader runs no hook and holds no client:
// clientInitializer.ts runs them once the client that serves exists, so that is the only client a module can keep.

import type { Client } from 'discord.js';
import type { LoadedModule } from '../../types/moduleTypes';
import { bootStartOf, closeWindow, openStarts, openWindow } from './moduleCrashes';
import { fileNewHandlers, handlerSnapshot } from './moduleHandlers';
import { getModuleRegistry } from './moduleRegistry';
import { getModuleDataPath } from './pathHelpers';

const readyTaken = new WeakSet<LoadedModule>();
/** Clients of a start whose clientReady has not come yet. */
const starting = new WeakSet<Client>();
/** Modules the reloader has registered whose onLoad has not ended. */
const loading = new WeakSet<LoadedModule>();

/** Whether the caller runs this module's onReady: the first to ask after the login does, and no one after it. */
function takeReadyHook(module: LoadedModule): boolean {
  if (!module.hooks?.onReady || readyTaken.has(module)) return false;
  readyTaken.add(module);
  return true;
}

/**
 * Called in the turn clientReady is emitted. A module that listens to clientReady starts from that event, so its onReady
 * is not run as well; a copy registered later missed the event and gets onReady.
 */
export function noteClientReady(client: Client): void {
  starting.delete(client);
  for (const module of getModuleRegistry().getAllModules()) {
    if (module.events.has('clientReady')) readyTaken.add(module);
  }
}

/** The reloader is about to register this module: runReadyHooks leaves it alone until its onLoad has ended. */
export function beginHotLoad(module: LoadedModule): void {
  loading.add(module);
}

/** The module's onLoad has ended. Whether the reloader runs its onReady now; before the login runReadyHooks does it. */
export function endHotLoad(client: Client, module: LoadedModule): boolean {
  loading.delete(module);
  return !starting.has(client) && takeReadyHook(module);
}

/** Runs a hook inside the module's boot start window while that start is open; the handlers it registers are filed under the module. */
async function runHook(client: Client, module: LoadedModule, hook: 'onLoad' | 'onReady'): Promise<void> {
  const fn = module.hooks?.[hook];
  if (!fn) return;
  const name = module.manifest.name;
  const handed = bootStartOf(name);
  const start = handed && openStarts.get(name) === handed ? handed : null;
  const before = handlerSnapshot(client);
  if (start) openWindow(start);
  try {
    await fn({ client, manifest: module.manifest, modulePath: module.path, dataPath: getModuleDataPath(name) });
  } catch (error) {
    console.error(`[ModuleLoader] ${hook} hook failed for ${name}:`, error);
  } finally {
    if (start) closeWindow(start);
  }
  fileNewHandlers(client, module, before);
}

/** The onLoad of each module the start loaded, in load order, before their commands and events are registered. */
export async function runLoadHooks(client: Client, modules: LoadedModule[]): Promise<void> {
  starting.add(client);
  for (const module of modules) await runHook(client, module, 'onLoad');
}

/** After the login: the onReady of each registered module that has not had it and is not being loaded. */
export async function runReadyHooks(client: Client): Promise<void> {
  const registry = getModuleRegistry();
  for (const module of registry.getAllModules()) {
    // A reload during an earlier hook replaced this copy.
    if (registry.getModule(module.manifest.name) !== module) continue;
    if (!loading.has(module) && takeReadyHook(module)) await runHook(client, module, 'onReady');
  }
}
