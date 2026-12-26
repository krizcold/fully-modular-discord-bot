import { Client } from 'discord.js';

/**
 * Configuration field schema - defines a single configuration property
 */
export interface ConfigFieldSchema {
  /** Field type for validation */
  type: 'string' | 'number' | 'boolean' | 'object' | 'array';

  /** Default value for this field */
  default: any;

  /** Human-readable description */
  description?: string;

  /** Whether this field is required */
  required?: boolean;

  /** For nested objects, define the schema of child properties */
  properties?: Record<string, ConfigFieldSchema>;
}

/**
 * Module configuration schema - defines all possible config keys for a module
 */
export interface ModuleConfigSchema {
  /** Configuration file ID (used for file naming) */
  id: string;

  /** Human-readable name */
  name: string;

  /** Description of what this config controls */
  description: string;

  /** Schema for each configuration property */
  properties: Record<string, ConfigFieldSchema>;
}

/**
 * Data file schema - defines a single data file used by a module
 */
export interface DataFileSchema {
  /** Data file ID (used for file naming, e.g., "giveaways.json") */
  id: string;

  /** Human-readable name */
  name: string;

  /** Description of what this data file stores */
  description: string;

  /** Whether this data file is required for the module to function */
  required: boolean;

  /** Scope of the data file */
  scope: 'guild' | 'global' | 'both';

  /** Template/default structure for creating the file */
  template?: any;
}

/**
 * Module data schema - defines all data files used by a module
 */
export interface ModuleDataSchema {
  /** Array of data file definitions */
  files: DataFileSchema[];
}

/**
 * API credential field - defines a single credential input for modules requiring API credentials
 */
export interface ApiCredentialField {
  /** Field type */
  type: 'string' | 'select';

  /** Whether this credential is required */
  required: boolean;

  /** Human-readable description shown to user */
  description: string;

  /** Placeholder text for input fields */
  placeholder?: string;

  /** For 'select' type: available options */
  options?: string[];

  /** Default value */
  default?: string;

  /** Conditional visibility based on other field values */
  dependsOn?: Record<string, string>;
}

/**
 * API credentials schema - defines all credentials needed by a module requiring API credentials
 */
export interface ApiCredentialsSchema {
  /** Schema for each credential field */
  schema: Record<string, ApiCredentialField>;
}

/**
 * Module manifest schema - defines module metadata and configuration
 */
export interface ModuleManifest {
  /** Unique module identifier (kebab-case) */
  name: string;

  /** Semantic version (e.g., "1.0.0") */
  version: string;

  /** Human-readable module name */
  displayName: string;

  /** Brief description of module functionality */
  description: string;

  /** Module author name */
  author: string;

  /** Category folder (fun, misc, moderation, system) */
  category: 'fun' | 'misc' | 'moderation' | 'system' | (string & {});

  /** Discord gateway intents required by this module */
  requiredIntents?: string[];

  /** Discord permissions required by this module */
  requiredPermissions?: string[];

  /** Module dependencies */
  dependencies?: {
    /** Required modules (bot will fail to load if missing) */
    required?: Record<string, string>;

    /** Optional modules (features gracefully degrade if missing) */
    optional?: Record<string, string>;
  };

  /** Module-specific configuration with defaults */
  config?: Record<string, any>;

  /** Configuration schema for this module (defines all possible config keys) */
  configSchema?: ModuleConfigSchema;

  /** Data schema for this module (defines all data files used by module) */
  dataSchema?: ModuleDataSchema;

  /** Whether module is enabled (default: true) */
  enabled?: boolean;

  /** Marks the module as expensive under load; shed first by the future load-limiter, marked in smdb usage */
  heavyLoad?: boolean;

  /**
   * 2: the module handles its own save outcomes (confirmSaved), so the reply gate sends its replies without waiting
   * on its writes, but never past a refused write. Absent or 1: the gate waits, as for every module.
   */
  dataContract?: 1 | 2;

  /** Exported functions/classes for cross-module communication */
  exports?: Record<string, string>;

  /** API credentials schema (shown during App Store install when present) */
  apiCredentials?: ApiCredentialsSchema;

  /**
   * Premium tier gates. Two gates: the server gate (the top-level fields, the server's active tier) blocks with
   * moduleBlocked / commandBlocked; the user gate (`user`, the acting user's own tier) blocks with userBlocked.
   */
  tierRequirement?: {
    /** Minimum server tier priority required; leave it out to gate on a user tier alone. */
    minPriority?: number;
    /** If set, the server gate covers only these commands; the user gate reads its own list. */
    gatedCommands?: string[];
    /**
     * Named features within the module that are gated. Modules call
     * `pm.hasFeature(guildId, moduleName, featureName)` from their own code when
     * the feature is about to run: returns false when the guild's tier is below
     * `minPriority` AND the feature name is in this list.
     */
    gatedFeatures?: string[];
    /**
     * The user gate: the acting user's own tier, wherever the command runs. It stands beside the server gate, and a
     * command named by both must pass both. Modules call `pm.hasUserFeature(userId, moduleName, featureName)`.
     */
    user?: { minPriority: number; gatedCommands?: string[]; gatedFeatures?: string[] };
  };
}

/**
 * Loaded module metadata with resolved paths
 */
export interface LoadedModule {
  /** Module manifest data */
  manifest: ModuleManifest;

  /** Absolute path to module directory */
  path: string;

  /** The store entry's version this copy was loaded as; null for a module that is not from the store. */
  sha?: string | null;

  /** Loaded commands from this module */
  commands: any[];

  /** Set by a module that fills `commands` itself while it could not read which it has: a reload then deletes none from Discord */
  commandsUnknown?: boolean;

  /** Loaded event handlers from this module */
  events: Map<string, Function[]>;

  /** Loaded panels from this module */
  panels: any[];

  /** Module exports for cross-module communication */
  exports: Map<string, any>;

  /** Whether module is initialized */
  initialized: boolean;

  /** Lifecycle hooks (loaded from hooks.ts/hooks.js if present) */
  hooks?: ModuleHooks;

  /** All file paths that were imported for this module (for cache invalidation) */
  importedFiles: string[];
}

/**
 * Module export definition
 * Format: "path/to/file.ts#exportName"
 */
export interface ModuleExport {
  /** Module name */
  moduleName: string;

  /** Export name */
  exportName: string;

  /** File path relative to module root */
  filePath: string;

  /** Loaded export value */
  value?: any;
}

/**
 * Module initialization context
 */
export interface ModuleContext {
  /** Discord client instance */
  client: Client;

  /** Module manifest */
  manifest: ModuleManifest;

  /** Module directory path */
  modulePath: string;

  /** Module-specific data directory path */
  dataPath: string;
}

/**
 * Module lifecycle hooks
 */
export interface ModuleHooks {
  /**
   * Called after the module is loaded, before its commands/events are registered. The client is the one that serves, so
   * the module may keep it; at a start of the bot it has usually not logged in yet (client.isReady()).
   */
  onLoad?: (context: ModuleContext) => void | Promise<void>;

  /**
   * Called once the bot has logged in and every module is loaded and registered; at a later load, right after onLoad.
   * A module with a clientReady event of its own starts from that event when the bot logs in, and gets onReady only at a
   * later load, which that event does not reach.
   */
  onReady?: (context: ModuleContext) => void | Promise<void>;

  /** Called when module is being unloaded (hot-reload) */
  onUnload?: (context: ModuleContext) => void | Promise<void>;

  /**
   * Gateway intents the module needs beyond its manifest's requiredIntents, worked out at
   * boot (for example from saved data). Read once before login, like the manifest's, and before onLoad.
   */
  requiredIntents?: () => string[] | Promise<string[]>;
}

/**
 * Module validation result
 */
export interface ModuleValidationResult {
  /** Whether module is valid */
  valid: boolean;

  /** Validation errors */
  errors: string[];

  /** Validation warnings */
  warnings: string[];
}

/**
 * Module dependency resolution result
 */
export interface ModuleDependencyGraph {
  /** Modules in load order (topological sort) */
  loadOrder: string[];

  /** Dependency relationships */
  dependencies: Map<string, string[]>;

  /** Circular dependency errors */
  circularDependencies: string[][];

  /** Missing required dependencies */
  missingDependencies: Array<{ module: string; dependency: string }>;
}

/**
 * Data file metadata - used for data discovery and browsing
 * Similar to ConfigFileMetadata but for data files
 */
export interface DataFileMetadata {
  /** Data file ID (filename) */
  id: string;

  /** Full path to the data file */
  path: string;

  /** Human-readable name */
  name: string;

  /** Description of what this data file stores */
  description: string;

  /** File category */
  category: 'data';

  /** Whether the file actually exists on disk */
  exists: boolean;

  /** Whether this file is required for module functionality */
  required: boolean;

  /** Template/default structure */
  template?: any;

  /** Scope of the data file */
  scope: 'guild' | 'global' | 'both';

  /** Module name this data file belongs to */
  moduleName: string;

  /** Original schema definition */
  schema?: DataFileSchema;
}
