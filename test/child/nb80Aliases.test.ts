import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { botRoot, freshDataDir, runScenario } from '../helpers/child';

// NB80: the alias map that src/index.ts and src/bot/index.ts register (src/aliasPaths.ts) matches tsconfig.json's
// paths, and on the compiled dist each alias loads the compiled module at its mapped place.

const DIST = path.join(botRoot, 'dist');
// tsconfig.json has no '@/updater' entries; the compiler resolves them through '@/*' to the same files.
const WEB_UI_ONLY = ['@/updater', '@/updater/*'];

type Run = {
  map: Record<string, string[]>;
  resolved: Record<string, string>;
  errors: Record<string, string>;
  botTypesTarget: { path: string; isDir: boolean };
};

const EXPECTED: Record<string, string> = {
  '@/updater': 'updater/index.js',
  '@/updater/*': 'updater/index.js',
  '@/*': 'utils/dataRoot.js',
  '@bot/*': 'bot/constants.js',
  '@modules/*': 'bot/modules/examples/commands/pingMessage.js',
  '@internal/*': 'bot/internalSetup/utils/folderChain.js',
  '@webui/*': 'webui/constants.js'
};

describe('NB80: the production path aliases', () => {
  it('the map equals tsconfig.json paths without the src/ prefix, alias for alias, plus only the web UI updater pair', async () => {
    const { result } = await runScenario<Run>('nb80Aliases.cjs', [], freshDataDir());
    const tsconfig = JSON.parse(fs.readFileSync(path.join(botRoot, 'tsconfig.json'), 'utf8'));
    const fromTsconfig: Record<string, string[]> = {};
    for (const [alias, targets] of Object.entries<string[]>(tsconfig.compilerOptions.paths)) {
      fromTsconfig[alias] = targets.map(target => { expect(target.startsWith('src/')).toBe(true); return target.slice('src/'.length); });
    }
    const map = Object.fromEntries(Object.entries(result.map).filter(([alias]) => !WEB_UI_ONLY.includes(alias)));
    expect(map).toEqual(fromTsconfig);
    expect(Object.keys(result.map).filter(alias => !(alias in fromTsconfig)).sort()).toEqual([...WEB_UI_ONLY].sort());
    expect(Object.keys(fromTsconfig).every(alias => alias in result.map)).toBe(true);
    expect(result.map['@/updater']).toEqual(['updater']);
    expect(result.map['@/updater/*']).toEqual(['updater/*']);
  });

  it('each alias resolves to the compiled module at its mapped place in dist and loads without error', async () => {
    const { result } = await runScenario<Run>('nb80Aliases.cjs', [], freshDataDir());
    expect(result.errors).toEqual({});
    const aliases = Object.keys(result.map).filter(alias => alias !== '@bot/types').sort();
    expect(Object.keys(EXPECTED).sort()).toEqual(aliases);
    for (const [alias, file] of Object.entries(EXPECTED)) {
      expect({ alias, file: result.resolved[alias] }).toEqual({ alias, file: path.join(DIST, ...file.split('/')) });
    }
    expect(result.botTypesTarget).toEqual({ path: path.join(DIST, 'bot', 'types'), isDir: true });
    expect(fs.existsSync(path.join(DIST, 'bot', 'types', 'commandTypes.js'))).toBe(true);
  });
});
