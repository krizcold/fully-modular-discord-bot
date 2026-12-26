import fs from 'fs';
import path from 'path';
import { Client, GatewayIntentBits, IntentsBitField } from 'discord.js';
import {
  ModuleManifest,
  LoadedModule,
  ModuleValidationResult,
  ModuleDependencyGraph
} from '../../types/moduleTypes';
import { getModuleRegistry } from './moduleRegistry';
import { clearLoadFailures, getLoadFailures, recordHeldBack, recordLoadFailure } from './loadFailures';
import {
  closeWindow, endStart, handToBootTurn, isHeld, openWindow, startShaOf, type ModuleStart,
} from './moduleCrashes';
import { foldersWithOldMain } from './moduleFileCache';
import { loadAsModule } from './moduleHandlers';
import { loadedAtStart } from './previousVersion';
import { adoptedSession, isPrivileged, namesOf, noteIntentLeftOut, switchedOff, switchOnStep } from './privilegedIntents';
import {
  findModuleManifests,
  getModuleInfo,
  getModulePath,
  getModuleDataPath,
  resolveModuleExport,
  toImportPath,
  ensureDir
} from './pathHelpers';

export interface ModuleLoaderOptions {
  /** Opens each module's start before its code runs, or answers 'skip'; a loader without it counts nothing. */
  onModuleCode?: (m: { name: string; path: string; version: string }) => ModuleStart | 'skip';
  /** Told of each module this start leaves out for an intent it cannot have. */
  onLeftOut?: (name: string, reason: string) => Promise<void>;
}

/** A file of a module that did not load, relative to the module's folder and '/'-separated, and the first line of its error. */
export interface FileNotLoaded {
  file: string;
  error: string;
}

const filesNotLoaded = new Map<string, FileNotLoaded[]>();
const oldMains = new Map<string, string[]>();
const loadBegan = new Map<string, number>();

/** The files of the module that did not load at its last load. */
export function filesThatDidNotLoad(moduleName: string): FileNotLoaded[] {
  return [...(filesNotLoaded.get(moduleName) ?? [])];
}

/** Whether the last load of the module in this process began before `at`; false when it had none. */
export function lastLoadedBefore(moduleName: string, at: number): boolean {
  return (loadBegan.get(moduleName) ?? Infinity) < at;
}

/** The folders of the module whose main file changed while Node keeps the earlier one, at its last load. */
export function foldersOnOldMain(moduleName: string): string[] {
  return [...(oldMains.get(moduleName) ?? [])];
}

type NotLoaded = (file: string, error: unknown) => void;

/**
 * ModuleLoader - Discovers and loads bot modules. It has no client and runs no hook: moduleHooks.ts does.
 */
export class ModuleLoader {
  private isProd: boolean;
  private onModuleCode: ModuleLoaderOptions['onModuleCode'];
  private onLeftOut: ModuleLoaderOptions['onLeftOut'];

  constructor(options: ModuleLoaderOptions = {}) {
    this.isProd = process.env.NODE_ENV !== 'development';
    this.onModuleCode = options.onModuleCode;
    this.onLeftOut = options.onLeftOut;
  }

  /**
   * Load all modules
   * @returns Array of loaded modules
   */
  async loadAllModules(): Promise<LoadedModule[]> {
    console.log('[ModuleLoader] Starting module discovery...');

    // Step 1: Discover all module manifests
    clearLoadFailures();
    let manifestPaths: string[];
    try {
      manifestPaths = findModuleManifests();
    } catch (error) {
      recordLoadFailure('the module listing');
      throw error;
    }
    console.log(`[ModuleLoader] Found ${manifestPaths.length} module manifests`);

    if (manifestPaths.length === 0) {
      console.log('[ModuleLoader] No modules found in modules/ directory');
      return [];
    }

    // Step 2: Load and validate manifests
    const manifests: Array<{ manifest: ModuleManifest; path: string }> = [];

    for (const manifestPath of manifestPaths) {
      try {
        const manifest = this.loadManifest(manifestPath);
        const validation = this.validateManifest(manifest);

        if (!validation.valid) {
          console.error(
            `[ModuleLoader] Module "${manifest.name}" validation failed:`,
            validation.errors
          );
          recordLoadFailure(manifest.name || manifestPath);
          continue;
        }

        if (validation.warnings.length > 0) {
          console.warn(
            `[ModuleLoader] Module "${manifest.name}" warnings:`,
            validation.warnings
          );
        }

        // Skip disabled modules
        if (manifest.enabled === false) {
          console.log(`[ModuleLoader] Skipping disabled module: ${manifest.name}`);
          continue;
        }

        const { moduleName } = getModuleInfo(manifestPath);
        const modulePath = path.dirname(manifestPath);

        manifests.push({ manifest, path: modulePath });
      } catch (error) {
        console.error(`[ModuleLoader] Failed to load manifest ${manifestPath}:`, error);
        recordLoadFailure(manifestPath);
      }
    }

    // Duplicate names (e.g. a store-installed copy in modules/ shadowing a
    // Dev module) load only the FIRST discovered copy - make that visible
    const seenNames = new Map<string, string>();
    for (const m of manifests) {
      const firstPath = seenNames.get(m.manifest.name);
      if (firstPath) {
        console.warn(
          `[ModuleLoader] Duplicate module name "${m.manifest.name}": loading ${firstPath}, ignoring ${m.path}`
        );
      } else {
        seenNames.set(m.manifest.name, m.path);
      }
    }

    // Step 3: Resolve dependencies and determine load order
    const dependencyGraph = this.buildDependencyGraph(manifests.map(m => m.manifest));

    if (dependencyGraph.circularDependencies.length > 0) {
      console.error(
        '[ModuleLoader] Circular dependencies detected:',
        dependencyGraph.circularDependencies
      );
    }

    if (dependencyGraph.missingDependencies.length > 0) {
      console.error(
        '[ModuleLoader] Missing required dependencies:',
        dependencyGraph.missingDependencies
      );
      recordLoadFailure('modules with missing dependencies');
    }

    // Step 4: Load modules in dependency order
    const loadedModules: LoadedModule[] = [];

    for (const moduleName of dependencyGraph.loadOrder) {
      const manifestData = manifests.find(m => m.manifest.name === moduleName);
      if (!manifestData) continue;

      const version = manifestData.manifest.version;
      const inPlace = startShaOf(moduleName);
      const refusal = inPlace !== null && isHeld(moduleName, inPlace) ? null : await startRefusal(manifestData.manifest);
      if (refusal !== null) {
        console.error(`[ModuleLoader] ${moduleName} ${version} is not loaded on this machine yet: ${refusal}`);
        recordLoadFailure(moduleName);
        noteIntentLeftOut(moduleName, refusal, manifestData.path);
        await this.onLeftOut?.(moduleName, refusal);
        continue;
      }
      const code = this.onModuleCode?.({ name: moduleName, path: manifestData.path, version });
      if (code === 'skip') {
        const sha = startShaOf(moduleName);
        if (sha !== null && isHeld(moduleName, sha)) {
          recordHeldBack(moduleName);
          console.error(`[ModuleLoader] ${moduleName} ${version} was not loaded: this machine holds it back after the bot stopped twice while it was starting it (see smdb appstore installed)`);
        }
        continue;
      }
      const start = code ?? null;
      let handed = false;
      let failure: unknown;
      if (start) openWindow(start);
      const recorded = getLoadFailures().length;
      try {
        const module = await this.loadModule(manifestData.manifest, manifestData.path);
        if (getLoadFailures().length === recorded) loadedAtStart(moduleName);
        loadedModules.push(module);

        // Register in module registry
        getModuleRegistry().register(module);

        console.log(
          `[ModuleLoader] Loaded module: ${module.manifest.displayName} v${module.manifest.version}`
        );
        if (start) {
          handToBootTurn(start);
          handed = true;
        }
      } catch (error) {
        failure = error;
        console.error(`[ModuleLoader] Failed to load module ${moduleName}:`, error);
        recordLoadFailure(moduleName);
      } finally {
        if (start) {
          closeWindow(start);
          if (!handed) await endStart(start, { failed: failure ?? new Error('the load did not finish') });
        }
      }
    }

    console.log(`[ModuleLoader] Successfully loaded ${loadedModules.length} modules`);

    return loadedModules;
  }

  /**
   * Load a module manifest from file
   * @param manifestPath - Path to module.json
   * @returns Parsed module manifest
   */
  private loadManifest(manifestPath: string): ModuleManifest {
    const manifestContent = fs.readFileSync(manifestPath, 'utf-8');
    return JSON.parse(manifestContent) as ModuleManifest;
  }

  /**
   * Validate a module manifest
   * @param manifest - Module manifest to validate
   * @returns Validation result
   */
  validateManifest(manifest: ModuleManifest): ModuleValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    // Required fields
    if (!manifest.name) errors.push('Missing required field: name');
    if (!manifest.version) errors.push('Missing required field: version');
    if (!manifest.displayName) errors.push('Missing required field: displayName');
    if (!manifest.description) errors.push('Missing required field: description');
    if (!manifest.author) errors.push('Missing required field: author');
    if (!manifest.category) errors.push('Missing required field: category');

    // Validate name format (kebab-case)
    if (manifest.name && !/^[a-z0-9-]+$/.test(manifest.name)) {
      errors.push('Module name must be lowercase kebab-case (e.g., "my-module")');
    }

    // Validate version format (semver)
    if (manifest.version && !/^\d+\.\d+\.\d+/.test(manifest.version)) {
      warnings.push('Version should follow semver format (e.g., "1.0.0")');
    }

    // Validate category
    const validCategories = ['fun', 'misc', 'moderation', 'system'];
    if (manifest.category && !validCategories.includes(manifest.category)) {
      warnings.push(
        `Category "${manifest.category}" is not standard. Consider using: ${validCategories.join(', ')}`
      );
    }

    const dataContract: unknown = manifest.dataContract;
    if (dataContract !== undefined && dataContract !== 1 && dataContract !== 2) {
      warnings.push(`dataContract ${JSON.stringify(dataContract)} is not 1 or 2; the module is treated as dataContract 1`);
    }

    return {
      valid: errors.length === 0,
      errors,
      warnings
    };
  }

  /**
   * Build dependency graph and determine load order
   * @param manifests - Array of module manifests
   * @returns Dependency graph with load order
   */
  private buildDependencyGraph(manifests: ModuleManifest[]): ModuleDependencyGraph {
    const dependencies = new Map<string, string[]>();
    const loadOrder: string[] = [];
    const visited = new Set<string>();
    const visiting = new Set<string>();
    const circularDependencies: string[][] = [];
    const missingDependencies: Array<{ module: string; dependency: string }> = [];

    // Build dependency map
    for (const manifest of manifests) {
      const deps: string[] = [];

      if (manifest.dependencies?.required) {
        deps.push(...Object.keys(manifest.dependencies.required));
      }

      dependencies.set(manifest.name, deps);
    }

    // Topological sort using DFS
    const visit = (name: string, path: string[] = []): void => {
      if (visited.has(name)) return;

      if (visiting.has(name)) {
        // Circular dependency detected
        circularDependencies.push([...path, name]);
        return;
      }

      visiting.add(name);

      const deps = dependencies.get(name) || [];
      for (const dep of deps) {
        // Check if dependency exists
        if (!dependencies.has(dep)) {
          missingDependencies.push({ module: name, dependency: dep });
          continue;
        }

        visit(dep, [...path, name]);
      }

      visiting.delete(name);
      visited.add(name);
      loadOrder.push(name);
    };

    // Visit all modules
    for (const manifest of manifests) {
      visit(manifest.name);
    }

    return {
      loadOrder,
      dependencies,
      circularDependencies,
      missingDependencies
    };
  }

  /**
   * Load a single module.
   * Public so moduleReloader can call it directly for hot-reload.
   * @param manifest - Module manifest
   * @param modulePath - Absolute path to module directory
   * @returns Loaded module
   */
  async loadModule(manifest: ModuleManifest, modulePath: string): Promise<LoadedModule> {
    loadBegan.set(manifest.name, Date.now());
    try {
      return await loadAsModule(manifest.name, () => this.loadModuleFiles(manifest, modulePath));
    } finally {
      oldMains.set(manifest.name, foldersWithOldMain(modulePath));
    }
  }

  private async loadModuleFiles(manifest: ModuleManifest, modulePath: string): Promise<LoadedModule> {
    const module: LoadedModule = {
      manifest,
      path: modulePath,
      sha: startShaOf(manifest.name),
      commands: [],
      events: new Map(),
      panels: [],
      exports: new Map(),
      initialized: false,
      importedFiles: []
    };
    const files: FileNotLoaded[] = [];
    filesNotLoaded.set(manifest.name, files);
    const notLoaded: NotLoaded = (file, error) => {
      const rel = path.relative(modulePath, path.resolve(modulePath, file)).split(path.sep).join('/');
      if (!files.some(f => f.file === rel)) files.push({ file: rel, error: String((error instanceof Error && error.message) || error).split('\n')[0] });
    };

    // Load commands
    const commandsPath = path.join(modulePath, 'commands');
    if (fs.existsSync(commandsPath)) {
      module.commands = await this.loadCommands(commandsPath, notLoaded, module.importedFiles);
    }

    // Load events
    const eventsPath = path.join(modulePath, 'events');
    if (fs.existsSync(eventsPath)) {
      module.events = await this.loadEvents(eventsPath, notLoaded, module.importedFiles);
    }

    // Load panels
    const panelsPath = path.join(modulePath, 'panels');
    if (fs.existsSync(panelsPath)) {
      module.panels = await this.loadPanels(panelsPath, manifest.name, notLoaded, module.importedFiles);
    }

    // Load exports
    if (manifest.exports) {
      for (const [exportName, exportPath] of Object.entries(manifest.exports)) {
        try {
          const { filePath, exportName: namedExport } = resolveModuleExport(
            modulePath,
            exportPath
          );

          const imported = await import(toImportPath(filePath));
          module.importedFiles.push(filePath);
          const exportValue = namedExport ? imported[namedExport] : imported.default;

          module.exports.set(exportName, exportValue);
        } catch (error) {
          console.error(
            `[ModuleLoader] Failed to load export "${exportName}" from ${manifest.name}:`,
            error
          );
          notLoaded(exportPath.split('#')[0], error);
        }
      }
    }

    // Load lifecycle hooks (from hooks.ts or hooks.js)
    const hooksFileTs = path.join(modulePath, 'hooks.ts');
    const hooksFileJs = path.join(modulePath, 'hooks.js');
    const hooksFile = fs.existsSync(hooksFileTs) ? hooksFileTs : fs.existsSync(hooksFileJs) ? hooksFileJs : null;
    if (hooksFile) {
      try {
        const imported = await import(toImportPath(hooksFile));
        module.importedFiles.push(hooksFile);
        module.hooks = {
          onLoad: typeof imported.onLoad === 'function' ? imported.onLoad : undefined,
          onReady: typeof imported.onReady === 'function' ? imported.onReady : undefined,
          onUnload: typeof imported.onUnload === 'function' ? imported.onUnload : undefined,
          requiredIntents: typeof imported.requiredIntents === 'function' ? imported.requiredIntents : undefined,
        };
      } catch (error) {
        console.error(`[ModuleLoader] Failed to load hooks from ${manifest.name}:`, error);
        notLoaded(hooksFile, error);
      }
    }

    return module;
  }

  /**
   * Load commands from a commands directory
   * @param commandsPath - Path to commands directory
   * @param notLoaded - Gets each file that did not load
   * @returns Array of command definitions
   */
  private async loadCommands(commandsPath: string, notLoaded: NotLoaded, importedFiles?: string[]): Promise<any[]> {
    const commands: any[] = [];

    const fileExtension = this.isProd ? '.js' : '.ts';
    const files = this.getAllFiles(commandsPath, fileExtension);

    for (const file of files) {
      try {
        const imported = await import(toImportPath(file));
        importedFiles?.push(file);
        const commandDef = imported.default || imported;

        // Only register if it has a 'name' property (command definition)
        if (commandDef && typeof commandDef === 'object' && 'name' in commandDef) {
          commands.push(commandDef);
        }
      } catch (error) {
        console.error(`[ModuleLoader] Failed to load command ${file}:`, error);
        notLoaded(file, error);
        recordLoadFailure(file);
      }
    }

    return commands;
  }

  /**
   * Load event handlers from an events directory
   * @param eventsPath - Path to events directory
   * @param notLoaded - Gets each file that did not load
   * @returns Map of event names to handler arrays
   */
  private async loadEvents(eventsPath: string, notLoaded: NotLoaded, importedFiles?: string[]): Promise<Map<string, Function[]>> {
    const events = new Map<string, Function[]>();

    const eventDirs = fs
      .readdirSync(eventsPath, { withFileTypes: true })
      .filter(dirent => dirent.isDirectory() && !dirent.name.startsWith('.'))
      .map(dirent => dirent.name);

    for (const eventName of eventDirs) {
      const eventPath = path.join(eventsPath, eventName);
      const handlers: Function[] = [];

      const fileExtension = this.isProd ? '.js' : '.ts';
      const files = this.getAllFiles(eventPath, fileExtension);

      for (const file of files) {
        try {
          const imported = await import(toImportPath(file));
          importedFiles?.push(file);

          // Only register if it has a default export function (event handler)
          if (imported.default && typeof imported.default === 'function') {
            handlers.push(imported.default);
          }
        } catch (error) {
          console.error(`[ModuleLoader] Failed to load event handler ${file}:`, error);
          notLoaded(file, error);
        }
      }

      if (handlers.length > 0) {
        events.set(eventName, handlers);
      }
    }

    return events;
  }

  /**
   * Load panels from a panels directory
   * @param panelsPath - Path to panels directory
   * @param moduleName - The module's manifest name, stamped on each panel as `_moduleName`
   * @param notLoaded - Gets each file that did not load
   * @returns Array of panel definitions
   */
  private async loadPanels(panelsPath: string, moduleName: string, notLoaded: NotLoaded, importedFiles?: string[]): Promise<any[]> {
    const panels: any[] = [];

    const fileExtension = this.isProd ? '.js' : '.ts';
    const files = this.getAllFiles(panelsPath, fileExtension);

    for (const file of files) {
      try {
        const imported = await import(toImportPath(file));
        importedFiles?.push(file);
        const panelDef = imported.default || imported;

        // Only register if it has an 'id' property (panel definition)
        // An index file that exports another file's panel again gives the same object, which is one panel.
        if (panelDef && typeof panelDef === 'object' && 'id' in panelDef && !panels.includes(panelDef)) {
          // The panel gates name the module by this, as getLocalCommands stamps commands.
          panelDef._moduleName = moduleName;
          panels.push(panelDef);
        }
      } catch (error) {
        console.error(`[ModuleLoader] Failed to load panel ${file}:`, error);
        notLoaded(file, error);
      }
    }

    return panels;
  }

  /**
   * Recursively get all files with a specific extension
   * @param dir - Directory to scan
   * @param extension - File extension to filter (e.g., '.ts')
   * @returns Array of absolute file paths
   */
  private getAllFiles(dir: string, extension: string): string[] {
    const files: string[] = [];

    const entries = fs.readdirSync(dir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        // Skip disabled directories (named 'disabled' or ending with '.disabled') and hidden ones, which a cut rollback leaves
        if (entry.name === 'disabled' || entry.name.endsWith('.disabled') || entry.name.startsWith('.')) continue;
        files.push(...this.getAllFiles(fullPath, extension));
      } else if (entry.isFile() && entry.name.endsWith(extension)) {
        // Skip disabled files
        if (entry.name.endsWith('.disabled' + extension)) continue;
        files.push(fullPath);
      }
    }

    return files;
  }
}

/**
 * The boot loader's gates for a module loaded into a running session: a valid
 * manifest, enabled, and every required intent already requested by this session.
 */
export function hotLoadRefusal(manifest: ModuleManifest, client: Client): string | null {
  const validation = new ModuleLoader().validateManifest(manifest);
  if (!validation.valid) return `Manifest is invalid: ${validation.errors.join('; ')}`;
  if (manifest.enabled === false) return 'Module is disabled in its manifest (enabled: false)';
  return sessionLacks(manifest, new IntentsBitField(client.options.intents));
}

/**
 * Why this start of the bot leaves the module out: an intent the adopted session was not opened with, or a privileged
 * one that is switched off for the application. Null when it may load, also when the switches cannot be read.
 */
export async function startRefusal(manifest: ModuleManifest): Promise<string | null> {
  if (manifest?.enabled === false || !Array.isArray(manifest?.requiredIntents)) return null;
  const session = adoptedSession();
  if (session) return sessionLacks(manifest, session);
  const off = await switchedOff(manifest.requiredIntents);
  if (off.length === 0) return null;
  return `Needs the ${namesOf(off)} gateway intent${off.length > 1 ? 's' : ''}, which ${off.length > 1 ? 'are' : 'is'} switched off for the application in the Discord Developer Portal; ${switchOnStep(off)} to load the module.`;
}

function sessionLacks(manifest: ModuleManifest, session: IntentsBitField): string | null {
  const missing = [...new Set<string>(manifest.requiredIntents ?? [])].filter(name => {
    const value = GatewayIntentBits[name as keyof typeof GatewayIntentBits];
    return typeof value === 'number' && !session.has(value);
  });
  if (missing.length === 0) return null;
  const needs = `Needs the ${namesOf(missing)} gateway intent${missing.length > 1 ? 's' : ''} this session did not request; restart the bot to load it.`;
  const privileged = missing.filter(isPrivileged);
  if (privileged.length === 0) return needs;
  if (privileged.length > 1) return `${needs} ${namesOf(privileged)} are privileged intents, so they must also be enabled in the Discord Developer Portal.`;
  return `${needs} ${missing.length > 1 ? privileged[0] : 'It'} is a privileged intent, so it must also be enabled in the Discord Developer Portal.`;
}

/** How a `shared_module_status` row's error begins when the version was not tried: its files did not arrive, or the machine's last change of the module is not finished. */
export const FETCH_NEEDS_RESTART = "it can't be applied until the machine is restarted";
export const FETCH_FAILED = 'its files could not be fetched from the database';
export const CHANGE_UNFINISHED = 'finishing its last change failed; the bot finishes it at its next start';

/**
 * Whether a refusal, or a `shared_module_status` row's error, says that the version is only not loaded yet: it is
 * hotLoadRefusal's or startRefusal's for an intent, which a later start of the bot settles, or begins as one of the above.
 */
export function waitsForRestart(error: string): boolean {
  if ([FETCH_NEEDS_RESTART, FETCH_FAILED, CHANGE_UNFINISHED].some(text => error.startsWith(text))) return true;
  return /^Needs the \w+(?:(?:, \w+)* and \w+)? gateway intents?(?: this session did not request; restart the bot to load it\.|, which (?:is|are) switched off for the application in the Discord Developer Portal; switch on [\w ,]+ there, then restart the bot to load the module\.)/.test(error);
}
