import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// NB121: a line the bot process writes with console.warn is tagged [WARN] in the bot's log, one written with
// console.error [ERROR]. The first cases fork a real process through BotManager, with the options it forks the bot
// with; only its script is a stand-in, which loads src/utils/stderrLevel.ts as the bot's entry does.

const safety = vi.hoisted(() => ({ recordCrash: vi.fn(), isInSafeMode: () => false, getStatus: () => ({}), validateHealth: () => () => undefined }));
const h = vi.hoisted(() => ({ script: null as string | null }));
vi.mock('child_process', async orig => {
  const actual = await orig<typeof import('child_process')>();
  const { fakeFork } = await import('../helpers/forkMock');
  const fork = vi.fn((_entry: string, _args: string[], options: object) =>
    (h.script ? actual.fork(h.script, [], { ...options, execArgv: [] }) : fakeFork()));
  return { ...actual, fork, default: { ...actual, fork } };
});
vi.mock('../../src/utils/updateSafety', () => ({ getSafetyManager: () => safety }));

import { dataPath } from '../../src/utils/dataRoot';
import { markWarnings, STDERR_MARKS_ENV } from '../../src/utils/stderrLevel';
import { BotManager } from '../../src/webui/botManager';
import { lastErrorLine } from '../../src/webui/managerReport';
import { forkLogin, forks, forkStage } from '../helpers/forkMock';
import { exitChild, freshWriterLock, quiet, resetForks, tick } from '../helpers/nb10Rig';
import { mount, settle } from '../helpers/jsxRig';
import { WAIT_MS } from '../helpers/time.mjs';

const SRC = path.resolve(__dirname, '../../src');
const MARK = String.fromCharCode(30);
let errWrite: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  quiet();
  resetForks();
  h.script = null;
  safety.recordCrash.mockClear();
  forkLogin.on = true;
  forkStage.stages = ['shared', 'guild'];
  freshWriterLock('webui');
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  errWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  for (const child of forks.children) if (child.exitCode === null) exitChild(child);
  vi.restoreAllMocks();
});

const stderrLines = (log: string[]): string[] =>
  log.flatMap(entry => {
    const tag = /^\[(ERROR|WARN)\] /.exec(entry);
    return tag ? entry.slice(tag[0].length).split('\n').filter(Boolean).map(line => `${tag[1]} ${line}`) : [];
  });

/** The bot's log after a real process that ran `body` ended, its last stderr line being END. */
async function logOfProcess(body: string): Promise<string[]> {
  const dir = fs.mkdtempSync(dataPath('nb121-'));
  const source = fs.readFileSync(path.join(SRC, 'utils/stderrLevel.ts'), 'utf8');
  fs.writeFileSync(path.join(dir, 'stderrLevel.js'), ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText);
  h.script = path.join(dir, 'bot.js');
  fs.writeFileSync(h.script, `require('./stderrLevel.js').markWarnings();
for (const stage of ['shared', 'guild']) process.send({ type: 'data:writer', data: { stage } });
console.log('Logged in as test#0001!');
${body}
console.error('END');
setTimeout(() => process.exit(0), 1500);
`);
  const manager = new BotManager();
  const started = manager.start();
  const ended = () => stderrLines(manager.getLogs().current).includes('ERROR END');
  for (const end = Date.now() + WAIT_MS; Date.now() < end && !ended();) await tick(20);
  await started;
  for (const end = Date.now() + WAIT_MS; Date.now() < end && manager.getStatus().running;) await tick(20);
  return manager.getLogs().current;
}

describe('the stderr of a real process', () => {
  it('console.warn is tagged [WARN] and console.error [ERROR], in the order they were written, with their text unchanged', async () => {
    const log = await logOfProcess(`
console.error('[A] broke: %s', 'x');
console.warn('[B] slow', { ms: 5 }, '100%');
console.warn('%s');
console.warn('two\\nlines');
console.error('two\\nmore');
console.group();
console.warn('in\\ngroup');
console.groupEnd();
console.warn('');`);
    expect(stderrLines(log)).toEqual([
      'ERROR [A] broke: x', "WARN [B] slow { ms: 5 } 100%", 'WARN %s', 'WARN two', 'WARN lines',
      'ERROR two', 'ERROR more', 'WARN   in', 'WARN   group', 'ERROR END',
    ]);
    expect(log.join('')).not.toContain(MARK);
    expect(errWrite.mock.calls.join('')).not.toContain(MARK);
    expect(errWrite.mock.calls.map((c: unknown[]) => String(c[0])).join('')).toContain('[Bot] [WARN] [B] slow');
  });
});

describe('how the parent reads the marks', () => {
  async function running(): Promise<{ manager: BotManager; child: any; say: (text: string) => void }> {
    const manager = new BotManager();
    expect((await manager.start()).success).toBe(true);
    const child = forks.children.at(-1);
    manager.clearLogs();
    return { manager, child, say: text => { child.stderr.emit('data', Buffer.from(text)); } };
  }

  it('a chunk that holds both levels becomes one log entry per run, in order', async () => {
    const { manager, say } = await running();
    errWrite.mockClear();
    say(`e1\n${MARK}w1\n${MARK}w2\ne2\ne3\n`);
    expect(manager.getLogs().current).toEqual(['[ERROR] e1\n', '[WARN] w1\nw2\n', '[ERROR] e2\ne3\n']);
    expect(errWrite.mock.calls.map((c: unknown[]) => c[0])).toEqual(['[Bot] [ERROR] e1\n', '[Bot] [WARN] w1\nw2\n', '[Bot] [ERROR] e2\ne3\n']);
  });

  it('a warning cut by the end of a chunk stays a warning, and the next line is read afresh', async () => {
    const { manager, say } = await running();
    say(MARK);
    say('long ');
    say('warning\nboom\n');
    expect(manager.getLogs().current).toEqual(['[WARN] long ', '[WARN] warning\n', '[ERROR] boom\n']);
  });

  it('a warning after an error text with no line end leaves that text an error', async () => {
    const { manager, say } = await running();
    say(`half${MARK}w\n`);
    expect(manager.getLogs().current).toEqual(['[ERROR] half', '[WARN] w\n']);
  });

  it('the crash record holds the warning under its own tag', async () => {
    const { child, say } = await running();
    say(`${MARK}w\nfatal\n`);
    exitChild(child, 3);
    expect(safety.recordCrash.mock.calls[0][2]).toEqual(['[WARN] w\n', '[ERROR] fatal\n']);
  });
});

describe('the bot process entry', () => {
  it('marks warnings before its first step', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubEnv(STDERR_MARKS_ENV, '1');
    vi.stubEnv('BOT_PROCESS_ROLE', '');
    vi.resetModules();
    vi.doMock('../../src/aliasPaths', () => ({
      registerAliasPaths: () => {
        console.warn('first step');
        throw new Error('stop here');
      },
    }));
    vi.doMock('dotenv/config', () => ({}));
    try {
      await expect(import('../../src/bot/index')).rejects.toThrow('stop here');
      expect(warn.mock.calls).toEqual([[`${MARK}first step`]]);
    } finally {
      vi.doUnmock('../../src/aliasPaths');
      vi.doUnmock('dotenv/config');
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it('prints no mark when no parent asked for them', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubEnv(STDERR_MARKS_ENV, undefined);
    markWarnings();
    console.warn('plain');
    vi.unstubAllEnvs();
    expect(warn.mock.calls).toEqual([['plain']]);
  });
});

describe("the manager's report", () => {
  it('never quotes a warning as the last error, even one that names an error', () => {
    expect(lastErrorLine(['[ERROR] [A] broke\n', '[WARN] [B] Error: gone\n', '[Standby] [WARN] [C] Error: gone\n'])).toBe('[A] broke');
    expect(lastErrorLine(['[WARN] [B] Error: gone\n'])).toBeNull();
  });
});

describe('the log viewers', () => {
  const views: Array<[string, string]> = [['components/LogsPanel.jsx', 'LogsPanel'], ['components/update/UpdateLogs.jsx', 'UpdateLogs']];
  it.each(views)('%s draws a line by its tag, and by its words when it has none', async (file, name) => {
    const lines: Array<[string, string]> = [
      ['[WARN] [B] could not read: Error: gone\n', 'warning'],
      ['[Standby] [WARN] Error: gone\n', 'warning'],
      ['[2026-12-24T00:00:00.000Z] [WARN] Error: gone', 'warning'],
      ['[ERROR] Warning light broke\n', 'error'],
      ['TypeError: x\n', 'error'],
      ['Warning: x\n', 'warning'],
      ['hello\n', ''],
    ];
    const api = { get: async () => ({ success: true, logs: { current: lines.map(([line]) => line) } }), post: async () => ({}) };
    const view = mount(path.join(SRC, 'webui/public', file), name, { api, wsClient: null }, {});
    await settle();
    const drawn = view.all(el => el.type === 'div' && /^log-line/.test(el.props.className ?? ''));
    expect(drawn.map(el => el.props.className.replace('log-line', '').trim())).toEqual(lines.map(([, level]) => level));
  });
});
