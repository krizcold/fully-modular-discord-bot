import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB130: a maintenance boot leaves once /data/.main-seen.json holds the newest main its passes have seen. The poll, the
// leave and the keeper are the production ones, over nx5Rig's fake sessions. This file marks its process as booted in
// maintenance, so it holds only these cases.

const h = vi.hoisted(() => ({ failWrite: false, dms: [] as string[], nonces: [] as string[], process: 'p-1', dmAnswer: { ok: true } as object }));
vi.mock('../../src/bot/internalSetup/utils/pgClient', async orig => ({
  ...(await orig<any>()),
  shortLivedClient: (config: any) => (globalThis as any).__nx5Session(config),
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
vi.mock('../../src/bot/internalSetup/fleet/processId', () => ({ processId: () => h.process }));
vi.mock('../../src/utils/ownerMessages', async orig => ({
  ...(await orig<any>()),
  sendOwnerDm: async (text: string, nonce: string) => { h.dms.push(text); h.nonces.push(nonce); return h.dmAnswer; },
}));

import fs from 'fs';
import { setBackendKind } from '../helpers/backendKind';
import { entry, fakeSession, world } from '../helpers/nx5Rig';
import { dataPath } from '../../src/utils/dataRoot';
import { maintenanceFilePath, writeMaintenanceFile } from '../../src/utils/maintenanceFile';
import { waitNonce } from '../../src/utils/ownerMessages';
import { _resetDiscordState, discordState } from '../../src/bot/internalSetup/fleet/discordState';
import {
  _resetMaintenance, _setMaintenanceSender, _setMaintenanceTiming, enterMaintenance, runMaintenanceBoot,
} from '../../src/bot/internalSetup/utils/maintenance';

(globalThis as any).__nx5Session = fakeSession;
const FILE = dataPath('.main-seen.json');
const SECOND = 1_000;
const WAITS = (why: string) =>
  `/data/.main-seen.json ${why}, so it does not hold the newest main database this bot process has seen, and a restart would forget that main. The process does not restart or stop by itself until the file holds it, and tries again at every check. Repair the disk or the file; a restart by hand ends the wait without that record`;
const FULL = 'could not be written (ENOSPC: no space left on device)';
const NEW_AT_3 = { mains: [{ storeId: null, generation: 3, machine: 'db-new', since: '2026-11-16', addresses: ['db-new:5432/bot'] }] };

const sent: any[] = [];
let logs: string[] = [];
const restarts = () => sent.filter(m => m.type === 'control:restart-bot').length;
const onFile = () => (fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : null);
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  // A real Date: the retry of a rename in atomicWriteFileSync waits on it.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  setBackendKind('postgres');
  fs.rmSync(FILE, { force: true });
  sent.length = 0;
  logs = [];
  h.dms = [];
  h.nonces = [];
  h.process = 'p-1';
  h.dmAnswer = { ok: true };
  const capture = (...args: unknown[]) => { logs.push(String(args[0])); };
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(capture);
  _setMaintenanceSender(message => { sent.push(message); });
});
afterEach(() => {
  h.failWrite = false;
  (globalThis as any).__nx5Session = fakeSession;
  _resetMaintenance();
  _resetDiscordState();
  _setMaintenanceSender(null);
  world.clear();
  setBackendKind(null);
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(FILE, { force: true });
  fs.rmSync(maintenanceFilePath(), { force: true });
});

/** A maintenance boot by the hook over these hosts, whose poll has passed twice. */
async function boot(...hosts: string[]): Promise<void> {
  vi.stubEnv('DATA_BACKEND_URL', hosts.map(entry).join(', '));
  _setMaintenanceTiming({ filePollMs: SECOND });
  writeMaintenanceFile('maintenance', 'm');
  await runMaintenanceBoot({ cause: 'hook', message: 'm' }, { shardRecord: () => null });
  await tick(2 * SECOND);
}

describe('NB130: the leave of a maintenance boot', () => {
  // The keeper is the process's one: this case comes first, while it has seen no main.
  it('with one address and a /data that takes no write, it restarts at once', async () => {
    world.set('db-main', { generation: 2, order: null });
    h.failWrite = true;
    await boot('db-main');
    writeMaintenanceFile('running', 'm');
    await tick(2 * SECOND);
    expect(restarts()).toBe(1);
    expect([onFile(), h.dms]).toEqual([null, []]);
  });

  it('a newer main seen, the file not writable and that main then silent: no restart until the file holds it, and the log, the state and one message to the owner name the file', async () => {
    world.set('db-old', { generation: 2, order: null });
    world.set('db-new', { generation: 3, order: null });
    h.failWrite = true;
    await boot('db-old', 'db-new');
    expect(discordState()).toEqual({ state: 'waiting', detail: 'in maintenance' });
    writeMaintenanceFile('running', 'm');
    await tick(2 * SECOND);
    world.set('db-new', { hang: true });
    await tick(120 * SECOND);
    expect(restarts()).toBe(0);
    expect(logs).toContain('[Maintenance] 3 saves in a row left changes unsaved: file /data/.main-seen.json; the bot process stays in maintenance and does not restart until they are saved or the operator restarts it, which drops them');
    expect(sent.filter(m => m.type === 'maintenance:mode').at(-1)?.data).toMatchObject({ mode: 'held', held: { unsavedGuilds: 0, unsavedFiles: 1 } });
    expect(discordState()).toEqual({ state: 'waiting', detail: `in maintenance. ${WAITS(FULL)}` });
    expect(discordState().detail!.length).toBeLessThan(500);
    expect(h.dms).toHaveLength(1);
    expect(h.dms[0]).toMatch(/^The bot on .+ is waiting: /);
    expect(h.dms[0]).toContain(`${WAITS(FULL)}. Until then the bot process stays in maintenance.`);
    h.failWrite = false;
    await tick(20 * SECOND);
    expect(onFile()).toEqual(NEW_AT_3);
    expect(restarts()).toBe(1);
  });

  it('a file that cannot be read holds it too, until the file is deleted', async () => {
    world.set('db-old', { generation: 2, order: null });
    world.set('db-new', { generation: 3, order: null });
    fs.writeFileSync(FILE, '{"mains": [');
    await boot('db-old', 'db-new');
    writeMaintenanceFile('running', 'm');
    await tick(60 * SECOND);
    expect(restarts()).toBe(0);
    expect(discordState().detail).toMatch(/^in maintenance\. \/data\/\.main-seen\.json cannot be read \(.+\), so it does not hold the newest main/);
    fs.rmSync(FILE);
    await tick(10 * SECOND);
    expect(onFile()).toEqual(NEW_AT_3);
    expect(restarts()).toBe(1);
  });

  it('the answer to the hook counts the file while it is not written, and says saved once it is', async () => {
    world.set('db-old', { generation: 2, order: null });
    world.set('db-new', { generation: 3, order: null });
    h.failWrite = true;
    await boot('db-old', 'db-new');
    expect(await enterMaintenance('m')).toMatchObject({ saved: false, unsavedGuilds: 0, unsavedFiles: 1 });
    h.failWrite = false;
    expect(await enterMaintenance('m')).toEqual({ saved: true });
    expect(onFile()).toEqual(NEW_AT_3);
  });

  it('a message to the owner that could not be sent is logged with its cause', async () => {
    world.set('db-old', { generation: 2, order: null });
    world.set('db-new', { generation: 3, order: null });
    h.failWrite = true;
    h.dmAnswer = { ok: false, cause: 'Discord did not answer' };
    await boot('db-old', 'db-new');
    writeMaintenanceFile('running', 'm');
    await tick(60 * SECOND);
    expect(h.dms).toHaveLength(1);
    expect(logs).toContain('[Maintenance] The message to the owner could not be sent (Discord did not answer)');
  });

  it('two bot processes that wait send under nonces of their own, which are not those of their boot waits, so Discord drops neither message', async () => {
    world.set('db-old', { generation: 2, order: null });
    world.set('db-new', { generation: 3, order: null });
    h.failWrite = true;
    for (const id of ['p-1', 'p-2']) {
      h.process = id;
      await boot('db-old', 'db-new');
      writeMaintenanceFile('running', 'm');
      await tick(60 * SECOND);
      _resetMaintenance();
      _resetDiscordState();
    }
    expect(h.dms).toHaveLength(2);
    expect(new Set([...h.nonces, waitNonce('p-1'), waitNonce('p-2')]).size).toBe(4);
  });

  it('the answer to the hook comes within the time it was given while a database hangs', async () => {
    world.set('db-old', { generation: 2, order: null });
    world.set('db-new', { generation: 3, order: null });
    h.failWrite = true;
    await boot('db-old', 'db-new');
    world.set('db-new', { hang: true });
    let answer: unknown = null;
    void enterMaintenance('m', { saveBoundMs: 2 * SECOND }).then(a => { answer = a; });
    await tick(3 * SECOND);
    expect(answer).toMatchObject({ saved: false, unsavedFiles: 1 });
  });

  it('the answer to the hook waits for a newer main that answers after the old one, and the file then holds it', async () => {
    world.set('db-old', { generation: 2, order: null });
    world.set('db-new', { generation: 3, order: null });
    h.failWrite = true;
    await boot('db-old', 'db-new');
    h.failWrite = false;
    world.set('db-new', { generation: 4, order: null, connectMs: 500 });
    let held: unknown = null;
    void enterMaintenance('m').then(() => { held = onFile(); });
    await tick(600);
    expect(held).toEqual({ mains: [{ ...NEW_AT_3.mains[0], generation: 4 }] });
  });

  it('a check of the databases that fails is logged, and the answer to the hook still counts the file', async () => {
    world.set('db-old', { generation: 2, order: null });
    world.set('db-new', { generation: 3, order: null });
    h.failWrite = true;
    await boot('db-old', 'db-new');
    const broken = new Error('no session');
    (globalThis as any).__nx5Session = () => { throw broken; };
    expect(await enterMaintenance('m')).toMatchObject({ saved: false, unsavedFiles: 1 });
    expect(vi.mocked(console.error)).toHaveBeenCalledWith('[Maintenance] The check of the databases failed:', broken);
  });

  it('with two addresses and the record on file, it restarts at once', async () => {
    world.set('db-old', { generation: 2, order: null });
    world.set('db-new', { generation: 3, order: null });
    await boot('db-old', 'db-new');
    writeMaintenanceFile('running', 'm');
    await tick(2 * SECOND);
    expect(restarts()).toBe(1);
    expect(onFile()).toEqual(NEW_AT_3);
  });
});
