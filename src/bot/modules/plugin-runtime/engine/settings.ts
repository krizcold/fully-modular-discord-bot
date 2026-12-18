/**
 * Settings per server. A plugin declares what a server can change; the bot's settings panel
 * stores each server's values, and a run reads them as {setting.<id>} placeholders.
 *
 *   text      the text                    texts     one of its lines, picked at random
 *   number    the number                  toggle    yes or no
 *   color     #RRGGBB                     choice    the value of the picked choice
 *   role      a role mention              roles     role mentions, space separated
 *   channel   a channel mention           channels  channel mentions, space separated
 *
 * {setting.<id>.count} is how many roles or channels a list holds.
 */
import { PluginDef, PluginSettingDef, PluginSettingType, SettingValues } from './types';
import { TemplateData } from './template';

export const SETTING_TYPES: PluginSettingType[] = ['text', 'texts', 'number', 'toggle', 'color', 'choice', 'role', 'roles', 'channel', 'channels'];

/** Setting ids go into the settings panel's custom ids, which split on "_", so ids keep to dashes. */
export const SETTING_ID = /^[a-z0-9](?:[a-z0-9-]{0,14}[a-z0-9])?$/;

export const ROLE_SETTINGS: PluginSettingType[] = ['role', 'roles'];

const LIST_TYPES: PluginSettingType[] = ['roles', 'channels'];

export function defaultFor(def: PluginSettingDef): string | number | boolean | string[] {
  if (def.default !== undefined) return def.default;
  switch (def.type) {
    case 'number': return def.min !== undefined && def.min > 0 ? def.min : 0;
    case 'toggle': return false;
    case 'color': return '#5865F2';
    case 'choice': return def.options?.[0]?.value ?? '';
    case 'roles':
    case 'channels': return [];
    default: return '';
  }
}

/** The settings module name a plugin's values are stored under: short, so the panel's custom ids fit. */
export function settingsModuleName(pluginId: string): string {
  let h = 0x811c9dc5;
  for (const ch of pluginId) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `plg-${h.toString(36).padStart(7, '0').slice(0, 7)}`;
}

function ids(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  return typeof value === 'string' && value ? [value] : [];
}

function colorOf(value: unknown): string {
  const m = /^(?:0x|#)?([0-9a-f]{6})$/i.exec(String(value ?? ''));
  return m ? `#${m[1].toUpperCase()}` : '';
}

/** The {setting.*} placeholders for one server's values; a missing value falls back to the default. */
export function settingData(plugin: PluginDef, values: SettingValues, rand: () => number = Math.random): TemplateData {
  const out: TemplateData = {};
  for (const def of plugin.settings ?? []) {
    const raw = values[def.id] === undefined || values[def.id] === null ? defaultFor(def) : values[def.id];
    const key = `setting.${def.id}`;
    switch (def.type) {
      case 'texts': {
        const lines = String(raw ?? '').split('\n').map(x => x.trim()).filter(Boolean);
        out[key] = lines.length ? lines[Math.floor(rand() * lines.length)] : '';
        break;
      }
      case 'toggle':
        out[key] = raw === true || raw === 'true' ? 'yes' : 'no';
        break;
      case 'color':
        out[key] = colorOf(raw);
        break;
      case 'role':
      case 'roles':
        out[key] = ids(raw).map(id => `<@&${id}>`).join(' ');
        break;
      case 'channel':
      case 'channels':
        out[key] = ids(raw).map(id => `<#${id}>`).join(' ');
        break;
      default:
        out[key] = Array.isArray(raw) ? raw.join(' ') : String(raw ?? '');
    }
    if (LIST_TYPES.includes(def.type)) out[`${key}.count`] = String(ids(raw).length);
  }
  return out;
}

/** Ids in a rendered value: mentions or bare ids, separated by spaces or commas. */
export function idsIn(text: string): string[] {
  return text.replace(/<[@#]?[&!]?|>/g, ' ').split(/[\s,]+/).filter(Boolean);
}

/** The {setting.x} names a text uses. */
export function settingsUsed(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\{setting\.([a-z0-9-]{1,16})(?:\.count)?\}/g)) out.add(m[1]);
  return [...out];
}
