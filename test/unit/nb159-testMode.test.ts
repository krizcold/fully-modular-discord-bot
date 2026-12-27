import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Collection } from 'discord.js';

// NB159: in testMode the delete of a command that a module leaves without an owner passes over the global ones, whatever
// Auto Cleanup says. registerCommands reads testMode once, at its import, so these cases have a file of their own.

vi.hoisted(() => { process.env.GUILD_ID = 'g-test'; });
vi.mock('../../src/bot/internalSetup/utils/configManager', async orig => {
  const real = await orig<any>();
  return { ...real, getConfigProperty: (k: string) => (k === 'testMode' ? true : real.getConfigProperty(k)) };
});

import { dataPath } from '../../src/utils/dataRoot';
import { getModuleRegistry } from '../../src/bot/internalSetup/utils/moduleRegistry';
import { commandsOf, removeDeadCommands, unloadModuleFromMemory } from '../../src/bot/internalSetup/utils/moduleReloader';

const CONFIG = () => dataPath('global', 'appstore', 'config.json');
const COMMANDS = [{ name: 'live', description: 'd' }, { name: 'tried', description: 'd', testOnly: true }];
const module = (commands: any[]): any => ({
  manifest: { name: 'nb159mod' }, path: path.join(process.env.DATA_DIR as string, 'nb159mod'),
  commands, panels: [], exports: new Map(), importedFiles: [], events: new Map(),
});
let deleted: string[];
let client: any;

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  deleted = [];
  const list = (name: string) => new Collection<string, any>([[name, { id: name, name, type: 1 }]]);
  client = {
    guilds: { cache: new Map() },
    application: { commands: {
      fetch: async (o?: any) => list(o?.guildId ? 'tried' : 'live'),
      delete: async (id: string, guildId?: string) => { deleted.push(`${guildId ?? 'global'} ${id}`); },
    } },
  };
});
afterEach(async () => {
  fs.rmSync(CONFIG(), { force: true });
  vi.restoreAllMocks();
});

describe.each([[false], [true]])('in testMode with Auto Cleanup %s', on => {
  beforeEach(() => {
    fs.mkdirSync(path.dirname(CONFIG()), { recursive: true });
    fs.writeFileSync(CONFIG(), JSON.stringify({ autoCleanup: on }));
  });

  it('an uninstall deletes the testOnly command of the module and leaves its global one', async () => {
    getModuleRegistry().register(module(COMMANDS));
    expect((await unloadModuleFromMemory(client, 'nb159mod')).success).toBe(true);
    expect(deleted).toEqual(['g-test tried']);
  });

  it('a load that dropped both deletes the testOnly one and leaves the global one', async () => {
    await removeDeadCommands(client, 'nb159mod', commandsOf(module(COMMANDS)));
    expect(deleted).toEqual(['g-test tried']);
  });
});
