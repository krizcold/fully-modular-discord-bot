import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';
import { pageHelpers } from '../helpers/devPageHelpers';
import { mount, settle } from '../helpers/jsxRig';
import { createPluginRoutes } from '../../src/webui/routes/plugins';
import { IPC_TIMEOUT_MODULE_OP_MS } from '../../src/webui/constants';

// NB88 webui-1, webui-4 and data-1 in the web UI: what the Plugin Studio routes answer for a bot that did not answer or
// has not confirmed a save, and what the tab shows for each.

const PANEL = fileURLToPath(new URL('../../src/webui/public/components/PluginStudioPanel.jsx', import.meta.url));

async function route(method: 'get' | 'post' | 'delete', path: string, answer: unknown, req: object = {}) {
  const router = createPluginRoutes({ panelIpc: async () => answer } as never) as any;
  const layer = router.stack.find((l: any) => l.route?.path === path && l.route.methods[method]);
  const handlers = layer.route.stack.map((s: any) => s.handle);
  const res: any = { code: 200, body: undefined, status(c: number) { this.code = c; return this; }, json(b: unknown) { this.body = b; return this; } };
  await handlers[handlers.length - 1]({ params: {}, body: '', ...req }, res);
  return res;
}

describe('the routes', () => {
  it('webui-1: a publish the bot did not answer in time says it can\'t confirm, not that it failed', async () => {
    const res = await route('post', '/publish', { success: false, error: 'IPC request timed out', noAnswer: 'timeout' });
    expect(res.code).toBe(503);
    expect(res.body.code).toBe('no-answer');
    expect(res.body.error).toContain('can\'t confirm whether the commands were published');
  });

  it('webui-1: publish asks the bot for the module-op wait, and the other routes keep the default', async () => {
    const waits: Array<[string, unknown]> = [];
    const router = createPluginRoutes({ panelIpc: async (type: string, _d: unknown, ...rest: unknown[]) => { waits.push([type, rest[0]]); return { success: true }; } } as never) as any;
    const res: any = { status() { return this; }, json() { return this; } };
    for (const [path, method] of [['/publish', 'post'], ['/catalog', 'get'], ['/', 'get']] as const) {
      const layer = router.stack.find((l: any) => l.route?.path === path && l.route.methods[method]);
      await layer.route.stack[layer.route.stack.length - 1].handle({ params: {}, body: '' }, res);
    }
    expect(waits).toEqual([['plugins:publish', IPC_TIMEOUT_MODULE_OP_MS], ['plugins:catalog', undefined], ['plugins:list', undefined]]);
  });

  it('webui-1: panelIpc hands the wait it is given to the IPC send, and the default wait otherwise', async () => {
    const { BotManager } = await import('../../src/webui/botManager');
    const { IPC_TIMEOUT_MS } = await import('../../src/webui/constants');
    const sent: unknown[] = [];
    const self = { sendIPCMessage: async (_t: string, _d: unknown, ms?: number) => { sent.push(ms); return { success: true }; } };
    await BotManager.prototype.panelIpc.call(self, 'plugins:publish', {}, IPC_TIMEOUT_MODULE_OP_MS);
    await BotManager.prototype.panelIpc.call(self, 'panel:live', {});
    expect(sent).toEqual([IPC_TIMEOUT_MODULE_OP_MS, IPC_TIMEOUT_MS]);
  });

  it('a publish, save or delete whose bot stopped or did not answer in time says it can\'t confirm and how to check', async () => {
    const stopped = { success: false, error: 'bot process exited before replying', noAnswer: 'stopped' };
    const late = { success: false, error: 'IPC request timed out', noAnswer: 'timeout' };
    const publish = await route('post', '/publish', stopped);
    expect(publish.body).toMatchObject({ code: 'no-answer' });
    expect(publish.body.error).toContain('The bot stopped before it answered, so it can\'t confirm whether the commands were published');
    const save = await route('post', '/save', late, { body: JSON.stringify({ plugin: {} }) });
    expect(save.body.error).toBe('The bot did not answer in time, so it can\'t confirm whether the plugin was saved. Reload Plugin Studio and open the plugin to check.');
    const del = await route('delete', '/:id', stopped, { params: { id: 'abc' } });
    expect(del.body.error).toBe('The bot stopped before it answered, so it can\'t confirm whether the plugin was deleted. Reload Plugin Studio to check.');
  });

  it('webui-4: a request no handler answered says the module may not be loaded, not to start the bot', async () => {
    const res = await route('get', '/catalog', { success: false, error: 'IPC request timed out', noAnswer: 'timeout' });
    expect(res.body.code).toBe('no-answer');
    expect(res.body.error).toContain('plugin-runtime module may not be loaded');
  });

  it('data-1: a save the bot has not confirmed answers 202 with pending', async () => {
    const res = await route('delete', '/:id', { success: true, pending: true, message: 'not confirmed as saved yet; reload in a moment to check' }, { params: { id: 'abc' } });
    expect(res.code).toBe(202);
    expect(res.body.pending).toBe(true);
  });
});

function panelWith(answers: Record<string, (body?: unknown) => Promise<unknown>>) {
  const toasts: Array<{ message: string; type: string }> = [];
  const call = (method: string) => (url: string, body?: unknown) => {
    const key = `${method} ${url}`;
    const answer = answers[key];
    return answer ? answer(body) : new Promise(() => undefined);
  };
  const api = { get: call('GET'), post: call('POST'), put: call('PUT'), delete: call('DELETE') };
  const panel = mount(PANEL, 'PluginStudioPanel', {}, {
    ...pageHelpers(),
    api,
    showToast: (message: string, type: string) => toasts.push({ message, type }),
    wsClient: { on: () => () => undefined },
    confirm: () => true,
    localStorage: { getItem: () => null, setItem: () => undefined },
    DevModulesPanel: () => ({ type: 'div', props: {}, children: [] }),
  });
  return { panel, toasts };
}

const httpError = (status: number, body: { error: string; code?: string }) => Object.assign(new Error(body.error), { status, body });

describe('the Plugin Studio tab', () => {
  it('webui-4: shows one line when the plugin-runtime module is off', async () => {
    const off = { success: false, code: 'module-off', error: 'The plugin-runtime module is turned off. Turn the module on to build plugins, then reload Plugin Studio.' };
    const { panel } = panelWith({ 'GET /plugins/catalog': async () => off, 'GET /plugins': async () => off });
    await settle();
    expect(panel.text(panel.tree!)).toContain('The plugin-runtime module is turned off. Turn the module on to build plugins');
  });

  it('webui-4: shows one line when the bot is in maintenance', async () => {
    const held = { success: false, ok: false, code: 'maintenance', error: 'the bot is in maintenance' };
    const { panel } = panelWith({ 'GET /plugins/catalog': async () => held, 'GET /plugins': async () => held });
    await settle();
    expect(panel.text(panel.tree!)).toContain('The bot is in maintenance');
  });

  it('webui-4: a bot that did not answer is not told to start', async () => {
    const err = httpError(503, { code: 'no-answer', error: 'The bot did not answer. The plugin-runtime module may not be loaded: check that it is installed and turned on, then try again.' });
    const { panel } = panelWith({ 'GET /plugins/catalog': async () => { throw err; }, 'GET /plugins': async () => { throw err; } });
    await settle();
    const text = panel.text(panel.tree!);
    expect(text).toContain('plugin-runtime module may not be loaded');
    expect(text).not.toContain('Start the bot');
  });

  it('webui-1: a publish with no answer in time shows a warning that it can\'t confirm, not "Publish failed"', async () => {
    const cant = 'The bot did not answer in time, so it can\'t confirm whether the commands were published.';
    const { panel, toasts } = panelWith({
      'GET /plugins/catalog': async () => ({ success: true, catalog: { templates: [], triggers: [], blocks: [] }, testGuild: true }),
      'GET /plugins': async () => ({ success: true, plugins: [], unpublished: ['/x is new'], intentNeeds: { needs: [] } }),
      'GET /plugins/guild-info': async () => ({ success: true, guild: null }),
      'POST /plugins/publish': async () => { throw httpError(503, { code: 'no-answer', error: cant }); },
    });
    await settle();
    panel.button(/Publish commands/)!.props.onClick();
    await settle();
    expect(toasts).toContainEqual({ message: cant, type: 'warning' });
    expect(toasts.some(t => t.message.startsWith('Publish failed'))).toBe(false);
  });

  it('labels the list of changes so a removal still on Discord reads right', async () => {
    const { panel } = panelWith({
      'GET /plugins/catalog': async () => ({ success: true, catalog: { templates: [], triggers: [], blocks: [] }, testGuild: true }),
      'GET /plugins': async () => ({ success: true, plugins: [], unpublished: ['/old was removed and is still on Discord'], intentNeeds: { needs: [] } }),
      'GET /plugins/guild-info': async () => ({ success: true, guild: null }),
    });
    await settle();
    const text = panel.text(panel.tree!);
    expect(text).toContain('Changes to publish: /old was removed and is still on Discord');
    expect(text).not.toContain('Not on Discord yet');
  });
});

// The editor (PsEditor) needs a browser's layout and selection calls the rig does not have, so its save and delete
// read their answers through psSaveAnswer and psDeleteAnswer, which the rig can call.
const answerOf = (name: string, res: unknown) => mount(PANEL, name, res as Record<string, any>, { api: {}, showToast: () => undefined, wsClient: { on: () => () => undefined } }).tree as any;

describe('the editor\'s answers to a save and a delete', () => {
  const PENDING = 'not confirmed as saved yet; reload in a moment to check';

  it('data-1: a pending save warns that it reached the bot and keeps the editor not saved', () => {
    expect(answerOf('psSaveAnswer', { success: true, pending: true, message: PENDING, plugin: { name: 'Welcome' } }))
      .toEqual({ toast: `Welcome reached the bot and is ${PENDING}`, type: 'warning', dirty: true });
    expect(answerOf('psSaveAnswer', { success: true, plugin: { name: 'Welcome' } })).toEqual({ toast: 'Saved Welcome', type: 'success', dirty: false });
  });

  it('data-1: a pending delete warns that it reached the bot', () => {
    expect(answerOf('psDeleteAnswer', { success: true, pending: true, message: PENDING })).toEqual({ toast: `The delete reached the bot and is ${PENDING}`, type: 'warning' });
  });

  it('engine-6: the editor opens with the warnings plugins:get gave', () => {
    const warnings = [{ path: 'panels[0]', message: 'Panel "Ideas" is in an old format' }];
    expect(answerOf('psOpenIssues', warnings)).toEqual({ errors: [], warnings });
    expect(answerOf('psOpenIssues', [])).toBeNull();
  });

  it('a save or delete with no answer warns that it can\'t confirm', () => {
    const cant = { success: false, code: 'no-answer', error: 'The bot did not answer in time, so it can\'t confirm whether the plugin was saved.' };
    expect(answerOf('psSaveAnswer', cant)).toEqual({ toast: cant.error, type: 'warning', dirty: true });
    expect(answerOf('psDeleteAnswer', cant)).toEqual({ toast: cant.error, type: 'warning' });
  });
});
