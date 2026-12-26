import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PermissionFlagsBits, PermissionsBitField } from 'discord.js';

const devs = vi.hoisted(() => ({ list: [] as string[] }));

vi.mock('../../src/bot/internalSetup/utils/configManager', async orig => ({
  ...(await orig<any>()),
  getConfigProperty: (key: string) => (key === 'DEVS' ? devs.list : undefined),
}));

// S4 (webui-rework PLAN.md section 1, "Open a server's panels"): on the member site a panel opens for the server's
// admins, plus each panel's own permissions and roles as in Discord; system panels never; the raw JSON panels for
// devs only, in Discord and on the owner page. Closes D6 (allowedRoles never checked, requiredPermissions not checked
// on the web).
import { checkPanelPermissions } from '../../src/bot/internalSetup/utils/panel/panelPermissions';
import { PanelWebUIAdapter } from '../../src/bot/internalSetup/utils/panel/panelWebUIAdapter';
import { getAdminPanelList } from '../../src/bot/internalSetup/utils/panel/adminPanelUI';
import { readSourceText } from '../helpers/sourceText';

const DEV = '111111111111111111';
const ADMIN = '222222222222222222';
const MEMBER = '333333333333333333';
const STRANGER = '444444444444444444';
const GUILD = '555555555555555555';
const ROLE = '666666666666666666';

function member(perms: bigint[], roles: string[] = []) {
  return { permissions: new PermissionsBitField(perms), roles: { cache: new Map(roles.map(r => [r, { id: r }])) } };
}

function world(members: Record<string, any>, opts: { guildMissing?: boolean; fetchFails?: boolean } = {}) {
  const ran: string[] = [];
  const panel = (id: string, extra: Record<string, unknown>) => ({
    id,
    name: id,
    panelScope: 'guild',
    ...extra,
    callback: async () => { ran.push(`${id}:open`); return { content: id }; },
    handleButton: async () => { ran.push(`${id}:button`); return { content: id }; },
    handleDropdown: async () => { ran.push(`${id}:dropdown`); return { content: id }; },
    handleModal: async () => { ran.push(`${id}:modal`); return { content: id }; },
  });
  const panels = new Map<string, any>([
    ['plain', panel('plain', {})],
    ['sys', panel('sys', { panelScope: 'system' })],
    ['raw', panel('raw', { devOnly: true })],
    ['perm', panel('perm', { requiredPermissions: [PermissionFlagsBits.ManageGuild] })],
    ['roles', panel('roles', { allowedRoles: [ROLE] })],
  ]);
  const guild = {
    id: GUILD,
    members: {
      fetch: vi.fn(async (id: string) => {
        if (opts.fetchFails) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        if (members[id]) return members[id];
        throw Object.assign(new Error('Unknown Member'), { code: 10007 });
      }),
    },
  };
  const client: any = { guilds: { cache: new Map(opts.guildMissing ? [] : [[GUILD, guild]]) }, buttonHandlers: new Map(), users: { cache: new Map() } };
  return { adapter: new PanelWebUIAdapter(client, panels, {} as any), ran, guild };
}

const admins = () => ({
  [DEV]: member([PermissionFlagsBits.Administrator]),
  [ADMIN]: member([PermissionFlagsBits.Administrator]),
  [MEMBER]: member([PermissionFlagsBits.ManageGuild], [ROLE]),
});

async function allFour(adapter: PanelWebUIAdapter, panelId: string, userId: string, guildId: string | null = GUILD) {
  return [
    await adapter.executePanelForWebUI(panelId, userId, guildId),
    await adapter.handleWebUIButton(panelId, `panel_${panelId}_btn_x`, userId, guildId),
    await adapter.handleWebUIDropdown(panelId, ['a'], userId, guildId, 'x'),
    await adapter.handleWebUIModal(panelId, 'm', { f: 'v' }, userId, guildId),
  ];
}

beforeEach(() => {
  devs.list = [DEV];
});

describe('the member site refuses what Discord or the plan refuses, at open and at each action', () => {
  it('a system panel is refused to a DEVS user too (the System Panels entry moved to the owner page)', async () => {
    const { adapter, ran } = world(admins());
    const answers = await allFour(adapter, 'sys', DEV);
    expect(answers.map(a => a.success)).toEqual([false, false, false, false]);
    expect(answers[0].error).toMatch(/every server/);
    expect(ran).toEqual([]);
  });

  it("the system refusal says where a developer opens it: Discord's main server or smdb", async () => {
    const { adapter } = world(admins());
    const [answer] = await allFour(adapter, 'sys', DEV);
    expect(answer.error).toMatch(/main server in Discord, on their own site/);
    expect(answer.error).toMatch(/with smdb on the bot's machine/);
    expect(answer.error).not.toMatch(/owner page/);
  });

  it('a dev-only (raw JSON) panel is refused to a DEVS user who is an admin there', async () => {
    const { adapter, ran } = world(admins());
    const answers = await allFour(adapter, 'raw', DEV);
    expect(answers.map(a => a.success)).toEqual([false, false, false, false]);
    expect(answers[0].error).toMatch(/developers/);
    expect(ran).toEqual([]);
  });

  it("a member without Administrator, as the bot's own connection reads it, is refused a plain panel", async () => {
    const { adapter, ran } = world({ [MEMBER]: member([PermissionFlagsBits.ManageGuild]) });
    const answers = await allFour(adapter, 'plain', MEMBER);
    expect(answers.map(a => a.success)).toEqual([false, false, false, false]);
    expect(answers[0].error).toMatch(/administrators/);
    expect(ran).toEqual([]);
  });

  it("a member without a panel's required permission is refused, and the answer names it", async () => {
    const { adapter, ran } = world({ [STRANGER]: member([]) });
    const answers = await allFour(adapter, 'perm', STRANGER);
    expect(answers.map(a => a.success)).toEqual([false, false, false, false]);
    expect(answers[0].error).toMatch(/ManageGuild/);
    expect(ran).toEqual([]);
  });

  it("an admin without one of a panel's allowed roles is refused; with the role it opens and runs", async () => {
    const without = world({ [ADMIN]: member([PermissionFlagsBits.Administrator]) });
    const refused = await allFour(without.adapter, 'roles', ADMIN);
    expect(refused.map(a => a.success)).toEqual([false, false, false, false]);
    expect(refused[0].error).toMatch(/roles/);
    expect(without.ran).toEqual([]);
    const withRole = world({ [ADMIN]: member([PermissionFlagsBits.Administrator], [ROLE]) });
    const passed = await allFour(withRole.adapter, 'roles', ADMIN);
    expect(passed.map(a => a.success)).toEqual([true, true, true, true]);
    expect(withRole.ran).toEqual(['roles:open', 'roles:button', 'roles:dropdown', 'roles:modal']);
  });

  it('someone who is not in the server is refused, and runs nothing', async () => {
    const { adapter, ran } = world(admins());
    const answers = await allFour(adapter, 'plain', STRANGER);
    expect(answers.map(a => a.success)).toEqual([false, false, false, false]);
    expect(answers[0].error).toMatch(/not a member/);
    expect(ran).toEqual([]);
  });

  it("when the bot cannot read the member, the answer says can't confirm and nothing runs", async () => {
    for (const opts of [{ guildMissing: true }, { fetchFails: true }]) {
      const { adapter, ran } = world(admins(), opts);
      const answers = await allFour(adapter, 'plain', ADMIN);
      expect(answers.map(a => a.success)).toEqual([false, false, false, false]);
      expect(answers[0].error).toMatch(/Can't confirm/);
      expect(ran).toEqual([]);
    }
  });

  it('a member site action with no server is refused and runs nothing', async () => {
    const { adapter, ran } = world(admins());
    const answers = await allFour(adapter, 'plain', ADMIN, null);
    expect(answers.map(a => a.success)).toEqual([false, false, false, false]);
    expect(ran).toEqual([]);
  });

  it('an admin opens a plain panel and runs each action; a member with the permission and the role still needs Administrator', async () => {
    const { adapter, ran } = world(admins());
    expect((await allFour(adapter, 'plain', ADMIN)).map(a => a.success)).toEqual([true, true, true, true]);
    expect((await allFour(adapter, 'perm', ADMIN)).map(a => a.success)).toEqual([true, true, true, true]);
    expect((await allFour(adapter, 'roles', MEMBER)).map(a => a.success)).toEqual([false, false, false, false]);
    expect(ran).toEqual(['plain:open', 'plain:button', 'plain:dropdown', 'plain:modal', 'perm:open', 'perm:button', 'perm:dropdown', 'perm:modal']);
  });

  it("the owner page's web-ui-owner keeps its pass for every panel and reads no member", async () => {
    const { adapter, ran, guild } = world({});
    for (const id of ['sys', 'raw', 'perm', 'roles', 'plain']) {
      expect((await adapter.executePanelForWebUI(id, 'web-ui-owner', id === 'sys' ? null : GUILD)).success, id).toBe(true);
    }
    expect(ran).toEqual(['sys:open', 'raw:open', 'perm:open', 'roles:open', 'plain:open']);
    expect(guild.members.fetch).not.toHaveBeenCalled();
  });
});

describe('the Discord check reads allowedRoles (D6)', () => {
  const panel = { id: 'roles', allowedRoles: [ROLE] } as any;
  const ctx = (roles: any) => ({
    accessMethod: 'guild_panel', userId: ADMIN, guildId: GUILD,
    interaction: { guild: { id: GUILD }, member: { roles }, memberPermissions: new PermissionsBitField([PermissionFlagsBits.Administrator]) },
  } as any);

  it('a member without the role is refused', () => {
    expect(checkPanelPermissions(panel, ctx({ cache: new Map() }))).toBe(false);
    expect(checkPanelPermissions(panel, ctx([]))).toBe(false);
  });

  it('a member with the role passes, from a cached member or an interaction member', () => {
    expect(checkPanelPermissions(panel, ctx({ cache: new Map([[ROLE, { id: ROLE }]]) }))).toBe(true);
    expect(checkPanelPermissions(panel, ctx([ROLE]))).toBe(true);
  });
});

describe("a server's raw JSON panels are for devs only (PLAN.md ruling 11)", () => {
  it('config_editor_guild and data_browser_guild are dev-only, so Discord refuses them to an admin outside DEVS', async () => {
    const editor = (await import('../../src/bot/internalSetup/panels/configEditorGuildPanel')).default as any;
    const browser = (await import('../../src/bot/internalSetup/panels/dataBrowserGuildPanel')).default as any;
    for (const p of [editor, browser]) {
      expect(p.devOnly, p.id).toBe(true);
      const interaction = { guild: { id: GUILD }, member: { roles: [] }, memberPermissions: new PermissionsBitField([PermissionFlagsBits.Administrator]) };
      expect(checkPanelPermissions(p, { accessMethod: 'guild_panel', userId: ADMIN, guildId: GUILD, interaction } as any), p.id).toBe(false);
      expect(checkPanelPermissions(p, { accessMethod: 'guild_panel', userId: DEV, guildId: GUILD, interaction } as any), p.id).toBe(true);
    }
  });

  it("Discord's /guild-panel list shows a dev-only panel to DEVS only", () => {
    const panels = new Map<string, any>([
      ['raw', { id: 'raw', name: 'raw', description: '', showInAdminPanel: true, devOnly: true }],
      ['plain', { id: 'plain', name: 'plain', description: '', showInAdminPanel: true }],
    ]);
    const ids = (viewer: string) => getAdminPanelList(panels, { defaultCategory: 'General' } as any, GUILD, 'guild', viewer).map(p => p.id);
    expect(ids(ADMIN)).toEqual(['plain']);
    expect(ids(DEV)).toEqual(['plain', 'raw']);
  });

  it('every Discord call that draws the panel list names the member who views it', () => {
    const files = ['commands/guildPanel.ts', 'commands/systemPanel.ts', 'utils/panel/adminPanelHandlers.ts', 'utils/panel/categoryWarning.ts'];
    let calls = 0;
    for (const file of files) {
      const src = readSourceText(__dirname, `../../src/bot/internalSetup/${file}`);
      for (const m of src.matchAll(/generateAdminPanel\(([^()]*)\)/g)) {
        if (/:\s*number/.test(m[1])) continue;
        calls += 1;
        const args = m[1].split(',');
        expect([5, 6], `${file}: ${m[0]}`).toContain(args.length);
        expect(args[4], `${file}: ${m[0]}`).toMatch(/user\.id|viewerId/);
      }
    }
    expect(calls).toBeGreaterThanOrEqual(9);
  });

  it('the panel list marks a dev-only panel, so the member list can leave it out', () => {
    const panels = new Map<string, any>([
      ['raw', { id: 'raw', name: 'raw', description: '', showInAdminPanel: true, devOnly: true }],
      ['plain', { id: 'plain', name: 'plain', description: '', showInAdminPanel: true }],
    ]);
    const list = getAdminPanelList(panels, { defaultCategory: 'General' } as any, GUILD);
    expect(list.find(p => p.id === 'raw')).toMatchObject({ devOnly: true });
    expect(list.find(p => p.id === 'plain')).not.toHaveProperty('devOnly');
  });
});
