import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  pass: [] as any[],
  probed: [] as string[][],
  failWrite: false,
  dms: [] as string[],
}));

vi.mock('../../src/bot/internalSetup/utils/dataBackends/mainDatabase', async orig => ({
  ...(await orig<any>()),
  probePass: async (entries: Array<{ raw: string }>) => {
    h.probed.push(entries.map(e => e.raw));
    return h.pass;
  },
}));
vi.mock('../../src/bot/internalSetup/utils/atomicWrite', async orig => {
  const real = await orig<any>();
  return {
    ...real,
    atomicWriteFileSync: (file: string, ...rest: unknown[]) => {
      if (h.failWrite && String(file).endsWith('.main-seen.json')) throw new Error('ENOSPC: no space left on device');
      return real.atomicWriteFileSync(file, ...rest);
    },
  };
});
vi.mock('../../src/utils/ownerMessages', async orig => ({
  ...(await orig<any>()),
  sendOwnerDm: async (text: string) => { h.dms.push(text); return { ok: true }; },
}));

import fs from 'fs';
import { dataPath } from '../../src/utils/dataRoot';
import { _resetDiscordState, discordState } from '../../src/bot/internalSetup/fleet/discordState';
import {
  _resetMaintenance, _setMaintenanceSender, closeMaintenanceGate, decideBoot, noteClaimsLapsed, recordHoldsReshard, recordHoldsRestart, restartForShards, startLeave, watchDataBackend,
} from '../../src/bot/internalSetup/utils/maintenance';
import { MainChooser, setMainChooser, setStepLayers, tieText, type ProbeAnswer } from '../../src/bot/internalSetup/utils/dataBackends/mainDatabase';
import { SeenKeeper, TieKeeper } from '../../src/bot/internalSetup/utils/dataBackends/tieRecord';
import { _startPostgresRuntime, getDataBootStatus, mainChooserDeps } from '../../src/bot/internalSetup/utils/dataBackends/boot';
import { addHeldSaver, removeHeldSaver, setGuildDataBackend } from '../../src/bot/internalSetup/utils/dataManager';
import { parseAddressList } from '../../src/utils/databaseAddress';
import { setBackendKind } from '../helpers/backendKind';
import { fakeTieFile } from '../helpers/nb103TieFile';

// NB5 test 8: decideBoot runs one probe pass over every entry of the list and maps it by decision 7 (an accepted
// login is a normal boot, only refusals the maintenance boot), sends no Discord request, and a normal boot whose pass
// chose no main keeps the data layer 'starting' with decision 9's wait reason.

const A = 'postgres://bot@db1:5432/bot';
const B = 'postgres://bot@db2:5432/bot';
const LIST = `${A}, ${B}`;

const answered = (entry: string, over: Partial<Extract<ProbeAnswer, { kind: 'answered' }>> = {}): ProbeAnswer => ({
  kind: 'answered', address: parseAddressList(entry)[0].shown, entry, inRecovery: false, readOnly: false, generation: 1,
  machine: 'M', since: '2026-11-01', sysid: '1', started: entry, storeId: 'S', ...over,
});
const refused = (entry: string): ProbeAnswer => ({ kind: 'refused', address: parseAddressList(entry)[0].shown, entry });
const failed = (entry: string): ProbeAnswer => ({ kind: 'failed', address: parseAddressList(entry)[0].shown, entry, cause: 'unreachable' });

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  h.pass = [];
  h.probed = [];
  setBackendKind('postgres');
  vi.stubEnv('DATA_BACKEND_URL', LIST);
  fetchSpy = vi.spyOn(globalThis, 'fetch');
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => {
  setBackendKind(null);
  setGuildDataBackend(null);
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('test 8: decideBoot with a list', () => {
  it.each([
    ['a chosen pass', () => [answered(A, { generation: 2 }), answered(B, { inRecovery: true, generation: 2, started: A })]],
    ['a tie', () => [answered(A), answered(B)]],
    ['replaced', () => [answered(A, { generation: 1 }), answered(B, { generation: 2 })]],
    ['no-main', () => [answered(A, { inRecovery: true }), failed(B)]],
    ['mixed-stores', () => [answered(A, { storeId: 'S' }), answered(B, { storeId: 'T' })]],
    ['one refused and one answered', () => [refused(A), answered(B)]],
    ['only failures', () => [failed(A), failed(B)]],
  ] as Array<[string, () => ProbeAnswer[]]>)('%s boots normally, after one pass over both entries and no Discord request', async (_what, pass) => {
    h.pass = pass();
    expect(await decideBoot()).toEqual({ mode: 'normal' });
    expect(h.probed).toEqual([[A, B]]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('every address refusing the login boots in maintenance', async () => {
    h.pass = [refused(A), refused(B)];
    expect(await decideBoot()).toMatchObject({ mode: 'maintenance', cause: 'login-refused' });
    expect(h.probed).toEqual([[A, B]]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a probe whose statement failed after its login counts as accepted', async () => {
    h.pass = [{ ...failed(A), loggedIn: true }, refused(B)];
    expect(await decideBoot()).toEqual({ mode: 'normal' });
  });
});

describe('NB130: the restart of a process stopped for a newer main', () => {
  it('is asked for only once /data/.main-seen.json holds that main', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    _resetMaintenance();
    const sent: any[] = [];
    _setMaintenanceSender(message => { sent.push(message); });
    setStepLayers({ startLeave });
    const restarts = () => sent.filter(m => m.type === 'control:restart-bot').length;
    // Nothing listens on port 1, so the backend connects nowhere.
    const [OLD, NEW] = ['postgres://bot@127.0.0.1:1/bot', 'postgres://bot@127.0.0.1:1/new'];
    const down = (entry: string): ProbeAnswer => ({ ...failed(entry), cause: 'a timeout' } as ProbeAnswer);
    let answers = [answered(OLD), down(NEW)];
    const seen = fakeTieFile();
    const chooser = new MainChooser({
      entries: () => parseAddressList(`${OLD}, ${NEW}`),
      probe: async entries => entries.map(e => answers.find(a => a.entry === e.raw)!),
      readNotice: async () => ({ kind: 'none' }),
      sendWaitDm: async () => ({ ok: true }),
      markerStoreId: () => 'S',
      noticeCheckOff: () => false,
      nodeName: () => 'node-a',
      onWait: () => undefined,
      keeper: new TieKeeper(fakeTieFile().file, new SeenKeeper(seen.file)),
    });
    const backend = _startPostgresRuntime(chooser);
    setStepLayers({ databaseStopWhy: () => backend.latchReason() });
    try {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(chooser.chosen()).toBe(OLD);
      seen.failWrite = 'ENOSPC: no space left on device';
      answers = [answered(OLD), answered(NEW, { generation: 2, machine: 'N' })];
      for (let i = 0; i < 60 && backend.latchReason() === null; i++) await vi.advanceTimersByTimeAsync(1_000);
      expect(backend.latchReason()).not.toBeNull();
      answers = [answered(OLD), down(NEW)];
      await vi.advanceTimersByTimeAsync(120_000);
      expect(restarts()).toBe(0);
      const line = vi.mocked(console.error).mock.calls.map(c => String(c[0])).find(l => l.startsWith('[Maintenance] '))!;
      expect(line).toMatch(/^\[Maintenance\] 3 saves in a row left changes unsaved: file \/data\/\.main-seen\.json; the bot process stays off Discord \(.+\) and does not restart until they are saved or the operator restarts it, which drops them$/);
      expect(sent.filter(m => m.type === 'maintenance:mode').at(-1)?.data).toMatchObject({ mode: 'held', held: { unsavedGuilds: 0, unsavedFiles: 1 } });
      seen.failWrite = null;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(JSON.parse(seen.text()!).mains[0]).toMatchObject({ generation: 2, machine: 'N' });
      expect(restarts()).toBe(1);
    } finally {
      chooser.stop();
      setMainChooser(null);
      setStepLayers({ startLeave: () => undefined, databaseStopWhy: () => null });
      _resetMaintenance();
      _setMaintenanceSender(null);
      await backend.stop?.();
    }
  });
});

describe('NB130: the restart of a process that never stopped writing', () => {
  const FILE = dataPath('.main-seen.json');
  // Nothing listens on port 1, so the backend connects nowhere.
  const [OLD, NEW] = ['postgres://bot@127.0.0.1:1/bot', 'postgres://bot@127.0.0.1:1/new'];
  const WAITS = '/data/.main-seen.json could not be written (ENOSPC: no space left on device), so it does not hold the newest main database this bot process has seen, and a restart would forget that main. The process does not restart or stop by itself until the file holds it, and tries again at every check. Repair the disk or the file; a restart by hand ends the wait without that record';
  const sent: any[] = [];
  const restarts = () => sent.filter(m => m.type === 'control:restart-bot').length;
  let answers: ProbeAnswer[] = [];
  let running: { chooser: MainChooser; backend: ReturnType<typeof _startPostgresRuntime> } | null = null;

  /** A process that chose the first main of `list`, over the process's own keeper and the real file. */
  async function start(list: string[]): Promise<MainChooser> {
    const chooser = new MainChooser({
      ...mainChooserDeps(),
      entries: () => parseAddressList(list.join(', ')),
      probe: async entries => entries.map(e => answers.find(a => a.entry === e.raw)!),
      readNotice: async () => ({ kind: 'none' }),
      markerStoreId: () => 'S',
    });
    running = { chooser, backend: _startPostgresRuntime(chooser) };
    await vi.advanceTimersByTimeAsync(1_000);
    return chooser;
  }

  beforeEach(() => {
    // A real Date: the retry of a rename in atomicWriteFileSync waits on it.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    fs.rmSync(FILE, { force: true });
    _resetMaintenance();
    sent.length = 0;
    h.dms = [];
    _setMaintenanceSender(message => { sent.push(message); });
  });
  afterEach(async () => {
    h.failWrite = false;
    running?.chooser.stop();
    await running?.backend.stop?.();
    running = null;
    setMainChooser(null);
    setStepLayers({ startLeave: () => undefined });
    _resetMaintenance();
    _resetDiscordState();
    _setMaintenanceSender(null);
    fs.rmSync(FILE, { force: true });
  });

  it('after its claims lapsed: it waits until /data/.main-seen.json holds its main, and the state and one message to the owner name the file', async () => {
    answers = [answered(OLD), answered(NEW, { generation: 2, machine: 'N' })];
    h.failWrite = true;
    const chooser = await start([OLD, NEW]);
    expect(chooser.chosen()).toBe(NEW);
    const watch = watchDataBackend({ onLoginRefused: () => undefined, askDatabase: async () => 'answers' })!;
    expect(restartForShards('take shard 3', () => null)).toBe(false);
    expect(recordHoldsRestart()).toBe(WAITS);
    expect(recordHoldsReshard('alpha')).toBe('/data/.main-seen.json on alpha could not be written (ENOSPC: no space left on device), so a restart there would forget the newest main database its bot process has seen; repair the disk or the file; the bot tries again at every check');
    closeMaintenanceGate('hook', 'm');
    noteClaimsLapsed(20);
    await watch.probeNow();
    answers = [answered(OLD), { ...failed(NEW), cause: 'a timeout' } as ProbeAnswer];
    await vi.advanceTimersByTimeAsync(120_000);
    expect(restarts()).toBe(0);
    expect(sent.filter(m => m.type === 'maintenance:mode').at(-1)?.data).toMatchObject({ mode: 'held', held: { unsavedGuilds: 0, unsavedFiles: 1 } });
    expect(discordState()).toEqual({ state: 'waiting', detail: `in maintenance. ${WAITS}` });
    expect(vi.mocked(console.error).mock.calls.map(c => String(c[0])).filter(l => l.includes('saves in a row')))
      .toEqual([expect.stringContaining(' left changes unsaved: file /data/.main-seen.json; the bot process stays off Discord (in maintenance) ')]);
    expect(h.dms).toHaveLength(1);
    expect(h.dms[0]).toMatch(/^The bot on .+ is waiting: /);
    expect(h.dms[0]).toContain(`${WAITS}. Until then the bot process stays off Discord (in maintenance).`);
    const other = { resaveHeld: () => undefined, heldFiles: () => ['/data/other.json'] };
    const named = () => vi.mocked(console.error).mock.calls.filter(c => /^\[Maintenance\] \d+ saves in a row left changes unsaved: .*file \/data\/other\.json/.test(String(c[0]))).length;
    addHeldSaver(other);
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect([named(), h.dms.length]).toEqual([1, 1]);
    } finally {
      removeHeldSaver(other);
    }
    h.failWrite = false;
    await vi.advanceTimersByTimeAsync(40_000);
    expect(JSON.parse(fs.readFileSync(FILE, 'utf8')).mains).toEqual([{ storeId: 'S', generation: 2, machine: 'N', since: '2026-11-01', addresses: ['127.0.0.1:1/new'] }]);
    expect(restarts()).toBe(1);
    expect(recordHoldsReshard('alpha')).toBeNull();
    expect(discordState()).toEqual({ state: 'waiting', detail: 'in maintenance' });
  });

  it.each<[string, string[], boolean]>([
    ['with one address and a /data that takes no write', [OLD], true],
    ['with two addresses and the record on file', [OLD, NEW], false],
  ])('%s: a restart for shards is asked for, and a leave restarts at once', async (_what, list, failWrite) => {
    answers = [answered(OLD, { generation: 2 }), answered(NEW, { generation: 2, machine: 'M', inRecovery: true })];
    h.failWrite = failWrite;
    await start(list);
    startLeave('The hook says running');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(restarts()).toBe(1);
    _resetMaintenance();
    _setMaintenanceSender(message => { sent.push(message); });
    expect(restartForShards('take shard 3', () => null)).toBe(true);
    expect(h.dms).toEqual([]);
  });
});

describe('test 8: the data layer waits while the pass chose no main (B3)', () => {
  it('stays starting with the wait reason, and serves nothing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const waits: Array<string | null> = [];
    const chooser = new MainChooser({
      entries: () => parseAddressList(LIST),
      probe: async () => [answered(A), answered(B)],
      readNotice: async () => ({ kind: 'none' }),
      sendWaitDm: async () => ({ ok: true }),
      markerStoreId: () => 'S',
      noticeCheckOff: () => false,
      nodeName: () => 'node-a',
      onWait: reason => { waits.push(reason); },
    });
    const backend = _startPostgresRuntime(chooser);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(getDataBootStatus().state).toBe('starting');
    expect(backend.chosenEntry()).toBeNull();
    expect(waits.at(-1)).toBe(tieText(1, 'db1:5432/bot (M)', 'db2:5432/bot (M)'));
    expect(fetchSpy).not.toHaveBeenCalled();
    chooser.stop();
    await backend.stop?.();
  });
});
