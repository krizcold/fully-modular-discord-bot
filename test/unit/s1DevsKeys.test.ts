import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({ saved: [] as Array<[string, unknown]>, installed: [] as string[] }));
vi.mock('../../src/bot/internalSetup/utils/appStoreManager', async orig => ({
  ...(await orig<any>()),
  getAppStoreManager: () => ({
    isModuleInstalled: () => false,
    installModule: async (name: string) => { store.installed.push(name); return true; },
    saveCredentialsAwaited: async (name: string, credentials: unknown) => { store.saved.push([name, credentials]); return true; },
  }),
}));

// S1 rows 15 to 17 (webui-rework S1.md, decisions 11 and 12): the dev list is env DEVS alone, and a module's keys are
// never set by an install.
import { ensureConfigPopulated, getConfigProperty, ROOT_CONFIG_PATH } from '../../src/bot/internalSetup/utils/configManager';
import { flushAll } from '../../src/bot/internalSetup/utils/dataManager';
import { checkPanelPermissions, isDevUser } from '../../src/bot/internalSetup/utils/panel/panelPermissions';
import { createAppStoreRoutes } from '../../src/webui/routes/appstore';
import { InstallQueue, type InstallJob } from '../../src/webui/utils/installQueue';
import { dataPath } from '../../src/utils/dataRoot';

const FILE_DEV = '111111111111111111';
const ENV_DEV = '222222222222222222';

function seed(config: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(ROOT_CONFIG_PATH), { recursive: true });
  fs.writeFileSync(ROOT_CONFIG_PATH, JSON.stringify(config));
}

function route(router: any, method: string, routePath: string): (req: any, res: any) => any {
  const layer = router.stack.find((l: any) => l.route?.path === routePath && l.route.methods[method]);
  return layer.route.stack[0].handle;
}

function fakeRes(): any {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.json = (body: any) => { res.body = body; return res; };
  return res;
}

const botManager: any = { loadModule: async () => ({ success: true }) };

function finished(queue: InstallQueue): Promise<InstallJob> {
  return new Promise(resolve => {
    queue.once('completed', resolve);
    queue.once('failed', resolve);
  });
}

let savedDevs: string | undefined;

beforeEach(async () => {
  savedDevs = process.env.DEVS;
  delete process.env.DEVS;
  store.saved.length = 0;
  store.installed.length = 0;
  await flushAll();
  fs.rmSync(ROOT_CONFIG_PATH, { force: true });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
  if (savedDevs === undefined) delete process.env.DEVS;
  else process.env.DEVS = savedDevs;
  vi.restoreAllMocks();
  await flushAll();
  fs.rmSync(ROOT_CONFIG_PATH, { force: true });
});

describe('row 15: DEVS is read from the env only', () => {
  it('a DEVS key in config.json is ignored: env DEVS answers, and with no env the list is empty', () => {
    seed({ DEVS: [FILE_DEV] });
    process.env.DEVS = ENV_DEV;
    expect(getConfigProperty('DEVS')).toEqual([ENV_DEV]);
    delete process.env.DEVS;
    expect(getConfigProperty('DEVS')).toEqual([]);
  });

  it('the env value is split on commas with each id trimmed; a placeholder counts as unset', () => {
    process.env.DEVS = `${FILE_DEV}, ${ENV_DEV},`;
    expect(getConfigProperty('DEVS')).toEqual([FILE_DEV, ENV_DEV]);
    process.env.DEVS = 'OPTIONAL_comma_separated_ids';
    expect(getConfigProperty('DEVS')).toEqual([]);
  });

  it('on a JSON bot the populate removes DEVS from an existing config.json and keeps the schema keys', async () => {
    seed({ DEVS: [FILE_DEV], testMode: true });
    expect(ensureConfigPopulated()).toBe('written');
    await flushAll();
    const stored = JSON.parse(fs.readFileSync(ROOT_CONFIG_PATH, 'utf8'));
    expect(stored).not.toHaveProperty('DEVS');
    expect(stored.testMode).toBe(true);
  });

  it('the populate of a missing config.json writes no DEVS key', async () => {
    expect(ensureConfigPopulated()).toBe('written');
    await flushAll();
    expect(JSON.parse(fs.readFileSync(ROOT_CONFIG_PATH, 'utf8'))).not.toHaveProperty('DEVS');
  });
});

describe('row 16: the panel checks use env DEVS', () => {
  const devPanel: any = { id: 'raw', name: 'raw', description: 'raw', panelScope: 'guild', devOnly: true };
  const discord = (userId: string): any => ({ client: {}, interaction: {}, panelId: 'raw', userId, guildId: 'g1', accessMethod: 'guild_panel' });

  it('a user listed only in config.json is refused a dev-only panel; a user in env DEVS passes', () => {
    seed({ DEVS: [FILE_DEV] });
    process.env.DEVS = ENV_DEV;
    expect(checkPanelPermissions(devPanel, discord(FILE_DEV))).toBe(false);
    expect(isDevUser(FILE_DEV)).toBe(false);
    expect(checkPanelPermissions(devPanel, discord(ENV_DEV))).toBe(true);
    expect(isDevUser(ENV_DEV)).toBe(true);
  });
});

describe('row 17: an install never carries a module\'s keys', () => {
  const credentialsDir = dataPath('global', 'appstore', 'credentials');
  const install = (body: unknown) => {
    const router = createAppStoreRoutes(botManager);
    const res = fakeRes();
    route(router, 'post', '/modules/:name/install')({ params: { name: 'm1' }, body }, res);
    return res;
  };

  it('a body with credentials answers 400 naming the smdb verb, and nothing is queued or saved', async () => {
    const before = fs.existsSync(credentialsDir) ? fs.readdirSync(credentialsDir) : [];
    const res = install({ repoId: 'r1', credentials: { API_KEY: 'made-up' } });
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ success: false, error: "Set a module's keys with smdb appstore credentials-set m1 first; nothing was installed." });
    await new Promise(r => setTimeout(r, 20));
    expect(store.installed).toEqual([]);
    expect(store.saved).toEqual([]);
    expect(fs.existsSync(credentialsDir) ? fs.readdirSync(credentialsDir) : []).toEqual(before);
  });

  it('a body without credentials queues the install (202) as before', async () => {
    const res = install({ repoId: 'r1' });
    expect(res.statusCode).toBe(202);
    expect(res.body).toMatchObject({ success: true, message: 'Module m1 queued for install.' });
    await vi.waitFor(() => expect(store.installed).toEqual(['m1']));
    expect(store.saved).toEqual([]);
  });

  it('the queue has no credentials field: a job given one installs without saving keys, and its events carry none', async () => {
    const queue = new InstallQueue();
    queue.setBotManager(botManager);
    const done = finished(queue);
    const enqueue = queue.enqueueInstall as unknown as (name: string, repoId: string, credentials: unknown) => InstallJob;
    const job = enqueue.call(queue, 'm2', 'r1', { API_KEY: 'made-up' });
    expect(job).not.toHaveProperty('credentials');
    const ended = await done;
    expect(ended).toMatchObject({ status: 'completed', moduleName: 'm2' });
    expect(store.installed).toEqual(['m2']);
    expect(store.saved).toEqual([]);
  });
});
