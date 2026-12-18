/**
 * Reading a message block the same way whatever format it was saved in.
 * Older plugins hold one embed, one row of buttons and one menu; newer ones
 * hold embeds and rows, or the modern layout's parts.
 */
import { ButtonDef, EmbedDef, MenuDef, MessagePart, MessageParts, MessageRef, RowDef } from './types';
import { LIMITS } from './limits';

const LINK = /^<?https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\/(\d{17,20}|@me)\/(\d{17,20})\/(\d{17,20})>?$/;
const PAIR = /^(\d{17,20})[/-](\d{17,20})$/;
const ONE = /^\d{17,20}$/;

/**
 * Reads where a message is: a message link (Copy Message Link), "channel/message", or a
 * bare message id, which means a message in `hereChannel`. Answers null for anything else.
 */
export function readMessageRef(text: string, hereChannel: string): (MessageRef & { guildId?: string }) | null {
  const t = text.trim();
  let m = LINK.exec(t);
  if (m) return { channelId: m[2], messageId: m[3], ...(m[1] !== '@me' ? { guildId: m[1] } : {}) };
  m = PAIR.exec(t);
  if (m) return { channelId: m[1], messageId: m[2] };
  if (ONE.test(t) && ONE.test(hereChannel)) return { channelId: hereChannel, messageId: t };
  return null;
}

/** Whether a fixed text, with no {value} in it, can name a message. */
export function looksLikeMessageRef(text: string): boolean {
  const t = text.trim();
  return LINK.test(t) || PAIR.test(t) || ONE.test(t);
}

/** A message link for a message in a server. */
export function messageLink(guildId: string, ref: MessageRef): string {
  return `https://discord.com/channels/${guildId}/${ref.channelId}/${ref.messageId}`;
}

/** The values a kept message gives: its link, its id and its channel's id. */
export function sentData(name: string, guildId: string, ref: MessageRef | null): Record<string, string> {
  if (!ref) return { [name]: '', [`${name}.id`]: '', [`${name}.channel`]: '' };
  return { [name]: messageLink(guildId, ref), [`${name}.id`]: ref.messageId, [`${name}.channel`]: ref.channelId };
}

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
/** A row's buttons; buttons made from a saved list count as one, with its button trigger and value. */
export function rowButtons(r: RowDef): ButtonDef[] {
  if (r.listButtons) return [{ label: r.listButtons.label, style: r.listButtons.style, buttonId: r.listButtons.buttonId, value: r.listButtons.value || '{record.id}' }];
  return r.buttons ?? [];
}

export function messageButtons(m: MessageParts): ButtonDef[] {
  const out: ButtonDef[] = [];
  if (isModern(m)) {
    forEachPart(m, p => {
      if (p.type === 'row') out.push(...rowButtons(p));
      if (p.type === 'section' && p.button) out.push(p.button);
    });
  } else {
    for (const r of messageRows(m)) out.push(...rowButtons(r));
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
      case 'row': n += 1 + (p.menu ? 1 : p.listButtons ? Math.min(p.listButtons.limit ?? LIMITS.buttonsMax, LIMITS.buttonsMax) : (p.buttons?.length ?? 0)); break;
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
