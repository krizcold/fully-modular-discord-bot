import { componentConfigPath, getLastAppliedDisabledCommands, readConfigFile } from './appStoreConfigFile';
import { commandKey } from './componentKey';

export type CommandGate = { runnable: true } | { runnable: false; reason: 'disabled' | 'unknown'; error?: string };

/** Refuses a command switched off in component-config; on a read error, the last applied set decides, or it refuses. */
export function isCommandRunnable(command: { name?: string; _moduleName?: string }): CommandGate {
  const key = commandKey(command);
  const read = readConfigFile(componentConfigPath());
  if (!read.ok) {
    const applied = getLastAppliedDisabledCommands();
    if (!applied) return { runnable: false, reason: 'unknown', error: read.error };
    return applied.has(key) ? { runnable: false, reason: 'disabled' } : { runnable: true };
  }
  return read.config[key] === false ? { runnable: false, reason: 'disabled' } : { runnable: true };
}

/** Of the commands one use can mean, the first that is switched on; with none on, the first, whose refusal is then told. */
export function commandToRun<T extends { name?: string; _moduleName?: string }>(matches: T[]): T | undefined {
  if (matches.length < 2) return matches[0];
  return matches.find(command => isCommandRunnable(command).runnable) ?? matches[0];
}
