import { ApplicationFlagsBitField, REST } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';

import { beginIntents, switchedOff, switchOnStep } from '../../src/bot/internalSetup/utils/privilegedIntents';
import { PluginDef } from '../../src/bot/modules/plugin-runtime/engine/types';
import { intentsForLogin, neededIntents } from '../../src/bot/modules/plugin-runtime/runtime/intents';

// Plugin Studio: the bot asks at boot for the privileged intents its plugins need, and only those the Developer Portal allows.

function plugin(id: string, types: string[], enabled = true): PluginDef {
  return {
    formatVersion: 1, id, name: id, description: '', enabled, variables: [],
    triggers: types.map((type, i) => ({ id: `${type}-${i}`, type, actions: [] })) as unknown as PluginDef['triggers'],
  };
}

const F = ApplicationFlagsBitField.Flags;

describe('plugin intents at login', () => {
  it('lists what turned-on plugins need, by plugin', () => {
    const plugins = [plugin('greeter', ['memberJoin']), plugin('echo', ['message', 'slashCommand']), plugin('off', ['memberJoin'], false)];
    expect(neededIntents(plugins)).toEqual([
      { intent: 'MessageContent', usedBy: ['echo'] },
      { intent: 'GuildMembers', usedBy: ['greeter'] },
    ]);
  });

  it('asks only for intents the portal has on, including the limited ones', async () => {
    const plugins = [plugin('greeter', ['memberJoin']), plugin('echo', ['message'])];
    expect(await intentsForLogin(plugins, async () => F.GatewayGuildMembersLimited)).toEqual(['GuildMembers']);
    expect(await intentsForLogin(plugins, async () => F.GatewayMessageContent | F.GatewayGuildMembers)).toEqual(['MessageContent', 'GuildMembers']);
  });

  it('asks for nothing it cannot confirm, so the login cannot be refused', async () => {
    const plugins = [plugin('greeter', ['memberJoin'])];
    expect(await intentsForLogin(plugins, async () => null)).toEqual([]);
    expect(await intentsForLogin(plugins, async () => 0)).toEqual([]);
  });

  it('names an intent that is off as the Developer Portal does', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await intentsForLogin([plugin('greeter', ['memberJoin'])], async () => 0);
    expect(error.mock.calls).toEqual([['[PluginRuntime] greeter need the Server Members intent, but the Developer Portal has it off; not asking for it']]);
    expect(switchOnStep(['GuildMembers'])).toBe('switch on Server Members Intent there, then restart the bot');
    error.mockRestore();
  });

  it('names Message Content as the Developer Portal does', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await intentsForLogin([plugin('echo', ['message'])], async () => 0);
    expect(error.mock.calls).toEqual([['[PluginRuntime] echo need the Message Content intent, but the Developer Portal has it off; not asking for it']]);
    error.mockRestore();
  });

  it("reads the application's flags once for the start, with the modules' read", async () => {
    vi.stubEnv('DISCORD_TOKEN', 'not-a-token');
    const get = vi.spyOn(REST.prototype, 'get').mockResolvedValue({ flags: F.GatewayGuildMembers });
    beginIntents(null);
    try {
      expect(await switchedOff(['GuildMembers'])).toEqual([]);
      expect(await intentsForLogin([plugin('greeter', ['memberJoin'])])).toEqual(['GuildMembers']);
      expect(get).toHaveBeenCalledTimes(1);
    } finally {
      beginIntents(null);
      get.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('does not read the portal when no plugin needs a privileged intent', async () => {
    let read = false;
    expect(await intentsForLogin([plugin('cmd', ['slashCommand'])], async () => { read = true; return 0; })).toEqual([]);
    expect(read).toBe(false);
  });
});
