import path from 'path';
import { ActivityType, Client } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _resetModulePresence, clearModulePresence, installModulePresence, setModulePresence } from '@internal/utils/presence';
import { getModuleRegistry, resetModuleRegistry } from '@internal/utils/moduleRegistry';
import { setMaintenanceGate } from '@internal/utils/maintenanceGate';
import type { LoadedModule, ModuleManifest } from '../../src/bot/types/moduleTypes';

// NB86 section 3 (design.md): the status line modules set, through setModulePresence and clearModulePresence, on a real
// discord.js Client whose gateway is faked at its edge (the live manager's send and each shard's send).

const DATA = process.env.DATA_DIR!;

function loaded(name: string): LoadedModule {
  const manifest = { name, version: '1.0.0', displayName: name, description: 'NB86 presence row', author: 'test', category: 'misc' };
  return {
    manifest: manifest as ModuleManifest,
    path: path.join(DATA, 'modules', name),
    commands: [],
    events: new Map(),
    panels: [],
    exports: new Map(),
    initialized: true,
    importedFiles: [],
  };
}

const packet = (status: string, activities: object[]) => ({ op: 3, d: { activities, afk: false, since: null, status } });
const listening = (name: string) => ({ type: ActivityType.Listening, name, state: undefined, url: undefined });
const playing = (name: string) => ({ type: ActivityType.Playing, name, state: undefined, url: undefined });

function fakeBot(shardIds = [0, 1]) {
  const client = new Client({ intents: [] });
  const wire = vi.fn();
  const shardSends = new Map<number, ReturnType<typeof vi.fn>>();
  for (const id of shardIds) {
    const send = vi.fn();
    shardSends.set(id, send);
    (client.ws as any).shards.set(id, { send });
  }
  // discord.js's WebSocketManager.broadcast sends through the live manager, once for each shard it holds.
  (client.ws as any)._ws = { send: wire, options: { initialPresence: null } };
  // As ClientUser.setPresence does.
  Object.defineProperty(client, 'user', { value: { setPresence: (data: any) => (client as any).presence.set(data) }, configurable: true });
  installModulePresence(client);
  /** The packets the gateway was sent, one entry for each broadcast (each broadcast reaches every shard). */
  const broadcasts = () => {
    const out: any[] = [];
    for (let i = 0; i < wire.mock.calls.length; i += shardIds.length) out.push(wire.mock.calls[i][1]);
    return out;
  };
  return { client, wire, shardSends, broadcasts };
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
  _resetModulePresence();
  resetModuleRegistry();
  setMaintenanceGate(null);
  for (const name of ['radio', 'pat', 'quiz']) getModuleRegistry().register(loaded(name));
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  _resetModulePresence();
  setMaintenanceGate(null);
  resetModuleRegistry();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('who is shown', () => {
  it('1: a set sends the activity on every shard; a clear sends activities [] with status online', () => {
    const { wire } = fakeBot([0, 1]);
    expect(setModulePresence('radio', { activity: { type: 'listening', text: 'Lo-fi radio' } })).toEqual({ shown: true, pending: false, by: 'radio' });
    expect(wire.mock.calls).toEqual([[0, packet('online', [listening('Lo-fi radio')])], [1, packet('online', [listening('Lo-fi radio')])]]);
    vi.advanceTimersByTime(4000);
    clearModulePresence('radio');
    expect(wire.mock.calls.slice(2)).toEqual([[0, packet('online', [])], [1, packet('online', [])]]);
  });

  it('a custom status puts its text in state, and a status without activity is sent', () => {
    const { broadcasts } = fakeBot([0]);
    setModulePresence('radio', { activity: { type: 'custom', text: 'Taking requests' }, status: 'idle' });
    vi.advanceTimersByTime(4000);
    setModulePresence('radio', { activity: null, status: 'dnd' });
    expect(broadcasts()).toEqual([
      packet('idle', [{ type: ActivityType.Custom, name: 'Custom Status', state: 'Taking requests', url: undefined }]),
      packet('dnd', []),
    ]);
  });

  it('2: priority 5 stays shown over a later priority 0; its clear shows the 0', () => {
    const { broadcasts } = fakeBot([0]);
    setModulePresence('radio', { activity: { type: 'listening', text: 'Song' } }, { priority: 5 });
    vi.advanceTimersByTime(4000);
    expect(setModulePresence('pat', { activity: { type: 'playing', text: 'Pat' } })).toEqual({ shown: false, pending: false, by: 'radio' });
    vi.advanceTimersByTime(4000);
    expect(broadcasts()).toEqual([packet('online', [listening('Song')])]);
    clearModulePresence('radio');
    expect(broadcasts()).toEqual([packet('online', [listening('Song')]), packet('online', [playing('Pat')])]);
  });

  it('3: between equals the last call is shown, and a clear shows the one before', () => {
    const { broadcasts } = fakeBot([0]);
    setModulePresence('radio', { activity: { type: 'listening', text: 'Song' } });
    vi.advanceTimersByTime(4000);
    expect(setModulePresence('pat', { activity: { type: 'playing', text: 'Pat' } })).toEqual({ shown: true, pending: false, by: 'pat' });
    vi.advanceTimersByTime(4000);
    clearModulePresence('pat');
    expect(broadcasts()).toEqual([packet('online', [listening('Song')]), packet('online', [playing('Pat')]), packet('online', [listening('Song')])]);
  });
});

describe('the rate', () => {
  it('4: ten calls in one second send at most twice within 4 s, the last state last', () => {
    const { broadcasts } = fakeBot([0, 1]);
    for (let i = 1; i <= 10; i++) {
      setModulePresence('radio', { activity: { type: 'listening', text: `Song ${i}` } });
      vi.advanceTimersByTime(100);
    }
    expect(broadcasts()).toEqual([packet('online', [listening('Song 1')])]);
    vi.advanceTimersByTime(2999);
    expect(broadcasts()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(broadcasts()).toEqual([packet('online', [listening('Song 1')]), packet('online', [listening('Song 10')])]);
    vi.advanceTimersByTime(60_000);
    expect(broadcasts()).toHaveLength(2);
  });

  it('5: the same state twice sends once', () => {
    const { broadcasts } = fakeBot([0]);
    setModulePresence('radio', { activity: { type: 'listening', text: 'Song' } });
    vi.advanceTimersByTime(5000);
    setModulePresence('radio', { activity: { type: 'listening', text: 'Song' } });
    vi.advanceTimersByTime(5000);
    expect(broadcasts()).toHaveLength(1);
  });

  it('a change undone inside the gap sends nothing more', () => {
    const { broadcasts } = fakeBot([0]);
    setModulePresence('radio', { activity: { type: 'listening', text: 'Song' } });
    setModulePresence('radio', { activity: { type: 'listening', text: 'Other' } });
    setModulePresence('radio', { activity: { type: 'listening', text: 'Song' } });
    vi.advanceTimersByTime(10_000);
    expect(broadcasts()).toHaveLength(1);
  });
});

describe('new sessions', () => {
  it('6: a new identify carries the shown state, and shardReady and shardResume send it', () => {
    const { client, shardSends } = fakeBot([0, 1]);
    setModulePresence('radio', { activity: { type: 'listening', text: 'Song' } });
    const d = packet('online', [listening('Song')]).d;
    expect((client.options as any).ws.presence).toEqual(d);
    expect((client.ws as any)._ws.options.initialPresence).toEqual(d);
    expect(client.options.presence).toEqual({ status: 'online', activities: [{ name: 'Song', type: ActivityType.Listening }] });
    client.emit('shardReady', 1, undefined);
    client.emit('shardResume', 0, 0);
    expect(shardSends.get(1)!.mock.calls).toEqual([[{ op: 3, d }]]);
    expect(shardSends.get(0)!.mock.calls).toEqual([[{ op: 3, d }]]);
  });

  it('a shard session before any module status gets nothing from this service', () => {
    const { client, shardSends } = fakeBot([0]);
    client.emit('shardReady', 0, undefined);
    expect(shardSends.get(0)!).not.toHaveBeenCalled();
  });
});

describe('maintenance', () => {
  it('7: with the maintenance gate closed nothing is sent and the wanted state is kept', () => {
    const { client, wire, shardSends } = fakeBot([0]);
    setMaintenanceGate({ cause: 'hook', message: 'm' });
    setModulePresence('radio', { activity: { type: 'listening', text: 'Song' } });
    vi.advanceTimersByTime(10_000);
    client.emit('shardReady', 0, undefined);
    expect(wire).not.toHaveBeenCalled();
    expect(shardSends.get(0)!).not.toHaveBeenCalled();
    expect(client.options.presence).toEqual({ status: 'online', user: { id: null } });
    setMaintenanceGate(null);
    setModulePresence('pat', { activity: { type: 'playing', text: 'Pat' } }, { priority: -1 });
    expect(wire.mock.calls).toEqual([[0, packet('online', [listening('Song')])]]);
  });
});

describe('the answer', () => {
  it('inside the 4 s gap the answer is pending, not shown, until the state is sent', () => {
    const { broadcasts } = fakeBot([0]);
    setModulePresence('radio', { activity: { type: 'listening', text: 'Song 1' } });
    expect(setModulePresence('radio', { activity: { type: 'listening', text: 'Song 2' } })).toEqual({ shown: false, pending: true, by: 'radio' });
    expect(broadcasts()).toHaveLength(1);
    vi.advanceTimersByTime(4000);
    expect(broadcasts()).toHaveLength(2);
    expect(setModulePresence('radio', { activity: { type: 'listening', text: 'Song 2' } })).toEqual({ shown: true, pending: false, by: 'radio' });
  });

  it('with the maintenance gate closed the answer is neither shown nor pending, even for the state sent before', () => {
    const { wire } = fakeBot([0]);
    setModulePresence('radio', { activity: { type: 'listening', text: 'Song' } });
    setMaintenanceGate({ cause: 'hook', message: 'm' });
    vi.advanceTimersByTime(10_000);
    expect(setModulePresence('radio', { activity: { type: 'listening', text: 'Song' } })).toEqual({ shown: false, pending: false, by: 'radio' });
    expect(setModulePresence('radio', { activity: { type: 'listening', text: 'Other' } })).toEqual({ shown: false, pending: false, by: 'radio' });
    expect(wire.mock.calls).toHaveLength(1);
  });

  it('a send that discord.js refuses is answered neither shown nor pending', () => {
    const { client } = fakeBot([0]);
    Object.defineProperty(client, 'user', { value: { setPresence: () => { throw new Error('refused'); } }, configurable: true });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(setModulePresence('radio', { activity: { type: 'listening', text: 'Song' } })).toEqual({ shown: false, pending: false, by: 'radio' });
    expect(error).toHaveBeenCalledTimes(1);
    expect(setModulePresence('radio', { activity: { type: 'listening', text: 'Song' } })).toEqual({ shown: false, pending: true, by: 'radio' });
    vi.advanceTimersByTime(4000);
    expect(error).toHaveBeenCalledTimes(2);
  });
});

describe('the owner', () => {
  it('8: unloadModule of a module clears its status', async () => {
    const { broadcasts } = fakeBot([0]);
    getModuleRegistry().setClient({} as Client);
    setModulePresence('radio', { activity: { type: 'listening', text: 'Song' } });
    vi.advanceTimersByTime(4000);
    expect(await getModuleRegistry().unloadModule('radio')).toBe(true);
    expect(broadcasts()).toEqual([packet('online', [listening('Song')]), packet('online', [])]);
    getModuleRegistry().register(loaded('radio'));
    vi.advanceTimersByTime(4000);
    expect(setModulePresence('pat', { activity: { type: 'playing', text: 'Pat' } })).toEqual({ shown: true, pending: false, by: 'pat' });
  });

  it('9: an empty text or a url on playing is refused and nothing is sent', () => {
    const { wire } = fakeBot([0]);
    const refusals = [
      setModulePresence('radio', { activity: { type: 'playing', text: '' } }),
      setModulePresence('radio', { activity: { type: 'playing', text: '   ' } }),
      setModulePresence('radio', { activity: { type: 'playing', text: 'Pat', url: 'https://twitch.tv/x' } }),
      setModulePresence('radio', { activity: { type: 'playing', text: 'x'.repeat(129) } }),
      setModulePresence('radio', { activity: { type: 'sleeping' as any, text: 'Pat' } }),
      setModulePresence('radio', { activity: { type: 'playing', text: 'Pat' }, status: 'invisible' as any }),
      setModulePresence('radio', { activity: { type: 'playing', text: 'Pat' } }, { priority: 11 }),
      setModulePresence('radio', { activity: { type: 'playing', text: 'Pat' } }, { priority: 1.5 }),
    ];
    for (const answer of refusals) expect(answer).toEqual({ refused: expect.any(String) });
    vi.advanceTimersByTime(10_000);
    expect(wire).not.toHaveBeenCalled();
    expect(setModulePresence('radio', { activity: { type: 'streaming', text: 'Live', url: 'https://twitch.tv/x' } })).toEqual({ shown: true, pending: false, by: 'radio' });
    expect(wire.mock.calls).toEqual([[0, packet('online', [{ type: ActivityType.Streaming, name: 'Live', state: undefined, url: 'https://twitch.tv/x' }])]]);
  });

  it('10: an owner that is not a loaded module\'s name is refused and nothing is sent', () => {
    const { wire } = fakeBot([0]);
    expect(setModulePresence('not-a-module', { activity: { type: 'playing', text: 'Pat' } })).toEqual({ refused: expect.stringMatching(/not the name of a loaded module/) });
    vi.advanceTimersByTime(10_000);
    expect(wire).not.toHaveBeenCalled();
  });
});
