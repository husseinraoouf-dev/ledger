import { describe, expect, it } from '@effect/vitest';
import { Result } from 'effect';
import { divRoundHalfUp, format, InvalidAmount, parse, split } from '../src/money.ts';

describe('parse', () => {
  it('stores amounts as integer minor units per currency', () => {
    expect(Result.getOrThrow(parse('1200.00', 'AED'))).toBe(120_000);
    expect(Result.getOrThrow(parse('25', 'AED'))).toBe(2_500);
    expect(Result.getOrThrow(parse('-370.00', 'AED'))).toBe(-37_000);
    expect(Result.getOrThrow(parse('10.000', 'BHD'))).toBe(10_000);
    expect(Result.getOrThrow(parse('0.5', 'BHD'))).toBe(500);
  });

  it('refuses precision the currency cannot hold instead of rounding it', () => {
    for (const [text, currency] of [
      ['1.005', 'AED'],
      ['3.3334', 'BHD'],
      ['1,200.00', 'AED'],
      ['', 'AED'],
    ] as const) {
      // flip turns the failure into the success side, so getOrThrow yields the error.
      expect(Result.getOrThrow(Result.flip(parse(text, currency)))).toBeInstanceOf(InvalidAmount);
    }
  });
});

describe('format', () => {
  it('always prints the currency exponent', () => {
    expect(format(-37_000, 'AED')).toBe('-370.00');
    expect(format(5, 'AED')).toBe('0.05');
    expect(format(0, 'AED')).toBe('0.00');
    expect(format(10_008, 'BHD')).toBe('10.008');
    expect(format(-4, 'BHD')).toBe('-0.004');
  });
});

describe('divRoundHalfUp', () => {
  it('daily interest at 4/10000 on the balances in the event stream', () => {
    expect(divRoundHalfUp(25_000 * 4, 10_000)).toBe(10); // 250.00 -> 0.10
    expect(divRoundHalfUp(65_000 * 4, 10_000)).toBe(26); // 650.00 -> 0.26
    expect(divRoundHalfUp(46_500 * 4, 10_000)).toBe(19); // 465.00 -> 0.186 -> 0.19
    expect(divRoundHalfUp(500 * 4, 10_000)).toBe(0); //     5.00 -> 0.002 -> 0.00
    expect(divRoundHalfUp(10_000 * 4, 10_000)).toBe(4); //  10.000 BHD -> 0.004
  });

  it('rounds exact halves away from zero', () => {
    expect(divRoundHalfUp(5, 10)).toBe(1);
    expect(divRoundHalfUp(15, 10)).toBe(2);
    expect(divRoundHalfUp(-5, 10)).toBe(-1);
    expect(divRoundHalfUp(4, 10)).toBe(0);
  });

  it('treats a bad divisor as a bug, not a business failure', () => {
    expect(() => divRoundHalfUp(1, 0)).toThrow(RangeError);
    expect(() => divRoundHalfUp(0.5, 1)).toThrow(RangeError);
  });
});

describe('split', () => {
  it('three BHD instalments of 10.000 sum exactly to the total', () => {
    const parts = split(10_000, 3);
    expect(parts).toEqual([3_334, 3_333, 3_333]);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(10_000);
  });

  it('never creates or destroys a minor unit', () => {
    for (const total of [0, 1, 2, 7, 100, 99_999, -10_000]) {
      for (const n of [1, 2, 3, 7]) {
        const parts = split(total, n);
        expect(parts).toHaveLength(n);
        expect(parts.reduce((a, b) => a + b, 0)).toBe(total);
        expect(Math.max(...parts) - Math.min(...parts)).toBeLessThanOrEqual(1);
      }
    }
  });
});
