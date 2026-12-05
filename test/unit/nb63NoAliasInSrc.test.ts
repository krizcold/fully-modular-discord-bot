import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

// tsc leaves '@/' unrewritten, so dist loaded without src/index.ts cannot resolve it.
const ALIAS = /(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*\(\s*|\bimport\s+)['"`]@\//;

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...tsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

function aliasLines(text: string): number[] {
  return text.split(/\r?\n/).flatMap((line, i) => (ALIAS.test(line) ? [i + 1] : []));
}

describe('NB63 src imports without the @/ alias', () => {
  it('detects every import form', () => {
    expect(aliasLines("import { a } from '@/utils/envLoader';")).toEqual([1]);
    expect(aliasLines("import type {\n  A\n} from '@/updater';")).toEqual([3]);
    expect(aliasLines("export * from '@/updater';")).toEqual([1]);
    expect(aliasLines("const u = require('@/updater');")).toEqual([1]);
    expect(aliasLines("const u = await import('@/updater');")).toEqual([1]);
    expect(aliasLines("import '@/utils/envLoader';")).toEqual([1]);
    expect(aliasLines("import { a } from '../../utils/envLoader';")).toEqual([]);
  });

  it('no file under src imports through @/', () => {
    const root = path.resolve(__dirname, '../../src');
    const hits = tsFiles(root).flatMap((file) =>
      aliasLines(fs.readFileSync(file, 'utf8')).map(
        (line) => `${path.relative(root, file).split(path.sep).join('/')}:${line}`
      )
    );
    expect(hits).toEqual([]);
  });
});
