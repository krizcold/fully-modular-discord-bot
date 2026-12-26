import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const pm = vi.hoisted(() => ({ manager: null as any }));
vi.mock('../../src/bot/internalSetup/utils/configManager', async orig => ({
  ...(await orig<any>()),
  getConfigProperty: (key: string) => (key === 'DEVS' ? (process.env.DEVS ?? '').split(',').map(id => id.trim()) : undefined),
}));
vi.mock('../../src/bot/internalSetup/utils/panelManager', async orig => ({ ...(await orig<any>()), getPanelManager: () => pm.manager }));

// S5-1, S5-2 and S5-3 joined: the real dev app with its gate, a sign-in and the real owner API and panel routes, in front
// of the real IPC handler and adapter, which a JSON copy joins as the IPC channel does; and what the built page asks of it.
import { createDevApp, createOwnerApi } from '../../src/webui/server';
import { readDevSite, type DevSite } from '../../src/webui/auth/devSite';
import { BUILT_DIR } from '../../src/webui/frontendBuild';
import { accessTableFor, PANEL_SUBMIT_TOO_LARGE } from '../../src/webui/middleware/accessTable';
import { DEV_TEXTS } from '../../src/webui/middleware/devGate';
import { watcherFor } from '../../src/webui/routes/panelRequestRoute';
import { _resetPanelLiveWatch } from '../../src/webui/utils/panelLiveWatch';
import { MigrationService } from '../../src/bot/internalSetup/utils/dataMigration';
import { _resetPanelHandler, answerPanelMessage } from '../../src/bot/internalSetup/utils/ipcPanelHandler';
import { PanelWebUIAdapter } from '../../src/bot/internalSetup/utils/panel/panelWebUIAdapter';
import { MAX_BODY_BYTES } from '../../src/bot/internalSetup/utils/panelRequestShape';
import { requestsOf } from '../helpers/adminRequests';
import { setBackendKind } from '../helpers/backendKind';
import { BACKUPS, botFor, FakeChild, put, readJson } from '../helpers/configRig';
import { builtAdminJs, openPage, type Node } from '../helpers/devPageRig';
import { DEV, DEV2, fakeDiscord, ORIGIN, routesOf, send, signIn, VALUES, type Discord, type Signed } from '../helpers/s5DevSite';
import { settle } from '../helpers/jsxRig';
import { flushAll } from '../../src/bot/internalSetup/utils/dataManager';
import { ROOT_CONFIG_PATH } from '../../src/bot/internalSetup/utils/configManager';
import { getCatalog, TEMPLATES } from '../../src/bot/modules/plugin-runtime/engine/catalog';

const PUBLIC_DIR = path.join(__dirname, '../../src/webui/public');
const GUILD = '555555555555555555';
const PANEL = 'raw';
const ACTIONS = ['execute', 'button', 'dropdown', 'modal'] as const;
const FIELDS = { panelId: PANEL, guildId: GUILD, buttonId: 'b', values: ['a'], dropdownId: 'd', modalId: 'm', fields: { f: 'v' } };

let ran: Array<{ action: string; userId: string; fromDevSite: unknown }> = [];
let sent: Array<{ type: string; data: any }> = [];
let app: unknown;
let server: http.Server;
let port = 0;
let signed: Signed;
let discord: Discord;

/** One dev-only server panel, so that only the devs' site's mark opens it for a dev's own id. */
function panelWorld() {
  const note = (action: string) => async (ctx: any) => {
    ran.push({ action, userId: ctx.userId, fromDevSite: ctx.fromDevSite });
    return { content: action };
  };
  const panel: any = { id: PANEL, name: PANEL, panelScope: 'guild', devOnly: true, callback: note('execute'), handleButton: note('button'), handleDropdown: note('dropdown'), handleModal: note('modal') };
  const guild = { id: GUILD, available: true, members: { fetch: async () => { throw Object.assign(new Error('Unknown Member'), { code: 10007 }); } } };
  const client: any = { guilds: { cache: new Map([[GUILD, guild]]) }, channels: { cache: new Map() }, users: { cache: new Map() }, buttonHandlers: new Map() };
  const adapter = new PanelWebUIAdapter(client, new Map([[PANEL, panel]]), {} as any);
  pm.manager = {
    getClient: () => client,
    getPanel: (id: string) => (id === PANEL ? panel : undefined),
    getWebUIPanelList: () => [{ id: PANEL }],
    executePanelForWebUI: adapter.executePanelForWebUI.bind(adapter),
    handleWebUIButton: adapter.handleWebUIButton.bind(adapter),
    handleWebUIDropdown: adapter.handleWebUIDropdown.bind(adapter),
    handleWebUIModal: adapter.handleWebUIModal.bind(adapter),
  };
}

const bot: any = {
  ...botFor(new FakeChild()),
  getStatus: () => ({ running: true }),
  isRunning: () => true,
  migrationRunning: () => null,
  writerRoute: () => ({ route: 'child' }),
  panelIpc: async (type: string, data: any) => {
    sent.push({ type, data });
    return answerPanelMessage(type, JSON.parse(JSON.stringify(data)), 'ipc');
  },
  emitPanelUpdate: () => undefined,
  emitPanelLiveStatus: () => undefined,
};

const post = (route: string, body: Record<string, unknown> | string, headers: Record<string, string | undefined> = signed.headers) =>
  send(port, { method: 'POST', url: `/api/panels/${route}`, headers, body: typeof body === 'string' ? body : JSON.stringify(body) });

beforeAll(async () => {
  Object.assign(process.env, VALUES, { SESSION_SECRET: 'test-only-s5-secret' });
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  discord = fakeDiscord();
  const site = (readDevSite() as { site: DevSite }).site;
  const dev = createDevApp(bot, site, createOwnerApi(bot, new MigrationService(bot)));
  app = dev.app;
  server = http.createServer(dev.app);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', () => done()));
  port = (server.address() as AddressInfo).port;
  signed = await signIn(port, discord, DEV);
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(done => server.close(() => done()));
});
beforeEach(() => {
  ran = [];
  sent = [];
  panelWorld();
  _resetPanelHandler();
  setBackendKind('file');
});
afterEach(() => {
  _resetPanelLiveWatch();
  setBackendKind(null);
});

describe('a panel used on the real dev app', () => {
  it.each([
    ['another dev', DEV2.id],
    ['a user outside DEVS', '222222222222222222'],
    ['web-ui-owner', 'web-ui-owner'],
    ['nobody', undefined],
  ])("reaches the bot with the signed-in dev's id and the devs' site's mark when the body names %s", async (_name, userId) => {
    for (const action of ACTIONS) {
      const out = await post(action, { ...FIELDS, userId, fromDevSite: false });
      expect([out.status, out.json?.success], action).toEqual([200, true]);
    }
    expect(sent.map(s => [s.type, s.data.userId, s.data.fromDevSite])).toEqual(ACTIONS.map(action => [`panel:${action}`, DEV.id, true]));
    expect(ran.map(r => [r.action, r.userId, r.fromDevSite])).toEqual(ACTIONS.map(action => [action, DEV.id, true]));

    setBackendKind('postgres');
    const watch = vi.spyOn(watcherFor(bot), 'watch').mockReturnValue({ live: true, reason: null } as any);
    const out = await post('watch', { guildId: GUILD, panelId: PANEL, userId, servedBy: 'BRAVO' });
    expect(out.status).toBe(200);
    expect(watch.mock.calls).toEqual([[GUILD, PANEL, DEV.id, 'BRAVO']]);
  });

  it.each([
    ['a sign-in', { cookie: undefined }, 401, 'signin', DEV_TEXTS.signIn],
    ['the CSRF token', { 'x-csrf-token': undefined }, 403, 'csrf', DEV_TEXTS.csrf],
    ["the gate's proof", { 'x-dev-gate': undefined }, 403, 'gate', DEV_TEXTS.gate],
    ["the site's own Origin", { origin: 'https://bot2.dev.example.test' }, 403, 'origin', DEV_TEXTS.origin],
  ])('without %s nothing reaches the bot', async (_name, without, status, code, error) => {
    setBackendKind('postgres');
    const watch = vi.spyOn(watcherFor(bot), 'watch');
    const headers = { ...signed.headers, ...without };
    for (const route of [...ACTIONS, 'watch']) {
      const out = await post(route, { ...FIELDS, userId: DEV.id }, headers);
      expect([out.status, out.json], route).toEqual([status, { success: false, error, code }]);
    }
    if (code !== 'csrf' && code !== 'origin') {
      for (const url of ['/api/panels/list', `/api/panels/roles?guildId=${GUILD}`, `/api/panels/channels?guildId=${GUILD}`]) {
        const out = await send(port, { url, headers });
        expect([out.status, out.json?.code], url).toEqual([status, code]);
      }
    }
    expect(sent).toEqual([]);
    expect(ran).toEqual([]);
    expect(watch).not.toHaveBeenCalled();
  });

  it('a pop-up form of the panel limit passes whole, and one byte more is refused with the text for pop-ups', async () => {
    const sized = (bytes: number) => {
      const body = (value: string) => JSON.stringify({ ...FIELDS, fields: { f: value } });
      return body('x'.repeat(bytes - body('').length));
    };
    const fits = sized(MAX_BODY_BYTES);
    expect(Buffer.byteLength(fits)).toBe(MAX_BODY_BYTES);
    expect((await post('modal', fits)).status).toBe(200);
    expect(sent.map(s => s.data.fields)).toEqual([JSON.parse(fits).fields]);
    expect(ran).toHaveLength(1);

    const over = await post('modal', sized(MAX_BODY_BYTES + 1));
    expect([over.status, over.json]).toEqual([413, { success: false, error: PANEL_SUBMIT_TOO_LARGE }]);
    expect(sent).toHaveLength(1);
  });
});

describe('a Save of the built page on the real dev app', () => {
  let adminJs = '';
  beforeAll(async () => { adminJs = await builtAdminJs(); });

  /** The page's fetch as a browser behind the gate sends it: the page's own headers, the cookie, and the Origin of a change. */
  function browser(first: Signed) {
    const now = { signed: first, answers: [] as string[] };
    const fetch = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
      const method = init.method ?? 'GET';
      const own = Object.fromEntries(Object.entries(init.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
      const out = await send(port, {
        method, url, body: init.body,
        headers: { ...(init.body === undefined ? {} : { 'content-type': 'text/plain;charset=UTF-8' }), ...own, cookie: now.signed.cookie, ...(method === 'GET' ? {} : { origin: ORIGIN }) },
      });
      now.answers.push(`${method} ${url.split('?')[0]} ${out.status}`);
      return new Response(out.text, { status: out.status, headers: { 'Content-Type': String(out.headers['content-type']) } });
    };
    return Object.assign(now, { fetch });
  }
  type Page = Awaited<ReturnType<typeof openPage>>;
  const until = (check: () => void) => vi.waitFor(async () => { await settle(); check(); }, { timeout: 5000, interval: 20 });
  const pressed = async (page: Page, label: RegExp) => {
    await until(() => expect(page.button(label)?.props.disabled, page.text().slice(0, 300)).toBeFalsy());
    await page.press(label);
  };

  const PLUGIN = { ...structuredClone(TEMPLATES.find(t => ((t.plugin as any).triggers ?? []).length > 0)!.plugin), id: 'mine', name: 'Before', description: 'x'.repeat(11_000) } as any;
  async function openPlugin(first: Signed) {
    const saves: any[] = [];
    vi.spyOn(bot, 'panelIpc').mockImplementation((async (type: string, data: any) => {
      if (type === 'plugins:save') saves.push(data);
      const answers: Record<string, object> = {
        'plugins:catalog': { catalog: getCatalog(), testGuild: true }, 'plugins:guildInfo': { guild: null },
        'plugins:list': { plugins: [{ id: 'mine', name: 'Before', enabled: true, triggers: 1, commands: [] }], unpublished: [], intentNeeds: { needs: [] } },
        'plugins:get': { plugin: PLUGIN }, 'plugins:save': { plugin: data?.plugin, unpublished: [] }, 'plugins:validate': { errors: [], warnings: [] },
      };
      return { success: true, ...answers[type] };
    }) as any);
    const client = browser(first);
    const page = await openPage(adminJs, client as any, '/devmodules');
    await pressed(page, /^Open$/);
    const isName = (el: Node) => el.type === 'input' && el.props.className === 'ps-name';
    await until(() => expect(page.all(isName)).toHaveLength(1));
    await page.type(isName, 'After');
    return { saves, client, page };
  }
  afterEach(() => { vi.mocked(bot.panelIpc).mockRestore?.(); });

  it('a plugin above 10 KB reaches the bot once, whole', async () => {
    const { saves, page } = await openPlugin(signed);
    await pressed(page, /^Save$/);
    await until(() => expect(page.toasts.at(-1)?.type).toBe('success'));
    expect(saves).toHaveLength(1);
    expect(saves[0]).toMatchObject({ isNew: false, plugin: { id: 'mine', name: 'After', description: PLUGIN.description, triggers: [{ type: PLUGIN.triggers[0].type }] } });
  });

  it('a config file of 40 KB is stored', async () => {
    const wide = { filler: 'x'.repeat(40_000) };
    fs.mkdirSync(BACKUPS(), { recursive: true });
    put(ROOT_CONFIG_PATH, { filler: 'before' });
    const client = browser(signed);
    const page = await openPage(adminJs, client as any, '/config');
    const isText = (el: Node) => el.type === 'textarea';
    await until(() => expect(page.all(isText)[0]?.props.value).toContain('before'));
    await page.type(isText, JSON.stringify(wide));
    await pressed(page, /Save Config/);
    await until(() => expect(client.answers).toContain('POST /api/config/update 200'));
    await flushAll();
    expect(readJson(ROOT_CONFIG_PATH)).toEqual(wide);
  });

  it('after a new sign-in of the same dev, one press of Save stores the plugin once', async () => {
    const { saves, client, page } = await openPlugin(await signIn(port, discord, DEV));
    client.signed = await signIn(port, discord, DEV);
    client.answers.length = 0;
    await pressed(page, /^Save$/);
    await until(() => expect(page.toasts.at(-1)?.type).toBe('success'));
    expect(client.answers.slice(0, 3)).toEqual(['POST /api/plugins/save 403', 'GET /api/site 200', 'POST /api/plugins/save 200']);
    expect(saves.map(s => s.plugin.name)).toEqual(['After']);
  });
});

describe('what the built admin.js asks for', () => {
  // The Dockerfile writes this file beside index.html; the source tree has none.
  const OF_THE_IMAGE = '/build-info.js';

  it('is served by the dev table and has a route on the real dev app, panels included', async () => {
    const { routes, unread } = requestsOf(await builtAdminJs());
    expect(unread).toEqual([]);
    expect(routes.filter(route => route.includes('/api/panels/'))).toHaveLength(8);
    const table = accessTableFor('dev', PUBLIC_DIR, BUILT_DIR);
    const mounted = new Set(routesOf(app).map(r => `${r.method} ${r.path}`));
    const files: string[] = [];
    const missing: string[] = [];
    const called = new Set<string>();
    for (const route of routes) {
      const [method, address] = route.split(' ');
      if (address === OF_THE_IMAGE) continue;
      // The page cancels a job by its kind: these are the two rows behind the one address.
      const urls = route === 'DELETE /api/appstore/modules/:x/:x' ? ['install', 'uninstall'].map(kind => `/api/appstore/modules/x/${kind}`) : [address.replace(/:x/g, 'x')];
      for (const url of urls) {
        const row = table.find(method, url);
        if (row?.served === 'file') files.push(url);
        else if (!row || !mounted.has(`${row.method} ${row.path}`)) missing.push(`${method} ${url}: ${row ? 'no route' : 'no row'}`);
        else called.add(`${row.method} ${row.path}`);
      }
    }
    expect(missing).toEqual([]);
    expect(table.rows.filter(row => row.who === 'dev' && row.path !== '/ws').map(row => `${row.method} ${row.path}`).filter(row => !called.has(row))).toEqual([]);
    expect(files).toEqual(['/utils/emojiShortcodes.json']);
    expect((await send(port, { url: files[0] })).status).toBe(200);
  });

  it('a change sent past the page\'s own api functions is read too, or named as unread', () => {
    const script = 'async function screen(repo, how) {\n  await sendChange(`/api/appstore/repos/${repo.id}`, { method: \'DELETE\' });\n  await sendChange(\'/api/setup/credentials\', how);\n}';
    expect(requestsOf(script)).toEqual({ routes: ['DELETE /api/appstore/repos/:x'], unread: ["sendChange('/api/setup/credentials', how)"] });
  });

  it("build-info.js has a row once the image's build wrote it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's5-join-'));
    try {
      fs.writeFileSync(path.join(dir, OF_THE_IMAGE), '');
      expect(accessTableFor('dev', dir, BUILT_DIR).find('GET', OF_THE_IMAGE)).toMatchObject({ who: 'gate', served: 'file' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
