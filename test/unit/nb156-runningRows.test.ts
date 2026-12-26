import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB156: the version of each module a machine runs is an entry of its row running:<node id> in smdb_data.meta. The real
// apply, publish and uninstall over the scripted shared tables; the statements on a real Postgres are in
// integration/nb156RunningRows.pg.test.ts.

vi.mock('../../src/bot/internalSetup/utils/moduleReloader', async orig => {
  const real = await orig<any>();
  const { reloaderMock } = await import('../helpers/nb6FakeLoader');
  return { ...real, ...reloaderMock };
});

import { getNodeId } from '../../src/bot/internalSetup/fleet/nodeIdentity';
import { processId } from '../../src/bot/internalSetup/fleet/processId';
import { MODULE_STATUS_SQL, OWN_ROWS_SQL } from '../../src/bot/internalSetup/utils/moduleApply';
import { MACHINES_SQL, otherMachines, tellRunning } from '../../src/bot/internalSetup/utils/moduleMachines';
import { getModuleRegistry } from '../../src/bot/internalSetup/utils/moduleRegistry';
import { RUNNING_DELETE_SQL, RUNNING_SQL, RUNNING_VALUE } from '../../src/bot/internalSetup/utils/runningRows';
import { applyRig, reloaderFakes } from '../helpers/nb6ApplyRig';
import { pgError } from '../helpers/sharedRows';

const rig = applyRig();
const fakes = { ...reloaderFakes };
const files = (name: string, version: string) => ({ 'module.json': JSON.stringify({ name, version }) });
const HERE = getNodeId();
const stored = (node = HERE) => {
  const value = rig.state.rows.meta.get(`running:${node}`);
  return value === undefined ? undefined : JSON.parse(value);
};
/** Another live machine with a status row for `module` that says `sha`. */
function machine(name: string, module: string, sha: string): void {
  rig.state.rows.machines.set(name, { name, live: true });
  const rows = rig.state.rows.moduleStatus.get(module) ?? new Map();
  rows.set(name, { node_name: name, sha, state: 'applied', error: null, at: '2026-11-07T10:00:00.000Z', process_id: `p-${name}`, seq: 1 });
  rig.state.rows.moduleStatus.set(module, rows);
}

beforeEach(() => rig.setup());
afterEach(async () => {
  Object.assign(reloaderFakes, fakes);
  await rig.teardown();
});

describe('what a write leaves in the row', () => {
  it('each applied module has its version in the one row of the machine, and an update changes only its own', async () => {
    const a = await rig.inPlace('a', files('a', '1.0.0'));
    const b = await rig.inPlace('b', files('b', '1.0.0'));
    expect(stored()).toEqual({ a, b });
    const next = await rig.publish('a', files('a', '2.0.0'), '2.0.0');
    await rig.apply('a', next);
    expect(stored()).toEqual({ a: next, b });
  });

  it('a module that no longer runs here is taken out, and the others stay', async () => {
    const a = await rig.inPlace('a', files('a', '1.0.0'));
    await rig.inPlace('b', files('b', '1.0.0'));
    getModuleRegistry().unregister('b');
    expect(await tellRunning('b')).toBeNull();
    expect(stored()).toEqual({ a });
    expect(rig.status('b')).toEqual([expect.objectContaining({ state: 'applied', running: null })]);
  });

  it('a machine with no status row for the module writes nothing', async () => {
    getModuleRegistry().register({ manifest: { name: 'a' }, path: 'a', sha: 'f'.repeat(64), commands: [], events: new Map(), panels: [], exports: new Map(), initialized: false, importedFiles: [] } as any);
    expect(await tellRunning('a')).toBeNull();
    expect(rig.state.rows.meta.size).toBe(0);
  });

  it('a status that a newer one of this process kept out leaves the version alone', async () => {
    const s = await rig.publish('a', files('a', '1.0.0'));
    rig.state.rows.moduleStatus.set('a', new Map([[HERE, { node_name: 'ALPHA', sha: s, state: 'failed', error: 'newer', at: '2026-11-07T10:00:00.000Z', process_id: processId(), seq: 1000 }]]));
    rig.state.rows.setRunning(HERE, 'a', 'newer');
    await rig.apply('a', s);
    expect(rig.status('a')).toEqual([expect.objectContaining({ error: 'newer', running: 'newer' })]);
  });

  it('the status row and the version are one transaction: when the version cannot be written, neither is stored and the status is kept to be sent again', async () => {
    const s = await rig.publish('a', files('a', '1.0.0'));
    rig.state.rows.fault = sql => (sql === RUNNING_SQL ? pgError('57014', 'canceling statement due to statement timeout') : undefined);
    await rig.apply('a', s);
    expect(rig.status('a')).toEqual([]);
    expect(rig.entry('a')?.status).toMatchObject({ state: 'applied', sha: s });
    rig.state.rows.fault = undefined;
    await rig.pass();
    expect(rig.status('a')).toEqual([expect.objectContaining({ state: 'applied', sha: s, running: s })]);
    expect(rig.entry('a')?.status).toBeNull();
  });

  it("an uninstall takes the module's entry out of the row of every machine, and only that one", async () => {
    const a = await rig.inPlace('a', files('a', '1.0.0'));
    const b = await rig.inPlace('b', files('b', '1.0.0'));
    machine('BRAVO', 'a', a);
    rig.state.rows.setRunning('BRAVO', 'a', a);
    rig.state.rows.setRunning('BRAVO', 'b', b);
    await rig.unpublish('a');
    expect(stored()).toEqual({ b });
    expect(stored('BRAVO')).toEqual({ b });
  });
});

describe('a value that is not a JSON object', () => {
  it.each([['text', 'broken'], ['cut short', '{"a":'], ['a list', '["a"]'], ['empty', '']])('%s: reads as no entry, and the next write replaces it', async (_what, value) => {
    const s = await rig.publish('a', files('a', '1.0.0'));
    machine('BRAVO', 'a', 'e'.repeat(64));
    rig.state.rows.meta.set('running:BRAVO', value);
    expect(await otherMachines('a')).toEqual({ runs: [], unreported: ['BRAVO'] });
    rig.state.rows.meta.set(`running:${HERE}`, value);
    await rig.apply('a', s);
    expect(stored()).toEqual({ a: s });
  });

  const object = new RegExp(RUNNING_VALUE);
  it('every value a machine writes is taken for an object, whatever the module is called', () => {
    const names = ['a', 'my-module', 'A module', 'quote"d', 'back\\slash', 'tab\tnew\nline', String.fromCharCode(1, 31, 127), String.fromCodePoint(0xe9, 0x1f600), 'a:b,{c}', '__proto__', "it's", ''];
    for (const value of [{}, ...names.map(name => ({ [name]: 'f'.repeat(64) })), Object.fromEntries(names.map(name => [name, 'e'.repeat(64)]))]) {
      const compact = JSON.stringify(value);
      expect(compact).toMatch(object);
      // Postgres prints a jsonb with a space after each colon and comma.
      expect(JSON.stringify(value, null, 1)).toMatch(object);
    }
  });

  it('no text that JSON refuses, and none that is another JSON value, is taken for one', () => {
    const escape = `${String.fromCharCode(92)}u`;
    const cut = JSON.stringify({ a: 'b"c', 'd\\': 'e' });
    const texts = [
      ...Array.from({ length: cut.length }, (_, i) => cut.slice(0, i)), ...Array.from({ length: cut.length - 1 }, (_, i) => cut.slice(i + 1)),
      '{"a":"b",}', '{,}', '{"a" "b"}', '{"a":"b" "c":"d"}', '{"a"}', '{a:"b"}', "{'a':'b'}", '{"a":"b"}}', '{"a":"b"} x', '{"a":"\\x"}', `{"a":"${String.fromCharCode(1)}"}`, '{"a":"new\nline"}',
      `{"a":"${escape}0000"}`, `{"a":"${escape}d800"}`, `{"a":"${escape}00"}`,
      'null', '1', '"a"', '[]', '[{"a":"b"}]', '{"a":1}', '{"a":null}', '{"a":{"b":"c"}}',
    ];
    expect(texts.filter(text => object.test(text))).toEqual([]);
  });
});

describe('the statements', () => {
  const versions = (value: string) => `(CASE WHEN ${value} ~ '${RUNNING_VALUE}' THEN ${value}::jsonb ELSE '{}'::jsonb END)`;

  it('a write is one statement that locks the status row and merges in the database', () => {
    expect(RUNNING_SQL).toBe(`INSERT INTO smdb_data.meta AS t (key, value)
  SELECT 'running:' || s.node_id, jsonb_strip_nulls(jsonb_build_object(s.module, $3::text))::text
  FROM smdb_data.shared_module_status s WHERE s.module = $1::text AND s.node_id = $2::text FOR UPDATE
  ON CONFLICT (key) DO UPDATE SET value = ((${versions('t.value')} - $1::text) || EXCLUDED.value::jsonb)::text, updated_at = now()`);
    expect(RUNNING_DELETE_SQL).toBe(`UPDATE smdb_data.meta AS t SET value = (${versions('t.value')} - $1::text)::text, updated_at = now()
  WHERE t.key LIKE 'running:%' AND ${versions('t.value')} ? $1::text`);
  });

  it('a value is cast only behind the test that it is an object, and none names a column running', () => {
    for (const sql of [RUNNING_SQL, RUNNING_DELETE_SQL, OWN_ROWS_SQL, MACHINES_SQL]) {
      expect(sql.split(/[rt]\.value::jsonb/).length).toBe(sql.split(/WHEN [rt]\.value ~ '[^']+' THEN [rt]\.value::jsonb/).length);
      expect(sql.split('::jsonb ELSE').length).toBeGreaterThan(1);
    }
    for (const sql of [MODULE_STATUS_SQL, OWN_ROWS_SQL, MACHINES_SQL]) expect(sql).not.toMatch(/s\.running|, running|EXCLUDED\.running/);
    for (const sql of [OWN_ROWS_SQL, MACHINES_SQL]) expect(sql).toContain("LEFT JOIN smdb_data.meta r ON r.key = 'running:' || s.node_id");
  });
});
