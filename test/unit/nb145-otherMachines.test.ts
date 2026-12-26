import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB145: a module that no version of runs on this machine, on a bot with several machines. The real apply, pass, status
// rows and removeDeadCommands over scripted shared tables, a registry and a Discord of the test.

const h = vi.hoisted(() => ({
  running: null as null | { commands: any[] },
  onDiscord: [] as Array<{ id: string; name: string; type: number }>,
  deleted: [] as string[],
  /** Why a fetch fails; null while it works. */
  noFetch: null as string | null,
  /** Whether that lasts until the process ends. */
  untilRestart: true,
}));

vi.mock('fs', async orig => (await import('../helpers/forwardingFs')).forwardingFs(await orig<any>()));
vi.mock('../../src/bot/internalSetup/utils/moduleReloader', async orig => {
  const real = await orig<any>();
  const { reloaderMock } = await import('../helpers/nb6FakeLoader');
  return { ...real, ...reloaderMock };
});
vi.mock('../../src/bot/internalSetup/utils/sharedModules', async orig => {
  const real = await orig<any>();
  return { ...real, fetchModule: async (name: string, into: string) => (h.noFetch === null ? real.fetchModule(name, into) : { ok: false, cause: h.noFetch, ...(h.untilRestart ? { restart: true } : {}) }) };
});
vi.mock('../../src/bot/internalSetup/events/clientReady/registerCommands', async orig => ({ ...(await orig<any>()), isAutoCleanupEnabled: () => true }));
vi.mock('../../src/bot/internalSetup/utils/commandUtils', () => ({ reRegisterSlashCommands: async () => null }));
vi.mock('../../src/bot/internalSetup/utils/clientApplication', () => ({
  resolveClientApplication: async () => ({ commands: { fetch: async () => h.onDiscord, delete: async (id: string) => { h.deleted.push(id); } } }),
}));

import fs from 'fs';
import path from 'path';
import * as nodeIdentity from '../../src/bot/internalSetup/fleet/nodeIdentity';
import { getNodeName } from '../../src/bot/internalSetup/fleet/nodeName';
import { applyRig, reloaderFakes } from '../helpers/nb6ApplyRig';
import { clearLoadFailures } from '../../src/bot/internalSetup/utils/loadFailures';
import { beginBootApplies, bootCompileModules, bootLoadCheck, modulePassStep, publisherAnswer, recoverModuleApplies } from '../../src/bot/internalSetup/utils/moduleApply';
import { _resetModuleCrashes, closeWindow, countCrash, endStart, openWindow, startModule, startShaOf } from '../../src/bot/internalSetup/utils/moduleCrashes';
import { CHANGE_UNFINISHED, FETCH_FAILED, FETCH_NEEDS_RESTART, ModuleLoader } from '../../src/bot/internalSetup/utils/moduleLoader';
import { otherMachines, otherVersionsReason } from '../../src/bot/internalSetup/utils/moduleMachines';
import { getModuleRegistry } from '../../src/bot/internalSetup/utils/moduleRegistry';
import { commandsOf, markReloading, removeUnservedCommands, unmarkReloading } from '../../src/bot/internalSetup/utils/moduleReloader';
import { setStoppedServingHook } from '../../src/bot/internalSetup/utils/servingGate';
import { noneRuns, readStoreRecord, storeRecordPath, writeStoreRecord } from '../../src/bot/internalSetup/utils/sharedRecords';
import { setBackendKind } from '../helpers/backendKind';
import { setView } from '../helpers/nb6Mirror';
import { pgError } from '../helpers/sharedRows';

const rig = applyRig();
const files = (version: string) => ({ 'module.json': JSON.stringify({ name: 'm', version }) });
/** A copy loaded now, as the version of the entry. */
const module = (...names: string[]): any => ({ manifest: { name: 'm' }, sha: startShaOf('m'), commands: names.map(name => ({ name, description: 'd' })) });
const fakes = { ...reloaderFakes };
const client = {} as any;
const { getNodeId } = nodeIdentity;
const HERE = getNodeName();
/** The versions whose load fails on this machine. */
let broken: string[];
/** The commands of each version; `ask` for one that is not named. */
let commandsIn: Record<string, string[]>;
let seq = 0;

/** Another machine of the bot, and what its row says of the module; `running` is the version applied, or none after a failure, unless given. */
function machine(name: string, row?: { state: 'applied' | 'failed'; sha: string; error?: string; running?: string | null }, live = true): void {
  rig.state.rows.machines.set(name, { name, live });
  if (!row) return;
  const rows = rig.state.rows.moduleStatus.get('m') ?? new Map();
  rows.set(name, { node_name: name, sha: row.sha, state: row.state, error: row.error ?? null, at: '2026-11-07T10:00:00.000Z', process_id: `p-${name}`, seq: ++seq });
  rig.state.rows.moduleStatus.set('m', rows);
  rig.state.rows.setRunning(name, 'm', row.running === undefined ? (row.state === 'applied' ? row.sha : null) : row.running);
}
const kept = () => rig.state.lines.filter(l => l.startsWith('[Reloader] Kept the commands'));

/** Version one published and not loading here; nothing ran before it. */
async function firstInstallFails(before: (sha: string) => void) {
  const u = await rig.publish('m', files('1.0.0'));
  broken = ['1.0.0'];
  before(u);
  const result = await rig.apply('m', u);
  expect(result).toMatchObject({ outcome: 'failed', kept: 'none' });
  return { u, result };
}

beforeEach(async () => {
  clearLoadFailures();
  await rig.setup();
  const registry = getModuleRegistry();
  vi.spyOn(registry, 'getModule').mockImplementation(() => (h.running as any) ?? undefined);
  vi.spyOn(registry, 'getAllModules').mockImplementation(() => (h.running ? [h.running as any] : []));
  vi.spyOn(registry, 'unloadModule').mockImplementation(async () => { h.running = null; return true; });
  h.running = null;
  h.noFetch = null;
  h.untilRestart = true;
  await removeUnservedCommands(client);
  broken = [];
  commandsIn = {};
  h.onDiscord = ['ask', 'other'].map(name => ({ id: name, name, type: 1 }));
  h.deleted = [];
  const real = await vi.importActual<typeof import('../../src/bot/internalSetup/utils/moduleReloader')>('../../src/bot/internalSetup/utils/moduleReloader');
  reloaderFakes.unloadModuleUnmarked = (c, name) => real.unloadModuleUnmarked(c as any, name);
  reloaderFakes.loadModuleUnmarked = async (_client, name) => {
    const unloaded = h.running ? commandsOf(h.running as any) : [];
    const { version } = JSON.parse(rig.live('m')!['module.json'].toString());
    h.running = null;
    // A load that fails after its registration: its command reached Discord.
    if (broken.includes(version)) return { success: false, moduleName: name, error: `boom ${version}`, notRunning: true, unloaded: [...unloaded, ...commandsOf(module(...(commandsIn[version] ?? ['ask'])))] };
    h.running = module(...(commandsIn[version] ?? ['ask']));
    return { success: true, moduleName: name, late: false, unloaded };
  };
});
afterEach(async () => {
  Object.assign(reloaderFakes, fakes);
  clearLoadFailures();
  await rig.teardown();
});

describe('a first install that fails here', () => {
  it('another machine runs it: the commands stay, the log says where it runs, and so does the answer', async () => {
    const { result } = await firstInstallFails(u => machine('BRAVO', { state: 'applied', sha: u }));
    expect(h.deleted).toEqual([]);
    expect(kept()).toEqual(['[Reloader] Kept the commands of m on Discord (ask): m runs on BRAVO']);
    expect(result.elsewhere).toEqual({ here: HERE, runs: ['BRAVO'] });
    expect(publisherAnswer('install', 'm', '1.0.0', result).text).toBe(
      `m 1.0.0 was installed, but it failed to load on this machine (boom 1.0.0), so this machine keeps no copy of it. m runs on BRAVO and not on this machine (${HERE}). The other machines try it when they apply it, and the list from smdb appstore installed names each machine where it fails.`,
    );
    expect(rig.status('m').map(r => [r.node_name, r.error])).toContainEqual([HERE, 'boom 1.0.0; no version of it runs there']);
  });

  it('the only machine of the bot: the commands go, as before, and the answer names no other machine', async () => {
    const { result } = await firstInstallFails(() => undefined);
    expect(h.deleted).toEqual(['ask']);
    expect(result.elsewhere).toBeUndefined();
  });

  it('the other machine is down: the commands go', async () => {
    await firstInstallFails(u => machine('BRAVO', { state: 'applied', sha: u }, false));
    expect(h.deleted).toEqual(['ask']);
  });

  it('it failed on the other machine before: the commands go', async () => {
    await firstInstallFails(u => machine('BRAVO', { state: 'failed', sha: u, error: noneRuns('boom') }));
    expect(h.deleted).toEqual(['ask']);
  });

  it('the other machine has not applied it yet: the commands stay, and go at the pass after it failed there too', async () => {
    const { u } = await firstInstallFails(() => machine('BRAVO'));
    expect(h.deleted).toEqual([]);
    expect(kept()).toEqual(['[Reloader] Kept the commands of m on Discord (ask): BRAVO has not said yet whether the current version of m runs there']);
    await rig.pass();
    expect(h.deleted).toEqual([]);
    machine('BRAVO', { state: 'failed', sha: u, error: noneRuns('Needs an intent.') });
    await rig.pass();
    expect(h.deleted).toEqual(['ask']);
  });

  it('the other machine runs it, then stops: a pass removes the commands, and the reason is logged once for as long as it holds', async () => {
    const { u } = await firstInstallFails(sha => machine('BRAVO', { state: 'applied', sha }));
    await rig.pass();
    await rig.pass();
    expect(kept()).toHaveLength(1);
    machine('BRAVO', { state: 'applied', sha: u }, false);
    await rig.pass();
    expect(h.deleted).toEqual(['ask']);
    await rig.pass();
    expect(h.deleted).toEqual(['ask']);
  });

  it('the rows cannot be read: the commands stay, the log says why, and the next pass that reads them decides', async () => {
    rig.state.rows.fault = sql => (sql.startsWith('SELECT m.module, n.node_name') ? pgError('42501', 'permission denied for table shard_nodes') : undefined);
    const { result } = await firstInstallFails(() => undefined);
    expect(h.deleted).toEqual([]);
    expect(kept()).toEqual(["[Reloader] Kept the commands of m on Discord (ask): can't confirm whether another machine runs m (permission denied for table shard_nodes)"]);
    expect(result.elsewhere).toBeUndefined();
    rig.state.rows.fault = undefined;
    expect(await rig.pass()).toBe(true);
    expect(h.deleted).toEqual(['ask']);
  });

  it('then an uninstall: the commands go, since the database lists the module no more', async () => {
    await firstInstallFails(u => machine('BRAVO', { state: 'applied', sha: u }));
    await rig.unpublish('m');
    await rig.pass();
    expect(h.deleted).toEqual(['ask']);
  });
});

describe('an update after which no version runs here', () => {
  async function bothFail(before: (sha: string, old: string) => void) {
    const s = await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    broken = ['1.0.0', '2.0.0'];
    before(u, s);
    const result = await rig.apply('m', u);
    expect(result).toMatchObject({ outcome: 'failed', kept: 'failed-too' });
    return result;
  }

  it('the other machine still runs the version before it: the commands stay', async () => {
    const result = await bothFail((_u, s) => machine('BRAVO', { state: 'applied', sha: s }));
    expect(h.deleted).toEqual([]);
    expect(publisherAnswer('update', 'm', '2.0.0', result).text).toContain(`so this machine runs without m until a version loads. m runs on BRAVO and not on this machine (${HERE}). The other machines`);
  });

  it('the update failed there and the version before it came back: the commands stay', async () => {
    await bothFail((u, s) => machine('BRAVO', { state: 'failed', sha: u, error: 'boom', running: s }));
    expect(h.deleted).toEqual([]);
  });

  it('an earlier version failed there and the new one has not been tried: the commands stay', async () => {
    await bothFail((_u, s) => machine('BRAVO', { state: 'failed', sha: s, error: noneRuns('boom') }));
    expect(h.deleted).toEqual([]);
  });

  it('nothing runs there either: the commands go', async () => {
    await bothFail(u => machine('BRAVO', { state: 'failed', sha: u, error: noneRuns('boom') }));
    expect(h.deleted).toEqual(['ask']);
  });
});

describe('a copy that is unloaded while the module stays installed', () => {
  it('its folder set aside for a version that failed here: the commands stay while another machine runs it', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    machine('BRAVO', { state: 'applied', sha: s });
    expect(await rig.apply('m', 'absent', { displaced: 'superseded', keep: 'failed' })).toMatchObject({ outcome: 'applied' });
    expect(h.running).toBeNull();
    expect(h.deleted).toEqual([]);
  });

  it('this machine\'s own row does not count', async () => {
    await rig.inPlace('m', files('1.0.0'));
    rig.state.rows.machines.set(getNodeId(), { name: HERE, live: true });
    expect(rig.status('m')).toEqual([expect.objectContaining({ state: 'applied' })]);
    await rig.apply('m', 'absent', { displaced: 'superseded', keep: 'failed' });
    expect(h.deleted).toEqual(['ask']);
  });

  it('the version kept after an update failed is set aside by a pass: the row says that nothing runs', async () => {
    await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    broken = ['2.0.0'];
    expect(await rig.apply('m', u)).toMatchObject({ outcome: 'failed', kept: 'previous' });
    expect(rig.status('m')).toEqual([expect.objectContaining({ state: 'failed', sha: u, error: 'boom 2.0.0' })]);
    rig.writeTree(path.join(rig.state.source, 'm'), { 'extra.txt': 'changed by hand' });
    await rig.pass();
    expect(h.running).toBeNull();
    expect(rig.status('m')).toEqual([expect.objectContaining({ state: 'failed', sha: u, error: 'boom 2.0.0; no version of it runs there' })]);
  });

  it('uninstalled: the commands go', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    machine('BRAVO', { state: 'applied', sha: s });
    await rig.unpublish('m');
    expect(await rig.apply('m', 'absent')).toMatchObject({ outcome: 'applied' });
    expect(h.deleted).toEqual(['ask']);
  });

  it('a copy that runs on after a compile that failed: the row does not say that nothing runs', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    rig.writeTree(path.join(rig.state.source, 'm'), { 'extra.txt': 'changed by hand' });
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    expect(s).not.toBe(u);
    reloaderFakes.recompileTypeScript = async () => ({ success: false, error: 'tsc was killed', duration: 0, diagnostics: [] });
    expect(await rig.apply('m', u)).toMatchObject({ outcome: 'failed', kept: 'none' });
    expect(h.running).not.toBeNull();
    expect(rig.status('m')).toEqual([expect.objectContaining({ state: 'failed', error: 'tsc was killed' })]);
  });
});

describe('a version that waits for the restart', () => {
  it.each([[true, 'Needs an intent.'], [false, 'Needs an intent. No version of it runs there.']])('a copy with no version to go back to runs on (%s): the row says %s', async (runs, error) => {
    const u = await rig.publish('m', files('1.0.0'));
    if (runs) h.running = module('ask');
    reloaderFakes.loadModuleUnmarked = async (_client, name) => ({ success: false, moduleName: name, error: 'Needs an intent.', refused: 'intent' });
    expect(await rig.apply('m', u)).toMatchObject({ outcome: 'deferred', reason: 'waiting' });
    expect(rig.status('m')).toEqual([expect.objectContaining({ state: 'failed', error })]);
  });
});

/** What another machine that runs no version reads of this one: the rows are read under its node id. */
async function seenFrom(name: string) {
  rig.state.rows.machines.set(getNodeId(), { name: HERE, live: true });
  const id = vi.spyOn(nodeIdentity, 'getNodeId').mockReturnValue(`id-${name}`);
  const copy = h.running;
  h.running = null;
  try {
    return await otherMachines('m');
  } finally {
    h.running = copy;
    id.mockRestore();
  }
}

async function start(sha: string) {
  const begun = startModule('m', sha, '1.0.0', path.join(rig.state.source, 'm'));
  if (typeof begun === 'string') throw new Error(begun);
  return begun;
}

describe('the row of a machine whose version in place is held back', () => {
  /** The version in place stops the bot twice while it starts, and the bot starts again: it holds the version back. */
  async function held(sha: string) {
    for (const message of ['first stop', 'second stop']) {
      _resetModuleCrashes();
      const begun = await start(sha);
      openWindow(begun);
      countCrash(new Error(message));
      closeWindow(begun);
    }
    _resetModuleCrashes();
    recoverModuleApplies();
    h.running = null;
    await rig.pass();
  }
  function seenFromBravo() {
    return seenFrom('BRAVO');
  }

  it('says that nothing runs there, so another machine does not count it', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    await held(s);
    expect(rig.status('m')).toEqual([expect.objectContaining({ state: 'failed', sha: s, error: 'the bot stopped twice while it was starting it (second stop); no version of it runs there' })]);
    expect(await seenFromBravo()).toBeNull();
  });

  it('after an update that failed there: the row stays the one of that update, so the machine does not count as one that has not tried it', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    broken = ['2.0.0'];
    expect(await rig.apply('m', u)).toMatchObject({ outcome: 'failed', kept: 'previous' });
    await held(s);
    expect(rig.status('m')).toEqual([expect.objectContaining({ sha: u, error: 'boom 2.0.0; the previous version did not load either (the bot stopped twice while it was starting it (second stop)); no version of it runs there' })]);
    expect(await seenFromBravo()).toBeNull();
  });

  it('after an update that failed there and was then taken back: the row is that of the held version, so the machine keeps no command alive', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    broken = ['2.0.0'];
    await rig.apply('m', u);
    await held(s);
    expect(await rig.publish('m', files('1.0.0'))).toBe(s);
    await rig.pass();
    expect(rig.status('m')).toEqual([expect.objectContaining({ state: 'failed', sha: s, running: null, error: 'the bot stopped twice while it was starting it (second stop); no version of it runs there' })]);
    expect(await seenFromBravo()).toBeNull();
    _resetModuleCrashes();
    recoverModuleApplies();
    await rig.pass();
    expect(await seenFromBravo()).toBeNull();
  });

  it('uninstalled and installed again by another machine while this one was down: the pass writes the row of the held version', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    await held(s);
    await rig.unpublish('m');
    expect(await rig.publish('m', files('1.0.0'))).toBe(s);
    expect(await seenFromBravo()).toEqual({ runs: [], unreported: [HERE] });
    await rig.pass();
    expect(rig.status('m')).toEqual([expect.objectContaining({ state: 'failed', sha: s, running: null, error: 'the bot stopped twice while it was starting it (second stop); no version of it runs there' })]);
    expect(await seenFromBravo()).toBeNull();
  });

  it('held first, then an update that fails, then taken back at a boot: the row says the same', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    await held(s);
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    broken = ['2.0.0'];
    expect(await rig.apply('m', u)).toMatchObject({ outcome: 'failed', kept: 'held' });
    expect(await rig.publish('m', files('1.0.0'))).toBe(s);
    beginBootApplies();
    await rig.pass();
    expect(rig.status('m')).toEqual([expect.objectContaining({ state: 'failed', sha: s, running: null, error: 'the bot stopped twice while it was starting it (second stop); no version of it runs there' })]);
    expect(await seenFromBravo()).toBeNull();
  });

  it('a module held on the other machine and failing here: the commands go', async () => {
    await firstInstallFails(u => machine('BRAVO', { state: 'failed', sha: u, error: noneRuns('the bot stopped twice while it was starting it (boom)') }));
    expect(h.deleted).toEqual(['ask']);
  });
});

describe('an update that waits for the restart, and a version in place that is not loaded', () => {
  const NEEDS = 'Needs an intent.';
  /** Version 2.0.0 is refused for an intent, with `running` as this machine's copy of version 1.0.0. */
  async function waits(running: boolean) {
    const s = await rig.inPlace('m', files('1.0.0'));
    if (!running) h.running = null;
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    reloaderFakes.loadModuleUnmarked = async (_client, name) => ({ success: false, moduleName: name, error: NEEDS, refused: 'intent' });
    expect(await rig.apply('m', u)).toMatchObject({ outcome: 'deferred', reason: 'waiting' });
    return { s, u };
  }

  it('no copy runs when the update is refused: the row says so, and a reload of the version in place that works clears it', async () => {
    const { s, u } = await waits(false);
    expect(rig.status('m')).toEqual([expect.objectContaining({ state: 'failed', sha: u, error: 'Needs an intent. No version of it runs there.' })]);
    await endStart(await start(s), 'ok');
    expect(rig.status('m')).toEqual([expect.objectContaining({ state: 'failed', sha: u, error: NEEDS })]);
    expect(rig.entry('m')!.waiting).toMatchObject({ sha: u });
  });

  it('the version in place fails at a reload: the update still waits, no pass tries it, and the row speaks of both', async () => {
    const { s, u } = await waits(true);
    expect(rig.status('m')).toEqual([expect.objectContaining({ sha: u, error: NEEDS })]);
    h.running = null;
    await endStart(await start(s), { failed: new Error('boom') });
    const both = [expect.objectContaining({ state: 'failed', sha: u, error: 'Needs an intent. The previous version did not load either (boom); no version of it runs there' })];
    expect(rig.status('m')).toEqual(both);
    expect(rig.entry('m')!.waiting).toMatchObject({ sha: u });
    let loads = 0;
    reloaderFakes.loadModuleUnmarked = async (_client, name) => { loads++; return { success: false, moduleName: name, error: NEEDS, refused: 'intent' }; };
    await rig.pass();
    expect(loads).toBe(0);
    expect(rig.status('m')).toEqual(both);
  });

  it('the update is taken back while nothing runs: the next start of the version in place that works clears the row', async () => {
    const { s } = await waits(false);
    await rig.unpublish('m');
    expect(await rig.publish('m', files('1.0.0'))).toBe(s);
    await rig.pass();
    await endStart(await start(s), 'ok');
    expect(rig.status('m')).toEqual([expect.objectContaining({ state: 'applied', sha: s, error: null })]);
    expect(rig.entry('m')!.waiting).toBeUndefined();
  });
});

describe('the row of a machine whose version in place fails to load at a reload', () => {
  it('says that nothing runs there, and is applied again once a reload works', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    await endStart(await start(s), { failed: new Error('boom') });
    expect(rig.status('m')).toEqual([expect.objectContaining({ state: 'failed', sha: s, error: 'boom; no version of it runs there' })]);
    await endStart(await start(s), 'ok');
    expect(rig.status('m')).toEqual([expect.objectContaining({ state: 'applied', sha: s, error: null })]);
  });

  it('in a process that stopped serving the row stays as it is', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    const begun = await start(s);
    setStoppedServingHook(() => true);
    try {
      await endStart(begun, { failed: new Error('stopped') });
    } finally {
      setStoppedServingHook(null);
    }
    expect(rig.entry('m')!.status).toBeNull();
    expect(rig.status('m')).toEqual([expect.objectContaining({ state: 'applied', sha: s })]);
  });

  it('start-up code that fails leaves the module loaded, and the row as it is', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    await endStart(await start(s), { rejected: new Error('boom') });
    expect(rig.status('m')).toEqual([expect.objectContaining({ state: 'applied', sha: s })]);
  });
});

describe('an update that drops a command', () => {
  /** Version 2.0.0, without the command old, applied here where version 1.0.0 ran. */
  async function dropsOld(before: (sha: string, old: string) => void = () => undefined) {
    commandsIn = { '1.0.0': ['ask', 'old'], '2.0.0': ['ask'] };
    h.onDiscord = ['ask', 'old'].map(name => ({ id: name, name, type: 1 }));
    const s = await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    before(u, s);
    expect(await rig.apply('m', u)).toMatchObject({ outcome: 'applied' });
    return { s, u };
  }

  it('the update failed on the other machine, which kept the version before it: the command stays, and goes at the pass after that machine runs the current version', async () => {
    const { u } = await dropsOld((sha, s) => machine('BRAVO', { state: 'failed', sha, error: 'boom', running: s }));
    expect(h.deleted).toEqual([]);
    expect(kept()).toEqual(['[Reloader] Kept the commands of m on Discord (old): another version of m runs on BRAVO']);
    await rig.pass();
    expect(h.deleted).toEqual([]);
    machine('BRAVO', { state: 'applied', sha: u });
    await rig.pass();
    expect(h.deleted).toEqual(['old']);
    expect(h.running!.commands.map(c => c.name)).toEqual(['ask']);
  });

  it('the other machine has not applied the update yet: the command stays', async () => {
    await dropsOld((_u, s) => machine('BRAVO', { state: 'applied', sha: s }));
    expect(h.deleted).toEqual([]);
  });

  it.each([
    ['runs the update too', (u: string) => machine('BRAVO', { state: 'applied', sha: u })],
    ['runs no version of it', (u: string) => machine('BRAVO', { state: 'failed', sha: u, error: noneRuns('boom') })],
    ['is down', (u: string, s: string) => machine('BRAVO', { state: 'failed', sha: u, error: 'boom', running: s }, false)],
    ['does not exist', () => undefined],
  ])('the other machine %s: the command goes at once', async (_what, before) => {
    await dropsOld(before);
    expect(h.deleted).toEqual(['old']);
  });
});

describe('the version that this machine\'s row says it runs', () => {
  const row = () => rig.status('m').map(r => [r.state, r.sha, r.running]);

  it('follows an update that works, and one that fails and puts the version before it back', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    expect(row()).toEqual([['applied', s, s]]);
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    broken = ['2.0.0'];
    await rig.apply('m', u);
    expect(row()).toEqual([['failed', u, s]]);
    expect(await seenFrom('BRAVO')).toEqual({ runs: [HERE], unreported: [] });
  });

  it('is none after a start that failed, and the version again after one that works', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    const copy = h.running;
    h.running = null;
    await endStart(await start(s), { failed: new Error('boom') });
    expect(row()).toEqual([['failed', s, null]]);
    h.running = copy;
    await endStart(await start(s), 'ok');
    expect(row()).toEqual([['applied', s, s]]);
  });

  it('an update that failed and is taken back while the version before it runs: the row is that version\'s, applied', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    broken = ['2.0.0'];
    await rig.apply('m', u);
    expect(await rig.publish('m', files('1.0.0'))).toBe(s);
    expect(row()).toEqual([['failed', u, s]]);
    await rig.pass();
    expect(row()).toEqual([['applied', s, s]]);
    expect(rig.entry('m')).not.toHaveProperty('failure');
  });

  it('an update that failed and is taken back at a boot: the start of the version in place writes the row, not the pass before it', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    broken = ['2.0.0'];
    await rig.apply('m', u);
    expect(await rig.publish('m', files('1.0.0'))).toBe(s);
    const copy = h.running;
    h.running = null;
    beginBootApplies();
    await rig.pass();
    expect(row()).toEqual([['failed', u, null]]);
    h.running = copy;
    await endStart(await start(s), 'ok');
    expect(row()).toEqual([['applied', s, s]]);
  });

  it('is the entry\'s version when the loader reads the files', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    const loaded = await new ModuleLoader().loadModule({ name: 'm', version: '1.0.0' } as any, path.join(rig.state.source, 'm'));
    expect(loaded.sha).toBe(s);
  });

  it('a pass corrects the row when the copy is gone with no answer of an apply, but not while a reload holds the module', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    h.running = null;
    markReloading('m');
    try {
      await rig.pass();
      expect(row()).toEqual([['applied', s, s]]);
    } finally {
      unmarkReloading('m');
    }
    await rig.pass();
    expect(row()).toEqual([['failed', s, null]]);
    expect(rig.status('m')[0].error).toBe('it is not loaded; no version of it runs there');
  });

  it('is written once the boot has loaded its modules, before any command is registered', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    const copy = h.running;
    h.running = null;
    await rig.pass();
    expect(row()).toEqual([['failed', s, null]]);
    beginBootApplies();
    await bootCompileModules();
    h.running = copy;
    await bootLoadCheck([]);
    expect(row()).toEqual([['applied', s, s]]);
  });

  it('a pass names an update whose start-up code still runs as the version that runs, before the row says applied', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    const load = reloaderFakes.loadModuleUnmarked;
    reloaderFakes.loadModuleUnmarked = async (c, name) => ({ ...(await load(c, name)), late: true });
    expect(await rig.apply('m', u)).toMatchObject({ outcome: 'loaded' });
    await rig.pass();
    expect(row()).toEqual([['applied', s, u]]);
  });

  it('a machine that runs a version with no row of its own gets one at the pass', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    rig.state.rows.moduleStatus.delete('m');
    await rig.pass();
    expect(row()).toEqual([['applied', s, s]]);
  });
});

describe('the row of a version that failed here', () => {
  const row = () => rig.status('m').map(r => [r.state, r.sha, r.running, r.error]);
  /** The versions whose load was tried. */
  let tried: string[];
  beforeEach(() => {
    tried = [];
    const load = reloaderFakes.loadModuleUnmarked;
    reloaderFakes.loadModuleUnmarked = async (c, name) => {
      tried.push(JSON.parse(rig.live('m')!['module.json'].toString()).version);
      return load(c, name);
    };
  });

  /** Version 1.0.0 runs here and version 2.0.0 failed. */
  async function updateFails() {
    const s = await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    broken = ['2.0.0'];
    expect(await rig.apply('m', u)).toMatchObject({ outcome: 'failed', kept: 'previous' });
    tried = [];
    return { s, u };
  }

  it.each([['fails again', true], ['loads this time', false]])('the update is taken back, then the same bytes are published again: it is tried again, and it %s', async (_what, again) => {
    const { s, u } = await updateFails();
    await rig.publish('m', files('1.0.0'));
    await rig.pass();
    expect(row()).toEqual([['applied', s, s, null]]);
    expect(rig.entry('m')).toMatchObject({ failedSha: null, retryAt: null });
    expect(tried).toEqual([]);
    if (!again) broken = [];
    expect(await rig.publish('m', files('2.0.0'), '2.0.0')).toBe(u);
    await rig.pass();
    expect(tried[0]).toBe('2.0.0');
    expect(row()).toEqual([again ? ['failed', u, s, 'boom 2.0.0'] : ['applied', u, u, null]]);
    expect(await seenFrom('BRAVO')).toEqual({ runs: [HERE], unreported: [] });
    tried = [];
    await rig.pass();
    expect(tried).toEqual([]);
  });

  it('an update whose compile ended with no answer is taken back, then published again: it is tried at once', async () => {
    await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    const compile = reloaderFakes.recompileTypeScript;
    let compiles = 0;
    reloaderFakes.recompileTypeScript = async () => (++compiles === 1 ? { success: false, error: 'tsc was killed', duration: 0, diagnostics: [] } : { success: true, duration: 0, diagnostics: [] });
    expect(await rig.apply('m', u)).toMatchObject({ outcome: 'failed', kept: 'previous' });
    reloaderFakes.recompileTypeScript = compile;
    await rig.publish('m', files('1.0.0'));
    await rig.pass();
    expect(await rig.publish('m', files('2.0.0'), '2.0.0')).toBe(u);
    await rig.pass();
    expect(row()).toEqual([['applied', u, u, null]]);
  });

  it('start-up code that failed after a start that did not load the version: a pass leaves the row with its error', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    const copy = h.running;
    h.running = null;
    await endStart(await start(s), { failed: new Error('boom') });
    h.running = copy;
    await endStart(await start(s), { rejected: new Error('no channel') });
    await rig.pass();
    expect(row()).toEqual([['failed', s, s, 'no channel']]);
  });

  it('uninstalled and installed again by another machine while this one was down: a pass writes the row of the version that failed, and does not try it', async () => {
    const { u } = await firstInstallFails(() => undefined);
    tried = [];
    await rig.unpublish('m');
    expect(await rig.publish('m', files('1.0.0'))).toBe(u);
    expect(await seenFrom('BRAVO')).toEqual({ runs: [], unreported: [HERE] });
    await rig.pass();
    expect(tried).toEqual([]);
    expect(row()).toEqual([['failed', u, null, 'boom 1.0.0; no version of it runs there']]);
    expect(await seenFrom('BRAVO')).toBeNull();
  });

  it('the same with the version before it running here, and with that one not loaded', async () => {
    const { s, u } = await updateFails();
    rig.state.rows.moduleStatus.delete('m');
    await rig.pass();
    expect(row()).toEqual([['failed', u, s, 'boom 2.0.0']]);
    h.running = null;
    await rig.pass();
    expect(row()).toEqual([['failed', u, null, 'boom 2.0.0; the previous version did not load either (it is not loaded); no version of it runs there']]);
  });

  it.each([[true, 'Needs an intent.'], [false, 'Needs an intent. The previous version did not load either (it is not loaded); no version of it runs there']])('a version that waits for the restart (the one before it runs: %s) gets its row again', async (runs, error) => {
    const s = await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    reloaderFakes.loadModuleUnmarked = async (_client, name) => ({ success: false, moduleName: name, error: 'Needs an intent.', refused: 'intent' });
    await rig.apply('m', u);
    if (!runs) h.running = null;
    rig.state.rows.moduleStatus.delete('m');
    await rig.pass();
    expect(row()).toEqual([['failed', u, runs ? s : null, error]]);
  });

  it('a version whose compile ended with no answer waits for its next try with its row; another version published meanwhile is tried at once', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    const compile = reloaderFakes.recompileTypeScript;
    let compiles = 0;
    reloaderFakes.recompileTypeScript = async () => (++compiles === 1 ? { success: false, error: 'tsc was killed', duration: 0, diagnostics: [] } : { success: true, duration: 0, diagnostics: [] });
    expect(await rig.apply('m', u)).toMatchObject({ outcome: 'failed', kept: 'previous' });
    reloaderFakes.recompileTypeScript = compile;
    tried = [];
    rig.state.rows.moduleStatus.delete('m');
    await rig.pass();
    expect(tried).toEqual([]);
    expect(row()).toEqual([['failed', u, s, 'tsc was killed']]);
    const v = await rig.publish('m', files('3.0.0'), '3.0.0');
    await rig.pass();
    expect(tried).toEqual(['3.0.0']);
    expect(row()).toEqual([['applied', v, v, null]]);
  });
});

describe('the commands that only a version that failed here has', () => {
  async function updateFails(other: (u: string, s: string) => void) {
    commandsIn = { '1.0.0': ['ask'], '2.0.0': ['ask', 'new'] };
    h.onDiscord = ['ask', 'new'].map(name => ({ id: name, name, type: 1 }));
    const s = await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    broken = ['2.0.0'];
    other(u, s);
    expect(await rig.apply('m', u)).toMatchObject({ outcome: 'failed', kept: 'previous' });
    expect(h.deleted).toEqual([]);
    return { s, u };
  }

  it.each([
    ['failed on every machine', 'boom'],
    ['failed here, and the other machine tries it again later', `${FETCH_FAILED} (timeout); the machine tries again at every check`],
  ])('the update %s: a pass deletes them, and those of the version that runs stay', async (_what, error) => {
    await updateFails((u, s) => machine('BRAVO', { state: 'failed', sha: u, error, running: s }));
    await rig.pass();
    expect(h.deleted).toEqual(['new']);
  });

  it('another machine runs the update: they stay, and go at the pass after it runs none', async () => {
    const { u } = await updateFails(sha => machine('BRAVO', { state: 'applied', sha }));
    await rig.pass();
    expect(h.deleted).toEqual([]);
    expect(kept()).toEqual(['[Reloader] Kept the commands of m on Discord (new): another version of m runs on BRAVO']);
    machine('BRAVO', { state: 'failed', sha: u, error: noneRuns('boom') });
    await rig.pass();
    expect(h.deleted).toEqual(['new']);
  });

  it('another machine runs the same version before it and has not tried the update: they stay, and go at the pass after the update failed there', async () => {
    const { u, s } = await updateFails((_u, old) => machine('BRAVO', { state: 'applied', sha: old }));
    await rig.pass();
    expect(h.deleted).toEqual([]);
    expect(kept()).toEqual(['[Reloader] Kept the commands of m on Discord (new): BRAVO has not said yet whether the current version of m runs there']);
    expect(await otherVersionsReason()).toContain('has not said yet whether their current version runs there: m');
    machine('BRAVO', { state: 'failed', sha: u, error: 'boom', running: s });
    await rig.pass();
    expect(h.deleted).toEqual(['new']);
    expect(await otherVersionsReason()).toBeNull();
  });
});

describe('a version that this machine could not fetch, or whose change it could not finish', () => {
  const row = () => rig.status('m').map(r => [r.state, r.sha, r.running, r.error]);
  const DISK = 'syncing the folder /data failed (EIO)';
  const UNFETCHED = `${FETCH_NEEDS_RESTART} (${DISK})`;
  const again = (cause: string) => `${FETCH_FAILED} (${cause}); the machine tries again at every check`;
  const fetchLines = () => rig.state.lines.filter(l => l.includes('is not loaded on this machine yet'));

  it('no fetch is trusted, at a first install: the row says so and the other machines have their answer; after the restart the version is applied', async () => {
    const u = await rig.publish('m', files('1.0.0'));
    h.noFetch = DISK;
    expect(await rig.apply('m', u)).toMatchObject({ outcome: 'deferred', reason: 'fetch', restart: true });
    expect(await seenFrom('BRAVO')).toEqual({ runs: [], unreported: [HERE] });
    await rig.pass();
    expect(row()).toEqual([['failed', u, null, noneRuns(UNFETCHED)]]);
    expect(await seenFrom('BRAVO')).toBeNull();
    const { seq: sent } = rig.status('m')[0];
    await rig.pass();
    expect(rig.status('m')[0].seq).toBe(sent);
    h.noFetch = null;
    await rig.pass();
    expect(row()).toEqual([['applied', u, u, null]]);
  });

  it('no fetch is trusted, at a first install that is uninstalled again: nothing of it stays in the record', async () => {
    await rig.publish('m', files('1.0.0'));
    h.noFetch = DISK;
    await rig.pass();
    expect(rig.entry('m')).toMatchObject({ sha: 'absent', failedSha: null, retryAt: null });
    await rig.unpublish('m');
    await rig.pass();
    expect(rig.entry('m')).toBeUndefined();
  });

  it.each([
    [true, UNFETCHED],
    [false, `${UNFETCHED}; the previous version did not load either (it is not loaded); no version of it runs there`],
  ])('no fetch is trusted, at an update (the version before it runs: %s): the row is that of the update', async (runs, error) => {
    const s = await rig.inPlace('m', files('1.0.0'));
    if (!runs) h.running = null;
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    h.noFetch = DISK;
    await rig.pass();
    expect(row()).toEqual([['failed', u, runs ? s : null, error]]);
    await rig.publish('m', files('1.0.0'));
    await rig.pass();
    expect(row()[0].slice(0, 3)).toEqual(runs ? ['applied', s, s] : ['failed', s, null]);
  });

  it('a fetch fails at every pass, at a first install: the version is tried each time, the row and one log line say why, and the other machines have their answer', async () => {
    const u = await rig.publish('m', files('1.0.0'));
    h.untilRestart = false;
    h.noFetch = 'the read timed out';
    await rig.pass();
    expect(row()).toEqual([['failed', u, null, noneRuns(again('the read timed out'))]]);
    expect(await seenFrom('BRAVO')).toBeNull();
    const { seq: sent } = rig.status('m')[0];
    await rig.pass();
    expect(rig.status('m')[0].seq).toBe(sent);
    expect(fetchLines()).toEqual([`[Shared] m 1.0.0 is not loaded on this machine yet: ${again('the read timed out')}`]);
    h.noFetch = null;
    await rig.pass();
    expect(row()).toEqual([['applied', u, u, null]]);
    expect(fetchLines()).toHaveLength(1);
  });

  it('a fetch fails for another cause at the next pass: the row and the log give the new one', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    h.untilRestart = false;
    h.noFetch = 'the read timed out';
    await rig.pass();
    expect(row()).toEqual([['failed', u, s, again('the read timed out')]]);
    h.noFetch = DISK;
    h.untilRestart = true;
    await rig.pass();
    expect(row()).toEqual([['failed', u, s, UNFETCHED]]);
    expect(fetchLines()).toEqual([again('the read timed out'), UNFETCHED].map(error => `[Shared] m 2.0.0 is not loaded on this machine yet: ${error}`));
  });

  it('a version whose compile gave no answer cannot be fetched at its next try: the row gives the fetch', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    const compile = reloaderFakes.recompileTypeScript;
    let compiles = 0;
    reloaderFakes.recompileTypeScript = async () => (++compiles === 1 ? { success: false, error: 'tsc was killed', duration: 0, diagnostics: [] } : { success: true, duration: 0, diagnostics: [] });
    expect(await rig.apply('m', u)).toMatchObject({ outcome: 'failed', kept: 'previous' });
    reloaderFakes.recompileTypeScript = compile;
    h.untilRestart = false;
    h.noFetch = 'the read timed out';
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 11 * 60_000);
    await rig.pass();
    clock.mockRestore();
    expect(row()).toEqual([['failed', u, s, again('the read timed out')]]);
  });

  it('a version could not be fetched, then arrives and fails to load: the row gives that failure', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    h.untilRestart = false;
    h.noFetch = 'the read timed out';
    await rig.pass();
    h.noFetch = null;
    broken = ['2.0.0'];
    await rig.pass();
    expect(row()).toEqual([['failed', u, s, 'boom 2.0.0']]);
  });

  it('a version that waited for the restart cannot be fetched after it, and the one before it is not loaded: the row gives the fetch', async () => {
    await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    reloaderFakes.loadModuleUnmarked = async (_client, name) => ({ success: false, moduleName: name, error: 'Needs an intent.', refused: 'intent' });
    expect(await rig.apply('m', u)).toMatchObject({ outcome: 'deferred', reason: 'waiting' });
    const read = readStoreRecord();
    if (!read.ok) throw new Error(read.reason);
    read.record.modules.m.waiting!.processId = 'the one before the restart';
    writeStoreRecord(read.record);
    for (const name of rig.backupsOf('m')) fs.rmSync(path.join(rig.state.backups, name), { recursive: true, force: true });
    h.running = null;
    h.noFetch = DISK;
    await rig.pass();
    expect(row()).toEqual([['failed', u, null, `${UNFETCHED}; the previous version did not load either (it is not loaded); no version of it runs there`]]);
  });

  it('a version that could not be fetched is put in place by hand: a later failure of its start-up code stays in the row', async () => {
    const u = await rig.publish('m', files('1.0.0'));
    h.noFetch = DISK;
    await rig.pass();
    rig.writeTree(path.join(rig.state.source, 'm'), files('1.0.0'));
    await rig.pass();
    expect(row()).toEqual([['failed', u, null, noneRuns('it is not loaded')]]);
    await endStart(await start(u), { failed: new Error('boom') });
    h.running = module('ask');
    await endStart(await start(u), { rejected: new Error('no channel') });
    await rig.pass();
    expect(row()).toEqual([['failed', u, u, 'no channel']]);
  });

  /** From `armed` on, a rename to a path that `refuses` names throws. */
  function refuseRename(refuses: (to: string) => boolean) {
    const state = { armed: false };
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (state.armed && refuses(String(to))) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      rename(from, to);
    });
    return state;
  }
  const NEXT_START = "[Shared] Could not bring the module m up to date (ENOSPC: no space left on device); this machine applies the database's current version of m after the bot's next start";

  it.each([['a first install', false], ['an update', true]])('%s fails and putting back what was there throws: the row says that the change is not finished, no pass tries it, and the next start finishes it', async (_what, update) => {
    const s = update ? await rig.inPlace('m', files('1.0.0')) : null;
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    broken = ['2.0.0'];
    const disk = refuseRename(to => /m-\d+-failed$/.test(to));
    disk.armed = true;
    await rig.pass();
    expect(rig.state.lines).toContain(NEXT_START);
    expect(row()).toEqual([['failed', u, null, noneRuns(CHANGE_UNFINISHED)]]);
    expect(rig.entry('m')!.applying).toMatchObject({ to: u });
    expect(await seenFrom('BRAVO')).toBeNull();
    disk.armed = false;
    await rig.pass();
    expect(rig.entry('m')!.applying).toMatchObject({ to: u });
    _resetModuleCrashes();
    recoverModuleApplies();
    expect(rig.entry('m')?.sha).toBe(s ?? undefined);
  });

  it.each([
    ['its files cannot be put in place', (to: string) => path.resolve(to) === path.resolve(rig.state.source, 'm'), 'ENOSPC: no space left on device'],
    ['it fails to load and putting back what was there throws', (to: string) => /m-\d+-failed$/.test(to), CHANGE_UNFINISHED],
  ])('a first install whose fetch fails, then works, and %s: the row gives the new reason', async (_what, refuses, error) => {
    const u = await rig.publish('m', files('1.0.0'));
    h.untilRestart = false;
    h.noFetch = 'the read timed out';
    await rig.pass();
    expect(row()).toEqual([['failed', u, null, noneRuns(again('the read timed out'))]]);
    h.noFetch = null;
    broken = ['1.0.0'];
    refuseRename(refuses).armed = true;
    await rig.pass();
    expect(row()).toEqual([['failed', u, null, noneRuns(error)]]);
    const { seq: sent } = rig.status('m')[0];
    await rig.pass();
    expect(rig.status('m')[0].seq).toBe(sent);
  });

  it('the main database switched and the version of the new one cannot be fetched: the row says so, also when it could not be written at first', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    rig.state.rows.moduleStatus.delete('m');
    setView(2, 'BRAVO');
    h.untilRestart = false;
    h.noFetch = 'the read timed out';
    rig.state.rows.fault = sql => (sql.startsWith('INSERT INTO smdb_data.shared_module_status') ? pgError('57014', 'canceling statement due to statement timeout') : undefined);
    await modulePassStep({ tag0: '2:BRAVO' });
    expect(row()).toEqual([]);
    rig.state.rows.fault = undefined;
    await modulePassStep({ tag0: '2:BRAVO' });
    expect(row()).toEqual([['failed', u, s, again('the read timed out')]]);
    expect(rig.entry('m')).toMatchObject({ sha: s, main: '1:ALPHA' });
    h.noFetch = null;
    await modulePassStep({ tag0: '2:BRAVO' });
    expect(row()).toEqual([['applied', u, u, null]]);
    expect(rig.entry('m')).toMatchObject({ sha: u, main: '2:BRAVO' });
  });

  it('the main database switched and the change to the version of the new one cannot be finished: the row says so', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    setView(2, 'BRAVO');
    broken = ['2.0.0'];
    refuseRename(to => /m-\d+-failed$/.test(to)).armed = true;
    await modulePassStep({ tag0: '2:BRAVO' });
    expect(row()).toEqual([['failed', u, null, noneRuns(CHANGE_UNFINISHED)]]);
    expect(rig.entry('m')).toMatchObject({ sha: s, main: '1:ALPHA', applying: { to: u } });
  });

  it('an update fails to load and recording the version put back throws: the log says that the update is not tried again, and no pass tries it', async () => {
    await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    broken = ['2.0.0'];
    const disk = refuseRename(to => path.resolve(to) === path.resolve(storeRecordPath()));
    const load = reloaderFakes.loadModuleUnmarked;
    const tried: boolean[] = [];
    reloaderFakes.loadModuleUnmarked = async (c, name) => {
      const loaded = await load(c, name);
      tried.push(loaded.success);
      disk.armed = loaded.success;
      return loaded;
    };
    await rig.pass();
    disk.armed = false;
    expect(rig.entry('m')).toMatchObject({ failedSha: u, applying: null });
    expect(rig.state.lines).toContain('[Shared] Could not bring the module m up to date (ENOSPC: no space left on device); this machine does not try 2.0.0 again until m is updated, or uninstalled and installed again');
    await rig.pass();
    expect(tried).toEqual([false, true]);
  });

  it('the database cancels the fetch after another time at each pass: one log line, and the row is written once', async () => {
    const u = await rig.publish('m', files('1.0.0'));
    let elapsedMs = 1_000;
    (rig.state.pg.backend as any).sharedRead = async () => ({ kind: 'failed', detail: 'canceling statement', timeout: { bytes: 3000, elapsedMs: elapsedMs += 700, boundMs: 31_000, atBound: false } });
    await rig.pass();
    expect(row()).toEqual([['failed', u, null, noneRuns(again('a statement of 3 KiB was cancelled before the 31 s bound (SQLSTATE 57014)'))]]);
    const { seq: sent } = rig.status('m')[0];
    await rig.pass();
    expect(rig.status('m')[0].seq).toBe(sent);
    expect(fetchLines()).toHaveLength(1);
  });

  it('the folder of a fetch cannot be made at any pass: one log line, and the row is written once', async () => {
    const u = await rig.publish('m', files('1.0.0'));
    const mkdir = fs.mkdirSync;
    const refused: string[] = [];
    vi.spyOn(fs, 'mkdirSync').mockImplementation(((dir: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
      if (!path.basename(String(dir)).startsWith('.incoming-m')) return mkdir(dir, options);
      refused.push(String(dir));
      throw Object.assign(new Error(`EACCES: permission denied, mkdir '${String(dir)}'`), { code: 'EACCES' });
    }) as typeof fs.mkdirSync);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    await rig.pass();
    expect(row()).toEqual([['failed', u, null, noneRuns(again(`EACCES: permission denied, mkdir '${path.join(rig.state.source, '.incoming-m')}'`))]]);
    const { seq: sent } = rig.status('m')[0];
    clock.mockReturnValue(now + 60_000);
    await rig.pass();
    clock.mockRestore();
    expect(new Set(refused).size).toBe(2);
    expect(rig.status('m')[0].seq).toBe(sent);
    expect(fetchLines()).toHaveLength(1);
  });

  it('a fetch fails because of a folder that an earlier fetch made: the row and the log do not name its time', async () => {
    const u = await rig.publish('m', files('1.0.0'));
    h.untilRestart = false;
    const said = (at: string) => `no folder sync is trusted since the disk did not confirm the sync of /app/x/.incoming-${at} (EIO)`;
    h.noFetch = said('other-one-1766700000000/lib');
    await rig.pass();
    expect(row()).toEqual([['failed', u, null, noneRuns(again(said('other-one/lib')))]]);
    h.noFetch = said('other-one-1766700060000/lib');
    await rig.pass();
    expect(fetchLines()).toHaveLength(1);
  });

  it('an update is applied and the backup of the version before it cannot be deleted: the log says that it stays, and nothing is said to be tried again', async () => {
    await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    const rm = fs.rmSync;
    vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      if (/m-\d{13}$/.test(String(target)) && path.dirname(String(target)) === rig.state.backups) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      rm(target, options);
    });
    await rig.pass();
    expect(row()).toEqual([['applied', u, u, null]]);
    const [kept] = rig.backupsOf('m');
    expect(rig.state.lines).toContain(`[Shared] m was applied; the backup of the version before it stays in ${path.join(rig.state.backups, kept)}, because it could not be deleted (EBUSY: resource busy or locked)`);
    expect(rig.state.lines.filter(line => line.includes('tries again'))).toEqual([]);
  });

  it('a version that could not be fetched is put in place by hand, then changed by hand: the next failed fetch is logged again', async () => {
    await rig.publish('m', files('1.0.0'));
    h.noFetch = DISK;
    await rig.pass();
    rig.writeTree(path.join(rig.state.source, 'm'), files('1.0.0'));
    await rig.pass();
    expect(fetchLines()).toHaveLength(1);
    rig.writeTree(path.join(rig.state.source, 'm'), { 'extra.txt': 'changed by hand' });
    await rig.pass();
    expect(fetchLines()).toHaveLength(2);
  });

  it('an update waits for an intent and recording the version put back throws: the log says that it is applied after the next start', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    const disk = refuseRename(to => path.resolve(to) === path.resolve(storeRecordPath()));
    reloaderFakes.loadModuleUnmarked = async (_client, name) => ({ success: false, moduleName: name, error: 'Needs an intent.', refused: 'intent' });
    const compile = reloaderFakes.recompileTypeScript;
    reloaderFakes.recompileTypeScript = async (...args: any[]) => {
      disk.armed = rig.entry('m')?.waiting?.sha === u;
      return (compile as any)(...args);
    };
    await rig.pass();
    disk.armed = false;
    expect(rig.entry('m')).toMatchObject({ sha: s, failedSha: null, applying: null, waiting: { sha: u } });
    expect(rig.state.lines).toContain(NEXT_START);
  });

  it('the start-up code of the listed version failed, its folder was changed by hand and it cannot be fetched again: the row keeps the start-up failure', async () => {
    const u = await rig.inPlace('m', files('1.0.0'));
    await endStart(await start(u), { failed: new Error('boom') });
    h.running = module('ask');
    await endStart(await start(u), { rejected: new Error('no channel') });
    expect(row()).toEqual([['failed', u, u, 'no channel']]);
    rig.writeTree(path.join(rig.state.source, 'm'), { 'extra.txt': 'changed by hand' });
    h.noFetch = DISK;
    await rig.pass();
    expect(fetchLines()).toHaveLength(1);
    expect(row()).toEqual([['failed', u, u, 'no channel']]);
  });

  it('a fetch fails and its row cannot be sent, then the fetch works and its files cannot be put in place: the first row sent gives the new reason', async () => {
    const u = await rig.publish('m', files('1.0.0'));
    h.untilRestart = false;
    h.noFetch = 'the read timed out';
    let refused = Infinity;
    rig.state.rows.fault = sql => (sql.startsWith('INSERT INTO smdb_data.shared_module_status') && refused-- > 0 ? pgError('57014', 'canceling statement due to statement timeout') : undefined);
    await rig.pass();
    expect(row()).toEqual([]);
    refused = 1;
    h.noFetch = null;
    refuseRename(to => path.resolve(to) === path.resolve(rig.state.source, 'm')).armed = true;
    await rig.pass();
    expect(refused).toBeLessThan(1);
    expect(row()).toEqual([['failed', u, null, noneRuns('ENOSPC: no space left on device')]]);
  });

  it('an update loads and recording it throws: the row says applied; once the update is taken back it says that the change is not finished', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    const disk = refuseRename(to => path.resolve(to) === path.resolve(storeRecordPath()));
    const load = reloaderFakes.loadModuleUnmarked;
    reloaderFakes.loadModuleUnmarked = async (c, name) => {
      const loaded = await load(c, name);
      disk.armed = true;
      return loaded;
    };
    await expect(rig.apply('m', u)).rejects.toThrow('ENOSPC');
    disk.armed = false;
    expect(rig.entry('m')!.applying).toMatchObject({ to: u });
    await rig.pass();
    expect(row()).toEqual([['applied', u, u, null]]);
    expect(await rig.publish('m', files('1.0.0'))).toBe(s);
    await rig.pass();
    expect(row()).toEqual([['failed', s, u, CHANGE_UNFINISHED]]);
  });

  it('a folder is set aside and recording it throws: the row says that the change is not finished', async () => {
    await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    broken = ['2.0.0'];
    expect(await rig.apply('m', u)).toMatchObject({ outcome: 'failed', kept: 'previous' });
    rig.writeTree(path.join(rig.state.source, 'm'), { 'extra.txt': 'changed by hand' });
    const disk = refuseRename(to => path.resolve(to) === path.resolve(storeRecordPath()));
    const unload = reloaderFakes.unloadModuleUnmarked;
    reloaderFakes.unloadModuleUnmarked = async (c, name) => {
      const unloaded = await unload(c, name);
      disk.armed = true;
      return unloaded;
    };
    await expect(rig.apply('m', 'absent', { displaced: 'superseded', keep: 'failed' })).rejects.toThrow('ENOSPC');
    disk.armed = false;
    await rig.pass();
    expect(row()).toEqual([['failed', u, null, noneRuns(CHANGE_UNFINISHED)]]);
  });
});

describe('a version in place that was not loaded, once it is out of place', () => {
  const row = () => rig.status('m').map(r => [r.state, r.sha, r.running, r.error]);
  /** Version 1.0.0 in place, whose last start failed. */
  async function notLoaded() {
    const s = await rig.inPlace('m', files('1.0.0'));
    h.running = null;
    await endStart(await start(s), { failed: new Error('boom') });
    expect(rig.entry('m')).toMatchObject({ waiting: { sha: s }, notLoaded: 'boom' });
    return s;
  }

  it('its folder was replaced by hand with the current version: the row does not give its reason, and once it is the current version again it is tried at once', async () => {
    const s = await notLoaded();
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    rig.writeTree(path.join(rig.state.source, 'm'), files('2.0.0'));
    await rig.pass();
    expect(rig.entry('m')).toMatchObject({ sha: u });
    expect(rig.entry('m')).not.toHaveProperty('waiting');
    expect(row()).toEqual([['failed', u, null, noneRuns('it is not loaded')]]);
    expect(await rig.publish('m', files('1.0.0'))).toBe(s);
    await rig.pass();
    expect(row()).toEqual([['applied', s, s, null]]);
  });

  it('its folder was set aside after an update that failed: once it is the current version again it is tried at once', async () => {
    const s = await notLoaded();
    broken = ['1.0.0', '2.0.0'];
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    expect(await rig.apply('m', u)).toMatchObject({ outcome: 'failed', kept: 'failed-too' });
    rig.writeTree(path.join(rig.state.source, 'm'), { 'extra.txt': 'changed by hand' });
    await rig.pass();
    expect(rig.entry('m')).toMatchObject({ sha: 'absent', failedSha: u });
    expect(rig.entry('m')).not.toHaveProperty('waiting');
    broken = [];
    expect(await rig.publish('m', files('1.0.0'))).toBe(s);
    await rig.pass();
    expect(row()).toEqual([['applied', s, s, null]]);
  });

  it('an update that waits for the restart was put in its place by hand while the bot was down: its mark stays, so the start that loads it writes the row', async () => {
    await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    reloaderFakes.loadModuleUnmarked = async (_client, name) => ({ success: false, moduleName: name, error: 'Needs an intent.', refused: 'intent' });
    expect(await rig.apply('m', u)).toMatchObject({ outcome: 'deferred', reason: 'waiting' });
    const read = readStoreRecord();
    if (!read.ok) throw new Error(read.reason);
    read.record.modules.m.waiting!.processId = 'the one before the restart';
    writeStoreRecord(read.record);
    rig.writeTree(path.join(rig.state.source, 'm'), files('2.0.0'));
    await rig.pass();
    expect(rig.entry('m')).toMatchObject({ sha: u, waiting: { sha: u } });
    h.running = module('ask');
    await endStart(await start(u), 'ok');
    expect(row()).toEqual([['applied', u, u, null]]);
  });
});

it('a bot that keeps its data in files asks no table', async () => {
  setBackendKind('file');
  const sent = rig.state.pg.sent.length;
  expect(await otherMachines('m')).toBeNull();
  expect(await otherVersionsReason()).toBeNull();
  expect(rig.state.pg.sent.length).toBe(sent);
});
