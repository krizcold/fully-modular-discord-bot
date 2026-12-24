import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB121: a line that reports a fault is printed with console.error, so the bot's "Last error" can name it; a notice is
// printed with console.warn. The helpers whose callers build the line take the level from the caller.

vi.mock('../../src/bot/internalSetup/utils/payment/paymentRegistry', async orig => (await import('../helpers/p1Mocks')).bareRegistry(await orig<any>()));
vi.mock('../../src/bot/internalSetup/utils/premiumNotifications', async () => (await import('../helpers/p1Mocks')).noticeModule());
vi.mock('../../src/bot/internalSetup/utils/appStoreManager', async orig => {
  const real = await orig<typeof import('../../src/bot/internalSetup/utils/appStoreManager')>();
  const store = { getCachedModules: () => [], getRepositories: () => [], getInstalledModules: () => [], getAvailableModules: async () => [] };
  return { ...real, getAppStoreManager: () => store };
});

import { registerButtonHandler } from '../../src/bot/internalSetup/events/interactionCreate/buttonHandler';
import { MainChooser, type NoticeRead, type ProbeAnswer } from '../../src/bot/internalSetup/utils/dataBackends/mainDatabase';
import getAllFiles from '../../src/bot/internalSetup/utils/getAllFiles';
import { configureWriterLock, releaseWriterLock, takeWriterLockForBoot, writerLockDepth, writerLockPath } from '../../src/bot/internalSetup/utils/writerLock';
import { PluginDef } from '../../src/bot/modules/plugin-runtime/engine/types';
import { intentsForLogin } from '../../src/bot/modules/plugin-runtime/runtime/intents';
import { parseAddressList, type ListEntry } from '../../src/utils/databaseAddress';
import { dataPath } from '../../src/utils/dataRoot';
import { IDS as PAYPAL_IDS, p5World, planId } from '../helpers/p5World';
import { onceKit } from '../helpers/p5pOnce';
import { IDS as STRIPE_IDS, p3World, UNLINKED_PRICE } from '../helpers/p3World';

/** The levels at which the lines that hold `text` were printed, in no particular order between the two. */
const levelsOf = (text: string): string[] => (['error', 'warn'] as const).flatMap(level =>
  vi.mocked(console[level]).mock.calls.filter(call => String(call[0]).includes(text)).map(() => level));

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('PayPal', () => {
  const w = p5World('json');
  beforeEach(async () => { await w.setup(); });
  afterEach(async () => { await w.teardown(); });

  it("a forged subscription (PL2) is an error; one this version's checkout did not write (PL1) is a warning", async () => {
    const forged = w.fake.forge(planId('gold', 'cheap'), `guild:${PAYPAL_IDS[0]}|${PAYPAL_IDS[0]}|gold|o-gold|AAAAAAAAAAAAAAAAAAAAAA`);
    const foreign = w.fake.forge(planId('gold', 'cheap'), JSON.stringify({ guildId: PAYPAL_IDS[0], tierId: 'gold', offeringId: 'o-gold', userId: PAYPAL_IDS[0] }));
    await w.drain();
    expect(levelsOf(`subscription ${forged.id} was not applied: its custom_id's signature`)).toEqual(['error']);
    expect(levelsOf(`subscription ${foreign.id} was not applied: its custom_id is not one`)).toEqual(['warn']);
  });

  it('a second payment of a purchase sold as one payment (PL17) is an error', async () => {
    const o = onceKit(w);
    w.useClock(Date.now());
    const id = await o.buy('guild');
    w.fake.configure(id, { billsDespiteOverride: true });
    w.fake.approve(id);
    w.later(Date.parse(w.fake.subscriptions.get(id)!.billing_info.next_billing_time) - Date.now() + 60_000);
    w.fake.renew(id);
    await o.drain();
    expect(levelsOf(`PayPal took another payment (sale ${o.sales(id)[1]}`)).toEqual(['error']);
  });

  it('a subscription PayPal bills on another plan (PL3) is an error', async () => {
    const o = onceKit(w);
    const id = await o.owned('guild', { renewing: true });
    w.fake.changePlan(id, planId('gold', 'dear'));
    await o.drain();
    expect(levelsOf(`Subscription ${id} now bills plan ${planId('gold', 'dear')}`)).toEqual(['error']);
  });
});

describe('Stripe', () => {
  const w = p3World('json');
  beforeEach(async () => { await w.setup(); });
  afterEach(async () => { await w.teardown(); });

  it('a plan switched at Stripe is an error; an object that names no holder is a warning', async () => {
    const { sessionId } = await w.buyMember(`guild:${STRIPE_IDS[0]}`, STRIPE_IDS[1], 'monthly');
    const subId = w.fake.complete(sessionId!, { paid: true }).subscription!;
    await w.drain();
    w.fake.switchPrice(subId, UNLINKED_PRICE);
    await w.drain();
    expect(levelsOf(`Subscription ${subId} now charges price ${UNLINKED_PRICE}`)).toEqual(['error']);
    const dump = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'p3', 'stripe-objects.p0.json'), 'utf8'));
    const old = Object.keys(dump.subscriptions)[0];
    w.fake.load(dump);
    w.fake.renew(old);
    await w.drain();
    expect(levelsOf(`subscription ${old} was not applied: its metadata names no holder`)).toEqual(['warn']);
  });
});

describe('the main database', () => {
  const A = 'postgresql://u:p@a:5432/bot';
  const B = 'postgresql://u:p@b:5432/bot';
  const answered = (entry: string, over: Partial<Extract<ProbeAnswer, { kind: 'answered' }>> = {}): ProbeAnswer => ({
    kind: 'answered', address: parseAddressList(entry)[0].shown, entry, inRecovery: false, readOnly: false, generation: 1,
    machine: 'M', since: '2026-11-01', sysid: `sys-${entry}`, started: `start-${entry}`, storeId: 'S', ...over,
  });
  let latched: string | null;
  let notice: NoticeRead;
  let answers: ProbeAnswer[];
  let marker: () => string;
  let checkOff: boolean;
  let chooser: MainChooser;

  beforeEach(async () => {
    vi.useFakeTimers();
    latched = null;
    notice = { kind: 'none' };
    answers = [answered(A)];
    marker = () => 'S';
    checkOff = false;
    chooser = new MainChooser({
      entries: () => parseAddressList(answers.map(a => a.entry).join(',')),
      probe: async (entries: ListEntry[]) => entries.map(e => answers.find(a => a.entry === e.raw)!),
      readNotice: async () => notice,
      sendWaitDm: async () => ({ ok: true }),
      markerStoreId: () => marker(),
      noticeCheckOff: () => checkOff,
      nodeName: () => 'node-a',
      onWait: () => undefined,
    });
  });
  afterEach(() => {
    chooser.stop();
    vi.useRealTimers();
  });
  async function watch(): Promise<void> {
    await chooser.awaitChoice();
    chooser.attach({
      databaseEpoch: () => 1, chosenEntry: () => A, latchReason: () => latched, holdWords: () => null, useDatabase: async () => true,
      connectionState: () => ({ state: latched ? 'latched' : 'ready' }),
    } as never, { stopServing: vi.fn(), report: vi.fn(), markForResave: vi.fn(), startLeave: vi.fn() });
  }
  const passes = (n: number) => vi.advanceTimersByTimeAsync(n * 60_000);

  it('switch notices no later read can open are an error; a read the next one may mend is a warning', async () => {
    await watch();
    notice = { kind: 'failed', cause: 'a timeout' };
    await passes(2);
    expect(levelsOf('could not be read (a timeout)')).toEqual(['warn']);
    notice = { kind: 'failed', cause: 'Discord refused the bot token', status: 401, tokenRefused: true };
    await passes(2);
    expect(levelsOf('could not be read (Discord refused the bot token)')).toEqual(['error']);
  });

  it('notices in closed DMs are an error, and a warning with DATA_NOTICE_CHECK off; a refused token stays an error with it off', async () => {
    await watch();
    notice = { kind: 'failed', cause: 'HTTP 403', status: 403 };
    await passes(2);
    expect(levelsOf('could not be read (HTTP 403)')).toEqual(['error']);
    checkOff = true;
    notice = { kind: 'failed', cause: 'HTTP 403, check off', status: 403 };
    await passes(2);
    expect(levelsOf('could not be read (HTTP 403, check off)')).toEqual(['warn']);
    notice = { kind: 'failed', cause: 'Discord refused the bot token', status: 401, tokenRefused: true };
    await passes(2);
    expect(levelsOf('could not be read (Discord refused the bot token)')).toEqual(['error']);
  });

  it("an address another store holds is a warning at a start that finds its main, and an error in a process that stopped and finds none", async () => {
    answers = [answered(A), answered(B, { storeId: 'T' })];
    await watch();
    expect(levelsOf("it holds another bot's store (T)")).toEqual(['warn']);
    answers = [answered(A, { storeId: 'U' })];
    latched = 'stopped';
    await passes(1);
    expect(levelsOf("it holds another bot's store (U)")).toEqual(['error']);
  });

  it('a stopped process that cannot read its marker, and a watch that cannot, are errors', async () => {
    await watch();
    marker = () => { throw new Error('marker unreadable'); };
    await passes(1);
    expect(levelsOf('the watch counts only the databases of store S')).toEqual(['error']);
    latched = 'stopped';
    await passes(1);
    expect(levelsOf('Not moving yet')).toEqual(['error']);
  });
});

describe("the writer lock's wait at the start", () => {
  const clear = () => {
    while (writerLockDepth() > 0) releaseWriterLock();
    fs.rmSync(writerLockPath(), { recursive: true, force: true });
  };
  beforeEach(() => {
    clear();
    configureWriterLock('bot', { pid: () => process.pid, alive: () => true, startOf: () => null, now: () => Date.now() });
  });
  afterEach(clear);

  /** Two waits 31 s apart, so the line is printed at once and again. */
  async function waitTwice(): Promise<void> {
    let clock = 0;
    await takeWriterLockForBoot(async () => {
      clock += 31_000;
      if (clock > 31_000) fs.rmSync(writerLockPath(), { recursive: true, force: true });
    }, () => clock);
  }

  it('a lock file that cannot be read is an error, at once and 30 s later', async () => {
    fs.mkdirSync(writerLockPath());
    await waitTwice();
    expect(levelsOf('; the bot waits until it can tell which process holds the data files')).toEqual(['error', 'error']);
  });

  it('another process that holds the data files is a warning, at once and 30 s later', async () => {
    fs.writeFileSync(writerLockPath(), JSON.stringify({ pid: 7171, start: null, role: 'webui', at: Date.now() }));
    await waitTwice();
    expect(levelsOf('[Data] Waiting for the web UI (pid 7171)')).toEqual(['warn', 'warn']);
  });
});

describe('plain lines', () => {
  it('a folder that cannot be read is an error', () => {
    expect(getAllFiles(dataPath('nb121-no-such-folder'))).toEqual([]);
    expect(levelsOf('[getAllFiles] Could not read directory')).toEqual(['error']);
  });

  it('an intent a plugin needs and the Developer Portal has off is an error', async () => {
    const plugin = {
      formatVersion: 1, id: 'greeter', name: 'greeter', description: '', enabled: true, variables: [],
      triggers: [{ id: 't', type: 'memberJoin', actions: [] }],
    } as unknown as PluginDef;
    expect(await intentsForLogin([plugin], async () => 0)).toEqual([]);
    expect(levelsOf('[PluginRuntime] greeter need the Server Members intent')).toEqual(['error']);
  });

  it('a button handler registered twice is a warning', () => {
    const client = {} as never;
    registerButtonHandler(client, 'nb121', async () => undefined);
    registerButtonHandler(client, 'nb121', async () => undefined);
    expect(levelsOf('Overwriting existing button handler for customId/prefix: nb121')).toEqual(['warn']);
  });
});
