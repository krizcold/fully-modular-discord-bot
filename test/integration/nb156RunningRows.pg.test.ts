import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MODULE_STATUS_SQL, OWN_ROWS_SQL } from '../../src/bot/internalSetup/utils/moduleApply';
import { MACHINES_SQL } from '../../src/bot/internalSetup/utils/moduleMachines';
import { RUNNING_DELETE_SQL, RUNNING_SQL } from '../../src/bot/internalSetup/utils/runningRows';
import { startClaimRig, type ClaimRig } from '../helpers/pgClaimRig';
import { PG_READY_MS, TIME_SCALE } from '../helpers/time.mjs';

// NB156: the rows running:<node id> of smdb_data.meta on real Postgres: the merge of two modules' writes, the writes
// that wait for each other, the reads beside the status rows, and values that are not JSON objects.

let rig: ClaimRig;
const q = async (sql: string, values: unknown[] = []) => (await rig.direct.query(sql, values)).rows;
const status = (module: string, node: string, sha: string, seq = 1) =>
  rig.direct.query(MODULE_STATUS_SQL, [module, node, node.toUpperCase(), sha, 'applied', null, '2026-12-26T10:00:00.000Z', `p-${node}`, seq]);
const value = async (node: string) => (await q('SELECT value FROM smdb_data.meta WHERE key = $1', [`running:${node}`]))[0]?.value;
const versions = async (node: string) => JSON.parse(await value(node));
const own = async (node: string) => Object.fromEntries((await q(OWN_ROWS_SQL, [node])).map(r => [r.module, r.running]));

beforeAll(async () => {
  rig = await startClaimRig();
}, PG_READY_MS + 120_000 * TIME_SCALE);
afterAll(async () => {
  await rig?.stop();
});
beforeEach(async () => {
  for (const table of ['shared_module_status', 'shared_modules', 'shard_nodes']) await rig.direct.query(`DELETE FROM smdb_data.${table}`);
  await rig.direct.query("DELETE FROM smdb_data.meta WHERE key LIKE 'running:%'");
  for (const module of ['a', 'b']) {
    await rig.direct.query(`INSERT INTO smdb_data.shared_modules (module, sha, rev, file_count, bytes, updated_by) VALUES ($1, 's1', 1, 0, 0, 'test')`, [module]);
  }
});

describe('the write', () => {
  it('sets, changes and takes out one entry and leaves the others; without a status row it stores nothing', async () => {
    expect((await rig.direct.query(RUNNING_SQL, ['a', 'n:1', 's1'])).rowCount).toBe(0);
    expect(await value('n:1')).toBeUndefined();
    await status('a', 'n:1', 's1');
    await status('b', 'n:1', 's1');
    await rig.direct.query(RUNNING_SQL, ['a', 'n:1', null]);
    expect(await versions('n:1')).toEqual({});
    await rig.direct.query(RUNNING_SQL, ['a', 'n:1', 's1']);
    await rig.direct.query(RUNNING_SQL, ['b', 'n:1', 's1']);
    await rig.direct.query(RUNNING_SQL, ['a', 'n:1', 's2']);
    expect(await versions('n:1')).toEqual({ a: 's2', b: 's1' });
    await rig.direct.query(RUNNING_SQL, ['a', 'n:1', null]);
    expect(await versions('n:1')).toEqual({ b: 's1' });
  });

  it.each(['quote"d', 'back\\slash', 'tab\tnew\nline', String.fromCharCode(1, 31, 127), String.fromCodePoint(0xe9, 0x1f600)])('the entry of a module called %j is read back and survives the next write', async name => {
    await status(name, 'n1', 's1');
    await status('b', 'n1', 's1');
    await rig.direct.query(RUNNING_SQL, [name, 'n1', 's1']);
    await rig.direct.query(RUNNING_SQL, ['b', 'n1', 's1']);
    expect(await versions('n1')).toEqual({ [name]: 's1', b: 's1' });
  });

  it.each([true, false])("two modules' first writes at once are both stored (the first one commits: %s)", async commits => {
    await status('a', 'n1', 's1');
    await status('b', 'n1', 's1');
    const [one, two] = [await rig.direct.connect(), await rig.direct.connect()];
    try {
      await one.query('BEGIN');
      await one.query(RUNNING_SQL, ['a', 'n1', 's1']);
      const waiting = two.query(RUNNING_SQL, ['b', 'n1', 's1']);
      await new Promise(resolve => { setTimeout(resolve, 200); });
      await one.query(commits ? 'COMMIT' : 'ROLLBACK');
      await waiting;
    } finally {
      one.release();
      two.release();
    }
    expect(await versions('n1')).toEqual(commits ? { a: 's1', b: 's1' } : { b: 's1' });
  });

  it('a write that meets an uninstall of the module waits for it and stores nothing', async () => {
    await status('a', 'n1', 's1');
    await status('b', 'n1', 's1');
    await rig.direct.query(RUNNING_SQL, ['a', 'n1', 's1']);
    await rig.direct.query(RUNNING_SQL, ['b', 'n1', 's1']);
    const [one, two] = [await rig.direct.connect(), await rig.direct.connect()];
    try {
      await one.query('BEGIN');
      await one.query('DELETE FROM smdb_data.shared_module_status WHERE module = $1', ['a']);
      const waiting = two.query(RUNNING_SQL, ['a', 'n1', 's2']);
      await new Promise(resolve => { setTimeout(resolve, 200); });
      expect((await one.query(RUNNING_DELETE_SQL, ['a'])).rowCount).toBe(1);
      await one.query('COMMIT');
      expect((await waiting).rowCount).toBe(0);
    } finally {
      one.release();
      two.release();
    }
    expect(await versions('n1')).toEqual({ b: 's1' });
  });
});

describe('the reads', () => {
  it('an entry is read only beside a status row, by its own machine and by the others', async () => {
    for (const node of ['n1', 'n2']) {
      await rig.direct.query(
        `INSERT INTO smdb_data.shard_nodes (node_id, node_name, process_id, capacity, takeover_seconds, fit, restartable, returns, started_at, seen_at)
         VALUES ($1, $1, $1, 1, 600, true, true, true, now(), now())`, [node]);
    }
    await status('a', 'n2', 's1');
    await rig.direct.query(RUNNING_SQL, ['a', 'n2', 's0']);
    await rig.direct.query(`UPDATE smdb_data.meta SET value = '{"a": "s0", "b": "s9"}' WHERE key = 'running:n2'`);
    expect(await own('n2')).toEqual({ a: 's0', b: null });
    expect(await own('n1')).toEqual({ a: null, b: null });
    const others = (await q(MACHINES_SQL, [null, 'n1'])).map(r => [r.module, r.node_name, r.running, r.current]).sort();
    expect(others).toEqual([['a', 'n2', 's0', true], ['b', 'n2', null, null]]);
    expect(await q(MACHINES_SQL, ['a', 'n2'])).toEqual([{ module: 'a', node_name: 'n1', running: null, current: null }]);
  });
});

describe('a value that is not an object of strings', () => {
  it.each(['broken', '', '{"a":', '["a"]', 'null', '1', '{"a":1e999999}', '{"a":"\\x"}', `{"a":"${String.fromCharCode(92)}u0000"}`])('%j fails no statement, reads as no entry, and the next write replaces it', async text => {
    await status('a', 'n1', 's1');
    await rig.direct.query(`INSERT INTO smdb_data.meta (key, value) VALUES ('running:n1', $1)`, [text]);
    expect(await own('n1')).toEqual({ a: null, b: null });
    expect((await rig.direct.query(RUNNING_DELETE_SQL, ['a'])).rowCount).toBe(0);
    expect(await value('n1')).toBe(text);
    await rig.direct.query(RUNNING_SQL, ['a', 'n1', 's1']);
    expect(await versions('n1')).toEqual({ a: 's1' });
  });
});
