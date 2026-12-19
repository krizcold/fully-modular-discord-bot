import * as path from 'path';
import { Client } from 'discord.js';
import { LoadedModule, ModuleManifest, ModuleContext } from '../../types/moduleTypes';
import { getModuleEventManager } from './moduleEventManager';
import { getModuleDataPath, toImportPath } from './pathHelpers';
import { getPanelManager } from './panelManager';
import { clearSchemaCache } from './settings/settingsDiscovery';
import { setManifestReader } from './dataBackends/dataContract';
import { clearModulePresence } from './presence';

/**
 * ModuleRegistry - Central registry for all loaded modules
 * Manages module metadata, exports, and cross-module communication
 */
export class ModuleRegistry {
  private modules: Map<string, LoadedModule> = new Map();
  private exports: Map<string, Map<string, any>> = new Map();
  private client: Client | null = null;

  /**
   * Set the Discord client (needed for unload context).
   */
  setClient(client: Client): void {
    this.client = client;
  }

  /**
   * Register a module in the registry
   * @param module - Loaded module to register
   */
  register(module: LoadedModule): void {
    this.modules.set(module.manifest.name, module);

    // Register module exports
    if (module.exports.size > 0) {
      this.exports.set(module.manifest.name, module.exports);
    }
  }

  /**
   * Unregister a module from the registry (simple removal, no cleanup).
   * @param moduleName - Name of module to unregister
   */
  unregister(moduleName: string): void {
    this.modules.delete(moduleName);
    this.exports.delete(moduleName);
  }

  /**
   * Full module unload: lifecycle hook, event listeners, panels, cache, registry.
   * Returns true if module was found and unloaded.
   */
  async unloadModule(moduleName: string): Promise<boolean> {
    const module = this.modules.get(moduleName);
    if (!module) return false;

    console.log(`[ModuleRegistry] Unloading module: ${moduleName}`);

    // 1. Call onUnload lifecycle hook
    if (module.hooks?.onUnload && this.client) {
      try {
        const context: ModuleContext = {
          client: this.client,
          manifest: module.manifest,
          modulePath: module.path,
          dataPath: getModuleDataPath(module.manifest.name)
        };
        await module.hooks.onUnload(context);
      } catch (error) {
        console.error(`[ModuleRegistry] onUnload hook failed for ${moduleName}:`, error);
      }
    }
    clearModulePresence(moduleName);

    // 2. Remove event listeners
    const eventManager = getModuleEventManager();
    const removedListeners = eventManager.removeModuleListeners(moduleName);

    // 3. Remove panels (module-defined + auto-generated settings panels)
    let removedPanels = 0;
    try {
      const panelManager = getPanelManager();
      for (const panel of module.panels) {
        if (panel?.id) {
          panelManager.unregisterPanel(panel.id);
          removedPanels++;
        }
      }
      panelManager.unregisterPanel(`settings_${moduleName}`);
      panelManager.unregisterPanel(`settings_global_${moduleName}`);
      clearSchemaCache();
    } catch {
      // panelManager may not be initialized yet
    }

    let removedInteractions = 0;
    if (this.client && module.registeredInteractionIds) {
      const c = this.client as any;
      for (const id of module.registeredInteractionIds.buttons) {
        if (c.buttonHandlers?.delete(id)) removedInteractions++;
      }
      for (const id of module.registeredInteractionIds.modals) {
        if (c.modalHandlers?.delete(id)) removedInteractions++;
      }
      for (const id of module.registeredInteractionIds.dropdowns) {
        if (c.dropdownHandlers?.delete(id)) removedInteractions++;
      }
    }

    // 4b. Remove reaction handlers captured during load/hot-reload, or
    // closures from the unloaded module code keep executing on reactions
    let removedReactions = 0;
    const reactionIds = (module as any).registeredReactionIds as { reactions: string[]; reactionRemoves: string[] } | undefined;
    if (this.client && reactionIds) {
      const c = this.client as any;
      for (const id of reactionIds.reactions) {
        if (c.reactionHandlers?.delete(id)) removedReactions++;
      }
      for (const id of reactionIds.reactionRemoves) {
        if (c.reactionRemoveHandlers?.delete(id)) removedReactions++;
      }
    }

    // 5. The require cache of every file under the module's folder (require.resolve throws for a file already deleted), then of each file it imported
    const folder = path.resolve(module.path) + path.sep;
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(folder)) delete require.cache[key];
    }
    for (const filePath of module.importedFiles) {
      const importPath = toImportPath(filePath);
      // Clear CommonJS require cache
      try {
        const resolved = require.resolve(importPath);
        delete require.cache[resolved];
      } catch {
        // File may not be in require cache (ES module)
      }
    }

    // 6. Remove from registry
    this.modules.delete(moduleName);
    this.exports.delete(moduleName);

    console.log(`[ModuleRegistry] Unloaded ${moduleName}: ${removedListeners} listeners, ${removedPanels} panels, ${removedInteractions} interaction handlers, ${removedReactions} reaction handlers removed`);
    return true;
  }

  /**
   * Get a module by name
   * @param moduleName - Module name
   * @returns LoadedModule or undefined
   */
  getModule(moduleName: string): LoadedModule | undefined {
    return this.modules.get(moduleName);
  }

  /**
   * Get all registered modules
   * @returns Array of loaded modules
   */
  getAllModules(): LoadedModule[] {
    return Array.from(this.modules.values());
  }

  /**
   * Get modules by category
   * @param category - Category name (fun, misc, moderation, system)
   * @returns Array of modules in category
   */
  getModulesByCategory(category: string): LoadedModule[] {
    return this.getAllModules().filter(m => m.manifest.category === category);
  }

  /**
   * Check if a module is loaded
   * @param moduleName - Module name
   * @returns True if module is loaded
   */
  isLoaded(moduleName: string): boolean {
    return this.modules.has(moduleName);
  }

  /**
   * Check if a module is enabled
   * @param moduleName - Module name
   * @returns True if module is enabled
   */
  isEnabled(moduleName: string): boolean {
    const module = this.modules.get(moduleName);
    return module ? (module.manifest.enabled !== false) : false;
  }

  /**
   * Get an exported value from a module
   * @param moduleName - Module that exports the value
   * @param exportName - Name of the export
   * @returns Exported value or undefined
   */
  getExport<T = any>(moduleName: string, exportName: string): T | undefined {
    const moduleExports = this.exports.get(moduleName);
    if (!moduleExports) {
      return undefined;
    }

    return moduleExports.get(exportName) as T | undefined;
  }

  /**
   * Check if a module has a specific export
   * @param moduleName - Module name
   * @param exportName - Export name
   * @returns True if export exists
   */
  hasExport(moduleName: string, exportName: string): boolean {
    const moduleExports = this.exports.get(moduleName);
    return moduleExports ? moduleExports.has(exportName) : false;
  }

  /**
   * Get all exports from a module
   * @param moduleName - Module name
   * @returns Map of export names to values
   */
  getModuleExports(moduleName: string): Map<string, any> | undefined {
    return this.exports.get(moduleName);
  }

  /**
   * Validate module dependencies
   * @param manifest - Module manifest to validate
   * @returns { valid: boolean, missing: string[] }
   */
  validateDependencies(manifest: ModuleManifest): {
    valid: boolean;
    missing: string[];
  } {
    const missing: string[] = [];

    // Check required dependencies
    if (manifest.dependencies?.required) {
      for (const depName of Object.keys(manifest.dependencies.required)) {
        if (!this.isLoaded(depName)) {
          missing.push(depName);
        }
      }
    }

    return {
      valid: missing.length === 0,
      missing
    };
  }

  /**
   * Get module dependency chain
   * @param moduleName - Module to get dependencies for
   * @param visited - Internal: Track visited modules to detect cycles
   * @returns Array of module names in dependency order
   */
  getDependencies(moduleName: string, visited: Set<string> = new Set()): string[] {
    const module = this.modules.get(moduleName);
    if (!module || visited.has(moduleName)) {
      return [];
    }

    visited.add(moduleName);
    const dependencies: string[] = [];

    // Add required dependencies
    if (module.manifest.dependencies?.required) {
      for (const depName of Object.keys(module.manifest.dependencies.required)) {
        dependencies.push(depName);
        dependencies.push(...this.getDependencies(depName, visited));
      }
    }

    return Array.from(new Set(dependencies)); // Remove duplicates
  }

  /**
   * Get modules that depend on a specific module
   * @param moduleName - Module to check dependents for
   * @returns Array of module names that depend on this module
   */
  getDependents(moduleName: string): string[] {
    const dependents: string[] = [];

    for (const [name, module] of this.modules) {
      const deps = module.manifest.dependencies?.required || {};
      const optionalDeps = module.manifest.dependencies?.optional || {};

      if (deps[moduleName] || optionalDeps[moduleName]) {
        dependents.push(name);
      }
    }

    return dependents;
  }

  /**
   * Get count of loaded modules
   * @returns Number of modules loaded
   */
  getModuleCount(): number {
    return this.modules.size;
  }

  /**
   * Get count of enabled modules
   * @returns Number of enabled modules
   */
  getEnabledModuleCount(): number {
    return this.getAllModules().filter(m => m.manifest.enabled !== false).length;
  }

  /**
   * Clear all registered modules (for testing/hot-reload)
   */
  clear(): void {
    this.modules.clear();
    this.exports.clear();
  }

  /**
   * Get module statistics
   * @returns Module statistics object
   */
  getStats(): {
    total: number;
    enabled: number;
    disabled: number;
    byCategory: Record<string, number>;
    totalExports: number;
  } {
    const all = this.getAllModules();
    const enabled = all.filter(m => m.manifest.enabled !== false);
    const disabled = all.filter(m => m.manifest.enabled === false);

    const byCategory: Record<string, number> = {};
    for (const module of all) {
      const cat = module.manifest.category;
      byCategory[cat] = (byCategory[cat] || 0) + 1;
    }

    const totalExports = Array.from(this.exports.values())
      .reduce((sum, exports) => sum + exports.size, 0);

    return {
      total: all.length,
      enabled: enabled.length,
      disabled: disabled.length,
      byCategory,
      totalExports
    };
  }
}

// Singleton instance
let registryInstance: ModuleRegistry | null = null;

// The reply gate reads module manifests (dataContract) through this, from whichever registry is current.
setManifestReader(name => registryInstance?.getModule(name)?.manifest);

/**
 * Get the global module registry instance
 * @returns ModuleRegistry singleton
 */
export function getModuleRegistry(): ModuleRegistry {
  if (!registryInstance) {
    registryInstance = new ModuleRegistry();
  }
  return registryInstance;
}

/**
 * Reset the module registry (for testing)
 */
export function resetModuleRegistry(): void {
  registryInstance = new ModuleRegistry();
}
