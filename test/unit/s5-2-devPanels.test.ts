import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import { PermissionFlagsBits, PermissionsBitField } from 'discord.js';

// S5-2 (webui-rework S5.md section 5, tests 13 and 14): a panel opened on the devs' site runs as the dev who is signed
// in there. The real routes, the real IPC handler and the real adapter, joined by a JSON copy as the IPC channel makes;
// `signedIn` stands for the session S5-1's app reads.
const devs = vi.hoisted(() => ({ list: [] as string[] }));
const pm = vi.hoisted(() => ({ manager: null as any }));

vi.mock('../../src/bot/internalSetup/utils/configManager', async orig => ({
  ...(await orig<any>()),
  getConfigProperty: (key: string) => (key === 'DEVS' ? devs.list : undefined),
}));
vi.mock('../../src/bot/internalSetup/utils/panelManager', async orig => ({ ...(await orig<any>()), getPanelManager: () => pm.manager }));
vi.mock('../../src/webui/auth/guildPermissionRefresher', () => ({ refreshUserGuilds: async (user: unknown) => user }));
vi.mock('../../src/webui/auth/oauthMiddleware', async orig => ({
  ...(await orig<any>()),
  requireOAuth: (_req: unknown, _res: unknown, next: () => void) => next(),
  saveRefreshedUser: async () => undefined,
}));

import { createPanelRoutes, NO_DEV_TEXT, type SignedInDev } from '../../src/webui/routes/panels';
import { createGuildPanelRoutes } from '../../src/webui/routes/guildPanels';
import { watcherFor } from '../../src/webui/routes/panelRequestRoute';
import { _resetPanelLiveWatch } from '../../src/webui/utils/panelLiveWatch';
import { _resetPanelHandler, answerPanelMessage } from '../../src/bot/internalSetup/utils/ipcPanelHandler';
import { MEMBER_PANEL_TEXTS } from '../../src/bot/internalSetup/utils/panel/panelPermissions';
import { PanelWebUIAdapter } from '../../src/bot/internalSetup/utils/panel/panelWebUIAdapter';
import { REQUEST_INSERT_SQL } from '../../src/bot/internalSetup/utils/dataBackends/guildRequestSql';
import { setBackendKind } from '../helpers/backendKind';
import { startApp } from '../helpers/configRig';
import { BOT_DOWN, GUILD as ROW_GUILD, nb7Rig, resetNb7 } from '../helpers/nb7Rig';

const DEV = '111111111111111111';
const OTHER = '222222222222222222';
const GUILD = '555555555555555555';
const PANELS = ['sys', 'global', 'raw', 'perm', 'roles', 'users', 'plain'];
const ACTIONS = ['execute', 'button', 'dropdown', 'modal'] as const;

let ran: Array<{ panel: string; action: string; userId: string; fromDevSite: unknown }> = [];
let sent: Array<{ type: string; data: any }> = [];
let app: { url: string; close: () => Promise<void> } | null = null;

function panelWorld(members: Record<string, any> = {}) {
  const panel = (id: string, extra: Record<string, unknown>) => {
    const note = (action: string) => async (ctx: any) => { ran.push({ panel: id, action, userId: ctx.userId, fromDevSite: ctx.fromDevSite }); return { content: id }; };
    return [id, { id, name: id, panelScope: 'guild', ...extra, callback: note('execute'), handleButton: note('button'), handleDropdown: note('dropdown'), handleModal: note('modal') }] as [string, any];
  };
  const panels = new Map<string, any>([
    panel('sys', { panelScope: 'system', devOnly: true }),
    panel('global', { panelScope: 'system' }),
    panel('raw', { devOnly: true }),
    panel('perm', { requiredPermissions: [PermissionFlagsBits.ManageGuild] }),
    panel('roles', { allowedRoles: ['666666666666666666'] }),
    panel('users', { allowedUsers: ['777777777777777777'] }),
    panel('plain', {}),
  ]);
  const fetch = vi.fn(async (id: string) => {
    if (members[id]) return members[id];
    throw Object.assign(new Error('Unknown Member'), { code: 10007 });
  });
  const client: any = { guilds: { cache: new Map([[GUILD, { id: GUILD, available: true, members: { fetch } }]]) }, channels: { cache: new Map() }, users: { cache: new Map() }, buttonHandlers: new Map() };
  const adapter = new PanelWebUIAdapter(client, panels, {} as any);
  pm.manager = {
    getClient: () => client,
    getPanel: (id: string) => panels.get(id),
    getWebUIPanelList: () => [...panels.values()].map(p => ({ id: p.id, scope: p.panelScope, devOnly: p.devOnly })),
    executePanelForWebUI: adapter.executePanelForWebUI.bind(adapter),
    handleWebUIButton: adapter.handleWebUIButton.bind(adapter),
    handleWebUIDropdown: adapter.handleWebUIDropdown.bind(adapter),
    handleWebUIModal: adapter.handleWebUIModal.bind(adapter),
  };
  return { fetch };
}

const bot = (over: Record<string, unknown> = {}): any => ({
  isRunning: () => true,
  writerRoute: () => ({ route: 'child' }),
  panelIpc: async (type: string, data: any) => {
    sent.push({ type, data });
    return answerPanelMessage(type, JSON.parse(JSON.stringify(data)), 'ipc');
  },
  emitPanelUpdate: () => undefined,
  emitPanelLiveStatus: () => undefined,
  ...over,
});

const signedIn = (id: string): SignedInDev => (res: Response) => { res.locals.dev = { id }; return res.locals.dev; };
const admin = { permissions: new PermissionsBitField([PermissionFlagsBits.Administrator]), roles: { cache: new Map() } };
const FIELDS = { buttonId: 'b', values: ['a'], dropdownId: 'd', modalId: 'm', fields: { f: 'v', fromDevSite: true } };

async function mount(route: any) {
  app = await startApp(a => {
    a.use((req: any, _res, next) => { req.user = { id: DEV, username: 'dev', guilds: [{ id: GUILD, permissions: '8', owner: true }] }; next(); });
    a.use('/p', route);
  });
}

async function call(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>) {
  const res = await fetch(`${app!.url}/p${path}`, {
    method, headers: body && { 'content-type': 'application/json' }, body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
}

/** One press of each kind; the rate limit counts per user, so its buckets start full. */
async function press(panelId: string, body: Record<string, unknown> = {}) {
  _resetPanelHandler();
  const out = [];
  for (const action of ACTIONS) out.push(await call('POST', `/${action}`, { panelId, guildId: GUILD, ...FIELDS, ...body }));
  return out;
}

beforeEach(() => {
  devs.list = [DEV];
  ran = [];
  sent = [];
  setBackendKind('file');
  panelWorld();
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(async () => {
  await app?.close();
  app = null;
  _resetPanelHandler();
  _resetPanelLiveWatch();
  resetNb7();
  setBackendKind(null);
  vi.restoreAllMocks();
});

describe("a press on the devs' site runs as the signed-in dev", () => {
  it.each([
    ['another user', OTHER],
    ['web-ui-owner', 'web-ui-owner'],
    ['text that is no id', 'abc'],
    ['no user', undefined],
  ])('a body that names %s: every action runs with the signed-in id', async (_name, userId) => {
    await mount(createPanelRoutes(bot(), signedIn(DEV)));
    expect((await press('plain', { userId })).map(a => a.status)).toEqual([200, 200, 200, 200]);
    expect(ran).toEqual(ACTIONS.map(action => ({ panel: 'plain', action, userId: DEV, fromDevSite: true })));
  });

  it('a user in DEVS opens and uses every panel, and no membership is read', async () => {
    const { fetch: read } = panelWorld();
    await mount(createPanelRoutes(bot(), signedIn(DEV)));
    for (const id of PANELS) {
      const guildId = id === 'sys' || id === 'global' ? null : GUILD;
      expect((await press(id, { guildId })).map(a => a.status), id).toEqual([200, 200, 200, 200]);
    }
    expect(ran).toHaveLength(PANELS.length * 4);
    expect(read).not.toHaveBeenCalled();
  });

  it('a signed-in user outside DEVS is refused every panel with the reason, also as an admin of the server', async () => {
    panelWorld({ [OTHER]: admin });
    await mount(createPanelRoutes(bot(), signedIn(OTHER)));
    for (const id of PANELS) {
      for (const answer of await press(id)) expect(answer, id).toEqual({ status: 500, body: { success: false, error: MEMBER_PANEL_TEXTS.notDev } });
    }
    expect(ran).toEqual([]);
  });

  it.each([
    ['nobody', undefined],
    ['an id that is no snowflake', { id: 'abc' }],
    ['the socket id', { id: 'web-ui-owner' }],
  ])('with %s signed in every route answers 401 and sends nothing, whoever the body names', async (_name, dev) => {
    setBackendKind('postgres');
    const b = bot();
    const watch = vi.spyOn(watcherFor(b), 'watch');
    await mount(createPanelRoutes(b, () => dev));
    expect(NO_DEV_TEXT).toBe('No dev is signed in on this request, so nothing was done.');
    const refused = { status: 401, body: { success: false, error: NO_DEV_TEXT, code: 'signin' } };
    expect(await press('plain', { userId: DEV })).toEqual([refused, refused, refused, refused]);
    expect(await call('POST', '/watch', { guildId: GUILD, panelId: 'plain', userId: DEV })).toEqual(refused);
    for (const path of ['/list', `/roles?guildId=${GUILD}`, `/channels?guildId=${GUILD}`]) expect(await call('GET', path), path).toEqual(refused);
    expect(sent).toEqual([]);
    expect(watch).not.toHaveBeenCalled();
  });

  it('a watch is registered for the signed-in dev, not for the user in the body', async () => {
    setBackendKind('postgres');
    const b = bot();
    const watch = vi.spyOn(watcherFor(b), 'watch').mockReturnValue({ live: true, reason: null } as any);
    await mount(createPanelRoutes(b, signedIn(DEV)));
    for (const userId of [OTHER, 'abc', undefined]) expect((await call('POST', '/watch', { guildId: GUILD, panelId: 'plain', userId, servedBy: 'BRAVO' })).status).toBe(200);
    expect(watch.mock.calls).toEqual([1, 2, 3].map(() => [GUILD, 'plain', DEV, 'BRAVO']));
  });
});

describe("nothing but the devs' site sets the mark", () => {
  it("on the socket a body with the mark opens no system panel for a dev's id, and web-ui-owner keeps every panel unmarked", async () => {
    await mount(createPanelRoutes(bot()));
    for (const answer of await press('sys', { userId: DEV, fromDevSite: true })) expect(answer.body).toEqual({ success: false, error: MEMBER_PANEL_TEXTS.system });
    expect(ran).toEqual([]);
    for (const id of PANELS) expect((await press(id, { userId: 'web-ui-owner', fromDevSite: true })).map(a => a.status), id).toEqual([200, 200, 200, 200]);
    expect(ran.every(r => r.userId === 'web-ui-owner' && r.fromDevSite === undefined)).toBe(true);
    for (const s of sent) expect(s.data).not.toHaveProperty('fromDevSite');
  });

  it("on the member page a dev who is the server's admin and sends the mark is refused system and dev-only panels, and opens a plain one unmarked", async () => {
    panelWorld({ [DEV]: admin });
    await mount(createGuildPanelRoutes(bot()));
    const texts = { sys: MEMBER_PANEL_TEXTS.system, global: MEMBER_PANEL_TEXTS.system, raw: MEMBER_PANEL_TEXTS.devOnly };
    for (const [id, error] of Object.entries(texts)) {
      for (const answer of await press(id, { fromDevSite: true })) expect(answer.body, id).toMatchObject({ success: false, error });
    }
    expect(ran).toEqual([]);
    expect((await press('plain', { fromDevSite: true })).map(a => a.status)).toEqual([200, 200, 200, 200]);
    expect(ran.map(r => r.fromDevSite)).toEqual([undefined, undefined, undefined, undefined]);
    for (const s of sent) expect(s.data).not.toHaveProperty('fromDevSite');
  });

  it("a message whose mark is not exactly true is a member's", async () => {
    for (const fromDevSite of ['true', 1, {}]) {
      expect(await answerPanelMessage('panel:execute', { panelId: 'sys', userId: DEV, fromDevSite }, 'ipc')).toEqual({ success: false, error: MEMBER_PANEL_TEXTS.system });
    }
    expect(ran).toEqual([]);
  });

  it('a request row is answered the same with and without the mark in its body', async () => {
    for (const id of PANELS) {
      const body = { panelId: id, userId: DEV, guildId: GUILD };
      const plain = await answerPanelMessage('panel:execute', body, 'request');
      _resetPanelHandler();
      expect(plain, id).toMatchObject({ success: false });
      expect(await answerPanelMessage('panel:execute', { ...body, fromDevSite: true }, 'request'), id).toEqual(plain);
    }
    expect(ran).toEqual([]);
  });

  it("a dev's press for a server another machine runs is written with the dev's id and no mark", async () => {
    const rig = nb7Rig();
    rig.script[rig.url] = sql => (sql === REQUEST_INSERT_SQL ? Object.assign(new Error('relation does not exist'), { code: '42P01' }) : undefined);
    await mount(createPanelRoutes(bot({ isRunning: () => false, writerRoute: () => BOT_DOWN }), signedIn(DEV)));
    await call('POST', '/execute', { panelId: 'plain', guildId: ROW_GUILD, userId: OTHER, fromDevSite: true });
    await call('GET', `/roles?guildId=${ROW_GUILD}`);
    await call('GET', `/list?guildId=${ROW_GUILD}`);
    const rows = rig.statements.filter(s => s.sql === REQUEST_INSERT_SQL).map(s => JSON.parse(s.values[6] as string));
    expect(rows).toEqual([
      { panelId: 'plain', userId: DEV, channelId: null, actor: { via: 'owner', userId: DEV }, guildId: ROW_GUILD },
      { actor: { via: 'owner', userId: DEV }, guildId: ROW_GUILD },
      { actor: { via: 'owner', userId: DEV }, guildId: ROW_GUILD },
    ]);
    expect(sent).toEqual([]);
  });
});
