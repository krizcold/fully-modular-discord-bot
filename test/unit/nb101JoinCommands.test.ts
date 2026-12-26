import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Collection } from 'discord.js';

// A bot started before it is in the GUILD_ID server registers its global commands, says so, and registers the
// server's commands when it joins.

const h = vi.hoisted(() => {
  process.env.GUILD_ID = 'g-test';
  return { blacklisted: false, extra: [] as any[] };
});

vi.mock('../../src/bot/internalSetup/utils/getLocalCommands', () => ({
  default: () => [
    { name: 'system-panel', description: 'Panels', testOnly: true, callback: () => undefined },
    { name: 'hello', description: 'Hello', callback: () => undefined },
    { name: 'Ping Message', type: 3, staffTool: true, testOnly: true, callback: () => undefined },
    ...h.extra,
  ],
}));
vi.mock('../../src/bot/internalSetup/utils/dataManager', async orig => ({
  ...(await orig<any>()),
  loadGlobalData: () => ({ guildId: 'g-test' }),
  saveGlobalData: () => true,
}));
vi.mock('../../src/bot/internalSetup/panels/systemInfo', () => ({ isGuildBlacklisted: () => h.blacklisted }));

import registerCommands from '../../src/bot/internalSetup/events/clientReady/registerCommands';
import { toggleCommand } from '../../src/bot/internalSetup/utils/ipcToggleHandler';
import registerOnJoin from '../../src/bot/internalSetup/events/guildCreate/registerOnJoin';

const joined = async (client: any, id: string) => {
  await registerOnJoin(client, { id } as any);
};

function fakeApp(refusal: unknown) {
  const state = { refusal };
  const created: string[] = [];
  const commands = {
    fetch: async (opts?: any) => {
      if (opts?.guildId && state.refusal) throw state.refusal;
      return new Collection<string, any>();
    },
    create: async (data: any, guildId?: string) => { created.push(`${guildId ? 'server' : 'global'} ${data.name}`); },
    edit: async () => undefined,
    delete: async () => undefined,
  };
  const client: any = { application: { commands }, guilds: { cache: new Map() } };
  return { client, created, state };
}

const missingAccess = () => Object.assign(new Error('Missing Access'), { code: 50001 });
let printed: string[];

beforeEach(() => {
  h.blacklisted = false;
  h.extra = [];
  printed = [];
  for (const m of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { printed.push(a.map(String).join(' ')); });
  }
});
afterEach(() => { vi.restoreAllMocks(); });

describe('a bot that is not in the GUILD_ID server yet', () => {
  it('registers its global commands and says what to do', async () => {
    const { client, created } = fakeApp(missingAccess());
    const result = await registerCommands(client);
    expect(created).toEqual(['global hello']);
    expect(result?.serverUnread).toContain('the bot is not in the server set as GUILD_ID yet');
    expect(result?.note).toContain('the bot is not in the server set as GUILD_ID yet');
    const line = printed.find(l => l.includes('is not in the server set as GUILD_ID yet'));
    expect(line).toContain('Invite the bot to that server');
  });

  it('registers the server\'s commands when it joins', async () => {
    const { client, created, state } = fakeApp(missingAccess());
    await registerCommands(client);
    created.length = 0;
    state.refusal = null;
    await joined(client, 'g-test');
    expect(created).toEqual(expect.arrayContaining(['server system-panel', 'server Mod Tools']));
  });

  it('registers nothing when it joins another server or a blacklisted one', async () => {
    const { client, created } = fakeApp(null);
    await joined(client, 'g-other');
    h.blacklisted = true;
    await joined(client, 'g-test');
    expect(created).toEqual([]);
  });
});

describe('a server command list that cannot be read for another reason', () => {
  it('still registers the global commands and does not say that the bot is missing from the server', async () => {
    const { client, created } = fakeApp(new Error('socket hang up'));
    const result = await registerCommands(client);
    expect(created).toEqual(['global hello']);
    expect(result?.note).toContain('socket hang up');
    expect(result?.note).toContain('restart the bot to try again');
    expect(printed.find(l => l.includes('socket hang up'))).toContain('Restart the bot to try again.');
    expect(printed.join('\n')).not.toContain('is not in the server');
  });

  it('does not say it for a server the bot is in', async () => {
    const { client } = fakeApp(missingAccess());
    client.guilds.cache.set('g-test', {});
    await registerCommands(client);
    expect(printed.join('\n')).not.toContain('is not in the server');
    expect(printed.join('\n')).toContain('Missing Access');
  });
});

describe('a staff tool switched while the server\'s command list cannot be read', () => {
  const userTool = (name: string) => ({ name, type: 2, staffTool: true, callback: () => undefined });

  it('updates a global Mod Tools entry and answers success', async () => {
    h.extra = [userTool('Ping User')];
    const { client, created } = fakeApp(missingAccess());
    expect(await toggleCommand(client, '_internal', 'Ping User', true)).toEqual({ success: true });
    expect(created).toEqual(['global Mod Tools']);
  });

  it('says that the server\'s own entry was not updated, and what to do', async () => {
    const { client, created } = fakeApp(missingAccess());
    const answer = await toggleCommand(client, '_internal', 'Ping Message', true);
    expect(answer.success).toBe(false);
    expect(answer.error).toContain('invite the bot to it');
    expect(created).toEqual([]);
  });
});
