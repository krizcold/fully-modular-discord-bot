import path from 'path';
import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';
import { accessTableFor } from '../../src/webui/middleware/accessTable';
import { builtAdminJs, FakeDevPort, openPage } from '../helpers/devPageRig';

// webui-rework S5.md section 5, tests 3 and 15, and the App Store tab, on the built admin.js: which routes the devs'
// page can call, what it no longer names, and a module's way from an empty bot to installed, loaded and updated.

const PUBLIC = path.resolve(__dirname, '../../src/webui/public');
let adminJs = '';
beforeAll(async () => { adminJs = await builtAdminJs(); });

/** Every value a request's address can take, with ':x' for what the page fills in; the query is left out. */
function addresses(node: ts.Expression, seen = new Set<ts.Node>()): string[] {
  const join = (lists: string[][]) => lists.reduce((all, list) => all.flatMap(a => list.map(b => a + b)), ['']);
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isParenthesizedExpression(node)) return addresses(node.expression, seen);
  if (ts.isConditionalExpression(node)) return [...addresses(node.whenTrue, seen), ...addresses(node.whenFalse, seen)];
  if (ts.isTemplateExpression(node)) return join([[node.head.text], ...node.templateSpans.flatMap(s => [addresses(s.expression, seen), [s.literal.text]])]);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return join([addresses(node.left, seen), addresses(node.right, seen)]);
  const name = ts.isIdentifier(node) ? node.text : ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.arguments.length === 0 ? node.expression.text : null;
  if (name === null || seen.has(node)) return [':x'];
  const made = declared(node, name);
  if (!made) return [':x'];
  const next = new Set([...seen, node]);
  if (!ts.isCallExpression(node)) return addresses(made, next);
  if (!ts.isArrowFunction(made)) return [':x'];
  if (!ts.isBlock(made.body)) return addresses(made.body, next);
  return made.body.statements.filter(ts.isReturnStatement).flatMap(s => addresses(s.expression!, next));
}

function declared(from: ts.Node, name: string): ts.Expression | null {
  for (let scope: ts.Node | undefined = from.parent; scope; scope = scope.parent) {
    if (!ts.isBlock(scope)) continue;
    for (const s of scope.statements) {
      if (!ts.isVariableStatement(s)) continue;
      for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name) && d.name.text === name) return d.initializer ?? null;
    }
  }
  return null;
}

/** 'METHOD /path' of every request in the script; esbuild numbers an `api` that a component takes as a prop. */
function requestsOf(script: string): { routes: string[]; unread: string[] } {
  const source = ts.createSourceFile('admin.js', script, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const routes = new Set<string>();
  const unread: string[] = [];
  const add = (method: string, prefix: string, address: ts.Expression) => {
    for (const a of addresses(address)) {
      const route = `${prefix}${a}`.split('?')[0].replace(/\/$/, '');
      if (route.includes('::') || !/^\/[a-z]/.test(route)) unread.push(address.getText(source).slice(0, 120));
      routes.add(`${method} ${route}`);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const callee = node.expression;
      const first = node.arguments[0];
      const optionsMethod = () => {
        const init = node.arguments[1];
        const found = init && ts.isObjectLiteralExpression(init) && init.properties.find(p => p.name?.getText(source) === 'method');
        return found && ts.isPropertyAssignment(found) && ts.isStringLiteral(found.initializer) ? found.initializer.text : null;
      };
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && /^api\d*$/.test(callee.expression.text) && ['get', 'post', 'put', 'delete'].includes(callee.name.text)) {
        add(callee.name.text.toUpperCase(), '/api', first);
      } else if (ts.isIdentifier(callee) && callee.text === 'psSend') {
        add('POST', '/api/plugins', first);
      } else if (ts.isIdentifier(callee) && (callee.text === 'fetch' || callee.text === 'askSite')) {
        // api.js's own two, by a name and by api.get's parameter, are read at their callers.
        if (!ts.isIdentifier(first) && !ts.isTemplateExpression(first)) add('GET', '', first);
      } else if (ts.isIdentifier(callee) && callee.text === 'sendChange') {
        const method = optionsMethod();
        if (method && ts.isStringLiteralLike(first)) add(method, '', first);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { routes: [...routes].sort(), unread };
}

/** The pinned list of test 3: a new request of the page is added here by hand, after its row in the access table. */
const CALLED = [
  'DELETE /api/appstore/modules/:x', 'DELETE /api/appstore/modules/:x/:x', 'DELETE /api/plugins/:x', 'DELETE /api/update/backup/:x',
  'GET /api/appstore/bundle', 'GET /api/appstore/components', 'GET /api/appstore/components/:x/:x/:x/switch', 'GET /api/appstore/config',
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
  'POST /api/update/rollback/:x', 'POST /api/update/trigger', 'PUT /api/appstore/components/:x/:x/:x', 'PUT /api/appstore/config',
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
    expect(page.toasts.pop()!.text).toBe("Can't confirm whether polls was updated: Failed to fetch");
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
});
