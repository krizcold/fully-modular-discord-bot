import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB103 section 9, U42 to U45, U51, U60 and U61: every pass outside the chooser's own watch, each through the function or
// route production uses. Two hosts, a and w, answer the real probePass over a fake pg Client; the record's file, the
// marker and maintenance.json are the real ones in this file's data root. Each load() is one process: a fresh module
// graph over the same files.

const net = vi.hoisted(() => ({ hosts: new Map<string, any>(), asked: [] as string[] }));
const disk = vi.hoisted(() => ({ fail: null as string | null, tried: 0 }));
const sess = vi.hoisted(() => ({ store: null as any }));

vi.mock('pg', async orig => {
  const real = await orig<any>();
  const pgError = (code: string, message: string) => Object.assign(new Error(message), { code });
  class Client {
    private readonly host: string;
    constructor(config: any) { this.host = String(config.host); }
    on() { return this; }
    async connect() {
      net.asked.push(this.host);
      const s = net.hosts.get(this.host);
      if (s?.hang) return new Promise(() => undefined);
      if (!s || s.silent) throw new Error('timeout expired');
      if (s.refuse) throw pgError('28000', 'role "bot" is not permitted to log in');
      return undefined;
    }
    async query(text: string) {
      const s = net.hosts.get(this.host);
      if (/smdb_manager\.save_order/.test(text)) return { rows: s.order ? [s.order] : [] };
      if (/pg_is_in_recovery/.test(text)) return { rows: [{ rec: s.rec === true, ro: s.ro ? 'on' : 'off', started: `${this.host}-start`, sysid: `${this.host}-id` }] };
      if (/FROM smdb_manager\.generation/.test(text)) return { rows: s.generation ? [{ machine: s.machine, generation: s.generation, since: '2026-12-20T10:00:00.000Z' }] : [] };
      if (/FROM smdb_data\.meta/.test(text)) return { rows: [{ key: 'store_id', value: JSON.stringify('S') }] };
      return { rows: [] };
    }
    async end() { return undefined; }
  }
  return { ...real, Client, default: { ...(real.default ?? real), Client } };
});
vi.mock('../../src/bot/internalSetup/utils/atomicWrite', async orig => {
  const real = await orig<any>();
  return {
    ...real,
    atomicWriteFileSync: (file: string, ...rest: unknown[]) => {
      if (disk.fail !== null && String(file).endsWith('.main-tie.json')) {
        disk.tried += 1;
        throw Object.assign(new Error(disk.fail), { code: 'ENOSPC' });
      }
      return real.atomicWriteFileSync(file, ...rest);
    },
  };
});
vi.mock('../../src/webui/auth/sessionManager', async orig => {
  const session = (await import('express-session')).default;
  sess.store = new session.MemoryStore();
  return {
    ...(await orig<any>()),
    getSessionMiddleware: async () => ({ store: sess.store, secret: 'test-only-nb103', resave: false, saveUninitialized: false, name: 'smdb.sid', cookie: { httpOnly: true, sameSite: 'lax' } }),
  };
});
vi.mock('../../src/webui/auth/oauthConfig', async orig => ({
  ...(await orig<any>()), isGuildWebUIEnabled: () => true, isOAuthConfigured: () => true, configureOAuth: () => undefined,
}));

// Loaded before the first resetModules: setup.ts's mock of it then reads the copy of backendKind that this file sets.
import '../../src/utils/envLoader';
import { setBackendKind } from '../helpers/backendKind';

const A = 'postgres://bot:pw-secret@a:5432/bot';
const W = 'postgres://bot:pw-secret@w:5432/bot';
const TOKEN = 'nb103-token';
const DATE = '2026-12-20T10:00:00.000Z';
const TIE_FILE = path.join(process.env.DATA_DIR!, '.main-tie.json');
const SEEN_FILE = path.join(process.env.DATA_DIR!, '.main-seen.json');
const MESSAGE = 'Moving the main database tonight.';

const TIED = {
  ties: [{ storeId: 'S', generation: 1, sides: [{ addresses: ['a:5432/bot'], machine: 'M' }, { addresses: ['w:5432/bot'], machine: 'N' }] }],
};
const BOTH = "Two databases accept writes at main generation 1: a:5432/bot (M) and w:5432/bot (N); can't confirm which is the main, so the bot stays stopped until the owner chooses one in the Bot Manager";
const T1 = "The bot found two databases that accepted writes at main generation 1, a:5432/bot (M) and w:5432/bot (N), and can't confirm which is the main: a:5432/bot could not be checked (a timeout). It chooses a database again once one holds a higher main generation, or once a single check finds one main and every other one of them answering as a live copy or with another generation. To choose now, open the Database screen of the machine to keep, in its Bot Manager, and press Keep this machine as the main. When that screen shows a copy, stop the bot and the database on the other machine, then press Take over. Both also work when the other machine is gone. When no Bot Manager runs the database to keep, make sure that the other one no longer runs, then delete /data/.main-tie.json, which the bot reads at every check";
const T3 = /^\[Database\] The tie could not be recorded in \/data\/\.main-tie\.json \((.+)\); this process keeps it in memory and tries again at every check, but a restart before that forgets the tie$/;

const aMain = (over: object = {}) => net.hosts.set('a', { generation: 1, machine: 'M', ...over });
const wMain = (over: object = {}) => net.hosts.set('w', { generation: 1, machine: 'N', ...over });
const aSilent = () => net.hosts.set('a', { silent: true });
const wSilent = () => net.hosts.set('w', { silent: true });
const record = (): unknown => (fs.existsSync(TIE_FILE) ? JSON.parse(fs.readFileSync(TIE_FILE, 'utf8')) : null);

let ends: Array<() => unknown> = [];
let errors: string[] = [];

async function load() {
  vi.resetModules();
  const p = {
    main: await import('../../src/bot/internalSetup/utils/dataBackends/mainDatabase'),
    boot: await import('../../src/bot/internalSetup/utils/dataBackends/boot'),
    guard: await import('../../src/bot/internalSetup/utils/dataBackends/recognitionGuard'),
    maintenance: await import('../../src/bot/internalSetup/utils/maintenance'),
    gate: await import('../../src/bot/internalSetup/utils/maintenanceGate'),
    file: await import('../../src/utils/maintenanceFile'),
    reader: await import('../../src/webui/utils/webuiDataReader'),
    discord: await import('../helpers/fakeOwnerRest'),
    messages: await import('../../src/utils/ownerMessages'),
  };
  p.guard.writeFileMarker({ live: 'postgres', storeId: 'S', flippedAt: 1 });
  return { ...p, rest: new p.discord.FakeOwnerRest() };
}
type Loaded = Awaited<ReturnType<typeof load>>;

/** decideBoot over the hosts as they are; it answers a normal boot after one pass over both. */
async function decide(p: Loaded): Promise<void> {
  net.asked = [];
  expect(await p.maintenance.decideBoot()).toEqual({ mode: 'normal' });
  expect(net.asked).toEqual(['a', 'w']);
}

/** The boot wait over boot.ts's own deps, `passes` passes long; only the listener of its reason is the test's. */
async function bootWait(p: Loaded, passes = 1) {
  const waits: Array<string | null> = [];
  const seen: { chosen: string | null | undefined; waits: Array<string | null> } = { chosen: undefined, waits };
  const chooser = new p.main.MainChooser({ ...p.boot.mainChooserDeps(), onWait: reason => { waits.push(reason); } });
  ends.push(() => chooser.stop());
  void chooser.awaitChoice().then(entry => { seen.chosen = entry; });
  await vi.advanceTimersByTimeAsync(500);
  for (let i = 1; i < passes; i++) await vi.advanceTimersByTimeAsync(10_000);
  return seen;
}

/** The network listener, access table included. */
async function network(p: Loaded) {
  const { createNetworkApp } = await import('../../src/webui/server');
  const { MigrationService } = await import('../../src/bot/internalSetup/utils/dataMigration');
  const manager: any = {
    postAccessLog: () => undefined, getStatus: () => ({ running: true }), migrationRunning: () => null, isRunning: () => true,
    writerRoute: () => ({ route: 'child' }), emitPanelUpdate: () => undefined, emitPanelLiveStatus: () => undefined,
  };
  const server = http.createServer(await createNetworkApp(manager, new MigrationService(manager)));
  await new Promise<void>(done => server.listen(0, '127.0.0.1', () => done()));
  ends.push(() => { server.closeAllConnections(); return new Promise<void>(done => server.close(() => done())); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/managed/switch-notice`;
  const send = async (method: string, body?: unknown, token: string | null = TOKEN): Promise<{ status: number; body: any }> => {
    const res = await fetch(url, {
      method,
      headers: { ...(token === null ? {} : { 'x-bot-token': token }), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() };
  };
  return {
    get: (token?: string | null) => send('GET', undefined, token),
    post: (machine: string, generation: number) => send('POST', { machine, generation, date: DATE }),
    posted: () => p.rest.creates().length,
    pins: () => p.rest.calls.filter(c => c.method === 'put' || c.method === 'delete').length,
  };
}

beforeEach(() => {
  setBackendKind('postgres');
  vi.stubEnv('DATA_BACKEND_URL', `${A},${W}`);
  vi.stubEnv('DISCORD_TOKEN', 'token');
  vi.stubEnv('BOT_MANAGER_UPDATE_TOKEN', TOKEN);
  net.hosts.clear();
  net.asked = [];
  aMain();
  wMain();
  disk.fail = null;
  disk.tried = 0;
  errors = [];
  fs.rmSync(TIE_FILE, { recursive: true, force: true });
  fs.rmSync(SEEN_FILE, { recursive: true, force: true });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')); });
});
afterEach(async () => {
  for (const end of ends.splice(0).reverse()) await end();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setBackendKind(null);
});

const fakeClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });

describe("U42: the web UI's own choice", () => {
  it.each(['no bot process', 'a maintenance boot'])('%s: a choice that finds the tie records it, and the next with A silent refuses with T1', async kind => {
    const p = await load();
    if (kind === 'a maintenance boot') p.reader.noteWebuiChild('maintenance-boot');
    expect((await p.reader.chooseNow()).resolution).toEqual({ refusal: BOTH });
    expect.soft(record()).toEqual(TIED);
    aSilent();
    expect((await p.reader.chooseNow()).resolution).toEqual({ refusal: T1 });
    expect(p.reader.resolveWebuiDatabase()).toEqual({ refusal: T1 });
    expect(await p.reader.webuiWriteTarget()).toEqual({ refusal: T1, held: false });
    expect(record()).toEqual(TIED);
  });

  it('the choice that runs behind a read, in place of a write, records and refuses the same way', async () => {
    const p = await load();
    const settled = async () => {
      p.reader._resetWebuiChoice();
      p.reader.resolveWebuiDatabase();
      await vi.waitFor(() => expect(p.reader.resolveWebuiDatabase()).not.toEqual({ refusal: p.reader.CHOOSING_REFUSAL }));
      return p.reader.resolveWebuiDatabase();
    };
    expect(await settled()).toEqual({ refusal: BOTH });
    expect.soft(record()).toEqual(TIED);
    aSilent();
    expect(await settled()).toEqual({ refusal: T1 });
  });
});

describe('U43: a write target while the bot process reports A', () => {
  it('a pass that sees both refuses with tieText and records the tie; with W silent A is answered and the record stays', async () => {
    const p = await load();
    p.reader.setWebuiDataStoreUrl({ url: A, tag: '1:M' });
    expect(await p.reader.webuiWriteTarget()).toEqual({ refusal: BOTH, held: false });
    expect.soft(record()).toEqual(TIED);
    wSilent();
    expect(await p.reader.webuiWriteTarget()).toEqual({ entry: A, tag: '1:M', countAtStart: p.reader.webuiReportCount() });
    expect((await p.reader.chooseNow()).resolution).toEqual({ entry: A, tag: '1:M' });
    expect(record()).toEqual(TIED);
  });
});

describe('U44: POST /api/managed/switch-notice', () => {
  it.each(['no bot process', 'a bot process that reports W'])('%s: refused at 1 while both answer and while A is silent, posted for 2 once W holds 2', async kind => {
    const p = await load();
    if (kind !== 'no bot process') p.reader.setWebuiDataStoreUrl({ url: W, tag: '1:N' });
    const app = await network(p);
    const refused = (reason: string) => ({ status: 409, body: { success: false, error: `can't confirm the main database: ${reason}; no notice was posted` } });

    expect(await app.post('N', 1)).toEqual(refused(BOTH));
    expect.soft(record()).toEqual(TIED);
    aSilent();
    expect.soft(await app.post('N', 1)).toEqual(refused(T1));
    expect.soft(app.posted()).toBe(0);
    expect.soft(app.pins()).toBe(0);

    wMain({ generation: 2 });
    expect(await app.post('N', 2)).toMatchObject({ status: 200, body: { success: true, posted: true } });
    expect.soft(app.posted()).toBe(1);
    expect(record()).toEqual(TIED);
  });
});

describe('U45: one file for every pass, one keeper for the passes of a process', () => {
  it("a tie that decideBoot sees holds the web UI's choice and the boot wait of later processes", async () => {
    fakeClock();
    await decide(await load());
    expect.soft(record()).toEqual(TIED);
    aSilent();
    expect.soft((await (await load()).reader.chooseNow()).resolution).toEqual({ refusal: T1 });
    expect(await bootWait(await load())).toEqual({ chosen: undefined, waits: [T1] });
  });

  it("a tie that the web UI sees holds the boot wait, and one that the boot wait sees holds the web UI's choice", async () => {
    fakeClock();
    await (await load()).reader.chooseNow();
    expect.soft(record()).toEqual(TIED);
    aSilent();
    expect.soft(await bootWait(await load())).toEqual({ chosen: undefined, waits: [T1] });

    fs.rmSync(TIE_FILE, { force: true });
    aMain();
    expect(await bootWait(await load())).toEqual({ chosen: undefined, waits: [BOTH] });
    expect.soft(record()).toEqual(TIED);
    aSilent();
    expect((await (await load()).reader.chooseNow()).resolution).toEqual({ refusal: T1 });
  });

  it("mainChooserDeps, the web UI's real deps and the pass of decideBoot take the process's keeper", async () => {
    const p = await load();
    const { tieKeeper } = await import('../../src/bot/internalSetup/utils/dataBackends/tieRecord');
    expect(p.boot.mainChooserDeps().keeper).toBe(tieKeeper());
    expect(p.reader.webuiChoiceDeps().keeper).toBe(tieKeeper());
    const pass = vi.spyOn(tieKeeper(), 'pass');
    await p.maintenance.decideBoot();
    expect(pass).toHaveBeenCalledTimes(1);
  });
});

describe('NB130: W seen at 2, then silent, at every door', () => {
  const HELD = "can't confirm that a:5432/bot (M) is the main: it holds generation 1, and the bot has seen main generation 2 (N, since 2026-12-20T10:00:00.000Z, at w:5432/bot); w:5432/bot could not be checked (a timeout). The bot stays stopped. It goes on once the newer main answers at generation 2 or above, once a:5432/bot holds a generation above 2, or once w:5432/bot answers as its live copy. To use a:5432/bot instead, open the Database screen of its machine in the Bot Manager and press Keep this machine as the main; press it again while the generation it names is not above 2. When no Bot Manager runs that database, make sure that no newer one runs, then delete /data/.main-seen.json, which the bot reads at every check";
  const SEEN = { mains: [{ storeId: 'S', generation: 2, machine: 'N', since: '2026-12-20T10:00:00.000Z', addresses: ['w:5432/bot'] }] };
  const onFile = () => (fs.existsSync(SEEN_FILE) ? JSON.parse(fs.readFileSync(SEEN_FILE, 'utf8')) : null);

  it("decideBoot records it, and it holds the web UI's choice, its writes and reads, and the boot wait of later processes", async () => {
    fakeClock();
    wMain({ generation: 2 });
    await decide(await load());
    expect(onFile()).toEqual(SEEN);
    expect(fs.readFileSync(SEEN_FILE, 'utf8')).not.toMatch(/pw-secret|postgres:/);
    expect(record()).toBeNull();
    wSilent();
    const p = await load();
    expect((await p.reader.chooseNow()).resolution).toEqual({ refusal: HELD });
    expect(await p.reader.webuiWriteTarget()).toEqual({ refusal: HELD, held: false });
    expect(p.reader.noRetryText(`data backend unreachable (${HELD})`, 'the list', 'nothing was changed'))
      .toBe(`Can't read the list from the database; nothing was changed. C${HELD.slice(1)}.`);
    expect(await bootWait(await load(), 2)).toEqual({ chosen: undefined, waits: [HELD, HELD] });
  });

  it("the web UI records it, and it holds the web UI's own choice in a maintenance boot; while the bot process reports A, its report stands", async () => {
    const p = await load();
    p.reader.noteWebuiChild('maintenance-boot');
    wMain({ generation: 2 });
    expect((await p.reader.chooseNow()).resolution).toEqual({ entry: W, tag: '2:N' });
    expect(onFile()).toEqual(SEEN);
    wSilent();
    expect((await p.reader.chooseNow()).resolution).toEqual({ refusal: HELD });
    p.reader.setWebuiDataStoreUrl({ url: A, tag: '1:M' });
    expect((await p.reader.chooseNow()).resolution).toEqual({ entry: A, tag: '1:M' });
  });

  it('a switch notice for A at 1 is refused, and one for A raised to 3 is posted', async () => {
    const p = await load();
    const app = await network(p);
    wMain({ generation: 2 });
    await p.reader.chooseNow();
    wSilent();
    expect(await app.post('M', 1)).toEqual({ status: 409, body: { success: false, error: `can't confirm the main database: ${HELD}; no notice was posted` } });
    expect(app.posted()).toBe(0);
    aMain({ generation: 3 });
    expect(await app.post('M', 3)).toMatchObject({ status: 200, body: { success: true, posted: true } });
  });

  it('a bot whose DATA_BACKEND_URL names one address writes no file, and starts on its database restored to an older generation', async () => {
    fakeClock();
    vi.stubEnv('DATA_BACKEND_URL', A);
    aMain({ generation: 3 });
    expect((await bootWait(await load())).chosen).toBe(A);
    aMain();
    expect((await bootWait(await load())).chosen).toBe(A);
    expect(onFile()).toBeNull();
  });
});

describe('U51: GET /api/managed/switch-notice', () => {
  const said = (p: Loaded, generation: number, machine: string, pin = false) =>
    p.rest.seed(p.discord.DM, { embeds: [p.messages.noticeEmbed({ generation, machine, date: DATE })] }, pin);

  it('no notice answers null, one its generation, machine and date, two machines at one generation both', async () => {
    const p = await load();
    const app = await network(p);
    expect(await app.get()).toEqual({ status: 200, body: { success: true, notice: null } });
    said(p, 2, 'M');
    said(p, 3, 'N', true);
    expect(await app.get()).toEqual({ status: 200, body: { success: true, notice: { generation: 3, machines: ['N'], date: DATE } } });
    said(p, 3, 'M');
    expect(await app.get()).toEqual({ status: 200, body: { success: true, notice: { generation: 3, machines: ['M', 'N'], date: DATE } } });
    expect(app.posted()).toBe(0);
    expect(app.pins()).toBe(0);
  });

  it('a failed read answers 503 with its cause', async () => {
    const p = await load();
    const app = await network(p);
    p.rest.fail('get', /^\/channels\/\d+\/messages$/, p.discord.discordError(403, 50001, 'Missing Access'));
    const answer = await app.get();
    expect(answer).toMatchObject({ status: 503, body: { success: false } });
    expect(answer.body.error).toContain('HTTP 403 (Missing Access)');
    expect(answer.body).not.toHaveProperty('notice');
    expect(app.posted() + app.pins()).toBe(0);
  });

  it('a bot with no token answers 503 with that cause', async () => {
    vi.stubEnv('DISCORD_TOKEN', '');
    const p = await load();
    const app = await network(p);
    p.rest.fail('get', /^\/applications\/@me$/, new Error('Expected token to be set for this request, but none was present'));
    const answer = await app.get();
    expect(answer).toMatchObject({ status: 503, body: { success: false } });
    expect(answer.body.error).toContain('DISCORD_TOKEN is not set');
    expect(app.posted() + app.pins()).toBe(0);
  });

  it('a JSON bot answers 409 and a call without the manager token 403, and neither asks Discord', async () => {
    const p = await load();
    const app = await network(p);
    setBackendKind('file');
    expect(await app.get()).toEqual({ status: 409, body: { success: false, error: 'This bot keeps its data in files, so it has no main database' } });
    setBackendKind('postgres');
    expect(await app.get(null)).toEqual({ status: 403, body: { success: false, error: 'invalid manager token' } });
    expect(p.rest.calls).toEqual([]);
  });
});

describe('U60: the passes of a maintenance boot, its leave and decideBoot (row 28)', () => {
  it("the poll records the tie, the leave's short pass keeps it, the next boot waits with T1, and decideBoot clears it once W is a copy", async () => {
    fakeClock();
    aMain({ order: { order_id: 'o-1', state: 'maintenance', message: MESSAGE, current: true } });
    const p = await load();
    const sent: any[] = [];
    p.file.writeMaintenanceFile('running', 'The last message.');
    p.maintenance._setMaintenanceSender(message => { sent.push(message); });
    ends.push(() => { p.maintenance._resetMaintenance(); p.maintenance._setMaintenanceSender(null); });
    const restarts = () => sent.filter(s => s.type === 'control:restart-bot').length;

    expect(await p.maintenance.runMaintenanceBoot({ cause: 'order', message: MESSAGE }, { shardRecord: () => null, login: async () => undefined })).toBeNull();
    await vi.advanceTimersByTimeAsync(5_500);
    expect.soft(record()).toEqual(TIED);
    expect(p.maintenance.maintenanceMode()).toBe('maintenance');
    expect(p.gate.maintenanceCause()).toBe('order');
    expect(p.gate.orderRefusesSharedOps()).toBe(true);
    expect(restarts()).toBe(0);

    net.hosts.set('a', { hang: true });
    expect(await p.maintenance.handleMaintenanceIpc({ type: 'maintenance:leave', requestId: 'r-1' })).toEqual({ requestId: 'r-1', data: { leaving: true } });
    await vi.advanceTimersByTimeAsync(100);
    expect(restarts()).toBe(1);
    expect.soft(record()).toEqual(TIED);

    aSilent();
    expect.soft(await bootWait(await load())).toEqual({ chosen: undefined, waits: [T1] });

    aMain();
    wMain({ rec: true });
    await decide(await load());
    expect(record()).toBeNull();
  });
});

describe('U61: decideBoot and the boot wait of one process', () => {
  it('a tie that decideBoot sees holds the boot wait that finds A silent', async () => {
    fakeClock();
    const p = await load();
    await decide(p);
    aSilent();
    expect(await bootWait(p, 3)).toEqual({ chosen: undefined, waits: [T1, T1, T1] });
  });

  it('the same when the file cannot be written: T3 once, and a later pass writes it', async () => {
    fakeClock();
    disk.fail = 'ENOSPC: no space left on device, write';
    const p = await load();
    await decide(p);
    expect.soft(disk.tried).toBe(1);
    aSilent();
    const wait = await bootWait(p, 3);
    expect(wait).toEqual({ chosen: undefined, waits: [T1, T1, T1] });
    expect(disk.tried).toBe(4);
    expect(record()).toBeNull();
    const lines = errors.filter(line => line.includes('could not be recorded'));
    expect(lines).toHaveLength(1);
    expect(T3.exec(lines[0])?.[1]).toContain('ENOSPC');

    disk.fail = null;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(record()).toEqual(TIED);
    expect(wait.chosen).toBeUndefined();
  });
});
