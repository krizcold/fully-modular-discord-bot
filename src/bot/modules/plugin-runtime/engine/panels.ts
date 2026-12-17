/**
 * Plugin panels without Discord: which page shows, what it says and where each button goes.
 * runtime/panels.ts turns a PageView into components with the shared panel helpers
 * (listUtils for list pages), and registers each panel with PanelManager.
 *
 * Panel state lives in the button ids, never in memory, so a restart keeps open panels working:
 *   b<page>_<button>_<record>_<listPage>   a page button
 *   x<page>_<record>_<listPage>            yes, remove the record
 *   o<page>_<record>_<listPage>            keep it (back to the record)
 *   list_...                               listUtils' own page, view and Open ids
 */
import { CollectionDef, PanelDef, PanelPageDef, PluginDef, StoredRecord } from './types';
import { renderTemplate, TemplateData, VarResolver } from './template';
import { matchRecords, recordData, sortRecords } from './executor';
import { LIMITS } from './limits';

/** Records per list page in each view; the same numbers listUtils uses. */
export const PANEL_LIST_PER_PAGE = { detailed: 5, compact: 15 } as const;

export type PanelView = keyof typeof PANEL_LIST_PER_PAGE;

export interface PanelState {
  page: number;
  listPage: number;
  view: PanelView;
  record?: number;
  confirmRemove?: boolean;
}

export interface PageItem {
  id: number;
  line: string;
  /** The line without markdown, for a dropdown. */
  label: string;
}

export interface PageButton {
  label: string;
  style: 'primary' | 'secondary' | 'success' | 'danger';
  id: string;
}

export interface PageView {
  title: string;
  text: string;
  list?: { items: PageItem[]; canOpen: boolean; empty: string };
  state: PanelState;
  buttons: PageButton[];
  notice?: string;
}

export type PanelStep =
  | { type: 'show'; state: PanelState; notice?: string }
  | { type: 'remove'; collection: string; record: number; state: PanelState };

export type RecordSource = (collection: string) => StoredRecord[] | Promise<StoredRecord[]>;

export function firstState(): PanelState {
  return { page: 0, listPage: 0, view: 'detailed' };
}

export function listPageIndex(panel: PanelDef): number {
  return panel.pages.findIndex(p => !!p.list);
}

/** Index of the page a list item opens, or -1. */
export function openPageIndex(panel: PanelDef): number {
  const list = panel.pages[listPageIndex(panel)]?.list;
  return list?.openPage ? panel.pages.findIndex(p => p.id === list.openPage) : -1;
}

function collectionOf(plugin: PluginDef, name: string): CollectionDef {
  const c = (plugin.collections ?? []).find(x => x.name === name);
  if (!c) throw new Error(`list "${name}" is not declared`);
  return c;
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

/** The records a list page shows, in order, with the filters filled in from `data`. */
export async function listRecordsFor(plugin: PluginDef, page: PanelPageDef, records: RecordSource, data: TemplateData, resolveVar?: VarResolver): Promise<StoredRecord[]> {
  const list = page.list;
  if (!list) return [];
  const c = collectionOf(plugin, list.collection);
  const rules = await Promise.all(list.match.map(async m => ({ field: m.field, op: m.op, value: await renderTemplate(m.value ?? '', data, resolveVar) })));
  return sortRecords(matchRecords(c, [...(await records(c.name))], rules), list.sort, list.sortBy);
}

function ids(state: PanelState, page: number): string {
  return `${page}_${state.record ?? 0}_${state.listPage}`;
}

export async function buildPageView(input: {
  plugin: PluginDef;
  panel: PanelDef;
  state: PanelState;
  records: RecordSource;
  base: TemplateData;
  resolveVar?: VarResolver;
}): Promise<PageView> {
  const { plugin, panel } = input;
  const state: PanelState = { ...input.state };
  if (!panel.pages[state.page]) state.page = 0;
  const page = panel.pages[state.page];
  const data: TemplateData = { ...input.base };
  let notice: string | undefined;

  const listIdx = listPageIndex(panel);
  const listPage = panel.pages[listIdx];
  const isDetail = state.page === openPageIndex(panel) && state.page !== listIdx;
  if (isDetail && listPage?.list) {
    const c = collectionOf(plugin, listPage.list.collection);
    const r = state.record ? (await input.records(c.name)).find(x => x.id === state.record) : undefined;
    if (r) Object.assign(data, recordData(c, r));
    else {
      for (const f of c.fields) data[`record.${f.name}`] = '';
      data['record.id'] = '';
      data['record.by'] = '';
      notice = state.record ? `Record #${state.record} is not in "${c.name}" any more.` : undefined;
      state.record = undefined;
      state.confirmRemove = false;
    }
  }

  let list: PageView['list'];
  if (page.list) {
    const c = collectionOf(plugin, page.list.collection);
    const found = await listRecordsFor(plugin, page, input.records, data, input.resolveVar);
    data['found.count'] = String(found.length);
    const items: PageItem[] = [];
    for (const [i, r] of found.slice(0, LIMITS.recordsMax).entries()) {
      const line = await renderTemplate(page.list.item, { ...data, ...recordData(c, r, i + 1) }, input.resolveVar);
      items.push({ id: r.id, line: line || `#${r.id}`, label: plainLabel(line) || `#${r.id}` });
    }
    list = { items, canOpen: openPageIndex(panel) >= 0, empty: `Nothing in "${c.name}" yet.` };
  }

  const title = await renderTemplate(page.title, data, input.resolveVar);
  const text = await renderTemplate(page.text, data, input.resolveVar);

  let buttons: PageButton[];
  if (state.confirmRemove && state.record) {
    notice = `Remove record #${state.record}? This cannot be undone.`;
    buttons = [
      { label: `Remove #${state.record}`, style: 'danger', id: `x${ids(state, state.page)}` },
      { label: 'Keep it', style: 'secondary', id: `o${ids(state, state.page)}` },
    ];
  } else {
    buttons = page.buttons
      .map((b, i) => ({ b, i }))
      .filter(({ b }) => b.action !== 'removeRecord' || (isDetail && !!state.record))
      .map(({ b, i }) => ({ label: b.label, style: b.style, id: `b${state.page}_${i}_${state.record ?? 0}_${state.listPage}` }));
    if (isDetail && !page.buttons.some(b => b.action === 'back')) {
      buttons.push({ label: 'Back', style: 'secondary', id: `b${state.page}_back_${state.record ?? 0}_${state.listPage}` });
    }
  }

  return { title, text, list, state, buttons, notice };
}

/** Where a press goes. `order` gives the record ids a list page shows, for Open buttons and the dropdown. */
export async function resolvePanelButton(panel: PanelDef, buttonId: string, state: PanelState, order: (listPage: PanelState) => Promise<number[]>): Promise<PanelStep | null> {
  const listIdx = listPageIndex(panel);
  const openIdx = openPageIndex(panel);
  const toList = (lp: number): PanelState => ({ page: listIdx >= 0 ? listIdx : 0, listPage: Math.max(0, lp), view: state.view });

  let m = /^list_(?:(d|c)_)?(prev|next|page)_(\d+)$/.exec(buttonId);
  if (m) {
    const view: PanelView = m[1] === 'c' ? 'compact' : 'detailed';
    const at = Number(m[3]);
    const listPage = m[2] === 'prev' ? at - 1 : m[2] === 'next' ? at + 1 : at;
    return { type: 'show', state: { page: listIdx, listPage: Math.max(0, listPage), view } };
  }
  m = /^list_(?:(d|c)_)?toggle_(detailed|compact)$/.exec(buttonId);
  if (m) return { type: 'show', state: { page: listIdx, listPage: 0, view: m[2] === 'compact' ? 'detailed' : 'compact' } };
  m = /^list_(?:(d|c)_)?edit_(\d+)$/.exec(buttonId);
  if (m) return openItem(Number(m[2]), m[1] === 'c' ? 'compact' : 'detailed');

  async function openItem(index: number, view: PanelView): Promise<PanelStep | null> {
    if (openIdx < 0) return null;
    const listState: PanelState = { page: listIdx, listPage: Math.floor(index / PANEL_LIST_PER_PAGE[view]), view };
    const id = (await order(listState))[index];
    if (id === undefined) return { type: 'show', state: listState, notice: 'That record is gone; here is the list again.' };
    return { type: 'show', state: { page: openIdx, listPage: listState.listPage, view, record: id } };
  }

  m = /^([xo])(\d+)_(\d+)_(\d+)$/.exec(buttonId);
  if (m) {
    const record = Number(m[3]);
    const lp = Number(m[4]);
    if (m[1] === 'o') return { type: 'show', state: { page: Number(m[2]), listPage: lp, view: state.view, record } };
    const list = panel.pages[listIdx]?.list;
    if (!list || !record) return null;
    return { type: 'remove', collection: list.collection, record, state: toList(lp) };
  }

  m = /^b(\d+)_(\d+|back)_(\d+)_(\d+)$/.exec(buttonId);
  if (!m) return null;
  const pageIdx = Number(m[1]);
  const record = Number(m[3]) || undefined;
  const lp = Number(m[4]);
  const page = panel.pages[pageIdx];
  if (!page) return { type: 'show', state: firstState() };
  const isDetail = pageIdx === openIdx && pageIdx !== listIdx;
  if (m[2] === 'back') return { type: 'show', state: isDetail ? toList(lp) : firstState() };
  const button = page.buttons[Number(m[2])];
  if (!button) return { type: 'show', state: { page: pageIdx, listPage: lp, view: state.view, record } };
  if (button.action === 'back') return { type: 'show', state: isDetail ? toList(lp) : firstState() };
  if (button.action === 'removeRecord') {
    if (!record) return { type: 'show', state: { page: pageIdx, listPage: lp, view: state.view } };
    return { type: 'show', state: { page: pageIdx, listPage: lp, view: state.view, record, confirmRemove: true } };
  }
  const target = panel.pages.findIndex(p => p.id === button.page);
  if (target < 0) return { type: 'show', state: firstState() };
  const keepRecord = target === openIdx && target !== listIdx ? record : undefined;
  return { type: 'show', state: { page: target, listPage: target === listIdx ? lp : 0, view: state.view, record: keepRecord } };
}

/** The open item picked from the compact view's dropdown. */
export function dropdownButtonId(value: string, view: PanelView = 'compact'): string | null {
  return /^\d+$/.test(value) ? `list_${view === 'compact' ? 'c' : 'd'}_edit_${value}` : null;
}
