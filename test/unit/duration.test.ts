import { describe, expect, it } from 'vitest';
import { formatDuration, parseDuration } from '../../src/bot/internalSetup/utils/duration';

const S = 1000;
const M = 60 * S;
const H = 60 * M;
const D = 24 * H;

describe('parseDuration', () => {
  it.each([
    ['30s', 30 * S],
    ['15m', 15 * M],
    ['1h', H],
    ['2d', 2 * D],
    ['1w', 7 * D],
    ['1.5h', 90 * M],
    ['1,5h', 90 * M],
    ['.5d', 12 * H],
    ['0.5 hours', 30 * M],
    ['1h30m', 90 * M],
    ['1h 30m', 90 * M],
    ['30m 1h', 90 * M],
    ['1d, 2h', 26 * H],
    ['1d,2h', 26 * H],
    ['2 hours and 5 minutes', 125 * M],
    ['1 day, 2 hours, and 5 mins', 26 * H + 5 * M],
    ['  90 MIN  ', 90 * M],
    ['1.5m', 90 * S],
    ['1,25m', 75 * S],
    ['1m', M],
    ['0m', 0],
    ['0.25h', 15 * M],
    ['.5h', 30 * M],
  ])('reads %s', (text, ms) => {
    expect(parseDuration(text)).toBe(ms);
  });

  it.each(['', '   ', 'soon', '5', '1.5', '-1h', '1h -5m', '1..5h', '1.2.3h', '1h30', '1h foo', 'foo 1h', '1h1h', '1h 2 hours', '3 months', '1 hourly', '1:30', '1h,', '1h and', ',1h', '1,000s', '1.000s', '1.500m', '0.125h', '1M', '3M 2d', 'and 1h', '9'.repeat(400) + 'd'])(
    'does not read %j, not even in part',
    text => {
      expect(parseDuration(text)).toBeNull();
    },
  );

  it('reads a number without a unit only in the unit the caller names', () => {
    expect(parseDuration('90', { bareUnit: 'second' })).toBe(90 * S);
    expect(parseDuration('1.5', { bareUnit: 'hour' })).toBe(90 * M);
    expect(parseDuration('0', { bareUnit: 'minute' })).toBe(0);
    expect(parseDuration('2h', { bareUnit: 'minute' })).toBe(2 * H);
    expect(parseDuration('10,000', { bareUnit: 'second' })).toBeNull();
  });

  it('reads a clock only when the caller asks for it', () => {
    expect(parseDuration('1:30:00', { clock: true })).toBe(90 * M);
    expect(parseDuration('1:30', { clock: true })).toBe(90 * S);
    expect(parseDuration('1:75', { clock: true })).toBeNull();
    expect(parseDuration('1:2:3:4', { clock: true })).toBeNull();
  });
});

describe('formatDuration', () => {
  it.each([
    [0, '0s'],
    [999, '0s'],
    [1500, '1s'],
    [-5, '0s'],
    [NaN, '0s'],
    [90 * M, '1h 30m'],
    [36 * H, '1d 12h'],
    [7 * D, '7d'],
    [D + 2 * H + 3 * M + 4 * S, '1d 2h 3m 4s'],
  ])('writes %d', (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });

  it('is read back as the same length', () => {
    for (const ms of [S, 59 * S, M + S, 25 * H, 9 * D + 23 * H + 59 * M + 59 * S]) expect(parseDuration(formatDuration(ms))).toBe(ms);
  });
});
