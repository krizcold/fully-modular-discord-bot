import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pageHelpers } from '../helpers/devPageHelpers';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const babel = require('@babel/core');

const SRC = path.join(__dirname, '../../src/webui/public/components/update/UpdateStatus.jsx');

type Node = { type: unknown; props: Record<string, unknown> | null; children: unknown[] };

function load(api: Record<string, unknown>) {
  const code = babel.transformSync(fs.readFileSync(SRC, 'utf8'), {
    presets: [[require.resolve('@babel/preset-react'), { runtime: 'classic' }]],
    babelrc: false,
    configFile: false,
  }).code;
  let state: unknown[] = [];
  let effects: Record<number, (() => void) | true> = {};
  let slot = 0;
  const React = {
    useState(init: unknown) {
      const i = slot++;
      const mine = state;
      if (!(i in mine)) mine[i] = typeof init === 'function' ? (init as () => unknown)() : init;
      return [mine[i], (v: unknown) => { mine[i] = v; }];
    },
    useEffect(fn: () => (() => void) | void) {
      const i = slot++;
      if (!(i in effects)) effects[i] = fn() || true;
    },
    createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): Node => ({ type, props, children }),
  };
  const reload = vi.fn();
  const ctx: Record<string, unknown> = {
    ...pageHelpers(), React, api, setTimeout, clearTimeout, Date, JSON, URLSearchParams, Promise,
    confirm: () => true, disabledButtonStyle: () => ({}),
    window: { location: { reload } },
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  const render = () => {
    slot = 0;
    return (ctx.UpdateStatus as (p: unknown) => Node)({ api: ctx.api, status: { crashHistory: [] }, onRefresh: () => {} });
  };
  const unmount = () => {
    for (const c of Object.values(effects)) if (typeof c === 'function') c();
    effects = {};
    state = [];
  };
  return { ctx, reload, get state() { return state; }, render, unmount };
}

function findHandler(tree: unknown, name: string): (() => Promise<void>) | null {
  if (!tree || typeof tree !== 'object') return null;
  if (Array.isArray(tree)) {
    for (const t of tree) { const h = findHandler(t, name); if (h) return h; }
    return null;
  }
  const n = tree as Node;
  const onClick = n.props?.onClick as { name?: string } | undefined;
  if (onClick && onClick.name === name) return onClick as () => Promise<void>;
  return findHandler(n.children, name);
}

afterEach(() => { vi.useRealTimers(); });

// NB100: the Update tab shows the manager's own text for the update it asked for, read through GET /update/progress.
describe('C12-2: the Update tab follows an update it started', () => {
  type Progress = { state: string; text?: string; result?: string; cause?: string; answered?: boolean } | 'down' | 'hangs';
  const FAILED = 'The update to 3f2b8c1 failed while it was built, so nothing was changed. src/index.ts(12,5): error TS2322';
  const BUILDING = { state: 'running', text: 'Building the new version. The bot stays online meanwhile.' };
  const MINUTE = 60 * 1000;

  function tab(trigger: Record<string, unknown> = { success: true, outcome: 'accepted', updateId: 'u1', since: 5, message: 'Bot Manager accepted the update.' }, onLoad: Progress = { state: 'none' }) {
    vi.useFakeTimers();
    const server = { progress: onLoad, trigger: trigger as Record<string, unknown> | Error, gets: [] as string[] };
    const rig = load({
      post: vi.fn(async (url: string) => {
        if (url === '/update/modules') return { success: true, message: 'Updated 1 module(s)' };
        if (server.trigger instanceof Error) throw server.trigger;
        return server.trigger;
      }),
      get: vi.fn((url: string) => {
        server.gets.push(url);
        if (server.progress === 'hangs') return new Promise(() => undefined);
        return server.progress === 'down' ? Promise.reject(new Error('ECONNREFUSED')) : Promise.resolve({ success: true, ...server.progress });
      }),
    });
    rig.render();
    const loadReads = server.gets.splice(0);
    server.progress = BUILDING;
    rig.state[1] = { success: true, baseCode: { hasUpdates: true }, modules: { updatesAvailable: 1, updates: [] } };
    const press = (name = 'triggerSystemUpdate') => findHandler(rig.render(), name)!();
    const message = () => rig.state.find(s => s && typeof s === 'object' && 'text' in (s as object)) as { type: string; text: string; reload?: boolean } | undefined;
    return { server, rig, press, message, loadReads };
  }
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it('a failed build ends the watch with the text of the manager, and nothing is read afterwards', async () => {
    const { server, rig, press, message } = tab();
    await press();
    expect(message()?.text).toBe('Bot Manager accepted the update.');
    await pass(5000);
    expect(message()).toMatchObject({ type: 'info', text: BUILDING.text });
    server.progress = { state: 'ended', result: 'failed', text: FAILED };
    await pass(5000);
    expect(message()).toMatchObject({ type: 'error', text: FAILED });
    expect(server.gets).toEqual(['/update/progress?id=u1&since=5', '/update/progress?id=u1&since=5']);
    await pass(11 * MINUTE);
    expect(server.gets).toHaveLength(2);
    expect(message()?.text).toBe(FAILED);
    expect(rig.reload).not.toHaveBeenCalled();
  });

  it('NB133: a module update says that no restart is needed only when nothing was left out', async () => {
    const note = 'The main file changed, so this change needs a restart of the bot.';
    const { server, press, message } = tab({ success: true, reload: { reloaded: ['m'] }, note });
    await press('triggerModuleUpdate');
    expect(message()?.text).toBe(`Updated 0 module(s), hot-reloaded 1. ${note}`);
    server.trigger = { success: true, reload: { reloaded: ['m'] } };
    await press('triggerModuleUpdate');
    expect(message()?.text).toBe('Updated 0 module(s), hot-reloaded 1. No restart needed.');
  });

  it('a swap takes the server down for a while, then the new process gives the updated text', async () => {
    const { server, press, message } = tab();
    await press();
    await pass(5000);
    server.progress = 'down';
    await pass(5000);
    expect(message()?.text).toBe('The bot does not answer right now. This page keeps asking how the update went.');
    await pass(4 * MINUTE);
    server.progress = { state: 'ended', result: 'updated', text: 'Updated to 3f2b8c1. Left out: poll.' };
    await pass(5000);
    expect(message()).toMatchObject({ type: 'success', text: 'Updated to 3f2b8c1. Left out: poll.' });
  });

  it.each([
    ['the bot has not answered for 5 minutes.', 'down' as Progress, true],
    ['the bot has not answered for 5 minutes.', 'hangs' as Progress, true],
    ['the manager has not answered for 5 minutes.', { state: 'no-answer', cause: 'connect ECONNREFUSED', answered: false } as Progress, false],
    ['the manager gave no usable answer for 5 minutes (Bot Manager returned 502).', { state: 'no-answer', cause: 'Bot Manager returned 502', answered: true } as Progress, false],
  ])("can't confirm: %s (%#)", async (cause, progress, reload) => {
    const { server, rig, press, message } = tab();
    server.progress = progress;
    await press();
    await pass(4 * MINUTE);
    expect(message()?.text).not.toContain("Can't confirm");
    await pass(2 * MINUTE);
    expect(message()?.text).toBe(`Can't confirm how the update ended: ${cause}`);
    expect(JSON.stringify(rig.render()).includes('"Reload"')).toBe(reload);
    const reads = server.gets.length;
    await pass(5 * MINUTE);
    expect(server.gets).toHaveLength(reads);
  });

  it("an unknown answer is shown and the update is followed by the moment of the press; a refusal is only shown", async () => {
    const unknown = "Can't confirm whether the update started: the manager did not answer.";
    const { server, press, message } = tab({ success: false, outcome: 'unknown', since: 5, error: unknown });
    await press();
    expect(message()).toMatchObject({ type: 'error', text: unknown });
    await pass(5000);
    expect(server.gets).toEqual(['/update/progress?since=5']);
    server.progress = { state: 'ended', result: 'failed', text: FAILED };
    await pass(5000);
    server.trigger = { success: false, outcome: 'refused', error: 'The update did not start: busy' };
    await press();
    await pass(MINUTE);
    expect(message()?.text).toBe('The update did not start: busy');
    expect(server.gets).toHaveLength(2);
  });

  it.each(['triggerSystemUpdate', 'triggerUpdateEverything'])("%s: a lost answer to the request says can't confirm and the update is followed", async name => {
    const { server, rig, press, message } = tab();
    server.trigger = new Error('Failed to fetch');
    const since = Date.now();
    await press(name);
    expect(message()).toMatchObject({ type: 'error', text: "Can't confirm whether the update started: the bot did not answer." });
    expect(JSON.stringify(rig.render()).includes('Updated 1 module(s)')).toBe(name === 'triggerUpdateEverything');
    await pass(5000);
    expect(server.gets).toEqual(['/update/progress?ago=5000']);
    server.progress = { state: 'ended', result: 'updated', text: 'Updated to 3f2b8c1.' };
    await pass(5000);
    expect(server.gets).toEqual(['/update/progress?ago=5000', '/update/progress?ago=10000']);
    expect(message()).toMatchObject({ type: 'success', text: 'Updated to 3f2b8c1.' });
  });

  it('an error the bot itself answered is shown as a failure and nothing is followed', async () => {
    const { server, press, message } = tab();
    server.trigger = Object.assign(new Error('boom'), { status: 500, body: { success: false, error: 'boom' } });
    await press();
    await pass(MINUTE);
    expect(message()?.text).toBe('Failed to trigger system update: boom');
    expect(server.gets).toEqual([]);
  });

  it('Update Everything keeps the answer of the module step beside the outcome', async () => {
    const { server, rig, press, message } = tab();
    await press('triggerUpdateEverything');
    server.progress = { state: 'ended', result: 'failed', text: FAILED };
    await pass(5000);
    expect(message()?.text).toBe(FAILED);
    expect(JSON.stringify(rig.render())).toContain('Updated 1 module(s)');
  });

  it('the outcome survives a tab switch', async () => {
    const { server, rig, press, message } = tab();
    await press();
    rig.unmount();
    server.progress = { state: 'ended', result: 'failed', text: FAILED };
    await pass(5000);
    rig.render();
    expect(message()?.text).toBe(FAILED);
  });

  it('on load it reads the progress once, shows the phase of a running update and follows it to its end', async () => {
    const { server, message, loadReads } = tab(undefined, BUILDING);
    expect(loadReads).toEqual(['/update/progress']);
    await pass(0);
    expect(message()).toMatchObject({ type: 'info', text: BUILDING.text });
    server.progress = { state: 'ended', result: 'updated', text: 'Updated to 3f2b8c1.' };
    await pass(5000);
    expect(message()).toMatchObject({ type: 'success', text: 'Updated to 3f2b8c1.' });
    await pass(MINUTE);
    expect(server.gets).toEqual(['/update/progress']);
  });

  it.each<[Progress]>([
    [{ state: 'none' }],
    [{ state: 'ended', result: 'updated', text: 'Updated to 9b62dca.' }],
    [{ state: 'cant-confirm', text: "Can't confirm how the last update ended: x" }],
    [{ state: 'no-answer', cause: 'x', answered: false }],
    ['down'],
  ])('on load it shows nothing and follows nothing when no update runs (%#)', async onLoad => {
    const { server, message, loadReads } = tab(undefined, onLoad);
    await pass(MINUTE);
    expect(loadReads).toEqual(['/update/progress']);
    expect(message()).toBeUndefined();
    expect(server.gets).toEqual([]);
  });

  it('a tab opened again keeps the running watch, and after its end asks again', async () => {
    const { server, rig, press, message } = tab();
    await press();
    rig.unmount();
    rig.render();
    expect(server.gets).toEqual([]);
    server.progress = { state: 'ended', result: 'failed', text: FAILED };
    await pass(5000);
    rig.unmount();
    server.gets.length = 0;
    server.progress = BUILDING;
    rig.render();
    await pass(0);
    expect(server.gets).toEqual(['/update/progress']);
    expect(message()).toMatchObject({ type: 'info', text: BUILDING.text });
  });

  it('a second accepted update stops the first watch', async () => {
    const { server, press } = tab();
    await press();
    server.trigger = { success: true, outcome: 'accepted', updateId: 'u2', since: 9, message: 'Bot Manager accepted the update.' };
    await press();
    await pass(10_000);
    expect(server.gets).toEqual(['/update/progress?id=u2&since=9', '/update/progress?id=u2&since=9']);
  });
});
