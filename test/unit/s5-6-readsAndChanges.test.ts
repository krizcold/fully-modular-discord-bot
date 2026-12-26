import path from 'path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { getCatalog, TEMPLATES } from '../../src/bot/modules/plugin-runtime/engine/catalog';
import { pageHelpers } from '../helpers/devPageHelpers';
import { builtAdminJs, FakeDevPort, openPage, type Node } from '../helpers/devPageRig';
import { heldApi, mount, settle } from '../helpers/jsxRig';

// S5-6, on the built admin.js: a screen of the devs' page that could not read says so with the reason, reads again on its
// button and by itself when the sign-in is back; and a change whose answer was lost is told as not confirmed.

const MAYA = { id: '100000000000000001', name: 'maya' };
const GUILD = '111111111111111111';
const PLUGIN = { ...structuredClone(TEMPLATES.find(t => ((t.plugin as any).triggers ?? []).length > 0)!.plugin), id: 'mine', name: 'Mine' } as any;
const UPDATES = { success: true, updaterType: 'managed', baseCode: { checked: true, hasUpdates: true }, modules: { checked: true, updatesAvailable: 1, updates: [{ moduleName: 'polls', hasUpdate: true, installedVersion: '1', availableVersion: '2' }], errors: [], totalInstalled: 1 } };
const USAGE = {
  success: true, running: true, metricsEnabled: true, series: { cpu: [], mem: [], loop: [] },
  system: { cpuPct: 1, memRssMb: 1, heapMb: 1, loopLagMs: 1, diskTotalMb: 1, diskScope: 'local', uptime: 60 }, totals: { calls: 0, errors: 0 }, leaderboard: { modules: [], commands: [] },
};
const FILES = [{ id: 'config.json', name: 'Bot', category: 'config', exists: true }, { id: 'x.json', name: 'X', category: 'data', moduleName: 'mod', exists: true }];

const row = (...components: object[]) => ({ type: 'action_row', components });
const PANEL = { embeds: [{ title: 'first' }], components: [row({ type: 'button', customId: 'panel_p_btn_go', label: 'Go', style: 1 }, { type: 'select', customId: 'panel_p_dropdown_pick', options: [{ label: 'A', value: 'a' }] })] };
const FORM = { modal: { customId: 'm', title: 'The form', components: [row({ type: 'text_input', customId: 'name', label: 'Name', style: 1 })] } };

type Page = Awaited<ReturnType<typeof openPage>>;
type Handler = (body: any, asked: any) => unknown;

let adminJs = '';
beforeAll(async () => { adminJs = await builtAdminJs(); });

const ANSWERS: Record<string, Handler> = {
  'GET /api/bot/status': () => ({ success: true, status: { running: true, uptime: 60, processId: 7, crashed: false } }),
  'GET /api/bot/logs': () => ({ success: true, logs: { current: ['a line'] } }),
  'GET /api/bot/logs/webui': () => ({ success: true, logs: ['a panel line'] }),
  'GET /api/appstore/bundle': () => ({
    success: true, installQueue: [], repositories: [{ id: 'r1', name: 'Official', url: 'u', enabled: true }],
    modules: [{ name: 'polls', displayName: 'Polls', repoId: 'r1' }, { name: 'quiz', displayName: 'Quiz', repoId: 'r1' }], installed: [{ name: 'polls', version: '1', loaded: true }],
  }),
  'GET /api/appstore/config': () => ({ success: true, autoCleanup: false, autoUpdate: false }),
  'GET /api/appstore/components': () => ({ success: true, modules: [{ name: '_internal', displayName: 'Internal', category: 'core', commands: [{ name: 'ping', enabled: true }], events: [], panels: [] }] }),
  'GET /api/appstore/modules/polls': () => ({ success: true, module: { components: { commands: ['vote'], events: [], panels: [] } } }),
  'GET /api/usage/global': () => USAGE,
  'GET /api/usage/guilds': () => ({ success: true, running: true, diskScope: 'local', guilds: [{ guildId: GUILD, name: 'Home', calls: 1, cpuShare: 1, ramEstimateMb: 1, diskMb: 1 }] }),
  [`GET /api/usage/guild/${GUILD}`]: () => ({ success: true, disk: { totalMb: 1, scope: 'local', byModule: [] }, leaderboard: { modules: [], commands: [] }, ramEstimateMb: 1 }),
  'GET /api/fleet/state': () => ({ success: true, running: false }),
  'GET /api/update/status': () => ({ success: true, bot: { running: true }, safety: { crashHistory: [{ timestamp: 1, exitCode: 1 }] } }),
  'GET /api/update/backups': () => ({ success: true, backups: [{ timestamp: 5, description: 'before', type: 'manual', version: '1', size: 1 }] }),
  'GET /api/update/progress': () => ({ success: true, state: 'none' }),
  'POST /api/update/check-all': () => UPDATES,
  'GET /api/devmodules/list': () => ({ success: true, repos: [{ name: 'repo', modules: [{ name: 'mine', displayName: 'My module', version: '1', loaded: true }] }] }),
  'GET /api/plugins/catalog': () => ({ success: true, catalog: getCatalog(), testGuild: true }),
  'GET /api/plugins': () => ({
    success: true, plugins: [{ id: 'mine', name: 'Mine', enabled: true, triggers: 1, commands: [] }], unpublished: [],
    intentNeeds: { needs: [{ intent: 'GuildMembers', label: 'Server Members', loggedIn: false, portal: true, usedBy: ['Mine'] }] },
  }),
  'GET /api/plugins/guild-info': () => ({ success: true, guild: { id: GUILD, channels: [], roles: [] } }),
  'GET /api/plugins/mine': () => ({ success: true, plugin: PLUGIN }),
  'GET /api/plugins/mine/runs': () => ({ success: true, runs: [] }),
  'POST /api/plugins/validate': () => ({ success: true, errors: [], warnings: [] }),
  'GET /api/config/list': () => ({ success: true, files: FILES }),
  'GET /api/config/get': () => ({ success: true, config: { colour: 'red' }, version: 'v1' }),
  'GET /api/config/data/get': () => ({ success: true, data: { v: 1 }, exists: true, sha: 's' }),
  'GET /api/config/backups': () => ({ success: true, backups: [{ filename: 'old.json', timestamp: 1, size: 10 }] }),
  'GET /api/backups': () => ({ success: true, json: true, enabled: true, snapshots: [], newest: null, alerts: {} }),
  'GET /api/setup/owner-channel': () => ({ readable: true, channelId: '5' }),
  'GET /api/panels/list': () => ({ success: true, panels: [{ id: 'p', name: 'Panel P', scope: 'system' }, { id: 'c', name: 'Panel C', scope: 'guild', requiresChannel: true }] }),
  'GET /api/panels/channels': () => ({ success: true, channels: [{ id: '100000000000000005', name: 'general' }] }),
  'POST /api/panels/button': () => ({ success: true, panel: FORM }),
  'POST /api/panels/execute': () => ({ success: true, panel: PANEL }),
  'GET /api/data/graveyard': () =>({ success: true, entries: [{ retiredAt: 5000, reason: 'deleted by hand', backend: 'file' }] }),
};

/** A dev port whose routes a test can break: `broken` holds what a route answers instead. */
function devPort() {
  const broken = new Map<string, Handler>();
  const routes: Record<string, Handler> = {};
  const names = [...Object.keys(ANSWERS), ...CHANGE_ROUTES];
  for (const route of names) routes[route] = (body, asked) => (broken.get(route) ?? ANSWERS[route] ?? (() => ({ success: true })))(body, asked);
  const port = new FakeDevPort(routes);
  port.signIn(MAYA);
  return { port, broken };
}

const CHANGE_ROUTES = [
  'POST /auth/logout', 'POST /api/panels/button', 'POST /api/panels/dropdown', 'POST /api/panels/modal',
  'POST /api/bot/logs/clear', 'POST /api/bot/start', 'POST /api/bot/restart', 'POST /api/bot/shutdown', 'PUT /api/setup/owner-channel','POST /api/update/backup', 'POST /api/update/rollback/5', 'DELETE /api/update/backup/5', 'POST /api/update/clear-crash-history',
  'POST /api/update/modules', 'POST /api/update/modules-and-reload', 'POST /api/update/module-and-reload/polls', 'POST /api/update/trigger', 'POST /api/devmodules/mine/reload',
  'POST /api/devmodules/reload-all', 'POST /api/plugins/publish', 'POST /api/plugins/save', 'DELETE /api/plugins/mine', 'PUT /api/appstore/components/_internal/command/ping',
  'PUT /api/appstore/config', 'GET /api/appstore/components/_internal/command/ping/switch', 'POST /api/appstore/modules/quiz/install', 'DELETE /api/appstore/modules/polls', 'POST /api/appstore/repos/r1/refresh',
  'DELETE /api/appstore/modules/polls/uninstall', 'POST /api/config/update', 'POST /api/config/restore', 'POST /api/config/data/delete', 'POST /api/config/data/delete-guild', 'POST /api/data/graveyard/restore',
];

const EIO = () => ({ status: 500, body: { success: false, error: 'EIO' } });
const REFUSAL = () => ({ status: 200, body: { success: false, error: 'EIO' } });
const tab = (name: string) => (page: Page) => page.press(new RegExp(`^${name}$`));
const queued = (page: Page) => page.event('appstore:uninstall:queued', { id: 'j1', kind: 'uninstall', moduleName: 'polls', status: 'queued', enqueuedAt: 1 });
const inOrder = (...steps: Array<(page: Page) => Promise<unknown>>) => async (page: Page) => { for (const step of steps) await step(page); };
const pressText = (el: Page) => (match: (node: Node) => boolean) => { el.all(match)[0].props.onClick({ stopPropagation() {}, currentTarget: null }); return el.tick(0); };
const openCard = (page: Page, name = 'Polls') => pressText(page)(n => n.type === 'div' && typeof n.props.onClick === 'function' && page.text(n).startsWith(name));
const openGuild = (page: Page) => pressText(page)(n => n.props.className === 'usage-guild-row');
const pickServer = (page: Page) => page.type(n => n.type === 'select' && n.props.value === 'system', 'test');
const openPlugin = inOrder(tab('Dev Modules'), tab('Open'));
const commands = inOrder(tab('App Store'), tab('Commands'));
const codeModules = inOrder(tab('Dev Modules'), tab('Code modules'));
const updateBackups = inOrder(tab('Update'), page => page.press(/^💾 Backups/));
const channelPanel = inOrder(pickServer, page => page.press(/Panel C/));
const openPanel = (page: Page) => page.press(/Panel P/);
const submitForm = (page: Page) => { page.all(n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} }); return page.tick(0); };
const serverData = inOrder(tab('Config'), pickServer, tab('Data Files'));

interface Unread {
  /** What the page does before the read breaks, and what makes the screen read. */
  before?: (page: Page) => Promise<unknown>;
  go: (page: Page) => Promise<unknown>;
  route: string;
  says: string;
  /** What only an answer may say. */
  never?: string;
  then: string;
  button?: RegExp;
  /** Whether the screen comes to this same text when the sign-in has ended, not only when this one route fails. */
  signIn?: boolean;
}
const UNREAD: Record<string, Unread> = {
  'Usage': { go: tab('Usage'), route: 'GET /api/usage/global', says: 'Usage unavailable', never: 'Bot is offline', then: 'CPU (bot process)', button: /^Retry$/, signIn: true },
  "Usage, a guild's own": { go: inOrder(tab('Usage'), openGuild), route: `GET /api/usage/guild/${GUILD}`, says: "This guild's usage could not be read: ", then: 'Disk by module' },
  'Logs, the bot': { go: tab('Logs'), route: 'GET /api/bot/logs', says: 'The logs could not be read: ', never: 'No logs available', then: 'Bot (1)', signIn: true },
  'Logs, the web panel': { before: tab('Logs'), go: tab('Web-UI'), route: 'GET /api/bot/logs/webui', says: 'The logs could not be read: ', never: 'No logs available', then: 'Web-UI (1)', signIn: true },
  'Update, the status': { go: tab('Update'), route: 'GET /api/update/status', says: 'The update status could not be read: ', never: 'Loading status', then: 'Bot Status:Running', signIn: true },
  'Update, a running update': { go: tab('Update'), route: 'GET /api/update/progress', says: "Can't confirm whether an update is running: ", then: 'Bot Status:Running' },
  'Update, the backups': { go: updateBackups, route: 'GET /api/update/backups', says: 'The backups could not be read: ', never: 'No backups available', then: 'Backups (1)', signIn: true },
  "Dashboard, the bot's status": { go: inOrder(tab('Dashboard'), page => page.connect()), route: 'GET /api/bot/status', says: "The bot's status could not be read: ", then: 'Stop Bot' },
  'Dashboard, the data backups': { go: tab('Dashboard'), route: 'GET /api/backups', says: 'The backups could not be read: ', never: 'No backup yet.', then: 'No backup yet.', signIn: true },
  'Code modules': { go: codeModules, route: 'GET /api/devmodules/list', says: 'The dev modules could not be read: ', never: 'No dev module repositories found', then: 'My module', signIn: true },
  'Plugin Studio': { go: tab('Dev Modules'), route: 'GET /api/plugins', says: 'Plugin Studio', never: 'No plugins yet', then: 'Your plugins', signIn: true },
  "Plugin Studio, a plugin's runs": { before: openPlugin, go: tab('Runs'), route: 'GET /api/plugins/mine/runs', says: 'The runs could not be read: ', never: 'Nothing has run yet', then: 'Nothing has run yet', signIn: true },
  'Plugin Studio, the channels': { go: openPlugin, route: 'GET /api/plugins/guild-info', says: 'The channels and roles of the test server could not be read: ', then: 'Runs' },
  'App Store': { go: tab('App Store'), route: 'GET /api/appstore/bundle', says: 'The App Store could not be read: ', never: 'No Repositories', then: 'Polls', signIn: true },
  'App Store, the switches': { go: tab('App Store'), route: 'GET /api/appstore/config', says: "The App Store's switches could not be read: ", then: 'Auto-Update Modules' },
  'App Store, Commands': { before: tab('App Store'), go: tab('Commands'), route: 'GET /api/appstore/components', says: 'The components could not be read: ', never: 'No components found', then: '1 commands', signIn: true },
  "App Store, a module's page": { before: tab('App Store'), go: openCard, route: 'GET /api/appstore/modules/polls', says: 'What this module includes could not be read: ', then: '/vote', signIn: true },
  'Config, the servers': { go: tab('Config'), route: 'GET /api/site', says: "The bot's servers could not be read, so only the system files can be opened here: ", then: `Test Guild [${GUILD}]`, signIn: true },
  'Config, the file list': { go: tab('Config'), route: 'GET /api/config/list', says: 'The file list for this context could not be loaded, so no file is shown for it: ', then: 'Bot ✓', button: /^Load the file list again$/, signIn: true },
  'Config, a file': { go: tab('Config'), route: 'GET /api/config/get', says: 'The file could not be loaded: ', then: 'old.json' },
  "Config, a file's backups": { go: tab('Config'), route: 'GET /api/config/backups', says: 'The backups could not be read: ', never: 'No backups available', then: 'old.json' },
  "Config, a server's deleted data": { before: inOrder(tab('Config'), pickServer), go: tab('Data Files'), route: 'GET /api/data/graveyard', says: 'The deleted data of this guild could not be read: ', then: 'deleted by hand' },
  "Panels, a server's channels": { go: channelPanel, route: 'GET /api/panels/channels', says: 'The channels could not be read: ', never: 'No text channels found', then: '#general' },
};
const READS = Object.keys(UNREAD);

/** The page opens on the Panels tab. */
async function broken(name: string, by: 'the route' | 'the sign-in', answer = EIO) {
  const spot = UNREAD[name];
  const { port, broken: routes } = devPort();
  const site = { on: false };
  if (spot.route === 'GET /api/site') {
    const ofSite = () => (site.on ? answer() : { success: true, user: MAYA, endsAt: Date.UTC(2026, 11, 26, 20), csrfToken: port.session!.token, ...port.site });
    (port as any).routes['GET /api/site'] = ofSite;
  }
  const page = await openPage(adminJs, port, '/panels');
  await spot.before?.(page);
  if (by === 'the sign-in') port.session = null;
  else {
    site.on = true;
    routes.set(spot.route, answer);
  }
  await spot.go(page);
  const text = page.text();
  expect(text).toContain(spot.says);
  expect(text).toContain(by === 'the sign-in' ? 'Your sign-in ended, so this could not be read.' : 'EIO');
  if (spot.never) expect(text).not.toContain(spot.never);
  const heal = () => {
    site.on = false;
    routes.clear();
    if (!port.session) port.signIn(MAYA);
  };
  const isBack = () => {
    expect(page.text()).toContain(spot.then);
    if (spot.says !== 'Plugin Studio') expect(page.text()).not.toContain(spot.says);
    expect(page.button(spot.button ?? /^Try again$/)).toBeUndefined();
  };
  return { page, port, spot, heal, isBack };
}

describe.each(READS)('a failed read: %s', name => {
  it('says so with the reason and claims nothing, and its button reads again', async () => {
    const r = await broken(name, 'the route');
    r.heal();
    await r.page.press(r.spot.button ?? /^Try again$/);
    r.isBack();
  });

  it('is one too when the bot answers it with a refusal', async () => {
    await broken(name, 'the route', REFUSAL);
  });

  it('is read again by itself when the page has a sign-in again', async () => {
    const r = await broken(name, UNREAD[name].signIn ? 'the sign-in' : 'the route');
    r.heal();
    await r.page.connect();
    r.isBack();
  });
});

describe('beside a failed read', () => {
  it('no count claims that there is none', async () => {
    const { port } = devPort();
    const page = await openPage(adminJs, port, '/panels');
    port.session = null;
    await page.press(/^Update$/);
    expect(page.button(/^💾 Backups$/)).toBeDefined();
    await codeModules(page);
    expect(page.text()).not.toContain('0 modules across');
  });

  it.each([
    ['the code backups', updateBackups, 'GET /api/update/backups', () => ({ success: true, backups: [] }), /Refresh$/, 'No backups available'],
    ["a plugin's runs", inOrder(openPlugin, tab('Runs')), 'GET /api/plugins/mine/runs', () => ({ success: true, runs: [] }), /^Refresh$/, 'Nothing has run yet'],
  ])('an earlier answer that there were none is not repeated: %s', async (_name, go, route, none, refresh, words) => {
    const { port, broken: routes } = devPort();
    routes.set(route, none);
    const page = await openPage(adminJs, port, '/panels');
    await go(page);
    expect(page.text()).toContain(words);
    routes.set(route, EIO);
    await page.press(refresh);
    expect(page.text()).toContain('could not be read: EIO');
    expect(page.text()).not.toContain(words);
    expect(page.text()).not.toContain('Backups (0)');
    routes.set(route, none);
    await page.press(/^Try again$/);
    expect(page.text()).toContain(words);
  });

  it('Panels: a server without text channels is said to have none, with nothing to read again', async () => {
    const { port, broken: routes } = devPort();
    routes.set('GET /api/panels/channels', () => ({ success: true, channels: [] }));
    const page = await openPage(adminJs, port, '/panels');
    await channelPanel(page);
    expect(page.text()).toContain('No text channels found');
    expect(page.button(/^Try again$/)).toBeUndefined();
  });

  it('Panels: a late answer with the channels of a panel that was left is not shown in the panel of another server', async () => {
    const MAIN = '222222222222222222';
    const { port, broken: routes } = devPort();
    port.site.guildIds = { GUILD_ID: GUILD, MAIN_GUILD_ID: MAIN };
    routes.set('GET /api/panels/channels', EIO);
    const page = await openPage(adminJs, port, '/panels');
    await channelPanel(page);
    let release = () => {};
    routes.set('GET /api/panels/channels', (_body, asked) => (asked.path.includes(MAIN)
      ? { success: true, channels: [{ id: '100000000000000006', name: 'lobby' }] }
      : new Promise(resolve => { release = () => resolve({ success: true, channels: [{ id: '100000000000000005', name: 'general' }] }); })));
    await page.press(/^Try again$/);
    await page.press(/Back to Panels/);
    await page.type(n => n.type === 'select' && n.props.value === 'test', 'main');
    await page.press(/Panel C/);
    release();
    await page.tick(0);
    expect(page.text()).toContain('#lobby');
    expect(page.text()).not.toContain('#general');
  });

  it("Config: a file's backups are not said to be none while they are read", async () => {
    const { port, broken: routes } = devPort();
    routes.set('GET /api/config/backups', () => new Promise(() => undefined));
    const page = await openPage(adminJs, port, '/config');
    expect(page.text()).toContain('📦 Backups');
    expect(page.text()).not.toContain('No backups available');
    expect(page.text()).toContain('Loading…');
  });

  it('Plugin Studio: the list of channels says that they could not be read', () => {
    const file = path.join(__dirname, '../../src/webui/public/components/PluginStudioPanel.jsx');
    const shown = (guildUnread: string | null) => {
      const picker = mount(file, 'PsChannelPicker', { ctx: { guild: null, guildUnread, plugin: { settings: [] }, flow: { inputs: [] } }, value: '{channel.id}', onChange: () => undefined }, {});
      return picker.text(picker.tree!);
    };
    expect(shown('EIO')).toContain('The channels could not be read');
    expect(shown('EIO')).not.toContain('Start the bot');
    expect(shown(null)).toContain('Start the bot with GUILD_ID set to list channels');
  });
});

describe('what a read that comes back must not take away', () => {
  it('Config: the servers read later leave the open file and what was typed in it', async () => {
    const r = await broken('Config, the servers', 'the route');
    const field = () => r.page.all(n => n.type === 'textarea')[0].props.value;
    await r.page.type(n => n.type === 'textarea', '{"colour":"blue"}');
    r.heal();
    await r.page.connect();
    r.isBack();
    expect(field()).toBe('{"colour":"blue"}');
    await pickServer(r.page);
    expect(r.port.ranOf('GET', `/api/config/list?guildId=${GUILD}`)).toHaveLength(1);
  });

  it('Config: nothing can be typed over a file that was not loaded', async () => {
    const r = await broken('Config, a file', 'the route');
    const field = () => r.page.all(n => n.type === 'textarea')[0].props.readOnly;
    expect(field()).toBe(true);
    r.heal();
    await r.page.press(/^Try again$/);
    expect(field()).toBe(false);
  });

  it('Config: nothing can be typed while the file list is not loaded, since its next read empties the field', async () => {
    const r = await broken('Config, the file list', 'the route');
    const field = () => r.page.all(n => n.type === 'textarea')[0].props.readOnly;
    expect(field()).toBe(true);
    r.heal();
    await r.page.press(/^Load the file list again$/);
    expect(field()).toBe(false);
  });

  it.each([
    ['the file is saved', 'POST /api/config/update'],
    ['the list is read after a save', 'GET /api/config/list'],
    ['the file is read after a save', 'GET /api/config/get'],
  ])('Config: nothing can be typed while %s, since the answer replaces the field', async (_when, route) => {
    const { port, broken: routes } = devPort();
    const page = await openPage(adminJs, port, '/config');
    const field = () => page.all(n => n.type === 'textarea')[0].props.readOnly;
    expect(field()).toBe(false);
    let release = () => {};
    routes.set(route, () => new Promise(resolve => { release = () => resolve((ANSWERS[route] ?? (() => ({ success: true })))(undefined, undefined)); }));
    await page.press(/Save Config$/);
    expect(field()).toBe(true);
    release();
    await page.tick(0);
    expect(field()).toBe(false);
  });

  it('Usage: a refresh that fails keeps the figures and is told', async () => {
    const { port, broken: routes } = devPort();
    const page = await openPage(adminJs, port, '/usage');
    routes.set('GET /api/usage/global', EIO);
    await page.press(/^Refresh$/);
    expect(page.text()).toContain('CPU (bot process)');
    expect(page.toasts.map(t => t.text)).toEqual(['Failed to load usage data: EIO']);
  });

  it('Usage: guilds that the bot refuses to list are read again with a button of their own', async () => {
    const { port, broken: routes } = devPort();
    routes.set('GET /api/usage/guilds', REFUSAL);
    const page = await openPage(adminJs, port, '/usage');
    expect(page.text()).toContain('EIO');
    expect(page.text()).not.toContain('No guild data yet');
    routes.clear();
    await page.press(/^Try again$/);
    expect(page.text()).toContain('Home');
  });

  it('Usage: a bot that answered as stopped is not said to be offline once it can no longer be read', async () => {
    const { port, broken: routes } = devPort();
    routes.set('GET /api/usage/global', () => ({ success: true, running: false, series: { cpu: [], mem: [], loop: [] } }));
    const page = await openPage(adminJs, port, '/usage');
    expect(page.text()).toContain('Bot is offline');
    routes.set('GET /api/usage/global', EIO);
    await page.event('bot:status', { running: true });
    expect(page.text()).not.toContain('Bot is offline');
    expect(page.text()).toContain('EIO');
  });

  it('Update: the text of a running update and Refresh Status stand on a page that cannot read the status', async () => {
    const { port, broken: routes } = devPort();
    routes.set('POST /api/update/trigger', () => ({ success: true, outcome: 'accepted', updateId: 'u1', message: 'The update started.' }));
    const page = await openPage(adminJs, port, '/update');
    await page.press(/^Check for Updates$/);
    await page.press(/^Update System$/);
    await page.press(/^Logs$/);
    port.down = 'Failed to fetch';
    await page.press(/^Update$/);
    expect(page.text()).toContain('The update started.');
    expect(page.text()).toContain('The update status could not be read: Failed to fetch');
    expect(page.text()).not.toContain('Bot Status:');
    port.down = null;
    await page.press(/^Refresh Status$/);
    expect(page.text()).toContain('Bot Status:Running');
  });

  it('Plugin Studio: only the bot itself says that it is not running', async () => {
    const { port, broken: routes } = devPort();
    routes.set('GET /api/plugins', () => ({ status: 503, body: { message: 'upstream gone' } }));
    const page = await openPage(adminJs, port, '/devmodules');
    expect(page.text()).toContain('upstream gone');
    expect(page.text()).not.toContain('Start the bot');
    routes.set('GET /api/plugins', () => ({ status: 503, body: { success: false, code: 'not-running', error: 'x' } }));
    await page.press(/^Try again$/);
    expect(page.text()).toContain('Start the bot to build plugins.');
  });
});

interface Change { go: (page: Page) => Promise<unknown>; press: (page: Page) => Promise<unknown>; route: string; lost: string; failed: string }
const flip = (page: Page) => { page.all(n => n.type === 'input' && n.props.type === 'checkbox')[0].props.onChange(); return page.tick(0); };
const checked = inOrder(tab('Update'), tab('Check for Updates'));
const stopped = (page: Page) => page.event('bot:status', { running: false, uptime: 0, crashed: false });
const PANEL_LOOK = 'Go back to the list and open the panel again to see its state.';
const CHANGES: Record<string, Change> = {
  'sign out': { go: async () => undefined, press: tab('Sign out'), route: 'POST /auth/logout', failed: 'disk', lost: "Can't confirm whether you were signed out: CAUSE. Reload the page: its header says whether you are signed in." },
  "press a panel's button": { go: openPanel, press: tab('Go'), route: 'POST /api/panels/button', failed: 'disk', lost: `Can't confirm whether the button press arrived: CAUSE. ${PANEL_LOOK}` },
  "choose in a panel's menu": { go: openPanel, press: page => page.type(n => n.type === 'select', 'a'), route: 'POST /api/panels/dropdown', failed: 'disk', lost: `Can't confirm whether the choice arrived: CAUSE. ${PANEL_LOOK}` },
  "submit a panel's pop-up": { go: inOrder(openPanel, tab('Go')), press: submitForm, route: 'POST /api/panels/modal', failed: 'disk', lost: `Can't confirm whether the form arrived: CAUSE. ${PANEL_LOOK}` },
  'start the bot': { go: inOrder(tab('Dashboard'), stopped), press: tab('Start Bot'), route: 'POST /api/bot/start', failed: 'disk', lost: "Can't confirm whether the bot was started: CAUSE. Reload the page: its header says whether the bot is online." },
  'restart the bot': { go: tab('Dashboard'), press: tab('Restart Bot'), route: 'POST /api/bot/restart', failed: 'disk', lost: "Can't confirm whether the bot was restarted: CAUSE. Look at the bot's uptime on the Dashboard: a restart begins it anew." },
  'stop the bot': { go: tab('Dashboard'), press: tab('Stop Bot'), route: 'POST /api/bot/shutdown', failed: 'disk', lost: "Can't confirm whether the bot was stopped: CAUSE. Reload the page: its header says whether the bot is still online." },
  'save the owner messages channel': { go: tab('Dashboard'), press: tab('Save'), route: 'PUT /api/setup/owner-channel', failed: 'disk', lost: "Can't confirm whether the setting was saved: CAUSE. Open the Dashboard in a new tab to see which channel is stored." },
  'restore a code backup': {
    go: updateBackups, press: page => page.press(/Restore$/), route: 'POST /api/update/rollback/5', failed: 'Failed to restore backup: disk',
    lost: "Can't confirm whether the backup was restored: CAUSE. A restore stops the bot and can take a few minutes. Press Refresh Status under Status: if Bot Status says Stopped, press Start Bot on the Dashboard, and its answer says whether the bot's container must be restarted for the restored files. If it still says Running after a few minutes, nothing was restored, unless the bot's container was restarted since.",
  },
  'create a code backup': { go: updateBackups, press: page => page.press(/Create Backup$/), route: 'POST /api/update/backup', failed: 'Failed to create backup: disk', lost: "Can't confirm whether the backup was created: CAUSE. Press Refresh to see whether it is listed." },
  'delete a code backup': { go: updateBackups, press: page => page.press(/Delete$/), route: 'DELETE /api/update/backup/5', failed: 'Failed to delete backup: disk', lost: "Can't confirm whether the backup was deleted: CAUSE. Press Refresh to see whether it is still listed." },
  'clear the crash history': { go: tab('Update'), press: tab('Clear Crash History'), route: 'POST /api/update/clear-crash-history', failed: 'Failed to clear crash history: disk', lost: "Can't confirm whether the crash history was cleared: CAUSE. Press Refresh Status to see the crash count." },
  'Update Modules': { go: checked, press: tab('Update Modules'), route: 'POST /api/update/modules-and-reload', failed: 'Failed to update modules: disk', lost: "Can't confirm whether the modules were updated: CAUSE. Press Check for Updates to see which updates are left." },
  'Update Everything': { go: checked, press: tab('Update Everything'), route: 'POST /api/update/modules', failed: 'Failed: disk', lost: "Can't confirm whether the modules were updated: CAUSE. The system update was not started. Press Check for Updates to see which updates are left." },
  'Update System': { go: checked, press: tab('Update System'), route: 'POST /api/update/trigger', failed: 'Failed to trigger system update: disk', lost: "Can't confirm whether the update started: the bot did not answer." },
  'reload a dev module': { go: codeModules, press: tab('Reload'), route: 'POST /api/devmodules/mine/reload', failed: 'Failed to reload mine: disk', lost: "Can't confirm whether mine was reloaded: CAUSE. The bot's log under Logs tells." },
  'reload all dev modules': { go: codeModules, press: tab('Reload All'), route: 'POST /api/devmodules/reload-all', failed: 'Failed to reload all: disk', lost: "Can't confirm whether the dev modules were reloaded: CAUSE. The bot's log under Logs tells." },
  'publish commands': { go: tab('Dev Modules'), press: tab('Publish commands'), route: 'POST /api/plugins/publish', failed: 'Publish failed: disk', lost: "Can't confirm whether the commands were published: CAUSE. Open Plugin Studio in a new tab in a minute and look at Commands on Discord." },
  'restart the bot from Plugin Studio': { go: tab('Dev Modules'), press: tab('Restart the bot'), route: 'POST /api/bot/restart', failed: 'Restart failed: disk', lost: "Can't confirm whether the bot was restarted: CAUSE. Look at the bot's uptime on the Dashboard: a restart begins it anew." },
  'save a plugin': { go: inOrder(openPlugin, page => page.type(n => n.props.className === 'ps-name', 'After')), press: tab('Save'), route: 'POST /api/plugins/save', failed: 'disk', lost: "Can't confirm whether the plugin was saved: CAUSE. Open Plugin Studio in a new tab to see what is stored." },
  'delete a plugin': { go: openPlugin, press: tab('Delete'), route: 'DELETE /api/plugins/mine', failed: 'Delete failed: disk', lost: "Can't confirm whether the plugin was deleted: CAUSE. Open Plugin Studio in a new tab to see whether it is still listed." },
  'clear the logs': { go: tab('Logs'), press: tab('Clear All'), route: 'POST /api/bot/logs/clear', failed: 'disk', lost: "Can't confirm whether the logs were cleared: CAUSE. Press Refresh to see which lines are left." },
  'switch a command off': { go: commands, press: flip, route: 'PUT /api/appstore/components/_internal/command/ping', failed: 'disk', lost: "Can't confirm whether ping was disabled: CAUSE. This list was read again after that: its switch shows what is stored." },
  'turn Auto-Update Modules on': { go: tab('App Store'), press: flip, route: 'PUT /api/appstore/config', failed: 'disk', lost: "Can't confirm whether Auto-Update Modules was turned on (CAUSE). The switch shows what the bot answered after that." },
  'install from a card': { go: tab('App Store'), press: tab('Install'), route: 'POST /api/appstore/modules/quiz/install', failed: 'disk', lost: "Can't confirm whether quiz was queued for install: CAUSE. Open this page in a new tab to see its state." },
  'uninstall from a card': { go: tab('App Store'), press: tab('Uninstall'), route: 'DELETE /api/appstore/modules/polls', failed: 'disk', lost: "Can't confirm whether polls was queued for uninstall: CAUSE. Open this page in a new tab to see its state." },
  "uninstall from a module's page": { go: inOrder(tab('App Store'), openCard), press: tab('Uninstall'), route: 'DELETE /api/appstore/modules/polls', failed: 'disk', lost: "Can't confirm whether polls was queued for uninstall: CAUSE. Open this page in a new tab to see its state." },
  "install from a module's page": { go: inOrder(tab('App Store'), page => openCard(page, 'Quiz')), press: tab('Install Module'), route: 'POST /api/appstore/modules/quiz/install', failed: 'disk', lost: "Can't confirm whether quiz was queued for install: CAUSE. Open this page in a new tab to see its state." },
  'cancel from a card': { go: inOrder(tab('App Store'), queued), press: tab('Cancel'), route: 'DELETE /api/appstore/modules/polls/uninstall', failed: 'disk', lost: "Can't confirm whether the uninstall of polls was cancelled: CAUSE. Open this page in a new tab to see its state." },
  "cancel from a module's page": { go: inOrder(tab('App Store'), openCard, queued), press: tab('Cancel'), route: 'DELETE /api/appstore/modules/polls/uninstall', failed: 'disk', lost: "Can't confirm whether the uninstall of polls was cancelled: CAUSE. Open this page in a new tab to see its state." },
  'update one module': { go: inOrder(tab('App Store'), tab('Check Updates')), press: page => page.press(/^Update$/, 1), route: 'POST /api/update/module-and-reload/polls', failed: 'disk', lost: "Can't confirm whether polls was updated: CAUSE. Press Check Updates to see whether an update is left." },
  'update all modules': { go: inOrder(tab('App Store'), tab('Check Updates')), press: page => page.press(/^Update All/), route: 'POST /api/update/modules-and-reload', failed: 'disk', lost: "Can't confirm whether the modules were updated: CAUSE. Press Check Updates to see which updates are left." },
  'refresh a repository': { go: inOrder(tab('App Store'), tab('Repositories')), press: tab('Refresh'), route: 'POST /api/appstore/repos/r1/refresh', failed: 'disk', lost: "Can't confirm whether the repository was refreshed: CAUSE. Open this page in a new tab: under Repositories it shows when the repository was last refreshed." },
  'save a config file': { go: tab('Config'), press: page => page.press(/Save Config$/), route: 'POST /api/config/update', failed: 'disk', lost: "Can't confirm whether the file was saved: CAUSE. Open Config in a new tab to see what the file holds." },
  'restore a config backup': { go: tab('Config'), press: tab('Restore'), route: 'POST /api/config/restore', failed: 'disk', lost: "Can't confirm whether the backup was restored: CAUSE. Open Config in a new tab to see what the file holds." },
  'delete a data file': { go: serverData, press: page => page.press(/Delete File$/), route: 'POST /api/config/data/delete', failed: 'disk', lost: "Can't confirm whether the data file was deleted: CAUSE. Open Config in a new tab to see whether it is still there." },
  "delete a server's data": { go: serverData, press: page => page.press(/Delete all data for this guild$/), route: 'POST /api/config/data/delete-guild', failed: 'disk', lost: "Can't confirm whether this guild's data was deleted: CAUSE. Open Config in a new tab: under Data Files of this guild, Deleted data lists what was deleted." },
};

describe.each(Object.keys(CHANGES))('a change: %s', name => {
  const told = async (answer: Handler) => {
    const change = CHANGES[name];
    const { port, broken: routes } = devPort();
    const page = await openPage(adminJs, port, '/panels');
    await change.go(page);
    page.toasts.length = 0;
    routes.set(change.route, answer);
    await change.press(page);
    expect(port.ranOf(...(change.route.split(' ') as [string, string]))).toHaveLength(1);
    return { change, all: [...page.toasts.map(t => t.text), page.text()].join('\n') };
  };

  it.each([
    ['no answer', () => { throw new TypeError('Failed to fetch'); }, 'Failed to fetch'],
    ["a gateway's 502", () => ({ status: 502, body: { message: 'upstream gone' } }), 'upstream gone'],
  ] as Array<[string, Handler, string]>)('with %s is told as not confirmed, with where to look', async (_how, answer, cause) => {
    const { change, all } = await told(answer);
    expect(all).toContain(change.lost.replace('CAUSE', cause));
    expect(all).not.toMatch(/ailed(?! to fetch)/);
  });

  it("with the bot's own refusal keeps its reason", async () => {
    const { change, all } = await told(() => ({ status: 503, body: { success: false, error: 'disk' } }));
    expect(all).toContain(change.failed);
    expect(all).not.toContain("Can't confirm");
  });
});

it('a panel press that the bot refuses for its rate limit is told to wait', async () => {
  const { port, broken: routes } = devPort();
  const page = await openPage(adminJs, port, '/panels');
  await openPanel(page);
  routes.set('POST /api/panels/button', () => ({ status: 429, body: { success: false, error: 'Rate limit exceeded' } }));
  await page.press(/^Go$/);
  expect(page.text()).toContain('Please wait a moment before trying again.');
  expect(page.text()).not.toContain('Rate limit');
});

describe('the switch of a command', () => {
  const open = async () => {
    const { port, broken: routes } = devPort();
    const kept = { enabled: true };
    routes.set('GET /api/appstore/components', () => ({ success: true, modules: [{ name: '_internal', displayName: 'Internal', category: 'core', commands: [{ name: 'ping', enabled: kept.enabled }], events: [], panels: [] }] }));
    const page = await openPage(adminJs, port, '/appstore');
    await tab('Commands')(page);
    return { routes, kept, page, box: () => page.all(n => n.type === 'input')[0].props.checked };
  };

  it('with a lost answer shows what is stored', async () => {
    const r = await open();
    r.routes.set('PUT /api/appstore/components/_internal/command/ping', () => { r.kept.enabled = false; throw new TypeError('Failed to fetch'); });
    await flip(r.page);
    expect(r.box()).toBe(false);
  });

  it('with a lost answer and a list that cannot be read again claims nothing of what is stored', async () => {
    const r = await open();
    r.routes.set('PUT /api/appstore/components/_internal/command/ping', () => {
      r.kept.enabled = false;
      r.routes.set('GET /api/appstore/components', EIO);
      throw new TypeError('Failed to fetch');
    });
    await flip(r.page);
    expect(r.box()).toBe(true);
    expect(r.page.toasts.map(t => t.text)).toEqual([
      "Can't confirm whether ping was disabled: Failed to fetch. This list could not be read again, so its switch shows the state from before. Press Try again to see what is stored.",
    ]);
    expect(r.page.button(/^Try again$/)).toBeDefined();
  });

  it("stored, with the bot's part of it unread: is not told as a failed change", async () => {
    const r = await open();
    r.routes.set('GET /api/appstore/components/_internal/command/ping/switch', EIO);
    await flip(r.page);
    expect(r.page.toasts.map(t => t.text)).toEqual(['ping disabled', "ping is stored as disabled. Can't confirm whether the running bot took that over: EIO"]);
  });
});

it('Update: after a restore whose answer was lost, Bot Status is what the bot answers then', async () => {
  const { port, broken: routes } = devPort();
  const page = await openPage(adminJs, port, '/update');
  expect(page.text()).toContain('Bot Status:Running');
  await page.press(/^💾 Backups/);
  routes.set('POST /api/update/rollback/5', () => {
    routes.set('GET /api/update/status', () => ({ success: true, bot: { running: false }, safety: {} }));
    throw new TypeError('Failed to fetch');
  });
  await page.press(/Restore$/);
  await page.press(/^📊 Status$/);
  expect(page.text()).toContain('Bot Status:Stopped');
  expect(page.button(/^Refresh Status$/)).toBeDefined();
});

describe('Update: whether an update is running', () => {
  const LINE = "Can't confirm whether an update is running: ";

  it('is not known when the manager did not answer the bot', async () => {
    const { port, broken: routes } = devPort();
    routes.set('GET /api/update/progress', () => ({ success: true, state: 'no-answer', cause: 'Bot Manager returned 502', answered: true }));
    const page = await openPage(adminJs, port, '/update');
    expect(page.text()).toContain(`${LINE}Bot Manager returned 502`);
    routes.set('GET /api/update/progress', () => ({ success: true, state: 'running', text: 'Building the new version.' }));
    await page.press(/^Try again$/);
    expect(page.text()).toContain('Building the new version.');
    expect(page.text()).not.toContain(LINE);
  });

  it('is no question any more beside the end of an update started after the failed read', async () => {
    const { port, broken: routes } = devPort();
    routes.set('GET /api/update/progress', EIO);
    routes.set('POST /api/update/trigger', () => ({ success: true, outcome: 'accepted', updateId: 'u1', message: 'The update started.' }));
    const page = await openPage(adminJs, port, '/update');
    expect(page.text()).toContain(LINE);
    await page.press(/^Check for Updates$/);
    await page.press(/^Update System$/);
    routes.set('GET /api/update/progress', () => ({ success: true, state: 'ended', result: 'updated', text: 'Updated to 2.0.' }));
    await page.tick(5000);
    await page.press(/^Refresh Status$/);
    expect(page.text()).toContain('Updated to 2.0.');
    expect(page.text()).not.toContain(LINE);
  });
});

it.each([
  ['fails', EIO],
  ['says that one runs', () => ({ success: true, state: 'running', text: 'OLD PHASE' })],
])('Update: a read that began before an update was started and %s after its end changes nothing', async (_how, answer) => {
  const { port, broken: routes } = devPort();
  let release = () => {};
  routes.set('GET /api/update/progress', () => new Promise(resolve => { release = () => resolve(answer()); }));
  routes.set('POST /api/update/trigger', () => ({ success: true, outcome: 'accepted', updateId: 'u1', message: 'The update started.' }));
  const page = await openPage(adminJs, port, '/update');
  await page.press(/^Check for Updates$/);
  await page.press(/^Update System$/);
  routes.set('GET /api/update/progress', () => ({ success: true, state: 'ended', result: 'updated', text: 'Updated to 2.0.' }));
  await page.tick(5000);
  release();
  await page.tick(0);
  expect(page.text()).toContain('Updated to 2.0.');
  expect(page.text()).not.toContain("Can't confirm whether an update is running");
  expect(page.text()).not.toContain('OLD PHASE');
});

describe('Usage: the shard state', () => {
  const UNREAD_LINE = 'The shard state could not be read, and is read again every 5 seconds: EIO';
  const OFFLINE = 'Shard state becomes available once the bot process is running.';
  const open = async (first: Handler) => {
    const { port, broken: routes } = devPort();
    routes.set('GET /api/fleet/state', first);
    return { routes, page: await openPage(adminJs, port, '/usage') };
  };

  it.each([['fails', EIO], ['is refused', REFUSAL]])('that %s is told with the reason until a read works, and claims nothing of the bot', async (_how, answer) => {
    const { routes, page } = await open(answer);
    expect(page.text()).toContain(UNREAD_LINE);
    expect(page.text()).not.toContain('Loading shard state');
    routes.clear();
    await page.tick(5000);
    expect(page.text()).toContain(OFFLINE);
    expect(page.text()).not.toContain(UNREAD_LINE);
    routes.set('GET /api/fleet/state', answer);
    await page.tick(5000);
    expect(page.text()).toContain(UNREAD_LINE);
    expect(page.text()).not.toContain(OFFLINE);
  });

  it('that was shown stays beside a later failure, which is read again', async () => {
    const state = () => ({ success: true, running: true, initialized: true, dataBackend: 'file', shardCount: 1, shardTable: [{ shardId: 0, status: 'Ready', guildCount: 1 }], guildMap: {} });
    const { routes, page } = await open(state);
    expect(page.text()).toContain('Shard table');
    routes.set('GET /api/fleet/state', EIO);
    await page.event('bot:status', { running: true });
    expect(page.text()).toContain(UNREAD_LINE);
    expect(page.text()).toContain('Shard table');
    routes.set('GET /api/fleet/state', state);
    await page.tick(5000);
    expect(page.text()).not.toContain(UNREAD_LINE);
  });
});

describe("a gateway's page in place of the bot's answer", () => {
  const CAUSE = (status: number) => `The server in front of the site answered with ${status}, and no answer of the bot came`;
  const open = async (at: string, route: string, status: number) => {
    const { port } = devPort();
    const gateway = { on: false };
    const page = await openPage(adminJs, {
      fetch: (async (url: string, init?: any) => (gateway.on && url.startsWith(route) ? new Response('<html>nginx</html>', { status, headers: { 'Content-Type': 'text/html' } }) : port.fetch(url, init))) as typeof port.fetch,
    }, at);
    gateway.on = true;
    return page;
  };

  it.each([[200], [502], [504]])('is told in words with its status %s, without its text', async status => {
    const page = await open('/panels', '/api/bot/logs', status);
    await page.press(/^Logs$/);
    expect(page.text()).toContain(`The logs could not be read: ${CAUSE(status)}`);
    expect(page.text()).not.toContain('nginx');
  });

  it("is not what the bot's own answer is called when the connection broke in the middle of it", async () => {
    const { port } = devPort();
    const cut = () => new Response(new ReadableStream({ start: c => { c.enqueue(new TextEncoder().encode('{"success":')); c.error(new TypeError('network error')); } }), { status: 200 });
    const page = await openPage(adminJs, { fetch: (async (url: string, init?: any) => (url.startsWith('/api/bot/logs') ? cut() : port.fetch(url, init))) as typeof port.fetch }, '/panels');
    await page.press(/^Logs$/);
    expect(page.text()).toContain('The logs could not be read: network error');
    expect(page.text()).not.toContain('The server in front');
  });

  it('is a lost answer to a change', async () => {
    const page = await open('/logs', '/api/bot/logs/clear', 502);
    page.toasts.length = 0;
    await page.press(/^Clear All$/);
    expect(page.toasts.map(t => t.text)).toEqual([`Can't confirm whether the logs were cleared: ${CAUSE(502)}. Press Refresh to see which lines are left.`]);
  });

  it('does not say on the Panels tab that the bot is not running', async () => {
    const page = await open('/logs', '/api/panels/list', 503);
    await page.press(/^Panels$/);
    expect(page.text()).toContain(CAUSE(503));
    expect(page.text()).not.toContain('Bot is not running');
  });
});

describe("the page of an installed module that no repository offers", () => {
  const open = async (answer?: Handler) => {
    const { port, broken: routes } = devPort();
    const bundle = ANSWERS['GET /api/appstore/bundle'](undefined, undefined) as any;
    routes.set('GET /api/appstore/bundle', () => ({ ...bundle, installed: [{ name: 'gone', version: '1', installedFrom: 'r9', loaded: true }] }));
    (port as any).routes['GET /api/appstore/modules/gone'] = answer;
    const page = await openPage(adminJs, port, '/appstore');
    await openCard(page, 'gone');
    expect(page.text()).toContain('Installed and loaded.');
    return page;
  };

  it('has no failed read when the bot holds no listing of it', async () => {
    const page = await open(() => ({ status: 404, body: { success: false, error: 'Module not found' } }));
    expect(page.text()).not.toContain('could not be read');
    expect(page.button(/^Try again$/)).toBeUndefined();
  });

  it('has one when the bot could not answer', async () => {
    expect((await open(EIO)).text()).toContain('What this module includes could not be read: EIO');
  });
});

it.each([
  ['Reload', 'POST /api/devmodules/mine/reload', 'mine was reloaded'],
  ['Reload All', 'POST /api/devmodules/reload-all', 'the dev modules were reloaded'],
])('Code modules: a %s that the bot process did not answer is told as not confirmed', async (button, route, done) => {
  const { port, broken: routes } = devPort();
  const page = await openPage(adminJs, port, '/devmodules');
  await codeModules(page);
  routes.set(route, () => ({ success: false, noAnswer: 'timeout', error: 'IPC request timed out' }));
  await tab(button)(page);
  expect(page.toasts.map(t => t.text)).toEqual([`Can't confirm whether ${done}: IPC request timed out. The bot's log under Logs tells.`]);
});

it("Config: a restore of deleted data behind a gateway's 502 is told as not confirmed", async () => {
  const { port, broken: routes } = devPort();
  const page = await openPage(adminJs, port, '/config');
  await inOrder(pickServer, tab('Data Files'))(page);
  routes.set('POST /api/data/graveyard/restore', () => ({ status: 502, body: { message: 'upstream gone' } }));
  await page.press(/^Restore$/);
  expect(page.toasts.pop()!.text).toContain(`can't confirm whether server ${GUILD} was restored: the web panel got no answer (upstream gone).`);
});

describe('answerLost', () => {
  const { answerLost } = pageHelpers();
  it.each([
    ['a dropped request', new TypeError('Failed to fetch'), true],
    ["a page that is no JSON", new Error('The server in front of the site answered with 502, and no answer of the bot came'), true],
    ["a gateway's JSON", { status: 503, body: { message: 'x' } }, true],
    ["the bot's own 503", { status: 503, body: { success: false, error: 'x' } }, false],
    ['a 500', { status: 500, body: {} }, false],
    ['an ended sign-in', { signIn: 'ended', status: 401, body: {} }, false],
  ])('%s', (_name, err, lost) => { expect(answerLost(err)).toBe(lost); });
});

describe('Create Backup', () => {
  const press = async (typed: string | null) => {
    const { calls, api } = heldApi();
    const page = mount(path.join(__dirname, '../../src/webui/public/components/update/UpdateBackups.jsx'), 'UpdateBackups', { api, backups: [], onRefresh: () => undefined }, {
      ...pageHelpers(), alert: vi.fn(), confirm: () => true, prompt: () => typed,
    });
    page.button(/Create Backup/).props.onClick();
    await settle();
    return calls.map(c => [c.method, c.url, c.body]);
  };

  it('Cancel in its prompt creates none; an empty description creates one', async () => {
    expect(await press(null)).toEqual([]);
    expect(await press('')).toEqual([['POST', '/update/backup', { description: '' }]]);
  });
});
