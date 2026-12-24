// The handler maps of a client (buttons, menus, modals, reactions) and which module registered which of their ids.

import type { Client } from 'discord.js';
import type { LoadedModule } from '../../types/moduleTypes';

/** Gives a client empty handler maps, before any module code can register on it. */
export function createHandlerMaps(client: Client): void {
  client.buttonHandlers = new Map();
  client.dropdownHandlers = new Map();
  client.modalHandlers = new Map();
  client.reactionHandlers = new Map();
  client.reactionRemoveHandlers = new Map();
}

/** The client that logs in takes the maps of the one the modules loaded with, so a handler a load hook registered answers. */
export function takeHandlerMaps(client: Client, from: Client): void {
  client.buttonHandlers = from.buttonHandlers;
  client.dropdownHandlers = from.dropdownHandlers;
  client.modalHandlers = from.modalHandlers;
  client.reactionHandlers = from.reactionHandlers;
  client.reactionRemoveHandlers = from.reactionRemoveHandlers;
}

export type HandlerMaps = { b: Set<unknown>; m: Set<unknown>; d: Set<unknown>; r: Set<unknown>; rr: Set<unknown> };

export function handlerSnapshot(client: Client): HandlerMaps {
  const c = client as any;
  return {
    b: new Set(Array.from(c.buttonHandlers?.keys() ?? [])),
    m: new Set(Array.from(c.modalHandlers?.keys() ?? [])),
    d: new Set(Array.from(c.dropdownHandlers?.keys() ?? [])),
    r: new Set(Array.from(c.reactionHandlers?.keys() ?? [])),
    rr: new Set(Array.from(c.reactionRemoveHandlers?.keys() ?? [])),
  };
}

/** Files the handlers registered since `before` under the module (the handler-id bookkeeping). */
export function fileNewHandlers(client: Client, mod: LoadedModule, before: HandlerMaps): void {
  const c = client as any;
  const bNew = (Array.from(c.buttonHandlers?.keys() ?? []) as string[]).filter(k => !before.b.has(k));
  const mNew = (Array.from(c.modalHandlers?.keys() ?? []) as string[]).filter(k => !before.m.has(k));
  const dNew = (Array.from(c.dropdownHandlers?.keys() ?? []) as string[]).filter(k => !before.d.has(k));
  const rNew = (Array.from(c.reactionHandlers?.keys() ?? []) as string[]).filter(k => !before.r.has(k));
  const rrNew = (Array.from(c.reactionRemoveHandlers?.keys() ?? []) as string[]).filter(k => !before.rr.has(k));
  for (const id of bNew) { const info = c.buttonHandlers.get(id); if (info) info._moduleName = mod.manifest.name; }
  for (const id of mNew) { const info = c.modalHandlers.get(id); if (info) info._moduleName = mod.manifest.name; }
  for (const id of dNew) { const info = c.dropdownHandlers.get(id); if (info) info._moduleName = mod.manifest.name; }
  for (const id of rNew) { const info = c.reactionHandlers.get(id); if (info) info._moduleName = mod.manifest.name; }
  for (const id of rrNew) { const infos = c.reactionRemoveHandlers.get(id); if (infos) for (const info of infos) info._moduleName = mod.manifest.name; }
  const existing = mod.registeredInteractionIds ?? { buttons: [], modals: [], dropdowns: [] };
  mod.registeredInteractionIds = {
    buttons: [...existing.buttons, ...bNew],
    modals: [...existing.modals, ...mNew],
    dropdowns: [...existing.dropdowns, ...dNew]
  };
  const existingReactions = (mod as any).registeredReactionIds ?? { reactions: [], reactionRemoves: [] };
  (mod as any).registeredReactionIds = {
    reactions: [...existingReactions.reactions, ...rNew],
    reactionRemoves: [...existingReactions.reactionRemoves, ...rrNew]
  };
}

/** Takes the handlers filed under the module off the client's maps. */
export function dropFiledHandlers(client: Client, mod: LoadedModule): { interactions: number; reactions: number } {
  const c = client as any;
  let interactions = 0;
  let reactions = 0;
  for (const id of mod.registeredInteractionIds?.buttons ?? []) if (c.buttonHandlers?.delete(id)) interactions++;
  for (const id of mod.registeredInteractionIds?.modals ?? []) if (c.modalHandlers?.delete(id)) interactions++;
  for (const id of mod.registeredInteractionIds?.dropdowns ?? []) if (c.dropdownHandlers?.delete(id)) interactions++;
  for (const id of mod.registeredReactionIds?.reactions ?? []) if (c.reactionHandlers?.delete(id)) reactions++;
  for (const id of mod.registeredReactionIds?.reactionRemoves ?? []) if (c.reactionRemoveHandlers?.delete(id)) reactions++;
  return { interactions, reactions };
}
