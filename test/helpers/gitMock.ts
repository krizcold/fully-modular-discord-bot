import { EventEmitter } from 'events';
import { PassThrough } from 'stream';

type Run = (cmd: string, opts?: any) => any;

const lineOf = (file: string, args: readonly string[]) => [file, ...args.map(a => (/[\\/:\s]/.test(a) ? `"${a}"` : a))].join(' ');

/** An execFileSync that hands the call to a test's one-line command mock; a git reset does nothing. */
export function asExecFile(run: Run): (file: string, args?: readonly string[], opts?: any) => any {
  return (file, args = [], opts) => {
    if (file === 'git' && args[0] === 'reset') return Buffer.from('');
    return run(lineOf(file, args), opts);
  };
}

/** What the mock answers for one awaited git: the commit a fetch brought is the clone's HEAD, or zeros when the mock has none. */
function answerOf(run: Run, args: readonly string[], opts: any): any {
  if (args[0] === 'update-ref') return '';
  if (args[0] !== 'rev-parse') return run(lineOf('git', args), opts);
  try {
    return run('git rev-parse HEAD', opts);
  } catch {
    return '0'.repeat(40);
  }
}

/** A spawn that hands an awaited git to the same mock, run at once: a throw with a status or a stderr ends git with them, any other is spawn's error. */
export function asSpawn(run: Run, real: (...args: any[]) => any): (...args: any[]) => any {
  return (file: string, args: readonly string[] = [], opts?: any) => {
    if (file !== 'git') return real(file, args, opts);
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
    let out: any = '';
    let failed: any = null;
    try {
      out = answerOf(run, args, opts);
    } catch (error) {
      failed = error;
    }
    child.stdout.end(out);
    child.stderr.end(failed?.stderr ?? '');
    setImmediate(() => {
      if (failed && failed.status === undefined && failed.stderr === undefined) child.emit('error', failed);
      else child.emit('close', failed ? failed.status ?? 1 : 0, null);
    });
    return child;
  };
}
