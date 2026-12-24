import * as path from 'path';
import { createHash } from 'crypto';
import { getConfigFileMetadata } from './configDiscovery';
import type { ConfigFileMetadata } from './configDiscovery';
import { dataPath } from '../../../utils/dataRoot';
import { loadData, readRaw, readRawStrict, saveDataTracked, updateRawTracked, writeRawAtomicTracked, type SaveTracked } from './dataManager';
import { sharedKeyOf } from './sharedStore';
import type { ModuleConfigSchema, ConfigFieldSchema } from '../../types/moduleTypes';

// Use dist/bot/config.json in production, src/bot/config.json in development
const isProd = process.env.NODE_ENV !== 'development';
const rootConfigPath = isProd ? dataPath('dist', 'bot', 'config.json') : path.join(__dirname, '../../config.json');
export const ROOT_CONFIG_PATH = rootConfigPath;

/**
 * Schema for main bot config (config.json)
 * Single source of truth for all config property defaults
 */
const MAIN_CONFIG_SCHEMA: Record<string, any> = {
  'testMode': false,
  'adminPanel.itemsPerPage': 10,
  'adminPanel.enablePagination': true,
  'adminPanel.defaultCategory': 'General',
  'interaction.buttonTimeoutMs': 900000,
  'interaction.dropdownTimeoutMs': 900000,
  'system.ipc.rateLimitMs': 1000,
  'system.ipc.rateLimitCleanupThreshold': 100,
  'system.ipc.rateLimitCleanupAgeMs': 300000,
  'metrics.enabled': true,
  'temporaryEmojis.limit': 10,
  // Access-log channel: when enabled with a channel id, the bot posts a message
  // (IP, browser, when) to that channel the first time a new web-UI session or a
  // guild OAuth login is seen, with dev-only Shut-down-bot / Shut-down-web-UI buttons.
  'security.accessLog.enabled': false,
  'security.accessLog.channelId': '',
  // User-facing outage notices shown when guild data is unavailable (operators append their contact info)
  'outageNotice.dataLoading': "This server's data is still loading, try again in a moment.",
  'outageNotice.databaseUnreachable': "The bot's database is currently unreachable, so your change was not saved. Please try again later or contact support.",
  // Giveaway module config (TODO: Move to module-specific config file)
  'giveaway.itemsPerPage': 10,
  'giveaway.nameDisplayCap': 50
};

/**
 * Ensures config.json is fully populated with all schema properties
 * Called ONCE during bot startup to maintain schema synchronization
 *
 * Behavior:
 * - Adds missing properties from schema with defaults
 * - Preserves existing user-configured values
 * - Removes orphaned properties not in schema on a JSON bot; a Postgres bot keeps them (another machine's image may
 *   know them) and writes nothing when nothing is added ('unchanged')
 * - Works for both development and production environments
 */
export function ensureConfigPopulated(): 'written' | 'unchanged' | 'left' | 'refused' {
  // Read existing config (if exists)
  let existingConfig: Record<string, any> = {};
  // A file that exists but cannot be read or parsed holds the operator's values: it is left as it is.
  let rawContent: string | null;
  try {
    rawContent = readRawStrict(rootConfigPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    console.error(`[ConfigManager] config.json cannot be read (${typeof code === 'string' ? code : String(error)}); left it as it is`);
    return 'left';
  }
  if (rawContent !== null) {
    try {
      const parsed = JSON.parse(rawContent);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a JSON object');
      existingConfig = parsed;
    } catch (e) {
      console.error(`[ConfigManager] config.json cannot be read (${e instanceof Error ? e.message : String(e)}); left it as it is`);
      return 'left';
    }
  }

  if (sharedKeyOf(rootConfigPath) !== null) return populateShared(existingConfig);

  // Build fully populated config
  const populatedConfig: Record<string, any> = {};
  let addedCount = 0;
  let preservedCount = 0;

  // Iterate through schema to add all properties
  for (const [property, defaultValue] of Object.entries(MAIN_CONFIG_SCHEMA)) {
    if (existingConfig.hasOwnProperty(property)) {
      // Preserve existing user value
      populatedConfig[property] = existingConfig[property];
      preservedCount++;
    } else {
      // Add missing property from schema
      populatedConfig[property] = defaultValue;
      addedCount++;
    }
  }

  // Check for orphaned properties (in file but not in schema)
  const orphanedKeys = Object.keys(existingConfig).filter(
    key => !MAIN_CONFIG_SCHEMA.hasOwnProperty(key)
  );

  if (orphanedKeys.length > 0) {
    console.error(`[ConfigManager] Removing orphaned properties from config.json: ${orphanedKeys.join(', ')}`);
  }

  // Write fully populated config
  const synced = writeRawAtomicTracked(rootConfigPath, JSON.stringify(populatedConfig, null, 2));
  if (!synced.accepted) {
    console.error(`[ConfigManager] config.json was not synchronized with the schema (${synced.reason ?? synced.cause}); it was left as it was`);
    return 'refused';
  }
  console.log(`[ConfigManager] Config synchronized with schema (${addedCount} added, ${preservedCount} preserved, ${orphanedKeys.length} removed)`);
  return 'written';
}

const ownKey = (o: object, key: string): boolean => Object.prototype.hasOwnProperty.call(o, key);

/** The populate's update: each schema key the stored value lacks, with its default; every other key kept. */
function addSchemaKeys(current: unknown): Record<string, any> {
  if (!current || typeof current !== 'object' || Array.isArray(current)) throw new TypeError('config.json does not hold a JSON object');
  const next: Record<string, any> = { ...(current as Record<string, any>) };
  for (const [property, defaultValue] of Object.entries(MAIN_CONFIG_SCHEMA)) {
    if (!ownKey(next, property)) next[property] = structuredClone(defaultValue);
  }
  return next;
}

/** NB6 decision 34: on a Postgres bot the populate is an update of the root config's row that only adds keys. */
function populateShared(existingConfig: Record<string, any>): 'written' | 'unchanged' | 'refused' {
  const schemaKeys = Object.keys(MAIN_CONFIG_SCHEMA);
  const added = schemaKeys.filter(key => !ownKey(existingConfig, key)).length;
  const unknown = Object.keys(existingConfig).filter(key => !ownKey(MAIN_CONFIG_SCHEMA, key));
  const kept = unknown.length > 0 ? `; kept ${unknown.length} keys this version does not know: ${unknown.join(', ')}` : '';
  const line = `[ConfigManager] Config synchronized with schema (${added} added, ${schemaKeys.length - added} preserved${kept})`;
  if (added === 0) {
    console.log(line);
    return 'unchanged';
  }
  const synced = updateRawTracked(rootConfigPath, {}, addSchemaKeys);
  if (!synced.accepted) {
    console.error(`[ConfigManager] config.json was not synchronized with the schema (${synced.reason ?? synced.cause}); it was left as it was`);
    return 'refused';
  }
  console.log(line);
  return 'written';
}

/**
 * Reads a JSON config file through the facade (read-your-writes against the queue).
 */
function readConfigFile<T>(filePath: string, defaultValue: T): T {
  const configRaw = readRaw(filePath);
  if (configRaw === null) {
    return defaultValue;
  }
  try {
    return JSON.parse(configRaw || JSON.stringify(defaultValue));
  } catch (e) {
    console.error(`[ConfigManager] Error reading/parsing ${path.basename(filePath)}:`, e);
    return defaultValue;
  }
}

/**
 * Retrieves a property from the ROOT config file (config.json).
 * Priority order:
 * 1. config.json (highest - user's explicit configuration)
 * 2. Environment variable (fallback - docker-compose defaults)
 * 3. Schema default (lowest - code defaults)
 * 'DEVS' is the env value alone: only the owner sets who is a dev (webui-rework S1 decision 11).
 *
 * It only reads: a missing config.json answers 2 or 3, and the file is created by the boot's populate or a save.
 */
export function getConfigProperty<T>(property: string): T {
  if (property === 'DEVS') return envDevs() as T;

  // Get default from schema
  const defaultValue = MAIN_CONFIG_SCHEMA[property] as T;

  // Priority 1: Check if property explicitly exists in config.json
  // Read raw file to check existence without affecting other systems
  let propertyExistsInFile = false;
  let fileValue: any;

  const rawContent = readRaw(rootConfigPath);
  if (rawContent !== null) {
    try {
      const parsedConfig = JSON.parse(rawContent || '{}');
      if (parsedConfig.hasOwnProperty(property)) {
        propertyExistsInFile = true;
        fileValue = parsedConfig[property];
      }
    } catch (e) {
      console.error(`[ConfigManager] Error reading ${path.basename(rootConfigPath)}:`, e);
    }
  }

  if (propertyExistsInFile) {
    return fileValue;
  }

  // Priority 2: Check environment variable (for OPTIONAL env vars)
  const envValue = usableEnv(property);
  if (envValue !== null) {
    // Try to parse as JSON, fallback to string
    try {
      return JSON.parse(envValue) as T;
    } catch {
      return envValue as T;
    }
  }

  // Priority 3: Use schema default (fallback only - config should already be populated)
  // If property is missing, user manually deleted it or config not yet populated
  return defaultValue;
}

/** An env value that is set and is not one of docker-compose.yml's OPTIONAL or REPLACE placeholders; else null. */
function usableEnv(name: string): string | null {
  const value = process.env[name];
  if (value === undefined || value === '' || value.startsWith('OPTIONAL') || value.startsWith('REPLACE')) return null;
  return value;
}

/** The dev list: env DEVS split on commas, each id trimmed; [] when it is unset. */
function envDevs(): string[] {
  const value = usableEnv('DEVS');
  return value === null ? [] : value.split(',').map(id => id.trim()).filter(id => id !== '');
}

/**
 * Retrieves a property with guild-specific override support.
 *
 * Config hierarchy:
 * 1. Schema defaults from MAIN_CONFIG_SCHEMA
 * 2. Base config from /data/config.json (global overrides)
 * 3. Guild-specific override from /data/{guildId}/_guildConfig/config.json (guild overrides)
 *
 * Guild configs only contain OVERRIDES - properties not defined in guild config
 * will fall back to base config. This allows updating base config without touching
 * individual guild configs.
 *
 * @param property Property name to retrieve
 * @param guildId Guild ID for guild-specific config (optional)
 * @returns Property value (guild override > base config > schema default)
 */
export function getConfigPropertyForGuild<T>(property: string, guildId: string | null | undefined): T {
  // Get base config value (already includes schema default)
  const baseValue = getConfigProperty<T>(property);

  // If no guild ID provided, return base value
  if (!guildId) {
    return baseValue;
  }

  // Check for guild-specific override in the guild namespace
  const guildConfig = loadData<Record<string, any>>('config.json', { guildId, category: '_guildConfig' }, {});

  // If guild config has this property, use it; otherwise use base
  if (guildConfig.hasOwnProperty(property)) {
    return guildConfig[property];
  }

  return baseValue;
}



/**
 * Load entire guild-specific config file
 * Guild configs are stored in /data/{guildId}/_guildConfig/config.json
 * Module configs are stored in /data/{guildId}/{moduleName}/{filename}
 * These contain ONLY overrides - not a full config
 *
 * Note: Defaults come from schemas, not parameters
 */
export function loadGuildConfig(filename: string, guildId: string): any {
  // Guild-specific config now lives inside the guild namespace.
  if (filename === 'config.json') {
    return loadData('config.json', { guildId, category: '_guildConfig' }, {});
  }

  // For module config files, use metadata to get correct path
  const metadata = getConfigFileMetadata(filename);
  if (metadata && metadata.moduleName) {
    return loadData(filename, { guildId, category: metadata.moduleName }, {});
  }

  console.warn(`[ConfigManager] loadGuildConfig called with undiscovered filename "${filename}"`);
  return {};
}

/**
 * Save entire guild-specific config file: 'frozen', 'refused' or 'no-schema'
 * when the write did not land.
 * Guild configs are stored in /data/{guildId}/_guildConfig/config.json
 * Module configs are stored in /data/{guildId}/{moduleName}/{filename}
 */
export function saveGuildConfig(filename: string, guildId: string, data: any): 'saved' | 'frozen' | 'refused' | 'no-schema' {
  const outcome = saveGuildConfigTracked(filename, guildId, data).outcome;
  return outcome === 'undiscovered' ? 'refused' : outcome;
}

/** saveGuildConfig with the facade's answer for a write it makes, and the name it does not write. */
export function saveGuildConfigTracked(filename: string, guildId: string, data: any): SaveTracked | { outcome: 'no-schema' } | { outcome: 'undiscovered' } {
  // Guild-specific config now lives inside the guild namespace.
  if (filename === 'config.json') {
    return saveDataTracked('config.json', { guildId, category: '_guildConfig' }, data);
  }

  // For module config files, use metadata to get correct path
  const metadata = getConfigFileMetadata(filename);
  if (!metadata || !metadata.schema) {
    console.error(`[ConfigManager] saveGuildConfig called for "${filename}", which has no config schema; skipping`);
    return { outcome: 'no-schema' };
  }
  if (!metadata.moduleName) {
    console.error(`[ConfigManager] saveGuildConfig called with undiscovered filename "${filename}"; skipping`);
    return { outcome: 'undiscovered' };
  }

  return saveDataTracked(filename, { guildId, category: metadata.moduleName }, data);
}

/**
 * Load global config file (main config.json or discovered module data files)
 * Returns ONLY overrides from file, not schema defaults
 * Returns {} if file doesn't exist (no overrides)
 *
 * Note: Defaults come from schemas, not parameters
 */
export function loadGlobalConfig(filename: string): any {
  if (filename === 'config.json') {
    return readConfigFile(rootConfigPath, {});
  }

  // For discovered module data files
  const metadata = getConfigFileMetadata(filename);
  if (metadata && metadata.moduleName) {
    return loadData(filename, { scope: 'global', category: metadata.moduleName }, {});
  }

  console.warn(`[ConfigManager] loadGlobalConfig called with undiscovered filename "${filename}"`);
  return {};
}

/** A global config write the data layer refused, with its cause and reason. */
export class ConfigWriteRefused extends Error {
  constructor(readonly refusal: { cause: string; reason?: string }) {
    super(refusal.cause === 'storage-failing'
      ? 'the config was not saved because disk writes are failing'
      : refusal.reason ? `the config was not saved: ${refusal.reason}` : 'the config was not saved');
  }
}

function writeConfigText(absPath: string, data: any, baseSha: string | undefined): void {
  const written = writeRawAtomicTracked(absPath, JSON.stringify(data, null, 2), baseSha === undefined ? {} : { baseSha });
  if (!written.accepted) throw new ConfigWriteRefused(written);
}

/**
 * Save global config file (main config.json or discovered module data files); throws ConfigWriteRefused when the
 * write was refused. baseSha: the sha of the body the editor showed (NB6 decision 50), on a Postgres bot.
 */
export function saveGlobalConfig(filename: string, data: any, options: { baseSha?: string } = {}): void {
  const { baseSha } = options;
  if (filename === 'config.json') {
    // Root config lives outside the guild/global namespaces.
    writeConfigText(rootConfigPath, data, baseSha);
    console.log(`[ConfigManager] Saved global config: ${rootConfigPath}`);
    return;
  }

  // For discovered module data files
  const metadata = getConfigFileMetadata(filename);
  if (metadata && metadata.moduleName) {
    const saved = saveDataTracked(filename, { scope: 'global', category: metadata.moduleName, ...(baseSha === undefined ? {} : { baseSha }) }, data);
    if (saved.outcome === 'refused') throw new ConfigWriteRefused(saved);
    if (saved.outcome !== 'saved') throw new ConfigWriteRefused({ cause: saved.outcome });
    console.log(`[ConfigManager] Saved config: ${dataPath('global', metadata.moduleName, filename)}`);
    return;
  }
  if (metadata && metadata.path) {
    writeConfigText(metadata.path, data, baseSha);
    console.log(`[ConfigManager] Saved config: ${metadata.path}`);
    return;
  }

  console.error(`[ConfigManager] saveGlobalConfig called with undiscovered filename "${filename}"; skipping`);
}

/**
 * Represents a single config value with metadata about its source
 */
export interface MergedConfigValue {
  /** The actual value */
  value: any;

  /** Whether this value is explicitly set in a config file */
  isSet: boolean;

  /** Source of this value */
  source: 'file' | 'global' | 'default';

  /** Description from schema (if available) */
  description?: string;

  /** Type from schema (if available) */
  type?: string;
}

/**
 * Merged configuration with all possible keys and their sources
 */
export interface MergedConfig {
  /** Map of property name to config value with metadata */
  properties: Record<string, MergedConfigValue>;

  /** Config file metadata */
  metadata: {
    id: string;
    name: string;
    description: string;
    hasSchema: boolean;
  };
}

/**
 * Build default values from a config schema
 */
function buildDefaultsFromSchema(schema: ModuleConfigSchema): Record<string, any> {
  const defaults: Record<string, any> = {};

  for (const [key, field] of Object.entries(schema.properties)) {
    defaults[key] = field.default;
  }

  return defaults;
}

/**
 * Get merged configuration showing all possible keys with their values and sources
 *
 * For global configs:
 * - Shows all schema properties (if schema exists)
 * - Marks which values are set in file vs using defaults
 *
 * For guild configs:
 * - Shows all schema properties (if schema exists)
 * - Marks which values are set in guild file, global file, or using defaults
 *
 * @param fileId - Config file ID (e.g., 'config.json')
 * @param guildId - Optional guild ID for guild-specific configs
 * @returns Merged config with all properties and their sources
 */
export function getMergedConfig(fileId: string, guildId?: string | null): MergedConfig {
  const metadata = getConfigFileMetadata(fileId);
  if (guildId) {
    return mergeConfigValues(fileId, metadata, loadGuildConfig(fileId, guildId), loadGlobalConfig(fileId), true);
  }
  return mergeConfigValues(fileId, metadata, loadGlobalConfig(fileId), {}, false);
}

/**
 * The merge half of getMergedConfig, over bodies the caller read (the web UI
 * reads them from the process that serves them): savedValues are the target
 * file's own, globalValues the global file's (guild-scoped merges only).
 */
export function mergeConfigValues(
  fileId: string,
  metadata: ConfigFileMetadata | null,
  savedValues: Record<string, any>,
  globalValues: Record<string, any>,
  guildScoped: boolean
): MergedConfig {
  const result: MergedConfig = {
    properties: {},
    metadata: {
      id: fileId,
      name: metadata?.name || fileId,
      description: metadata?.description || '',
      hasSchema: !!metadata?.schema
    }
  };

  // 1. Build defaults from schema (if available)
  const schemaDefaults: Record<string, any> = {};
  const schemaFields: Record<string, ConfigFieldSchema> = {};

  if (metadata?.schema) {
    for (const [key, field] of Object.entries(metadata.schema.properties)) {
      schemaDefaults[key] = field.default;
      schemaFields[key] = field;
    }
  }

  // 2. Collect all unique keys from all sources
  const allKeys = new Set<string>();

  // Add keys from schema
  Object.keys(schemaDefaults).forEach(k => allKeys.add(k));

  // Add keys from saved values
  Object.keys(savedValues).forEach(k => allKeys.add(k));

  // Add keys from global values (for guild configs)
  if (guildScoped) {
    Object.keys(globalValues).forEach(k => allKeys.add(k));
  }

  // 3. Merge all values with source tracking
  for (const key of allKeys) {
    const hasInFile = savedValues.hasOwnProperty(key);
    const hasInGlobal = guildScoped && globalValues.hasOwnProperty(key);
    const hasInSchema = schemaDefaults.hasOwnProperty(key);

    let value: any;
    let source: 'file' | 'global' | 'default';
    let isSet: boolean;

    if (hasInFile) {
      // Value is explicitly set in file
      value = savedValues[key];
      source = 'file';
      isSet = true;
    } else if (hasInGlobal) {
      // Guild config: value is set in global but not in guild file
      value = globalValues[key];
      source = 'global';
      isSet = false; // Not set in THIS file
    } else if (hasInSchema) {
      // Value comes from schema default
      value = schemaDefaults[key];
      source = 'default';
      isSet = false;
    } else {
      // Value exists in saved file but not in schema (orphaned config)
      value = savedValues[key];
      source = 'file';
      isSet = true;
    }

    result.properties[key] = {
      value,
      isSet,
      source,
      description: schemaFields[key]?.description,
      type: schemaFields[key]?.type
    };
  }

  return result;
}


/** A short fingerprint of what an editor showed: the target file's own values, for a guild the global ones it inherits, and the schema defaults. */
export function configVersionOf(
  savedValues: Record<string, any>,
  globalValues: Record<string, any>,
  metadata: ConfigFileMetadata | null | undefined
): string {
  const defaults = Object.entries(metadata?.schema?.properties ?? {}).map(([key, field]) => [key, (field as any)?.default ?? null]);
  return createHash('sha256').update(JSON.stringify([savedValues, globalValues, defaults])).digest('hex').slice(0, 12);
}

/**
 * The guild overrides an editor's effective values mean: a key is stored when
 * it differs from what the guild inherits (the global value, then the schema
 * default), or when it is the guild's own stored value left as it was. An
 * untouched inherited key is never pinned.
 */
export function guildOverridesFrom(
  posted: Record<string, any>,
  savedValues: Record<string, any>,
  globalValues: Record<string, any>,
  metadata: ConfigFileMetadata | null | undefined
): Record<string, any> {
  const own = (o: Record<string, any>, k: string) => Object.prototype.hasOwnProperty.call(o, k);
  const overrides: Record<string, any> = {};
  for (const [key, value] of Object.entries(posted)) {
    const text = JSON.stringify(value);
    if (own(savedValues, key) && JSON.stringify(savedValues[key]) === text) {
      overrides[key] = value;
      continue;
    }
    const inherited = own(globalValues, key) ? globalValues[key] : metadata?.schema?.properties?.[key]?.default;
    if (text !== JSON.stringify(inherited)) overrides[key] = value;
  }
  return overrides;
}
