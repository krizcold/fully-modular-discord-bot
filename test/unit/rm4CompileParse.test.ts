import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// moduleReloader.ts: T31's (d) and (f) texts, the parse of tsc's diagnostics, and one compile's result, with tsc's exec
// scripted and the working directory a throwaway folder so the asset copy lands there.

const h = vi.hoisted(() => ({
  calls: [] as Array<{ command: string; options: any }>,
  answer: null as (Error & { stdout?: string; stderr?: string }) | null,
  sync: null as null | ((callback: (error: Error | null, stdout?: string, stderr?: string) => void) => void),
  buildRoot: 'Z:/rm4-no-build-root',
  /** Each command and each sync of a file or folder, with what it finds of the build mark. */
  note: null as null | ((what: string) => void),
  folder: null as null | (() => Promise<unknown>),
  tscHeld: null as null | ((finish: () => void) => void),
}));

vi.mock('child_process', async orig => {
  const real = await orig<typeof import('child_process')>();
  const exec = (command: string, options: any, callback: (error: Error | null, stdout?: string, stderr?: string) => void) => {
    h.calls.push({ command, options });
    h.note?.(command.includes('tsc') ? 'tsc' : command);
    if (command.includes('tsc') && h.tscHeld) {
      h.tscHeld(() => callback(null, '', ''));
      return;
    }
    if (command.includes('tsc') && h.answer) {
      const error = h.answer;
      callback(error, error.stdout, error.stderr);
      return;
    }
    if (command.startsWith('sync') && h.sync) {
      h.sync(callback);
      return;
    }
    callback(null, '', '');
  };
  const { promisify } = await import('util');
  // Node's own promisified exec calls spawn outside the promise, so what spawn throws leaves the call.
  Object.defineProperty(exec, promisify.custom, {
    value: (command: string, options: any) => {
      let settle!: Parameters<typeof exec>[2];
      const run = new Promise((resolve, reject) => { settle = (error, stdout, stderr) => (error ? reject(error) : resolve({ stdout, stderr })); });
      exec(command, options, settle);
      return run;
    },
  });
  return { ...real, exec, default: { ...real, exec } };
});
vi.mock('../../src/bot/internalSetup/utils/pathHelpers', async orig => ({ ...(await orig<any>()), getBuildRoot: () => h.buildRoot }));
vi.mock('../../src/bot/internalSetup/utils/folderChain', async orig => {
  const real = await orig<typeof import('../../src/bot/internalSetup/utils/folderChain')>();
  return {
    ...real,
    syncFolder: async (dir: string) => {
      h.note?.(`folder ${dir.split(/[\\/]/).pop()}`);
      return h.folder ? h.folder() : real.syncFolder(dir);
    },
    syncFile: async (handle: Parameters<typeof real.syncFile>[0]) => {
      h.note?.('file');
      return real.syncFile(handle);
    },
  };
});

import fs from 'fs';
import os from 'os';
import path from 'path';
import { notInDistText, parseDiagnostics, recompileTypeScript, reloadRefusedText } from '../../src/bot/internalSetup/utils/moduleReloader';

let root = '';

beforeEach(() => {
  h.calls = [];
  h.answer = null;
  h.sync = null;
  h.note = null;
  h.folder = null;
  h.tscHeld = null;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rm4c-'));
  h.buildRoot = path.join(root, 'build');
  fs.mkdirSync(path.join(h.buildRoot, 'mod'), { recursive: true });
  fs.writeFileSync(path.join(h.buildRoot, 'mod', 'module.json'), '{"name":"mod"}');
  vi.spyOn(process, 'cwd').mockReturnValue(root);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const failure = (fields: { message?: string; stdout?: string; stderr?: string }) =>
  Object.assign(new Error(fields.message ?? 'Command failed: tsc'), fields.stdout === undefined ? {} : { stdout: fields.stdout }, fields.stderr === undefined ? {} : { stderr: fields.stderr });
const copied = () => fs.existsSync(path.join(root, 'dist', 'mod', 'module.json'));

describe('T31 texts of a refused reload', () => {
  it('(d): the module is being loaded right now', () => {
    expect(reloadRefusedText('m', 'd')).toBe('m was not reloaded: this machine is loading it right now. Try again once that load finishes.');
  });

  it('(f): the module\'s last change is still being finished', () => {
    expect(reloadRefusedText('m', 'f')).toBe('m was not reloaded: this machine is still finishing its last change of m. Try again in a few minutes.');
  });
});

describe('parseDiagnostics', () => {
  const cwd = path.resolve('/rm4-cwd');

  it('reads a line number of more than one digit', () => {
    expect(parseDiagnostics('bot/m/index.ts(12,3): error TS2322: Type mismatch.', cwd)).toEqual([
      { file: 'bot/m/index.ts', line: 12, code: 2322, text: 'Type mismatch.' },
    ]);
  });

  it('splits output with LF-only line ends into one diagnostic per line', () => {
    expect(parseDiagnostics('a.ts(1,1): error TS1005: one.\nb.ts(2,2): error TS1006: two.', cwd)).toEqual([
      { file: 'a.ts', line: 1, code: 1005, text: 'one.' },
      { file: 'b.ts', line: 2, code: 1006, text: 'two.' },
    ]);
  });

  it('trims the indent before the file name', () => {
    expect(parseDiagnostics('   a.ts(4,1): error TS2304: Cannot find name.', cwd)).toEqual([
      { file: 'a.ts', line: 4, code: 2304, text: 'Cannot find name.' },
    ]);
  });

  it('takes no diagnostic out of a line a lone carriage return splits', () => {
    expect(parseDiagnostics('progress\ra.ts(1,1): error TS1005: one.', cwd)).toEqual([]);
    expect(parseDiagnostics('a.ts(1,1): error TS1005: one.\rprogress', cwd)).toEqual([]);
  });
});

describe('one compile', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const onLinux = () => Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(process, 'platform', platform);
  });
  const unconfirmed = (why: string) =>
    `[Reloader] The compile succeeded, but can't confirm that its files in ${path.join(root, 'dist')} are on disk (${why}); a power cut now can leave some of them incomplete`;

  it('on Linux, a compile that succeeds syncs the dist folder of its working directory, says nothing of it, and its duration is the time it took', async () => {
    onLinux();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await recompileTypeScript();
    expect(result).toMatchObject({ success: true, diagnostics: [] });
    expect(result.duration).toBeGreaterThanOrEqual(0);
    expect(result.duration).toBeLessThan(10_000);
    expect(h.calls.filter(c => !c.command.includes('tsc'))).toEqual([{ command: 'sync -f dist', options: { cwd: root } }]);
    expect(copied()).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a sync that fails leaves the compile a success and the log says what is not confirmed', async () => {
    onLinux();
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.sync = callback => callback(Object.assign(new Error('Command failed: sync -f dist'), { stderr: "sync: can't open 'dist': I/O error\n" }));
    const result = await recompileTypeScript();
    expect(result).toMatchObject({ success: true, diagnostics: [] });
    expect(result.error).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    expect(warn.mock.calls).toEqual([[unconfirmed("sync: can't open 'dist': I/O error")]]);
  });

  it('a sync that cannot be started leaves the compile a success as well', async () => {
    onLinux();
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.sync = () => { throw new Error('spawn ENOMEM'); };
    expect(await recompileTypeScript()).toMatchObject({ success: true, diagnostics: [] });
    expect(vi.getTimerCount()).toBe(0);
    expect(warn.mock.calls).toEqual([[unconfirmed('spawn ENOMEM')]]);
  });

  it('a sync that never ends holds the compile for 60 s, then the compile is a success and the log says what is not confirmed', async () => {
    onLinux();
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.sync = () => {};
    let result: unknown = null;
    void recompileTypeScript().then(r => { result = r; });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(result).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toMatchObject({ success: true, diagnostics: [] });
    expect(warn.mock.calls).toEqual([[unconfirmed('the disk did not finish within 60 s')]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a failure with type errors in stderr: the diagnostics, the assets copied beside the emitted JS, the duration it took', async () => {
    h.answer = failure({ stdout: '', stderr: 'bot/m/index.ts(3,4): error TS2322: bad type.' });
    const result = await recompileTypeScript();
    expect(result).toMatchObject({
      success: false,
      error: 'bot/m/index.ts(3,4): error TS2322: bad type.',
      diagnostics: [{ file: 'bot/m/index.ts', line: 3, code: 2322, text: 'bad type.' }],
    });
    expect(result.duration).toBeGreaterThanOrEqual(0);
    expect(result.duration).toBeLessThan(10_000);
    expect(copied()).toBe(true);
  });

  it('a failure with no type error copies no asset', async () => {
    h.answer = failure({ stdout: '', stderr: 'error TS5058: The specified path does not exist.' });
    const result = await recompileTypeScript();
    expect(result).toMatchObject({ success: false, diagnostics: [] });
    expect(copied()).toBe(false);
  });

  it('a failure that has no stderr answers its message and no diagnostics', async () => {
    h.answer = failure({ message: 'spawn tsc ENOENT', stdout: 'nothing' });
    const result = await recompileTypeScript();
    expect(result).toMatchObject({ success: false, error: 'spawn tsc ENOENT', diagnostics: [] });
    expect(copied()).toBe(false);
  });

  const TYPE_ERROR = 'bot/m/index.ts(3,4): error TS2322: bad type.';

  it('on Linux, type errors with the files written sync the dist folder too, and a failed sync says what is not confirmed', async () => {
    onLinux();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.answer = failure({ stdout: TYPE_ERROR, stderr: '' });
    h.sync = callback => callback(new Error('I/O error'));
    expect(await recompileTypeScript()).toMatchObject({ success: false, diagnostics: [{ line: 3 }] });
    expect(h.calls.map(c => c.command).filter(c => !c.includes('tsc'))).toEqual(['sync -f dist']);
    expect(warn.mock.calls).toEqual([[unconfirmed('I/O error').replace('succeeded', 'ended with type errors')]]);
  });

  describe('an output the compiler could not write (NB131)', () => {
    const record = () => path.join(root, 'dist', '.tsbuildinfo');
    const unwritten = (file: string) => `error TS5033: Could not write file '${file}': ENOSPC: no space left on device, write.`;
    let error: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      error = vi.spyOn(console, 'error').mockImplementation(() => {});
      fs.mkdirSync(path.join(root, 'dist'));
      fs.writeFileSync(record(), '{}');
    });

    it("beside another module's type errors: the result names it for its module alone, the log names each file, and tsc's record goes", async () => {
      h.answer = failure({ stdout: [TYPE_ERROR, unwritten(path.join(root, 'dist', 'bot', 'modules', 'poll', 'index.js').replace(/\\/g, '/')), unwritten('dist/bot/core.js')].join('\n'), stderr: '' });
      const result = await recompileTypeScript();
      expect(result).toMatchObject({ success: false, diagnostics: [{ file: 'bot/m/index.ts' }] });
      expect(result.notWritten).toEqual([
        { file: 'bot/modules/poll/index.js', error: 'ENOSPC: no space left on device, write.' },
        { file: 'bot/core.js', error: 'ENOSPC: no space left on device, write.' },
      ]);
      expect(notInDistText(result, 'poll')).toBe('bot/modules/poll/index.js could not be written to dist: ENOSPC: no space left on device, write.');
      expect(notInDistText(result, 'pol')).toBeNull();
      expect(error.mock.calls).toEqual([['[Reloader] The compiler could not write these files to dist: bot/modules/poll/index.js, bot/core.js (ENOSPC: no space left on device, write.); until a compile writes them, each is missing, incomplete or the one from before']]);
      expect(fs.existsSync(record())).toBe(false);
    });

    it("type errors alone leave tsc's record and name no such file", async () => {
      h.answer = failure({ stdout: TYPE_ERROR, stderr: '' });
      expect(await recompileTypeScript()).not.toHaveProperty('notWritten');
      expect(fs.existsSync(record())).toBe(true);
      expect(error).not.toHaveBeenCalled();
    });

    it('a type error whose text quotes such a line names no such file', async () => {
      h.answer = failure({ stdout: `bot/m/index.ts(3,4): error TS2322: Type '"${unwritten('dist/a.js')}"' is not assignable to type 'number'.`, stderr: '' });
      const result = await recompileTypeScript();
      expect(result).toMatchObject({ success: false, diagnostics: [{ file: 'bot/m/index.ts', line: 3 }] });
      expect(result).not.toHaveProperty('notWritten');
      expect(fs.existsSync(record())).toBe(true);
    });

    it("blanks around the line are no part of it, and a compile that left no record of tsc's says nothing of one", async () => {
      fs.rmSync(record());
      h.answer = failure({ stdout: `  ${unwritten('dist/bot/core.js')}  `, stderr: '' });
      expect((await recompileTypeScript()).notWritten).toEqual([{ file: 'bot/core.js', error: 'ENOSPC: no space left on device, write.' }]);
      expect(error.mock.calls).toEqual([[expect.stringContaining('The compiler could not write these files to dist: bot/core.js (')]]);
    });

    it("a record that cannot be deleted is said", async () => {
      h.answer = failure({ stdout: unwritten('dist/bot/core.js'), stderr: '' });
      const real = fs.rmSync;
      vi.spyOn(fs, 'rmSync').mockImplementation(((p: string, o: any) => {
        if (p === record()) throw Object.assign(new Error('read-only'), { code: 'EROFS' });
        real(p, o);
      }) as typeof fs.rmSync);
      await recompileTypeScript();
      expect(error.mock.calls[1]).toEqual([`[Reloader] Could not delete the compiler's record ${record()} (EROFS); the next compile does not try those files again`]);
    });
  });

  describe('the mark that vouches for dist (NB127)', () => {
    const file = () => path.join(root, 'dist', '.build-complete');
    const mark = () => (fs.existsSync(file()) ? fs.readFileSync(file(), 'utf8') : null);
    const leftOff = (why: string, end = '') => `[Reloader] ${file()} was not written back: ${why}; the container's next start builds again${end}`;
    const BUILD_FAILS = `. That build fails while this error stands, and then leaves out /app/custom and, on a bot that keeps its data in JSON files, the App Store modules: ${TYPE_ERROR.replace(',4)', ')')}`;
    const NOT_ON_DISK = "can't confirm that the compiled files are on disk";
    const UNLESS_LATE = ' unless the disk finishes before another compile starts';
    let events: string[] = [];
    let warn: ReturnType<typeof vi.spyOn>;
    let error: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      onLinux();
      events = [];
      h.note = what => { events.push(`${what}: ${mark() ?? 'no mark'}`); };
      warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      error = vi.spyOn(console, 'error').mockImplementation(() => {});
      fs.mkdirSync(path.join(root, 'dist'));
      fs.writeFileSync(file(), 'image-1');
    });

    const finishes: Array<() => void> = [];
    let held: Array<Promise<unknown>> = [];
    // A case that fails between two held compiles would leave every later case waiting for them.
    afterEach(async () => {
      h.tscHeld = null;
      for (const finish of finishes.splice(0)) finish();
      await Promise.all(held.splice(0));
    });

    const ORDER = ['folder dist: no mark', 'tsc: no mark', 'sync -f dist: no mark', 'file: image-1', 'folder dist: image-1'];

    it('a success: removed and synced, the compile, its sync, then the mark back with its text and synced', async () => {
      expect(await recompileTypeScript()).toMatchObject({ success: true });
      expect(events).toEqual(ORDER);
      expect(mark()).toBe('image-1');
      expect(warn).not.toHaveBeenCalled();
    });

    it('type errors with the files written: the same order', async () => {
      h.answer = Object.assign(failure({ stdout: TYPE_ERROR, stderr: '' }), { code: 2, killed: false, signal: null });
      expect(await recompileTypeScript()).toMatchObject({ success: false });
      expect(events).toEqual(ORDER);
      expect(mark()).toBe('image-1');
      expect(warn).not.toHaveBeenCalled();
    });

    it.each([
      ['stopped at its time limit, with type errors already printed', { stdout: TYPE_ERROR }, { killed: true, signal: 'SIGTERM', code: null }, 'the compiler was stopped at its limit of 600 s'],
      ['killed by another process, with type errors already printed', { stdout: TYPE_ERROR }, { signal: 'SIGKILL', code: null }, 'the compiler did not finish (Command failed: tsc)'],
      ['cut off at its output limit', { stdout: TYPE_ERROR, message: 'stdout maxBuffer length exceeded' }, { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }, 'the compiler did not finish (stdout maxBuffer length exceeded)'],
      ['ended with no error named', { stdout: '', message: 'Command failed: tsc\nout of memory' }, { code: 134 }, 'the compiler did not finish (Command failed: tsc)'],
      ['could not write a file beside type errors', { stdout: `${TYPE_ERROR}\nerror TS5033: Could not write file 'dist/a.js': ENOSPC.` }, { code: 2 }, "the compiler may not have written all its files (error TS5033: Could not write file 'dist/a.js': ENOSPC.)"],
    ])('a compile that %s leaves no mark, syncs nothing and says that the next start builds again', async (_what, fields, extra, why) => {
      h.answer = Object.assign(failure(fields), extra);
      expect(await recompileTypeScript()).toMatchObject({ success: false });
      expect(events).toEqual(ORDER.slice(0, 2));
      expect(mark()).toBeNull();
      expect(warn.mock.calls).toEqual([[leftOff(why, fields.stdout ? BUILD_FAILS : '')]]);
    });

    describe('the notes of App Store changes (NB131)', () => {
      const note = (name: string) => path.join(root, 'dist', name);
      const notes = () => fs.readdirSync(path.join(root, 'dist')).filter(name => name.startsWith('.module-change-')).sort();
      beforeEach(() => {
        fs.writeFileSync(note('.module-change-ended-1'), '');
        fs.writeFileSync(note('.module-change-open-2'), '');
      });

      it.each([
        ['a success', () => {}],
        ['type errors with the files written', () => { h.answer = failure({ stdout: TYPE_ERROR, stderr: '' }); }],
      ])('%s removes the note of a change that had ended, before the mark is back, and keeps one that was open or ended since', async (_what, given) => {
        given();
        let atMark: string[] | null = null;
        const seen = h.note!;
        h.note = what => {
          seen(what);
          if (what === 'tsc') fs.renameSync(note('.module-change-open-2'), note('.module-change-ended-2'));
          if (what === 'file') atMark = notes();
        };
        await recompileTypeScript();
        expect(atMark).toEqual(['.module-change-ended-2']);
        expect(notes()).toEqual(['.module-change-ended-2']);
        expect(mark()).toBe('image-1');
      });

      it('a compile that keeps an open note leaves it under its name', async () => {
        await recompileTypeScript();
        expect(notes()).toEqual(['.module-change-open-2']);
      });

      it.each([
        ['the compiler did not finish', () => { h.answer = failure({ message: 'killed' }); }],
        ['the sync of the files failed', () => { h.sync = callback => callback(new Error('I/O error')); }],
        ['a file was not copied', () => { fs.mkdirSync(path.join(root, 'dist', 'mod', 'module.json'), { recursive: true }); }],
      ])('every note stays when %s', async (_what, given) => {
        given();
        await recompileTypeScript();
        expect(notes()).toEqual(['.module-change-ended-1', '.module-change-open-2']);
        expect(mark()).toBeNull();
      });

      it('a sync that ends well after its 60 s removes the note as it brings the mark back', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        let end!: () => void;
        const syncing = new Promise<void>(resolve => { h.sync = callback => { end = () => callback(null, '', ''); resolve(); }; });
        const result = recompileTypeScript();
        await syncing;
        await vi.advanceTimersByTimeAsync(60_000);
        await result;
        expect(notes()).toEqual(['.module-change-ended-1', '.module-change-open-2']);
        end();
        await vi.waitUntil(() => log.mock.calls.length > 0, { timeout: 2000 }).catch(() => {});
        expect(notes()).toEqual(['.module-change-open-2']);
        expect(mark()).toBe('image-1');
      });

      it('a note that cannot be removed is said', async () => {
        const real = fs.rmSync;
        vi.spyOn(fs, 'rmSync').mockImplementation(((p: string, o: any) => {
          if (p === note('.module-change-ended-1')) throw new Error('EACCES: permission denied');
          real(p, o);
        }) as typeof fs.rmSync);
        await recompileTypeScript();
        expect(warn.mock.calls).toEqual([[`[Reloader] ${note('.module-change-ended-1')} could not be removed (EACCES: permission denied); the container's next start builds again`]]);
      });
    });

    it('a sync that fails leaves no mark, and the log says so', async () => {
      h.sync = callback => callback(new Error('I/O error'));
      expect(await recompileTypeScript()).toMatchObject({ success: true });
      expect(events).toEqual(ORDER.slice(0, 3));
      expect(mark()).toBeNull();
      expect(warn.mock.calls).toEqual([[unconfirmed('I/O error')], [leftOff("can't confirm that the compiled files are on disk")]]);
    });

    it('type errors whose sync fails: the log says that the next build fails on them and what it leaves out', async () => {
      h.answer = failure({ stdout: TYPE_ERROR, stderr: '' });
      h.sync = callback => callback(new Error('I/O error'));
      await recompileTypeScript();
      expect(mark()).toBeNull();
      expect(warn.mock.calls[1]).toEqual([leftOff(NOT_ON_DISK, BUILD_FAILS)]);
    });

    describe('a sync that outlasts its 60 s', () => {
      const settled = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
      let log: ReturnType<typeof vi.spyOn>;
      beforeEach(() => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        log = vi.spyOn(console, 'log').mockImplementation(() => {});
      });

      /** One compile whose sync is given up after 60 s; answers how to end that sync. */
      async function slowCompile(): Promise<(error: Error | null) => void> {
        let end!: (error: Error | null) => void;
        const syncing = new Promise<void>(resolve => { h.sync = callback => { end = error => callback(error, '', ''); resolve(); }; });
        const result = recompileTypeScript();
        await syncing;
        await vi.advanceTimersByTimeAsync(60_000);
        await result;
        h.sync = null;
        return end;
      }

      it('and ends well: the mark comes back, after type errors too, and the log says so', async () => {
        h.answer = failure({ stdout: TYPE_ERROR, stderr: '' });
        const end = await slowCompile();
        expect(mark()).toBeNull();
        expect(warn.mock.calls[1]).toEqual([leftOff(NOT_ON_DISK, UNLESS_LATE + BUILD_FAILS)]);
        end(null);
        await vi.waitUntil(() => log.mock.calls.length > 0 || warn.mock.calls.length > 2, { timeout: 2000 }).catch(() => {});
        expect(mark()).toBe('image-1');
        expect(events).toEqual(ORDER);
        expect(log.mock.calls).toEqual([[`[Reloader] The compiled files are on disk now and ${file()} was written back; the container's next start uses them`]]);
        expect(warn).toHaveBeenCalledTimes(2);
      });

      it('and fails: the mark stays away, and the log says why', async () => {
        const end = await slowCompile();
        end(new Error('I/O error'));
        await settled();
        expect(mark()).toBeNull();
        expect(warn.mock.calls.slice(2)).toEqual([[leftOff('the sync of the compiled files failed (I/O error)')]]);
        expect(log).not.toHaveBeenCalled();
      });

      it('and ends well while another compile writes: the mark stays away', async () => {
        const end = await slowCompile();
        const began = new Promise<void>(resolve => { h.tscHeld = finish => { finishes.push(finish); resolve(); }; });
        const next = recompileTypeScript();
        held = [next];
        await began;
        end(null);
        await settled();
        expect(mark()).toBeNull();
        finishes[0]();
        await next;
        expect(mark()).toBeNull();
        expect(log).not.toHaveBeenCalled();
      });

      it('and a compile asked for while the mark is being synced back waits for it, then takes it off', async () => {
        const end = await slowCompile();
        const confirms: Array<() => void> = [];
        h.folder = () => new Promise(done => { confirms.push(() => done({ failed: false })); });
        end(null);
        for (let i = 0; i < 200 && confirms.length === 0; i++) await settled();
        const syncingBack = confirms.length;
        events = [];
        const next = recompileTypeScript();
        await settled();
        const meanwhile = events.slice();
        h.folder = null;
        for (const confirm of confirms) confirm();
        await next;
        expect(syncingBack).toBe(1);
        expect(meanwhile).toEqual([]);
        expect(events).toEqual(ORDER);
        expect(mark()).toBe('image-1');
      });

      it('with an asset that was not copied: the mark stays away when it ends well', async () => {
        fs.mkdirSync(path.join(root, 'dist', 'mod', 'module.json'), { recursive: true });
        const end = await slowCompile();
        expect(warn.mock.calls[1]).toEqual([leftOff(NOT_ON_DISK)]);
        end(null);
        await settled();
        expect(mark()).toBeNull();
      });
    });

    it('a sync that never ends leaves no mark after 60 s', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const syncing = new Promise<void>(resolve => { h.sync = () => resolve(); });
      const result = recompileTypeScript();
      await syncing;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await result).toMatchObject({ success: true });
      expect(mark()).toBeNull();
      expect(warn.mock.calls[1]).toEqual([leftOff(NOT_ON_DISK, UNLESS_LATE)]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('a removal whose sync fails: the compile runs, and the mark stays away', async () => {
      h.folder = async () => ({ failed: true, kind: 'sync', dir: 'dist', errno: 'EIO', error: null });
      expect(await recompileTypeScript()).toMatchObject({ success: true });
      expect(mark()).toBeNull();
      expect(warn.mock.calls).toEqual([
        [`[Reloader] can't confirm that the removal of ${file()} is on disk (the disk did not confirm the sync of dist (EIO)); a power cut during this compile can leave incomplete files that the container's next start uses`],
        [leftOff("can't confirm that its removal is on disk", ' unless a power cut brings the file back')],
      ]);
    });

    it('a mark that cannot be removed: nothing is compiled, and the result says why', async () => {
      const real = fs.rmSync;
      vi.spyOn(fs, 'rmSync').mockImplementation(((p: string, o: any) => {
        if (p === file()) throw Object.assign(new Error('read-only'), { code: 'EROFS' });
        real(p, o);
      }) as typeof fs.rmSync);
      const why = `nothing was compiled, because ${file()} could not be removed first: EROFS`;
      expect(await recompileTypeScript()).toMatchObject({ success: false, error: why, diagnostics: [] });
      expect(h.calls).toEqual([]);
      expect(mark()).toBe('image-1');
      expect(error.mock.calls).toEqual([[`[Reloader] ${why}`]]);
    });

    it('a mark that cannot be written back is left away, and the log says so', async () => {
      const real = fs.writeFileSync;
      vi.spyOn(fs, 'writeFileSync').mockImplementation(((p: string, data: string) => {
        if (p !== file()) return real(p, data);
        real(p, 'im');
        throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      }) as typeof fs.writeFileSync);
      expect(await recompileTypeScript()).toMatchObject({ success: true });
      expect(mark()).toBeNull();
      expect(warn.mock.calls).toEqual([[leftOff('the write failed (ENOSPC)')]]);
    });

    it('a mark written back whose sync fails: the log says it cannot confirm it', async () => {
      let folders = 0;
      h.folder = async () => (++folders === 1 ? { failed: false } : { failed: true, kind: 'sync', dir: 'dist', errno: 'EIO', error: null });
      expect(await recompileTypeScript()).toMatchObject({ success: true });
      expect(mark()).toBe('image-1');
      expect(warn.mock.calls).toEqual([
        [`[Reloader] can't confirm that ${file()} is on disk (the disk did not confirm the sync of dist (EIO)); if a power cut loses it, the container's next start builds again`],
      ]);
    });

    it('a dist folder with no mark gets none, after a success and after type errors', async () => {
      fs.rmSync(file());
      await recompileTypeScript();
      h.answer = failure({ stdout: TYPE_ERROR, stderr: '' });
      await recompileTypeScript();
      expect(mark()).toBeNull();
      expect(events).toEqual(['tsc: no mark', 'sync -f dist: no mark', 'tsc: no mark', 'sync -f dist: no mark']);
      expect(warn).not.toHaveBeenCalled();
    });

    it('a mark left away by one compile is not made by the next', async () => {
      h.answer = failure({ message: 'killed' });
      await recompileTypeScript();
      h.answer = null;
      expect(await recompileTypeScript()).toMatchObject({ success: true });
      expect(mark()).toBeNull();
    });

    it('a compile asked for while one runs begins after the first has its mark back, and no mark stands while it writes', async () => {
      let began: (() => void) | null = null;
      h.tscHeld = finish => { finishes.push(finish); began?.(); };
      const nextTsc = () => new Promise<void>(resolve => { began = resolve; });
      let running = nextTsc();
      const first = recompileTypeScript();
      const second = recompileTypeScript();
      held = [first, second];
      await running;
      expect(finishes).toHaveLength(1);
      running = nextTsc();
      finishes[0]();
      await first;
      await running;
      expect(mark()).toBeNull();
      finishes[1]();
      await second;
      expect(events).toEqual([...ORDER, ...ORDER]);
      expect(mark()).toBe('image-1');
    });

    it('an asset that cannot be copied is named in the result and the log, the others are copied, and the mark stays away', async () => {
      fs.mkdirSync(path.join(h.buildRoot, 'bot', 'modules', 'm'), { recursive: true });
      fs.writeFileSync(path.join(h.buildRoot, 'bot', 'modules', 'm', 'a.css'), 'a{}');
      fs.mkdirSync(path.join(root, 'dist', 'bot', 'modules', 'm', 'a.css'), { recursive: true });
      const result = await recompileTypeScript();
      expect(result).toMatchObject({ success: true, notCopied: [{ file: 'bot/modules/m/a.css', error: expect.stringMatching(/^E[A-Z]+$/) }] });
      const text = `bot/modules/m/a.css could not be copied to dist: ${result.notCopied![0].error}`;
      expect(copied()).toBe(true);
      expect(error.mock.calls).toEqual([[`[Reloader] ${text}`]]);
      expect(mark()).toBeNull();
      expect(warn.mock.calls).toEqual([[leftOff(text)]]);
      expect(notInDistText(result, 'm')).toBe(text);
      expect(notInDistText(result, 'mod')).toBeNull();
    });

    it('a folder of assets that cannot be read is named, beside type errors too', async () => {
      h.answer = failure({ stdout: TYPE_ERROR, stderr: '' });
      const real = fs.readdirSync;
      vi.spyOn(fs, 'readdirSync').mockImplementation(((p: string, o: any) => {
        if (p === path.join(h.buildRoot, 'mod')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return real(p, o);
      }) as typeof fs.readdirSync);
      expect(await recompileTypeScript()).toMatchObject({ success: false, notCopied: [{ file: 'mod', error: 'EACCES' }] });
      expect(mark()).toBeNull();
    });
  });
});

describe("the text of a module's own files that were not copied", () => {
  const compile = (...files: string[]) => ({ success: true, duration: 0, diagnostics: [], notCopied: files.map(file => ({ file, error: 'ENOSPC' })) });

  it.each([
    ['its first file, and how many more', ['bot/modules/m/a.css', 'bot/modules/other/b.css', 'bot/modules/m/c.json'], 'bot/modules/m/a.css could not be copied to dist: ENOSPC, and 1 more'],
    ['its folder', ['bot/modules/m'], 'bot/modules/m could not be copied to dist: ENOSPC'],
    ['a folder above it', ['bot'], 'bot could not be copied to dist: ENOSPC'],
    ['the build root', ['.'], '. could not be copied to dist: ENOSPC'],
    ['nothing, for a module whose name only begins alike', ['bot/modules/m2/a.css', 'bot/modules/m2'], null],
  ])('names %s', (_what, files, text) => {
    expect(notInDistText(compile(...files), 'm')).toBe(text);
  });
});
