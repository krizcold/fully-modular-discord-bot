import fs from 'fs';
import os from 'os';
import path from 'path';
import { performance } from 'perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureDirectory, MKDIR_RETRY_MS } from '../../src/bot/internalSetup/utils/dataBackends/fileBackend';
import { REAL_FS } from '../helpers/forwardingFs';

vi.mock('fs', async orig => (await import('../helpers/forwardingFs')).forwardingFs(await orig<any>()));

const real = (fs as any)[REAL_FS] as typeof fs;
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const sum = (ms: number[]) => ms.reduce((a, b) => a + b, 0);
let dir: string;

beforeEach(() => {
  dir = real.mkdtempSync(path.join(os.tmpdir(), 'nb67-mkdir-'));
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  Object.defineProperty(process, 'platform', realPlatform);
  vi.restoreAllMocks();
  real.rmSync(dir, { recursive: true, force: true });
});

function onPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { ...realPlatform, value: platform });
}

const failure = (code: string) => Object.assign(new Error(`${code}: mkdir failed`), { code });

/** fs.mkdirSync throws code for its first `times` calls, then makes the folder; n counts every call. */
function mkdirFails(code: string, times: number) {
  const calls = { n: 0 };
  vi.spyOn(fs, 'mkdirSync').mockImplementation(((q: fs.PathLike, o?: never) => {
    if (calls.n++ < times) throw failure(code);
    return real.mkdirSync(q, o);
  }) as typeof fs.mkdirSync);
  return calls;
}

describe('ensureDirectory retries a mkdir that fails EPERM', () => {
  it('on Windows, EPERM twice then success returns after 3 calls and waits the first two delays', () => {
    onPlatform('win32');
    const calls = mkdirFails('EPERM', 2);
    const target = path.join(dir, 'a');
    const start = performance.now();
    ensureDirectory(target);
    const elapsed = performance.now() - start;
    expect(calls.n).toBe(3);
    expect(real.existsSync(target)).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(MKDIR_RETRY_MS[0] + MKDIR_RETRY_MS[1] - 1);
  });

  it('on Windows, EPERM on every call throws EPERM after one call per delay plus one, having waited them all', () => {
    onPlatform('win32');
    const calls = mkdirFails('EPERM', Infinity);
    const start = performance.now();
    expect(() => ensureDirectory(path.join(dir, 'a'))).toThrow(expect.objectContaining({ code: 'EPERM' }));
    const elapsed = performance.now() - start;
    expect(calls.n).toBe(MKDIR_RETRY_MS.length + 1);
    expect(elapsed).toBeGreaterThanOrEqual(sum(MKDIR_RETRY_MS) - 1);
  });

  it('on Windows, a non-EPERM error is thrown after exactly one call', () => {
    onPlatform('win32');
    const calls = mkdirFails('EACCES', Infinity);
    expect(() => ensureDirectory(path.join(dir, 'a'))).toThrow(expect.objectContaining({ code: 'EACCES' }));
    expect(calls.n).toBe(1);
  });

  it('off Windows, EPERM is thrown after exactly one call', () => {
    onPlatform('linux');
    const calls = mkdirFails('EPERM', Infinity);
    expect(() => ensureDirectory(path.join(dir, 'a'))).toThrow(expect.objectContaining({ code: 'EPERM' }));
    expect(calls.n).toBe(1);
  });

  it('with the real file system, a folder under a file throws', () => {
    const file = path.join(dir, 'file');
    real.writeFileSync(file, 'x');
    expect(() => ensureDirectory(path.join(file, 'sub'))).toThrow(expect.objectContaining({ code: expect.any(String) }));
  }, 5000);
});
