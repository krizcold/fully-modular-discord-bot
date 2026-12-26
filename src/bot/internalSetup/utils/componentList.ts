/**
 * The commands, events and panels of modules as plain data. The bot process answers it over IPC (component:list), and
 * the web UI adds whether each part is switched on.
 */

import type { LoadedModule } from '../../types/moduleTypes';

/** Discord's ApplicationCommandOptionType numbers as readable strings */
const OPTION_TYPE_NAMES: Record<number, string> = {
  1: 'SubCommand', 2: 'SubCommandGroup', 3: 'String', 4: 'Integer',
  5: 'Boolean', 6: 'User', 7: 'Channel', 8: 'Role', 9: 'Mentionable',
  10: 'Number', 11: 'Attachment'
};

export interface CommandOptionInfo { name: string; description: string; type: string; required: boolean }

export interface ModuleParts {
  name: string;
  displayName: string;
  category: string;
  commands: Array<{ name: string; description: string; type: string | number; options: CommandOptionInfo[]; testOnly: boolean; devOnly: boolean }>;
  events: Array<{ name: string; handlerCount: number }>;
  panels: Array<{ name: string; id: string; description: string; scope: string }>;
}

export function extractCommandOptions(cmd: any): CommandOptionInfo[] {
  if (!cmd.options || !Array.isArray(cmd.options)) return [];
  return cmd.options.map((opt: any) => ({
    name: opt.name || '',
    description: opt.description || '',
    type: OPTION_TYPE_NAMES[opt.type] || String(opt.type),
    required: !!opt.required
  }));
}

export function partsOfModule(mod: LoadedModule): ModuleParts {
  return {
    name: mod.manifest.name,
    displayName: mod.manifest.displayName || mod.manifest.name,
    category: mod.manifest.category || 'misc',
    commands: mod.commands.map(cmd => ({
      name: cmd.name,
      description: cmd.description || '',
      type: cmd.type || 'ChatInput',
      options: extractCommandOptions(cmd),
      testOnly: !!cmd.testOnly,
      devOnly: !!cmd.devOnly
    })),
    events: [...mod.events].map(([name, handlers]) => ({ name, handlerCount: handlers.length })),
    panels: mod.panels.map(panel => ({
      name: panel.name || panel.id,
      id: panel.id,
      description: panel.description || '',
      scope: panel.panelScope || 'guild'
    }))
  };
}
