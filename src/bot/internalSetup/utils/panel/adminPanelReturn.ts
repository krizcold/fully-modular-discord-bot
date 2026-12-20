import { createHash } from 'node:crypto';

export const DISCORD_MAX_CUSTOM_ID = 100;
export const MAX_CATEGORY_PART = 40;

export type AdminPanelScope = 'guild' | 'system';

// With a category, page is the category's page and menuPage the main-menu page it was browsed from; without one, page is the main-menu page.
export interface PanelReturnTarget {
  category?: string;
  page: number;
  menuPage?: number;
}

const KEY_SHAPE = /^#[0-9a-f]{12}$/;

// The escaped form has no '_', '~' or '#', so '_' and '~' always end it and '#' marks a key.
const escapeCategory = (category: string) => encodeURIComponent(category).replace(/_/g, '%5F').replace(/~/g, '%7E');

export function categoryKey(category: string): string {
  return `#${createHash('sha256').update(category).digest('hex').slice(0, 12)}`;
}

export function encodeCategoryPart(category: string): string {
  const escaped = escapeCategory(category);
  return escaped.length <= MAX_CATEGORY_PART ? escaped : categoryKey(category);
}

export function decodeCategoryPart(part: string): string | null {
  if (part.startsWith('#')) return part;
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

export function resolveCategory(categories: string[], category: string): string | undefined {
  if (categories.includes(category)) return category;
  if (KEY_SHAPE.test(category)) return categories.find(c => categoryKey(c) === category);
  return undefined;
}

const TARGET = '\\d+(?:~[^_~]+(?:~\\d+)?)?';
const BACK_ID = new RegExp(`^admin_panel_(guild|system)_back(?:_(${TARGET}))?$`);
const TARGET_AND_TAIL = new RegExp(`^(${TARGET})_(.+)$`);

function targetForms(target: PanelReturnTarget): string[] {
  const menu = target.menuPage;
  const forms: string[] = [];
  if (target.category) {
    const cat = `~${encodeCategoryPart(target.category)}`;
    const m = menu !== undefined ? `~${menu}` : '';
    forms.push(`${target.page}${cat}${m}`, `0${cat}${m}`);
    if (m) forms.push(`0${cat}`);
    forms.push(`${menu ?? 0}`);
  } else {
    forms.push(`${target.page}`);
  }
  forms.push('0');
  return forms.filter((f, i) => forms.indexOf(f) === i);
}

function readTarget(text: string): PanelReturnTarget | null {
  const [page, part, menu] = text.split('~');
  const target: PanelReturnTarget = { page: parseInt(page, 10) };
  if (part !== undefined) {
    const category = decodeCategoryPart(part);
    if (category === null) return null;
    target.category = category;
    if (menu !== undefined) target.menuPage = parseInt(menu, 10);
  }
  return target;
}

function encodeTarget(prefix: string, suffix: string, target?: PanelReturnTarget): string | undefined {
  if (!target) return undefined;
  return targetForms(target).map(t => `${prefix}${t}${suffix}`).find(f => f.length <= DISCORD_MAX_CUSTOM_ID);
}

function decodeTarget(rest: string): { target: PanelReturnTarget; tail: string } | null {
  const m = rest.match(TARGET_AND_TAIL);
  if (!m) return null;
  const target = readTarget(m[1]);
  return target ? { tail: m[2], target } : null;
}

const loggedUnfit = new Set<string>();

export function buildOpenId(scope: AdminPanelScope, panelId: string, target: PanelReturnTarget): string | undefined {
  const plain = `admin_panel_${scope}_open_${panelId}`;
  const id = encodeTarget(`admin_panel_${scope}_go_`, `_${panelId}`, target)
    ?? (plain.length <= DISCORD_MAX_CUSTOM_ID ? plain : undefined);
  if (!id && !loggedUnfit.has(panelId)) {
    loggedUnfit.add(panelId);
    console.error(`[Panel] Left the Open button of panel '${panelId}' out of the list: its id has ${panelId.length} characters, too long for a button id`);
  }
  return id;
}

export function parseOpenId(scope: AdminPanelScope, customId: string): { panelId: string; target?: PanelReturnTarget } {
  const go = `admin_panel_${scope}_go_`;
  if (customId.startsWith(go)) {
    const d = decodeTarget(customId.slice(go.length));
    return d ? { panelId: d.tail, target: d.target } : { panelId: customId.slice(go.length) };
  }
  return { panelId: customId.slice(`admin_panel_${scope}_open_`.length) };
}

export type PanelAccessMethod = 'system_panel' | 'guild_panel' | 'direct_command' | 'web_ui';
const ACCESS_CODES: Record<PanelAccessMethod, string> = { system_panel: 's', guild_panel: 'g', direct_command: 'd', web_ui: 'w' };
const WARNING_ID = /^persistent_warning_([sgdw])(n_.+|\d.*)$/;

export function buildPersistentWarningId(panelId: string, accessMethod: PanelAccessMethod, target?: PanelReturnTarget): string {
  const prefix = `persistent_warning_${ACCESS_CODES[accessMethod]}`;
  return encodeTarget(prefix, `_${panelId}`, target) || `${prefix}n_${panelId}`;
}

export function parsePersistentWarningId(customId: string): { panelId: string; accessMethod: PanelAccessMethod; target?: PanelReturnTarget } | null {
  const m = customId.match(WARNING_ID);
  if (!m) return null;
  const accessMethod = (Object.keys(ACCESS_CODES) as PanelAccessMethod[]).find(k => ACCESS_CODES[k] === m[1])!;
  if (m[2].startsWith('n_')) return { panelId: m[2].slice(2), accessMethod };
  const d = decodeTarget(m[2]);
  return d ? { panelId: d.tail, accessMethod, target: d.target } : null;
}

export function buildBackId(scope: AdminPanelScope, target?: PanelReturnTarget): string {
  const plain = `admin_panel_${scope}_back`;
  return encodeTarget(`${plain}_`, '', target) ?? plain;
}

export function parseBackId(customId: string): { scope: AdminPanelScope; target?: PanelReturnTarget } | null {
  const m = customId.match(BACK_ID);
  if (!m) return null;
  const scope = m[1] as AdminPanelScope;
  if (m[2] === undefined) return { scope };
  const target = readTarget(m[2]);
  return target ? { scope, target } : { scope };
}

export function isBackId(customId: unknown): boolean {
  return typeof customId === 'string' && BACK_ID.test(customId);
}

// Within 100 characters for pages up to 999, since the category part has at most 40.
export function buildCategoryAction(category: string, page: number, menuPage: number): string {
  return `cat_${encodeCategoryPart(category)}_${page}_${menuPage}`;
}

export const buildCategoryId = (scope: AdminPanelScope, category: string, page: number, menuPage: number) =>
  `admin_panel_${scope}_${buildCategoryAction(category, page, menuPage)}`;

export interface CategoryAction { category: string; page: number; menuPage: number }

export function parseCategoryAction(action: string): CategoryAction | null {
  const m = action.match(/^cat_([^_]+)_(-?\d+)_(\d+)$/);
  if (!m) return null;
  const category = decodeCategoryPart(m[1]);
  if (category === null) return null;
  return { category, page: parseInt(m[2], 10), menuPage: parseInt(m[3], 10) };
}

export function parseCategoryId(scope: AdminPanelScope, customId: string): CategoryAction | null {
  const prefix = `admin_panel_${scope}_`;
  return customId.startsWith(prefix) ? parseCategoryAction(customId.slice(prefix.length)) : null;
}

export const buildMenuId = (scope: AdminPanelScope, menuPage: number) => `admin_panel_${scope}_menu_${menuPage}`;

export function parseTrailingPage(customId: string): number {
  const m = customId.match(/_(\d+)$/);
  return m ? parseInt(m[1], 10) : 0;
}

function scanForBack(components: any[]): PanelReturnTarget | undefined {
  for (const comp of components) {
    if (!comp || typeof comp !== 'object') continue;
    const customId = comp.customId || comp.custom_id;
    if (comp.type === 2 && typeof customId === 'string') {
      const parsed = parseBackId(customId);
      if (parsed?.target) return parsed.target;
    }
    for (const nested of [comp.components, comp.accessory ? [comp.accessory] : undefined]) {
      if (Array.isArray(nested) && nested.length > 0) {
        const found = scanForBack(nested);
        if (found) return found;
      }
    }
  }
  return undefined;
}

export function findReturnTargetInMessage(message: any): PanelReturnTarget | undefined {
  const components = message?.components;
  if (!Array.isArray(components) || components.length === 0) return undefined;
  return scanForBack(components.map((c: any) => (typeof c?.toJSON === 'function' ? c.toJSON() : c)));
}
