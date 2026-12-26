/** The key of a command, event or panel in component-config.json: module, type and name, the name taken whole. */

export type ComponentType = 'command' | 'event' | 'panel';

export const COMPONENT_TYPES: readonly ComponentType[] = ['command', 'event', 'panel'];

/** The module name the framework's own parts are stored under. */
export const INTERNAL_MODULE = '_internal';

export interface ComponentPart {
  module: string;
  type: ComponentType;
  name: string;
}

export function componentKey(module: string, type: ComponentType, name: string): string {
  return `${module}:${type}:${name}`;
}

/** The part a key names; null for a key that names none. */
export function parseComponentKey(key: string): ComponentPart | null {
  const found = /^([^:]+):(command|event|panel):(.+)$/s.exec(key);
  return found ? { module: found[1], type: found[2] as ComponentType, name: found[3] } : null;
}

/** The module of a command as getLocalCommands gives it, which marks the commands of modules. */
export function moduleOfCommand(command: { _moduleName?: string }): string {
  return command._moduleName ?? INTERNAL_MODULE;
}

/** A module as a log line or an answer names it. */
export function ownerText(moduleName: string): string {
  return moduleName === INTERNAL_MODULE ? 'the bot itself' : `module ${moduleName}`;
}

export function commandKey(command: { name?: string; _moduleName?: string }): string {
  return componentKey(moduleOfCommand(command), 'command', String(command.name));
}
