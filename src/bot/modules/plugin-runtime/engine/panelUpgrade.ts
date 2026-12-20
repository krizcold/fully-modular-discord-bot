/**
 * Panels saved in the round 5 format (pages with fixed buttons) become triggers and flows,
 * the way panels are built now: each page is a flow that shows it, Panel opened starts the
 * first page, and a Panel button pressed trigger per page lets buttons move between them.
 * The validator runs this before it reads flows and triggers, so old plugins keep working.
 */
import { ButtonDef, PanelDef, PanelPageDef } from './types';

export interface PanelUpgrade {
  flows: Array<Record<string, unknown>>;
  triggers: Array<Record<string, unknown>>;
}

const RECORD = '{button.value}';

function pageButton(label: string, style: ButtonDef['style'], buttonId: string, value?: string): ButtonDef {
  return value ? { label, style, buttonId, value } : { label, style, buttonId };
}

function pageMessage(title: string, text: string, buttons: ButtonDef[]): Record<string, unknown> {
  const body = [title.trim() ? `## ${title.trim()}` : '', text.trim()].filter(Boolean).join('\n');
  const parts: Array<Record<string, unknown>> = [];
  if (body) parts.push({ type: 'text', content: body });
  if (buttons.length) parts.push({ type: 'row', buttons });
  return { type: 'showPage', layout: 'modern', parts: [{ type: 'container', parts }] };
}

export function upgradeLegacyPanel(panel: PanelDef): PanelUpgrade {
  const pages = panel.pages ?? [];
  const out: PanelUpgrade = { flows: [], triggers: [] };
  if (!pages.length) return out;
  const at = (suffix: string) => `p-${panel.id}-${suffix}`;
  const listPage = pages.find(p => p.list);
  const list = listPage?.list;
  const detail = list?.openPage && list.openPage !== listPage!.id ? pages.find(p => p.id === list.openPage) : undefined;
  const go = (id: string) => `go-${id}`;

  const buttonsOf = (page: PanelPageDef): ButtonDef[] => {
    const isDetail = page === detail;
    const out: ButtonDef[] = [];
    for (const b of page.buttons) {
      if (b.action === 'removeRecord') {
        if (isDetail) out.push(pageButton(b.label, b.style, 'rm-ask', RECORD));
        continue;
      }
      const target = b.action === 'back' ? (isDetail && listPage ? listPage.id : pages[0].id) : b.page;
      if (!target) continue;
      out.push(pageButton(b.label, b.style, go(target), target === detail?.id && isDetail ? RECORD : undefined));
    }
    if (isDetail && listPage && !page.buttons.some(b => b.action === 'back')) out.push(pageButton('Back', 'secondary', go(listPage.id)));
    return out.slice(0, 5);
  };

  const listBlock = list
    ? {
      type: 'showList',
      collection: list.collection,
      match: list.match,
      sort: list.sort,
      ...(list.sortBy ? { sortBy: list.sortBy } : {}),
      item: list.item,
      view: detail ? 'both' : 'detailed',
      ...(detail ? { openButton: go(detail.id), openLabel: 'Open' } : {}),
    }
    : undefined;

  const actionsOf = (page: PanelPageDef): Array<Record<string, unknown>> => {
    const show = pageMessage(page.title, page.text, buttonsOf(page));
    if (page === detail && list) {
      return [{
        type: 'findRecords',
        collection: list.collection,
        match: [{ field: 'id', op: 'equals', value: RECORD }],
        sort: 'newest',
        limit: 1,
        then: [show],
        else: [pageMessage('', `That record is not in "${list.collection}" any more.`, listPage ? [pageButton('Back', 'secondary', go(listPage.id))] : [])],
      }];
    }
    return page.list && listBlock ? [show, listBlock] : [show];
  };

  for (const page of pages) {
    out.flows.push({ id: at(page.id), name: `${panel.name}: ${page.title || page.id}`, inputs: [], actions: actionsOf(page) });
    out.triggers.push({ id: at(page.id), type: 'panelButton', panelId: panel.id, buttonId: go(page.id), flow: at(page.id) });
  }
  out.triggers.push({ id: at('open'), type: 'panelOpened', panelId: panel.id, flow: at(pages[0].id) });

  if (detail && list && detail.buttons.some(b => b.action === 'removeRecord')) {
    out.flows.push({
      id: at('rm-ask'),
      name: `${panel.name}: remove a record`,
      inputs: [],
      actions: [pageMessage('', `Remove record #${RECORD}? This cannot be undone.`, [
        pageButton(`Remove #${RECORD}`, 'danger', 'rm-yes', RECORD),
        pageButton('Keep it', 'secondary', go(detail.id), RECORD),
      ])],
    });
    out.flows.push({
      id: at('rm-yes'),
      name: `${panel.name}: record removed`,
      inputs: [],
      actions: [
        {
          type: 'findRecords',
          collection: list.collection,
          match: [{ field: 'id', op: 'equals', value: RECORD }],
          sort: 'newest',
          limit: 1,
          then: [
            { type: 'removeRecord', collection: list.collection, recordId: '{record.id}' },
            { type: 'notify', kind: 'success', text: 'Removed record #{record.id}.' },
          ],
          else: [{ type: 'notify', kind: 'warning', text: `That record is not in "${list.collection}" any more, so nothing was removed.` }],
        },
        ...(listPage ? actionsOf(listPage) : []),
      ],
    });
    out.triggers.push({ id: at('rm-ask'), type: 'panelButton', panelId: panel.id, buttonId: 'rm-ask', flow: at('rm-ask') });
    out.triggers.push({ id: at('rm-yes'), type: 'panelButton', panelId: panel.id, buttonId: 'rm-yes', flow: at('rm-yes') });
  }
  return out;
}
