import { beforeAll, describe, expect, it } from 'vitest';
import { getCatalog, TEMPLATES } from '../../src/bot/modules/plugin-runtime/engine/catalog';
import { builtAdminJs, FakeDevPort, openPage, type Node } from '../helpers/devPageRig';

// webui-rework S5.md section 5, test 16, on the built admin.js: a sign-in that ends in each of its three ways while
// something unsaved stands on the page, and the Save after the next sign-in.

const MAYA = { id: '100000000000000001', name: 'maya' };
const NOAH = { id: '100000000000000002', name: 'noah' };
const ENDED = 'Your sign-in ended, so nothing was saved. Sign in again in a new tab, then press Save here.';
const ENDED_CHANGE = 'Your sign-in ended, so nothing was done. Sign in again in a new tab, then press the button here again.';
const NOT_A_DEV = "This account is no longer in the bot's dev list, so nothing was done.";
const OTHER = 'You are now signed in as noah, and this page was opened by maya, so nothing was saved. Sign in as maya in the other tab, then press Save here.';

let adminJs = '';
beforeAll(async () => { adminJs = await builtAdminJs(); });

const PLUGIN = { ...structuredClone(TEMPLATES.find(t => ((t.plugin as any).triggers ?? []).length > 0)!.plugin), id: 'mine', name: 'Before' } as any;

function devPort(extra: Record<string, (body: any, asked: any) => unknown> = {}) {
  const kept: any = { plugin: PLUGIN, config: { colour: 'red' }, channel: '5' };
  const port = new FakeDevPort({
    'GET /api/bot/status': () => ({ success: true, status: { running: true, uptime: 60, processId: 7, crashed: false } }),
    'GET /api/bot/logs': () => ({ success: true, logs: { current: [] } }),
    'POST /api/bot/restart': () => ({ success: true }),
    'GET /api/appstore/bundle': () => ({ success: true, modules: [], installed: [], repositories: [], installQueue: [] }),
    'GET /api/appstore/config': () => ({ success: true, autoCleanup: false, autoUpdate: false }),
    'GET /api/plugins/catalog': () => ({ success: true, catalog: getCatalog(), testGuild: true }),
    'GET /api/plugins': () => ({ success: true, plugins: [{ id: 'mine', name: kept.plugin.name, enabled: true, triggers: 1, commands: [] }], unpublished: [], intentNeeds: { needs: [] } }),
    'GET /api/plugins/guild-info': () => ({ success: true, guild: null }),
    'GET /api/plugins/mine': () => ({ success: true, plugin: kept.plugin }),
    'POST /api/plugins/validate': () => ({ success: true, errors: [], warnings: [] }),
    'POST /api/plugins/save': body => { kept.plugin = body.plugin; return { success: true, plugin: body.plugin, unpublished: [] }; },
    'GET /api/config/list': () => ({ success: true, files: [{ id: 'config.json', name: 'Bot', category: 'config', exists: true }] }),
    'GET /api/config/get': () => ({ success: true, config: kept.config, version: 'v1' }),
    'GET /api/config/backups': () => ({ success: true, backups: [] }),
    'POST /api/config/update': body => { kept.config = body.config; return { success: true }; },
    'GET /api/backups': () => ({ success: true, json: false, snapshots: [], alerts: {} }),
    'GET /api/setup/owner-channel': () => ({ readable: true, channelId: kept.channel }),
    'PUT /api/setup/owner-channel': body => { kept.channel = body.channelId; return { success: true, note: 'Set.' }; },
    ...extra,
  });
  port.signIn(MAYA);
  return { port, kept };
}

const isName = (el: Node) => el.type === 'input' && el.props.className === 'ps-name';
const isText = (el: Node) => el.type === 'textarea';

/** A place of the page with something typed and not saved, and how its Save and its stored value are reached. */
const PLACES = {
  'a plugin': {
    at: '/devmodules',
    route: ['POST', '/api/plugins/save'],
    save: /^Save$/,
    edit: async (page: Page) => { await page.press(/^Open$/); await page.type(isName, 'After'); },
    typed: (page: Page) => page.all(isName)[0]?.props.value,
    want: 'After',
    before: 'Before',
    kept: (kept: any) => kept.plugin.name,
  },
  'a config file': {
    at: '/config',
    route: ['POST', '/api/config/update'],
    save: /Save Config/,
    edit: async (page: Page) => { await page.type(isText, '{"colour":"blue"}'); },
    typed: (page: Page) => page.all(isText)[0]?.props.value,
    want: '{"colour":"blue"}',
    before: '{"colour":"red"}',
    kept: (kept: any) => JSON.stringify(kept.config),
  },
  'the owner messages channel': {
    at: '/dashboard',
    route: ['PUT', '/api/setup/owner-channel'],
    save: /^Save$/,
    edit: async (page: Page) => { await page.type(el => el.type === 'input', '77'); },
    typed: (page: Page) => page.all(el => el.type === 'input')[0]?.props.value,
    want: '77',
    before: '5',
    kept: (kept: any) => kept.channel,
  },
};
type Page = Awaited<ReturnType<typeof openPage>>;
type Place = keyof typeof PLACES;
const EACH = Object.keys(PLACES) as Place[];

async function edited(place: Place, extra?: Parameters<typeof devPort>[0]) {
  const { port, kept } = devPort(extra);
  const spot = PLACES[place];
  const page = await openPage(adminJs, port, spot.at);
  await spot.edit(page);
  expect(spot.typed(page)).toBe(spot.want);
  const stores = () => port.ranOf(spot.route[0], spot.route[1]).length;
  const sent = () => port.asked.filter(a => a.method === spot.route[0] && a.path === spot.route[1]).length;
  const last = () => page.toasts[page.toasts.length - 1];
  return { port, page, spot, stores, sent, last, keptNow: () => spot.kept(kept), save: () => page.press(spot.save) };
}

const ENDS: Array<[string, (port: FakeDevPort) => void, string]> = [
  ['Discord sign-in', port => { port.session = null; }, ENDED],
  ["login page's sign-in, answered with a redirect", port => { port.gate = 'redirect'; }, ENDED],
  ["login page's sign-in, answered with a page and 401", port => { port.gate = 'html-401'; }, ENDED],
  ['place in DEVS', port => { port.removed = true; }, NOT_A_DEV],
];

describe.each(EACH)('%s that is not saved', place => {
  it.each(ENDS)('when the %s has ended: Save stores nothing and says so, and what was typed stays', async (_how, end, words) => {
    const r = await edited(place);
    end(r.port);
    await r.save();
    expect(r.last()).toEqual({ text: words, type: 'error', sticky: true });
    expect(r.stores()).toBe(0);
    expect(r.keptNow()).toBe(r.spot.before);
    expect(r.spot.typed(r.page)).toBe(r.spot.want);
    expect(r.page.text()).toContain('Not signed in.');
    expect(r.page.went).toEqual([]);
    expect(r.page.toasts.filter(t => t.type === 'success')).toEqual([]);
  });

  it('after the same dev signed in again, one press of Save stores it, once', async () => {
    const r = await edited(place);
    r.port.session = null;
    await r.save();
    r.port.signIn(MAYA);
    const before = r.sent();
    await r.save();
    expect(r.stores()).toBe(1);
    expect(r.sent() - before).toBe(2);
    expect(r.keptNow()).toBe(r.spot.want);
    expect(r.last().type).toBe('success');
    expect(r.page.text()).toContain('Signed in as maya until');
    expect(r.page.went).toEqual([]);
  });

  it('with another dev signed in, nothing is stored and both are named; when the first is back, Save stores it', async () => {
    const r = await edited(place);
    r.port.signIn(NOAH);
    await r.save();
    expect(r.last()).toEqual({ text: OTHER, type: 'error', sticky: true });
    expect(r.stores()).toBe(0);
    expect(r.spot.typed(r.page)).toBe(r.spot.want);
    await r.save();
    expect(r.stores()).toBe(0);
    r.port.signIn(MAYA);
    await r.save();
    expect(r.stores()).toBe(1);
    expect(r.keptNow()).toBe(r.spot.want);
  });

  it("a second refusal of the token is shown and not repeated", async () => {
    const r = await edited(place);
    // Every session's token is refused: /api/site names one the port does not take.
    r.port.site.csrfToken = 'dead';
    r.port.signIn(MAYA);
    const before = r.sent();
    await r.save();
    expect(r.sent() - before).toBe(2);
    expect(r.stores()).toBe(0);
    expect(r.last().type).toBe('error');
    expect(r.last().text).toContain('NO TOKEN');
    expect(r.spot.typed(r.page)).toBe(r.spot.want);
  });
});

describe('a Save whose answer is lost', () => {
  it.each([
    ['a plugin', "Can't confirm whether the plugin was saved: Failed to fetch. Open Plugin Studio in a new tab to see what is stored."],
    ['a config file', "Can't confirm whether the file was saved: Failed to fetch. Open Config in a new tab to see what the file holds."],
    ['the owner messages channel', "Can't confirm whether the setting was saved: Failed to fetch. Open the Dashboard in a new tab to see which channel is stored."],
  ] as Array<[Place, string]>)('%s: is told as not confirmed, and what was typed can be saved again', async (place, words) => {
    const r = await edited(place);
    r.port.down = 'Failed to fetch';
    await r.save();
    expect(r.last()).toEqual({ text: words, type: 'warning', sticky: true });
    expect(r.spot.typed(r.page)).toBe(r.spot.want);
    if (place === 'a plugin') expect(r.page.text()).toContain('Not saved');
    r.port.down = null;
    await r.save();
    expect(r.stores()).toBe(1);
    expect(r.last().type).toBe('success');
  });

  it.each([['a plugin', 'disk'], ['a config file', 'disk']] as Array<[Place, string]>)('%s: an answered failure stays one', async (place, words) => {
    const failing = () => ({ status: 500, body: { success: false, error: 'disk' } });
    const r = await edited(place, { 'POST /api/plugins/save': failing, 'POST /api/config/update': failing });
    await r.save();
    expect(r.last()).toMatchObject({ text: words, type: 'error' });
  });
});

describe('Delete in an open plugin', () => {
  const pressDelete = async (end: (port: FakeDevPort) => void) => {
    const r = await edited('a plugin');
    end(r.port);
    await r.page.press(/^Delete$/);
    expect(r.port.ranOf('DELETE', '/api/plugins/mine')).toEqual([]);
    expect(r.spot.typed(r.page)).toBe('After');
    return r.last();
  };

  it.each(ENDS)('when the %s has ended, says so', async (_how, end, words) => {
    expect(await pressDelete(end)).toEqual({ text: words === ENDED ? ENDED_CHANGE : words, type: 'error', sticky: true });
  });

  it('with another dev signed in, names both', async () => {
    const words = 'You are now signed in as noah, and this page was opened by maya, so nothing was done. Sign in as maya in the other tab, then press the button here again.';
    expect(await pressDelete(port => port.signIn(NOAH))).toEqual({ text: words, type: 'error', sticky: true });
  });

  it('with a lost answer, is told as not confirmed', async () => {
    expect(await pressDelete(port => { port.down = 'Failed to fetch'; })).toEqual({ text: "Can't confirm whether the plugin was deleted: Failed to fetch. Open Plugin Studio in a new tab to see whether it is still listed.", type: 'warning', sticky: true });
  });

  it('an answered refusal keeps its reason', async () => {
    const r = await edited('a plugin', { 'DELETE /api/plugins/mine': () => ({ status: 500, body: { success: false, error: 'disk' } }) });
    await r.page.press(/^Delete$/);
    expect(r.last()).toMatchObject({ text: 'Delete failed: disk', type: 'error' });
  });
});

describe('an owner messages channel that was never read', () => {
  const field = (page: Page) => page.all(el => el.type === 'input')[0];
  const puts = (port: FakeDevPort) => port.asked.filter(a => a.method === 'PUT').map(a => a.body);
  const unread = async (over: Parameters<typeof devPort>[0] = {}) => {
    const { port, kept } = devPort(over);
    const page = await openPage(adminJs, port, '/appstore');
    port.session = null;
    await page.press(/^Dashboard$/);
    expect(page.text()).toContain("Can't read where owner messages go: Your sign-in ended");
    return { port, kept, page };
  };

  it('is not removed by Save: Save waits, and the setting is read by itself after the next sign-in', async () => {
    const { port, kept, page } = await unread();
    expect(field(page).props.value).toBe('');
    expect(page.text()).toContain('Until it is read, an empty field cannot be saved.');
    expect(page.text()).not.toContain("The messages go to the owner's DMs meanwhile.");
    expect(page.button(/^Save$/)!.props.disabled).toBe(true);
    page.button(/^Save$/)!.props.onClick();
    await page.tick(0);
    expect(puts(port)).toEqual([]);

    port.signIn(MAYA);
    expect(page.button(/^Save$/)!.props.disabled).toBe(true);
    await page.connect();
    expect(field(page).props.value).toBe('5');
    expect(page.button(/^Read again$/)).toBeUndefined();
    await page.press(/^Save$/);
    expect(puts(port).every(body => body.channelId === '5')).toBe(true);
    expect(kept.channel).toBe('5');
  });

  it('Read again reads it, and only then the empty field removes it', async () => {
    const { port, kept, page } = await unread();
    port.signIn(MAYA);
    await page.press(/^Read again$/);
    expect(field(page).props.value).toBe('5');
    await page.type(el => el.type === 'input', '');
    await page.press(/^Save$/);
    expect(puts(port).pop()).toEqual({ channelId: null });
    expect(kept.channel).toBeNull();
  });

  it('a stored value the bot cannot read says where the messages go, and a saved channel lets the empty field be saved', async () => {
    const { port } = devPort({ 'GET /api/setup/owner-channel': () => ({ readable: false, reason: 'the stored value is not JSON' }) });
    const page = await openPage(adminJs, port, '/dashboard');
    expect(page.text()).toContain("Can't read where owner messages go: the stored value is not JSON. Until it is read, an empty field cannot be saved. The messages go to the owner's DMs meanwhile.");
    await page.type(el => el.type === 'input', '77');
    await page.press(/^Save$/);
    await page.type(el => el.type === 'input', '');
    await page.press(/^Save$/);
    expect(puts(port)).toEqual([{ channelId: '77' }, { channelId: null }]);
  });

  it('a stored value the bot cannot read can be replaced with a channel, and a read never overwrites a typed one', async () => {
    let damaged = true;
    const { port } = devPort({
      'GET /api/setup/owner-channel': () => (damaged ? { readable: false, reason: 'the stored value is not JSON' } : { readable: true, channelId: '5' }),
    });
    const page = await openPage(adminJs, port, '/dashboard');
    expect(page.button(/^Save$/)!.props.disabled).toBe(true);
    await page.type(el => el.type === 'input', '77');
    damaged = false;
    await page.press(/^Read again$/);
    expect(field(page).props.value).toBe('77');
    damaged = true;
    await page.press(/^Save$/);
    expect(puts(port)).toEqual([{ channelId: '77' }]);
  });
});

describe('the token', () => {
  it('goes with every changing request and with no other', async () => {
    const r = await edited('a plugin');
    await r.save();
    await r.page.press(/^Publish commands$/).catch(() => undefined);
    const changing = r.port.asked.filter(a => a.method !== 'GET');
    expect(changing.length).toBeGreaterThan(0);
    expect(changing.map(a => a.token)).toEqual(changing.map(() => r.port.session!.token));
    expect(r.port.asked.filter(a => a.method === 'GET' && a.token !== null)).toEqual([]);
  });

  it("another dev's token is never taken over, also when the page reads the sign-in again by itself", async () => {
    const r = await edited('a plugin');
    r.port.signIn(NOAH);
    await r.page.connect();
    expect(r.page.text()).toContain('Signed in as noah until');
    expect(r.page.text()).toContain('(this page was opened by maya)');
    await r.save();
    expect(r.last().text).toBe(OTHER);
    expect(r.stores()).toBe(0);
  });

  it('a sign-in that changed and cannot be read: nothing is sent again, and the text says why', async () => {
    let broken = false;
    const r = await edited('a config file', { 'GET /api/site': () => (broken ? { status: 500, body: { success: false, error: 'disk' } } : { user: MAYA, endsAt: 1, csrfToken: 'token-1', guildIds: {}, configured: true }) });
    r.port.signIn(MAYA);
    broken = true;
    const before = r.sent();
    await r.save();
    expect(r.sent() - before).toBe(1);
    expect(r.last().text).toBe('Your sign-in changed and the new one could not be read (disk), so nothing was saved. Try again in a moment.');
    expect(r.spot.typed(r.page)).toBe(r.spot.want);
  });
});

describe('an open plugin while the page reads by itself', () => {
  it.each([['bot:startup'], ['bot:shutdown']])("stays open when '%s' makes the page read a list it may not read any more", async event => {
    const r = await edited('a plugin');
    await r.page.connect();
    r.port.session = null;
    await r.page.event(event, { running: event === 'bot:startup', uptime: 0 });
    expect(r.spot.typed(r.page)).toBe('After');
    expect(r.page.went).toEqual([]);
  });
});

describe('the first read', () => {
  it('without a sign-in: the sign-in button, the reason, and no other request', async () => {
    const { port } = devPort();
    port.session = null;
    const page = await openPage(adminJs, port);
    expect(page.text()).toContain('Sign in with Discord to use this site.');
    const link = page.all(el => el.type === 'a')[0];
    expect([page.text([link]), link.props.href]).toEqual(['Sign in with Discord', '/auth/discord']);
    expect(port.asked.map(a => a.path)).toEqual(['/api/site']);
    expect(page.button(/^Dashboard$/)).toBeUndefined();
  });

  it('a site that does not answer is said to be that, and Try again loads the page', async () => {
    const { port } = devPort();
    port.down = 'Failed to fetch';
    const page = await openPage(adminJs, port);
    expect(page.text()).toContain('The page could not be loaded: Failed to fetch');
    expect(page.text()).not.toContain('Sign in');
    port.down = null;
    await page.press(/^Try again$/);
    expect(page.button(/^Dashboard$/)).toBeDefined();
  });

  it('the Dashboard draws when the bot status comes after the sign-in', async () => {
    const page = await openPage(adminJs, devPort().port, '/dashboard');
    expect(page.button(/^Restart Bot$/)).toBeDefined();
    expect(page.text()).toContain('Owner messages');
  });
});

const DOWN = 'No live connection: the status and the logs may be out of date. Trying again.';
/** The next try of the websocket, which fails. */
async function retry(page: Page) {
  const before = page.sockets.length;
  for (const ms of [2000, 4000, 8000, 16000, 32000, 60000]) if (page.sockets.length === before) await page.tick(ms);
  await page.disconnect();
}

describe('the header', () => {
  it('signs out with the token and leaves for the sign-in page', async () => {
    const { port } = devPort({ 'POST /auth/logout': () => ({ success: true }) });
    const page = await openPage(adminJs, port);
    await page.press(/^Sign out$/);
    expect(page.asked).toEqual(['Sign out? What is not saved on this page is lost.']);
    expect(port.ranOf('POST', '/auth/logout')).toHaveLength(1);
    expect(page.went).toEqual(['/']);
  });

  it('a sign-out that is not confirmed as saved shows its text and stays', async () => {
    const words = "Can't confirm yet that you are signed out: the disk has not taken it.";
    const { port } = devPort({ 'POST /auth/logout': () => ({ status: 202, body: { success: false, error: words } }) });
    const page = await openPage(adminJs, port);
    await page.press(/^Sign out$/);
    expect(page.toasts.map(t => t.text)).toEqual([words]);
    expect(page.went).toEqual([]);
  });

  it('a sign-out behind an ended login page does not claim the sign-out', async () => {
    const { port } = devPort();
    const page = await openPage(adminJs, port);
    port.gate = 'redirect';
    await page.press(/^Sign out$/);
    expect(page.toasts.map(t => t.text)).toEqual([ENDED_CHANGE]);
    expect(page.went).toEqual([]);
  });

  it('goes back to the signed-in line by itself once a read works again, and the live connection opens anew', async () => {
    const { port } = devPort();
    const page = await openPage(adminJs, port, '/dashboard');
    await page.connect();
    port.session = null;
    await page.disconnect(1008, 'Sign-in ended');
    // Each try is refused, until the next one is a minute away.
    for (let i = 0; i < 6; i++) await retry(page);
    const tries = page.sockets.length;
    expect(page.text()).toContain('Not signed in.');
    port.signIn(MAYA);
    await page.press(/^Restart Bot$/);
    expect(page.text()).toContain('Signed in as maya until');
    expect(page.sockets.length).toBe(tries + 1);
  });

  it('a full site is asked again after a growing wait, up to a minute, and its close is no ended sign-in', async () => {
    const { port } = devPort();
    const page = await openPage(adminJs, port, '/logs');
    const reads = () => port.asked.filter(a => a.path === '/api/site').length;
    /** The newest websocket is opened and closed at once; returns the wait until the next try. */
    const refused = async (code = 1008, reason = 'Server full') => {
      const [tries, asked, timers] = [page.sockets.length, reads(), new Set(page.timers.keys())];
      const ws = page.sockets[tries - 1];
      ws.readyState = 1;
      ws.onopen!();
      ws.readyState = 3;
      ws.onclose!({ code, reason });
      await page.tick(0);
      expect(page.sockets.length).toBe(tries);
      expect(reads() - asked).toBe(1);
      expect(page.text()).toContain('Signed in as maya until');
      expect(page.text()).toContain(DOWN);
      return [...page.timers].filter(([id, t]) => !timers.has(id) && !t.every).map(([, t]) => t.ms);
    };
    const waits = [];
    for (let i = 0; i < 8; i++) {
      const wait = await refused();
      waits.push(...wait);
      await page.tick(wait[0]);
      expect(page.sockets.length).toBe(i + 2);
    }
    expect(waits).toEqual([2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);

    await page.connect();
    expect(page.text()).not.toContain(DOWN);
    await page.disconnect();
    const tries = page.sockets.length;
    await page.tick(2000);
    expect(page.sockets.length).toBe(tries + 1);
  });

  it('a newer sign-in of the same dev opens the lost live connection at once', async () => {
    const { port } = devPort();
    const page = await openPage(adminJs, port, '/dashboard');
    await page.connect();
    await page.disconnect();
    for (let i = 0; i < 6; i++) await retry(page);
    const tries = page.sockets.length;
    port.signIn(MAYA);
    await page.press(/^Restart Bot$/);
    expect(page.sockets.length).toBe(tries + 1);
  });

  it('a websocket that the browser refuses to make is said in the header and tried again after a growing wait', async () => {
    const page = await openPage(adminJs, devPort().port, '/logs', { noSockets: true });
    expect(page.text()).toContain(DOWN);
    const next = () => [...page.timers.values()].filter(timer => !timer.every && timer.ms > 0).map(timer => timer.ms);
    for (const ms of [2000, 4000, 8000]) {
      expect(next()).toEqual([ms]);
      await page.tick(ms);
    }
    expect(page.sockets).toEqual([]);
    page.net.refused = false;
    await page.tick(16000);
    expect(page.sockets).toHaveLength(1);
    await page.connect();
    expect(page.text()).not.toContain(DOWN);
  });

  it('a live connection that the site closes for an ended sign-in changes the header, on a tab that sends nothing', async () => {
    const { port } = devPort();
    const page = await openPage(adminJs, port, '/logs');
    await page.connect();
    port.session = null;
    await page.disconnect(1008, 'Sign-in ended');
    expect(page.text()).toContain('Not signed in.');
    expect(page.text()).not.toContain('Signed in as');
    expect(page.text()).not.toContain(DOWN);
  });

  it('once the time of the sign-in has passed, the page asks and shows that it ended, also without a live connection', async () => {
    const { port } = devPort();
    const page = await openPage(adminJs, port, '/logs');
    const reads = () => port.asked.filter(a => a.path === '/api/site').length;
    const before = reads();
    await page.tick(60000);
    expect(reads()).toBe(before);

    port.site.endsAt = Date.now() - 1;
    const late = await openPage(adminJs, port, '/logs');
    port.session = null;
    expect(late.text()).toContain('Signed in as maya until');
    await late.tick(60000);
    expect(late.text()).toContain('Not signed in.');
    const after = reads();
    await late.tick(60000);
    expect(reads()).toBe(after);
  });

  it('a lost live connection is said in the header, tried again for as long as it takes, and no longer said once it is back', async () => {
    const { port } = devPort();
    const page = await openPage(adminJs, port, '/logs');
    expect(page.text()).not.toContain(DOWN);
    await page.connect();
    expect(page.text()).not.toContain(DOWN);
    await page.disconnect();
    expect(page.text()).toContain(DOWN);
    expect(page.text()).toContain('Signed in as maya until');
    for (let i = 0; i < 25; i++) {
      const tries = page.sockets.length;
      await retry(page);
      expect(page.sockets.length, `try ${i + 1}`).toBe(tries + 1);
    }
    expect(page.text()).toContain(DOWN);
    await page.tick(60000);
    await page.connect();
    expect(page.text()).not.toContain(DOWN);
  });
});

describe('a refused read or press is told', () => {
  const READ = 'Your sign-in ended, so this could not be read. Sign in again in a new tab, then try again here.';

  it.each([
    ['/update', `The update status could not be read: ${READ}`],
    ['/logs', `The logs could not be read: ${READ}`],
    ['/appstore', `The App Store's switches could not be read: ${READ}`],
  ])('the reads of %s', async (at, words) => {
    // Only the page's own three reads pass, then the sign-in ends.
    const gone = () => ({ status: 401, body: { success: false, error: 'x', code: 'signin' } });
    const { port } = devPort({ 'GET /api/update/status': gone, 'GET /api/appstore/config': gone, 'GET /api/bot/logs': (_b: any, a: any) => (a.path.includes('200') ? gone() : { success: true, logs: { current: [] } }) });
    const page = await openPage(adminJs, port, at);
    expect(page.text()).toContain(words);
    expect(page.button(/^Try again$/)).toBeDefined();
  });

  it('Clear on the Logs tab', async () => {
    const { port } = devPort({ 'GET /api/bot/logs': () => ({ success: true, logs: { current: ['a line'] } }) });
    const page = await openPage(adminJs, port, '/logs');
    port.session = null;
    page.toasts.length = 0;
    await page.press(/Clear/);
    expect(page.toasts.map(t => t.text)).toEqual([ENDED_CHANGE]);
  });

  it("Plugin Studio's Check: a token refused twice is told, never as a plugin without problems", async () => {
    const r = await edited('a plugin');
    r.port.site.csrfToken = 'dead';
    r.port.signIn(MAYA);
    await r.page.press(/^Check$/);
    expect(r.last().text).toBe('Could not check the plugin: NO TOKEN');
    expect(r.page.text()).not.toContain('No problems found.');
  });

  it('Update Modules: a check that is refused after the update does not undo what was told of the update', async () => {
    let checks = 0;
    const found = { success: true, baseCode: { checked: true, hasUpdates: false }, modules: { checked: true, updatesAvailable: 1, updates: [{ moduleName: 'm', hasUpdate: true, installedVersion: '1', availableVersion: '2' }], errors: [], totalInstalled: 1 } };
    const { port } = devPort({
      'GET /api/update/status': () => ({ success: true, bot: { running: true }, safety: {} }),
      'GET /api/update/backups': () => ({ success: true, backups: [] }),
      'GET /api/update/progress': () => ({ success: true, state: 'idle' }),
      'POST /api/update/check-all': () => (++checks === 1 ? found : { status: 401, body: { success: false, error: 'x', code: 'signin' } }),
      'POST /api/update/modules-and-reload': () => ({ success: true, download: { totalUpdated: 1 }, reload: { reloaded: ['m'] } }),
    });
    const page = await openPage(adminJs, port, '/update');
    await page.press(/^Check for Updates$/);
    await page.press(/^Update Modules$/);
    expect(checks).toBe(2);
    expect(page.text()).toContain('Updated 1 module(s), hot-reloaded 1. No restart needed.');
  });
});

describe('a refused button', () => {
  it('Restart Container: a refusal is shown as one, with no wait for a restart and no reload', async () => {
    const { port } = devPort();
    const page = await openPage(adminJs, port, '/dashboard');
    port.session = null;
    await page.press(/^Restart Container$/);
    expect(page.toasts).toEqual([{ text: ENDED_CHANGE, type: 'error', sticky: false }]);
    expect(page.text()).not.toContain('Container restarting');
    expect([...page.timers.values()].some(t => t.ms === 3000)).toBe(false);
  });

  it("Restart Container: the bot's own 503 is a refusal, with no wait for a restart", async () => {
    const { page, waits } = await restarted({ 'POST /api/bot/shutdown': () => ({ status: 503, body: { success: false, error: 'disk' } }) });
    await page.press(/^Restart Container$/);
    expect(page.toasts).toEqual([{ text: 'disk', type: 'error', sticky: false }]);
    expect(waits()).toBe(false);
  });

  it('Restart Container: a sign-in that ends during the wait stops the wait, says so and reloads nothing', async () => {
    const { port } = devPort({ 'POST /api/bot/shutdown': () => ({ success: true, message: 'Container restarting...' }) });
    const page = await openPage(adminJs, port, '/dashboard');
    await page.press(/^Restart Container$/);
    port.session = null;
    await page.tick(3000);
    expect(page.toasts[page.toasts.length - 1].text).toBe("The restart was asked for, but this page can't read how it went: your sign-in ended. Sign in again in a new tab.");
    expect(page.went).toEqual([]);
    expect([...page.timers.values()].some(t => t.ms === 3000)).toBe(false);
  });

  const restarted = async (over: Parameters<typeof devPort>[0] = {}) => {
    const { port } = devPort({ 'POST /api/bot/shutdown': () => ({ success: true, message: 'Container restarting...' }), ...over });
    const page = await openPage(adminJs, port, '/dashboard');
    const waits = () => [...page.timers.values()].some(t => t.ms === 3000);
    return { port, page, waits };
  };

  it.each([['answered', {}], ['whose answer was lost', { 'POST /api/bot/shutdown': () => { throw new TypeError('Failed to fetch'); } }],
    ["answered with a gateway's 502", { 'POST /api/bot/shutdown': () => ({ status: 502, body: { message: 'upstream gone' } }) }]])(
    'Restart Container, a request %s: the page reloads for a new process alone, not for the old one that still answers', async (_how, over) => {
      const { port, page, waits } = await restarted(over);
      // The process was replaced once since the page was opened: the one to compare with is the one that took the request.
      port.site.startedAt = 2;
      await page.press(/^Restart Container$/);
      for (let i = 0; i < 5; i++) await page.tick(3000);
      expect(page.went).toEqual([]);
      expect(page.text()).toContain('Container restarting...');
      port.down = 'Failed to fetch';
      await page.tick(3000);
      expect(page.went).toEqual([]);
      port.down = null;
      port.site.startedAt = 3;
      await page.tick(3000);
      expect(page.went).toEqual(['reload']);
      expect(waits()).toBe(false);
    });

  it.each([
    ['the old process still answers', null, 'the site is still the one from before the request'],
    ['nothing answers', 'Failed to fetch', 'the site does not answer'],
  ])("Restart Container: after 3 minutes in which %s, the page says that it can't confirm the restart", async (_how, down, words) => {
    const { port, page, waits } = await restarted();
    await page.press(/^Restart Container$/);
    port.down = down;
    for (let i = 0; i < 60; i++) await page.tick(3000);
    expect(waits()).toBe(true);
    page.toasts.length = 0;
    await page.tick(3000);
    expect(page.toasts).toEqual([{ text: `Can't confirm that the container restarted: after 3 minutes ${words}. Reload the page to see its state.`, type: 'warning', sticky: true }]);
    expect(waits()).toBe(false);
    expect(page.went).toEqual([]);
    expect(page.text()).not.toContain('Container restarting');
  });

  it('Restart Container: with a site that cannot be read first, nothing is asked for and the page says so', async () => {
    const { port, page, waits } = await restarted();
    port.down = 'Failed to fetch';
    page.toasts.length = 0;
    await page.press(/^Restart Container$/);
    expect(page.toasts).toEqual([{ text: 'The container was not restarted, because the site could not be read first: Failed to fetch', type: 'error', sticky: false }]);
    expect(port.asked.filter(a => a.path === '/api/bot/shutdown')).toEqual([]);
    expect(waits()).toBe(false);
    expect(page.button(/^Restart Container$/)).toBeDefined();
  });

  it('Update System: a sign-in that ends while the page follows the update is not told as a silent bot', async () => {
    const both = { success: true, baseCode: { checked: true, hasUpdates: true }, modules: { checked: true, updatesAvailable: 0, updates: [], errors: [], totalInstalled: 0 }, updaterType: 'managed' };
    let state: object = { success: true, state: 'idle' };
    const { port } = devPort({
      'GET /api/update/status': () => ({ success: true, bot: { running: true }, safety: {} }),
      'GET /api/update/backups': () => ({ success: true, backups: [] }),
      'GET /api/update/progress': () => state,
      'POST /api/update/check-all': () => both,
      'POST /api/update/trigger': () => ({ success: true, outcome: 'accepted', updateId: 'u1', message: 'The update started.' }),
    });
    const page = await openPage(adminJs, port, '/update');
    await page.press(/^Check for Updates$/);
    await page.press(/^Update System$/);
    port.session = null;
    await page.tick(5000);
    expect(page.text()).toContain("This page can't read how the update goes: your sign-in ended. Sign in again in a new tab, and this page shows it.");
    expect(page.text()).not.toContain('does not answer');
    port.signIn(MAYA);
    state = { success: true, state: 'ended', result: 'updated', text: 'Updated to 2.0.0.' };
    await page.tick(5000);
    expect(page.text()).toContain('Updated to 2.0.0.');
  });

  it('Update Everything: modules that were updated stay told when the system update is refused', async () => {
    const found = { success: true, baseCode: { checked: true, hasUpdates: true }, modules: { checked: true, updatesAvailable: 1, updates: [{ moduleName: 'm', hasUpdate: true, installedVersion: '1', availableVersion: '2' }], errors: [], totalInstalled: 1 }, updaterType: 'managed' };
    const { port } = devPort({
      'GET /api/update/status': () => ({ success: true, bot: { running: true }, safety: {} }),
      'GET /api/update/backups': () => ({ success: true, backups: [] }),
      'GET /api/update/progress': () => ({ success: true, state: 'idle' }),
      'POST /api/update/check-all': () => found,
      'POST /api/update/modules': () => { port.session = null; return { success: true, message: 'Updated 1 module(s).' }; },
    });
    const page = await openPage(adminJs, port, '/update');
    await page.press(/^Check for Updates$/);
    await page.press(/^Update Everything$/);
    expect(page.text()).toContain(`The system update did not start: ${ENDED_CHANGE}`);
    expect(page.text()).toContain('Updated 1 module(s).');
  });
});
