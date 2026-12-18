/**
 * Plugin settings through the bot's settings system: each plugin with settings gets a schema
 * built from what it declares, registered without a settingsSchema.json, and a settings panel
 * from the same factory every module uses. Values are stored per server like a module's.
 */
import { ChannelType } from 'discord.js';
import type { PanelOptions } from '@bot/types/panelTypes';
import type { SectionDefinition, SettingDefinition, SettingsSchema } from '@bot/types/settingsTypes';
import { registerSettingsSchema, unregisterSettingsSchema } from '@internal/utils/settings/settingsDiscovery';
import { loadModuleSettings } from '@internal/utils/settings/settingsStorage';
import { createSettingsPanel } from '@internal/utils/settings/settingsPanelFactory';
import { PluginDef, PluginSettingDef, SettingValues } from '../engine/types';
import { defaultFor, settingsModuleName } from '../engine/settings';
import { LIMITS } from '../engine/limits';
import { getPlugin } from './store';

export const SETTINGS_CATEGORY = 'Plugins';

const TEXT_CHANNELS = [ChannelType.GuildText, ChannelType.GuildAnnouncement];

function sectionId(index: number): string {
  return index === 0 ? 'general' : `group${index}`;
}

function definitionOf(def: PluginSettingDef, section: string, order: number): SettingDefinition {
  const base = { label: def.label, description: def.description, section, order };
  const fallback = defaultFor(def);
  switch (def.type) {
    case 'text':
      return { ...base, type: 'string', default: String(fallback), validation: { maxLength: LIMITS.settingTextMax } };
    case 'texts':
      return {
        ...base,
        type: 'string',
        multiline: true,
        default: String(fallback),
        description: [def.description, 'One per line; each time one is picked at random.'].filter(Boolean).join(' '),
        validation: { maxLength: LIMITS.settingTextMax },
      };
    case 'number':
      return { ...base, type: 'number', default: Number(fallback), validation: { min: def.min, max: def.max } };
    case 'toggle':
      return { ...base, type: 'boolean', default: fallback === true };
    case 'color':
      return { ...base, type: 'color', default: `0x${String(fallback).replace(/^(#|0x)/i, '').toUpperCase()}` };
    case 'choice':
      return { ...base, type: 'select', default: String(fallback), options: (def.options ?? []).map(o => ({ value: o.value, label: o.label })) };
    case 'role':
      return { ...base, type: 'role', default: fallback ? String(fallback) : null };
    case 'roles':
      return { ...base, type: 'multiRole', default: Array.isArray(fallback) ? fallback : [], validation: { maxItems: 25 } };
    case 'channel':
      return { ...base, type: 'channel', default: fallback ? String(fallback) : null, channelTypes: TEXT_CHANNELS };
    case 'channels':
      return { ...base, type: 'multiChannel', default: Array.isArray(fallback) ? fallback : [], channelTypes: TEXT_CHANNELS, validation: { maxItems: 25 } };
  }
}

/** The settings schema a plugin's settings make; one section per group, "General" first. */
export function schemaFor(plugin: PluginDef): SettingsSchema {
  const groups: string[] = [];
  for (const def of plugin.settings ?? []) {
    const g = def.group || 'General';
    if (!groups.includes(g)) groups.push(g);
  }
  const general = groups.indexOf('General');
  if (general > 0) groups.unshift(...groups.splice(general, 1));
  const sections: SectionDefinition[] = groups.map((name, i) => ({ id: sectionId(i), name, order: i }));
  const settings: Record<string, SettingDefinition> = {};
  (plugin.settings ?? []).forEach((def, i) => {
    settings[def.id] = definitionOf(def, sectionId(groups.indexOf(def.group || 'General')), i);
  });
  return {
    id: settingsModuleName(plugin.id),
    version: '1.0.0',
    name: plugin.name,
    description: plugin.description || `Settings of the ${plugin.name} plugin`,
    scope: 'guild',
    sections,
    settings,
  };
}

/** Registers the plugin's schema with the settings system and answers its settings panel. */
export function settingsPanelFor(plugin: PluginDef): { options: PanelOptions; signature: string } | null {
  if (!plugin.settings?.length) return null;
  const schema = schemaFor(plugin);
  const name = settingsModuleName(plugin.id);
  registerSettingsSchema(name, schema);
  const options = createSettingsPanel({
    moduleInfo: { name, displayName: plugin.name, category: SETTINGS_CATEGORY, path: '', schema },
    panelScope: 'guild',
  });
  return { options, signature: JSON.stringify(schema) };
}

export function settingsPanelId(pluginId: string): string {
  return `settings_${settingsModuleName(pluginId)}`;
}

/** Forgets the schema behind a settings panel key that is gone. */
export function dropSettingsSchema(panelId: string): void {
  if (panelId.startsWith('settings_plg-')) unregisterSettingsSchema(panelId.slice('settings_'.length));
}

/** One server's values for a plugin's settings; defaults where the server changed nothing. */
export function settingsFor(pluginId: string, guildId: string | null): SettingValues {
  const plugin = getPlugin(pluginId);
  if (!plugin?.settings?.length) return {};
  const name = settingsModuleName(plugin.id);
  registerSettingsSchema(name, schemaFor(plugin));
  try {
    return loadModuleSettings(name, guildId)?.values ?? {};
  } catch (error) {
    console.error(`[PluginRuntime] Reading settings of ${pluginId} failed:`, error);
    return {};
  }
}
