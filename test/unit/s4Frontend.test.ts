import path from 'path';
import { describe, expect, it } from 'vitest';
import { mount, settle, type El } from '../helpers/jsxRig';

// S4 (webui-rework PLAN.md section 1, "My servers"): the member page lists every server the member shares with the
// bot, with their role there; only an admin's or the owner's card opens the server's control panel.
const PUBLIC = path.resolve(__dirname, '../../src/webui/public');

function selector(guilds: any[]) {
  const picked: any[] = [];
  const guildApi = { getGuilds: async () => ({ success: true, guilds }), logout: async () => ({ success: true }) };
  const window = { location: { pathname: '/guild', search: '', reload: () => undefined } };
  const m = mount(path.join(PUBLIC, 'assets/components/guild/GuildSelector.jsx'), 'GuildSelector', { user: { id: '1', username: 'u' }, onGuildSelected: (g: any) => picked.push(g.id), onLogout: () => undefined }, { guildApi, window });
  return { m, picked };
}
const cards = (m: ReturnType<typeof mount>) => m.all((el: El) => typeof el.props.className === 'string' && el.props.className.split(' ').includes('guild-card'));

describe('the server list shows each role', () => {
  it('each card names the role; the owner and admin cards open, the member card does not and says why', async () => {
    const { m, picked } = selector([
      { id: '100000000000000001', name: 'A', icon: null, role: 'owner' },
      { id: '100000000000000002', name: 'B', icon: null, role: 'admin' },
      { id: '100000000000000003', name: 'C', icon: null, role: 'member' },
    ]);
    await settle();
    const [a, b, c] = cards(m);
    expect([m.text(a), m.text(b), m.text(c)].map(t => /Owner|Admin|Member/.exec(t)?.[0])).toEqual(['Owner', 'Admin', 'Member']);
    a.props.onClick?.();
    b.props.onClick?.();
    c.props.onClick?.();
    expect(picked).toEqual(['100000000000000001', '100000000000000002']);
    expect(m.text(c)).toMatch(/admins and its owner/);
  });

  it('a deep link to a server where the member has no admin role does not open it', async () => {
    const picked: any[] = [];
    const guildApi = { getGuilds: async () => ({ success: true, guilds: [{ id: '100000000000000003', name: 'C', icon: null, role: 'member' }] }), logout: async () => ({ success: true }) };
    const window = { location: { pathname: '/guild/100000000000000003', search: '', reload: () => undefined } };
    mount(path.join(PUBLIC, 'assets/components/guild/GuildSelector.jsx'), 'GuildSelector', { user: { id: '1', username: 'u' }, onGuildSelected: (g: any) => picked.push(g.id), onLogout: () => undefined }, { guildApi, window });
    await settle();
    expect(picked).toEqual([]);
  });

  it('the empty list says no server is shared with the bot, without the administrator wording', async () => {
    const { m } = selector([]);
    await settle();
    const text = m.text(m.tree!);
    expect(text).toMatch(/None of your servers has this bot/);
    expect(text).not.toMatch(/administrator access/);
  });
});
