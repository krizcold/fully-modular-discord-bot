import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB110: a version whose live load is refused only because the running session did not request a gateway intent waits
// for the bot's next start, which loads it with a session that requests the intent. The live load, its refusal and the
// boot are the real ones (moduleReloader.ts, moduleLoader.ts, moduleApply.ts, clientInitializer.ts); the compile, the
// Discord registration and the modules' code are fakes. A case that names another failure pins that it did not change.

const h = vi.hoisted(() => ({ manifests: (() => []) as () => string[], node: 'ALPHA', process: 1 }));

vi.mock('dotenv/config', () => ({}));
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
vi.mock('../../src/bot/internalSetup/fleet/nodeIdentity', async orig => ({ ...(await orig<any>()), getNodeId: () => `id-${h.node}` }));
vi.mock('../../src/bot/internalSetup/fleet/nodeName', () => ({ getNodeName: () => h.node }));
vi.mock('../../src/bot/internalSetup/fleet/processId', () => ({ processId: () => `p-${h.node}-${h.process}` }));

import fs from 'fs';
import path from 'path';
import { GatewayIntentBits } from 'discord.js';
import { bootRig, manifestOf, moduleFiles } from '../helpers/nb6BootRig';
import { notCopied, notCopiedError, otherError, ownError, reloaderFakes } from '../helpers/nb6FakeLoader';
import { pgError } from '../helpers/sharedRows';
import { dataPath } from '../../src/utils/dataRoot';
import { waitsForRestart } from '../../src/bot/internalSetup/utils/moduleLoader';
import { setView } from '../helpers/nb6Mirror';
import { getAppStoreManager } from '../../src/bot/internalSetup/utils/appStoreManager';
import { LIST_SQL, modulePassStep, publisherAnswer, setModuleApplyClient } from '../../src/bot/internalSetup/utils/moduleApply';
import { readStoreRecord, writeStoreRecord, type ModuleEntry } from '../../src/bot/internalSetup/utils/sharedRecords';
import { createAppStoreRoutes } from '../../src/webui/routes/appstore';

const rig = bootRig();
const { Guilds, MessageContent, GuildMembers } = GatewayIntentBits;
const NEEDS = 'Needs the MessageContent gateway intent this session did not request; restart the bot to load it. It is a privileged intent, so it must also be enabled in the Discord Developer Portal.';
const shared = () => rig.apply.state.lines.filter(l => l.startsWith('[Shared]'));
const saysFailed = () => rig.apply.state.lines.filter(l => /fail|does not try/i.test(l));

function session(...intents: number[]): void {
  (rig.client as any).options.intents = intents;
}

const needing = (version: string, extra: Record<string, unknown> = { requiredIntents: ['Guilds', 'MessageContent'] }): Record<string, string> =>
  ({ ...moduleFiles('m', version), 'module.json': JSON.stringify({ ...JSON.parse(manifestOf('m', version)), ...extra }) });

/** The bot stops and starts: the boot, a session with the intents its modules asked for, then the initializer turns. */
async function restart(): Promise<void> {
  h.process += 1;
  await rig.boot();
  session(Guilds, ...rig.requested);
  await rig.turns();
}

/** A reshard hands the bot over to a process whose session was opened with the old one's intents. */
async function handOver(): Promise<void> {
  h.process += 1;
  await rig.boot(true);
  await rig.turns();
}

function setEntry(fields: Partial<ModuleEntry>): void {
  const read = readStoreRecord();
  if (!read.ok) throw new Error(read.reason);
  read.record.modules.m = { sha: 'absent', stamp: null, files: {}, main: '1:ALPHA', built: null, failedSha: null, retryAt: null, ...fields };
  writeStoreRecord(read.record);
}

beforeEach(async () => {
  h.node = 'ALPHA';
  await rig.setup();
  h.manifests = rig.manifests;
  setModuleApplyClient(rig.client);
  session(Guilds);
});
afterEach(() => rig.teardown());

describe('a first install whose intent the session did not request', () => {
  it('waits: not loaded, no failedSha, its files set aside, a row with the reason; the passes until the restart try nothing', async () => {
    const u = await rig.publish('m', '1.0.0', needing('1.0.0'));
    expect(await rig.apply.apply('m', u)).toEqual({ outcome: 'deferred', reason: 'waiting', error: NEEDS, loaded: false });
    expect(rig.loaded()).toEqual([]);
    expect(rig.apply.live('m')).toBeNull();
    expect(rig.apply.entry('m')).toMatchObject({ sha: 'absent', failedSha: null, retryAt: null, applying: null });
    expect(rig.apply.status('m')).toEqual([expect.objectContaining({ sha: u, error: `${NEEDS} No version of it runs there.` })]);
    expect(rig.apply.backupsOf('m')).toEqual([expect.stringMatching(/^m-\d+-waiting$/)]);
    expect(shared()).toEqual([`[Shared] m 1.0.0 from BRAVO is not loaded on this machine yet: ${NEEDS}`]);
    expect(saysFailed()).toEqual([]);
    rig.compiles.calls = [];
    await rig.apply.pass();
    await rig.apply.pass();
    expect(rig.compiles.calls).toEqual([]);
    expect(rig.apply.live('m')).toBeNull();
    expect(rig.apply.status('m')).toEqual([expect.objectContaining({ sha: u, error: `${NEEDS} No version of it runs there.` })]);
  });

  it('the restart loads it with its intent requested and its commands started; the row is replaced and nothing says it failed', async () => {
    const started = vi.fn();
    rig.code.set('m@1.0.0', { initialize: [started] });
    const u = await rig.publish('m', '1.0.0', needing('1.0.0'));
    await rig.apply.apply('m', u);
    await restart();
    expect(rig.requested).toContain(MessageContent);
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    expect(started).toHaveBeenCalledTimes(1);
    expect(rig.apply.live('m')).toEqual(needing('1.0.0'));
    expect(rig.apply.entry('m')).toMatchObject({ sha: u, failedSha: null, applying: null, status: null });
    expect(rig.apply.status('m')).toEqual([expect.objectContaining({ state: 'applied', sha: u, error: null })]);
    expect(rig.apply.backupsOf('m')).toEqual([]);
    expect(saysFailed()).toEqual([]);
  });

  it('with no previous version to put back, the apply compiles once', async () => {
    await rig.apply.apply('m', await rig.publish('m', '1.0.0', needing('1.0.0')));
    expect(rig.compiles.calls).toHaveLength(1);
  });

  it('the restart takes the files set aside when the database does not give them', async () => {
    const u = await rig.publish('m', '1.0.0', needing('1.0.0'));
    await rig.apply.apply('m', u);
    rig.apply.state.rows.fault = sql => (sql.includes('shared_module_files') ? pgError('57014', 'canceling statement') : undefined);
    await restart();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    expect(rig.apply.status('m')).toEqual([expect.objectContaining({ state: 'applied', sha: u })]);
  });

  it('a retry time and a failedSha left from an earlier try of the version do not keep the restart from loading it', async () => {
    const u = await rig.publish('m', '1.0.0', needing('1.0.0'));
    setEntry({ retryAt: Date.now() + 600_000, failedSha: u });
    await rig.apply.apply('m', u);
    await restart();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
  });

  it('a new version that needs no missing intent loads at the next pass, without a restart', async () => {
    await rig.apply.apply('m', await rig.publish('m', '1.0.0', needing('1.0.0')));
    const v = await rig.publish('m', '1.0.1');
    await rig.apply.pass();
    expect(rig.loaded()).toEqual(['m@1.0.1']);
    expect(rig.apply.status('m')).toEqual([expect.objectContaining({ state: 'applied', sha: v })]);
  });

  it('uninstalled, then the same version installed again: it waits again, with a row of its own', async () => {
    const u = await rig.publish('m', '1.0.0', needing('1.0.0'));
    await rig.apply.apply('m', u);
    await rig.apply.unpublish('m');
    await rig.apply.pass();
    expect(rig.apply.entry('m')).toBeUndefined();
    expect(rig.apply.status('m')).toEqual([]);
    expect(await rig.publish('m', '1.0.0', needing('1.0.0'))).toBe(u);
    await rig.apply.pass();
    expect(rig.apply.status('m')).toEqual([expect.objectContaining({ sha: u, error: `${NEEDS} No version of it runs there.` })]);
    await restart();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
  });
});

describe('an update whose new version needs an intent the session did not request', () => {
  it('the previous version goes on running untouched, its files and compiled files back in place; the restart loads the new one', async () => {
    const onLoad = vi.fn();
    rig.code.set('m@1.0.0', { onLoad });
    const s = await rig.inPlace('m', '1.0.0');
    const u = await rig.publish('m', '2.0.0', needing('2.0.0'));
    expect(await rig.apply.apply('m', u)).toEqual({ outcome: 'deferred', reason: 'waiting', error: NEEDS, loaded: false, kept: 'previous' });
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    expect(onLoad).toHaveBeenCalledTimes(1);
    expect(rig.apply.live('m')).toEqual(moduleFiles('m', '1.0.0'));
    expect(rig.apply.dist('m')).toEqual(moduleFiles('m', '1.0.0'));
    expect(rig.apply.entry('m')).toMatchObject({ sha: s, built: { sha: s }, failedSha: null });
    expect(shared()).toEqual([`[Shared] m 2.0.0 from BRAVO is not loaded on this machine yet: ${NEEDS} Until that restart this machine runs the previous version.`]);
    await rig.apply.pass();
    expect(rig.loaded()).toEqual(['m@1.0.0']);

    await restart();
    expect(rig.loaded()).toEqual(['m@2.0.0']);
    expect(rig.requested).toContain(MessageContent);
    expect(rig.apply.entry('m')).toMatchObject({ sha: u, failedSha: null, applying: null });
    expect(rig.apply.status('m')).toEqual([expect.objectContaining({ state: 'applied', sha: u, error: null })]);
    expect(rig.apply.backupsOf('m')).toEqual([]);
    expect(saysFailed()).toEqual([]);
  });

  it.each([
    ['the main database is the same', 1],
    ['the main database changed', 2],
  ])('the row goes back to the version that runs (%s): the pass drops the waiting mark, writes the row of that version and does nothing else', async (_what, epoch) => {
    const s = await rig.inPlace('m', '1.0.0');
    await rig.apply.apply('m', await rig.publish('m', '2.0.0', needing('2.0.0')));
    const { waiting, ...rest } = rig.apply.entry('m')!;
    expect(waiting).toBeDefined();
    await rig.apply.unpublish('m');
    expect(await rig.publish('m', '1.0.0')).toBe(s);
    rig.compiles.calls = [];
    setView(epoch, 'ALPHA');
    await modulePassStep({ tag0: `${epoch}:ALPHA` });
    expect(rig.apply.entry('m')).toEqual({ ...rest, main: `${epoch}:ALPHA` });
    expect(rig.apply.status('m')).toEqual([expect.objectContaining({ state: 'applied', sha: s, error: null, running: s })]);
    expect(rig.compiles.calls).toEqual([]);
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    expect(rig.apply.live('m')).toEqual(moduleFiles('m', '1.0.0'));
  });

  /** Runs `then` when the pass's n-th read of the module rows has its answer and before the pass gets it; counts the reads. */
  function afterRowsRead(n: number, then: () => unknown): { count: number } {
    const backend = rig.apply.state.pg.backend;
    const real = backend.sharedSelect.bind(backend);
    const reads = { count: 0 };
    vi.spyOn(backend, 'sharedSelect').mockImplementation(async (text: string, values: unknown[], boundMs: number) => {
      const answer = await real(text, values, boundMs);
      if (text === LIST_SQL && ++reads.count === n) await then();
      return answer;
    });
    return reads;
  }

  it('a pass whose listing is older than the refusal keeps the waiting mark, and the next pass tries nothing', async () => {
    const s = await rig.inPlace('m', '1.0.0');
    let u = '';
    const reads = afterRowsRead(1, async () => {
      u = await rig.publish('m', '2.0.0', needing('2.0.0'));
      expect(await rig.apply.apply('m', u)).toMatchObject({ outcome: 'deferred', reason: 'waiting' });
      rig.compiles.calls = [];
    });
    await rig.apply.pass();
    expect(rig.apply.entry('m')).toMatchObject({ sha: s, waiting: { sha: u } });
    expect(reads.count).toBe(2);
    await rig.apply.pass();
    expect(rig.compiles.calls).toEqual([]);
    expect(shared()).toHaveLength(1);
    await handOver();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
  });

  it.each([
    ['the main database is the same', 1],
    ['the main database changed', 2],
  ])('the row goes back to the version that runs, but the second read of it fails (%s): the mark stays and nothing is logged', async (_what, epoch) => {
    await rig.inPlace('m', '1.0.0');
    await rig.apply.apply('m', await rig.publish('m', '2.0.0', needing('2.0.0')));
    await rig.apply.unpublish('m');
    await rig.publish('m', '1.0.0');
    const before = rig.apply.entry('m')!;
    expect(before.waiting).toBeDefined();
    rig.apply.state.lines.length = 0;
    const reads = afterRowsRead(2, () => { throw pgError('57014', 'canceling statement due to statement timeout'); });
    setView(epoch, 'ALPHA');
    await modulePassStep({ tag0: `${epoch}:ALPHA` });
    expect(reads.count).toBe(2);
    expect(rig.apply.entry('m')).toEqual({ ...before, main: `${epoch}:ALPHA` });
    expect(rig.apply.state.lines).toEqual([]);
    await modulePassStep({ tag0: `${epoch}:ALPHA` });
    expect(rig.apply.entry('m')!.waiting).toBeUndefined();
  });

  it.each([
    ['names another version', { sha: 's3', waiting: { sha: 's4', processId: 'p' } }],
    ['is gone', null],
  ])('the entry %s once the row was read again: it is left as it is', async (_what, fields) => {
    const s = await rig.inPlace('m', '1.0.0');
    setEntry({ sha: s, waiting: { sha: 's2', processId: 'p' } });
    rig.apply.state.lines.length = 0;
    let written: ModuleEntry | undefined;
    const reads = afterRowsRead(2, () => {
      if (fields) setEntry(fields);
      else writeStoreRecord({ docs: {}, modules: {} });
      written = rig.apply.entry('m');
    });
    await rig.apply.pass();
    expect(reads.count).toBe(2);
    expect(rig.apply.entry('m')).toEqual(written);
    expect(rig.apply.state.lines).toEqual([]);
  });

  it('a pass over an entry with no mark reads the rows once', async () => {
    await rig.inPlace('m', '1.0.0');
    const reads = afterRowsRead(0, () => undefined);
    await rig.apply.pass();
    expect(reads.count).toBe(1);
  });

  it('a new version that throws at the restart is a failed load as before: the previous version is back, failedSha, a failed row', async () => {
    const s = await rig.inPlace('m', '1.0.0');
    const u = await rig.publish('m', '2.0.0', needing('2.0.0'));
    await rig.apply.apply('m', u);
    rig.code.set('m@2.0.0', { loadThrows: new Error('index.js threw: boom') });
    await restart();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    expect(rig.apply.entry('m')).toMatchObject({ sha: s, failedSha: u });
    expect(rig.apply.status('m')).toEqual([expect.objectContaining({ state: 'failed', sha: u, error: 'index.js threw: boom' })]);
    await restart();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
  });
});

describe("a reshard's hand-over, whose session has the old process's intents", () => {
  it('an update that waits goes on waiting, the previous version runs, and the next restart loads the new one', async () => {
    const s = await rig.inPlace('m', '1.0.0');
    const u = await rig.publish('m', '2.0.0', needing('2.0.0'));
    await rig.apply.apply('m', u);
    for (let i = 0; i < 2; i++) {
      await handOver();
      await rig.apply.pass();
      expect(rig.loaded()).toEqual(['m@1.0.0']);
      expect(rig.apply.entry('m')).toMatchObject({ sha: s, waiting: { sha: u } });
      expect(rig.apply.status('m')).toEqual([expect.objectContaining({ state: 'failed', sha: u, error: NEEDS })]);
    }
    await restart();
    expect(rig.loaded()).toEqual(['m@2.0.0']);
    expect(rig.apply.status('m')).toEqual([expect.objectContaining({ state: 'applied', sha: u, error: null })]);
  });

  it('a first install that waits is not loaded; a newer version that needs no missing intent is', async () => {
    await rig.apply.apply('m', await rig.publish('m', '1.0.0', needing('1.0.0')));
    await handOver();
    expect(rig.loaded()).toEqual([]);
    await rig.publish('m', '1.0.1');
    await rig.apply.pass();
    expect(rig.loaded()).toEqual(['m@1.0.1']);
  });
});

describe('what waits when the previous version cannot be put back whole', () => {
  it('a live folder changed by hand is set aside, and its line says that the version is not loaded yet', async () => {
    await rig.inPlace('m', '1.0.0');
    fs.writeFileSync(path.join(rig.apply.state.source, 'm', 'index.js'), 'edited by hand');
    const u = await rig.publish('m', '2.0.0', needing('2.0.0'));
    expect(await rig.apply.apply('m', u)).toMatchObject({ outcome: 'deferred', reason: 'waiting' });
    expect(shared()).toEqual([
      expect.stringContaining('m 2.0.0 from BRAVO is not loaded on this machine yet: '),
      expect.stringMatching(/^\[Shared\] Moved .*changed outside the bot, or left by a crash\); the database's version is not loaded on this machine yet \(see the line above\)$/),
    ]);
    expect(saysFailed()).toEqual([]);
    await restart();
    expect(rig.loaded()).toEqual(['m@2.0.0']);
  });

  it('the previous version does not compile again: logged, not marked built, and it runs until the restart', async () => {
    const s = await rig.inPlace('m', '1.0.0');
    const u = await rig.publish('m', '2.0.0', needing('2.0.0'));
    rig.compiles.results = [{ success: true, duration: 0, diagnostics: [] }, { success: false, error: 'tsc was killed', duration: 0, diagnostics: [] }];
    expect(await rig.apply.apply('m', u)).toMatchObject({ outcome: 'deferred', reason: 'waiting', kept: 'previous' });
    expect(shared()[0]).toBe('[Shared] m: the previous version could not be compiled again on this machine (tsc was killed)');
    expect(rig.apply.entry('m')).toMatchObject({ sha: s, built: null, failedSha: null });
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    await restart();
    expect(rig.loaded()).toEqual(['m@2.0.0']);
  });
});

describe("the previous version's compile while a new version waits", () => {
  const OK = { success: true, duration: 0, diagnostics: [] };

  it("another module's error: the previous version is marked built and nothing is logged about it", async () => {
    const s = await rig.inPlace('m', '1.0.0');
    const u = await rig.publish('m', '2.0.0', needing('2.0.0'));
    rig.compiles.results = [OK, otherError()];
    await rig.apply.apply('m', u);
    expect(rig.apply.entry('m')).toMatchObject({ sha: s, built: { sha: s } });
    expect(shared()).toEqual([expect.stringContaining('m 2.0.0 from BRAVO is not loaded on this machine yet: ')]);
  });

  it('an error in its own files: logged, not marked built', async () => {
    const s = await rig.inPlace('m', '1.0.0');
    const u = await rig.publish('m', '2.0.0', needing('2.0.0'));
    rig.compiles.results = [OK, ownError('m')];
    await rig.apply.apply('m', u);
    expect(rig.apply.entry('m')).toMatchObject({ sha: s, built: null });
    expect(shared()[0]).toContain('[Shared] m: the previous version could not be compiled again on this machine (');
  });

  it('nb127: a file of its own that was not copied: logged by name, not marked built', async () => {
    const s = await rig.inPlace('m', '1.0.0');
    const u = await rig.publish('m', '2.0.0', needing('2.0.0'));
    rig.compiles.results = [OK, notCopied('m')];
    await rig.apply.apply('m', u);
    expect(rig.apply.entry('m')).toMatchObject({ sha: s, built: null });
    expect(shared()[0]).toBe(`[Shared] m: the previous version could not be compiled again on this machine (${notCopiedError('m')})`);
  });
});

describe('what a waiting version does not change', () => {
  it('a version installed again after an uninstall comes from the database, and the copy the uninstall kept stays', async () => {
    await rig.inPlace('m', '1.0.0');
    await rig.apply.unpublish('m');
    await rig.apply.pass();
    const kept = rig.apply.backupsOf('m');
    expect(kept).toEqual([expect.stringMatching(/^m-\d+$/)]);
    await rig.publish('m', '1.0.0');
    await rig.apply.pass();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    expect(rig.apply.backupsOf('m')).toEqual(kept);
  });

  it('a bot on JSON files lists a loaded module as loaded, whatever a store record of its time on a database says', async () => {
    setEntry({ sha: 's1', waiting: { sha: 's2', processId: 'p' } });
    vi.spyOn(getAppStoreManager(), 'getInstalledModules').mockReturnValue([{ name: 'm', version: '1.0.0' }] as any);
    const router: any = createAppStoreRoutes({ storeDocsFirst: async () => null, listLoadedModules: async () => ['m'] } as any);
    const layer = router.stack.find((l: any) => l.route?.path === '/installed' && l.route.methods.get);
    let body: any;
    const res: any = { status: () => res, json: (b: unknown) => { body = b; return res; } };
    await layer.route.stack[0].handle({ params: {}, body: {}, query: {} }, res, () => undefined);
    expect(body.modules.map((m: any) => m.loaded)).toEqual([true]);
  });
});

describe('every other refused or failed load is a failed version as before', () => {
  const FAILED = 'failed to load on this machine';

  it('a module that throws: failedSha, and the restart skips it', async () => {
    rig.code.set('m@1.0.0', { loadThrows: new Error('index.js threw: boom') });
    const u = await rig.publish('m', '1.0.0');
    expect(await rig.apply.apply('m', u)).toMatchObject({ outcome: 'failed', error: 'index.js threw: boom', kept: 'none' });
    expect(rig.apply.entry('m')).toMatchObject({ sha: 'absent', failedSha: u });
    rig.code.clear();
    await restart();
    expect(rig.loaded()).toEqual([]);
    expect(rig.apply.status('m')).toEqual([expect.objectContaining({ state: 'failed', sha: u, error: 'index.js threw: boom; no version of it runs there' })]);
  });

  it.each([
    ['is disabled', { enabled: false }, 'Module is disabled in its manifest (enabled: false)'],
    ['has an invalid manifest', { author: '' }, 'Manifest is invalid: Missing required field: author'],
  ])('a module that needs the intent and %s', async (_what, extra, error) => {
    const u = await rig.publish('m', '1.0.0', needing('1.0.0', { requiredIntents: ['MessageContent'], ...extra }));
    expect(await rig.apply.apply('m', u)).toMatchObject({ outcome: 'failed', error });
    expect(rig.apply.entry('m')).toMatchObject({ failedSha: u });
    expect(shared()[0]).toContain(FAILED);
  });

  it('a module that needs the intent and does not compile', async () => {
    rig.compiles.results = [ownError('m')];
    const u = await rig.publish('m', '1.0.0', needing('1.0.0'));
    expect(await rig.apply.apply('m', u)).toMatchObject({ outcome: 'failed', kept: 'none' });
    expect(rig.apply.entry('m')).toMatchObject({ failedSha: u });
  });

  it("a module whose own code throws the refusal's words", async () => {
    rig.code.set('m@1.0.0', { loadThrows: new Error(NEEDS) });
    const u = await rig.publish('m', '1.0.0');
    expect(await rig.apply.apply('m', u)).toMatchObject({ outcome: 'failed' });
    expect(rig.apply.entry('m')).toMatchObject({ failedSha: u });
  });
});

describe('the process stops between the refusal and the restart', () => {
  /** The disk as it is when the apply's n-th compile begins, put back after the apply ended: the stop's point. */
  async function stoppedAtCompile(n: number, apply: () => Promise<unknown>): Promise<void> {
    const compile = reloaderFakes.recompileTypeScript;
    const saved = path.join(rig.apply.state.root, 'saved');
    const places = [[dataPath('global'), path.join(saved, 'global')], ...(['source', 'build', 'dist'] as const).map(k => [rig.apply.state[k], path.join(saved, k)])];
    let calls = 0;
    let status: ReturnType<typeof rig.apply.status> = [];
    reloaderFakes.recompileTypeScript = async opts => {
      calls += 1;
      if (calls === n) {
        for (const [from, to] of places) fs.cpSync(from, to, { recursive: true });
        status = rig.apply.status('m').map(row => ({ ...row }));
      }
      return compile(opts);
    };
    await apply();
    reloaderFakes.recompileTypeScript = compile;
    expect(calls).toBeGreaterThanOrEqual(n);
    for (const [to, from] of places) {
      fs.rmSync(to, { recursive: true, force: true });
      fs.cpSync(from, to, { recursive: true });
    }
    const { running, ...before } = status[0];
    for (const [node, row] of rig.apply.state.rows.moduleStatus.get('m') ?? []) {
      Object.assign(row, before);
      rig.apply.state.rows.setRunning(node, 'm', running);
    }
  }

  it.each([[1, 'the new files are in place'], [2, 'the previous version is back and the row is not sent']])('at compile %i of the update (%s): the restart loads the new version', async (n, _what) => {
    const s = await rig.inPlace('m', '1.0.0');
    const u = await rig.publish('m', '2.0.0', needing('2.0.0'));
    await stoppedAtCompile(n, () => rig.apply.apply('m', u));
    expect(rig.apply.entry('m')).toMatchObject(n === 1 ? { applying: { from: s, to: u } } : { sha: s, applying: null, status: { sha: u } });
    await restart();
    expect(rig.loaded()).toEqual(['m@2.0.0']);
    expect(rig.apply.entry('m')).toMatchObject({ sha: u, failedSha: null, applying: null });
    expect(rig.apply.status('m')).toEqual([expect.objectContaining({ state: 'applied', sha: u, error: null })]);
  });

  it('with the row never sent: the restart leaves the applied row alone', async () => {
    const u = await rig.publish('m', '1.0.0', needing('1.0.0'));
    rig.apply.state.rows.fault = sql => (sql.startsWith('INSERT INTO smdb_data.shared_module_status') ? pgError('40P01', 'deadlock detected') : undefined);
    await rig.apply.apply('m', u);
    rig.apply.state.rows.fault = undefined;
    expect(rig.apply.status('m')).toEqual([]);
    await restart();
    expect(rig.apply.status('m')).toEqual([expect.objectContaining({ state: 'applied', sha: u })]);
  });
});

describe('two machines whose sessions differ', () => {
  it('the one whose session has the intent loads the version at once, the other waits for its own restart; each has its own row', async () => {
    const u = await rig.publish('m', '1.0.0', needing('1.0.0'));
    h.node = 'BRAVO';
    session(Guilds, MessageContent);
    await rig.apply.pass();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    const rows = () => Object.fromEntries(rig.apply.status('m').map(row => [row.node_name, [row.state, row.error]]));
    expect(rows()).toEqual({ BRAVO: ['applied', null] });

    // The other machine: its own disk and process.
    h.node = 'ALPHA';
    fs.rmSync(dataPath('global'), { recursive: true, force: true });
    for (const dir of [rig.apply.state.source, rig.apply.state.build, rig.apply.state.dist]) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
    }
    rig.newProcess();
    setModuleApplyClient(rig.client);
    session(Guilds, GuildMembers);
    await rig.apply.pass();
    expect(rig.loaded()).toEqual([]);
    expect(rows()).toEqual({ BRAVO: ['applied', null], ALPHA: ['failed', `${NEEDS} No version of it runs there.`] });
    await restart();
    expect(rig.loaded()).toEqual(['m@1.0.0']);
    expect(rows()).toEqual({ BRAVO: ['applied', null], ALPHA: ['applied', null] });
    expect(rig.apply.entry('m')).toMatchObject({ sha: u });
  });
});

describe("the publishing machine's answer", () => {
  it('says the version is installed, not loaded yet, why, and what runs until the restart', async () => {
    await rig.inPlace('m', '1.0.0');
    const update = await rig.apply.apply('m', await rig.publish('m', '2.0.0', needing('2.0.0')));
    expect(publisherAnswer('update', 'm', '2.0.0', update)).toEqual({
      outcome: 'deferred', reason: 'waiting', error: NEEDS, loaded: false,
      text: `m 2.0.0 was updated. It is not loaded on this machine yet: ${NEEDS} Until that restart this machine runs the previous version.`,
    });
  });

  it.each([
    [['GuildEmojisAndStickers', 'MessageContent'], 'GuildEmojisAndStickers and MessageContent', ' MessageContent is a privileged intent, so it must also be enabled in the Discord Developer Portal.'],
    [['GuildMembers', 'Guilds', 'MessageContent'], 'GuildMembers and MessageContent', ' GuildMembers and MessageContent are privileged intents, so they must also be enabled in the Discord Developer Portal.'],
    [['GuildVoiceStates', 'GuildInvites', 'GuildWebhooks'], 'GuildVoiceStates, GuildInvites and GuildWebhooks', ''],
  ])('names every missing intent of %j, and each privileged one', async (requiredIntents, names, portal) => {
    const u = await rig.publish('m', '1.0.0', needing('1.0.0', { requiredIntents }));
    const error = `Needs the ${names} gateway intents this session did not request; restart the bot to load it.${portal}`;
    expect(await rig.apply.apply('m', u)).toEqual({ outcome: 'deferred', reason: 'waiting', error, loaded: false });
    expect(waitsForRestart(rig.apply.status('m')[0].error as string)).toBe(true);
  });

  it('names an intent that the manifest repeats once', async () => {
    const u = await rig.publish('m', '1.0.0', needing('1.0.0', { requiredIntents: ['MessageContent', 'MessageContent'] }));
    expect(await rig.apply.apply('m', u)).toMatchObject({ reason: 'waiting', error: NEEDS });
  });

  it('a name that is no gateway intent keeps no module waiting', async () => {
    const u = await rig.publish('m', '1.0.0', needing('1.0.0', { requiredIntents: ['Guilds', 'NoSuchIntent'] }));
    expect(await rig.apply.apply('m', u)).toMatchObject({ outcome: 'applied', loaded: true });
  });

  it('names no portal for an intent that is not privileged', async () => {
    const install = await rig.apply.apply('m', await rig.publish('m', '1.0.0', needing('1.0.0', { requiredIntents: ['GuildVoiceStates'] })));
    expect(publisherAnswer('install', 'm', '1.0.0', install).text).toBe(
      'm 1.0.0 was installed. It is not loaded on this machine yet: Needs the GuildVoiceStates gateway intent this session did not request; restart the bot to load it.',
    );
  });
});
