import path from 'path';
import { beforeAll, describe, expect, it } from 'vitest';
import { accessTableFor } from '../../src/webui/middleware/accessTable';
import { requestsOf } from '../helpers/adminRequests';
import { builtAdminJs, FakeDevPort, openPage } from '../helpers/devPageRig';

// webui-rework S5.md section 5, tests 3 and 15, and the App Store tab, on the built admin.js: which routes the devs'
// page can call, what it no longer names, and a module's way from an empty bot to installed, loaded and updated.

const PUBLIC = path.resolve(__dirname, '../../src/webui/public');
let adminJs = '';
beforeAll(async () => { adminJs = await builtAdminJs(); });

/** The pinned list of test 3: a new request of the page is added here by hand, after its row in the access table. */
const CALLED = [
  'DELETE /api/appstore/modules/:x', 'DELETE /api/appstore/modules/:x/:x', 'DELETE /api/plugins/:x', 'DELETE /api/update/backup/:x',
  'GET /api/appstore/bundle', 'GET /api/appstore/components', 'GET /api/appstore/components/switch', 'GET /api/appstore/config',
  'GET /api/appstore/installed', 'GET /api/appstore/modules/:x', 'GET /api/backups', 'GET /api/bot/logs', 'GET /api/bot/logs/webui',
  'GET /api/bot/status', 'GET /api/config/backups', 'GET /api/config/data/get', 'GET /api/config/get', 'GET /api/config/list',
  'GET /api/data/graveyard', 'GET /api/devmodules/list', 'GET /api/fleet/state', 'GET /api/panels/channels', 'GET /api/panels/list',
  'GET /api/panels/roles', 'GET /api/plugins', 'GET /api/plugins/:x', 'GET /api/plugins/:x/runs', 'GET /api/plugins/catalog',
  'GET /api/plugins/guild-info', 'GET /api/setup/owner-channel', 'GET /api/update/backups', 'GET /api/update/progress',
  'GET /api/update/status', 'GET /api/usage/global', 'GET /api/usage/guild/:x', 'GET /api/usage/guilds',
  'POST /api/appstore/modules/:x/install', 'POST /api/appstore/repos/:x/refresh', 'POST /api/bot/logs/clear', 'POST /api/bot/restart',
  'POST /api/bot/shutdown', 'POST /api/bot/start', 'POST /api/config/data/delete', 'POST /api/config/data/delete-guild',
  'POST /api/config/data/update', 'POST /api/config/restore', 'POST /api/config/update', 'POST /api/data/graveyard/restore',
  'POST /api/devmodules/:x/reload', 'POST /api/devmodules/reload-all', 'POST /api/panels/button', 'POST /api/panels/dropdown',
  'POST /api/panels/execute', 'POST /api/panels/modal', 'POST /api/panels/watch', 'POST /api/plugins/publish', 'POST /api/plugins/save',
  'POST /api/plugins/validate', 'POST /api/update/backup', 'POST /api/update/check-all', 'POST /api/update/clear-crash-history',
  'POST /api/update/module-and-reload/:x', 'POST /api/update/modules', 'POST /api/update/modules-and-reload',
  'POST /api/update/rollback/:x', 'POST /api/update/trigger', 'PUT /api/appstore/components', 'PUT /api/appstore/config',
  'PUT /api/setup/owner-channel',
];
/** The dev port's own routes (job S5-1), and the two files the page reads. */
const OF_THE_SITE = ['GET /api/site', 'POST /auth/logout'];
const FILES = ['GET /build-info.js', 'GET /utils/emojiShortcodes.json'];

/** S5.md, job S5-1: the rows that are 'dev' in kind and stay on the socket, since no screen of the devs' page calls them. */
const CONSOLE = /^\S+ \/api\/(appstore\/(premium|global-config|credentials)(\/|$)|commands\/invoke$|data\/migrate$|bot\/restart-server$|health$)/;

describe('the requests of the built admin.js', () => {
  it('are the pinned list, each address read from the script', () => {
    const { routes, unread } = requestsOf(adminJs);
    expect(unread).toEqual([]);
    expect(routes).toEqual([...CALLED, ...OF_THE_SITE, ...FILES].sort());
  });

  it('are each a dev row of the access table: no operator row and no console row', () => {
    const table = accessTableFor('socket', PUBLIC, path.join(PUBLIC, 'absent'));
    const wrong: string[] = [];
    for (const route of requestsOf(adminJs).routes) {
      if (OF_THE_SITE.includes(route) || FILES.includes(route)) continue;
      const [method, address] = route.split(' ');
      // The page cancels a job by its kind: these are the two rows behind the one address.
      const real = route === 'DELETE /api/appstore/modules/:x/:x' ? ['m/install', 'm/uninstall'].map(k => `/api/appstore/modules/${k}`) : [address.replace(/:x/g, 'x')];
      for (const url of real) {
        const row = table.find(method, url);
        if (row?.who !== 'dev' || CONSOLE.test(route)) wrong.push(`${route}: ${row?.who ?? 'no row'}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('go through the function that carries the token: one fetch, and no fetch of its own in a screen', () => {
    const fetches = [...adminJs.matchAll(/(?<![\w.])fetch\(([^,)]*)/g)].map(m => m[1]);
    expect(fetches.sort()).toEqual(['"/build-info.js?_="+Date.now(', '"/utils/emojiShortcodes.json"', 'path'].sort());
  });
});

describe('what left the page', () => {
  it.each([
    'Credentials tab', 'Add Repository', 'Add a repository', 'GitHub Token', 'ghp_', 'Configure Credentials', 'API Credentials', 'Premium Tiers',
    'Payment', 'Stripe', 'dummy-settings', 'web-ui-owner', 'Configure credentials', 'Go to the', 'in Credentials', '/setup/status', 'Take backups', 'Owner Only', '"Credentials"',
  ])('admin.js does not hold %j', words => {
    expect(adminJs).not.toContain(words);
  });
});

const MAYA = { id: '100000000000000001', name: 'maya' };
const REPO = { id: 'r1', name: 'Official', url: 'https://github.com/x/y', enabled: true };
const POLLS = { name: 'polls', displayName: 'Polls', version: '1.0.0', repoId: 'r1' };
const up = { running: true, uptime: 600, processId: 7, crashed: false };

function store(over: { modules?: object[]; installed?: any[]; status?: object; repositories?: object[]; queue?: object[]; extra?: object; routes?: Record<string, (body: any) => unknown> } = {}) {
  const now = { modules: over.modules ?? [POLLS], installed: over.installed ?? [], status: over.status ?? up, repositories: over.repositories ?? [REPO], queue: over.queue ?? [], extra: over.extra ?? {} };
  const port = new FakeDevPort({
    'GET /api/bot/status': () => ({ success: true, status: now.status }),
    'GET /api/bot/logs': () => ({ success: true, logs: { current: [] } }),
    'POST /api/bot/restart': () => ({ success: true }),
    'POST /api/bot/start': () => ({ success: true }),
    'GET /api/appstore/bundle': () => ({ success: true, modules: now.modules, installed: now.installed, repositories: now.repositories, installQueue: now.queue, ...now.extra }),
    'GET /api/appstore/installed': () => ({ success: true, modules: now.installed, ...now.extra }),
    'GET /api/appstore/config': () => ({ success: true, autoCleanup: false, autoUpdate: false }),
    'GET /api/appstore/modules/polls': () => ({ success: true, module: POLLS }),
    'POST /api/appstore/modules/polls/install': () => ({ success: true, jobId: 'op-1' }),
    'DELETE /api/appstore/modules/polls': () => ({ success: true, jobId: 'op-2' }),
    ...over.routes,
  });
  port.signIn(MAYA);
  return { port, now };
}

const job = (kind: string, status: string, more: object = {}) => ({ id: `op-${kind}`, kind, moduleName: 'polls', repoId: 'r1', status, enqueuedAt: 1, ...more });

describe('the first tab', () => {
  it.each([['/'], ['/credentials'], ['/nothing']])('is the App Store at %s, and first in the row', async at => {
    const page = await openPage(adminJs, store().port, at);
    const tabs = page.all(el => el.type === 'button' && String(el.props.className).startsWith('tab'));
    expect(tabs.map(el => page.text(el))).toEqual(['App Store', 'Dashboard', 'Panels', 'Config', 'Logs', 'Usage', 'Update', 'Dev Modules']);
    expect(tabs[0].props.className).toContain('active');
    expect(page.text()).toContain('Polls');
  });

  it('Dev Modules opens on Plugin Studio', async () => {
    const page = await openPage(adminJs, store({ routes: { 'GET /api/plugins/catalog': () => ({ success: false, error: 'STUDIO' }), 'GET /api/plugins': () => ({ success: false, error: 'STUDIO' }) } }).port, '/devmodules');
    expect(page.text()).toContain('STUDIO');
  });
});

describe('a module on the App Store tab', () => {
  it('from an empty bot to loaded: install, the restart it asks for, the wait, and its state in each step', async () => {
    const { port, now } = store();
    const page = await openPage(adminJs, port);
    await page.connect();
    await page.press(/^Install$/);
    expect(port.ranOf('POST', '/api/appstore/modules/polls/install').map(a => a.body)).toEqual([{ repoId: 'r1' }]);
    await page.event('appstore:install:started', job('install', 'running'));
    expect(page.text()).toContain('Installing...');
    now.installed = [{ name: 'polls', version: '1.0.0', loaded: false }];
    await page.event('appstore:install:completed', job('install', 'completed', { loaded: false, loadError: 'needs the GuildMembers intent' }));
    const why = 'polls installed, but the bot did not load it: needs the GuildMembers intent';
    expect(page.toasts).toContainEqual({ text: why, type: 'warning', sticky: true });
    expect(page.text()).toContain(why);
    expect(page.text()).toContain('NEEDS RESTART');
    expect(page.text()).toContain('Installed, but not loaded: polls. Restart the bot to load it.');

    await page.press(/^Restart Bot$/);
    expect(port.ranOf('POST', '/api/bot/restart')).toHaveLength(1);
    now.installed = [{ name: 'polls', version: '1.0.0', loaded: null }];
    await page.event('bot:startup', { ...up, uptime: 0 });
    expect(page.text()).toContain('The bot has started and is loading its modules. Not loaded yet: polls.');
    expect(page.text()).not.toContain(why);
    expect(page.button(/^Restart Bot$/)).toBeUndefined();
    now.installed = [{ name: 'polls', version: '1.0.0', loaded: true }];
    await page.tick(10000);
    expect(page.text()).toContain('INSTALLED');
    expect(page.text()).not.toMatch(/ot loaded/);
    const reads = port.ranOf('GET', '/api/appstore/installed').length;
    await page.tick(10000);
    expect(port.ranOf('GET', '/api/appstore/installed')).toHaveLength(reads);
  });

  it("its own page says the same states, and the failed job's reason", async () => {
    const { port, now } = store();
    const page = await openPage(adminJs, port);
    await page.connect();
    page.all(el => el.type === 'div' && typeof el.props.onClick === 'function')[0].props.onClick();
    await page.tick(0);
    expect(page.text()).toContain('Not installed.');
    await page.event('appstore:install:failed', job('install', 'failed', { error: 'the disk is full' }));
    expect(page.text()).toContain('Install failed: the disk is full');
    const states: Array<[object, string]> = [
      [{ loaded: true }, 'Installed and loaded.'],
      [{ loaded: false }, 'Installed, but the bot has not loaded it. Restart the bot to load it.'],
      [{ loaded: null }, "Installed. Can't confirm whether it is loaded: the bot is not running or did not answer."],
      [{ loaded: false, filesMissing: true }, 'Installed, but its files are missing. Install it again; its data stays.'],
    ];
    for (const [state, words] of states) {
      now.installed = [{ name: 'polls', version: '1.0.0', ...state }];
      await page.event('appstore:install:completed', job('install', 'completed', { skipped: true }));
      expect(page.text()).toContain(words);
    }
  });

  it('a card shows why its job failed', async () => {
    const page = await openPage(adminJs, store({ queue: [job('install', 'failed', { error: 'no such branch' })] }).port);
    expect(page.text()).toContain('Install failed: no such branch');
    expect(page.button(/^Retry install$/)).toBeDefined();
  });

  it('a stopped bot is said to run no module, with its start; without its token it cannot be started here', async () => {
    const { port } = store({ installed: [{ name: 'polls', version: '1.0.0', loaded: null }], status: { ...up, running: false } });
    const page = await openPage(adminJs, port);
    expect(page.text()).toContain('The bot is not running, so no module is loaded.');
    await page.press(/^Start Bot$/);
    expect(port.ranOf('POST', '/api/bot/start')).toHaveLength(1);
    port.site.configured = false;
    const bare = await openPage(adminJs, port);
    expect(bare.text()).toContain("Its Discord token and ids are not all set: the bot's owner sets them in the bot manager.");
    expect(bare.button(/^Start Bot$/)!.props.disabled).toBe(true);
  });

  it('a running bot that does not say what it loaded', async () => {
    const page = await openPage(adminJs, store({ installed: [{ name: 'polls', version: '1.0.0', loaded: null }] }).port);
    expect(page.text()).toContain("Can't confirm which modules are loaded: the bot did not answer.");
  });

  it('after a lost connection the jobs are read again, so an install that ended meanwhile does not stay running', async () => {
    const { port, now } = store();
    const page = await openPage(adminJs, port);
    await page.connect();
    await page.event('appstore:install:started', job('install', 'running'));
    expect(page.text()).toContain('Installing...');
    await page.disconnect();
    now.installed = [{ name: 'polls', version: '1.0.0', loaded: true }];
    now.queue = [job('install', 'completed')];
    await page.tick(2000);
    await page.connect();
    expect(page.text()).not.toContain('Installing...');
    expect(page.text()).toContain('INSTALLED');
  });

  it('a bot that loads its modules while the connection is lost is asked again until it answers', async () => {
    const { port, now } = store({ installed: [{ name: 'polls', version: '1.0.0', loaded: true }] });
    const page = await openPage(adminJs, port);
    await page.connect();
    await page.disconnect();
    now.installed = [{ name: 'polls', version: '1.0.0', loaded: null }];
    await page.tick(2000);
    await page.connect();
    expect(page.text()).toContain("Can't confirm which modules are loaded: the bot did not answer.");
    now.installed = [{ name: 'polls', version: '1.0.0', loaded: true }];
    await page.tick(10000);
    expect(page.text()).not.toContain("Can't confirm");
    const reads = port.ranOf('GET', '/api/appstore/installed').length;
    await page.tick(10000);
    expect(port.ranOf('GET', '/api/appstore/installed')).toHaveLength(reads);
  });

  const GONE = 'The repository this module was installed from is no longer in the list, so it cannot be updated or installed again from here.';
  it.each([
    ['removed, and it was the only one', [], GONE],
    ['removed', [REPO], GONE],
    ['turned off', [REPO, { ...REPO, id: 'r2', name: 'Second', enabled: false }], 'The repository this module was installed from, Second, is turned off.'],
    ['there, with nothing read of it', [REPO, { ...REPO, id: 'r2', name: 'Second' }], 'This bot holds no module of Second, the repository it was installed from: it was not read yet, could not be read, or is empty. Refresh it under Repositories'],
  ])('an installed module whose repository is %s has a card with its state and Uninstall', async (_how, repositories, words) => {
    const { port, now } = store({
      repositories, modules: repositories.length ? [POLLS] : [], installed: [{ name: 'quiz', version: '2.1.0', installedFrom: 'r2', loaded: false }],
      routes: { 'DELETE /api/appstore/modules/quiz': () => ({ success: true, jobId: 'op-3' }) },
    });
    const page = await openPage(adminJs, port);
    await page.connect();
    expect(page.text()).toContain(`${repositories.length ? 1 : 0} modules available | 1 installed`);
    for (const part of ['quiz', 'v2.1.0', 'NEEDS RESTART', words]) expect(page.text()).toContain(part);
    expect(page.text().includes('No Repositories')).toBe(repositories.length === 0);
    await page.press(/^Uninstall$/);
    expect(port.ranOf('DELETE', '/api/appstore/modules/quiz')).toHaveLength(1);

    const card = page.all(el => el.type === 'div' && typeof el.props.onClick === 'function').find(el => page.text(el).includes('quiz'))!;
    card.props.onClick();
    await page.tick(0);
    expect(page.text()).toContain('Installed, but the bot has not loaded it.');
    expect(page.text()).not.toContain('What this module includes could not be read');
    expect(page.button(/^Uninstall$/)).toBeDefined();
    now.installed = [];
    await page.event('appstore:uninstall:completed', job('uninstall', 'completed', { moduleName: 'quiz', unloaded: true }));
    expect(page.text()).toContain('Not installed.');
    expect(page.button(/^Install Module$/)).toBeUndefined();
    await page.press(/^Browse Modules$/);
    expect(page.text()).not.toContain('quiz');
  });

  it('an installed module that its read repository no longer lists says so, and names the refresh', async () => {
    const { port } = store({ repositories: [REPO], modules: [POLLS], installed: [{ name: 'quiz', version: '2.1.0', installedFrom: REPO.id, loaded: true }] });
    const page = await openPage(adminJs, port);
    expect(page.text()).toContain(`The module list this bot holds of ${REPO.name}, the repository it was installed from, does not have this module. Refresh the repository under Repositories`);
    expect(page.text()).not.toContain('could not be read');
  });

  it('such a module without its files, or with a failed install, offers Uninstall and no install', async () => {
    const { port } = store({
      repositories: [], modules: [], installed: [{ name: 'quiz', version: '2.1.0', installedFrom: 'r2', loaded: false, filesMissing: true }],
      queue: [job('install', 'failed', { moduleName: 'quiz', error: 'no such branch' })],
    });
    const page = await openPage(adminJs, port);
    const offers = () => {
      expect(page.text()).toContain('Install failed: no such branch');
      expect(page.button(/^Uninstall$/)).toBeDefined();
      expect(page.button(/^(Install|Install Module|Retry [Ii]nstall)$/)).toBeUndefined();
    };
    offers();
    expect(page.all(el => /^FILES MISSING$/.test(page.text(el)) && !!el.props.title)[0].props.title).toBe('Installed, but its files are missing.');
    page.all(el => el.type === 'div' && typeof el.props.onClick === 'function')[0].props.onClick();
    await page.tick(0);
    offers();
    expect(page.text()).not.toContain('Install it again');
  });

  it('the help of Auto Cleanup says when it deletes, when to keep it off, and what is deleted anyway (NB159)', async () => {
    const page = await openPage(adminJs, store().port);
    const help = page.all(el => /^Auto Cleanup$/.test(page.text(el)) && !!el.props.title)[0].props.title;
    expect(help).toContain('at each start, when it joins the server set as GUILD_ID, and when you turn this on');
    expect(help).toContain('if several bots share one Discord application: each would delete the commands that only another one has');
    expect(help).toContain('an update, a reload or an uninstall of a module removes is deleted from Discord whether this is on or off, also for another bot of the same application that still has it, until that bot registers its commands again');
  });

  describe.each([['Auto-Update Modules', 0, 'autoUpdate'], ['Auto Cleanup', 1, 'autoCleanup']] as Array<[string, number, string]>)('the switch %s', (label, nth, key) => {
    const flip = async (stores: boolean, after: (port: FakeDevPort) => void = () => {}) => {
      const kept: Record<string, boolean> = { autoUpdate: false, autoCleanup: false };
      const { port } = store({ routes: {
        'GET /api/appstore/config': () => ({ success: true, ...kept }),
        'PUT /api/appstore/config': body => {
          if (stores) Object.assign(kept, body);
          after(port);
          throw new TypeError('Failed to fetch');
        },
      } });
      const page = await openPage(adminJs, port);
      const box = () => page.all(el => el.type === 'input' && el.props.type === 'checkbox')[nth];
      box().props.onChange();
      await page.tick(0);
      expect(kept[key]).toBe(stores);
      return { on: box().props.checked, toasts: page.toasts };
    };
    const told = (shown: string) => [{ text: `Can't confirm whether ${label} was turned on (Failed to fetch). ${shown}`, type: 'warning', sticky: true }];

    it.each([[true], [false]])('with a lost answer shows what the bot has (stored: %s)', async stores => {
      const r = await flip(stores);
      expect(r).toEqual({ on: stores, toasts: told('The switch shows what the bot answered after that.') });
    });

    it('with a lost answer and no read after it, says where it stands', async () => {
      const r = await flip(true, port => { port.down = 'Failed to fetch'; });
      expect(r).toEqual({ on: false, toasts: told('The switch is back where it was; reload the page to see what is stored.') });
    });
  });

  it('Uninstall asks and sends', async () => {
    const { port } = store({ installed: [{ name: 'polls', version: '1.0.0', loaded: true }] });
    const page = await openPage(adminJs, port);
    await page.press(/^Uninstall$/);
    expect(page.asked).toHaveLength(1);
    expect(port.ranOf('DELETE', '/api/appstore/modules/polls')).toHaveLength(1);
  });

  // The first button named Update is the tab.
  it('Check Updates tells each outcome', async () => {
    let answer: object = {};
    const { port } = store({ installed: [{ name: 'polls', version: '1.0.0', loaded: true }], routes: { 'POST /api/update/check-all': () => answer } });
    const page = await openPage(adminJs, port);
    const told = async (modules: object | undefined, error?: string) => {
      answer = { success: true, modules, error };
      page.toasts.length = 0;
      await page.press(/^Check Updates$/);
      return page.toasts.map(t => t.text);
    };
    expect(await told({ updates: [], errors: [] })).toEqual(['No module updates found.']);
    expect(await told({ updates: [], errors: [{ moduleName: 'polls', error: 'HTTP 404' }] })).toEqual(['Could not check polls: HTTP 404']);
    expect(await told(undefined, 'busy')).toEqual(['busy']);
    expect(await told({ updates: [{ moduleName: 'polls', hasUpdate: true, installedVersion: '1.0.0', availableVersion: '1.1.0' }], errors: [] })).toEqual([]);
    expect(page.button(/^Update$/, 1)).toBeDefined();
  });

  it.each([
    ['Check Updates', /^Check Updates$/, 'The modules could not be checked for updates: '],
    ['Auto-Update Modules', null, ''],
    ['Install', /^Install$/, ''],
  ])('%s: a refused press is told', async (_name, label, before) => {
    const { port } = store();
    const page = await openPage(adminJs, port);
    port.session = null;
    if (label) await page.press(label);
    else {
      page.all(el => el.type === 'input' && el.props.type === 'checkbox')[0].props.onChange();
      await page.tick(0);
    }
    expect(page.toasts.map(t => t.text)).toEqual([`${before}Your sign-in ended, so nothing was done. Sign in again in a new tab, then press the button here again.`]);
  });

  it('an update: a refusal is told as one, a lost answer as not confirmed', async () => {
    const { port } = store({
      installed: [{ name: 'polls', version: '1.0.0', loaded: true }],
      routes: { 'POST /api/update/check-all': () => ({ success: true, modules: { updates: [{ moduleName: 'polls', hasUpdate: true }], errors: [] } }) },
    });
    const page = await openPage(adminJs, port);
    await page.press(/^Check Updates$/);
    port.session = null;
    await page.press(/^Update$/, 1);
    expect(page.toasts.pop()!.text).toMatch(/^Your sign-in ended, so nothing was done\./);
    port.down = 'Failed to fetch';
    await page.press(/^Update$/, 1);
    expect(page.toasts.pop()!.text).toBe("Can't confirm whether polls was updated: Failed to fetch. Press Check Updates to see whether an update is left.");
  });

  it('an App Store that cannot be read claims no empty list, and Try again reads it', async () => {
    let broken = true;
    const { port } = store({ routes: { 'GET /api/appstore/bundle': () => (broken ? { status: 500, body: { success: false, error: 'EIO' } } : { success: true, modules: [POLLS], installed: [], repositories: [REPO] }) } });
    const page = await openPage(adminJs, port);
    expect(page.text()).toContain('The App Store could not be read: EIO');
    expect(page.text()).not.toContain('No Repositories');
    broken = false;
    await page.press(/^Try again$/);
    expect(page.text()).toContain('Polls');
  });
});

describe('what the owner keeps', () => {
  const WHO = "The bot's owner adds and removes repositories in the bot manager, under Bot settings, Module repositories.";

  it('Repositories lists and refreshes, says who changes the list, and offers nothing else', async () => {
    const { port } = store({ routes: { 'POST /api/appstore/repos/r1/refresh': () => ({ success: true, modules: [POLLS] }) } });
    const page = await openPage(adminJs, port);
    await page.press(/^Repositories$/);
    expect(page.text()).toContain(WHO);
    expect(page.all(el => el.type === 'input')).toEqual([]);
    const buttons = page.all(el => el.type === 'button' && /^button/.test(el.props.className)).map(el => page.text(el));
    expect(buttons).toEqual(['Browse Modules', 'Commands', 'Repositories', 'Refresh']);
    await page.press(/^Refresh$/);
    expect(page.toasts.map(t => t.text)).toEqual(['Found 1 modules']);
  });

  it('a bot without repositories says who adds one', async () => {
    const page = await openPage(adminJs, store({ repositories: [], modules: [] }).port);
    expect(page.text()).toContain(WHO);
  });

  it("a module that uses keys names where they are set, and has no field for them", async () => {
    const page = await openPage(adminJs, store({ modules: [{ ...POLLS, apiCredentials: { schema: { KEY: { required: true } } } }], installed: [{ name: 'polls', version: '1.0.0', loaded: true }] }).port);
    page.all(el => el.type === 'div' && typeof el.props.onClick === 'function')[0].props.onClick();
    await page.tick(0);
    expect(page.text()).toContain("This module uses keys of its own. The bot's owner sets them in the bot manager, under Bot settings, Module credentials.");
    expect(page.all(el => el.type === 'input')).toEqual([]);
  });

  it('a bot without its token: the Dashboard says who sets it', async () => {
    const { port } = store({ status: { ...up, running: false }, routes: { 'GET /api/backups': () => ({ success: true, json: false, snapshots: [], alerts: {} }), 'GET /api/setup/owner-channel': () => ({ readable: true }) } });
    port.site.configured = false;
    const page = await openPage(adminJs, port, '/dashboard');
    expect(page.text()).toContain("The bot's Discord token and ids are not all set, so it can't start. The bot's owner sets them in the bot manager.");
  });
});

describe('Panels', () => {
  it('sends no user id: the site takes the signed-in dev', async () => {
    const { port } = store({ routes: {
      'GET /api/panels/list': () => ({ success: true, panels: [{ id: 'p', name: 'Panel P', scope: 'system' }] }),
      'POST /api/panels/execute': () => ({ success: true, panel: { embeds: [{ title: 'first' }], components: [] } }),
    } });
    const page = await openPage(adminJs, port, '/panels');
    await page.press(/Panel P/);
    expect(port.ranOf('POST', '/api/panels/execute').map(a => Object.keys(a.body).sort())).toEqual([['channelId', 'guildId', 'panelId']]);
  });

  const row = (...components: object[]) => ({ type: 'action_row', components });
  const FIRST = { embeds: [{ title: 'first' }], components: [row({ type: 'button', customId: 'panel_p_btn_go', label: 'Go', style: 1 }, { type: 'select', customId: 'panel_p_dropdown_pick', options: [{ label: 'A', value: 'a' }] })] };
  const FORM = { modal: { customId: 'm', title: 'The form', components: [row({ type: 'text_input', customId: 'name', label: 'Name', style: 1 })] } };
  const PANELS = [
    { id: 'p', name: 'Panel P', scope: 'system', category: 'System' },
    { id: 'g', name: 'Panel G', scope: 'guild', category: 'Moderation' },
    { id: 'h', name: 'Panel H', scope: 'guild', category: 'Fun' },
  ];
  const panelsPort = (routes: Record<string, (body: any, asked?: any) => unknown> = {}) => store({ routes: {
    'GET /api/panels/list': () => ({ success: true, panels: PANELS }),
    'POST /api/panels/execute': () => ({ success: true, panel: FIRST }),
    'POST /api/panels/button': () => ({ success: true, panel: FORM }),
    ...routes,
  } }).port;
  const field = (page: Page) => page.all(el => el.type === 'input')[0];
  const submit = async (page: Page) => {
    page.all(el => el.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    await page.tick(0);
  };
  type Page = Awaited<ReturnType<typeof openPage>>;

  async function withForm(routes?: Parameters<typeof panelsPort>[0]) {
    const port = panelsPort(routes);
    const page = await openPage(adminJs, port, '/panels');
    await page.press(/Panel P/);
    await page.press(/^Go$/);
    await page.type(el => el.type === 'input', 'typed');
    return { port, page };
  }
  const update = (title: string, more: object = {}) => ({ panelId: 'p', guildId: null, panel: { embeds: [{ title }], components: [], ...more } });

  describe('a live update while a pop-up form is open', () => {
    it('leaves the form and its text, and Cancel shows the newest panel without its old message', async () => {
      const { page } = await withForm();
      await page.event('panel:updated', update('second'));
      await page.event('panel:updated', update('third', { notification: { type: 'info', message: 'OLD NEWS' } }));
      expect(field(page).props.value).toBe('typed');
      expect(page.text()).not.toContain('third');
      await page.press(/^Cancel$/);
      expect(page.text()).toContain('third');
      expect(page.text()).not.toContain('OLD NEWS');
      expect(page.all(el => el.type === 'form')).toEqual([]);
      await page.event('panel:updated', update('fourth'));
      expect(page.text()).toContain('fourth');
    });

    it('is under the form too when it comes while the button that opens it, or its submit, waits for an answer', async () => {
      const port = panelsPort({
        'POST /api/panels/button': async () => { await page.event('panel:updated', update('second')); return { success: true, panel: FORM }; },
        'POST /api/panels/modal': async () => { await page.event('panel:updated', update('third')); return { success: true, panel: { panelUnchanged: true, notification: { type: 'info', message: 'only you' } } }; },
      });
      const page: Page = await openPage(adminJs, port, '/panels');
      await page.press(/Panel P/);
      await page.press(/^Go$/);
      await page.tick(0);
      await page.press(/^Cancel$/);
      expect(page.text()).toContain('second');
      await page.event('panel:updated', { ...update('x'), panel: FIRST });
      await page.press(/^Go$/);
      await page.tick(0);
      await submit(page);
      await page.tick(0);
      expect(port.ranOf('POST', '/api/panels/modal')).toHaveLength(1);
      expect(page.text()).toContain('third');
      expect(page.text()).toContain('only you');
    });
  });

  describe('a panel that closes itself', () => {
    const CLOSED = { success: true, panel: { returnToPanelList: true, notification: { type: 'success', message: 'All done' } } };
    const ACTIONS: Record<string, (page: Page) => Promise<void>> = {
      execute: async () => undefined,
      button: page => page.press(/^Go$/),
      dropdown: page => page.type(el => el.type === 'select', 'a'),
      modal: async page => { await page.press(/^Go$/); await submit(page); },
    };
    it.each(Object.keys(ACTIONS))('in its answer to %s: shows its message and the list', async action => {
      const port = panelsPort({ [`POST /api/panels/${action}`]: () => CLOSED });
      const page = await openPage(adminJs, port, '/panels');
      await page.press(/Panel P/);
      await ACTIONS[action](page);
      expect(port.ranOf('POST', `/api/panels/${action}`)).toHaveLength(1);
      expect(page.notices).toEqual(['All done']);
      expect(page.button(/Back to Panels/)).toBeUndefined();
      expect(page.button(/Panel P/)).toBeDefined();
    });

    it.each([
      ['info', '#33b5e5', 'white'], ['warning', '#ffbb33', '#000'], ['error', '#ff4444', 'white'], ['success', '#00C851', 'white'],
    ])('shows a message of the type %s in its own colours, under its title', async (type, background, color) => {
      const port = panelsPort({ 'POST /api/panels/button': () => ({ success: true, panel: { returnToPanelList: true, notification: { type, title: 'The title', message: 'The words' } } }) });
      const page = await openPage(adminJs, port, '/panels');
      await page.press(/Panel P/);
      await page.press(/^Go$/);
      expect(page.notices).toEqual(['The title\nThe words']);
      expect(page.noticeStyles[0]).toContain(`background: ${background};`);
      expect(page.noticeStyles[0]).toContain(`color: ${color};`);
    });
  });

  it('a server whose list cannot be read shows no panel of the server before', async () => {
    const MAIN = '222222222222222222';
    let broken = true;
    const port = panelsPort({ 'GET /api/panels/list': (_body, asked) => (!asked.path.includes(MAIN) ? { success: true, panels: PANELS }
      : broken ? { status: 500, body: { success: false, error: 'EIO' } } : { success: true, panels: [PANELS[2]] }) });
    port.site.guildIds = { GUILD_ID: '111111111111111111', MAIN_GUILD_ID: MAIN };
    const page = await openPage(adminJs, port, '/panels');
    const choose = (value: string) => page.type(el => el.type === 'select' && el.props.value !== 'All', value);
    await choose('test');
    expect(page.button(/Panel G/)).toBeDefined();
    await choose('main');
    expect(page.text()).toContain('EIO');
    expect(page.button(/Panel [GH]/)).toBeUndefined();
    expect(page.text()).not.toContain('No panels available');
    broken = false;
    await page.press(/^Try again$/);
    expect(page.button(/Panel H/)).toBeDefined();
    expect(page.button(/Panel G/)).toBeUndefined();
  });

  it.each([
    ['answer', { success: true, panels: [PANELS[2]] }],
    ['failure', { status: 500, body: { success: false, error: 'EIO' } }],
  ])("a late %s to the list of another server, asked for while the tab opened, leaves the shown list", async (_what, late) => {
    const MAIN = '222222222222222222';
    const LIST = '/api/panels/list';
    let release = () => {};
    const port = panelsPort({ [`GET ${LIST}`]: (_body, asked) => (!asked.path.includes(MAIN) ? { success: true, panels: PANELS }
      : new Promise(resolve => { release = () => resolve(late); })) });
    port.site.guildIds = { GUILD_ID: '111111111111111111', MAIN_GUILD_ID: MAIN };
    const page = await openPage(adminJs, port, '/panels', { unbatched: true });
    expect(port.asked.map(a => a.path).filter(p => p.startsWith(LIST)).slice(-2)).toEqual([`${LIST}?guildId=${MAIN}`, LIST]);
    expect(page.button(/Panel P/)).toBeDefined();
    release();
    await page.tick(0);
    expect(page.button(/Panel P/)).toBeDefined();
    expect(page.text()).not.toContain('EIO');
  });

  it('an older read of the list that is answered first does not end the loading of the shown one', async () => {
    const MAIN = '222222222222222222';
    const waiting: Array<{ path: string; release: () => void }> = [];
    const port = panelsPort({ 'GET /api/panels/list': (_body, asked) => new Promise(resolve => { waiting.push({ path: asked.path, release: () => resolve({ success: true, panels: PANELS }) }); }) });
    port.site.guildIds = { GUILD_ID: '111111111111111111', MAIN_GUILD_ID: MAIN };
    const page = await openPage(adminJs, port, '/panels', { unbatched: true });
    waiting.find(w => w.path.includes(MAIN))!.release();
    await page.tick(0);
    expect(page.text()).toContain('Loading panels...');
    waiting[waiting.length - 1].release();
    await page.tick(0);
    expect(page.button(/Panel P/)).toBeDefined();
  });

  it("a gateway's 503 to a panel that is opened is not said to be a stopped bot", async () => {
    const page = await openPage(adminJs, panelsPort({ 'POST /api/panels/execute': () => ({ status: 503, body: {} }) }), '/panels');
    await page.press(/Panel P/);
    expect(page.text()).toContain('HTTP 503');
    expect(page.text()).not.toContain('Bot is not running');
  });

  it('a running bot without panels is not said to be stopped', async () => {
    const page = await openPage(adminJs, panelsPort({ 'GET /api/panels/list': () => ({ success: true, panels: [] }) }), '/panels');
    expect(page.text()).toContain('No panels available.');
    expect(page.text()).not.toContain('running');
  });

  describe('a first read that failed', () => {
    const READ = 'Your sign-in ended, so this could not be read. Sign in again in a new tab, then try again here.';
    const context = (page: Page) => page.all(el => el.type === 'select')[0];
    const ended = async () => {
      const port = panelsPort();
      const page = await openPage(adminJs, port, '/appstore');
      port.session = null;
      await page.press(/^Panels$/);
      expect(page.text()).toContain(READ);
      expect(page.text()).not.toContain('No panels available');
      expect(context(page)).toBeUndefined();
      port.signIn(MAYA);
      return { port, page };
    };
    const whole = (page: Page) => {
      expect(page.text()).not.toContain('could not be read');
      expect(page.button(/^Try again$/)).toBeUndefined();
      expect(page.button(/Panel P/)).toBeDefined();
      expect(context(page)).toBeDefined();
    };

    it('Try again reads the list and the servers', async () => {
      const { page } = await ended();
      await page.press(/^Try again$/);
      whole(page);
    });

    it('after the next sign-in both are read by themselves', async () => {
      const { page } = await ended();
      await page.connect();
      whole(page);
    });

    it('servers that could not be read are named with the reason, and an open form stays while they are read again', async () => {
      let broken = false;
      const port = panelsPort({ 'GET /api/site': () => (broken
        ? { status: 500, body: { success: false, error: 'EIO' } }
        : { success: true, user: MAYA, endsAt: Date.now() + 3600_000, csrfToken: 'token-1', ...port.site }) });
      const page = await openPage(adminJs, port, '/appstore');
      broken = true;
      await page.press(/^Panels$/);
      expect(page.text()).toContain("The bot's servers could not be read, so only the system panels are listed: EIO");
      await page.press(/Panel P/);
      await page.press(/^Go$/);
      await page.type(el => el.type === 'input', 'typed');
      broken = false;
      await page.connect();
      expect(field(page).props.value).toBe('typed');
      await page.press(/^Cancel$/);
      await page.press(/Back to Panels/);
      whole(page);
    });

    it('a stopped bot is said to be that, without the hint that there are no panels', async () => {
      const page = await openPage(adminJs, panelsPort({ 'GET /api/panels/list': () => ({ status: 503, body: { success: false, error: 'Bot is not running' } }) }), '/panels');
      expect(page.text()).toContain('Bot is not running. Please start the bot from the Dashboard tab to use panels.');
      expect(page.text()).not.toContain('No panels available');
    });
  });

  it('a category chosen for one server is not kept for another context', async () => {
    const MAIN = '222222222222222222';
    const port = panelsPort({ 'GET /api/panels/list': (_body, asked) => ({ success: true, panels: asked.path.includes(MAIN) ? PANELS.filter(p => p.id !== 'g') : PANELS }) });
    port.site.guildIds = { GUILD_ID: '111111111111111111', MAIN_GUILD_ID: MAIN };
    const page = await openPage(adminJs, port, '/panels');
    const choose = async (nth: number, value: string) => {
      page.all(el => el.type === 'select')[nth].props.onChange({ target: { value } });
      await page.tick(0);
    };
    await choose(0, 'test');
    await choose(1, 'Moderation');
    expect(page.button(/Panel G/)).toBeDefined();
    expect(page.button(/Panel H/)).toBeUndefined();
    await choose(0, 'main');
    expect(page.button(/Panel H/)).toBeDefined();
    await choose(1, 'Fun');
    await choose(0, 'system');
    expect(page.button(/Panel P/)).toBeDefined();
  });

  it('a bot that stops while a panel is open is told in words', async () => {
    let stopped = false;
    const port = panelsPort({
      'POST /api/panels/execute': () => (stopped ? { status: 503, body: { success: false, error: 'Bot is not running' } } : { success: true, panel: FIRST }),
      'POST /api/panels/modal': () => ({ success: true, panel: { embeds: [{ title: 'Config Saved', description: 'Saved' }] } }),
    });
    const page = await openPage(adminJs, port, '/panels');
    await page.press(/Panel P/);
    await page.press(/^Go$/);
    stopped = true;
    await submit(page);
    await page.tick(500);
    expect(page.button(/Back to Panels/)).toBeDefined();
    expect(page.text()).toContain('Bot is not running. Please start the bot from the Dashboard tab to use panels.');
    expect(page.text()).not.toContain('bot_not_running');
  });
});
