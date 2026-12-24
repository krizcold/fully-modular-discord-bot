import { format } from 'util';

export type StderrLevel = 'ERROR' | 'WARN';

/** Set by the parent that reads a bot process's stderr with stderrRuns; without it the bot prints no marks. */
export const STDERR_MARKS_ENV = 'SMDB_STDERR_MARKS';

// One byte, so a chunk never ends inside it.
const WARN_MARK = '\x1e';
// A group's indentation comes before the mark, which console.warn adds after it.
const PIECES = / *\x1e[^\n\x1e]*\n?|[^\n\x1e]+\n?|\n/g;

/** In a bot process whose parent reads the marks: each line console.warn prints starts with the warning mark. */
export function markWarnings(): void {
  if (process.env[STDERR_MARKS_ENV] !== '1') return;
  const warn = console.warn;
  console.warn = (...args: unknown[]) => warn.call(console, WARN_MARK + format(...args).replaceAll('\n', `\n${WARN_MARK}`));
}

/** A reader of one process's stderr: splits each chunk into runs of lines of one level, in order, without the marks. */
export function stderrRuns(): (chunk: string) => Array<{ level: StderrLevel; text: string }> {
  let level: StderrLevel = 'ERROR';
  let lineOpen = false;
  return chunk => {
    const runs: Array<{ level: StderrLevel; text: string }> = [];
    for (const piece of chunk.match(PIECES) ?? []) {
      if (piece.includes(WARN_MARK)) level = 'WARN';
      else if (!lineOpen) level = 'ERROR';
      lineOpen = !piece.endsWith('\n');
      const text = piece.replace(WARN_MARK, '');
      if (!text) continue;
      const last = runs.at(-1);
      if (last?.level === level) last.text += text;
      else runs.push({ level, text });
    }
    return runs;
  };
}
