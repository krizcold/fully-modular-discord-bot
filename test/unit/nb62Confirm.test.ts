import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseAddressList, type ListEntry } from '../../src/utils/databaseAddress';
import {
  MainChooser, setMainChooser, stopMainWatch, type ChooserDeps, type ProbeAnswer,
} from '../../src/bot/internalSetup/utils/dataBackends/mainDatabase';

// NB62: the confirming pass of a boot that followed a store's lineage, and of a process that started on the old store.

const A = 'postgresql://u:p@a:5432/bot';
const shown = (entry: string) => parseAddressList(entry)[0].shown;

function answered(over: Partial<Extract<ProbeAnswer, { kind: 'answered' }>> = {}): ProbeAnswer {
  return {
    kind: 'answered', address: shown(A), entry: A, inRecovery: false, readOnly: false, generation: 1, machine: 'M',
    since: '2026-11-01', sysid: 'sys-a', started: 'start-a', storeId: 'S0', ...over,
  };
}

class FakeBackend {
  epoch = 1;
  state: 'connecting' | 'ready' | 'outage' | 'confirming' = 'confirming';
  calls: string[] = [];
  latched: string | null = null;
  used: string[] = [];
  constructor(public entry: string) {}
  databaseEpoch() { return this.epoch; }
  chosenEntry() { return this.entry; }
  latchReason() { return this.latched; }
  async useDatabase(entry: string) { this.used.push(entry); return true; }
  connectionState() { return { state: this.state }; }
  holdWords() { return this.state === 'outage' || this.state === 'confirming' ? 'held' : null; }
  noteObservation() {}
  noteEntryAnswered() {}
  noteConfirmingCause(cause: string) { this.calls.push(`cause:${cause}`); }
  confirmHold() { this.state = 'ready'; this.calls.push('confirmed'); }
  latch(cause: { kind: string }) { this.calls.push(`latch:${cause.kind}`); }
}

async function rig(first: ProbeAnswer) {
  let answer = first;
  const probe = vi.fn(async (entries: ListEntry[]) => entries.map(() => answer));
  const deps: ChooserDeps = {
    entries: () => parseAddressList(A),
    probe,
    readNotice: async () => ({ kind: 'none' }),
    sendWaitDm: async () => ({ ok: true }),
    markerStoreId: () => 'S0',
    noticeCheckOff: () => false,
    nodeName: () => 'node-a',
    onWait: () => undefined,
  };
  const chooser = new MainChooser(deps);
  const entry = await chooser.awaitChoice();
  const backend = new FakeBackend(entry!);
  chooser.attach(backend as any, { stopServing: vi.fn(), report: vi.fn(), markForResave: vi.fn(), startLeave: vi.fn() });
  setMainChooser(chooser);
  return { chooser, backend, entry, set: (a: ProbeAnswer) => { answer = a; } };
}

async function confirmOnce(r: Awaited<ReturnType<typeof rig>>) {
  r.backend.state = 'confirming';
  r.chooser.holdStarted(r.backend as any);
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  stopMainWatch();
  setMainChooser(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the confirming pass of a boot that followed a store lineage', () => {
  it('the boot chooses the store whose lineage holds the marker\'s id, and its confirming pass accepts it', async () => {
    const r = await rig(answered({ storeId: 'S2', lineage: ['S0'] }));
    expect(r.entry).toBe(A);
    await confirmOnce(r);
    expect(r.backend.calls).toEqual(['confirmed']);
  });

  it('a store whose lineage does not hold the marker\'s id is another bot\'s store', async () => {
    const r = await rig(answered({ storeId: 'S2', lineage: ['S0'] }));
    r.set(answered({ storeId: 'S3', lineage: ['S9'] }));
    await confirmOnce(r);
    expect(r.backend.calls).toEqual(["cause:a:5432/bot answered, but another bot's store (S3); checking again"]);
  });

  it('a store with no lineage row is another bot\'s store', async () => {
    const r = await rig(answered({ storeId: 'S2', lineage: ['S0'] }));
    r.set(answered({ storeId: 'S3' }));
    await confirmOnce(r);
    expect(r.backend.calls).toEqual(["cause:a:5432/bot answered, but another bot's store (S3); checking again"]);
  });
});

describe('a process that started on the marker\'s store', () => {
  it('keeps the strict check against a lineage-linked store, with a true text that says to restart', async () => {
    const r = await rig(answered());
    r.set(answered({ storeId: 'S2', lineage: ['S0'] }));
    await confirmOnce(r);
    expect(r.backend.calls).toEqual([
      "cause:a:5432/bot holds store S2, which a migration made from this machine's store S0; this bot process keeps the store it started with, so restart the bot to follow it",
    ]);
    expect(r.backend.state).toBe('confirming');
  });

  it('a store with no lineage link is still another bot\'s store', async () => {
    const r = await rig(answered());
    r.set(answered({ storeId: 'S2', lineage: ['S9'] }));
    await confirmOnce(r);
    expect(r.backend.calls).toEqual(["cause:a:5432/bot answered, but another bot's store (S2); checking again"]);
  });

  it('while latched, seeking a main never moves onto a lineage-linked store, and logs the process text', async () => {
    const r = await rig(answered());
    r.set(answered({ storeId: 'S2', lineage: ['S0'] }));
    r.backend.latched = 'replaced';
    await confirmOnce(r);
    expect(r.backend.used).toEqual([]);
    expect(r.chooser.chosen()).toBe(A);
    expect(console.error).toHaveBeenCalledWith(
      "[Database] Ignoring a:5432/bot: it holds store S2, which a migration made from this machine's store S0; this bot process keeps the store it started with, so restart the bot to follow it",
    );
  });
});
