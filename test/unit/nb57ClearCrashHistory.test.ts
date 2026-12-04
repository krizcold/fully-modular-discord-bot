import fs from 'fs';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({ rename: false }));
vi.mock('fs', async orig => {
  const real = await orig<any>();
  const renameSync = (from: any, to: any) => {
    if (fault.rename) throw new Error('EIO: i/o error');
    return real.renameSync(from, to);
  };
  return { ...real, renameSync, default: { ...real, renameSync } };
});

import { dataPath } from '../../src/utils/dataRoot';
import { getSafetyManager } from '../../src/utils/updateSafety';
import { BotManager } from '../../src/webui/botManager';
import { createUpdateRouter } from '../../src/webui/routes/update';

const SAFETY_FILE = dataPath('update-safety.json');

async function clear(botManager: any): Promise<{ status: number; body: any }> {
  const router: any = createUpdateRouter(botManager);
  const layer = router.stack.find((l: any) => l.route?.path === '/clear-crash-history');
  const out = { status: 200, body: undefined as any };
  const res: any = {
    status(s: number) { out.status = s; return res; },
    json(b: any) { out.body = b; return res; },
  };
  await layer.route.stack[0].handle({ body: {} }, res);
  return out;
}

function intoSafeMode(): void {
  const safety = getSafetyManager();
  for (let i = 0; i < 3; i++) safety.recordCrash(1, null);
  expect(safety.isInSafeMode()).toBe(true);
}

afterEach(() => {
  fault.rename = false;
});

describe('NB57 clear crash history', () => {
  it('a failed save answers 500 and leaves memory and the file in safe mode', async () => {
    intoSafeMode();
    const before = fs.readFileSync(SAFETY_FILE, 'utf8');
    fault.rename = true;
    const out = await clear({ clearBootSafeMode: () => undefined });
    fault.rename = false;

    expect(out.status).toBe(500);
    expect(out.body.success).toBe(false);
    expect(getSafetyManager().isInSafeMode()).toBe(true);
    expect(fs.readFileSync(SAFETY_FILE, 'utf8')).toBe(before);
    const left = fs.readdirSync(path.dirname(SAFETY_FILE)).filter(n => n.startsWith('update-safety.json') && n !== 'update-safety.json');
    expect(left).toEqual([]);
  });

  it('leaves safe mode in the running manager and in the saved file', async () => {
    intoSafeMode();
    const out = await clear({ clearBootSafeMode: () => undefined });

    expect(out).toEqual({ status: 200, body: { success: true, message: 'Crash history cleared' } });
    const safety = getSafetyManager();
    expect(safety.isInSafeMode()).toBe(false);
    expect(safety.getStatus().crashHistory).toEqual([]);
    const saved = JSON.parse(fs.readFileSync(SAFETY_FILE, 'utf8'));
    expect(saved.safeMode).toBe(false);
    expect(saved.crashHistory).toEqual([]);
    expect(saved.crashCount).toBe(0);
    expect('safeModeReason' in saved).toBe(false);
  });

  it('clears the safe mode a BotManager started with', async () => {
    intoSafeMode();
    const manager = new BotManager(true);
    expect(manager.isInSafeMode()).toBe(true);

    const out = await clear(manager);

    expect(out.status).toBe(200);
    expect(manager.isInSafeMode()).toBe(false);
  });
});
