import { DiscordAPIError, MessageFlags } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB159: a press on a command the bot does not have is answered after a wait, and not at all when another process
// answered it meanwhile. Real interactions of a gateway client over a scripted REST.

const h = vi.hoisted(() => ({ commands: [] as any[] }));
vi.mock('../../src/bot/internalSetup/utils/getLocalCommands', () => ({ default: () => h.commands }));

import handleCommands from '../../src/bot/internalSetup/events/interactionCreate/handleCommands';
import { buildConsoleInteraction } from '../../src/bot/internalSetup/utils/consoleInteraction';
import { rawCommand, rig, textOf } from '../helpers/gateRig';
import { lostLines } from '../helpers/lostAnswer';

const ANSWER = 'The bot does not have this command right now, so nothing was done.';
const refusal = (code: number, message: string) => new DiscordAPIError({ code, message }, code, 400, 'POST', '/interactions/1/t/callback', {});

let ids = 0;
let lines: () => string[];
let errors: () => unknown[][];
beforeEach(() => {
  h.commands = [];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  errors = () => error.mock.calls;
  lines = lostLines();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A press on /ping; `meanwhile` runs a second into the wait. */
async function press(r: ReturnType<typeof rig>, meanwhile: (interaction: any) => Promise<void> | void = () => undefined) {
  let interaction: any;
  const pressed = r.emit(rawCommand(`u-${++ids}`), i => {
    interaction = i;
    return handleCommands(r.client, i);
  });
  await vi.advanceTimersByTimeAsync(1000);
  const early = r.wire.length;
  await meanwhile(interaction);
  await vi.advanceTimersByTimeAsync(1000);
  expect((await pressed).error).toBeUndefined();
  return early;
}

describe('a press on a command the bot does not have', () => {
  it('is answered to the person alone, after the wait', async () => {
    const r = rig();
    expect(await press(r)).toBe(0);
    expect(r.wire.map(textOf)).toEqual([ANSWER]);
    expect(r.wire[0].body.data.flags).toBe(MessageFlags.Ephemeral);
    expect(lines()).toEqual([]);
  });

  it('is answered when the bot has a command of that name of another type only', async () => {
    const callback = vi.fn();
    h.commands = [{ name: 'ping', type: 3, callback }];
    const r = rig();
    await press(r);
    expect(r.wire.map(textOf)).toEqual([ANSWER]);
    expect(callback).not.toHaveBeenCalled();
  });

  it.each([[40060, 'Interaction has already been acknowledged.'], [10062, 'Unknown interaction']])('stays silent when Discord refuses with %i', async (code, message) => {
    const r = rig();
    await press(r, () => { r.control.failNext = refusal(code, message); });
    expect(r.control.failNext).toBeNull();
    expect(r.wire).toEqual([]);
    expect(lines()).toEqual([]);
    expect(errors()).toEqual([]);
  });

  it('logs an answer that failed for another reason, as every lost answer', async () => {
    const r = rig();
    await press(r, () => { r.control.failNext = refusal(50013, 'Missing Permissions'); });
    expect(lines()).toEqual(['[Interaction] Discord refused the answer to an interaction (command ping): Missing Permissions (50013)']);
  });

  it.each<[string, (i: any) => Promise<void>]>([
    ['answered', async i => { await i.reply('mine'); }],
    ['deferred', async i => { await i.deferReply(); }],
  ])('stays silent when a listener in this process %s it meanwhile', async (_what, meanwhile) => {
    const r = rig();
    await press(r, meanwhile);
    expect(r.wire).toHaveLength(1);
    expect(lines()).toEqual([]);
  });
});

it('a press on a command the bot has runs it at once', async () => {
  const callback = vi.fn();
  h.commands = [{ name: 'ping', callback }];
  const r = rig();
  await r.emit(rawCommand(`u-${++ids}`), i => handleCommands(r.client, i));
  expect(callback).toHaveBeenCalledTimes(1);
  expect(r.wire).toEqual([]);
});

it('the console is refused at once, and nothing is answered', async () => {
  const { interaction, result } = buildConsoleInteraction({
    client: rig().client, commandName: 'gone', guild: null, guildId: null, channelId: null, member: null, user: { id: '13' }, options: {},
  });
  // No timer is advanced here, so a wait would not end.
  await handleCommands({} as any, interaction as any);
  expect(result).toMatchObject({ outcome: { refusal: 'no such command: gone' }, captured: [], replied: false });
  expect(vi.getTimerCount()).toBe(0);
});
