// Money is always an integer count of the currency's minor unit
// (fils for AED, 1/1000 dinar for BHD). Floats never touch an amount.
//
// Two kinds of failure, deliberately different:
// - Bad input data (an amount string we can't represent exactly) is an
//   expected, typed failure: `parse` returns a Result with InvalidAmount.
// - Misuse by our own code (non-integer arithmetic, zero divisor) is a bug,
//   not a business outcome, so it throws and becomes a defect.

import { Data, Result, Schema } from 'effect';

export const Currency = Schema.Literals(['AED', 'BHD']);
export type Currency = typeof Currency.Type;

/** Number of decimal places each currency is stored and rounded to. */
export const EXPONENT: Readonly<Record<Currency, number>> = {
  AED: 2,
  BHD: 3,
};

/** Minor units are plain integers; the alias documents intent at call sites. */
export type Minor = number;

export class InvalidAmount extends Data.TaggedError('InvalidAmount')<{
  readonly text: string;
  readonly currency: Currency;
  readonly reason: string;
}> {}

function assertSafeInteger(n: number, what: string): void {
  if (!Number.isSafeInteger(n)) {
    throw new RangeError(`${what} must be a safe integer, got ${n}`);
  }
}

/**
 * Parse a decimal string ("1200.00", "-370", "10.000") into minor units.
 * More decimal places than the currency allows is refused, not rounded:
 * an input amount that can't be represented exactly is a data error.
 * Signs are allowed here, because this is a general money parser. Whether a
 * sign is acceptable is a policy of the caller: event amounts must be
 * unsigned and positive (`eventAmount` in engine.ts).
 */
export function parse(text: string, currency: Currency): Result.Result<Minor, InvalidAmount> {
  const fail = (reason: string) => Result.fail(new InvalidAmount({ text, currency, reason }));
  const match = /^(-)?(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!match) return fail('not a plain decimal number');
  const [, sign, whole = '', frac = ''] = match;
  const exp = EXPONENT[currency];
  if (frac.length > exp) return fail(`${currency} allows ${exp} decimal places`);
  const minor = Number(whole + frac.padEnd(exp, '0'));
  if (!Number.isSafeInteger(minor)) return fail('too large');
  return Result.succeed(sign === undefined ? minor : -minor);
}

/** Render minor units with exactly the currency's decimal places. */
export function format(minor: Minor, currency: Currency): string {
  assertSafeInteger(minor, 'amount');
  const exp = EXPONENT[currency];
  const digits = String(Math.abs(minor)).padStart(exp + 1, '0');
  const whole = digits.slice(0, digits.length - exp);
  const frac = digits.slice(digits.length - exp);
  return `${minor < 0 ? '-' : ''}${whole}.${frac}`;
}

/**
 * Integer division rounded half-up (ties away from zero), computed exactly
 * in integers. A general helper and the tests' reference; interest itself uses
 * `mulDivRoundHalfUp`, which multiplies in BigInt first.
 */
export function divRoundHalfUp(numerator: number, denominator: number): number {
  assertSafeInteger(numerator, 'numerator');
  assertSafeInteger(denominator, 'denominator');
  if (denominator <= 0) throw new RangeError('denominator must be positive');
  const sign = numerator < 0 ? -1 : 1;
  const n = Math.abs(numerator);
  // Quotient and remainder, both exact for safe integers: n - r is a multiple
  // of d, so the division has an exact integer result. Round up when the
  // remainder is at least half the divisor (r >= d - r avoids computing 2r,
  // which could leave the safe range). An earlier version computed
  // floor((2n + d) / 2d), which is off by one once 2n + d passes 2^53;
  // test/money.properties.test.ts found it.
  const r = n % denominator;
  const q = (n - r) / denominator;
  return sign * (r >= denominator - r ? q + 1 : q);
}

/**
 * `amount * numerator / denominator`, rounded half-up, computed in BigInt so
 * the intermediate product can't overflow however large the amount is. The
 * result must itself be a safe integer (it is, for any rate below 1).
 */
export function mulDivRoundHalfUp(amount: number, numerator: number, denominator: number): number {
  assertSafeInteger(amount, 'amount');
  assertSafeInteger(numerator, 'numerator');
  assertSafeInteger(denominator, 'denominator');
  if (denominator <= 0) throw new RangeError('denominator must be positive');
  const sign = amount < 0 !== numerator < 0 ? -1n : 1n;
  const n = BigInt(Math.abs(amount)) * BigInt(Math.abs(numerator));
  const d = BigInt(denominator);
  const r = n % d;
  const q = (n - r) / d + (r >= d - r ? 1n : 0n);
  const result = Number(sign * q);
  assertSafeInteger(result, 'result');
  return result;
}

/**
 * Split a total into `parts` amounts that sum exactly to the total.
 * Each part is the floor share; the leftover minor units go one each to the
 * first parts. 10.000 BHD / 3 -> 3.334, 3.333, 3.333.
 */
export function split(total: Minor, parts: number): Minor[] {
  assertSafeInteger(total, 'total');
  if (!Number.isInteger(parts) || parts < 1) throw new RangeError('parts must be >= 1');
  if (total < 0) return split(-total, parts).map((p) => -p);
  const base = Math.floor(total / parts);
  const remainder = total - base * parts;
  return Array.from({ length: parts }, (_, i) => base + (i < remainder ? 1 : 0));
}
