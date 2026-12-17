/**
 * Reading a message block the same way whatever format it was saved in.
 * Older plugins hold one embed, one row of buttons and one menu; newer ones
 * hold embeds and rows, or the modern layout's parts.
 */
import { ButtonDef, EmbedDef, MenuDef, MessagePart, MessageParts, RowDef } from './types';

export function isModern(m: MessageParts): boolean {
  return m.layout === 'modern';
}

export function messageEmbeds(m: MessageParts): EmbedDef[] {
  if (Array.isArray(m.embeds)) return m.embeds;
  return m.embed ? [m.embed] : [];
}

export function messageRows(m: MessageParts): RowDef[] {
  if (Array.isArray(m.rows)) return m.rows;
  const rows: RowDef[] = [];
  if (m.buttons?.length) rows.push({ buttons: m.buttons });
  if (m.menu) rows.push({ menu: m.menu });
  return rows;
}

function eachPart(parts: MessagePart[], fn: (part: MessagePart) => void): void {
  for (const p of parts) {
    fn(p);
    if (p.type === 'container') eachPart(p.parts ?? [], fn);
  }
}

export function forEachPart(m: MessageParts, fn: (part: MessagePart) => void): void {
  eachPart(m.parts ?? [], fn);
}

/** Every button the message shows, in either layout. */
export function messageButtons(m: MessageParts): ButtonDef[] {
  const out: ButtonDef[] = [];
  if (isModern(m)) {
    forEachPart(m, p => {
      if (p.type === 'row') out.push(...(p.buttons ?? []));
      if (p.type === 'section' && p.button) out.push(p.button);
    });
  } else {
    for (const r of messageRows(m)) out.push(...(r.buttons ?? []));
  }
  return out;
}

export function messageMenus(m: MessageParts): MenuDef[] {
  const out: MenuDef[] = [];
  if (isModern(m)) forEachPart(m, p => { if (p.type === 'row' && p.menu) out.push(p.menu); });
  else for (const r of messageRows(m)) if (r.menu) out.push(r.menu);
  return out;
}

/** Components Discord counts for the modern layout, nested ones included. */
export function countComponents(parts: MessagePart[]): number {
  let n = 0;
  for (const p of parts) {
    switch (p.type) {
      case 'section': n += 2 + (p.button || p.thumbnailUrl ? 1 : 0); break;
      case 'row': n += 1 + (p.menu ? 1 : (p.buttons?.length ?? 0)); break;
      case 'container': n += 1 + countComponents(p.parts ?? []); break;
      default: n += 1;
    }
  }
  return n;
}

/** Characters of text the modern layout shows, which Discord caps across the message. */
export function partsText(parts: MessagePart[]): number {
  let n = 0;
  for (const p of parts) {
    if (p.type === 'text' || p.type === 'section') n += p.content.length;
    if (p.type === 'container') n += partsText(p.parts ?? []);
  }
  return n;
}

/** Characters Discord counts toward its limit across all embeds of a message. */
export function embedChars(embeds: EmbedDef[]): number {
  let n = 0;
  for (const e of embeds) {
    n += (e.title ?? '').length + (e.description ?? '').length + (e.footer ?? '').length + (e.author ?? '').length;
    for (const f of e.fields ?? []) n += f.name.length + f.value.length;
  }
  return n;
}
