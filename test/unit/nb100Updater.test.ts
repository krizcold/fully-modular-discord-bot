import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeManager, NOT_FOUND, updateStatus, type Answer, type FakeManager } from '../helpers/fakeManager';

// NB100: the managed updater says whether an update was accepted, refused or can't be confirmed, and follows it to its
// end: the outcome, five minutes without an answer, a manager without update-status, or an id the manager does not know.

vi.mock('../../src/bot/internalSetup/utils/appStoreManager', () => ({
  getAppStoreManager: () => ({ getInstalledModules: () => [] }),
}));

const NOW = Date.parse('2026-12-22T10:00:00.000Z');
const at = (ms: number) => new Date(NOW + ms).toISOString();
const NO_ANSWER = "Can't confirm how the update ended: the manager has not answered for 5 minutes.";

let manager: FakeManager;
let updater: typeof import('../../updaters/updater_managed/index');

beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv('BOT_ID', 'b1');
  vi.stubEnv('BOT_MANAGER_UPDATE_TOKEN', 't1');
  vi.stubEnv('BOT_MANAGER_INTERNAL_URL', 'http://manager.test:8080');
  updater = await import('../../updaters/updater_managed/index');
  vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  manager = fakeManager();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const pass = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);
const status = () => updater.getUpdateStatus();
const accepted = { status: 200, body: { success: true, message: 'Update started', updateId: 'u1' } };
const statusReads = () => manager.requests.filter(r => r === 'GET update-status').length;

describe('the answer to an update request', () => {
  it('accepted: carries the id, and the update buttons stay locked for the follow', async () => {
    manager.answers = { 'request-update': accepted, 'update-status': updateStatus({ id: 'u1', phase: 'building', startedAt: at(5) }) };
    expect(await updater.triggerUpdate()).toMatchObject({ success: true, outcome: 'accepted', updateId: 'u1', since: NOW });
    expect(status().inProgress).toBe(true);
    await pass(5);
    expect(status()).toMatchObject({ inProgress: true, phaseText: 'Building the new version. The bot stays online meanwhile.' });
  });

  it('refused: carries the reason of the body, unlocks, and starts no follow', async () => {
    manager.answers = { 'request-update': { status: 409, body: { success: false, error: 'The bot is busy (restart)' } } };
    const result = await updater.triggerUpdate();
    expect(result).toMatchObject({ success: false, outcome: 'refused', error: 'The bot is busy (restart)' });
    expect(updater.describeUpdateTrigger(result)).toBe('The update did not start: The bot is busy (restart)');
    expect(status().inProgress).toBe(false);
    await pass(60);
    expect(manager.requests).toEqual(['POST request-update']);
  });

  it('a 503 of a manager that shuts down is a refusal with its reason', async () => {
    manager.answers = { 'request-update': { status: 503, body: { success: false, error: 'The manager is shutting down' } } };
    expect(await updater.triggerUpdate()).toMatchObject({ outcome: 'refused', error: 'The manager is shutting down' });
  });

  it('no answer within 120 s: unknown, then the running update is followed', async () => {
    manager.answers = { 'request-update': 'silent', 'update-status': updateStatus({ id: 'x', phase: 'building', startedAt: at(1000) }) };
    const asked = updater.triggerUpdate();
    await pass(119);
    expect(manager.requests).toHaveLength(1);
    let settled = false;
    void asked.then(() => { settled = true; });
    await pass(0);
    expect(settled).toBe(false);
    await pass(1);
    const result = await asked;
    expect(result).toMatchObject({ success: false, outcome: 'unknown' });
    expect(updater.describeUpdateTrigger(result)).toBe("Can't confirm whether the update started: the manager did not answer.");
    expect(status().inProgress).toBe(true);
    await pass(5);
    expect(status().phaseText).toBe('Building the new version. The bot stays online meanwhile.');
    manager.answers['update-status'] = updateStatus(null, { id: 'x', result: 'updated', startedAt: at(1000), text: 'Updated to 3f2b8c1.' });
    await pass(5);
    expect(status()).toMatchObject({ inProgress: false, lastUpdate: 'Updated to 3f2b8c1.' });
  });

  it('a 500 is unknown and names what the manager returned', async () => {
    manager.answers = { 'request-update': { status: 500, body: { success: false, error: 'boom' } }, 'update-status': NOT_FOUND };
    expect(await updater.triggerUpdate()).toMatchObject({ outcome: 'unknown', error: "Can't confirm whether the update started: the manager returned 500: boom" });
  });
});

describe('the four ends of a follow', () => {
  beforeEach(() => { manager.answers['request-update'] = accepted; });

  it("the outcome: every phase is told, then the manager's text ends it word for word", async () => {
    const told: Array<[boolean, string | undefined]> = [];
    updater.setUpdateListener(ended => { told.push([ended, status().phaseText ?? status().lastUpdate]); });
    const running = (phase: string) => updateStatus({ id: 'u1', phase, startedAt: at(5) }, { id: 'u0', startedAt: at(-9e6), text: 'Updated to 9b62dca.' });
    const text = "The update to 3f2b8c1 failed while it was built, so nothing was changed. src/index.ts(12,5): error TS2322: Type '*x*'";
    manager.answers['update-status'] = running('building');
    await updater.triggerUpdate();
    await pass(10);
    for (const phase of ['starting', 'checking', 'going-back']) {
      manager.answers['update-status'] = running(phase);
      await pass(5);
    }
    manager.answers['update-status'] = updateStatus(null, { id: 'u1', result: 'failed', startedAt: at(5), text });
    await pass(5);
    expect(told).toEqual([
      [false, 'Building the new version. The bot stays online meanwhile.'],
      [false, 'Starting the new version'],
      [false, 'Going back to the version from before'],
      [true, text],
    ]);
    expect(status()).toMatchObject({ inProgress: false, lastUpdate: text });
    const reads = statusReads();
    await pass(60);
    expect(statusReads()).toBe(reads);
  });

  it.each<[Answer]>([['silent'], ['down']])('five minutes without an answer (%#)', async answer => {
    manager.answers['update-status'] = answer;
    await updater.triggerUpdate();
    await pass(290);
    expect(status().inProgress).toBe(true);
    await pass(40);
    expect(status()).toMatchObject({ inProgress: false, lastUpdate: NO_ANSWER });
  });

  it('five minutes of answers that cannot be used name what the manager returned, also when the last read got none', async () => {
    const unusable = "Can't confirm how the update ended: the manager gave no usable answer for 5 minutes (Bot Manager returned 502).";
    manager.answers['update-status'] = { status: 502, body: {} };
    await updater.triggerUpdate();
    await pass(290);
    expect(status().inProgress).toBe(true);
    await pass(40);
    expect(status()).toMatchObject({ inProgress: false, lastUpdate: unusable });
    await updater.triggerUpdate();
    await pass(200);
    manager.answers['update-status'] = 'down';
    await pass(130);
    expect(status()).toMatchObject({ inProgress: false, lastUpdate: unusable });
    await updater.triggerUpdate();
    await pass(330);
    expect(status()).toMatchObject({ inProgress: false, lastUpdate: NO_ANSWER });
  });

  it('an unusable answer from before a running one is not named at the end', async () => {
    manager.answers['update-status'] = { status: 502, body: {} };
    await updater.triggerUpdate();
    await pass(10);
    manager.answers['update-status'] = updateStatus({ id: 'u1', phase: 'starting', startedAt: at(5) });
    await pass(5);
    manager.answers['update-status'] = 'down';
    await pass(310);
    expect(status()).toMatchObject({ inProgress: false, lastUpdate: NO_ANSWER });
  });

  it('an answer in between starts the five minutes again', async () => {
    manager.answers['update-status'] = 'down';
    await updater.triggerUpdate();
    await pass(280);
    manager.answers['update-status'] = updateStatus({ id: 'u1', phase: 'starting', startedAt: at(5) });
    await pass(5);
    manager.answers['update-status'] = 'down';
    await pass(290);
    expect(status().inProgress).toBe(true);
    await pass(20);
    expect(status().inProgress).toBe(false);
  });

  it("today's manager: accepted with no id, then 404", async () => {
    manager.answers = { 'request-update': { status: 200, body: { success: true, message: 'Update started' } }, 'update-status': NOT_FOUND };
    expect(await updater.triggerUpdate()).toMatchObject({ outcome: 'accepted', updateId: undefined });
    await pass(5);
    expect(status()).toMatchObject({ inProgress: false, lastUpdate: "Can't confirm how the update ended: this manager does not report how an update ends." });
  });

  it.each([
    ['nothing runs', updateStatus(null, { id: 'u0', startedAt: at(50), text: 'Updated to 9b62dca.' })],
    ['another update runs', updateStatus({ id: 'u9', phase: 'building', startedAt: at(50) }, null)],
  ])('an id the manager does not know, %s', async (_name, answer) => {
    manager.answers['update-status'] = answer;
    await updater.triggerUpdate();
    await pass(5);
    expect(status()).toMatchObject({ inProgress: false, lastUpdate: "Can't confirm how the update ended: the manager does not know this update." });
  });
});

describe('a follow without an id', () => {
  const unknown = async (last: unknown) => {
    manager.answers = { 'request-update': 'down', 'update-status': updateStatus(null, last) };
    await updater.triggerUpdate();
    await pass(5);
    expect(status().inProgress).toBe(false);
    return status().lastUpdate;
  };

  it('shows the last update only when it began at the press or later', async () => {
    expect(await unknown({ id: 'x', startedAt: at(0), text: 'Updated to 3f2b8c1.' })).toBe('Updated to 3f2b8c1.');
  });

  it.each([[{ id: 'x', startedAt: at(-1), text: 'Updated to 9b62dca.' }], [{ id: 'x', text: 'Updated to 9b62dca.' }], [null]])("says can't confirm for an earlier, undated or missing one (%#)", async last => {
    expect(await unknown(last)).toBe("Can't confirm how the update ended: the manager has recorded no update that began after this request.");
  });
});

describe('the follow after a start', () => {
  it('locks nothing until an answer shows a running update, then follows it to its end', async () => {
    let reads = 0;
    manager.answers['update-status'] = () => (++reads < 3 ? 'down' : updateStatus({ id: 'u1', phase: 'checking', startedAt: at(-60_000) }));
    const done = updater.followUpdate();
    await pass(6);
    expect(status().inProgress).toBe(false);
    await pass(5);
    expect(status()).toMatchObject({ inProgress: true, phaseText: 'Starting the new version' });
    manager.answers['update-status'] = updateStatus(null, { id: 'u1', startedAt: at(-60_000), text: 'Updated to 3f2b8c1. Left out: poll.' });
    await pass(5);
    await done;
    expect(status()).toMatchObject({ inProgress: false, lastUpdate: 'Updated to 3f2b8c1. Left out: poll.' });
  });

  it('gives up after five minutes and never locked', async () => {
    manager.answers['update-status'] = 'down';
    void updater.followUpdate();
    await pass(310);
    expect(status()).toMatchObject({ inProgress: false, lastUpdate: NO_ANSWER });
  });

  it('a manager without update-status leaves no last update, and one log line says so', async () => {
    manager.answers['update-status'] = NOT_FOUND;
    await updater.followUpdate();
    expect(status().inProgress).toBe(false);
    expect(status().lastUpdate).toBeUndefined();
    const lines = vi.mocked(console.log).mock.calls.map(c => String(c[0]));
    expect(lines).toEqual(['[Updater] This manager has no update status route, so the panels show no last update']);
  });

  it("a 404 after a running update was seen says can't confirm", async () => {
    manager.answers['update-status'] = updateStatus({ id: 'u1', phase: 'checking', startedAt: at(0) });
    void updater.followUpdate();
    await pass(1);
    manager.answers['update-status'] = NOT_FOUND;
    await pass(5);
    expect(status()).toMatchObject({ inProgress: false, lastUpdate: "Can't confirm how the last update ended: this manager does not report how an update ends." });
  });

  it('shows nothing before the first update', async () => {
    manager.answers['update-status'] = updateStatus(null, null);
    await updater.followUpdate();
    expect(status().lastUpdate).toBeUndefined();
  });

  it('one follow per process: a press during it gives it the new update', async () => {
    manager.answers = { 'request-update': accepted, 'update-status': 'down' };
    const boot = updater.followUpdate();
    await pass(200);
    await updater.triggerUpdate();
    expect(updater.followUpdate()).toBe(boot);
    const before = statusReads();
    await pass(50);
    expect(statusReads() - before).toBe(10);
    await pass(240);
    expect(status().inProgress).toBe(true);
    manager.answers['update-status'] = updateStatus(null, { id: 'u0', startedAt: at(200_001), text: 'Updated to 9b62dca.' });
    await pass(5);
    expect(status()).toMatchObject({ inProgress: false, lastUpdate: "Can't confirm how the update ended: the manager does not know this update." });
  });

  it('a refused press while an update is followed keeps the lock', async () => {
    manager.answers = { 'request-update': { status: 409, body: { success: false, error: 'busy' } }, 'update-status': updateStatus({ id: 'u1', phase: 'building', startedAt: at(0) }) };
    void updater.followUpdate();
    await pass(1);
    await updater.triggerUpdate();
    expect(status().inProgress).toBe(true);
  });
});

describe('the update check', () => {
  it.each([
    [{ success: true, checked: false, hasUpdates: false, message: 'The source could not be fetched' }, 'The source could not be fetched'],
    [{ success: true, hasUpdates: false, behindBy: 0, cantConfirm: 'The head could not be read' }, 'The head could not be read'],
  ])('checked false or cantConfirm is not a check (%#)', async (body, reason) => {
    manager.answers.updates = { status: 200, body };
    expect(await updater.checkForUpdates()).toMatchObject({ success: false, error: reason });
    expect(status().lastCheck).toBeUndefined();
  });

  it('stops waiting after 120 s', async () => {
    manager.answers.updates = 'silent';
    const check = updater.checkForUpdates();
    await pass(120);
    expect(await check).toMatchObject({ success: false, error: 'Bot Manager did not answer within 120 seconds' });
  });
});

it('updater_local exports the same functions', async () => {
  const local = await import('../../updaters/updater_local/index');
  expect(Object.keys(local).sort()).toEqual(Object.keys(updater).sort());
  expect(await local.triggerUpdate()).toMatchObject({ success: false, outcome: 'refused' });
  expect(await local.readUpdateProgress()).toEqual({ state: 'none' });
});
