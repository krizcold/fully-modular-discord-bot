import path from 'path';
import fs from 'fs';
import { DATA_ROOT, dataPath } from '../../../utils/dataRoot';
import { recordLoadFailure } from './loadFailures';
import { assertGuildId } from './dataKeys';

export const IMAGE_CUSTOM_DIR = '/app/custom';
export const IMAGE_CUSTOM_SEED_DIR = '/app/custom-seed';

/**
 * Get the root directory of the bot.
 * __dirname is internalSetup/utils/ → go up 2 levels to reach the bot root (src/bot or dist/bot).
 * @returns Absolute path to the bot root directory
 */
export function getBotRoot(): string {
  return path.join(__dirname, '..', '..');
}

/**
 * Get the modules directory path (runtime; compiled dist)
 * @returns Absolute path to the modules directory
 */
export function getModulesDir(): string {
  return path.join(getBotRoot(), 'modules');
}

function isProd(): boolean {
  return fs.existsSync('/app/image-version.json');
}

/**
 * Get the persistent source modules directory (survives container restarts).
 * Used by AppStore to install/uninstall modules to the source tree.
 * Falls back to the runtime modules dir in dev mode.
 */
export function getSourceModulesDir(): string {
  if (isProd()) {
    const dir = dataPath('appstore-modules');
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    return dir;
  }
  return getModulesDir();
}

/**
 * Get the modulesDev directory path (for App Store development).
 * In prod this is /app/custom/modulesDev (user-owned overlay).
 */
export function getModulesDevDir(): string {
  if (isProd()) {
    return '/app/custom/modulesDev';
  }
  return path.join(getBotRoot(), 'modulesDev');
}

/**
 * Get the build-staging modules directory.
 * tsc reads from /app/build/, so AppStore-installed modules must be staged here
 * before a recompile. In dev there is no separate staging tree.
 */
export function getBuildModulesDir(): string {
  if (isProd()) {
    return '/app/build/bot/modules';
  }
  return getModulesDir();
}

/**
 * Get the build-staging root (tsc rootDir in prod).
 */
export function getBuildRoot(): string {
  if (isProd()) {
    return '/app/build';
  }
  return getBotRoot();
}

/** tsc's incremental record (tsconfigprod.json's `./dist/.tsbuildinfo`): the dist root, two levels above its modules folder. */
export function buildInfoPathOf(modulesDir: string): string {
  return path.resolve(modulesDir, '..', '..', '.tsbuildinfo');
}

/**
 * Get the path to a specific module (flat structure)
 * @param moduleName - Module name
 * @returns Absolute path to the module directory
 */
export function getModulePath(moduleName: string): string {
  return path.join(getModulesDir(), moduleName);
}

/**
 * Get the data directory for a module
 * @param moduleName - Module name
 * @param guildId - Guild ID (optional, for global data use null)
 * @returns Absolute path to the module's data directory
 */
export function getModuleDataPath(moduleName: string, guildId?: string | null): string {
  const dataRoot = DATA_ROOT;

  if (guildId) {
    assertGuildId(guildId);
    return path.join(dataRoot, guildId, moduleName);
  } else {
    return path.join(dataRoot, 'global', moduleName);
  }
}

/**
 * Get the path to a specific data file within a module
 * @param moduleName - Module name
 * @param filename - Data filename (can include subfolders, e.g., "archive/2024.json")
 * @param guildId - Guild ID (optional, for global data use null)
 * @returns Absolute path to the data file
 */
export function getModuleDataFilePath(
  moduleName: string,
  filename: string,
  guildId?: string | null
): string {
  return path.join(getModuleDataPath(moduleName, guildId), filename);
}

/**
 * Ensure a directory exists, creating it if necessary
 * @param dirPath - Directory path to ensure
 */
export function ensureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

/**
 * Resolve a module export path
 * Format: "path/to/file.ts#exportName" or "path/to/file.ts"
 * @param modulePath - Absolute path to module directory
 * @param exportPath - Export path string from module.json
 * @returns { filePath: string, exportName?: string }
 */
export function resolveModuleExport(modulePath: string, exportPath: string): {
  filePath: string;
  exportName?: string;
} {
  const [relativeFilePath, exportName] = exportPath.split('#');

  // Remove .ts extension if present (for require/import)
  const filePathWithoutExt = relativeFilePath.endsWith('.ts')
    ? relativeFilePath.slice(0, -3)
    : relativeFilePath;

  const filePath = path.join(modulePath, filePathWithoutExt);

  return {
    filePath,
    exportName
  };
}

/** True when the path exists, false only on ENOENT; any other error throws. */
function pathPresent(p: string): boolean {
  try {
    fs.statSync(p);
    return true;
  } catch (error: any) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

/** Like pathPresent, but an error on one entry records it as a load failure and skips it instead of failing the listing. */
function entryPresent(p: string, what: string): boolean {
  try {
    return pathPresent(p);
  } catch (error) {
    console.error(`[ModuleLoader] Cannot check ${p}; skipping ${what}:`, error);
    recordLoadFailure(what);
    return false;
  }
}

/**
 * Find all module.json files in the modules directory and modulesDev directory
 * Flat structure: modules/{moduleName}/module.json
 * Dev structure: modulesDev/{repoName}/Modules/{moduleName}/module.json
 * @returns Array of absolute paths to module.json files
 */
export function findModuleManifests(): string[] {
  const manifests: string[] = [];

  // Scan main modules directory (flat structure)
  const modulesDir = getModulesDir();
  if (pathPresent(modulesDir)) {
    const modules = fs.readdirSync(modulesDir, { withFileTypes: true })
      .filter(dirent => dirent.isDirectory() && !dirent.name.startsWith('.') && !dirent.name.endsWith('.disabled'))
      .map(dirent => dirent.name);

    for (const moduleName of modules) {
      const manifestPath = path.join(modulesDir, moduleName, 'module.json');
      if (entryPresent(manifestPath, moduleName)) {
        manifests.push(manifestPath);
      }
    }
  }

  // Scan modulesDev directory (App Store repos in development)
  // Structure: modulesDev/{repoName}/Modules/{moduleName}/module.json
  const modulesDevDir = getModulesDevDir();
  if (pathPresent(modulesDevDir)) {
    const repos = fs.readdirSync(modulesDevDir, { withFileTypes: true })
      .filter(dirent => dirent.isDirectory() && !dirent.name.startsWith('.'))
      .map(dirent => dirent.name);

    for (const repoName of repos) {
      const repoModulesDir = path.join(modulesDevDir, repoName, 'Modules');
      const repoWhat = `the modulesDev repo ${repoName}`;
      if (!entryPresent(repoModulesDir, repoWhat)) continue;
      let devModules: string[];
      try {
        devModules = fs.readdirSync(repoModulesDir, { withFileTypes: true })
          .filter(dirent => dirent.isDirectory() && !dirent.name.startsWith('.') && !dirent.name.endsWith('.disabled'))
          .map(dirent => dirent.name);
      } catch (error) {
        console.error(`[ModuleLoader] Cannot list ${repoModulesDir}; skipping ${repoWhat}:`, error);
        recordLoadFailure(repoWhat);
        continue;
      }

      for (const moduleName of devModules) {
        const manifestPath = path.join(repoModulesDir, moduleName, 'module.json');
        if (entryPresent(manifestPath, moduleName)) {
          manifests.push(manifestPath);
        }
      }
    }
  }

  return manifests;
}

/**
 * Get module name from manifest path
 * @param manifestPath - Absolute path to module.json
 * @returns { moduleName: string }
 */
export function getModuleInfo(manifestPath: string): {
  moduleName: string;
} {
  const parts = manifestPath.split(path.sep);
  const moduleName = parts[parts.length - 2];

  return { moduleName };
}

/**
 * Convert file path to proper import path for dynamic imports
 * @param filePath - Absolute file path
 * @returns Import-compatible path
 */
export function toImportPath(filePath: string): string {
  // Windows: Convert backslashes to forward slashes
  // Remove .ts extension if present
  let importPath = filePath.replace(/\\/g, '/');

  if (importPath.endsWith('.ts')) {
    importPath = importPath.slice(0, -3);
  }

  return importPath;
}
