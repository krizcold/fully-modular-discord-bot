import { register } from 'tsconfig-paths';

export const ALIAS_PATHS: Readonly<Record<string, readonly string[]>> = {
  '@/updater': ['updater'],
  '@/updater/*': ['updater/*'],
  '@/*': ['*'],
  '@bot/*': ['bot/*'],
  '@modules/*': ['bot/modules/*'],
  '@internal/*': ['bot/internalSetup/*'],
  '@bot/types': ['bot/types'],
  '@webui/*': ['webui/*']
};

export function aliasPathsFor(prefix: string): Record<string, string[]> {
  const paths: Record<string, string[]> = {};
  for (const [alias, targets] of Object.entries(ALIAS_PATHS)) paths[alias] = targets.map(target => `${prefix}${target}`);
  return paths;
}

export function registerAliasPaths(baseUrl: string, prefix: string): void {
  register({ baseUrl, paths: aliasPathsFor(prefix) });
}
