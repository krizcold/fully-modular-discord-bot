import { afterEach, describe, expect, it } from 'vitest';
import { parseAddressList } from '../../src/utils/databaseAddress';
import { _resetWebuiChoice, _setWebuiChoiceDeps, chooseNow } from '../../src/webui/utils/webuiDataReader';
import {
  decideMain, probePass, type AnsweredProbe, type ProbeSession,
} from '../../src/bot/internalSetup/utils/dataBackends/mainDatabase';

// NB62: a store made by a migration names the stores it continues (store_lineage), and a boot follows it.

const DATE = '2026-11-01T10:00:00.000Z';

function db(address: string, over: Partial<AnsweredProbe> = {}): AnsweredProbe {
  return {
    kind: 'answered', address, entry: `postgresql://bot:pw@${address}`, inRecovery: false, readOnly: false,
    generation: 0, machine: null, since: DATE, sysid: `sys-${address}`, started: `start-${address}`, storeId: 'S0',
    ...over,
  };
}
const boot = { markerStoreId: 'S0', noticeCheckOff: false, follow: true };
const strict = { markerStoreId: 'S0', noticeCheckOff: false };
const FOLLOW = "[Database] a:5432/bot holds store S2, which a migration made from this machine's store S0; this machine follows it";
const KEPT = "[Database] Ignoring a:5432/bot: it holds store S2, which a migration made from this machine's store S0; this bot process keeps the store it started with, so restart the bot to follow it";

describe('decideMain at boot with a store lineage', () => {
  it('chooses a store whose lineage holds the marker\'s id, and logs the follow', () => {
    const d = decideMain([db('a:5432/bot', { storeId: 'S2', lineage: ['S0', 'S1'] })], undefined, boot);
    expect(d.outcome).toBe('chosen');
    if (d.outcome === 'chosen') expect(d.chosen.storeId).toBe('S2');
    expect(d.logs).toEqual([FOLLOW]);
  });

  it('ignores a store whose lineage does not hold the marker\'s id, with the existing text', () => {
    const d = decideMain([db('a:5432/bot', { storeId: 'S2', lineage: ['S9'] })], undefined, boot);
    expect(d.outcome).toBe('unreachable');
    if (d.outcome !== 'chosen' && d.outcome !== 'needs-notice') {
      expect(d.failed).toEqual([{ kind: 'failed', address: 'a:5432/bot', entry: 'postgresql://bot:pw@a:5432/bot', cause: "another bot's store (S2)", loggedIn: true }]);
    }
    expect(d.logs).toEqual(["[Database] Ignoring a:5432/bot: it holds another bot's store (S2), not this machine's (S0)"]);
  });

  it('ignores a store with no lineage row, with the existing text', () => {
    for (const lineage of [undefined, []]) {
      const d = decideMain([db('a:5432/bot', { storeId: 'S2', lineage })], undefined, boot);
      expect(d.outcome).toBe('unreachable');
      expect(d.logs).toEqual(["[Database] Ignoring a:5432/bot: it holds another bot's store (S2), not this machine's (S0)"]);
    }
  });

  it('still chooses the marker\'s own store, with no follow line', () => {
    const d = decideMain([db('a:5432/bot', { lineage: ['S9'] })], undefined, boot);
    expect(d.outcome).toBe('chosen');
    expect(d.logs).toEqual([]);
  });

  it('a running process (no follow) ignores a lineage-linked store, and never calls it another bot\'s', () => {
    const d = decideMain([db('a:5432/bot', { storeId: 'S2', lineage: ['S0'] })], undefined, strict);
    expect(d.outcome).toBe('unreachable');
    expect(d.logs).toEqual([KEPT]);
    expect(JSON.stringify(d)).not.toContain("another bot's store");
  });
});

const LATER = "store S2, which a migration made from this machine's store S0; the bot follows it at its next start";
const PROCESS = 'this bot process keeps the store it started with';

describe('decideMain for the web UI with a store lineage', () => {
  it('caller webui refuses a lineage-linked store with the next-start text, and names no bot process', () => {
    const d = decideMain([db('a:5432/bot', { storeId: 'S2', lineage: ['S0'] })], undefined, { ...strict, caller: 'webui' });
    expect(d.outcome).toBe('unreachable');
    if (d.outcome !== 'chosen' && d.outcome !== 'needs-notice') {
      expect(d.failed.map(f => f.cause)).toEqual([LATER]);
      expect(d.reason).toContain(LATER);
    }
    expect(d.logs).toEqual([`[Database] Ignoring a:5432/bot: it holds ${LATER}`]);
    expect(JSON.stringify(d)).not.toContain(PROCESS);
  });

  it('without caller the text is the bot process\'s, as before', () => {
    const d = decideMain([db('a:5432/bot', { storeId: 'S2', lineage: ['S0'] })], undefined, strict);
    expect(d.logs).toEqual([KEPT]);
    expect(JSON.stringify(d)).not.toContain('at its next start');
  });
});

describe('the web UI\'s own choice with a store lineage', () => {
  afterEach(() => {
    _setWebuiChoiceDeps(null);
    _resetWebuiChoice();
  });

  it('refuses a store whose lineage holds the marker\'s id, with the next-start text', async () => {
    const store = db('a:5432/bot', { storeId: 'S2', lineage: ['S0'] });
    _setWebuiChoiceDeps({
      entries: () => parseAddressList(store.entry),
      probe: async () => [store],
      readNotice: async () => ({ kind: 'none' }),
      markerStoreId: () => 'S0',
      noticeCheckOff: () => false,
    });
    const { resolution } = await chooseNow();
    expect(resolution).not.toHaveProperty('entry');
    const refusal = (resolution as { refusal: string }).refusal;
    expect(refusal).toContain(LATER);
    expect(refusal).not.toContain(PROCESS);
  });
});

type Meta = { rows: Array<Record<string, unknown>> };

function session(meta: Meta): (config: any) => ProbeSession {
  return () => ({
    connect: async () => undefined,
    query: async (text: string) => {
      if (text.includes('pg_is_in_recovery')) return { rows: [{ rec: false, ro: 'off', started: 't', sysid: '1' }] };
      if (text.includes('smdb_manager.generation')) return { rows: [] };
      if (text.includes('smdb_data.meta')) {
        if (!text.includes("'store_lineage'")) return { rows: meta.rows.filter(r => r.key !== 'store_lineage') };
        return meta;
      }
      return { rows: [] };
    },
    end: async () => undefined,
  });
}

async function probe(meta: Meta) {
  const [answer] = await probePass(parseAddressList('postgresql://bot:pw@db1:5432/bot'), { session: session(meta) });
  return answer as AnsweredProbe;
}

describe('the probe reads store_lineage', () => {
  it('a JSON array of ids is the lineage', async () => {
    const answer = await probe({ rows: [{ key: 'store_id', value: '"S2"' }, { key: 'store_lineage', value: '["S0","S1"]' }] });
    expect(answer).toMatchObject({ kind: 'answered', storeId: 'S2', lineage: ['S0', 'S1'] });
  });

  it('no row, or a value that is not a JSON array of strings, is an empty lineage and the store id still reads', async () => {
    for (const rows of [[], [{ key: 'store_lineage', value: '{"S0":1}' }], [{ key: 'store_lineage', value: '["S0",1]' }], [{ key: 'store_lineage', value: 'not json' }]]) {
      const answer = await probe({ rows: [{ key: 'store_id', value: '"S2"' }, ...rows] });
      expect(answer).toMatchObject({ kind: 'answered', storeId: 'S2', lineage: [] });
    }
  });
});
