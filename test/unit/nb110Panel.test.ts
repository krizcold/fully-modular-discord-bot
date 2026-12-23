import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { heldApi, mount, settle } from '../helpers/jsxRig';

// NB110 in the App Store tab (AppStorePanel.jsx): a module card's Update shows the answer of an update that waits for
// the bot's restart, and an open tab stops saying that a version waits once the restarted bot has loaded it.

const FILE = path.join(__dirname, '../../src/webui/public/components/AppStorePanel.jsx');
const NEEDS = 'Needs the GuildVoiceStates gateway intent this session did not request; restart the bot to load it.';
const LINE = `m 2.0.0 is not loaded on ALPHA yet: ${NEEDS}`;
const MODULE = { name: 'm', version: '2.0.0', repoId: 'r1' };

afterEach(() => { vi.useRealTimers(); });

function globals() {
  const held = heldApi();
  const toasts: unknown[][] = [];
  const handlers = new Map<string, (data?: unknown) => void>();
  return {
    held, toasts, handlers,
    names: {
      api: held.api,
      showToast: (...args: unknown[]) => { toasts.push(args); },
      wsClient: { on: (event: string, fn: (data?: unknown) => void) => { handlers.set(event, fn); return () => handlers.delete(event); } },
      window: { location: { hash: '' }, addEventListener: () => undefined, removeEventListener: () => undefined },
    },
  };
}

type Globals = ReturnType<typeof globals>;

async function answer(g: Globals, url: string, value: unknown): Promise<void> {
  const call = g.held.calls.find(c => c.url === url && !c.done);
  if (!call) throw new Error(`no open call of ${url}`);
  call.answer(value);
  await settle();
}

const asked = (g: Globals, url: string) => g.held.calls.filter(c => c.url === url).length;

describe("the Update button of a module's card", () => {
  async function updated(result: unknown) {
    const g = globals();
    const onModuleChanged = vi.fn();
    const view = mount(FILE, 'ModulesView', {
      modules: [MODULE], installed: { m: { name: 'm', version: '1.0.0', loaded: true } }, installJobs: {}, ownJobIds: new Set(), onJobQueued: () => undefined,
      categories: ['all'], categoryFilter: 'all', onCategoryChange: () => undefined, onSelectModule: () => undefined, onModuleChanged, repositories: [{ id: 'r1' }], tiers: {},
    }, g.names);
    view.button(/^Check Updates$/).props.onClick();
    await answer(g, '/update/check-all', { success: true, modules: { updates: [{ moduleName: 'm', hasUpdate: true, installedVersion: '1.0.0', availableVersion: '2.0.0' }] } });
    view.button(/^Update$/).props.onClick({ stopPropagation: () => undefined });
    await answer(g, '/update/module-and-reload/m', result);
    return { g, onModuleChanged, button: view.button(/^Update$/) };
  }

  it('an update that waits: its text in a sticky warning, no update offered any more, the list read again', async () => {
    const text = `m 2.0.0 was updated. It is not loaded on this machine yet: ${NEEDS}`;
    const r = await updated({ success: false, download: { success: true }, reload: null, message: text });
    expect(r.g.toasts).toEqual([[text, 'warning', { sticky: true }]]);
    expect(r.button).toBeUndefined();
    expect(r.onModuleChanged).toHaveBeenCalledTimes(1);
  });

  it('an update that was not stored: its error, and the update stays offered', async () => {
    const r = await updated({ success: false, download: { success: false }, reload: null, error: 'the database did not answer' });
    expect(r.g.toasts).toEqual([['the database did not answer', 'warning', { sticky: true }]]);
    expect(r.button).toBeDefined();
    expect(r.onModuleChanged).not.toHaveBeenCalled();
  });

  it('an applied update shows no toast, as before (guard)', async () => {
    const r = await updated({ success: true, download: { success: true }, reload: null, message: 'Updated and reloaded m' });
    expect(r.g.toasts).toEqual([]);
    expect(r.button).toBeUndefined();
    expect(r.onModuleChanged).toHaveBeenCalledTimes(1);
  });
});

describe('an open tab while a version waits for the restart', () => {
  const waiting = [{ module: 'm', version: '2.0.0', machine: 'ALPHA', error: NEEDS, waiting: true }];
  const bundle = (moduleFailures: unknown[]) => ({ success: true, modules: [MODULE], installed: [{ name: 'm', version: '2.0.0', loaded: false }], moduleFailures, repositories: [{ id: 'r1' }] });
  const tick = async () => { await vi.advanceTimersByTimeAsync(10_000); await settle(); };

  async function open(moduleFailures: unknown[]) {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const g = globals();
    const page = mount(FILE, 'AppStorePanel', {}, g.names);
    await answer(g, '/appstore/bundle', bundle(moduleFailures));
    return { g, shows: (line: string) => page.text(page.tree!).includes(line), page };
  }

  it("reads the list again after 'bot:startup' until the version loaded, through a read that fails, then stops", async () => {
    const { g, shows } = await open(waiting);
    expect(shows(LINE)).toBe(true);
    g.handlers.get('bot:startup')!();
    await answer(g, '/appstore/bundle', bundle(waiting));
    expect(shows(LINE)).toBe(true);
    await tick();
    await answer(g, '/appstore/installed', { success: true, modules: [], moduleFailuresUnread: 'connect ECONNREFUSED' });
    await tick();
    g.held.calls.find(c => c.url === '/appstore/installed' && !c.done)!.fail('the bot is starting');
    await settle();
    await tick();
    await answer(g, '/appstore/installed', { success: true, modules: [{ name: 'm', version: '2.0.0', loaded: true }], moduleFailures: [] });
    expect(shows(LINE)).toBe(false);
    expect(shows('INSTALLED')).toBe(true);
    const reads = asked(g, '/appstore/installed');
    await tick();
    expect(asked(g, '/appstore/installed')).toBe(reads);
  });

  it('a version that failed to load starts no such reads (guard)', async () => {
    const { g } = await open([{ module: 'm', version: '2.0.0', machine: 'ALPHA', error: 'boom' }]);
    await tick();
    expect(asked(g, '/appstore/installed')).toBe(0);
  });
});
