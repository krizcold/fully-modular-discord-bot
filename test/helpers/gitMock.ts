/** An execFileSync that hands the call to a test's one-line command mock; a git reset does nothing. */
export function asExecFile(run: (cmd: string, opts?: any) => any): (file: string, args?: readonly string[], opts?: any) => any {
  return (file, args = [], opts) => {
    if (file === 'git' && args[0] === 'reset') return Buffer.from('');
    return run([file, ...args.map(a => (/[\\/:\s]/.test(a) ? `"${a}"` : a))].join(' '), opts);
  };
}
