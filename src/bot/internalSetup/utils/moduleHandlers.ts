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

/** What the register functions write on a handler. */
export interface HandlerOwner {
  _moduleName?: string;
  /** The panel whose `initialize` registered it. */
  _panel?: object;
  /** The copy of the module whose code registered it. */
  _copy?: ModuleCopy;
}

/** One load of a module; ended once it is unloaded or another load took its place. */
export interface ModuleCopy {
  ended: boolean;
}

interface Turn {
  owner: HandlerOwner;
  /** The copy of the module whose code runs; none for a name no loaded module has. */
  copy?: ModuleCopy;
}

const running = new AsyncLocalStorage<Turn | undefined>();

/** The run of each registered panel's `initialize` that may still register; an earlier one, or one of a panel that was taken away, may not. */
const panelRuns = new WeakMap<object, Turn>();

/** Why a panel's `initialize` failed, or undefined; for one that waits, a promise of that, which never rejects. */
export type PanelStart = string | undefined | Promise<string | undefined>;

interface PanelToStart {
  id: string;
  initialize?: (client: Client) => unknown;
}

const panelStarts = new WeakMap<object, PanelStart>();
const panelCopies = new WeakMap<object, ModuleCopy | undefined>();

const copyOfLoaded = new WeakMap<object, ModuleCopy>();

/** The last registered copy of each module; an ended one stays, so a turn that begins after the unload is refused too. */
const lastCopies = new Map<string, ModuleCopy>();

/** The copy in scope while it is not ended (it may still be loading, beside the copy it replaces), else the registered one. */
export function copyFor(module: string | null | undefined): ModuleCopy | undefined {
  if (!module) return undefined;
  const outer = running.getStore();
  if (outer?.owner._moduleName === module && outer.copy && !outer.copy.ended) return outer.copy;
  return lastCopies.get(module);
}

/**
 * Runs a module's code: every handler registered in it belongs to that module, also after an await and in a timer it
 * sets, until the copy of the module that is loaded now is unloaded or replaced; from then on the code registers none.
 * With no name, fn runs under the module already in scope, if any. `copy` is the one fn is code of, for a caller that
 * looked fn up before an await.
 */
export function runAsModule<T>(module: string | null | undefined, fn: () => T, copy = copyFor(module)): T {
  return module ? running.run({ owner: { _moduleName: module }, copy }, fn) : fn();
}

/** Runs the framework's own work outside the module whose code asked for it, such as a module's command that reloads the module. */
export function outsideModules<T>(fn: () => T): T {
  return running.run(undefined, fn);
}

/** Loads a module as runAsModule runs its code; what the files start belongs to the copy that is being loaded, and ends with a load that fails. */
export async function loadAsModule<T extends object>(module: string, load: () => Promise<T>): Promise<T> {
  const copy: ModuleCopy = { ended: false };
  try {
    const loaded = await running.run({ owner: { _moduleName: module }, copy }, load);
    copyOfLoaded.set(loaded, copy);
    return loaded;
  } catch (error) {
    copy.ended = true;
    throw error;
  }
}

/** The registry holds this loaded module under the name from now on; the copy before it is ended. */
export function moduleRegistered(module: string, loaded: { panels?: object[] }): void {
  const known = copyOfLoaded.get(loaded);
  const copy = known && !known.ended ? known : { ended: false };
  copyOfLoaded.set(loaded, copy);
  // A panel object that another module's file gives can be the one the copy before had.
  for (const panel of loaded.panels ?? []) if (panel) panelCopies.set(panel, copy);
  if (lastCopies.get(module) !== copy) endModuleCopy(module);
  lastCopies.set(module, copy);
}

/** The module is unloaded: code of it that still runs registers no handler. */
export function endModuleCopy(module: string): void {
  const copy = lastCopies.get(module);
  if (copy) copy.ended = true;
}

/** Notes the module's copy a panel is registered with. One that names no module is of the code that registers it, or stays with the copy it had when that runs in no module. */
export function panelRegistered(panel: object, module: string | null | undefined): void {
  panelCopies.set(panel, copyFor(module || runningModule()) ?? panelCopies.get(panel));
}

/** The copy of the module the panel was registered with. */
export function copyOfPanel(panel: object): ModuleCopy | undefined {
  return panelCopies.get(panel);
}

/**
 * Runs a panel's `initialize` as runAsModule does; the handlers it registers belong to the panel as well. A failure is
 * logged after `what` and answered, also one that comes after an await.
 */
export function startPanel(client: Client, panel: PanelToStart, module: string | null | undefined, what: string): PanelStart {
  const failed = (error: unknown): string => {
    console.error(`${what}:`, error);
    return (error instanceof Error && error.message) || String(error);
  };
  let start: PanelStart;
  if (typeof panel.initialize === 'function') {
    const name = module || runningModule();
    const run: Turn = { owner: { _moduleName: name, _panel: panel }, copy: copyFor(name) };
    panelRuns.set(panel, run);
    try {
      const returned: unknown = running.run(run, () => panel.initialize!(client));
      if (typeof (returned as PromiseLike<unknown> | undefined)?.then === 'function') start = Promise.resolve(returned).then(() => undefined, failed);
    } catch (error) {
      start = failed(error);
    }
  }
  panelStarts.set(panel, start);
  return start;
}

/** What the last start of the panel answered. */
export function startOfPanel(panel: object): PanelStart {
  return panelStarts.get(panel);
}

/** The module a handler registered here belongs to; undefined in the framework's own code. */
export function runningModule(): string | undefined {
  return running.getStore()?.owner._moduleName;
}

/** Whether the code that runs here is of a panel or a module's copy that is gone; if so, one line says what was not done. */
function turnEnded(done: 'registered' | 'removed'): boolean {
  const turn = running.getStore();
  const [what, does] = done === 'registered' ? ['A handler', 'registers it'] : ['Handlers', 'removes them'];
  const was = done === 'registered' ? 'was' : 'were';
  const panel = turn?.owner._panel as { id?: string } | undefined;
  if (panel && panelRuns.get(panel) !== turn) {
    console.log(`[Panels] ${what} of panel ${panel.id} ${was} not ${done}: since its initialize began, the panel was switched off, unloaded or registered again`);
    return true;
  }
  if (turn?.copy?.ended) {
    console.log(`[Modules] ${what} of module ${turn.owner._moduleName} ${was} not ${done}: since the code that ${does} began, the module was unloaded or reloaded`);
    return true;
  }
  return false;
}

/** The owner to write on a handler registered here; null when the handler must not be registered, because its panel or its module's copy is gone. */
export function handlerOwner(): HandlerOwner | null {
  if (turnEnded('registered')) return null;
  const turn = running.getStore();
  return { ...turn?.owner, ...(turn?.copy ? { _copy: turn.copy } : {}) };
}

/** False for code whose panel or module's copy is gone: the handlers that stand under its module's name are not its own. */
export function mayRemoveHandlers(): boolean {
  return !turnEnded('removed');
}

/**
 * False for code of a module's copy that is gone, also one whose load failed: the panel that stands under the id may be
 * another copy's. Code that runs in no module, such as a collector's callback, is judged by the copy `panel` was last
 * registered with.
 */
export function mayChangePanel(id: string, done: 'registered' | 'unregistered', panel?: object): boolean {
  const turn = running.getStore();
  if (!turn && panel && panelCopies.get(panel)?.ended) {
    console.log(`[Modules] Panel ${id} was not ${done}: since it was last registered, its module was unloaded or reloaded`);
    return false;
  }
  if (!turn?.copy?.ended) return true;
  console.log(`[Modules] Panel ${id} was not ${done}: since the code of module ${turn.owner._moduleName} that asked for it began, the module was unloaded or reloaded, or its load failed`);
  return false;
}

function dropHandlers(client: Client, owned: (info: HandlerOwner) => boolean): { interactions: number; reactions: number } {
  const drop = (handlers: Map<string, HandlerOwner> | undefined): number => {
    let dropped = 0;
    for (const [id, info] of handlers ?? []) {
      if (!owned(info)) continue;
      handlers!.delete(id);
      dropped++;
    }
    return dropped;
  };
  const interactions = drop(client.buttonHandlers) + drop(client.modalHandlers) + drop(client.dropdownHandlers);
  let reactions = drop(client.reactionHandlers);
  for (const id of [...(client.reactionRemoveHandlers?.keys() ?? [])]) reactions += dropRemovedReactions(client, id, owned);
  return { interactions, reactions };
}

/** Takes the owned removed-reaction handlers of one message off the client and counts them. */
export function dropRemovedReactions(client: Client, messageId: string, owned: (info: HandlerOwner) => boolean): number {
  const infos = client.reactionRemoveHandlers?.get(messageId) ?? [];
  const kept = infos.filter(info => !owned(info));
  if (kept.length === infos.length) return 0;
  if (kept.length > 0) client.reactionRemoveHandlers.set(messageId, kept);
  else client.reactionRemoveHandlers.delete(messageId);
  return infos.length - kept.length;
}

/** Takes the module's handlers off the client's maps and counts them; those of every other owner stay. */
export function dropModuleHandlers(client: Client, module: string): { interactions: number; reactions: number } {
  return dropHandlers(client, info => info._moduleName === module);
}

/** Takes the handlers the panel's `initialize` registered off the client's maps; a run of it that still waits registers none. */
export function dropPanelHandlers(client: Client, panel: object): void {
  panelRuns.delete(panel);
  dropHandlers(client, info => info._panel === panel);
}
