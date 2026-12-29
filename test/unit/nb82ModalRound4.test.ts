import crypto from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import { fileURLToPath } from 'url';
import passport from 'passport';
import { ChannelType, ModalBuilder, TextInputBuilder, TextInputStyle, LabelBuilder, type Client } from 'discord.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setBackendKind } from '../helpers/backendKind';
import { testSocketPath } from '../helpers/testSocket';
import { mount, settle } from '../helpers/jsxRig';

// NB82 round 4: a console submit whose field types the server cannot know reads as at e80e7fb; the member page's pop-up
// submit takes 16 KiB through the access check; both apps answer an oversized submit with 413; a text box shows what
// is sent; a pop-up opened through a registered button handler is remembered.

const sess = vi.hoisted(() => ({ store: null as any, secret: 'test-only-nb82-r4-secret' }));
const discord = vi.hoisted(() => ({ byToken: {} as Record<string, unknown> }));
const store = vi.hoisted(() => ({ values: {} as Record<string, unknown>, saved: [] as Array<Record<string, unknown>> }));

vi.mock('axios', () => {
  const get = async (_url: string, opts: any) => {
    const token = String(opts?.headers?.Authorization ?? '').replace(/^Bearer /, '');
    return { data: discord.byToken[token] ?? [] };
  };
  const post = async () => { throw new Error('no token refresh in this test'); };
  const api: any = { get, post, put: post, delete: post, request: post, isAxiosError: () => false, defaults: { headers: {} }, interceptors: { request: { use: () => 0 }, response: { use: () => 0 } } };
  api.create = () => api;
  return { default: api, ...api };
});
vi.mock('../../src/webui/auth/sessionManager', async orig => {
  const session = (await import('express-session')).default;
  sess.store = new session.MemoryStore();
  return {
    ...(await orig<any>()),
    getSessionMiddleware: async () => ({ store: sess.store, secret: sess.secret, resave: false, saveUninitialized: false, name: 'smdb.sid', cookie: { httpOnly: true, sameSite: 'lax' } }),
  };
});
vi.mock('../../src/webui/auth/oauthConfig', async orig => ({
  ...(await orig<any>()),
  isGuildWebUIEnabled: () => true,
  isOAuthConfigured: () => true,
  configureOAuth: () => undefined,
}));
vi.mock('../../src/bot/internalSetup/utils/settings/settingsStorage', async importOriginal => {
  const real = await importOriginal<typeof import('../../src/bot/internalSetup/utils/settings/settingsStorage')>();
  return {
    ...real,
    loadModuleSettings: () => ({ values: store.values, sources: {}, schema: {} }),
    getMergedHardLimits: () => ({}),
    saveModuleSettings: (_module: string, values: Record<string, unknown>) => { store.saved.push(values); return true; },
  };
});

import { PanelWebUIAdapter } from '../../src/bot/internalSetup/utils/panel/panelWebUIAdapter';
import { buildRoleEditModal, buildUploadModal } from '../../src/bot/internalSetup/utils/settings/settingsBuilder';
import { handleSettingsModal, type SettingsPanelState } from '../../src/bot/internalSetup/utils/settings/settingsHandlers';
import { serializeModal } from '../../src/bot/internalSetup/utils/panelSerializer';
import { PANEL_SUBMIT_TOO_LARGE } from '../../src/webui/middleware/accessTable';
import { createNetworkApp, createSocketApp } from '../../src/webui/server';
import { MigrationService } from '../../src/bot/internalSetup/utils/dataMigration';

const RENDERER = fileURLToPath(new URL('../../src/webui/public/assets/components/panels/PanelRenderer.jsx', import.meta.url));
const GUILD = '123456789012345678';
const ROLE = '700000000000000007';
const ROLE2 = '800000000000000008';
const CHANNEL = '300000000000000003';

beforeAll(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterAll(() => vi.restoreAllMocks());

/** The fields e80e7fb's createWebUIContext gave a web submit (panelWebUIAdapter.ts there), copied as it was. */
function e80e7fbFields(modalFields: Record<string, any>) {
  return {
    getTextInputValue: (customId: string) => modalFields[customId] || '',
    getField: (customId: string) => {
      const value = modalFields[customId];
      if (!value) return null;
      return { customId, type: 6, values: Array.isArray(value) ? value : [value], value };
    },
    getStringSelectValues: (customId: string) => {
      const value = modalFields[customId];
      return value ? [value] : [];
    },
    getUploadedFiles: (customId: string) => {
      const fileContent = modalFields[`_file_${customId}`];
      const fileName = modalFields[`_filename_${customId}`];
      if (!fileContent) return null;
      const mockAttachment = {
        name: fileName || 'upload.json',
        url: `data:application/json;base64,${Buffer.from(fileContent).toString('base64')}`,
        content: fileContent,
      };
      const filesMap = new Map([[customId, mockAttachment]]);
      return { size: 1, first: () => mockAttachment, get: (key: string) => filesMap.get(key), has: (key: string) => filesMap.has(key) };
    },
  };
}

const guild = {
  id: GUILD, ownerId: '1',
  channels: { cache: new Map([[CHANNEL, { id: CHANNEL, type: ChannelType.GuildText, name: 'three' }]]) },
  roles: { cache: new Map() },
  members: { cache: new Map(), fetch: async () => { throw new Error('no member'); } },
};
const buttonHandlers = new Map<string, unknown>();
const client = {
  guilds: { cache: new Map([[GUILD, guild]]), fetch: async () => guild },
  users: { cache: new Map(), fetch: async () => { throw new Error('unknown user'); } },
  buttonHandlers,
} as unknown as Client;

const SCHEMA = {
  name: 'm',
  settings: {
    role: { type: 'role', label: 'Role' },
    chan: { type: 'channel', label: 'Chan' },
    name: { type: 'string', label: 'Name' },
    roles: { type: 'multiRole', label: 'Roles' },
  },
} as any;

function settingsWorld() {
  const state: SettingsPanelState = { currentSection: '', currentPage: 0, pendingChanges: {} as never };
  let ran = 0;
  let fields: any;
  const panel = {
    id: 'p', name: 'p', _moduleName: 'm', callback: async () => ({ content: 'v' }),
    handleButton: async () => null,
    handleModal: async (ctx: any, modalId: string) => {
      ran += 1;
      fields = ctx.interaction.fields;
      return handleSettingsModal({
        context: ctx, moduleName: 'm', category: 'c', schema: SCHEMA, panelId: 'p',
        getState: () => state, setState: () => {}, render: () => ({ content: 'view' }) as any,
      } as any, modalId);
    },
  };
  const adapter = new PanelWebUIAdapter(client, new Map([['p', panel]]) as never, {} as never);
  return { adapter, state, ran: () => ran, fields: () => fields };
}

describe('1: an untyped console submit with no pop-up opened reads as at e80e7fb', () => {
  beforeEach(() => { store.values = {}; });

  it.each([
    ['one role id', 'role_role_m_c', { value: ROLE }, { role: ROLE }],
    ['one channel id', 'channel_chan_m_c', { value: CHANNEL }, { chan: CHANNEL }],
    ['a text value', 'edit_name_m_c', { value: 'Hello' }, { name: 'Hello' }],
    ['an array', 'multirole_roles_m_c', { value: [ROLE, ROLE2] }, { roles: [ROLE, ROLE2] }],
  ])('%s is queued by the settings handler as e80e7fb queued it', async (_name, modalId, record, queued) => {
    const { adapter, state, fields } = settingsWorld();
    const answer = await adapter.handleWebUIModal('p', modalId, record, 'web-ui-owner', GUILD);
    expect(answer.success).toBe(true);
    expect(state.pendingChanges).toEqual(queued);
    const before = e80e7fbFields(record);
    for (const id of ['value', 'absent']) {
      expect(fields().getTextInputValue(id)).toEqual(before.getTextInputValue(id));
      expect(fields().getField(id)).toEqual(before.getField(id));
      // e80e7fb put a list inside another list, which no menu can hold
      expect(fields().getStringSelectValues(id)).toEqual(before.getStringSelectValues(id).flat());
    }
  });

  it('a null reads as a field left out', async () => {
    const { adapter, fields } = settingsWorld();
    await adapter.handleWebUIModal('p', 'role_role_m_c', { value: null }, 'web-ui-owner', GUILD);
    expect(fields().getField('value')).toBeNull();
    expect(fields().getTextInputValue('value')).toBe('');
    expect(fields().getStringSelectValues('value')).toEqual([]);
  });

  it('an untyped file reads as at e80e7fb, and a typed field beside it as from Discord', async () => {
    const { adapter, fields } = settingsWorld();
    const record = { _file_doc: '{"a":1}', _filename_doc: 'a.json', note: 'hi', _type_note: 4 };
    await adapter.handleWebUIModal('p', 'upload_m_c', record, 'web-ui-owner', GUILD);
    const file = fields().getUploadedFiles('doc');
    const before = e80e7fbFields(record).getUploadedFiles('doc')!;
    expect(file.first()).toEqual(before.first());
    expect(file.size).toBe(1);
    expect(fields().getTextInputValue('note')).toBe('hi');
    expect(fields().getField('note')).toMatchObject({ type: 4, customId: 'note', value: 'hi' });
  });
});

describe('5: a pop-up opened through a registered button handler is remembered', () => {
  afterAll(() => buttonHandlers.clear());

  async function pressRole() {
    store.values = {};
    buttonHandlers.set('ra_add', {
      _moduleName: 'm',
      handler: async (_client: unknown, interaction: any) => {
        await interaction.showModal(buildRoleEditModal('p', 'role', 'm', 'c', SCHEMA.settings.role, null));
      },
    });
    const world = settingsWorld();
    world.state.openings = new Map([['role_role_m_c', { key: 'role', value: null, basis: { saved: undefined, limit: {} } }]]);
    const opened = await world.adapter.handleWebUIButton('p', 'ra_add', 'web-ui-owner', GUILD);
    expect(opened.success).toBe(true);
    expect((opened.data as any).modal.customId).toContain('modal_role_role');
    return world;
  }

  it("a typed web submit is checked against the pop-up: an extra key or a wrong type is refused, its own field is queued", async () => {
    const { adapter, state, ran } = await pressRole();
    const extra = await adapter.handleWebUIModal('p', 'role_role_m_c', { value: ROLE, _type_value: 6, other: 'x', _type_other: 4 }, 'web-ui-owner', GUILD);
    expect(extra.success).toBe(false);
    expect(extra.error).toContain('Nothing was changed');
    const wrong = await adapter.handleWebUIModal('p', 'role_role_m_c', { value: ROLE, _type_value: 4 }, 'web-ui-owner', GUILD);
    expect(wrong.success).toBe(false);
    expect(wrong.error).toContain('Nothing was changed');
    expect(ran()).toBe(0);
    expect((await adapter.handleWebUIModal('p', 'role_role_m_c', { value: ROLE, _type_value: 6 }, 'web-ui-owner', GUILD)).success).toBe(true);
    expect(state.pendingChanges).toEqual({ role: ROLE });
  });

  it('an untyped console submit after the press reads as at e80e7fb, an extra key accepted', async () => {
    const { adapter, state, ran } = await pressRole();
    const answer = await adapter.handleWebUIModal('p', 'role_role_m_c', { value: ROLE, other: 'x' }, 'web-ui-owner', GUILD);
    expect(answer.success).toBe(true);
    expect(ran()).toBe(1);
    expect(state.pendingChanges).toEqual({ role: ROLE });
  });
});

describe('6: an untyped console upload after a press reads its file as raw text, as at e80e7fb', () => {
  afterAll(() => buttonHandlers.clear());

  it('the settings handler applies the uploaded JSON', async () => {
    store.values = {};
    store.saved = [];
    buttonHandlers.set('up_open', {
      _moduleName: 'm',
      handler: async (_client: unknown, interaction: any) => {
        await interaction.showModal(buildUploadModal('p', 'm', 'c', 'm'));
      },
    });
    const { adapter, ran } = settingsWorld();
    const opened = await adapter.handleWebUIButton('p', 'up_open', 'web-ui-owner', GUILD);
    expect(opened.success).toBe(true);
    expect((opened.data as any).modal.customId).toContain('modal_upload_m_c');
    const answer = await adapter.handleWebUIModal('p', 'upload_m_c', { _file_json_file: '{"name":"Hello"}', _filename_json_file: 's.json' }, 'web-ui-owner', GUILD);
    expect(answer.success).toBe(true);
    expect(ran()).toBe(1);
    expect(store.saved).toEqual([{ name: 'Hello' }]);
  });
});

describe('4: a text box shows exactly what the submit sends', () => {
  it.each([[TextInputStyle.Short, 'input'], [TextInputStyle.Paragraph, 'textarea']] as const)(
    'emptying a box with a starting text shows it empty and sends empty (style %s)', async (style, tag) => {
      const modal = new ModalBuilder().setCustomId('panel_p_modal_t').setTitle('t').addLabelComponents(
        new LabelBuilder().setLabel('Note').setTextInputComponent(
          new TextInputBuilder().setCustomId('note').setStyle(style).setValue('original').setRequired(false).setMaxLength(50)));
      const submits: Array<Record<string, unknown>> = [];
      const view = mount(RENDERER, 'ModalRenderer', {
        modal: serializeModal(modal), executing: false, guildId: null, onCancel: () => {},
        onSubmit: (_id: string, values: Record<string, unknown>) => submits.push(values),
      }, { JsonEditor: () => ({ type: 'json', props: {}, children: [] }), parseMarkdown: (text: string) => text });
      await settle();
      const box = () => view.all(el => el.type === tag)[0];
      expect(box().props.value).toBe('original');
      box().props.onChange({ target: { value: '' } });
      await settle();
      expect(box().props.value).toBe('');
      expect(view.text(view.tree!)).toContain('0 / 50');
      view.tree!.props.onSubmit({ preventDefault() {} });
      await settle();
      expect(submits).toEqual([{ note: '', _type_note: 4 }]);
    });
});

describe('2 and 3: the pop-up submit routes take 16 KiB and answer 413 over it', () => {
  const G = '700000000000000011';
  const sent: Array<{ type: string; data: any }> = [];
  const manager: any = {
    postAccessLog: () => undefined,
    getStatus: () => ({ running: true }),
    migrationRunning: () => null,
    isRunning: () => true,
    writerRoute: () => ({ route: 'child' }),
    getBotGuilds: async () => ({ success: true, guilds: [{ id: G, name: 'nG', icon: null, ownerId: '1' }] }),
    panelIpc: async (type: string, data: any) => {
      sent.push({ type, data });
      return { success: true, data: { content: 'view' } };
    },
    emitPanelUpdate: () => undefined,
    emitPanelLiveStatus: () => undefined,
  };
  const SOCK = testSocketPath('nb82r4');
  let network: http.Server;
  let socket: http.Server;
  let base = '';

  async function signIn(): Promise<string> {
    discord.byToken.r4 = [{ id: G, name: 'nG', icon: null, owner: false, permissions: '8' }];
    const user = { id: '800000000000000199', username: 'a', accessToken: 'r4', guilds: discord.byToken.r4 };
    const sid = crypto.randomBytes(12).toString('hex');
    await new Promise(resolve => sess.store.set(sid, { cookie: { originalMaxAge: 3_600_000, expires: new Date(Date.now() + 3_600_000), httpOnly: true, path: '/' }, passport: { user } }, resolve));
    const sig = crypto.createHmac('sha256', sess.secret).update(sid).digest('base64').replace(/=+$/, '');
    return `smdb.sid=${encodeURIComponent(`s:${sid}.${sig}`)}`;
  }
  const bodyOf = (bytes: number, extra: Record<string, unknown> = {}) => {
    const shell = JSON.stringify({ panelId: 'gld', modalId: 'm', guildId: G, ...extra, fields: { pad: '' } });
    return JSON.stringify({ panelId: 'gld', modalId: 'm', guildId: G, ...extra, fields: { pad: 'x'.repeat(bytes - Buffer.byteLength(shell)) } });
  };
  async function call(cookie: string, url: string, body: string) {
    const res = await fetch(`${base}${url}`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body, redirect: 'manual' });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: res.status, json };
  }
  const viaSocket = (url: string, body: string) => new Promise<{ status: number; json: any }>((resolve, reject) => {
    const req = http.request({ socketPath: SOCK, method: 'POST', path: url, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => { let json: any = null; try { json = JSON.parse(text); } catch { json = null; } resolve({ status: res.statusCode || 0, json }); });
    });
    req.on('error', reject);
    req.end(body);
  });

  beforeAll(async () => {
    setBackendKind('file');
    passport.serializeUser((u: any, done) => done(null, u));
    passport.deserializeUser((u: any, done) => done(null, u));
    network = http.createServer(await createNetworkApp(manager, new MigrationService(manager)));
    await new Promise<void>(done => network.listen(0, '127.0.0.1', () => done()));
    base = `http://127.0.0.1:${(network.address() as AddressInfo).port}`;
    socket = http.createServer(createSocketApp(manager, new MigrationService(manager)));
    await new Promise<void>((resolve, reject) => { socket.once('error', reject); socket.listen(SOCK, () => resolve()); });
  });
  afterAll(async () => {
    for (const server of [network, socket]) {
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
    }
  });
  beforeEach(() => { sent.length = 0; });

  it("a 12 KB submit on the server admins' page passes the access check and reaches the bot whole", async () => {
    const body = bodyOf(12 * 1024);
    expect(Buffer.byteLength(body)).toBe(12 * 1024);
    const out = await call(await signIn(), '/guild/api/panels/modal', body);
    expect(out.status).toBe(200);
    expect(out.json.success).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].data.fields).toEqual(JSON.parse(body).fields);
  });

  it('a 17 KB submit there is refused with 413 and says why, and nothing reaches the bot', async () => {
    const out = await call(await signIn(), '/guild/api/panels/modal', bodyOf(17 * 1024));
    expect(out.status).toBe(413);
    expect(out.json).toEqual({ success: false, error: PANEL_SUBMIT_TOO_LARGE });
    expect(PANEL_SUBMIT_TOO_LARGE).toContain('16 KB');
    expect(sent).toEqual([]);
  });

  it("another member route keeps its 10 KB limit", async () => {
    const out = await call(await signIn(), '/guild/api/panels/execute', bodyOf(12 * 1024));
    expect([out.status, out.json]).toEqual([413, { success: false, error: 'This request is larger than the 10 KB the bot takes, so nothing was changed.' }]);
    expect(sent).toEqual([]);
  });

  it('the socket app answers a 17 KB pop-up submit with the same 413', async () => {
    const out = await viaSocket('/api/panels/modal', bodyOf(17 * 1024));
    expect(out.status).toBe(413);
    expect(out.json).toEqual({ success: false, error: PANEL_SUBMIT_TOO_LARGE });
  });
});
