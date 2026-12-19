/**
 * The one reader and writer of lengths of time people type ("1h30m", "1.5h", "90 minutes"), for every module.
 * Both work in milliseconds. Limits (a minimum, a maximum, whether 0 is allowed) belong to the caller.
 * A caller refuses 0 where a length must be positive, and caps a delay above 2^31-1 ms (about 24.8 days) or schedules it in steps, since setTimeout fires such a delay at once.
 */

export type DurationUnit = 'week' | 'day' | 'hour' | 'minute' | 'second';

const UNIT_MS: Record<DurationUnit, number> = {
  week: 604_800_000,
  day: 86_400_000,
  hour: 3_600_000,
  minute: 60_000,
  second: 1000,
};

const UNIT_WORDS: Record<DurationUnit, string[]> = {
  week: ['w', 'wk', 'wks', 'week', 'weeks'],
  day: ['d', 'day', 'days'],
  hour: ['h', 'hr', 'hrs', 'hour', 'hours'],
  minute: ['m', 'min', 'mins', 'minute', 'minutes'],
  second: ['s', 'sec', 'secs', 'second', 'seconds'],
};

const UNIT_OF = new Map<string, DurationUnit>(
  (Object.keys(UNIT_WORDS) as DurationUnit[]).flatMap(unit => UNIT_WORDS[unit].map(word => [word, unit] as const)),
);

const NUMBER = '\\d+(?:[.,]\\d{1,2}(?!\\d))?|\\.\\d{1,2}(?!\\d)';
const MONTH_LETTER = /(?<![A-Za-z])M(?![A-Za-z])/;
const PART = new RegExp(`(${NUMBER})\\s*([a-z]+)`, 'y');
const BETWEEN = /\s*(?:,\s*)?(?:and\s+)?/y;
const BARE = new RegExp(`^(?:${NUMBER})$`);
const CLOCK = /^(\d+):([0-5]?\d)(?::([0-5]?\d))?$/;

function total(ms: number): number | null {
  const rounded = Math.round(ms);
  return Number.isSafeInteger(rounded) ? rounded : null;
}

const amountOf = (text: string) => Number(text.replace(',', '.'));

export interface ParseDurationOptions {
  /** What a number without a unit counts as. Without this, such a text is not understood. */
  bareUnit?: DurationUnit;
  /** Reads 1:30:00 as hours, minutes and seconds, and 1:30 as minutes and seconds. */
  clock?: boolean;
}

/**
 * Milliseconds, or null when any part of the text is not understood: a text is never read in part.
 * Understood: 30s, 15m, 1h, 2d, 1w, words ("2 hours and 5 minutes"), decimals with a point or a comma (1.5h, 1,5h)
 * and several units in any order, each at most once. 0 is understood as 0.
 * A comma or a point counts as a decimal mark only before one or two digits, so "1,000s" and "1.000s" are refused.
 * A lone upper-case M is refused because it could mean months ("m" is minutes).
 */
export function parseDuration(text: string, options: ParseDurationOptions = {}): number | null {
  if (MONTH_LETTER.test(text)) return null;
  const typed = text.trim().toLowerCase();
  if (BARE.test(typed)) return options.bareUnit ? total(amountOf(typed) * UNIT_MS[options.bareUnit]) : null;

  const clock = options.clock ? CLOCK.exec(typed) : null;
  if (clock) {
    const [first, second, third] = [clock[1], clock[2], clock[3]].map(Number);
    return total(clock[3] === undefined ? first * UNIT_MS.minute + second * UNIT_MS.second : first * UNIT_MS.hour + second * UNIT_MS.minute + third * UNIT_MS.second);
  }

  const seen = new Set<DurationUnit>();
  let ms = 0;
  let at = 0;
  while (at < typed.length) {
    if (seen.size > 0) {
      BETWEEN.lastIndex = at;
      BETWEEN.exec(typed);
      at = BETWEEN.lastIndex;
    }
    PART.lastIndex = at;
    const part = PART.exec(typed);
    const unit = part ? UNIT_OF.get(part[2]) : undefined;
    if (!part || !unit || seen.has(unit)) return null;
    seen.add(unit);
    ms += amountOf(part[1]) * UNIT_MS[unit];
    at = PART.lastIndex;
  }
  return seen.size > 0 ? total(ms) : null;
}

const SHORT: Array<[DurationUnit, string]> = [
  ['day', 'd'],
  ['hour', 'h'],
  ['minute', 'm'],
  ['second', 's'],
];

/** "1d 2h 30m": every unit that is not zero, truncated to whole seconds, so parseDuration reads the same length back for whole seconds only. "0s" for less than a second. */
export function formatDuration(ms: number): string {
  let rest = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000) * 1000) : 0;
  const parts: string[] = [];
  for (const [unit, letter] of SHORT) {
    const amount = Math.floor(rest / UNIT_MS[unit]);
    if (amount > 0) parts.push(`${amount}${letter}`);
    rest -= amount * UNIT_MS[unit];
  }
  return parts.join(' ') || '0s';
}
