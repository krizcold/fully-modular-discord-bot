import { spawnSync } from 'child_process';
import { createRequire, syncBuiltinESMExports } from 'module';
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB104: the rollback route over a real BotManager and a fake child. The bot's files change only while no bot process
// is left and no other operation is under way.

const safety = vi.hoisted(() => ({ recordCrash: vi.fn(), isInSafeMode: () => false, getStatus: () => ({}), validateHealth: () => () => undefined }));
const store = vi.hoisted(() => ({ run: async (): Promise<any> => { throw new Error('not set'); } }));
vi.mock('../../src/utils/updateSafety', () => ({ getSafetyManager: () => safety }));
vi.mock('child_process', async orig => {
  const actual = await orig<typeof import('child_process')>();
  const { fakeFork } = await import('../helpers/forkMock');
  const fork = vi.fn(() => fakeFork());
  return { ...actual, fork, default: { ...actual, fork } };
});

vi.mock('../../src/updater', async orig => ({
  ...(await orig<any>()),
  triggerModuleUpdate: () => store.run(),
  triggerAllModuleUpdates: () => store.run(),
}));

import { BotManager } from '../../src/webui/botManager';
import { createUpdateRouter } from '../../src/webui/routes/update';
import { createAppStoreRoutes } from '../../src/webui/routes/appstore';
import { getInstallQueue } from '../../src/webui/utils/installQueue';
import { getAppStoreManager } from '../../src/bot/internalSetup/utils/appStoreManager';
import { setRollbackRunning } from '../../src/webui/utils/rollbackGate';
import { postRestore } from '../../src/webui/backups/restore';
import { _resetRestoreStateForTests, restoreOp, setRestoreOp } from '../../src/webui/backups/restoreState';
import { dataPath } from '../../src/utils/dataRoot';
import { resetDataBackendCache } from '../../src/utils/envLoader';
import { setBackendKind } from '../helpers/backendKind';
import { forkLogin, forks } from '../helpers/forkMock';
import { FakeDb } from '../helpers/fakePg';
import { ENV, JOURNAL, MARKER, readJson, serviceFor, writeJson } from '../helpers/migrationRig';
import { exitChild, freshWriterLock, quiet, resetForks } from '../helpers/nb10Rig';

const require = createRequire(import.meta.url);
const { useAppRoot } = require('../helpers/appRoot.cjs') as { useAppRoot: (root: string) => () => void };
const appRoot = dataPath('app');
const DONE = { status: 200, body: { success: true, message: "Rollback successful. The bot's container must be restarted, which builds the bot from the restored files." } };
const refused = (what: string) => ({
  status: 409, body: { success: false, error: `${what}, so the rollback did not begin and nothing was changed. Try again once that has ended.` },
});
const CHILD_LEFT = {
  status: 500,
  body: { success: false, error: "The bot was told to stop, but its process did not end within 50 seconds, so no file was changed. Try again; if the process still does not end, restart the bot's container first." },
};
const EXITING = {
  status: 409, body: { success: false, error: 'The web panel is shutting down, so no file was changed. Run the rollback again once it is back.' },
};
const CONTAINER_FIRST = { success: false, reason: 'container_restart_needed', error: "The bot's container must be restarted, which builds the bot from the restored files." };
const START_REFUSED = { success: false, reason: 'operation_in_progress', error: "A rollback of the bot's files is running; try again once it has ended" };
const unfinished = (folder: string, cause: string) =>
  `The rollback did not finish: not every file of ${folder} could be replaced (${cause}). ${folder} can now hold files of both versions. The backup is unchanged; run the rollback again to complete it.`;
const SNAPSHOT = 'hourly-2020-01-01T00-00-00-000Z';
const LIVE = { custom: ['live.txt'], modules: ['live-module'], built: true, marker: true };
const RESTORED = { custom: ['old.txt'], modules: ['old-module'], built: false, marker: false };

let restoreFs: () => void;
let bot: BotManager;

function write(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x');
}

const files = () => ({
  custom: fs.readdirSync(path.join(appRoot, 'custom')),
  modules: fs.readdirSync(dataPath('appstore-modules')),
  built: fs.existsSync(path.join(appRoot, 'build')) && fs.existsSync(path.join(appRoot, 'dist', 'index.js')),
  marker: fs.existsSync(dataPath('applied-version.json')),
});

const child = () => forks.children.at(-1);
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** The route, asked in the caller's turn; `answer` stays null until it answered. */
function ask(): { answer: null | { status: number; body: any }; done: Promise<void> } {
  const asked = { answer: null as null | { status: number; body: any }, done: Promise.resolve() };
  let status = 200;
  const res = { status: (code: number) => { status = code; return res; }, json: (body: unknown) => { asked.answer = { status, body }; } };
  const route = (createUpdateRouter(bot).stack as any[]).find(layer => layer.route?.path === '/rollback/:timestamp').route;
  asked.done = Promise.resolve(route.stack[0].handle({ params: { timestamp: '1' } }, res));
  return asked;
}

async function rollback(): Promise<{ status: number; body: any } | null> {
  const asked = ask();
  await pass(100);
  await asked.done;
  return asked.answer;
}

async function start(): Promise<void> {
  const pending = bot.start();
  await pass(600);
  expect((await pending).success).toBe(true);
}

/** Holds the copy of the backup's custom folder until let() is called. */
function heldCopy(): { reached: Promise<void>; let: () => void } {
  const real = fs.promises.cp.bind(fs.promises);
  let reach!: () => void;
  let go!: () => void;
  const reached = new Promise<void>(resolve => { reach = resolve; });
  const gate = new Promise<void>(resolve => { go = resolve; });
  vi.spyOn(fs.promises, 'cp').mockImplementationOnce((async (...args: Parameters<typeof real>) => {
    reach();
    await gate;
    return real(...args);
  }) as typeof fs.promises.cp);
  return { reached, let: go };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  resetForks();
  freshWriterLock('webui');
  _resetRestoreStateForTests();
  setBackendKind('file');
  quiet();
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  for (const dir of [appRoot, dataPath('backups'), dataPath('appstore-modules')]) fs.rmSync(dir, { recursive: true, force: true });
  write(path.join(appRoot, 'custom', 'live.txt'));
  write(path.join(appRoot, 'build', 'index.js'));
  write(path.join(appRoot, 'dist', 'index.js'));
  write(dataPath('appstore-modules', 'live-module', 'index.js'));
  write(dataPath('applied-version.json'));
  write(dataPath('backups', 'backup-1', 'metadata.json'));
  write(dataPath('backups', 'backup-1', 'custom', 'old.txt'));
  write(dataPath('backups', 'backup-1', 'appstore-modules', 'old-module', 'index.js'));
  restoreFs = useAppRoot(appRoot);
  bot = new BotManager();
});

afterEach(() => {
  bot.cancelCrashRestart();
  setRollbackRunning(false);
  vi.restoreAllMocks();
  restoreFs();
  vi.useRealTimers();
  _resetRestoreStateForTests();
  delete process.env.DATA_BACKEND;
  resetDataBackendCache();
});

describe('a rollback asked while another operation is under way: 409, nothing changed, nothing stopped', () => {
  it('a start; once it has ended the rollback runs', async () => {
    forkLogin.on = false;
    const starting = bot.start();
    await pass(100);
    expect(await rollback()).toEqual(refused('The bot is being started'));
    expect(files()).toEqual(LIVE);
    expect(child().signals).toEqual([]);
    await pass(6_000);
    expect((await starting).success).toBe(true);
    expect(await rollback()).toEqual(DONE);
    expect(files()).toEqual(RESTORED);
  });

  it('a restart, while its old process stops and while its new one starts; once it has ended the rollback runs', async () => {
    await start();
    const old = child();
    forks.holdExit = true;
    const restarting = bot.restart();
    expect(await rollback()).toEqual(refused('The bot is being restarted'));
    expect(old.signals).toEqual(['SIGTERM']);
    forkLogin.on = false;
    exitChild(old);
    await pass(100);
    expect(child()).not.toBe(old);
    expect(await rollback()).toEqual(refused('The bot is being restarted'));
    expect(files()).toEqual(LIVE);
    expect(child().signals).toEqual([]);
    await pass(6_000);
    expect((await restarting).success).toBe(true);
    forks.holdExit = false;
    expect(await rollback()).toEqual(DONE);
    expect(files()).toEqual(RESTORED);
  });

  it('a restart the bot process asked for that waits for the start to end', async () => {
    forkLogin.on = false;
    void bot.start();
    await pass(100);
    void bot.requestRestart();
    expect(await rollback()).toEqual(refused('The bot is being restarted'));
    expect(files()).toEqual(LIVE);
    expect(child().signals).toEqual([]);
  });

  it("a reshard's hand-over", async () => {
    await start();
    forks.holdExit = true;
    child().emit('message', { type: 'control:reshard-retire', data: { attempt: 'a-1' } });
    expect(await rollback()).toEqual(refused('The bot is handing over to its second bot process'));
    expect(files()).toEqual(LIVE);
  });

  it.each([
    ['a backup restore', () => setRestoreOp({ kind: 'restore', name: 'hourly' }), () => setRestoreOp(null), 'A backup restore is running'],
    ['a data migration', () => { bot.takeMigrationLock({ jobId: 'j', to: 'postgres' } as any); }, () => bot.releaseMigrationLock(), 'A data migration is running'],
  ])('%s; once it has ended the rollback runs', async (_what, begin, end, words) => {
    await start();
    begin();
    expect(await rollback()).toEqual(refused(words));
    expect(files()).toEqual(LIVE);
    expect(child().signals).toEqual([]);
    end();
    expect(await rollback()).toEqual(DONE);
    expect(files()).toEqual(RESTORED);
  });

  it('another rollback', async () => {
    await start();
    forks.holdExit = true;
    const first = ask();
    expect(await rollback()).toEqual(refused('Another rollback is running'));
    exitChild(child());
    await pass(100);
    await first.done;
    expect(first.answer).toEqual(DONE);
  });
});

describe('the bot process and the files', () => {
  it('with no bot running the files are replaced', async () => {
    expect(await rollback()).toEqual(DONE);
    expect(files()).toEqual(RESTORED);
  });

  it('the files of a running bot change only after its process has ended', async () => {
    await start();
    forks.holdExit = true;
    // The first file call of a rollback; the folders alone would show a change only once its real I/O has landed.
    const firstCall = vi.spyOn(fs.promises, 'mkdir');
    const asked = ask();
    await pass(30_000);
    expect(firstCall).not.toHaveBeenCalled();
    expect(asked.answer).toBeNull();
    expect(child().signals).toEqual(['SIGTERM']);
    expect(files()).toEqual(LIVE);
    exitChild(child());
    await pass(100);
    await asked.done;
    expect(asked.answer).toEqual(DONE);
    expect(files()).toEqual(RESTORED);
  });

  it('a process that outlives its kill: the answer says so and no file changed, a second try too; a try after its exit runs', async () => {
    await start();
    forks.holdExit = true;
    for (let i = 0; i < 2; i++) {
      const asked = ask();
      await pass(49_000);
      expect(asked.answer).toBeNull();
      await pass(2_000);
      await asked.done;
      expect(asked.answer).toEqual(CHILD_LEFT);
      expect(files()).toEqual(LIVE);
    }
    expect(child().signals).toEqual(['SIGTERM', 'SIGKILL']);
    exitChild(child());
    expect(await rollback()).toEqual(DONE);
    expect(files()).toEqual(RESTORED);
  });

  it('a process that ended with its channel still open is no process left', async () => {
    await start();
    forks.holdExit = true;
    child().connected = true;
    const asked = ask();
    exitChild(child());
    await pass(51_000);
    await asked.done;
    expect(asked.answer).toEqual(DONE);
    expect(files()).toEqual(RESTORED);
  });

  it("the stop at the container's exit still waits for the process while a rollback does, and the rollback then changes no file", async () => {
    await start();
    forks.holdExit = true;
    const asked = ask();
    bot.beginExit();
    let stopped = false;
    const stopping = bot.shutdown(false).then(() => { stopped = true; });
    await pass(1_000);
    expect(stopped).toBe(false);
    exitChild(child());
    await pass(100);
    await stopping;
    await asked.done;
    expect(asked.answer).toEqual(EXITING);
    expect(files()).toEqual(LIVE);
  });

  it('a rollback asked once the web panel began to exit changes no file and stops nothing', async () => {
    await start();
    bot.beginExit();
    expect(await rollback()).toEqual(EXITING);
    expect(files()).toEqual(LIVE);
    expect(child().signals).toEqual([]);
  });
});

describe('nothing else that moves the bot\'s data begins until the files are replaced', () => {
  it.each([
    ['a data migration', async () => bot.migrationBotState(), { ok: false, error: START_REFUSED.error }, { ok: true }],
    ['a backup restore', () => postRestore(bot, SNAPSHOT), { status: 409, body: { success: false, error: START_REFUSED.error } }, { status: 404, body: { success: false, error: `No complete backup is named ${SNAPSHOT}.` } }],
  ])('%s, while the process stops and while the copy runs; once the rollback has ended it is let through', async (_what, begin, refusal, through) => {
    await start();
    forks.holdExit = true;
    const asked = ask();
    expect(await begin()).toEqual(refusal);
    const copy = heldCopy();
    exitChild(child());
    await pass(100);
    await copy.reached;
    expect(await begin()).toEqual(refusal);
    expect(restoreOp()).toBeNull();
    copy.let();
    await asked.done;
    expect(asked.answer).toEqual(DONE);
    expect(await begin()).toEqual(through);
  });

  it.each([
    ['finishes an earlier migration', 'postgres', { state: 'done', jobId: 'job-earlier-1' }],
    ['asks for a new migration', 'file', { error: 'The data is already on file' }],
  ] as const)('a POST that %s: 409 before the lock, no file of the migration written; once the rollback has ended it is answered', async (_what, to, through) => {
    const marker = to === 'postgres' ? { live: 'postgres', storeId: 's1', flippedAt: 1, migration: 'job-earlier-1' } : { live: 'file', storeId: null, flippedAt: 1 };
    const journal = { jobId: 'job-earlier-1', to: 'postgres', stage: 'env', storeId: 's1', startedAt: 1 };
    try {
      await start();
      forks.holdExit = true;
      const asked = ask();
      writeJson(MARKER, marker);
      if (to === 'postgres') writeJson(JOURNAL, journal);
      const take = vi.spyOn(bot, 'takeMigrationLock');
      const post = () => serviceFor(new FakeDb(), bot).post({ jobId: 'job-asked-001', to });
      const copy = heldCopy();
      for (const step of ['the process stops', 'the copy runs']) {
        if (step === 'the copy runs') {
          exitChild(child());
          await pass(100);
          await copy.reached;
        }
        expect(await post(), step).toEqual({ status: 409, body: { success: false, error: START_REFUSED.error } });
        expect(take).not.toHaveBeenCalled();
        expect(readJson(MARKER)).toEqual(marker);
        if (to === 'postgres') expect(readJson(JOURNAL)).toEqual(journal);
        expect(fs.existsSync(ENV)).toBe(false);
      }
      copy.let();
      await asked.done;
      expect(asked.answer).toEqual(DONE);
      expect((await post()).body).toMatchObject(through);
      expect(take).toHaveBeenCalledTimes(1);
    } finally {
      for (const file of [MARKER, JOURNAL, ENV]) fs.rmSync(file, { force: true });
    }
  });
});

describe('an App Store operation and a rollback refuse each other', () => {
  const STORE = 'An App Store install, update or uninstall is running';
  const REFUSED = { status: 409, body: { success: false, error: START_REFUSED.error } };

  async function call(router: any, method: string, routePath: string, req: object): Promise<{ status: number; body: any }> {
    const answer = { status: 200, body: null as any };
    const res = { status: (code: number) => { answer.status = code; return res; }, json: (body: unknown) => { answer.body = body; return res; } };
    const layer = router.stack.find((l: any) => l.route?.path === routePath && l.route.methods[method]);
    await layer.route.stack.at(-1).handle({ params: { name: 'alpha' }, body: {}, ...req }, res);
    return answer;
  }

  /** What the App Store does next waits until let() is called. */
  function heldStore(result: unknown): { run: () => Promise<any>; let: () => void } {
    let go!: () => void;
    const gate = new Promise<void>(resolve => { go = resolve; });
    return { run: async () => { await gate; return result; }, let: go };
  }

  it.each([
    ['install', 'post', '/modules/:name/install'],
    ['uninstall', 'delete', '/modules/:name'],
  ])('an %s', async (kind, method, routePath) => {
    const manager = getAppStoreManager();
    vi.spyOn(manager, 'isModuleInstalled').mockReturnValue(kind === 'uninstall');
    const held = heldStore(true);
    const work = vi.spyOn(manager, kind === 'install' ? 'installModule' : 'uninstallModule').mockImplementation(held.run);
    const router = createAppStoreRoutes(bot);
    const job = () => call(router, method, routePath, { body: { repoId: 'r' } });
    const ended = () => new Promise<void>(resolve => { getInstallQueue().once('completed', () => resolve()); getInstallQueue().once('failed', () => resolve()); });

    const first = ended();
    expect((await job()).status).toBe(202);
    expect(await rollback()).toEqual(refused(STORE));
    expect(files()).toEqual(LIVE);
    held.let();
    await first;
    await pass(10);

    const copy = heldCopy();
    const asked = ask();
    expect(await job()).toEqual(REFUSED);
    await copy.reached;
    expect(await job()).toEqual(REFUSED);
    expect(work).toHaveBeenCalledTimes(1);
    copy.let();
    await asked.done;
    expect(asked.answer).toEqual(DONE);
    const last = ended();
    expect((await job()).status).toBe(202);
    await last;
  });

  it.each(['/modules/:name', '/modules', '/modules-and-reload', '/module-and-reload/:name'])('an update, POST %s', async routePath => {
    const update = (router = createUpdateRouter(bot)) => call(router, 'post', routePath, {});
    const held = heldStore({ success: false, moduleName: 'alpha', totalAttempted: 0, totalUpdated: 0, updated: [], failed: [], checkErrors: [], skipped: [], error: 'x' });
    const run = vi.fn(held.run);
    store.run = run;
    const first = update();
    expect(await rollback()).toEqual(refused(STORE));
    expect(files()).toEqual(LIVE);
    held.let();
    expect((await first).status).toBe(200);

    const copy = heldCopy();
    const asked = ask();
    await copy.reached;
    expect(await update()).toEqual(REFUSED);
    expect(run).toHaveBeenCalledTimes(1);
    copy.let();
    await asked.done;
    expect(asked.answer).toEqual(DONE);
    expect((await update()).status).toBe(200);
  });
});

describe('the creation or the deletion of a backup and a rollback refuse each other', () => {
  const BACKUP = "A backup of the bot's files is being created or deleted";
  const names = () => fs.readdirSync(dataPath('backups')).filter(name => name.startsWith('backup-')).sort();

  async function call(method: string, routePath: string): Promise<{ status: number; body: any }> {
    const answer = { status: 200, body: null as any };
    const res = { status: (code: number) => { answer.status = code; return res; }, json: (body: unknown) => { answer.body = body; } };
    const layer = (createUpdateRouter(bot).stack as any[]).find(l => l.route?.path === routePath && l.route.methods[method]);
    await layer.route.stack[0].handle({ params: { timestamp: '1' }, body: {} }, res);
    return answer;
  }

  it.each([['a deletion', 'delete', '/backup/:timestamp'], ['a creation', 'post', '/backup']])('%s asked while the files are replaced: 409, the backups are as they were, the rollback ends whole', async (_what, method, routePath) => {
    const copy = heldCopy();
    const asked = ask();
    await copy.reached;
    expect(await call(method, routePath)).toEqual({ status: 409, body: { success: false, error: START_REFUSED.error } });
    expect(names()).toEqual(['backup-1']);
    copy.let();
    await asked.done;
    expect(asked.answer).toEqual(DONE);
    expect(files()).toEqual(RESTORED);
    expect((await call(method, routePath)).status).toBe(200);
  });

  it('a rollback asked while a backup is created: 409, nothing changed; once it has ended the rollback runs', async () => {
    const copy = heldCopy();
    const creating = call('post', '/backup');
    await copy.reached;
    expect(await rollback()).toEqual(refused(BACKUP));
    expect(files()).toEqual(LIVE);
    copy.let();
    expect((await creating).status).toBe(200);
    expect(await rollback()).toEqual(DONE);
  });

  it('a rollback asked while its backup is deleted: 409, nothing changed', async () => {
    const real = fs.promises.rm.bind(fs.promises);
    let go!: () => void;
    const gate = new Promise<void>(resolve => { go = resolve; });
    vi.spyOn(fs.promises, 'rm').mockImplementationOnce((async (...args: Parameters<typeof real>) => { await gate; return real(...args); }) as typeof fs.promises.rm);
    const deleting = call('delete', '/backup/:timestamp');
    expect(await rollback()).toEqual(refused(BACKUP));
    expect(files()).toEqual(LIVE);
    go();
    expect((await deleting).status).toBe(200);
    expect(names()).toEqual([]);
  });
});

describe('NB136: the lock file that rollback.js run by hand takes too', () => {
  const lockFile = dataPath('backups', '.rollback.lock');
  const names = () => fs.readdirSync(dataPath('backups')).filter(name => name.startsWith('backup-')).sort();
  const heldBy = (pid: number, role: string) => fs.writeFileSync(lockFile, JSON.stringify({ pid, start: null, role, at: 1 }));
  const failing = (code: string) => {
    const real = fs.openSync.bind(fs);
    vi.spyOn(fs, 'openSync').mockImplementation(((...args: Parameters<typeof real>) => {
      if (args[0] === lockFile) throw Object.assign(new Error(code), { code });
      return real(...args);
    }) as typeof fs.openSync);
    syncBuiltinESMExports();
  };

  async function change(method: 'delete' | 'post'): Promise<{ status: number; body: any }> {
    const answer = { status: 200, body: null as any };
    const res = { status: (code: number) => { answer.status = code; return res; }, json: (body: unknown) => { answer.body = body; } };
    const routePath = method === 'post' ? '/backup' : '/backup/:timestamp';
    const layer = (createUpdateRouter(bot).stack as any[]).find(l => l.route?.path === routePath && l.route.methods[method]);
    await layer.route.stack[0].handle({ params: { timestamp: '1' }, body: {} }, res);
    return answer;
  }

  it.each([
    ['rollback', 'Another rollback is running'],
    ['backup', "A backup of the bot's files is being created or deleted"],
  ])('held by a process that lives (%s): the rollback is refused before the bot stops, a creation and a deletion too; once it is free the rollback runs and frees it', async (role, words) => {
    await start();
    heldBy(process.ppid, role);
    const held = fs.readFileSync(lockFile, 'utf8');
    expect(await rollback()).toEqual(refused(words));
    for (const method of ['post', 'delete'] as const) {
      expect(await change(method)).toEqual({ status: 409, body: { success: false, error: `${words}; try again once it has ended` } });
    }
    expect(files()).toEqual(LIVE);
    expect(names()).toEqual(['backup-1']);
    expect(child().signals).toEqual([]);
    expect(fs.readFileSync(lockFile, 'utf8')).toBe(held);
    fs.rmSync(lockFile);
    expect(await rollback()).toEqual(DONE);
    expect(files()).toEqual(RESTORED);
    expect(fs.existsSync(lockFile)).toBe(false);
  });

  it('held by a process that ended: the rollback runs', async () => {
    heldBy(spawnSync(process.execPath, ['-e', '0']).pid, 'rollback');
    expect(await rollback()).toEqual(DONE);
    expect(files()).toEqual(RESTORED);
    expect(fs.existsSync(lockFile)).toBe(false);
  });

  it('while the files are replaced, rollback.js run by hand restores, creates and removes nothing', async () => {
    write(dataPath('backups', 'backup-2', 'metadata.json'));
    write(dataPath('backups', 'backup-2', 'custom', 'newer.txt'));
    const copy = heldCopy();
    const asked = ask();
    await copy.reached;
    const before = files();
    for (const [args, undone] of [
      [['rollback', 'backup-2'], 'no file was changed'],
      [['cleanup', '1', '--yes'], 'no backup was removed'],
      [['create'], 'no snapshot was created'],
    ] as const) {
      const ran = spawnSync(process.execPath, ['-r', require.resolve('../helpers/appRoot.cjs'), require.resolve('../../rollback.js'), ...args], {
        env: { ...process.env, SMDB_TEST_APP_ROOT: appRoot }, encoding: 'utf8',
      });
      expect(ran.stderr).toBe(`[Rollback] Refused: Another rollback is running (process ${process.pid}), so ${undone}. Try again once it has ended.\n`);
      expect(ran.status).toBe(1);
    }
    expect(files()).toEqual(before);
    expect(names()).toEqual(['backup-1', 'backup-2']);
    copy.let();
    await asked.done;
    expect(asked.answer).toEqual(DONE);
    expect(files()).toEqual(RESTORED);
  });

  it('a rollback that fails frees it', async () => {
    vi.spyOn(fs.promises, 'cp').mockRejectedValueOnce(new Error('the disk is full'));
    expect((await rollback())?.status).toBe(500);
    expect(fs.existsSync(lockFile)).toBe(false);
  });

  it.each(['EACCES', 'ENOSPC'])('that cannot be written (%s): the rollback and a creation say so and change nothing; only a full disk lets a deletion through', async code => {
    await start();
    failing(code);
    const cause = `/data/backups/.rollback.lock could not be written (${code})`;
    expect(await rollback()).toEqual({ status: 500, body: { success: false, error: `${cause}, so the rollback did not begin and nothing was changed. Correct that, then run the rollback again.` } });
    const notChanged = { status: 500, body: { success: false, error: `${cause}, so nothing was changed` } };
    expect(await change('post')).toEqual(notChanged);
    expect(files()).toEqual(LIVE);
    expect(child().signals).toEqual([]);
    expect(names()).toEqual(['backup-1']);
    const deleted = await change('delete');
    if (code === 'ENOSPC') expect(deleted.status).toBe(200);
    else expect(deleted).toEqual(notChanged);
    expect(names()).toEqual(code === 'ENOSPC' ? [] : ['backup-1']);
  });

  it('that cannot be read: the answer says that another rollback can\'t be ruled out, and nothing changed', async () => {
    fs.mkdirSync(lockFile);
    expect(await rollback()).toEqual({
      status: 500,
      body: { success: false, error: "can't confirm that no other rollback runs: /data/backups/.rollback.lock could not be read (EISDIR), so the rollback did not begin and nothing was changed. Correct that, then run the rollback again." },
    });
    expect(files()).toEqual(LIVE);
  });

  it('that cannot be removed after the rollback: the answer stands and the log says what is refused', async () => {
    const real = fs.unlinkSync.bind(fs);
    vi.spyOn(fs, 'unlinkSync').mockImplementation(p => {
      if (p === lockFile) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      real(p);
    });
    syncBuiltinESMExports();
    expect(await rollback()).toEqual(DONE);
    expect(console.error).toHaveBeenCalledWith('[Backup] Could not remove /data/backups/.rollback.lock (EBUSY). It still names this process, so rollback.js run by hand is refused until the container restarts.');
  });
});

describe('a rollback that could not remove the build', () => {
  const rmFails = (failing: string) => {
    const real = fs.promises.rm.bind(fs.promises);
    vi.spyOn(fs.promises, 'rm').mockImplementation((async (...args: Parameters<typeof real>) => {
      if (args[0] === failing) throw new Error('it is busy');
      return real(...args);
    }) as typeof fs.promises.rm);
  };

  it('once the build was touched a Start and a Restart are refused until the container starts again', async () => {
    rmFails('/app/dist');
    expect((await rollback())?.status).toBe(500);
    for (const again of [bot.start(), bot.restart()]) {
      expect(await Promise.race([again, pass(1_000).then(() => 'it began')])).toEqual(CONTAINER_FIRST);
    }
    expect(forks.children).toHaveLength(0);
  });

  it('a build that was not touched still starts', async () => {
    rmFails(dataPath('applied-version.json'));
    expect((await rollback())?.status).toBe(500);
    await start();
  });
});

describe('nothing starts the bot until the files are replaced', () => {
  it('a Start and a Restart asked in the same turn as the rollback, and while the process stops', async () => {
    await start();
    forks.holdExit = true;
    const asked = ask();
    expect(await bot.restart()).toEqual(START_REFUSED);
    expect(await bot.start()).toEqual(START_REFUSED);
    void bot.requestRestart();
    await pass(1_000);
    expect(await bot.restart()).toEqual(START_REFUSED);
    const copy = heldCopy();
    exitChild(child());
    await pass(100);
    await copy.reached;
    await pass(60_000);
    expect(asked.answer).toBeNull();
    expect(await bot.start()).toEqual(START_REFUSED);
    expect(await bot.restart()).toEqual(START_REFUSED);
    expect(forks.children).toHaveLength(1);
    copy.let();
    await asked.done;
    expect(asked.answer).toEqual(DONE);
    for (const again of [bot.start(), bot.restart()]) {
      expect(await Promise.race([again, pass(1_000).then(() => 'it began')])).toEqual(CONTAINER_FIRST);
    }
    expect(forks.children).toHaveLength(1);
  });

  it('the automatic start after a crash', async () => {
    await start();
    exitChild(child(), 1);
    const copy = heldCopy();
    const asked = ask();
    await copy.reached;
    await pass(60_000);
    expect(forks.children).toHaveLength(1);
    copy.let();
    await asked.done;
    await pass(60_000);
    expect(asked.answer).toEqual(DONE);
    expect(forks.children).toHaveLength(1);
  });

  it("the container's first start; a rollback that failed lets the next start through", async () => {
    const asked = ask();
    vi.spyOn(fs.promises, 'cp').mockRejectedValueOnce(new Error('the disk is full'));
    expect(await bot.start()).toEqual(START_REFUSED);
    await asked.done;
    expect(asked.answer).toEqual({ status: 500, body: { success: false, error: unfinished('/app/custom', 'the disk is full') } });
    await start();
  });
});
