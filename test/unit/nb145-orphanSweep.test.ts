import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB145: a full registration on a machine that does not have the module version another machine runs. The real
// registerCommands, apply and rows; Discord and the loader are fakes.

const h = vi.hoisted(() => {
  process.env.GUILD_ID = 'g-test';
  return { local: [] as any[] };
});

vi.mock('../../src/bot/internalSetup/utils/getLocalCommands', () => ({ default: () => h.local }));
vi.mock('../../src/bot/internalSetup/utils/dataManager', async orig => ({
  ...(await orig<any>()),
  loadGlobalData: () => ({ guildId: 'g-test' }),
  saveGlobalData: () => true,
}));
vi.mock('../../src/bot/internalSetup/utils/moduleReloader', async orig => {
  const real = await orig<any>();
  const { reloaderMock } = await import('../helpers/nb6FakeLoader');
  return { ...real, ...reloaderMock };
});

import fs from 'fs';
import path from 'path';
import { dataPath } from '../../src/utils/dataRoot';
import registerCommands from '../../src/bot/internalSetup/events/clientReady/registerCommands';
import { clearLoadFailures } from '../../src/bot/internalSetup/utils/loadFailures';
import { startShaOf } from '../../src/bot/internalSetup/utils/moduleCrashes';
import { noneRuns } from '../../src/bot/internalSetup/utils/sharedRecords';
import { getModuleRegistry } from '../../src/bot/internalSetup/utils/moduleRegistry';
import { applyRig, reloaderFakes } from '../helpers/nb6ApplyRig';
import { pgError } from '../helpers/sharedRows';

const rig = applyRig();
const fakes = { ...reloaderFakes };
const files = (version: string) => ({ 'module.json': JSON.stringify({ name: 'm', version }) });
const OTHER = 'another machine runs a version of these modules that this machine does not run, or has not said yet whether their current version runs there: m';
/** The version whose code this machine runs. */
let running: string | null = null;

function fakeClient() {
  const deleted: string[] = [];
  const stored = new Map<string, any>([['new', { id: 'new', name: 'new', type: 1 }], ['group', { id: 'group', name: 'Mod Tools', type: 3 }]]);
  const commands = {
    fetch: async (opts?: any) => (opts?.guildId ? new Map() : new Map(stored)),
    create: async () => ({}),
    edit: async () => ({}),
    delete: async (id: string) => {
      if (!stored.delete(id)) throw Object.assign(new Error('Unknown application command'), { code: 10063 });
      deleted.push(id);
    },
  };
  return { client: { application: { commands }, guilds: { cache: new Map() } } as any, deleted };
}

/** `running` is the version applied, or none after a failure, unless given. */
function machine(row?: { state: 'applied' | 'failed'; sha: string; error?: string; running?: string | null }, live = true): void {
  rig.state.rows.machines.set('BRAVO', { name: 'BRAVO', live });
  if (!row) return;
  const rows = rig.state.rows.moduleStatus.get('m') ?? new Map();
  rows.set('BRAVO', { node_name: 'BRAVO', sha: row.sha, state: row.state, error: row.error ?? null, at: '2026-11-07T10:00:00.000Z', process_id: 'p-BRAVO', seq: 1 });
  rig.state.rows.moduleStatus.set('m', rows);
  rig.state.rows.setRunning('BRAVO', 'm', row.running === undefined ? (row.state === 'applied' ? row.sha : null) : row.running);
}

/** Version 2.0.0 failed here, so this machine went back to 1.0.0, and its next start loaded that one. */
async function keptPrevious(): Promise<string> {
  const s = await rig.inPlace('m', files('1.0.0'));
  const u = await rig.publish('m', files('2.0.0'), '2.0.0');
  reloaderFakes.loadModuleUnmarked = async (_client, name) => {
    const { version } = JSON.parse(rig.live('m')!['module.json'].toString());
    return version === '2.0.0' ? { success: false, moduleName: name, error: 'boom' } : { success: true, moduleName: name, late: false };
  };
  expect(await rig.apply('m', u)).toMatchObject({ outcome: 'failed', kept: 'previous' });
  clearLoadFailures();
  running = s;
  return u;
}

beforeEach(async () => {
  clearLoadFailures();
  await rig.setup();
  running = null;
  vi.spyOn(getModuleRegistry(), 'getModule').mockImplementation(() => (running === null ? undefined : { manifest: { name: 'm' }, sha: running, commands: [] } as any));
  const file = dataPath('global', 'appstore', 'config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ autoCleanup: true }));
  h.local = [];
});
afterEach(async () => {
  Object.assign(reloaderFakes, fakes);
  clearLoadFailures();
  await rig.teardown();
});

describe('a machine that kept the previous version after a failed update', () => {
  it('another machine runs the new version: its commands stay, and the note and the log say why', async () => {
    const u = await keptPrevious();
    machine({ state: 'applied', sha: u });
    const { client, deleted } = fakeClient();
    expect(await registerCommands(client)).toMatchObject({ sweep: 'skipped', deleted: 0, note: `orphan sweep skipped: ${OTHER}` });
    expect(deleted).toEqual([]);
    expect(rig.state.lines).toContain(`[Cleanup] Orphan command sweep skipped; their commands would be deleted. A${OTHER.slice(1)}`);
    expect(rig.state.lines).toContain(`[ModTools] Kept the global entry "Mod Tools" (Type: Message): ${OTHER}`);
  });

  it('the other machine has not said yet whether it runs it: the commands stay', async () => {
    await keptPrevious();
    machine();
    const { client, deleted } = fakeClient();
    await registerCommands(client);
    expect(deleted).toEqual([]);
  });

  it.each([
    ['is down', (u: string) => machine({ state: 'applied', sha: u }, false)],
    ['runs no version', (u: string) => machine({ state: 'failed', sha: u, error: noneRuns('boom') })],
    ['does not exist', () => undefined],
    ['failed at the same update and runs the same previous version', (u: string) => machine({ state: 'failed', sha: u, error: 'boom', running })],
  ])('the other machine %s: the sweep runs as before', async (_what, other) => {
    other(await keptPrevious());
    const { client, deleted } = fakeClient();
    expect(await registerCommands(client)).toMatchObject({ sweep: 'done' });
    expect(deleted.sort()).toEqual(['group', 'new']);
  });

  it('the rows cannot be read: the commands stay, and the note says why', async () => {
    machine({ state: 'applied', sha: await keptPrevious() });
    rig.state.rows.fault = sql => (sql.startsWith('SELECT m.module, n.node_name') ? pgError('42501', 'permission denied') : undefined);
    const { client, deleted } = fakeClient();
    const result = await registerCommands(client);
    expect(deleted).toEqual([]);
    expect(result?.note).toBe("orphan sweep skipped: can't confirm whether another machine runs a module version that this machine does not have (permission denied)");
  });
});

describe('a machine that has the current version', () => {
  it('the sweep runs while another machine runs it too', async () => {
    running = await rig.inPlace('m', files('1.0.0'));
    machine({ state: 'applied', sha: running });
    const { client, deleted } = fakeClient();
    expect(await registerCommands(client)).toMatchObject({ sweep: 'done' });
    expect(deleted.sort()).toEqual(['group', 'new']);
  });

  it.each([
    ['the update failed there and the previous version runs', (u: string, s: string) => machine({ state: 'failed', sha: u, error: 'boom', running: s })],
    ['it has not applied the update yet', (_u: string, s: string) => machine({ state: 'applied', sha: s })],
    ['it has no row yet', () => machine()],
  ])('another machine does not run it (%s): the commands of the version there stay, and go at the registration after it runs the current one', async (_what, other) => {
    const s = await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    expect(await rig.apply('m', u)).toMatchObject({ outcome: 'applied' });
    running = u;
    other(u, s);
    const { client, deleted } = fakeClient();
    expect(await registerCommands(client)).toMatchObject({ sweep: 'skipped', note: `orphan sweep skipped: ${OTHER}` });
    expect(deleted).toEqual([]);
    machine({ state: 'applied', sha: u });
    expect(await registerCommands(client)).toMatchObject({ sweep: 'done' });
    expect(deleted.sort()).toEqual(['group', 'new']);
  });

  it('a start of that version that has not ended counts as having it', async () => {
    const s = await rig.inPlace('m', files('1.0.0'));
    const u = await rig.publish('m', files('2.0.0'), '2.0.0');
    machine({ state: 'applied', sha: u });
    const { readStoreRecord, writeStoreRecord } = await import('../../src/bot/internalSetup/utils/sharedRecords');
    const read = readStoreRecord();
    if (!read.ok) throw new Error(read.reason);
    read.record.modules.m = { ...read.record.modules.m, applying: { from: s, to: u, backup: null, displaced: 'backups', tag: '1:ALPHA', version: '2.0.0', updatedBy: null } };
    writeStoreRecord(read.record);
    running = startShaOf('m');
    const { client } = fakeClient();
    expect(await registerCommands(client)).toMatchObject({ sweep: 'done' });
  });
});
