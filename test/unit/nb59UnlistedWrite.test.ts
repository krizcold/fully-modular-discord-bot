import fs from 'fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// NB59: a guild data write answers the same on a file bot as on a postgres bot: a well-formed 'module/file' key no
// discovery lists resolves, and the write creates the file only when the editor loaded it as absent.

const reader = vi.hoisted(() => ({ current: null as any }));
vi.mock('../../src/webui/utils/webuiDataReader', async importOriginal => {
  const real = await importOriginal<typeof import('../../src/webui/utils/webuiDataReader')>();
  return { ...real, getWebuiDataReader: () => reader.current };
});

import { setBackendKind } from '../helpers/backendKind';
import { flushAll } from '../../src/bot/internalSetup/utils/dataManager';
import { CHANGED_SINCE_OPEN_TEXT } from '../../src/bot/internalSetup/utils/ipcDataHandler';
import { dataPath } from '../../src/utils/dataRoot';
import { FakeChild, backupNames, call, put, readJson, resetData, startConfigApp } from '../helpers/configRig';

const G = '111111111111111111';
const KEY = 'oracle/run1-m0-u1.json';
const target = () => dataPath(G, 'oracle', 'run1-m0-u1.json');

const child = new FakeChild();
let base = '';
let close: () => Promise<void>;

beforeAll(async () => {
  ({ url: base, close } = await startConfigApp(child));
});
afterAll(async () => { await close(); });
beforeEach(async () => {
  child.reset();
  reader.current = null;
  setBackendKind(null);
  await resetData();
});

const update = (body: Record<string, unknown>) => call(base, 'POST', '/api/config/data/update', body);

describe('NB59: an unlisted guild key on a file bot', () => {
  it('a module/file key loaded as absent saves, and the file then holds the content, written by the bot process', async () => {
    const saved = await update({ file: KEY, guildId: G, data: { n: 1 }, loadedSha: 'absent' });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(child.writes).toHaveLength(1);
    expect(child.writes[0]).toMatchObject({ guildId: G, module: 'oracle', filename: 'run1-m0-u1.json', op: 'write', expectSha: 'absent' });
    await flushAll();
    expect(readJson(target())).toEqual({ n: 1 });
    expect(backupNames()).toEqual([]);
  });

  it('a file that shows up after the unlisted key resolved and before the write is never overwritten', async () => {
    child.guild = req => {
      if (req.module === 'oracle' && req.filename === 'run1-m0-u1.json') put(target(), { module: 'between' });
      return undefined;
    };
    const saved = await update({ file: KEY, guildId: G, data: { n: 2 }, loadedSha: 'absent' });
    expect(saved).toEqual({ status: 409, body: { success: false, error: CHANGED_SINCE_OPEN_TEXT } });
    expect(child.writes).toEqual([]);
    await flushAll();
    expect(readJson(target())).toEqual({ module: 'between' });
  });

  it('a body the bot process holds for an unlisted key, not on disk, is never overwritten', async () => {
    child.guild = req => (req.module === 'oracle' && req.filename === 'run1-m0-u1.json' ? { ok: true, contentJson: JSON.stringify({ queued: 1 }) } : undefined);
    const saved = await update({ file: KEY, guildId: G, data: { n: 2 }, loadedSha: 'absent' });
    expect(saved).toEqual({ status: 409, body: { success: false, error: CHANGED_SINCE_OPEN_TEXT } });
    expect(child.writes).toEqual([]);
    await flushAll();
    expect(fs.existsSync(target())).toBe(false);
  });

  it('a file that appeared since the editor loaded the key as absent is never overwritten', async () => {
    put(target(), { module: true });
    const saved = await update({ file: KEY, guildId: G, data: { n: 2 }, loadedSha: 'absent' });
    expect(saved).toEqual({ status: 409, body: { success: false, error: CHANGED_SINCE_OPEN_TEXT } });
    await flushAll();
    expect(readJson(target())).toEqual({ module: true });
  });

  it('a stale sha over a file that now exists is refused and the file is kept', async () => {
    put(target(), { module: true });
    const saved = await update({ file: KEY, guildId: G, data: { n: 2 }, loadedSha: 'a'.repeat(64) });
    expect(saved).toEqual({ status: 409, body: { success: false, error: CHANGED_SINCE_OPEN_TEXT } });
    await flushAll();
    expect(readJson(target())).toEqual({ module: true });
  });

  it('a save without a sha is refused, and nothing is written', async () => {
    const saved = await call(base, 'POST', '/api/config/data/update', { file: KEY, guildId: G, data: { n: 3 }, loadedSha: '' });
    expect(saved.status).toBe(400);
    put(target(), { module: true });
    const again = await call(base, 'POST', '/api/config/data/update', { file: KEY, guildId: G, data: { n: 3 }, loadedSha: '' });
    expect(again.status).toBe(400);
    await flushAll();
    expect(readJson(target())).toEqual({ module: true });
    expect(child.writes).toEqual([]);
  });

  it.each([
    ['three segments', 'a/b/c.json'],
    ["a '..' segment", '../x.json'],
    ["a '.' segment", './x.json'],
    ['not .json', 'oracle/x.txt'],
  ])('an invalid key (%s) answers 400 and writes nothing', async (_label, file) => {
    const saved = await update({ file, guildId: G, data: { n: 4 }, loadedSha: 'absent' });
    expect(saved).toEqual({ status: 400, body: { success: false, error: 'Invalid file id' } });
    expect(child.writes).toEqual([]);
  });

  it('a bare key with no guild-root file on this disk is still not found', async () => {
    const saved = await update({ file: 'x.json', guildId: G, data: { n: 5 }, loadedSha: 'absent' });
    expect(saved.status).toBe(404);
    expect(fs.existsSync(dataPath(G, 'x.json'))).toBe(false);
  });

  it('a global-scope unlisted key is still not found', async () => {
    const saved = await update({ file: KEY, data: { n: 6 }, loadedSha: 'absent' });
    expect(saved).toEqual({ status: 404, body: { success: false, error: 'Data file not found' } });
    expect(child.sharedOps).toEqual([]);
    expect(fs.existsSync(dataPath('global', 'oracle', 'run1-m0-u1.json'))).toBe(false);
  });
});

function postgresGuild(): void {
  setBackendKind('postgres');
  put(dataPath('.backend.json'), { live: 'postgres', storeId: null, flippedAt: 0 });
  child.guild = () => ({ ok: true });
}

const backends: Array<[string, () => void]> = [['file', () => undefined], ['postgres', postgresGuild]];

describe.each(backends)('NB59: unlisted keys the data editor never serves (%s bot)', (_label, setup) => {
  it.each([
    ['_panels/persistent-panels.json'],
    ['_guildConfig/config.json'],
    ['_hardLimits/limits.json'],
    ['.hidden/x.json'],
  ])('an internal folder key (%s) answers 400 and nothing is written or deleted', async file => {
    setup();
    const saved = await update({ file, guildId: G, data: { raw: 1 }, loadedSha: 'absent' });
    expect(saved).toEqual({ status: 400, body: { success: false, error: `${file} is managed by the bot itself and cannot be edited here` } });
    const deleted = await call(base, 'POST', '/api/config/data/delete', { file, guildId: G });
    expect(deleted.status).toBe(400);
    expect(child.writes).toEqual([]);
  });

  it("a module's config file under its data name answers 400 pointing at Config Files, and nothing is written", async () => {
    setup();
    const file = 'examples/examples-config.json';
    const saved = await update({ file, guildId: G, data: { raw: 1 }, loadedSha: 'absent' });
    expect(saved).toEqual({ status: 400, body: { success: false, error: `${file} is a config file; open it under Config Files` } });
    expect(child.writes).toEqual([]);
  });
});
