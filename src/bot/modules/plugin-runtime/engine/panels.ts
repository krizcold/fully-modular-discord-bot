/**
 * Plugin panels without Discord: the custom ids a panel's buttons, lists and forms use.
 * What a panel shows comes from the flows its Panel opened and Panel button pressed triggers
 * start (Show panel page, Show a list); runtime/panels.ts draws that with the shared panel helpers.
 *
 * Panel state lives in the custom ids, never in memory, so a restart keeps open panels working:
 *   panel_<key>_btn_b:<button>[:<value>]                 a page button, which starts its Panel button trigger
 *   panel_<key>_btn_l:<trigger>[:<value>]_btn_list_...   listUtils' page, view and Open buttons
 *   panel_<key>_dropdown_l:<trigger>[:<value>]           the compact view's Open dropdown
 *   panel_<key>_modal_f:<form>                           a form opened from the panel
 * <trigger> is the index of the trigger whose run drew the list, so a page turn can draw it again.
 */
import { CARRIED_VALUE } from './flows';

/** Records per list page in each view; the same numbers listUtils uses. */
export const PANEL_LIST_PER_PAGE = { detailed: 5, compact: 15, simple: 6 } as const;

export type PanelView = 'detailed' | 'compact';

/** Discord's custom id limit. */
export const CUSTOM_ID_MAX = 100;

/** The longest tail listUtils adds after a list's prefix: _btn_list_d_toggle_detailed. */
const LIST_TAIL_MAX = '_btn_list_d_toggle_detailed'.length;

/** Panel ids hold no underscore, so the panel system's `_btn_` split always finds the button. */
export function panelKey(pluginId: string, panelId: string): string {
  return `plg-${pluginId}-${panelId}`;
}

const carried = (value: string | undefined): string | undefined => (value && CARRIED_VALUE.test(value) ? value : undefined);

/** A page button's custom id; the value is left off when the id would pass Discord's limit. */
export function panelButtonCustomId(key: string, buttonId: string, value?: string): string {
  const base = `panel_${key}_btn_b:${buttonId}`;
  const v = carried(value);
  return v && base.length + 1 + v.length <= CUSTOM_ID_MAX ? `${base}:${v}` : base;
}

/** The panel id listUtils builds a list's ids from, so they come back as list presses. */
export function listPanelId(key: string, triggerIndex: number, value?: string): string {
  const base = `${key}_btn_l:${triggerIndex}`;
  const v = carried(value);
  return v && `panel_${base}:${v}`.length + LIST_TAIL_MAX <= CUSTOM_ID_MAX ? `${base}:${v}` : base;
}

export function listDropdownCustomId(key: string, triggerIndex: number, value?: string): string {
  const base = `panel_${key}_dropdown_l:${triggerIndex}`;
  const v = carried(value);
  return v && base.length + 1 + v.length <= CUSTOM_ID_MAX ? `${base}:${v}` : base;
}

export function formModalCustomId(key: string, formId: string): string {
  return `panel_${key}_modal_f:${formId}`;
}

/** Room left for a button id and its value behind panel_<key>_btn_b:, for the validator. */
export function panelButtonRoom(key: string): number {
  return CUSTOM_ID_MAX - `panel_${key}_btn_b:`.length;
}

export type PanelPress =
  | { kind: 'button'; buttonId: string; value?: string }
  | { kind: 'listPage'; trigger: number; value?: string; page: number; view?: PanelView }
  | { kind: 'listToggle'; trigger: number; value?: string; view: PanelView }
  | { kind: 'listOpen'; trigger: number; value?: string; index: number };

const LIST_PRESS = /^l:(\d+)(?::([A-Za-z0-9-]{1,25}))?_btn_list_(?:(d|c)_)?(prev|next|page|edit|toggle)_(\d+|detailed|compact)$/;

/** What a press on a plugin panel means; the id is what the panel system passes after `_btn_`. */
export function parsePanelPress(buttonId: string): PanelPress | null {
  let m = /^b:([a-z0-9-]{1,32})(?::([A-Za-z0-9-]{1,25}))?$/.exec(buttonId);
  if (m) return { kind: 'button', buttonId: m[1], value: m[2] };
  m = LIST_PRESS.exec(buttonId);
  if (!m) return null;
  const trigger = Number(m[1]);
  const value = m[2];
  const view: PanelView | undefined = m[3] === 'c' ? 'compact' : m[3] === 'd' ? 'detailed' : undefined;
  const action = m[4];
  if (action === 'toggle') {
    if (m[5] !== 'compact' && m[5] !== 'detailed') return null;
    return { kind: 'listToggle', trigger, value, view: m[5] === 'compact' ? 'detailed' : 'compact' };
  }
  const n = Number(m[5]);
  if (!Number.isInteger(n)) return null;
  if (action === 'edit') return { kind: 'listOpen', trigger, value, index: n };
  const page = action === 'prev' ? n - 1 : action === 'next' ? n + 1 : n;
  return { kind: 'listPage', trigger, value, page: Math.max(0, page), view };
}

export function parseListDropdown(dropdownId: string): { trigger: number; value?: string } | null {
  const m = /^l:(\d+)(?::([A-Za-z0-9-]{1,25}))?$/.exec(dropdownId);
  return m ? { trigger: Number(m[1]), value: m[2] } : null;
}

export function parseFormModal(modalId: string): string | null {
  const m = /^f:([a-z0-9-]{1,32})$/.exec(modalId);
  return m ? m[1] : null;
}

/** Markdown marks and mentions dropped, for a dropdown label. */
export function plainLabel(text: string): string {
  const kept: string[] = [];
  const bare = text.replace(/\\([*_~|`\\])/g, (_, c: string) => `\u0000${kept.push(c) - 1}\u0000`);
  return bare
    .replace(/\*\*|__|~~|\|\||[*`]/g, '')
    .replace(/\u0000(\d+)\u0000/g, (_, i: string) => kept[Number(i)])
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
}
