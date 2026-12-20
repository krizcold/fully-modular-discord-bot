export const DISCORD_MAX_CUSTOM_ID = 100;

export type AdminPanelScope = 'guild' | 'system';

export interface PanelReturnTarget {
  category?: string;
  page: number;
}

const BACK_ID = /^admin_panel_(guild|system)_back(?:_(\d+)(?:_(.+))?)?$/;

// The category is encoded with no '_' or '~', so the first '_' after the page always ends the return target.
const encodeCategory = (category: string) => encodeURIComponent(category).replace(/_/g, '%5F').replace(/~/g, '%7E');

function encodeTarget(prefix: string, suffix: string, target?: PanelReturnTarget): string | undefined {
  const forms: string[] = [];
  if (target) {
    const cat = target.category ? `~${encodeCategory(target.category)}` : '';
    forms.push(`${prefix}${target.page}${cat}_${suffix}`, `${prefix}0${cat}_${suffix}`);
  }
  forms.push(`${prefix}0_${suffix}`);
  return forms.find(f => f.length <= DISCORD_MAX_CUSTOM_ID);
}

function decodeTarget(rest: string): { target: PanelReturnTarget; tail: string } | null {
  const m = rest.match(/^(\d+)(?:~([^_~]+))?_(.+)$/);
  if (!m) return null;
  const page = parseInt(m[1], 10);
  return { tail: m[3], target: m[2] ? { category: decodeURIComponent(m[2]), page } : { page } };
}

const loggedUnfit = new Set<string>();

export function buildOpenId(scope: AdminPanelScope, panelId: string, target: PanelReturnTarget): string | undefined {
  const go = `admin_panel_${scope}_go_`;
  const cat = target.category ? `~${encodeCategory(target.category)}` : '';
  const forms = [`${go}${target.page}${cat}_${panelId}`];
  if (cat) forms.push(`${go}0${cat}_${panelId}`);
  forms.push(`admin_panel_${scope}_open_${panelId}`);
  const id = forms.find(f => f.length <= DISCORD_MAX_CUSTOM_ID);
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
  return (target && encodeTarget(prefix, panelId, target)) || `${prefix}n_${panelId}`;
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
  if (!target) return plain;
  const tail = target.category ? `_${encodeURIComponent(target.category)}` : '';
  const withPage = `${plain}_${target.page}${tail}`;
  if (withPage.length <= DISCORD_MAX_CUSTOM_ID) return withPage;
  const firstPage = `${plain}_0${tail}`;
  return firstPage.length <= DISCORD_MAX_CUSTOM_ID ? firstPage : plain;
}

export function parseBackId(customId: string): { scope: AdminPanelScope; target?: PanelReturnTarget } | null {
  const m = customId.match(BACK_ID);
  if (!m) return null;
  const scope = m[1] as AdminPanelScope;
  if (m[2] === undefined) return { scope };
  return { scope, target: { page: parseInt(m[2], 10), ...(m[3] ? { category: decodeURIComponent(m[3]) } : {}) } };
}

export function isBackId(customId: unknown): boolean {
  return typeof customId === 'string' && BACK_ID.test(customId);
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
