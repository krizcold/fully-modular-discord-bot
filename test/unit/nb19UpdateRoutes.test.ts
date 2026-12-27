import { beforeEach, describe, expect, it, vi } from 'vitest';

// NB19 row 72, the web UI's update routes: an update whose list of installed modules can't be confirmed as saved (T9)
// reloads the module where the route reloads, then answers success false with T9.

const up = vi.hoisted(() => ({ single: null as any, bulk: null as any }));
vi.mock('../../src/updater', async orig => {
  const real = await orig<any>();
  return { ...real, triggerModuleUpdate: async () => up.single, triggerAllModuleUpdates: async () => up.bulk };
});

import { createUpdateRouter } from '../../src/webui/routes/update';
import type { BulkModuleUpdateResult } from '../../src/updater';

const T9 = "Module alpha is updated, but the list of installed modules can't be confirmed as saved: /data/global/appstore/installed.json is written, but the disk did not confirm the sync of /data/global/appstore (EIO), so can't confirm it is stored. Check the disk, then restart the machine. Its backup is kept at /data/global/appstore/backups/alpha-1.";

function route(router: any, method: string, routePath: string): (req: any, res: any) => any {
  const layer = router.stack.find((l: any) => l.route?.path === routePath && l.route.methods[method]);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}
function fakeRes(): any {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.json = (body: any) => { res.body = body; return res; };
  return res;
}
const bot = {
  reloadModule: vi.fn(async () => ({ success: true })),
  reloadModules: vi.fn(async () => ({ success: true, reloaded: ['alpha'], failed: [] })),
  applyModule: vi.fn(async () => ({ outcome: 'applied', text: null })),
  applyModules: async (changes: unknown[]) => Promise.all(changes.map(c => (bot.applyModule as (change: unknown) => Promise<unknown>)(c))),
};
const bulk = (): BulkModuleUpdateResult => ({
  success: false, totalAttempted: 1, totalUpdated: 1,
  updated: [{ moduleName: 'alpha', oldVersion: '1.0.0', newVersion: '1.1.0', listUnconfirmed: T9 }],
  failed: [], checkErrors: [], skipped: [],
});

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  bot.reloadModule.mockClear();
  bot.reloadModules.mockClear();
  bot.applyModule.mockClear();
  up.single = { success: true, moduleName: 'alpha', oldVersion: '1.0.0', newVersion: '1.1.0', listUnconfirmed: T9 };
  up.bulk = bulk();
});

describe('NB133: the update routes on a bot that keeps its data in files, a part not loaded', () => {
  const NOTE = 'alpha runs without a part of it: hooks.js (boom) did not load.';
  it('the message and the note name the file', async () => {
    delete up.single.listUnconfirmed;
    delete up.bulk.updated[0].listUnconfirmed;
    up.bulk.success = true;
    bot.reloadModule.mockResolvedValueOnce({ success: true, note: NOTE } as never);
    bot.reloadModules.mockResolvedValueOnce({ success: true, reloaded: ['alpha'], failed: [], notes: [{ moduleName: 'alpha', note: NOTE }] } as never);
    const one = fakeRes();
    await route(createUpdateRouter(bot as never), 'post', '/module-and-reload/:name')({ params: { name: 'alpha' }, body: {} }, one);
    expect(one.body).toMatchObject({ success: true, note: NOTE, message: `Updated and reloaded alpha. ${NOTE}` });
    const all = fakeRes();
    await route(createUpdateRouter(bot as never), 'post', '/modules-and-reload')({ params: {}, body: {} }, all);
    expect(all.body).toMatchObject({ success: true, note: NOTE, message: `Updated 1 module(s); reloaded the updated module(s). ${NOTE}` });
  });
});

it.each([
  ['timeout', 'the bot did not answer in time'],
  ['stopped', 'the bot stopped before it answered'],
])('S5-7: a reload after an update that the bot process did not answer (%s) is told as not confirmed, with where to look', async (noAnswer, why) => {
  delete up.single.listUnconfirmed;
  delete up.bulk.updated[0].listUnconfirmed;
  up.bulk.success = true;
  const unanswered = { success: false, noAnswer, error: 'IPC WORDS' };
  bot.reloadModule.mockResolvedValueOnce(unanswered as never);
  bot.reloadModules.mockResolvedValueOnce({ ...unanswered, reloaded: [], failed: [{ moduleName: 'alpha', error: 'IPC WORDS' }] } as never);
  const one = fakeRes();
  await route(createUpdateRouter(bot as never), 'post', '/module-and-reload/:name')({ params: { name: 'alpha' }, body: {} }, one);
  expect(one.body).toMatchObject({ success: false, download: { success: true }, reload: unanswered, message: `Updated alpha, but can't confirm whether it was reloaded: ${why}. The bot's log under Logs tells.` });
  const all = fakeRes();
  await route(createUpdateRouter(bot as never), 'post', '/modules-and-reload')({ params: {}, body: {} }, all);
  expect(all.body).toMatchObject({ success: false, download: { totalUpdated: 1 }, reload: unanswered, message: `Updated 1 module(s); can't confirm whether the updated module(s) were reloaded: ${why}. The bot's log under Logs tells.` });
});

it('S5-7: a reload after an update that failed, or was never sent, stays a failure', async () => {
  delete up.single.listUnconfirmed;
  delete up.bulk.updated[0].listUnconfirmed;
  bot.reloadModule.mockResolvedValueOnce({ success: false, error: 'Bot is not running' } as never);
  bot.reloadModules.mockResolvedValueOnce({ success: false, error: 'Bot is not running', reloaded: [], failed: [{ moduleName: 'alpha', error: 'Bot is not running' }] } as never);
  const one = fakeRes();
  await route(createUpdateRouter(bot as never), 'post', '/module-and-reload/:name')({ params: { name: 'alpha' }, body: {} }, one);
  expect(one.body).toMatchObject({ success: false, message: 'Updated alpha but reload failed: Bot is not running' });
  const all = fakeRes();
  await route(createUpdateRouter(bot as never), 'post', '/modules-and-reload')({ params: {}, body: {} }, all);
  expect(all.body).toMatchObject({ success: false, message: 'Updated 1 module(s); reload had issues' });
});

it('NB133: POST /modules-and-reload on a Postgres bot, one module loaded in part, one with start-up code running and one failed: the message has the texts of all three, each once', async () => {
  const note = (name: string) => `${name} runs without a part of it: hooks.js (boom) did not load.`;
  const answers: Record<string, object> = {
    a: { outcome: 'applied', loaded: true, error: null, text: `a 2.0.0 was updated and loaded on this machine. ${note('a')}`, note: note('a') },
    b: { outcome: 'loaded', loaded: true, error: null, text: `b still starts. ${note('b')}`, note: note('b') },
    c: { outcome: 'failed', loaded: false, error: 'boom', text: 'c failed to load.' },
  };
  const updated = Object.keys(answers).map(moduleName => ({ moduleName, oldVersion: '1.0.0', newVersion: '2.0.0', published: { module: moduleName } }));
  up.bulk = { ...bulk(), success: true, totalAttempted: 3, totalUpdated: 3, updated };
  bot.applyModule.mockImplementation((async (change: { module: string }) => answers[change.module]) as never);
  const res = fakeRes();
  await route(createUpdateRouter(bot as never), 'post', '/modules-and-reload')({ params: {}, body: {} }, res);
  expect(res.body).toMatchObject({ success: false, message: `Updated 3 module(s). b still starts. ${note('b')} c failed to load. ${note('a')}` });
});

describe('NB151: the web answers on a bot that keeps its data in files', () => {
  const post = async (at: string) => {
    const res = fakeRes();
    await route(createUpdateRouter(bot as never), 'post', at)({ params: { name: 'alpha' }, body: {} }, res);
    return res.body;
  };

  it('an update that kept its number: the commits in the message, and the change in the answer', async () => {
    up.single = { success: true, moduleName: 'alpha', oldVersion: '1.0.0', newVersion: '1.0.0', change: '1.0.0 (b111216 to 5c81bf7)' };
    expect(await post('/modules/:name')).toEqual({ success: true, moduleName: 'alpha', oldVersion: '1.0.0', newVersion: '1.0.0', change: '1.0.0 (b111216 to 5c81bf7)', message: 'Module alpha updated successfully: 1.0.0 (b111216 to 5c81bf7)' });
    expect(await post('/module-and-reload/:name')).toMatchObject({ success: true, message: 'Updated and reloaded alpha', download: { change: '1.0.0 (b111216 to 5c81bf7)' } });
    expect(bot.reloadModule).toHaveBeenCalledTimes(1);
  });

  it('the change is in the answer also when the list is not confirmed, or the new files did not load', async () => {
    const same = { success: true, moduleName: 'alpha', oldVersion: '1.0.0', newVersion: '1.0.0', change: '1.0.0 (new files)' };
    up.single = { ...same, listUnconfirmed: T9 };
    expect(await post('/modules/:name')).toEqual({ ...same, success: false, error: T9 });
    up.single = { ...same, published: { module: 'alpha' } };
    bot.applyModule.mockImplementationOnce((async () => ({ outcome: 'failed', text: 'boom' })) as never);
    expect(await post('/modules/:name')).toMatchObject({ success: false, change: '1.0.0 (new files)', error: 'boom' });
  });

  it('new files that did not load, with the version from before back: no route says that it updated', async () => {
    const error = 'alpha was not updated: its new files did not load (boom). The version from before is back and runs.';
    up.single = { success: true, moduleName: 'alpha', oldVersion: '1.0.0', newVersion: '1.0.0', change: '1.0.0 (new files)' };
    bot.reloadModule.mockResolvedValueOnce({ success: false, error, putBack: true } as never);
    const one = await post('/module-and-reload/:name');
    expect(one).toMatchObject({ success: false, error, download: { success: false, error } });
    expect(one.message).toBeUndefined();
    const update = (moduleName: string) => ({ moduleName, oldVersion: '1.0.0', newVersion: '1.0.0' });
    up.bulk = { ...bulk(), success: true, totalAttempted: 2, totalUpdated: 2, updated: [update('alpha'), update('beta')] };
    bot.reloadModules.mockResolvedValueOnce({ success: false, reloaded: ['beta'], failed: [{ moduleName: 'alpha', error, putBack: true }] } as never);
    expect(await post('/modules-and-reload')).toMatchObject({
      success: false, message: `Updated 1 module(s); failed: alpha (${error}); reloaded the updated module(s)`,
      download: { success: false, totalUpdated: 1, updated: [{ moduleName: 'beta' }], failed: [{ moduleName: 'alpha', error }] },
    });
  });

  it('nothing to update: neither route says that it updated, and nothing is reloaded', async () => {
    up.single = { success: true, moduleName: 'alpha', oldVersion: '1.0.0', newVersion: '1.0.0', upToDate: true };
    const message = 'alpha is already installed at version 1.0.0, so nothing was updated.';
    expect(await post('/modules/:name')).toMatchObject({ success: true, message });
    expect(await post('/module-and-reload/:name')).toMatchObject({ success: true, reload: null, message });
    expect(bot.reloadModule).not.toHaveBeenCalled();
  });
});

describe('row 72: the update routes with T9', () => {
  it('POST /modules/:name answers success false with T9 and both versions', async () => {
    const res = fakeRes();
    await route(createUpdateRouter(bot as never), 'post', '/modules/:name')({ params: { name: 'alpha' }, body: {} }, res);
    expect(res.body).toEqual({ success: false, moduleName: 'alpha', oldVersion: '1.0.0', newVersion: '1.1.0', error: T9 });
  });

  it('POST /module-and-reload/:name reloads the module, then answers success false with T9', async () => {
    const res = fakeRes();
    await route(createUpdateRouter(bot as never), 'post', '/module-and-reload/:name')({ params: { name: 'alpha' }, body: {} }, res);
    expect(bot.reloadModule).toHaveBeenCalledWith('alpha');
    expect(res.body).toMatchObject({ success: false, error: T9 });
  });

  it.each([
    ['failed', { success: false, error: 'boom' }, ' Updated alpha but reload failed: boom'],
    ['was not answered', { success: false, noAnswer: 'timeout', error: 'IPC WORDS' }, " Updated alpha, but can't confirm whether it was reloaded: the bot did not answer in time. The bot's log under Logs tells."],
    ['worked', { success: true, note: 'NOTE' }, ''],
  ])('S5-8: POST /module-and-reload/:name with T9 and a reload that %s', async (_how, reload, more) => {
    bot.reloadModule.mockResolvedValueOnce(reload as never);
    const res = fakeRes();
    await route(createUpdateRouter(bot as never), 'post', '/module-and-reload/:name')({ params: { name: 'alpha' }, body: {} }, res);
    expect(res.body).toMatchObject({ success: false, reload, error: `${T9}${more}` });
  });

  it('POST /modules answers success false with a message that ends with T9', async () => {
    const res = fakeRes();
    await route(createUpdateRouter(bot as never), 'post', '/modules')({ params: {}, body: {} }, res);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toBe(`Updated 1 module(s). ${T9}`);
  });

  it('POST /modules-and-reload reloads the module, then answers success false with the reload clause and T9', async () => {
    const res = fakeRes();
    await route(createUpdateRouter(bot as never), 'post', '/modules-and-reload')({ params: {}, body: {} }, res);
    expect(bot.reloadModules).toHaveBeenCalledWith(['alpha']);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toBe(`Updated 1 module(s); reloaded the updated module(s). ${T9}`);
  });
});
