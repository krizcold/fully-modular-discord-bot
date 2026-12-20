/**
 * Times and lengths of time, as people type them and as Discord shows them.
 *
 * A time is kept as Unix seconds. In a message it is written as Discord's time
 * markup, <t:N:f>, which every reader sees in their own time zone, and which reads
 * back as the same time when a value holding it is used again.
 */
import { parseDuration } from '@internal/utils/duration';
import { TemplateData } from './template';

const MARKUP = /^<t:(-?\d{1,12})(?::[tTdDfFR])?>$/;
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

/**
 * Seconds in a length of time such as "90s", "1.5h", "1h 30m" or "2 hours and 5 minutes", read by the
 * bot's shared reader, so plugins understand the same texts every module does. A plain number counts
 * as minutes. Null when the text is not a length of time.
 */
export function readDuration(text: string): number | null {
  const t = (text ?? '').trim();
  if (t === '') return null;
  const ms = parseDuration(t, { bareUnit: 'minute' });
  return ms === null ? null : Math.round(ms / 1000);
}

const NAMES: Array<[number, string]> = [[86400, 'day'], [3600, 'hour'], [60, 'minute'], [1, 'second']];

/** "2 hours 5 minutes": the two largest parts of a length of time. */
export function formatDuration(seconds: number): string {
  let left = Math.max(0, Math.round(seconds));
  if (left === 0) return '0 seconds';
  const parts: string[] = [];
  for (const [size, name] of NAMES) {
    const n = Math.floor(left / size);
    if (n === 0) continue;
    left -= n * size;
    parts.push(`${n} ${name}${n === 1 ? '' : 's'}`);
    if (parts.length === 2) break;
  }
  return parts.join(' ');
}

/**
 * Unix seconds for a time: Discord's time markup, Unix seconds, "now", "in 2h", "2h ago",
 * or a date and time with a time zone ("2026-12-25T18:00-03:00"). Null when it is none of these.
 */
export function readTime(text: string, nowSeconds: number): number | null {
  const t = (text ?? '').trim();
  if (t === '') return null;
  const markup = MARKUP.exec(t);
  if (markup) return Number(markup[1]);
  if (/^\d{9,11}$/.test(t)) return Number(t);
  if (/^\d{12,13}$/.test(t)) return Math.floor(Number(t) / 1000);
  const lower = t.toLowerCase();
  if (lower === 'now') return nowSeconds;
  const ahead = /^in\s+(.+)$/.exec(lower);
  if (ahead) {
    const d = readDuration(ahead[1]);
    return d === null ? null : nowSeconds + d;
  }
  const back = /^(.+)\s+ago$/.exec(lower);
  if (back) {
    const d = readDuration(back[1]);
    return d === null ? null : nowSeconds - d;
  }
  if (ISO_WITH_ZONE.test(t)) {
    const ms = Date.parse(t.replace(' ', 'T'));
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
  }
  return null;
}

/** The ways a time can be shown, under one name: {name}, {name.relative}, {name.date}, {name.clock} and {name.unix}. */
export function timeData(name: string, seconds: number | null): TemplateData {
  if (seconds === null) return { [name]: '', [`${name}.relative`]: '', [`${name}.date`]: '', [`${name}.clock`]: '', [`${name}.unix`]: '' };
  const n = Math.floor(seconds);
  return {
    [name]: `<t:${n}:f>`,
    [`${name}.relative`]: `<t:${n}:R>`,
    [`${name}.date`]: `<t:${n}:D>`,
    [`${name}.clock`]: `<t:${n}:t>`,
    [`${name}.unix`]: String(n),
  };
}

export const TIME_OPS = ['later', 'earlier', 'read', 'between'] as const;
