import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ config: {} as Record<string, unknown> }));
vi.mock('../../src/bot/internalSetup/utils/configManager', async orig => {
  const real = await orig<any>();
  return { ...real, getConfigProperty: (key: string) => (key in h.config ? h.config[key] : real.getConfigProperty(key)) };
});

// S5-4 (webui-rework/S5.md test 28): the message about a sign-in to the devs' site, over the real country table and the
// real data layer. Each case loads the modules anew, as a started bot does.
import { DiscordAPIError, MessageFlags } from 'discord.js';
import { dataPath } from '../../src/utils/dataRoot';
import { BotManager } from '../../src/webui/botManager';
import { setBackendKind } from '../helpers/backendKind';
import { sharedRows } from '../helpers/sharedRows';

const MAYA = { id: '800000000000000001', name: 'maya' };
const EVE = { id: '800000000000000009', name: 'eve' };
const BRAZIL = '200.160.2.3';
const US = '8.8.8.8';
const PRIVATE = '10.0.0.1';
const CREDIT = '\n-# [IP Geolocation by DB-IP](https://db-ip.com)';
const LOUD = MessageFlags.SuppressEmbeds;
const SILENT = MessageFlags.SuppressEmbeds | MessageFlags.SuppressNotifications;
const FILE = dataPath('global', 'dev-site', 'countries.json');
const NOT_TAKEN_OUT = "can't confirm that the country of a sign-in whose message is not confirmed as posted was taken out of the dev's list again";
const TABLE = path.join(__dirname, '../../src/ipCountry/dbip-country-lite.mmdb');

type Sent = { content: string; flags: number; allowedMentions: unknown; components?: any[] };
let sent: Sent[];
let errors: string[];
let logs: string[];
let sendFails: Error | null;
/** Discord's refusal of a message; any other error of a send leaves open whether it was posted. */
const refusal = () => new DiscordAPIError({ code: 50013, message: 'Missing Permissions' }, 50013, 403, 'POST', 'https://discord.com/api/v10/x', {});
const LOST = "[AccessLog] can't confirm whether the access-log message was posted in channel ch1: other side closed";
const fetchChannel = vi.fn(async (_id: string, _options?: unknown) => ({
  isTextBased: () => true,
  send: async (message: Sent) => {
    if (sendFails) throw sendFails;
    sent.push(message);
  },
}));
const client = { channels: { fetch: fetchChannel }, on: () => undefined } as any;

async function boot() {
  vi.resetModules();
  const channel = await import('../../src/bot/internalSetup/utils/accessLogChannel');
  const dm = await import('../../src/bot/internalSetup/utils/dataManager');
  const signIn = (address: string, account = MAYA, refused: string | null = null) => channel.postDevSignIn(client, { account, refused, address });
  return { channel, dm, signIn, refuse: (address: string, account = EVE, refused = 'not-dev') => signIn(address, account, refused) };
}
const stored = () => JSON.parse(fs.readFileSync(FILE, 'utf8'));
const store = (countries: unknown) => {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, typeof countries === 'string' ? countries : JSON.stringify(countries));
};
const buttons = (message: Sent) => (message.components ?? []).flatMap(row => row.toJSON().components.map((b: any) => b.custom_id));
const tableReads = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.filter(([file]) => String(file).endsWith('.mmdb')).length;

beforeEach(() => {
  h.config = { 'security.accessLog.enabled': true, 'security.accessLog.channelId': 'ch1' };
  sent = [];
  errors = [];
  logs = [];
  sendFails = null;
  fetchChannel.mockClear();
  fs.rmSync(path.dirname(FILE), { recursive: true, force: true });
  vi.spyOn(console, 'log').mockImplementation((...args) => { logs.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'warn').mockImplementation((...args) => { logs.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args) => { errors.push(args.map(String).join(' ')); });
});
afterEach(() => { vi.restoreAllMocks(); });

describe('a sign-in', () => {
  it('from a new country notifies and has the stop button; from a known one it is silent and has none', async () => {
    const { signIn } = await boot();
    for (const address of [BRAZIL, BRAZIL, US, US, BRAZIL]) await signIn(address);
    expect(sent.map(m => [m.content, m.flags, buttons(m)])).toEqual([
      [`\`maya\` signed in to the devs' site from Brazil, for the first time on record.${CREDIT}`, LOUD, ['seclog:stop-webui']],
      [`\`maya\` signed in to the devs' site from Brazil.${CREDIT}`, SILENT, []],
      [`\`maya\` signed in to the devs' site from United States, for the first time on record.${CREDIT}`, LOUD, ['seclog:stop-webui']],
      [`\`maya\` signed in to the devs' site from United States.${CREDIT}`, SILENT, []],
      [`\`maya\` signed in to the devs' site from Brazil.${CREDIT}`, SILENT, []],
    ]);
    expect(fetchChannel).toHaveBeenCalledWith('ch1', expect.anything());
    expect(stored()).toEqual({ [MAYA.id]: ['BR', 'US'] });
  });

  it("another dev's countries do not count", async () => {
    const { signIn } = await boot();
    await signIn(BRAZIL);
    await signIn(BRAZIL, { id: '800000000000000002', name: 'bob' });
    expect(sent.map(m => m.flags)).toEqual([LOUD, LOUD]);
  });

  it('from an address the table does not hold always notifies, names no country and stores nothing', async () => {
    const { signIn } = await boot();
    for (const address of [PRIVATE, PRIVATE, '', '8.8.8.8:443']) await signIn(address);
    expect(sent.map(m => m.content)).toEqual(Array(4).fill("`maya` signed in to the devs' site from an unknown country."));
    expect(sent.map(m => [m.flags, buttons(m)])).toEqual(Array(4).fill([LOUD, ['seclog:stop-webui']]));
    expect(fs.existsSync(FILE)).toBe(false);
  });

  it('two at the same moment: one notifies as the first from there, the other is silent, and the country is stored once', async () => {
    const { signIn } = await boot();
    await Promise.all([signIn(BRAZIL), signIn(BRAZIL)]);
    expect(sent.map(m => m.flags).sort()).toEqual([LOUD, SILENT].sort());
    expect(stored()).toEqual({ [MAYA.id]: ['BR'] });
  });

  it('from a new country whose message Discord did not take: the next one from there notifies as the first on record', async () => {
    store({ [MAYA.id]: ['US'] });
    const { signIn, dm } = await boot();
    sendFails = refusal();
    await signIn(BRAZIL);
    await signIn(US);
    await dm.flushAll();
    expect(stored()).toEqual({ [MAYA.id]: ['US'] });
    sendFails = null;
    for (const address of [BRAZIL, BRAZIL, US]) await signIn(address);
    expect(sent.map(m => [m.content, m.flags, buttons(m)])).toEqual([
      [`\`maya\` signed in to the devs' site from Brazil, for the first time on record.${CREDIT}`, LOUD, ['seclog:stop-webui']],
      [`\`maya\` signed in to the devs' site from Brazil.${CREDIT}`, SILENT, []],
      [`\`maya\` signed in to the devs' site from United States.${CREDIT}`, SILENT, []],
    ]);
    expect(errors).toEqual(Array(2).fill('[AccessLog] Access-log message not posted in channel ch1: Missing Permissions'));
  });

  it('from a new country whose message got no answer: a line says so, and the next one from there notifies as the first on record', async () => {
    const { signIn, dm } = await boot();
    sendFails = new Error('other side closed');
    await signIn(BRAZIL);
    await dm.flushAll();
    expect(stored()).toEqual({ [MAYA.id]: [] });
    sendFails = null;
    await signIn(BRAZIL);
    expect(sent.map(m => [m.content, m.flags])).toEqual([[`\`maya\` signed in to the devs' site from Brazil, for the first time on record.${CREDIT}`, LOUD]]);
    expect(errors).toEqual([LOST]);
  });

  it('whose dev leaves the dev list while Discord refuses the message: the list is gone, and no line speaks of taking a country out', async () => {
    const { signIn, refuse, dm } = await boot();
    fetchChannel.mockImplementationOnce(async () => ({
      isTextBased: () => true,
      send: async () => {
        await refuse(PRIVATE, MAYA);
        throw refusal();
      },
    }));
    await signIn(BRAZIL);
    await dm.flushAll();
    expect(stored()).toEqual({});
    expect(sent.map(m => m.content)).toEqual([expect.stringContaining('was refused')]);
    expect(errors).toEqual(['[AccessLog] Access-log message not posted in channel ch1: Missing Permissions']);
  });

  it('whose channel cannot be fetched: the message is not posted, whatever the error', async () => {
    const { signIn, dm } = await boot();
    fetchChannel.mockImplementationOnce(async () => { throw new Error('other side closed'); });
    await signIn(BRAZIL);
    await dm.flushAll();
    expect(errors).toEqual(['[AccessLog] Access-log message not posted: channel ch1 could not be fetched: other side closed']);
    expect(fs.existsSync(FILE)).toBe(false);
  });

  it('whose message could not be put together was never sent, so it is not posted', async () => {
    const { signIn } = await boot();
    await signIn(PRIVATE, { id: MAYA.id, name: undefined as never });
    expect(errors).toEqual([expect.stringMatching(/^\[AccessLog\] Access-log message not posted in channel ch1: /)]);
  });

  it('whose list cannot be read and whose message Discord did not take: the file stays, and no line speaks of taking a country out', async () => {
    store('{ "8000');
    const { signIn } = await boot();
    sendFails = refusal();
    await signIn(BRAZIL);
    expect(errors.filter(line => line.startsWith("[AccessLog] can't confirm that the country of a sign-in to the devs' site was saved"))).toHaveLength(1);
    expect(errors.filter(line => line.includes(NOT_TAKEN_OUT))).toEqual([]);
    expect(fs.readFileSync(FILE, 'utf8')).toBe('{ "8000');
  });

  it('whose list cannot be read notifies, says nothing about earlier ones, and leaves the file alone', async () => {
    store('{ "8000');
    const { signIn } = await boot();
    await signIn(BRAZIL);
    expect(sent).toMatchObject([{ content: `\`maya\` signed in to the devs' site from Brazil.${CREDIT}`, flags: LOUD }]);
    expect(buttons(sent[0])).toEqual(['seclog:stop-webui']);
    expect(fs.readFileSync(FILE, 'utf8')).toBe('{ "8000');
    expect(errors.filter(line => line.startsWith("[AccessLog] can't confirm that the country"))).toHaveLength(1);
  });

  it('leaves no address in the message, the file or a line', async () => {
    const { signIn, refuse } = await boot();
    await signIn(BRAZIL);
    await refuse(US);
    expect(JSON.stringify([sent, errors, logs]) + fs.readFileSync(FILE, 'utf8')).not.toMatch(/200\.160|8\.8\.8/);
  });
});

describe('with the setting off or no channel', () => {
  it.each([
    ['off', { 'security.accessLog.enabled': false }],
    ['no channel', { 'security.accessLog.channelId': '  ' }],
    ['an empty channel', { 'security.accessLog.channelId': '' }],
  ])('%s: nothing is posted, looked up or stored', async (_name, config) => {
    store({ [EVE.id]: ['BR'] });
    Object.assign(h.config, config);
    const reads = vi.spyOn(fs.promises, 'readFile');
    const { signIn, refuse, dm } = await boot();
    await signIn(BRAZIL);
    await refuse(BRAZIL);
    await dm.flushAll();
    expect([sent, fetchChannel.mock.calls, tableReads(reads), stored()]).toEqual([[], [], 0, { [EVE.id]: ['BR'] }]);
    h.config = { 'security.accessLog.enabled': true, 'security.accessLog.channelId': 'ch1' };
    await signIn(BRAZIL);
    await signIn(US);
    expect(tableReads(reads)).toBe(1);
  });
});

describe('a refused sign-in', () => {
  it.each([
    ['not-dev', "An account that is not in the bot's dev list was refused at the devs' site"],
    ['no-two-factor', "A dev was refused at the devs' site because Discord does not report two-factor authentication as on"],
    ['unsaved', "A dev was refused at the devs' site because the sign-in could not be saved"],
  ])('(%s) notifies with the button, from a known country too', async (refused, text) => {
    store({ [EVE.id]: ['BR'] });
    const { refuse } = await boot();
    await refuse(BRAZIL, EVE, refused);
    expect(sent).toMatchObject([{ content: `${text}: \`eve\` (${EVE.id}), from Brazil.${CREDIT}`, flags: LOUD }]);
    expect(buttons(sent[0])).toEqual(['seclog:stop-webui']);
  });

  it('stores no country, and takes the list of an account that left DEVS away', async () => {
    store({ [MAYA.id]: ['BR'], [EVE.id]: ['US'] });
    const { refuse, dm } = await boot();
    await refuse(BRAZIL, MAYA, 'no-two-factor');
    await refuse(BRAZIL, EVE);
    await refuse(BRAZIL, { id: '800000000000000010', name: 'x' });
    await dm.flushAll();
    expect(stored()).toEqual({ [MAYA.id]: ['BR'] });
    expect(errors).toEqual([]);
  });

  it('of an account that has no list writes no file', async () => {
    const { refuse, dm } = await boot();
    await refuse(BRAZIL);
    await dm.flushAll();
    expect(sent).toHaveLength(1);
    expect(fs.existsSync(FILE)).toBe(false);
  });

  it('of an account whose list the bot may not write now: one line says that it was not deleted, and the message is posted', async () => {
    store({ [EVE.id]: ['US'] });
    const manager = '../../src/bot/internalSetup/utils/dataManager';
    vi.doMock(manager, async orig => ({ ...await orig<any>(), updateGlobalData: () => ({ outcome: 'frozen' }) }));
    try {
      const { refuse } = await boot();
      await refuse(BRAZIL);
    } finally {
      vi.doUnmock(manager);
    }
    expect(errors).toEqual(['[AccessLog] The countries of an account that left the dev list were not deleted: frozen']);
    expect(sent).toHaveLength(1);
  });

  it('for a reason the bot does not know is still told', async () => {
    const { refuse } = await boot();
    await refuse(PRIVATE, EVE, 'something-new');
    expect(sent.map(m => m.content)).toEqual([`An account was refused at the devs' site: \`eve\` (${EVE.id}), from an unknown country.`]);
  });

  it('is quiet until 10 minutes have passed, and has a message again at that moment', async () => {
    let now = 1_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const { refuse } = await boot();
    await refuse(PRIVATE);
    now += 10 * 60_000 - 1;
    await refuse(PRIVATE);
    expect(sent).toHaveLength(1);
    now += 1;
    await refuse(PRIVATE);
    expect(sent).toHaveLength(2);
  });

  it('stays quiet when a later sign-in of the same dev is accepted and its message is not posted', async () => {
    const { signIn, refuse } = await boot();
    await refuse(PRIVATE, MAYA, 'no-two-factor');
    sendFails = refusal();
    await signIn(PRIVATE);
    sendFails = null;
    await refuse(PRIVATE, MAYA, 'no-two-factor');
    expect(sent).toHaveLength(1);
  });

  it('gets one message in 10 minutes for each account, and the next says how many had none', async () => {
    const real = performance.now.bind(performance);
    let later = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => real() + later);
    const { refuse } = await boot();
    const line = (more: string) => `An account that is not in the bot's dev list was refused at the devs' site: \`eve\` (${EVE.id}), from Brazil.${more}${CREDIT}`;
    for (let i = 0; i < 4; i += 1) await refuse(BRAZIL);
    await refuse(BRAZIL, { id: '800000000000000010', name: 'x' });
    expect(sent).toHaveLength(2);
    later = 9.9 * 60_000;
    await refuse(BRAZIL);
    expect(sent).toHaveLength(2);
    later = 10.1 * 60_000;
    await refuse(BRAZIL);
    await refuse(BRAZIL);
    later = 21 * 60_000;
    await refuse(BRAZIL);
    later = 32 * 60_000;
    await refuse(BRAZIL);
    expect(sent.filter(m => m.content.includes(EVE.id)).map(m => m.content)).toEqual([
      line(''), line(' 4 earlier refused sign-ins of this account had no message.'), line(' 1 earlier refused sign-in of this account had no message.'), line(''),
    ]);
  });

  it('whose message Discord did not take does not hold the next one back, which counts it', async () => {
    const { refuse } = await boot();
    sendFails = refusal();
    await refuse(BRAZIL);
    await refuse(BRAZIL);
    sendFails = null;
    await refuse(BRAZIL);
    expect(sent.map(m => m.content)).toEqual([expect.stringContaining(' 2 earlier refused sign-ins of this account had no message.')]);
    expect(errors).toEqual(Array(2).fill('[AccessLog] Access-log message not posted in channel ch1: Missing Permissions'));
  });

  it('whose message got no answer does not hold the next one back, which counts only the refusals known to have none', async () => {
    const { refuse } = await boot();
    sendFails = refusal();
    await refuse(BRAZIL);
    sendFails = new Error('other side closed');
    await refuse(BRAZIL);
    sendFails = null;
    await refuse(BRAZIL);
    expect(sent.map(m => m.content)).toEqual([expect.stringContaining(' 1 earlier refused sign-in of this account had no message.')]);
    expect(errors[1]).toBe(LOST);
  });

  it('of 1001 accounts: the bot keeps the last thousand', async () => {
    const { refuse } = await boot();
    for (let i = 0; i < 1001; i += 1) await refuse(PRIVATE, { id: `9${i}`, name: 'x' });
    await refuse(PRIVATE, { id: '91000', name: 'x' });
    expect(sent).toHaveLength(1001);
    await refuse(PRIVATE, { id: '90', name: 'x' });
    expect(sent).toHaveLength(1002);
  });

  it('of an account that had a second message: it is the newest of the thousand the bot keeps', async () => {
    let now = 1_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const { refuse } = await boot();
    const from = (i: number) => refuse(PRIVATE, { id: `9${i}`, name: 'x' });
    await from(0);
    await from(1);
    now += 11 * 60_000;
    await from(0);
    for (let i = 2; i < 1001; i += 1) await from(i);
    expect(sent).toHaveLength(1002);
    await from(0);
    expect(sent).toHaveLength(1002);
  });
});

describe("a name is somebody else's text", () => {
  it.each([
    ['@everyone <@&1> <@2>', '`@everyone <@&1> <@2>`'],
    ['[here](https://evil.test) https://evil.test', '`[here](https://evil.test) https://evil.test`'],
    ['a` [x](https://evil.test) `b', "`a' [x](https://evil.test) 'b`"],
    ['a\n# big\u202E\u2028\u200Bb', '`a # big b`'],
    ['\u200B ', '`no name`'],
  ])('%j stays inside its code span, and no mention is ever parsed', async (name, shown) => {
    const { signIn, refuse } = await boot();
    await signIn(PRIVATE, { id: MAYA.id, name });
    await refuse(PRIVATE, { id: EVE.id, name });
    expect(sent.map(m => m.content)).toEqual([
      `${shown} signed in to the devs' site from an unknown country.`,
      `An account that is not in the bot's dev list was refused at the devs' site: ${shown} (${EVE.id}), from an unknown country.`,
    ]);
    expect(sent.map(m => m.allowedMentions)).toEqual([{ parse: [] }, { parse: [] }]);
  });
});

describe('the country table', () => {
  const lookup = async (file = TABLE) => (await import('../../src/bot/internalSetup/utils/ipCountry')).countryLookup(file);

  it.each([
    [BRAZIL, 'BR'], ['2001:12ff::1', 'BR'], ['::ffff:200.160.2.3', 'BR'], ['::ffff:c8a0:203', 'BR'], ['::FFFF:200.160.2.3', 'BR'], [US, 'US'],
    [PRIVATE, null], ['192.168.1.1', null], ['127.0.0.1', null], ['::1', null], ['fc00::1', null], ['::ffff:10.0.0.1', null], ['not an address', null], ['8.8.8.8 or so', null],
  ])('%s is in %s', async (address, code) => {
    expect((await (await lookup())(address))?.code ?? null).toBe(code);
  });

  it('a country without an English name is unknown, spaces around a name are cut, and the table stays in use', async () => {
    const countries: Record<string, unknown> = {
      '1.0.0.1': { iso_code: 'AA' }, '1.0.0.2': { iso_code: 'BB', names: { de: 'Land' } }, '1.0.0.3': { iso_code: 'CC', names: { en: '  ' } }, '1.0.0.4': { iso_code: 'DD', names: { en: ' Dland ' } },
    };
    vi.resetModules();
    vi.doMock('mmdb-lib', () => ({ Reader: class { get(address: string) { return { country: countries[address] }; } } }));
    try {
      const ask = await lookup();
      expect([await ask('1.0.0.1'), await ask('1.0.0.2'), await ask('1.0.0.3'), await ask('1.0.0.4')]).toEqual([null, null, null, { code: 'DD', name: 'Dland' }]);
    } finally {
      vi.doUnmock('mmdb-lib');
      vi.resetModules();
    }
    expect(errors).toEqual([]);
  });

  const whole = fs.readFileSync(TABLE);
  it.each<[string, () => Buffer | null]>([
    ['missing', () => null],
    ['empty', () => Buffer.alloc(0)],
    ['cut in half', () => whole.subarray(0, whole.length / 2)],
    ['overwritten in the middle', () => Buffer.from(whole).fill(0xff, 1000, 7_000_000)],
  ])('%s: every answer is null, with one line in the log', async (name, bytes) => {
    const file = dataPath(`table-${name.replace(/ /g, '-')}.mmdb`);
    const content = bytes();
    if (content) fs.writeFileSync(file, content);
    const ask = await lookup(file);
    expect([await ask(BRAZIL), await ask(BRAZIL), await ask(US)]).toEqual([null, null, null]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^\[AccessLog\] The country table .* could not be read \(/);
    expect(errors[0]).not.toContain(BRAZIL);
  });

  it('is the file its SOURCE.txt describes, git keeps its bytes, and the image takes its folder along', () => {
    const root = path.join(__dirname, '../..');
    const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
    expect(read('src/ipCountry/SOURCE.txt')).toContain(createHash('sha1').update(whole).digest('hex'));
    expect(read('.gitattributes')).toMatch(/^\*\.mmdb binary$/m);
    expect(read('Dockerfile')).toMatch(/^COPY --chown=node:node src\/ \/app\/src\/$/m);
    expect(path.resolve('/app/dist/bot/internalSetup/utils', '../../../../src')).toBe(path.resolve('/app/src'));
  });
});

describe('the list of countries over a restart', () => {
  it('a bot that keeps files', async () => {
    await (await boot()).signIn(BRAZIL);
    await (await boot()).signIn(BRAZIL);
    expect(sent.map(m => m.flags)).toEqual([LOUD, SILENT]);
  });

  describe('a Postgres bot', () => {
    const KEY = 'global/dev-site/countries.json';
    const rows = () => { const world = sharedRows(); return world; };

    async function bootOn(world: ReturnType<typeof sharedRows>) {
      setBackendKind('postgres');
      const bot = await boot();
      const { scriptedBackend } = await import('../helpers/scriptedPg');
      const rig = scriptedBackend(world.answer);
      bot.dm.setGuildDataBackend(rig.backend);
      const stop = async () => {
        await bot.dm.flushAll().catch(() => undefined);
        bot.dm.setGuildDataBackend(null);
        await rig.backend.stop();
        setBackendKind(null);
      };
      return { ...bot, stop };
    }

    it('the row holds the codes, and the started bot knows them', async () => {
      const world = sharedRows();
      const first = await bootOn(world);
      await first.signIn(BRAZIL);
      await first.stop();
      expect(JSON.parse(world.docs.get(KEY)!.body.toString('utf8'))).toEqual({ [MAYA.id]: ['BR'] });
      const second = await bootOn(world);
      await second.signIn(BRAZIL);
      await second.signIn(US);
      await second.stop();
      expect(sent.map(m => m.flags)).toEqual([LOUD, SILENT, LOUD]);
    });

    it('a save the database does not take: the message notifies and says nothing about earlier ones', async () => {
      const world = sharedRows();
      const bot = await bootOn(world);
      world.fault = () => new Error('Connection terminated unexpectedly');
      await bot.signIn(BRAZIL);
      world.fault = undefined;
      await bot.stop();
      expect(sent).toMatchObject([{ content: `\`maya\` signed in to the devs' site from Brazil.${CREDIT}`, flags: LOUD }]);
      expect(errors.filter(line => line.startsWith("[AccessLog] can't confirm that the country"))).toHaveLength(1);
    });

    it('a save that is late and a message Discord did not take: the next one from there notifies', async () => {
      const world = sharedRows();
      const bot = await bootOn(world);
      world.fault = () => new Error('Connection terminated unexpectedly');
      sendFails = refusal();
      await bot.signIn(BRAZIL);
      world.fault = undefined;
      sendFails = null;
      await bot.dm.flushAll();
      await bot.signIn(BRAZIL);
      await bot.stop();
      expect(sent.map(m => m.flags)).toEqual([LOUD]);
      expect(JSON.parse(world.docs.get(KEY)!.body.toString('utf8'))).toEqual({ [MAYA.id]: ['BR'] });
    });

    it('a country known before stays on the list when neither its save nor its message goes through', async () => {
      const world = sharedRows();
      const first = await bootOn(world);
      await first.signIn(BRAZIL);
      await first.stop();
      const bot = await bootOn(world);
      await bot.signIn(US);
      world.fault = () => new Error('Connection terminated unexpectedly');
      sendFails = refusal();
      await bot.signIn(BRAZIL);
      world.fault = undefined;
      sendFails = null;
      await bot.dm.flushAll();
      await bot.signIn(BRAZIL);
      await bot.stop();
      expect(errors.filter(line => line.startsWith("[AccessLog] can't confirm that the country of a sign-in to the devs' site was saved"))).toHaveLength(1);
      expect(sent.map(m => m.flags)).toEqual([LOUD, LOUD, SILENT]);
      expect(JSON.parse(world.docs.get(KEY)!.body.toString('utf8'))).toEqual({ [MAYA.id]: ['BR', 'US'] });
    });

    it('a country that the database does not let go again: one line says that the next one may be silent', async () => {
      const world = sharedRows();
      const bot = await bootOn(world);
      fetchChannel.mockImplementationOnce(async () => ({
        isTextBased: () => true,
        send: async () => {
          world.fault = () => new Error('Connection terminated unexpectedly');
          throw refusal();
        },
      }));
      await bot.signIn(BRAZIL);
      world.fault = undefined;
      await bot.stop();
      expect(errors.filter(line => line.includes(NOT_TAKEN_OUT))).toHaveLength(1);
      expect(sent).toEqual([]);
    });
  });
});

describe('from the web process to the bot', () => {
  const info = { account: MAYA, refused: null, address: BRAZIL };
  const manager = (running: boolean, send: (message: unknown) => void) =>
    Object.assign(Object.create(BotManager.prototype), { botProcess: { send }, isRunning: () => running }) as BotManager;

  it('the manager hands both kinds of sign-in to a running bot, and nothing to a stopped one', () => {
    const got: unknown[] = [];
    const member = { ip: '1.2.3.4', userAgent: 'b', when: 1 };
    for (const running of [true, false]) {
      manager(running, message => { got.push(message); }).postDevSignIn(info);
      manager(running, message => { got.push(message); }).postAccessLog(member);
    }
    expect(got).toEqual([{ type: 'security:dev-sign-in', data: info }, { type: 'security:access-log', data: member }]);
    expect(() => manager(true, () => { throw new Error('channel closed'); }).postDevSignIn(info)).not.toThrow();
  });

  it('the bot posts each in its own form', async () => {
    const realSend = process.send;
    const before = process.listeners('message');
    (process as { send?: unknown }).send = () => true;
    try {
      const { channel } = await boot();
      channel.setupAccessLogChannel(client);
      const route = process.listeners('message').find(listener => !before.includes(listener))!;
      route({ type: 'security:dev-sign-in', data: info }, undefined as never);
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      route({ type: 'security:access-log', data: { ip: '1.2.3.4', userAgent: 'b', user: { id: '5', username: 'mia' } } }, undefined as never);
      await vi.waitFor(() => expect(sent).toHaveLength(2));
      expect(sent[0].content).toContain("signed in to the devs' site from Brazil");
      const embed = (sent[1] as any).embeds[0].toJSON();
      expect([embed.title, embed.fields.map((f: any) => f.value)]).toEqual(['New member page sign-in', ['1.2.3.4', 'now', 'b', 'mia (5)']]);
      expect(buttons(sent[1])).toEqual(['seclog:shutdown-bot', 'seclog:stop-webui']);
      expect(sent[1].flags).toBeUndefined();
    } finally {
      for (const listener of process.listeners('message')) if (!before.includes(listener)) process.off('message', listener);
      (process as { send?: unknown }).send = realSend;
    }
  });
});
