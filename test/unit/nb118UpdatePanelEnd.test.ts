import fs from 'fs';
import Module, { createRequire } from 'module';
import path from 'path';
import ts from 'typescript';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeManager, updateStatus, type FakeManager } from '../helpers/fakeManager';

// NB118: after a start, a stored Update panel that shows a phase is drawn again when the update ends. The bot's files
// are loaded by Node's own require, as in the bot process, because PanelLoader works on Node's require.cache, which
// vitest's module graph does not use. Only the manager's HTTP answers and the Discord client are faked.

const REPO = path.resolve(__dirname, '..', '..');
const SRC = path.join(REPO, 'src') + path.sep;
const nodeRequire = createRequire(__filename);
const internal = Module as unknown as {
  _extensions: Record<string, ((module: any, file: string) => void) | undefined>;
  _resolveFilename: unknown;
};
const before = { ts: internal._extensions['.ts'], resolve: internal._resolveFilename };
const compiled = new Map<string, string>();
const load = (file: string): any => nodeRequire(path.join(SRC, file));

const NOW = Date.parse('2026-12-24T03:52:19.000Z');
const at = (ms: number) => new Date(NOW + ms).toISOString();
const GUILD = '100000000000000001';
const OTHER_GUILD = '100000000000000002';
const STARTING = 'Starting the new version';
const UPDATED = 'Updated to 3f2b8c1 on 2026-12-24 03:53 UTC.';
const LAST_UPDATE = `**Last Update:**\n\`\`\`\n${UPDATED}\n\`\`\``;
const running = updateStatus({ id: 'u1', phase: 'checking', startedAt: at(-87_000) });
const ended = updateStatus(null, { id: 'u1', result: 'updated', startedAt: at(-87_000), finishedAt: at(64_000), text: UPDATED });

const shown = new Map<string, any[]>();
let fetchChannel: () => Promise<any>;
let manager: FakeManager;
let client: any;
let panels: any;
let storage: any;

const channel = {
  isTextBased: () => true,
  messages: {
    fetch: async (id: string) => ({ id }),
    edit: async (id: string, payload: any) => { shown.set(id, [...(shown.get(id) ?? []), JSON.parse(JSON.stringify(payload))]); },
  },
};

function collect(node: any, out: { texts: string[]; disabled: string[] }): typeof out {
  if (Array.isArray(node)) node.forEach(n => collect(n, out));
  else if (node && typeof node === 'object') {
    if (typeof node.content === 'string') out.texts.push(node.content);
    if (typeof node.custom_id === 'string' && node.disabled) out.disabled.push(node.custom_id.replace('panel_update_manager_btn_', ''));
    Object.values(node).forEach(n => collect(n, out));
  }
  return out;
}
const lastView = (id: string) => {
  const { texts, disabled } = collect(shown.get(id)?.at(-1), { texts: [], disabled: [] });
  return { text: texts.join('\n'), disabled };
};

const immediates = async () => { for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve)); };
const pass = async (seconds: number) => {
  await vi.advanceTimersByTimeAsync(seconds * 1000);
  await immediates();
};
const store = async (messageId: string, guildId?: string) => {
  const instance = { messageId, channelId: 'c1', userId: 'u1', guildId, createdAt: NOW, lastUpdated: NOW, state: 'update_triggered', accessMethod: 'direct_command' };
  expect(await storage.storePersistentPanel('update_manager', instance, guildId)).toMatchObject({ success: true });
};
const dropLoaded = () => { for (const file of Object.keys(nodeRequire.cache)) if (file.startsWith(SRC)) delete nodeRequire.cache[file]; };

beforeAll(() => {
  internal._extensions['.ts'] = (module, file) => {
    if (!compiled.has(file)) {
      compiled.set(file, ts.transpileModule(fs.readFileSync(file, 'utf8'), {
        fileName: file,
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
      }).outputText);
    }
    module._compile(compiled.get(file)!, file);
  };
  load('aliasPaths.ts').registerAliasPaths(REPO, 'src/');
});
afterAll(() => {
  dropLoaded();
  internal._extensions['.ts'] = before.ts;
  internal._resolveFilename = before.resolve;
});

beforeEach(() => {
  shown.clear();
  fetchChannel = async () => channel;
  // PanelLoader scans src, not dist, only in development.
  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('BOT_ID', 'b1');
  vi.stubEnv('BOT_MANAGER_UPDATE_TOKEN', 't1');
  vi.stubEnv('BOT_MANAGER_INTERNAL_URL', 'http://manager.test:8080');
  vi.stubGlobal('process', Object.assign(Object.create(process), { send: undefined }));
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  manager = fakeManager({
    updates: { status: 200, body: { success: true, checked: true, hasUpdates: false, behindBy: 0 } },
    'update-status': running,
  });
  dropLoaded();
  storage = load('bot/internalSetup/utils/panel/persistentPanelStorage.ts');
  client = {
    guilds: { cache: new Map([[OTHER_GUILD, {}], [GUILD, {}]]) },
    channels: { fetch: () => fetchChannel() },
    buttonHandlers: new Map(), dropdownHandlers: new Map(), modalHandlers: new Map(),
  };
  panels = load('bot/internalSetup/utils/panelManager.ts').getPanelManager(client);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('a bot that starts while the manager still reports its update as running', () => {
  it('draws every stored Update panel again at the end of the update', async () => {
    await store('m1', GUILD);
    await store('m0');
    await panels.loadPanels();
    await panels.recoverPanels();
    await pass(4);
    for (const id of ['m0', 'm1']) {
      expect(lastView(id).text, id).toContain(STARTING);
      expect(lastView(id).disabled, id).toContain('update_system');
    }
    await pass(56);
    manager.answers['update-status'] = ended;
    await pass(5);
    const updater = load('updater/index.ts').getUpdateStatus();
    expect(updater, 'the follow took the end').toMatchObject({ inProgress: false, lastUpdate: UPDATED });
    for (const id of ['m0', 'm1']) {
      expect(lastView(id).text, id).toContain(LAST_UPDATE);
      expect(lastView(id).text, id).not.toContain(STARTING);
      expect(lastView(id).text, id).toContain('Up to Date');
    }
  });

  it('draws the end on a panel whose channel could not be read at the start', async () => {
    await store('m1', GUILD);
    await panels.loadPanels();
    fetchChannel = async () => { throw new Error('connect ETIMEDOUT'); };
    await panels.recoverPanels();
    await pass(4);
    expect(shown.has('m1')).toBe(false);
    fetchChannel = async () => channel;
    manager.answers['update-status'] = ended;
    await pass(5);
    expect(lastView('m1').text).toContain(LAST_UPDATE);
  });

  it('follows the update also when the panel records of one server could not be read', async () => {
    await store('m1', GUILD);
    await panels.loadPanels();
    const read = storage.loadPersistentPanels;
    storage.loadPersistentPanels = async (guildId?: string) => {
      if (guildId === OTHER_GUILD) throw new Error('not loaded');
      return read(guildId);
    };
    await panels.recoverPanels();
    await pass(4);
    manager.answers['update-status'] = ended;
    await pass(5);
    expect(lastView('m1').text).toContain(LAST_UPDATE);
  });
});

it('PanelLoader registers the copy of each system panel that the rest of the bot imported', async () => {
  const files = fs.readdirSync(path.join(SRC, 'bot/internalSetup/panels')).filter(file => file.endsWith('.ts'));
  const imported = files.map(file => load(`bot/internalSetup/panels/${file}`).default);
  await panels.loadPanels();
  expect(imported.length).toBeGreaterThan(0);
  for (const panel of imported) expect(client.panels.get(panel.id) === panel, panel.id).toBe(true);
});
