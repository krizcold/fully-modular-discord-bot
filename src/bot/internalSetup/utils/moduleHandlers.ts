// The handler maps of a client (buttons, menus, modals, reactions) and which module each of their handlers belongs to.

import { AsyncLocalStorage } from 'async_hooks';
import type { Client } from 'discord.js';

/** Gives a client empty handler maps, before any module code can register on it. */
export function createHandlerMaps(client: Client): void {
  client.buttonHandlers = new Map();
  client.dropdownHandlers = new Map();
  client.modalHandlers = new Map();
  client.reactionHandlers = new Map();
  client.reactionRemoveHandlers = new Map();
}

const running = new AsyncLocalStorage<string>();

/**
 * Runs a module's code: every handler registered in it belongs to that module, also after an await and in a timer it
 * sets. With no name, fn runs under the module already in scope, if any.
 */
export function runAsModule<T>(module: string | null | undefined, fn: () => T): T {
  return module ? running.run(module, fn) : fn();
}

/** The module a handler registered here belongs to; undefined in the framework's own code. */
export function runningModule(): string | undefined {
  return running.getStore();
}

/** Takes the module's handlers off the client's maps and counts them; those of every other owner stay. */
export function dropModuleHandlers(client: Client, module: string): { interactions: number; reactions: number } {
  const drop = (handlers: Map<string, { _moduleName?: string }> | undefined): number => {
    let dropped = 0;
    for (const [id, info] of handlers ?? []) {
      if (info._moduleName !== module) continue;
      handlers!.delete(id);
      dropped++;
    }
    return dropped;
  };
  const interactions = drop(client.buttonHandlers) + drop(client.modalHandlers) + drop(client.dropdownHandlers);
  let reactions = drop(client.reactionHandlers);
  for (const [id, infos] of client.reactionRemoveHandlers ?? []) {
    const kept = infos.filter(info => info._moduleName !== module);
    if (kept.length === infos.length) continue;
    reactions += infos.length - kept.length;
    if (kept.length > 0) client.reactionRemoveHandlers.set(id, kept);
    else client.reactionRemoveHandlers.delete(id);
  }
  return { interactions, reactions };
}
