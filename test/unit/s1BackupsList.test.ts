import { afterEach, describe, expect, it, vi } from 'vitest';
import { dispatch } from '../../src/cli/commands';

// webui-rework S1 decision 17: the texts that send the operator to `smdb backups list` hold only when that list, in a
// terminal too, prints the restore's line, the standing alerts and the answer's notes after the table.

class Exit extends Error {
  constructor(public code: number | undefined) { super(`exit ${code}`); }
}

async function list(body: unknown, flags: Record<string, string | boolean> = {}): Promise<{ out: string; code: number | undefined }> {
  let out = '';
  let code: number | undefined;
  const client: any = { request: async () => ({ status: 200, ok: true, body }) };
  vi.spyOn(process, 'exit').mockImplementation(((c?: number) => { throw new Exit(c); }) as any);
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: any) => { out += String(s); return true; }) as any);
  const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true, writable: true });
  try {
    await dispatch(client, ['backups', 'list'], flags);
  } catch (e) {
    if (!(e instanceof Exit)) throw e;
    code = e.code;
  } finally {
    vi.restoreAllMocks();
    if (tty) Object.defineProperty(process.stdout, 'isTTY', tty);
    else delete (process.stdout as any).isTTY;
  }
  return { out, code };
}

const SNAP = { name: 'daily-2026-12-16T04-00-00-000Z', kind: 'daily', takenAt: 1, files: 2, bytes: 3, test: 'failed' };
const STUCK = 'The restore of daily-x stopped part way: /data/123 could not be moved (EACCES). Fix the cause, then restart the bot\'s container.';
const ALERT_SNAP = 'No backup of this bot\'s data has succeeded since 2026-12-16 04:00 UTC. No backup was attempted.';
const ALERT_TEST = 'The daily test restore of this bot\'s newest backup (daily-x) failed: no copy. That backup may not restore.';
const NOTE = '/data/_snapshots/.pre-restore-1 is a folder a restore left under that name; it holds no file, so it can be deleted.';

function answer(extra: Record<string, unknown>): Record<string, unknown> {
  return { success: true, enabled: true, hour: 4, json: true, snapshots: [SNAP], newest: SNAP, alerts: {}, restore: null, notes: [], ...extra };
}

afterEach(() => vi.restoreAllMocks());

describe('smdb backups list in a terminal says what to do', () => {
  it('prints the restore line, each standing alert and each note after the table', async () => {
    const { out, code } = await list(answer({
      restore: { name: 'daily-x', state: 'stuck', running: false, waiting: null, latch: null, line: STUCK },
      alerts: {
        'test-failed': { since: 2, key: 'k2', text: ALERT_TEST, message: { state: 'sent', at: 2 } },
        'snapshot-failed': { since: 1, key: 'k1', text: ALERT_SNAP, message: { state: 'sent', at: 1 } },
      },
      notes: [NOTE],
    }));
    expect(code).toBe(0);
    expect(out.split('\n')).toEqual([
      'name                            kind   takenAt  files  bytes  test',
      'daily-2026-12-16T04-00-00-000Z  daily  1        2      3      failed',
      ALERT_SNAP,
      ALERT_TEST,
      STUCK,
      NOTE,
      '',
    ]);
  });

  it('prints only the table when no restore, alert or note stands', async () => {
    const { out } = await list(answer({ restore: { name: 'daily-x', state: 'clear', running: false, waiting: null, latch: null, line: null } }));
    expect(out.split('\n')).toHaveLength(3);
  });

  it('prints the same answer as JSON with --json, as before', async () => {
    const body = answer({ restore: { line: STUCK }, notes: [NOTE] });
    const { out } = await list(body, { json: true });
    expect(JSON.parse(out)).toEqual(body);
  });
});
