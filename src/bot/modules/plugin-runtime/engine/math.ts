import { LIMITS } from './limits';
import { MathOp, TextSeparator } from './types';

export const MATH_OPS: MathOp[] = ['add', 'subtract', 'multiply', 'divide', 'remainder', 'power', 'min', 'max', 'random', 'round', 'floor', 'ceil', 'abs'];

/** Operations that use only the first number. */
export const ONE_NUMBER_OPS: MathOp[] = ['round', 'floor', 'ceil', 'abs'];

export const TEXT_SEPARATORS: Record<TextSeparator, string> = { line: '\n', space: ' ', comma: ', ', none: '' };

/** Reads "12", "-3.5" and "1,234" as numbers; anything else is not one. */
export function readNumber(text: string): number | null {
  const t = text.trim();
  if (t === '') return null;
  const plain = /^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(t) ? t.replace(/,/g, '') : t;
  if (!/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(plain)) return null;
  const n = Number(plain);
  return Number.isFinite(n) ? n : null;
}

/** Prints a result without float noise: 0.1 + 0.2 is 0.3. */
export function formatNumber(n: number, decimals?: number): string {
  if (decimals !== undefined) return n.toFixed(decimals);
  const fixed = Number(n.toFixed(LIMITS.mathDecimalsMax));
  return Object.is(fixed, -0) ? '0' : String(fixed);
}

export interface MathResult {
  value: string;
  /** Why the result is not what the numbers alone would give, for the run log. */
  note?: string;
}

export function calculate(op: MathOp, leftText: string, rightText: string, decimals?: number, rand: () => number = Math.random): MathResult {
  const notes: string[] = [];
  const num = (text: string, which: string): number => {
    const n = readNumber(text);
    if (n === null) {
      notes.push(text.trim() === '' ? `the ${which} number is empty, so 0 was used` : `"${text.slice(0, 40)}" is not a number, so 0 was used`);
      return 0;
    }
    return n;
  };
  const a = num(leftText, 'first');
  const b = ONE_NUMBER_OPS.includes(op) ? 0 : num(rightText, 'second');
  let r: number;
  switch (op) {
    case 'add': r = a + b; break;
    case 'subtract': r = a - b; break;
    case 'multiply': r = a * b; break;
    case 'divide':
      if (b === 0) return { value: '', note: 'cannot divide by 0, so the result is empty' };
      r = a / b;
      break;
    case 'remainder':
      if (b === 0) return { value: '', note: 'cannot divide by 0, so the result is empty' };
      r = a % b;
      break;
    case 'power': r = a ** b; break;
    case 'min': r = Math.min(a, b); break;
    case 'max': r = Math.max(a, b); break;
    case 'random': {
      const lo = Math.ceil(Math.min(a, b));
      const hi = Math.floor(Math.max(a, b));
      if (hi < lo) return { value: '', note: `no whole number lies between ${formatNumber(a)} and ${formatNumber(b)}, so the result is empty` };
      r = lo + Math.floor(rand() * (hi - lo + 1));
      break;
    }
    case 'round': {
      const f = 10 ** (decimals ?? 0);
      r = Math.round(a * f) / f;
      break;
    }
    case 'floor': r = Math.floor(a); break;
    case 'ceil': r = Math.ceil(a); break;
    case 'abs': r = Math.abs(a); break;
    default: r = a;
  }
  if (!Number.isFinite(r)) return { value: '', note: 'the result is too large, so it is empty' };
  return { value: formatNumber(r, decimals), note: notes.length ? notes.join('; ') : undefined };
}

/** Adds a piece to a text, with the separator only between pieces. */
export function joinText(current: string, piece: string, separator: TextSeparator): string {
  const joined = current && piece ? current + TEXT_SEPARATORS[separator] + piece : current + piece;
  return joined.slice(0, LIMITS.builtTextMax);
}
