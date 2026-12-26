import fs from 'fs';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApplicationCommandType, Collection } from 'discord.js';

const h = vi.hoisted(() => {
  process.env.GUILD_ID = 'g-test';
  return { local: [] as any[] };
});

vi.mock('../../src/bot/internalSetup/utils/getLocalCommands', () => ({ default: () => h.local }));
vi.mock('../../src/bot/internalSetup/utils/dataManager', async orig => ({
  ...(await orig<any>()),
  loadGlobalData: () => ({ guildId: 'g-test' }),
  saveGlobalData: () => true,
}));
vi.mock('../../src/bot/internalSetup/utils/configManager', async orig => {
  const real = await orig<any>();
  return { ...real, getConfigProperty: (k: string) => (k === 'testMode' ? true : real.getConfigProperty(k)) };
});
vi.mock('../../src/bot/internalSetup/utils/pathHelpers', async orig => ({ ...(await orig<any>()), findModuleManifests: () => [] }));

import { dataPath } from '../../src/utils/dataRoot';
import registerCommands from '../../src/bot/internalSetup/events/clientReady/registerCommands';
import handleCommands from '../../src/bot/internalSetup/events/interactionCreate/handleCommands';
import { toggleCommand } from '../../src/bot/internalSetup/utils/ipcToggleHandler';
import { componentConfigPath } from '../../src/bot/internalSetup/utils/appStoreConfigFile';

const MSG = ApplicationCommandType.Message;

function fakeApp(existing: { global?: any[]; guild?: any[] }) {
  const lists = { global: [...(existing.global ?? [])], guild: [...(existing.guild ?? [])] };
  const log: string[] = [];
  const listOf = (guildId?: string) => (guildId ? lists.guild : lists.global);
  const commands = {
    fetch: vi.fn(async (opts?: any) => new Collection(listOf(opts?.guildId).map(c => [c.id, c] as [string, any]))),
    create: vi.fn(async (data: any, guildId?: string) => {
      log.push(`create ${guildId ? 'guild' : 'global'} ${data.name}/${data.type}`);
      const entry = { ...data, id: `new-${log.length}` };
      listOf(guildId).push(entry);
      return entry;
    }),
    edit: vi.fn(async (id: string, data: any, guildId?: string) => {
      log.push(`edit ${guildId ? 'guild' : 'global'} ${id}`);
      return { ...data, id };
    }),
    delete: vi.fn(async (id: string, guildId?: string) => {
      log.push(`delete ${guildId ? 'guild' : 'global'} ${id}`);
      const list = listOf(guildId);
      const at = list.findIndex(c => c.id === id);
      if (at >= 0) list.splice(at, 1);
    }),
  };
  return { client: { application: { commands }, guilds: { cache: new Map() } } as any, log, lists };
}

const tool = (name: string, testOnly: boolean) => ({ name, type: MSG, staffTool: true, testOnly, callback: () => undefined });

afterEach(() => vi.restoreAllMocks());

describe('Mod Tools in testMode', () => {
  it('a global and a testOnly staff tool of one type: no second entry in the test server, and the global entry kept', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const file = dataPath('global', 'appstore', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ autoCleanup: true }));
    h.local = [tool('Ping Message', false), tool('Send Reply', true)];
    const { client, log, lists } = fakeApp({
      global: [{ id: 'global-group', name: 'Mod Tools', type: MSG }],
      guild: [],
    });
    await registerCommands(client);
    expect(log).toEqual([]);
    expect(lists.global.map(c => c.id)).toEqual(['global-group']);
    expect(lists.guild).toEqual([]);
  });

  it('every staff tool of a type testOnly and a global Mod Tools of that type from an earlier run: no test-server entry, the global one left alone', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const file = dataPath('global', 'appstore', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ autoCleanup: true }));
    h.local = [tool('Send Reply', true)];
    const { client, log, lists } = fakeApp({ global: [{ id: 'global-group', name: 'Mod Tools', type: MSG }], guild: [] });
    await registerCommands(client);
    expect(log).toEqual([]);
    expect(lists.global.map(c => c.id)).toEqual(['global-group']);
    expect(lists.guild).toEqual([]);
  });
});

describe('the toggle in testMode', () => {
  it('a global command switched off then on: no Discord delete or create, refused while off, runs when on', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const hits: string[] = [];
    h.local = [{ name: 'Bonk User', _moduleName: 'examples', type: ApplicationCommandType.User, callback: () => { hits.push('ran'); } }];
    const { client, log, lists } = fakeApp({ global: [{ id: 'bonk', name: 'Bonk User', type: ApplicationCommandType.User }] });
    const file = componentConfigPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const replies: string[] = [];
    const press = () => handleCommands(client, {
      commandName: 'Bonk User', commandType: ApplicationCommandType.User, user: { id: 'u1' }, guildId: 'g-test',
      isChatInputCommand: () => false, isContextMenuCommand: () => true, replied: false, deferred: false,
      reply: async (r: any) => { replies.push(r.content); },
    } as any);
    try {
      fs.writeFileSync(file, JSON.stringify({ 'examples:command:Bonk User': false }));
      const off = await toggleCommand(client, 'examples', 'Bonk User', false);
      expect(off.success).toBe(true);
      expect((off as any).message).toContain('left for the next registration outside test mode');
      await press();
      expect(hits).toEqual([]);
      expect(replies).toEqual(['This command is switched off.']);
      fs.writeFileSync(file, JSON.stringify({}));
      const on = await toggleCommand(client, 'examples', 'Bonk User', true);
      expect(on.success).toBe(true);
      await press();
      expect(hits).toEqual(['ran']);
      expect(log).toEqual([]);
      expect(lists.global.map(c => c.id)).toEqual(['bonk']);
    } finally {
      fs.rmSync(file, { force: true });
    }
  });
});
