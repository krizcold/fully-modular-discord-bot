import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB111: a start loads no module whose gateway intent it cannot have. A start that logs in reads which privileged
// intents the application has switched on and leaves out a module that needs one that is off; a start that adopts a
// session leaves out a module that needs an intent the session was not opened with. The boot, the loader and the read
// of the flags are the real ones; the compile, Discord's answer and the modules' code are fakes.

const h = vi.hoisted(() => ({ manifests: (() => []) as () => string[], process: 1, tsc: null as string | null }));

vi.mock('dotenv/config', () => ({}));
/** A reload's compile: tsc ends with the errors of `h.tsc`. */
vi.mock('child_process', async orig => ({
  ...(await orig<any>()),
  exec: (_command: string, _options: unknown, done: (error: Error) => void) => done(Object.assign(new Error('tsc failed'), { stdout: h.tsc ?? '', stderr: '' })),
}));
vi.mock('fs', async orig => (await import('../helpers/forwardingFs')).forwardingFs(await orig<any>()));
vi.mock('../../src/utils/envLoader', async orig => ({ ...(await orig<any>()), loadCredentials: () => ({}) }));
vi.mock('../../src/bot/internalSetup/utils/moduleReloader', async orig => {
  const real = await orig<any>();
  const { reloaderMock } = await import('../helpers/nb6FakeLoader');
  return { ...real, recompileTypeScript: reloaderMock.recompileTypeScript };
});
vi.mock('../../src/bot/internalSetup/utils/pathHelpers', async orig => ({ ...(await orig<any>()), findModuleManifests: () => h.manifests() }));
vi.mock('../../src/bot/internalSetup/utils/commandUtils', () => ({ reRegisterSlashCommands: async () => null }));
vi.mock('../../src/bot/internalSetup/utils/ipcToggleHandler', async orig => ({ ...(await orig<any>()), applyComponentToggleState: async () => undefined }));
vi.mock('../../src/bot/internalSetup/fleet/nodeIdentity', async orig => ({ ...(await orig<any>()), getNodeId: () => 'id-ALPHA' }));
vi.mock('../../src/bot/internalSetup/fleet/nodeName', () => ({ getNodeName: () => 'ALPHA' }));
vi.mock('../../src/bot/internalSetup/fleet/processId', () => ({ processId: () => `p-${h.process}` }));

import fs from 'fs';
import path from 'path';
import { ApplicationFlagsBitField, GatewayIntentBits, REST } from 'discord.js';
import { bootRig, manifestOf, moduleFiles } from '../helpers/nb6BootRig';
import { otherError, ownError } from '../helpers/nb6FakeLoader';
import { setView } from '../helpers/nb6Mirror';
import { loadModules } from '../../src/bot/internalSetup/clientInitializer';
import { getLoadFailures } from '../../src/bot/internalSetup/utils/loadFailures';
import { waitsForRestart } from '../../src/bot/internalSetup/utils/moduleLoader';
import { leftOutModules, loadModuleUnmarked, reloadModule, reloadModules } from '../../src/bot/internalSetup/utils/moduleReloader';
import { beginBootApplies, restoreModule, setModuleApplyClient } from '../../src/bot/internalSetup/utils/moduleApply';
import { beginIntents } from '../../src/bot/internalSetup/utils/privilegedIntents';
import { readStoreRecord, storeRecordPath, writeStoreRecord, type ModuleEntry } from '../../src/bot/internalSetup/utils/sharedRecords';
import { discordStateOf, leftOutText } from '../../src/webui/managerReport';

const rig = bootRig();
const F = ApplicationFlagsBitField.Flags;
const { Guilds, MessageContent, GuildMembers, GuildVoiceStates } = GatewayIntentBits;
const OFF = 'Needs the MessageContent gateway intent, which is switched off for the application in the Discord Developer Portal; switch on Message Content Intent there, then restart the bot to load the module.';
const NEEDS = 'Needs the MessageContent gateway intent this session did not request; restart the bot to load it. It is a privileged intent, so it must also be enabled in the Discord Developer Portal.';
const UNREAD = '[Intents] Could not check which privileged gateway intents are switched on in the Discord Developer Portal';

const linesWith = (text: string) => rig.apply.state.lines.filter(l => l.includes(text));
const saysFailed = () => rig.apply.state.lines.filter(l => /fail|does not try/i.test(l));
const row = () => rig.apply.status('m').map(r => [r.state, r.sha, r.error]);
const savedToken = process.env.DISCORD_TOKEN;

let flags: () => Promise<unknown>;
let asked = 0;
const switches = (value: number) => { flags = async () => ({ flags: value }); };

function session(...intents: number[]): void {
  (rig.client as any).options.intents = intents;
}

const needing = (version: string, requiredIntents: string[] = ['Guilds', 'MessageContent']): Record<string, string> =>
  ({ ...moduleFiles('m', version), 'module.json': JSON.stringify({ ...JSON.parse(manifestOf('m', version)), requiredIntents }) });

/** The bot stops and starts: a session of its own with the intents its modules asked for. */
async function restart(): Promise<void> {
  h.process += 1;
  rig.apply.state.lines.length = 0;
  await rig.boot();
  session(Guilds, ...rig.requested);
  await rig.turns();
}

/** A reshard hands the bot over to a process whose session was opened with the old one's intents. */
async function handOver(): Promise<void> {
  h.process += 1;
  rig.apply.state.lines.length = 0;
  await rig.boot(true);
  await rig.turns();
}

function changeEntry(change: (entry: ModuleEntry) => ModuleEntry): void {
  const read = readStoreRecord();
  if (!read.ok) throw new Error(read.reason);
  read.record.modules.m = change(read.record.modules.m);
  writeStoreRecord(read.record);
}

/** A version in place that was loaded while its intent was there. */
async function inPlaceNeeding(version: string): Promise<string> {
  session(Guilds, MessageContent);
  const sha = await rig.publish('m', version, needing(version));
  expect(await rig.apply.apply('m', sha)).toMatchObject({ outcome: 'applied' });
  return sha;
}

beforeEach(async () => {
  await rig.setup();
  fs.writeFileSync(path.join(rig.apply.state.root, 'dist', '.build-complete'), 'image-1');
  h.manifests = rig.manifests;
  setModuleApplyClient(rig.client);
  session(Guilds);
  process.env.DISCORD_TOKEN = 'not-a-token';
  asked = 0;
  switches(0);
  vi.spyOn(REST.prototype, 'get').mockImplementation(() => { asked += 1; return flags(); });
});
afterEach(async () => {
  await rig.teardown();
  beginIntents(null);
  if (savedToken === undefined) delete process.env.DISCORD_TOKEN;
  else process.env.DISCORD_TOKEN = savedToken;
});

describe('a start that logs in, with a module whose privileged intent is switched off', () => {
  it('a first install is left out: not loaded, its intent not asked for, the reason in the log, the row and the report', async () => {
    const u = await rig.publish('m', '1.0.0', needing('1.0.0'));
    await restart();
    expect(rig.loaded()).toEqual([]);
    expect(rig.requested).not.toContain(MessageContent);
    expect(linesWith('is not loaded')).toEqual([`[Shared] m 1.0.0 from ALPHA is not loaded on this machine yet: ${OFF}`]);
    expect(row()).toEqual([['failed', u, `${OFF} No version of it runs there.`]]);
    expect(waitsForRestart(OFF)).toBe(true);
    expect(rig.apply.entry('m')).toMatchObject({ sha: 'absent', failedSha: null, retryAt: null, applying: null });
    expect(saysFailed()).toEqual([]);
    expect(leftOutModules()).toEqual({ modules: ['m'], partOf: [], reasons: [`m: ${OFF.slice(0, -1)}`] });
    expect(asked).toBe(1);
  });

  it('once the switch is on, the next start loads it and replaces the row, and nothing says it failed', async () => {
    const u = await rig.publish('m', '1.0.0', needing('1.0.0'));
    await restart();
    switches(F.GatewayMessageContentLimited);
    await restart();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    expect(rig.requested).toContain(MessageContent);
    expect(row()).toEqual([['applied', u, null]]);
    expect(saysFailed()).toEqual([]);
    expect(leftOutModules()).toEqual({ modules: [], partOf: [] });
  });

  it('a version in place is left out where it is, and loads again once the switch is on', async () => {
    const s = await inPlaceNeeding('1.0.0');
    await restart();
    expect(rig.loaded()).toEqual([]);
    expect(rig.requested).toEqual([]);
    expect(rig.apply.live('m')).toEqual(needing('1.0.0'));
    expect(linesWith('is not loaded')).toEqual([`[ModuleLoader] m 1.0.0 is not loaded on this machine yet: ${OFF}`]);
    expect(row()).toEqual([['failed', s, `${OFF} No version of it runs there.`]]);
    expect(leftOutModules().modules).toEqual(['m']);
    // The orphan command sweep refuses to run while a module is recorded here.
    expect(getLoadFailures()).toEqual(['m']);
    await rig.apply.pass();
    expect(row()).toEqual([['failed', s, `${OFF} No version of it runs there.`]]);

    switches(F.GatewayMessageContent);
    await restart();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    expect(row()).toEqual([['applied', s, null]]);
    expect(rig.apply.entry('m')).toMatchObject({ sha: s, status: null });
    expect(rig.apply.entry('m')!.waiting).toBeUndefined();
    expect(saysFailed()).toEqual([]);
  });

  it('an update waits while the previous version runs, at every start until the switch is on, and compiles nothing at the later ones', async () => {
    await rig.inPlace('m', '1.0.0');
    const u = await rig.publish('m', '2.0.0', needing('2.0.0'));
    await restart();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    expect(row()).toEqual([['failed', u, OFF]]);
    for (let i = 0; i < 2; i++) {
      await restart();
      expect(rig.compiles.calls).toEqual([]);
      expect(rig.loaded()).toEqual(['m@1.0.0']);
      expect(row()).toEqual([['failed', u, OFF]]);
      expect(linesWith('is not loaded')).toEqual([`[Shared] m 2.0.0 from ALPHA is not loaded on this machine yet: ${OFF}`]);
      expect(rig.apply.backupsOf('m')).toEqual([expect.stringMatching(/^m-\d+-waiting$/)]);
    }
    expect(leftOutModules()).toEqual({ modules: [], partOf: [] });
    switches(F.GatewayMessageContent);
    await restart();
    expect(rig.loaded()).toEqual(['m@2.0.0']);
    expect(row()).toEqual([['applied', u, null]]);
  });

  it("a version that waited for the restart is told the switch's reason at a start that finds it off", async () => {
    const u = await rig.publish('m', '1.0.0', needing('1.0.0'));
    await rig.apply.apply('m', u);
    expect(row()).toEqual([['failed', u, `${NEEDS} No version of it runs there.`]]);
    await restart();
    expect(rig.loaded()).toEqual([]);
    expect(row()).toEqual([['failed', u, `${OFF} No version of it runs there.`]]);
  });

  it('a version set aside whose previous version was changed by hand takes the whole way again', async () => {
    await rig.inPlace('m', '1.0.0');
    await rig.publish('m', '2.0.0', needing('2.0.0'));
    await restart();
    fs.writeFileSync(path.join(rig.apply.state.source, 'm', 'index.js'), 'edited by hand');
    await restart();
    expect(linesWith('changed outside the bot')).toEqual([expect.stringMatching(/the database's version is not loaded on this machine yet \(see the line above\)$/)]);
    expect(rig.apply.live('m')).toBeNull();
  });

  it.each([[0], [1]])('the previous version of an update that fails is not loaded either when its own intent is off (%i more starts), and the row drops that once it loads', async more => {
    await inPlaceNeeding('1.0.0');
    const u = await rig.publish('m', '2.0.0');
    rig.code.set('m@2.0.0', { loadThrows: new Error('index.js threw: boom') });
    await restart();
    expect(rig.loaded()).toEqual([]);
    expect(rig.requested).toEqual([]);
    const both = `index.js threw: boom; the previous version did not load either (${OFF}); no version of it runs there`;
    expect(row()).toEqual([['failed', u, both]]);
    expect(leftOutModules().modules).toEqual(['m']);
    for (let i = 0; i < more; i++) {
      await restart();
      expect(row()).toEqual([['failed', u, both]]);
    }

    switches(F.GatewayMessageContent);
    await restart();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    expect(row()).toEqual([['failed', u, 'index.js threw: boom']]);
    expect(rig.apply.entry('m')!.waiting).toBeUndefined();
    await restart();
    expect(row()).toEqual([['failed', u, 'index.js threw: boom']]);
  });

  it('the previous version of an update that fails while the bot runs is refused for its intent: the row drops that once it loads', async () => {
    await inPlaceNeeding('1.0.0');
    await restart();
    const u = await rig.publish('m', '2.0.0');
    rig.compiles.results = [ownError('m')];
    expect(await rig.apply.apply('m', u)).toMatchObject({ outcome: 'failed', kept: 'failed-too', previousError: NEEDS });
    const error = row()[0][2] as string;
    expect(error).toContain(`; the previous version did not load either (${NEEDS})`);
    expect(leftOutModules()).toEqual({ modules: ['m'], partOf: [], reasons: [`m: ${NEEDS.slice(0, -1)}`] });
    switches(F.GatewayMessageContent);
    await restart();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    expect(row()).toEqual([['failed', u, error.split('; the previous version')[0]]]);
  });

  it("the row of an update that failed also says that the previous version is left out, until that version loads", async () => {
    await inPlaceNeeding('1.0.0');
    const u = await rig.publish('m', '2.0.0');
    rig.compiles.results = [ownError('m')];
    await rig.apply.apply('m', u);
    const before = row();
    expect(before[0].slice(0, 2)).toEqual(['failed', u]);
    await restart();
    expect(rig.loaded()).toEqual([]);
    expect(row()).toEqual([['failed', u, `${before[0][2]}; the previous version did not load either (${OFF}); no version of it runs there`]]);
    expect(linesWith('[ModuleLoader] m 1.0.0 is not loaded on this machine yet')).toHaveLength(1);

    switches(F.GatewayMessageContent);
    rig.code.set('m@1.0.0', { loadThrows: new Error('index.js threw: bang') });
    await restart();
    expect(row()).toEqual([['failed', u, `${before[0][2]}; the previous version did not load either (index.js threw: bang); no version of it runs there`]]);
    rig.code.clear();
    await restart();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    expect(row()).toEqual(before);
    expect(rig.apply.entry('m')).toMatchObject({ failedSha: u });
  });

  it('an update that failed and was then taken back leaves the row to the version in place', async () => {
    const s = await inPlaceNeeding('1.0.0');
    const u = await rig.publish('m', '2.0.0');
    rig.compiles.results = [ownError('m')];
    await rig.apply.apply('m', u);
    await rig.apply.unpublish('m');
    expect(await rig.publish('m', '1.0.0', needing('1.0.0'))).toBe(s);
    await restart();
    expect(row()).toEqual([['failed', s, `${OFF} No version of it runs there.`]]);
    switches(F.GatewayMessageContent);
    await restart();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    expect(row()).toEqual([['applied', s, null]]);
  });

  it('a version in place whose start-up code fails once it loads again has that error in its row, and the next start that works clears it', async () => {
    const s = await inPlaceNeeding('1.0.0');
    await restart();
    switches(F.GatewayMessageContent);
    rig.code.set('m@1.0.0', { loadThrows: new Error('index.js threw: boom') });
    await restart();
    expect(row()).toEqual([['failed', s, 'index.js threw: boom; no version of it runs there']]);
    rig.code.clear();
    await restart();
    expect(row()).toEqual([['applied', s, null]]);
  });

  it('the row names the version whose code each start loaded: the one put back after an update that failed there, and none when it is left out', async () => {
    const s = await inPlaceNeeding('1.0.0');
    const u = await rig.publish('m', '2.0.0');
    rig.compiles.results = [ownError('m')];
    switches(F.GatewayMessageContent);
    await restart();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    const says = () => rig.apply.status('m').map(r => [r.state, r.sha, r.running]);
    expect(says()).toEqual([['failed', u, s]]);
    switches(0);
    await restart();
    expect(rig.loaded()).toEqual([]);
    expect(says()).toEqual([['failed', u, null]]);
  });

  it('a version held back in place keeps that reason', async () => {
    const s = await inPlaceNeeding('1.0.0');
    changeEntry(entry => ({ ...entry, heldSha: s, notLoaded: 'the bot stopped twice while it was starting it (boom)' }));
    await restart();
    expect(rig.loaded()).toEqual([]);
    expect(linesWith('holds it back')).toHaveLength(1);
    expect(linesWith('switched off')).toEqual([]);
    expect(row()).toEqual([['failed', s, 'the bot stopped twice while it was starting it (boom); no version of it runs there']]);
  });

  it('a store record that cannot be written costs the row only: the module is left out and the others load', async () => {
    await inPlaceNeeding('1.0.0');
    await rig.inPlace('n', '1.0.0');
    const before = row();
    rig.newProcess();
    beginIntents(null);
    beginBootApplies();
    fs.writeFileSync(storeRecordPath(), 'not a record');
    await loadModules();
    expect(rig.loaded()).toEqual(['n@1.0.0']);
    expect(linesWith('Error loading modules')).toEqual([]);
    expect(row()).toEqual(before);
    expect(linesWith('Could not record why m is not loaded on this machine')).toHaveLength(1);
  });

  it('the loader writes no row for a version in place whose apply is still open', async () => {
    const s = await inPlaceNeeding('1.0.0');
    changeEntry(entry => ({ ...entry, applying: { from: s, to: 'newer', backup: null, displaced: 'backups', tag: '1:ALPHA', version: '2.0.0', updatedBy: null } }));
    rig.newProcess();
    beginIntents(null);
    beginBootApplies();
    await loadModules();
    expect(rig.loaded()).toEqual([]);
    expect(row()).toEqual([['applied', s, null]]);
    expect(rig.apply.entry('m')!.waiting).toBeUndefined();
  });

  it('a disabled module and one whose manifest names no list of intents read nothing', async () => {
    await rig.publish('m', '1.0.0', { ...needing('1.0.0'), 'module.json': JSON.stringify({ ...JSON.parse(needing('1.0.0')['module.json']), enabled: false }) });
    await restart();
    await rig.publish('m', '1.0.1', { ...moduleFiles('m', '1.0.1'), 'module.json': JSON.stringify({ ...JSON.parse(manifestOf('m', '1.0.1')), requiredIntents: 'MessageContent' }) });
    await restart();
    expect(asked).toBe(0);
    expect(linesWith('switched off')).toEqual([]);
  });

  it('names every intent that is off and none that is on', async () => {
    switches(F.GatewayGuildMembersLimited);
    const u = await rig.publish('m', '1.0.0', needing('1.0.0', ['Guilds', 'GuildMembers', 'GuildPresences', 'MessageContent']));
    await restart();
    const both = 'Needs the GuildPresences and MessageContent gateway intents, which are switched off for the application in the Discord Developer Portal; switch on Presence Intent and Message Content Intent there, then restart the bot to load the module.';
    expect(row()).toEqual([['failed', u, `${both} No version of it runs there.`]]);
    expect(waitsForRestart(both)).toBe(true);
    switches(F.GatewayGuildMembersLimited | F.GatewayPresenceLimited | F.GatewayMessageContent);
    await restart();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
  });

  it('a module with no privileged need loads as before, and the switches are not read', async () => {
    const u = await rig.publish('m', '1.0.0', needing('1.0.0', ['Guilds', 'GuildVoiceStates']));
    await restart();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    expect(rig.requested).toEqual(expect.arrayContaining([Guilds, GuildVoiceStates]));
    expect(row()).toEqual([['applied', u, null]]);
    expect(asked).toBe(0);
  });

  it('a module left out, then updated live to a version that needs no missing intent, is no longer reported', async () => {
    await rig.publish('m', '1.0.0', needing('1.0.0'));
    await restart();
    await rig.publish('m', '1.0.1');
    await rig.apply.pass();
    expect(rig.loaded()).toEqual(['m@1.0.1']);
    expect(leftOutModules()).toEqual({ modules: [], partOf: [] });
  });

  it('a module left out, then updated live to a version that does not compile, is reported without the reason of the version before', async () => {
    await rig.publish('m', '1.0.0', needing('1.0.0'));
    await restart();
    expect(leftOutModules().reasons).toHaveLength(1);
    const v = await rig.publish('m', '1.0.1');
    rig.compiles.results = [ownError('m')];
    await rig.apply.pass();
    expect(rig.apply.entry('m')).toMatchObject({ failedSha: v });
    expect(leftOutModules()).toEqual({ modules: ['m'], partOf: [] });
  });

  it('a module left out, then updated live to a version that waits for an intent, is reported with the reason of that version', async () => {
    await rig.publish('m', '1.0.0', needing('1.0.0'));
    await restart();
    await rig.publish('m', '1.0.1', needing('1.0.1', ['GuildVoiceStates']));
    await rig.apply.pass();
    expect(leftOutModules().reasons).toEqual(['m: Needs the GuildVoiceStates gateway intent this session did not request; restart the bot to load it']);
  });

  it.each([
    ['one module', () => reloadModule(rig.client, 'm')],
    ['several', () => reloadModules(rig.client, ['m'])],
  ])('a reload of %s whose own files do not compile drops the reason; another module\'s error keeps it', async (_what, reload) => {
    await inPlaceNeeding('1.0.0');
    await restart();
    h.tsc = otherError().error!;
    await reload();
    expect(leftOutModules().reasons).toHaveLength(1);
    h.tsc = ownError('m').error!;
    await reload();
    h.tsc = null;
    expect(leftOutModules()).toEqual({ modules: ['m'], partOf: [] });
  });

  it("a module left out keeps no reason of its intent once a live load takes it and fails for another", async () => {
    await inPlaceNeeding('1.0.0');
    await restart();
    session(Guilds, MessageContent);
    rig.code.set('m@1.0.0', { loadThrows: new Error('index.js threw: boom') });
    expect(await loadModuleUnmarked(rig.client, 'm')).toMatchObject({ success: false, error: 'index.js threw: boom' });
    expect(leftOutModules()).toEqual({ modules: ['m'], partOf: [] });
  });

  it('a first install that waits at every start keeps its reason in the report', async () => {
    await rig.publish('m', '1.0.0', needing('1.0.0'));
    await restart();
    await restart();
    expect(leftOutModules()).toEqual({ modules: ['m'], partOf: [], reasons: [`m: ${OFF.slice(0, -1)}`] });
  });

  it('two updates that wait at a start cost that start one compile', async () => {
    for (const name of ['m', 'n']) {
      await rig.inPlace(name, '1.0.0');
      await rig.publish(name, '2.0.0', { ...moduleFiles(name, '2.0.0'), 'module.json': JSON.stringify({ ...JSON.parse(manifestOf(name, '2.0.0')), requiredIntents: ['MessageContent'] }) });
    }
    await restart();
    expect(rig.loaded()).toEqual(['m@1.0.0', 'n@1.0.0']);
    expect(rig.compiles.calls).toHaveLength(1);
  });

  it('a new version whose manifest cannot be read fails its load, as before, and does not wait', async () => {
    const u = await rig.publish('m', '1.0.0', { ...moduleFiles('m', '1.0.0'), 'module.json': 'not json' });
    await restart();
    expect(row()).toEqual([['failed', u, 'm recorded a load failure; no version of it runs there']]);
    expect(rig.apply.entry('m')).toMatchObject({ sha: 'absent', failedSha: u });
  });

  it('a manifest whose intents are no list keeps no other module from loading', async () => {
    rig.apply.writeTree(path.join(rig.apply.state.dist, 'm'), { 'module.json': JSON.stringify({ ...JSON.parse(manifestOf('m', '1.0.0')), requiredIntents: { MessageContent: true } }) });
    rig.apply.writeTree(path.join(rig.apply.state.dist, 'n'), moduleFiles('n', '1.0.0'));
    rig.newProcess();
    beginIntents(null);
    await loadModules();
    expect(rig.loaded()).toContain('n@1.0.0');
    expect(asked).toBe(0);
  });

  it('a pass of the running bot leaves a version alone that this start left out', async () => {
    await rig.inPlace('m', '1.0.0');
    const u = await rig.publish('m', '2.0.0', needing('2.0.0'));
    await restart();
    await restart();
    await rig.apply.pass();
    expect(row()).toEqual([['failed', u, OFF]]);
    expect(rig.compiles.calls).toEqual([]);
  });

  it('a pass of a running bot whose start could not apply judges a version set aside by its session', async () => {
    const u = await rig.publish('m', '1.0.0', needing('1.0.0'));
    await restart();
    expect(row()).toEqual([['failed', u, `${OFF} No version of it runs there.`]]);
    h.process += 1;
    await rig.apply.pass();
    expect(row()).toEqual([['failed', u, `${NEEDS} No version of it runs there.`]]);
  });

  it('a version that was set aside, then failed once its switch was on, keeps that failure when the switch goes off again', async () => {
    await rig.inPlace('m', '1.0.0');
    const u = await rig.publish('m', '2.0.0', needing('2.0.0'));
    await restart();
    // Installed once more while it waits: a second copy is set aside, and one of the two stays there.
    await rig.apply.apply('m', u);
    switches(F.GatewayMessageContent);
    rig.code.set('m@2.0.0', { loadThrows: new Error('index.js threw: boom') });
    await restart();
    expect(row()).toEqual([['failed', u, 'index.js threw: boom']]);
    switches(0);
    await restart();
    expect(row()).toEqual([['failed', u, 'index.js threw: boom']]);
    expect(rig.loaded()).toEqual(['m@1.0.0']);
  });

  it('a version that was set aside, then ran, is left out where it is when the switch goes off again, said once at each start', async () => {
    const u = await rig.publish('m', '1.0.0', needing('1.0.0'));
    await restart();
    await rig.apply.apply('m', u);
    switches(F.GatewayMessageContent);
    await restart();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    expect(rig.apply.backupsOf('m')).toEqual([expect.stringMatching(/-waiting$/)]);
    switches(0);
    for (let i = 0; i < 2; i++) {
      await restart();
      expect(linesWith('is not loaded')).toEqual([`[ModuleLoader] m 1.0.0 is not loaded on this machine yet: ${OFF}`]);
      expect(row()).toEqual([['failed', u, `${OFF} No version of it runs there.`]]);
    }
  });

  it('a version that waits while the main database moves is applied once its switch is on, with no line about an older database', async () => {
    await rig.inPlace('m', '1.0.0');
    await rig.publish('m', '2.0.0', needing('2.0.0'));
    await restart();
    setView(2, 'BRAVO');
    await restart();
    switches(F.GatewayMessageContent);
    await restart();
    expect(rig.loaded()).toEqual(['m@2.0.0']);
    expect(linesWith('before the switch to BRAVO')).toEqual([]);
  });

  it('a pass still sees that the folder of a version left out in place was changed by hand', async () => {
    await inPlaceNeeding('1.0.0');
    await restart();
    fs.writeFileSync(path.join(rig.apply.state.source, 'm', 'index.js'), 'edited by hand');
    await rig.apply.pass();
    expect(linesWith('changed outside the bot')).toHaveLength(1);
  });

  it('a module of the image on a bot with a database is left out with no word of a record', async () => {
    rig.apply.writeTree(path.join(rig.apply.state.dist, 'm'), needing('1.0.0'));
    rig.newProcess();
    beginIntents(null);
    beginBootApplies();
    await loadModules();
    expect(rig.loaded()).toEqual([]);
    expect(rig.apply.entry('m')).toBeUndefined();
    expect(linesWith('Could not record why')).toEqual([]);
  });

  it('an update that waits keeps the row when the version in place is left out too, and the row says that nothing runs', async () => {
    await inPlaceNeeding('1.0.0');
    const u = await rig.publish('m', '2.0.0', needing('2.0.0', ['GuildPresences']));
    await restart();
    expect(rig.loaded()).toEqual([]);
    const presence = OFF.replace('MessageContent', 'GuildPresences').replace('Message Content', 'Presence');
    expect(row()).toEqual([['failed', u, `${presence} The previous version did not load either (${OFF}); no version of it runs there`]]);
    expect(waitsForRestart(row()[0][2] as string)).toBe(true);
    expect(rig.apply.entry('m')).toMatchObject({ waiting: { sha: u } });
  });

  it('NB145: a version in place that fails to load has that error in its row, and the next start that works clears it', async () => {
    const s = await rig.inPlace('m', '1.0.0');
    rig.code.set('m@1.0.0', { loadThrows: new Error('index.js threw: boom') });
    await restart();
    expect(rig.loaded()).toEqual([]);
    expect(row()).toEqual([['failed', s, 'index.js threw: boom; no version of it runs there']]);
    rig.code.delete('m@1.0.0');
    await restart();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    expect(row()).toEqual([['applied', s, null]]);
  });

  it('NB145: a version in place that does not compile while an update waits: the row of each start says that nothing runs, until it loads', async () => {
    await rig.inPlace('m', '1.0.0');
    const u = await rig.publish('m', '2.0.0', needing('2.0.0'));
    rig.compiles.results = [ownError('m')];
    await restart();
    expect(rig.loaded()).toEqual([]);
    expect(row()).toEqual([['failed', u, expect.stringMatching(/^Needs the MessageContent .+ The previous version did not load either \(.+\); no version of it runs there$/)]]);
    expect(rig.apply.entry('m')).toMatchObject({ waiting: { sha: u } });
    await restart();
    expect(rig.loaded()).toEqual([]);
    expect(rig.compiles.calls).toEqual([]);
    expect(row()).toEqual([['failed', u, `${OFF} No version of it runs there.`]]);
    changeEntry(entry => ({ ...entry, noCompile: null }));
    await restart();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    expect(row()).toEqual([['failed', u, OFF]]);
  });

  it('NB145: an update that waits at each start: no row says that nothing runs while the version in place starts, and one says so once it fails', async () => {
    await rig.inPlace('m', '1.0.0');
    const u = await rig.publish('m', '2.0.0', needing('2.0.0'));
    h.process += 1;
    await rig.boot();
    expect(row()).toEqual([['failed', u, OFF]]);
    await rig.turns();
    rig.code.set('m@1.0.0', { loadThrows: new Error('index.js threw: boom') });
    await restart();
    expect(rig.loaded()).toEqual([]);
    expect(row()).toEqual([['failed', u, `${OFF} The previous version did not load either (index.js threw: boom); no version of it runs there`]]);
  });

  it('a previous version that fails for another cause is marked for its next start, and reported with no intent', async () => {
    await rig.inPlace('m', '1.0.0');
    await restart();
    const u = await rig.publish('m', '2.0.0');
    rig.compiles.results = [ownError('m')];
    rig.code.set('m@1.0.0', { loadThrows: new Error('index.js threw: bang') });
    expect(await rig.apply.apply('m', u)).toMatchObject({ outcome: 'failed', kept: 'failed-too', previousError: 'index.js threw: bang' });
    expect(leftOutModules()).toEqual({ modules: ['m'], partOf: [] });
    expect(rig.apply.entry('m')).toMatchObject({ waiting: { sha: rig.apply.entry('m')!.sha } });
  });

  it('a change that could not be put in place after an update that failed: the row is that change\'s, with its reason', async () => {
    const s = await inPlaceNeeding('1.0.0');
    const u = await rig.publish('m', '2.0.0');
    rig.compiles.results = [ownError('m')];
    await rig.apply.apply('m', u);
    const v = await rig.publish('m', '3.0.0');
    const { error } = rig.apply.entry('m')!.failure!;
    changeEntry(entry => ({
      ...entry,
      status: { state: 'failed', sha: u, error, at: new Date().toISOString(), seq: 1 },
      applying: { from: s, to: v, backup: null, displaced: 'backups', tag: '1:ALPHA', version: '3.0.0', updatedBy: null },
    }));
    restoreModule('m', 'swap', 'EBUSY');
    await restart();
    expect(row()).toEqual([['failed', v, `EBUSY; the previous version did not load either (${OFF}); no version of it runs there`]]);
  });

  it('a first install that failed, put back by hand and later left out, has only the reason in its row', async () => {
    switches(F.GatewayMessageContent);
    const u = await rig.publish('m', '1.0.0', needing('1.0.0'));
    rig.code.set('m@1.0.0', { loadThrows: new Error('index.js threw: boom') });
    await restart();
    expect(row()).toEqual([['failed', u, 'index.js threw: boom; no version of it runs there']]);
    rig.apply.writeTree(path.join(rig.apply.state.source, 'm'), needing('1.0.0'));
    await rig.apply.pass();
    expect(rig.apply.entry('m')).toMatchObject({ sha: u });
    rig.apply.writeTree(path.join(rig.apply.state.build, 'm'), needing('1.0.0'));
    switches(0);
    await restart();
    await restart();
    expect(row()).toEqual([['failed', u, `${OFF} No version of it runs there.`]]);
  });

  it('an update that waited ends what the row says of the failed one before it', async () => {
    const s = await inPlaceNeeding('1.0.0');
    const u = await rig.publish('m', '2.0.0');
    rig.compiles.results = [ownError('m')];
    await rig.apply.apply('m', u);
    expect(await rig.apply.apply('m', await rig.publish('m', '3.0.0', needing('3.0.0', ['GuildVoiceStates'])))).toMatchObject({ reason: 'waiting' });
    const w = await rig.publish('m', '4.0.0');
    changeEntry(entry => ({ ...entry, applying: { from: s, to: w, backup: null, displaced: 'backups', tag: '1:ALPHA', version: '4.0.0', updatedBy: null } }));
    restoreModule('m', 'swap', 'EBUSY');
    await restart();
    expect(row()).toEqual([['failed', w, `EBUSY; the previous version did not load either (${OFF}); no version of it runs there`]]);
  });

  it('a failed update taken back while the previous version is left out: the row is that version\'s once it loads', async () => {
    const s = await inPlaceNeeding('1.0.0');
    const u = await rig.publish('m', '2.0.0');
    rig.compiles.results = [ownError('m')];
    await rig.apply.apply('m', u);
    await restart();
    await rig.apply.unpublish('m');
    expect(await rig.publish('m', '1.0.0', needing('1.0.0'))).toBe(s);
    switches(F.GatewayMessageContent);
    await restart();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    expect(row()).toEqual([['applied', s, null]]);
  });

  it('a start that finds the switch on forgets the reason of the start before', async () => {
    await inPlaceNeeding('1.0.0');
    await restart();
    switches(F.GatewayMessageContent);
    rig.code.set('m@1.0.0', { loadThrows: new Error('index.js threw: boom') });
    await restart();
    expect(leftOutModules()).toEqual({ modules: ['m'], partOf: [] });
  });
});

describe('the switches cannot be read', () => {
  it.each([
    ['a refused token', async () => { throw new Error('401: Unauthorized'); }, '401: Unauthorized'],
    ['an answer without the flags', async () => ({}), 'the answer holds no flags'],
  ])('%s: every module loads and its intent is asked for, and the log says that they could not be checked', async (_what, answer, cause) => {
    flags = answer;
    const u = await rig.publish('m', '1.0.0', needing('1.0.0'));
    await restart();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    expect(rig.requested).toContain(MessageContent);
    expect(row()).toEqual([['applied', u, null]]);
    expect(linesWith(UNREAD)).toEqual([`${UNREAD} (${cause}); no module is left out of this start for one that is off`]);
    expect(asked).toBe(1);
  });
});

describe('a start that adopts a session', () => {
  it('a version it has no mark for waits when the session lacks its intent, and the next restart loads it', async () => {
    const u = await rig.publish('m', '1.0.0', needing('1.0.0'));
    await handOver();
    expect(rig.loaded()).toEqual([]);
    expect(row()).toEqual([['failed', u, `${NEEDS} No version of it runs there.`]]);
    expect(rig.apply.entry('m')).toMatchObject({ sha: 'absent', failedSha: null, waiting: { sha: u } });
    expect(linesWith('is not loaded')).toEqual([`[Shared] m 1.0.0 from ALPHA is not loaded on this machine yet: ${NEEDS}`]);
    expect(leftOutModules()).toEqual({ modules: ['m'], partOf: [], reasons: [`m: ${NEEDS.slice(0, -1)}`] });
    expect(asked).toBe(0);
    switches(F.GatewayMessageContent);
    await restart();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    expect(row()).toEqual([['applied', u, null]]);
  });

  it('an update waits and the version that ran goes on running', async () => {
    const s = await rig.inPlace('m', '1.0.0');
    const u = await rig.publish('m', '2.0.0', needing('2.0.0'));
    await handOver();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    expect(rig.apply.live('m')).toEqual(moduleFiles('m', '1.0.0'));
    expect(rig.apply.entry('m')).toMatchObject({ sha: s, waiting: { sha: u } });
    expect(row()).toEqual([['failed', u, NEEDS]]);
  });

  it.each([
    ['names an older version', (entry: ModuleEntry): ModuleEntry => ({ ...entry, waiting: { sha: 'older', processId: 'p-1' } })],
    ['is gone', ({ waiting: _gone, ...entry }: ModuleEntry): ModuleEntry => entry],
  ])('the waiting mark %s: the version still waits', async (_what, change) => {
    await rig.inPlace('m', '1.0.0');
    const u = await rig.publish('m', '2.0.0', needing('2.0.0'));
    expect(await rig.apply.apply('m', u)).toMatchObject({ reason: 'waiting' });
    changeEntry(change);
    await handOver();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    expect(rig.apply.entry('m')).toMatchObject({ waiting: { sha: u } });
    expect(row()).toEqual([['failed', u, NEEDS]]);
  });

  it('a version whose intent the session has is loaded', async () => {
    session(Guilds, MessageContent);
    const u = await rig.publish('m', '1.0.0', needing('1.0.0'));
    await handOver();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    expect(row()).toEqual([['applied', u, null]]);
  });

  it('a version in place that the old process left out is left out again', async () => {
    const s = await inPlaceNeeding('1.0.0');
    await restart();
    await handOver();
    expect(rig.loaded()).toEqual([]);
    expect(row()).toEqual([['failed', s, `${NEEDS} No version of it runs there.`]]);
    expect(linesWith('[ModuleLoader] m 1.0.0 is not loaded on this machine yet')).toHaveLength(1);
  });

  it('an intent that is not privileged counts too', async () => {
    const u = await rig.publish('m', '1.0.0', needing('1.0.0', ['GuildVoiceStates']));
    await handOver();
    expect(rig.loaded()).toEqual([]);
    expect(row()).toEqual([['failed', u, 'Needs the GuildVoiceStates gateway intent this session did not request; restart the bot to load it. No version of it runs there.']]);
  });
});

describe('a module the database does not hold (a JSON bot, a module of the image)', () => {
  it('is left out with the reason in the log and the report, and no store record is written', async () => {
    const dir = path.join(rig.apply.state.dist, 'm');
    rig.apply.writeTree(dir, needing('1.0.0', ['GuildMembers']));
    rig.newProcess();
    beginIntents(null);
    expect(await loadModules()).toEqual([]);
    expect(rig.loaded()).toEqual([]);
    const reason = OFF.replace('MessageContent', 'GuildMembers').replace('Message Content', 'Server Members');
    expect(linesWith('is not loaded')).toEqual([`[ModuleLoader] m 1.0.0 is not loaded on this machine yet: ${reason}`]);
    expect(leftOutModules()).toEqual({ modules: ['m'], partOf: [], reasons: [`m: ${reason.slice(0, -1)}`] });
    expect(rig.apply.entry('m')).toBeUndefined();
    fs.rmSync(dir, { recursive: true });
    expect(leftOutModules()).toEqual({ modules: [], partOf: [] });

    rig.apply.writeTree(dir, needing('1.0.0', ['GuildMembers']));
    switches(F.GatewayGuildMembers);
    beginIntents(null);
    expect(await loadModules()).toEqual([GuildMembers]);
  });

  it('a boot whose applies did not begin (a refused database) writes nothing for a module of the store', async () => {
    await inPlaceNeeding('1.0.0');
    const before = rig.apply.entry('m');
    const rowBefore = row();
    rig.newProcess();
    beginIntents(null);
    await loadModules();
    expect(rig.loaded()).toEqual([]);
    expect(rig.apply.entry('m')).toEqual(before);
    expect(row()).toEqual(rowBefore);
  });
});

describe("the manager's report", () => {
  it('names every module left out first, then the reasons, one for the modules that share it', async () => {
    rig.apply.writeTree(path.join(rig.apply.state.dist, 'a'), { 'module.json': JSON.stringify({ ...JSON.parse(manifestOf('a', '1.0.0')), requiredIntents: ['MessageContent'] }) });
    rig.apply.writeTree(path.join(rig.apply.state.dist, 'b'), { 'module.json': JSON.stringify({ ...JSON.parse(manifestOf('b', '1.0.0')), requiredIntents: ['MessageContent'] }) });
    rig.newProcess();
    beginIntents(null);
    await loadModules();
    const sent = discordStateOf(JSON.parse(JSON.stringify({ state: 'online', leftOut: leftOutModules() })));
    expect(leftOutText(sent!.leftOut)).toBe(`Left out: a, b. a and b: ${OFF.slice(0, -1)}`);
  });
});
