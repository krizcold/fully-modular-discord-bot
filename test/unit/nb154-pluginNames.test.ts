import fs from 'fs';
import path from 'path';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';

// NB154: a plugin command cannot take the name of a command of the bot itself or of another module, at the editor's
// check, at a save and at a publish. The plugin store, the command list, ipc.ts and the module registry are the real ones.

const h = vi.hoisted(() => {
  process.env.GUILD_ID = 'g-test';
  return { framework: [] as any[], held: [] as any[], everywhere: [] as any[], deleted: [] as any[], sent: [] as any[] };
});

vi.mock('../../src/bot/internalSetup/utils/getLocalCommands', async orig => {
  const real = await orig<any>();
  return { default: (...a: any[]) => [...h.framework, ...real.default(...a)] };
});
vi.mock('../../src/bot/internalSetup/utils/commandUtils', () => ({ reRegisterSlashCommands: async () => ({ sweep: 'off', deleted: 0, failed: 0 }) }));
vi.mock('../../src/bot/internalSetup/utils/clientApplication', () => ({
  resolveClientApplication: async () => ({ commands: {
    fetch: async (o?: any) => new Map((o?.guildId ? h.held : h.everywhere).map((c: any) => [c.id, c])),
    delete: async (id: string, guildId?: string) => { h.deleted.push([id, guildId ?? 'everywhere']); },
  } }),
}));
vi.mock('../../src/bot/internalSetup/utils/maintenance', async orig => ({ ...(await orig<any>()), maintenanceIpcRefusal: () => null }));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/panels', () => ({ syncPanels: () => undefined }));
vi.mock('../../src/bot/modules/plugin-runtime/runtime/dispatch', () => ({}));

import { getModuleRegistry, resetModuleRegistry } from '../../src/bot/internalSetup/utils/moduleRegistry';
import { validatePlugin } from '../../src/bot/modules/plugin-runtime/engine/validate';
import { setupPluginIpc, teardownPluginIpc } from '../../src/bot/modules/plugin-runtime/runtime/ipc';
import { invalidateCache } from '../../src/bot/modules/plugin-runtime/runtime/store';
import { dataPath } from '../../src/utils/dataRoot';
import { WAIT_MS } from '../helpers/time.mjs';

const NAME = 'plugin-runtime';
const FILE = dataPath('global', NAME, 'plugins.json');
const hadSend = process.send;
process.send = ((reply: any) => { h.sent.push(reply); return true; }) as typeof process.send;
setupPluginIpc({ options: { intents: 0 } } as never);

async function ask(type: string, data: object = {}): Promise<any> {
  const requestId = `r${h.sent.length}-${type}`;
  process.emit('message' as never, { type, requestId, data } as never);
  for (const until = Date.now() + WAIT_MS; !h.sent.some(s => s.requestId === requestId) && Date.now() < until;) await new Promise(resolve => setImmediate(resolve));
  return h.sent.find(s => s.requestId === requestId)?.data;
}

const plugin = (...names: string[]) => ({
  formatVersion: 1, id: 'p', name: 'p', description: '', enabled: true, variables: [],
  triggers: names.map(name => ({ id: `t-${name}`, type: 'slashCommand', name, description: `About ${name}`, testOnly: true, options: [], actions: [{ type: 'reply', content: 'ok' }] })),
});

function load(name: string, commands: object[]): void {
  getModuleRegistry().register({
    manifest: { name, displayName: name, version: '1.0.0' }, path: path.join('nowhere', name),
    commands, events: new Map(), panels: [], exports: new Map(), initialized: true, importedFiles: [],
  } as any);
}

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  resetModuleRegistry();
  load(NAME, []);
  load('games', [{ name: 'dice', description: 'Dice', callback: () => undefined }]);
  h.framework = [{ name: 'ping', description: 'Pong', testOnly: true, callback: () => undefined }];
  h.everywhere = [];
  h.deleted = [];
  h.held = [
    { id: '1', name: 'ping', type: 1, description: '[TEST] Pong', options: [], defaultMemberPermissions: null },
    { id: '2', name: 'hello', type: 1, description: '[TEST] About hello', options: [], defaultMemberPermissions: null },
  ];
});
afterEach(() => {
  vi.restoreAllMocks();
  resetModuleRegistry();
  fs.rmSync(path.dirname(FILE), { recursive: true, force: true });
  invalidateCache();
});
afterAll(() => {
  teardownPluginIpc();
  process.send = hadSend;
});

it.each([['ping', '/ping is already a command of the bot itself'], ['dice', '/dice is already a command of the games module']])('a plugin with the command %s is refused at the check and at the save, and is not stored', async (name, message) => {
  expect(await ask('plugins:validate', { plugin: plugin(name) })).toMatchObject({ ok: false, errors: [{ path: 'triggers', message }] });
  expect(await ask('plugins:save', { plugin: plugin(name), isNew: true })).toMatchObject({ success: false, error: message });
  expect((await ask('plugins:list')).plugins).toEqual([]);
  expect(await ask('plugins:validate', { plugin: plugin('hello') })).toMatchObject({ ok: true, errors: [] });
});

it('a stored plugin with a command of the bot itself: the publish says whose name it is and leaves it off', async () => {
  const checked = validatePlugin(plugin('ping', 'hello'));
  expect(checked.errors).toEqual([]);
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify({ plugins: { p: checked.plugin } }));
  invalidateCache();
  expect(await ask('plugins:publish')).toMatchObject({ success: true, registered: ['/hello'], removed: [], skipped: ['/ping is already a command of the bot itself'] });
  expect(getModuleRegistry().getModule(NAME)!.commands.map((c: any) => c.name)).toEqual(['hello']);
});

it('an old command of a plugin with the name of a command of the bot itself: its own entry goes from Discord, and the one the bot itself has stays', async () => {
  const checked = validatePlugin(plugin('hello'));
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify({ plugins: { p: checked.plugin } }));
  const before = [{ name: 'ping', testOnly: false }, { name: 'ping', testOnly: true }, { name: 'ban', testOnly: false, kind: 'user' }, { name: 'mute', testOnly: false }].map(c => ({ kind: 'slash', ...c, pluginId: 'p' }));
  fs.writeFileSync(path.join(path.dirname(FILE), 'published.json'), JSON.stringify({ commands: before }));
  invalidateCache();
  h.framework.push({ name: 'ban', type: 2, staffTool: true, callback: () => undefined }, { name: 'mute', type: 1, description: 'Mute', staffTool: true, callback: () => undefined });
  h.everywhere = [{ id: '7', name: 'mute', type: 1, description: 'Mute', options: [] }, { id: '8', name: 'ban', type: 2, description: '', options: [] }, { id: '9', name: 'ping', type: 1, description: 'x', options: [] }];
  expect(await ask('plugins:publish')).toMatchObject({ success: true, registered: ['/hello'], removed: ['/ping', '"ban" (right-click on members)'], skipped: [] });
  expect(h.deleted).toEqual([['9', 'everywhere'], ['8', 'everywhere']]);
  expect(JSON.parse(fs.readFileSync(path.join(path.dirname(FILE), 'published.json'), 'utf8')).commands.map((c: any) => c.name)).toEqual(['hello']);
});
