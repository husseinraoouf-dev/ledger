import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { AuthorizationBook, decide } from '../src/authorizations.ts';

describe('decide', () => {
  it('approves while available stays at or above zero after the hold', () => {
    expect(decide(25_000, 20_000)).toEqual({ approved: true, after: 5_000 }); // Auth-A
    expect(decide(20_000, 20_000)).toEqual({ approved: true, after: 0 });
    expect(decide(-15_500, 9_000)).toEqual({ approved: false, after: -24_500 }); // Auth-B
  });
});

function approvedA(): AuthorizationBook {
  const book = new AuthorizationBook();
  book.recordDecision({
    authId: 'Auth-A',
    account: 'ACC-001',
    amount: 20_000,
    decidedAtSeq: 0,
    day: 2,
    approved: true,
    availableAfter: 5_000,
  });
  return book;
}

describe('AuthorizationBook', () => {
  it('an approved hold counts against available until settled', () => {
    const book = approvedA();
    expect(book.activeHolds('ACC-001')).toBe(20_000);
    book.recordSettlement('Auth-A', 18_500, 4);
    expect(book.activeHolds('ACC-001')).toBe(0);
    expect(book.get('Auth-A')).toMatchObject({
      status: 'SETTLED',
      settledAmount: 18_500,
      released: 1_500,
    });
  });

  it('a declined authorization places no hold', () => {
    const book = new AuthorizationBook();
    book.recordDecision({
      authId: 'Auth-B',
      account: 'ACC-001',
      amount: 9_000,
      decidedAtSeq: 0,
      day: 5,
      approved: false,
      availableAfter: -24_500,
    });
    expect(book.activeHolds('ACC-001')).toBe(0);
    expect(book.get('Auth-B')?.status).toBe('DECLINED');
  });

  it.effect('a settlement for an unknown authorization fails with UnknownAuthorization', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        new AuthorizationBook().validateSettlement('Auth-Z', 'ACC-001', 18_000),
      );
      expect(error._tag).toBe('UnknownAuthorization');
    }),
  );

  it.effect('a settlement cannot reuse a settled or declined authorization', () =>
    Effect.gen(function* () {
      const book = approvedA();
      book.recordSettlement('Auth-A', 18_500, 4);
      const error = yield* Effect.flip(book.validateSettlement('Auth-A', 'ACC-001', 100));
      expect(error).toMatchObject({ _tag: 'AuthorizationNotOpen', status: 'SETTLED' });
    }),
  );

  it.effect('a settlement above the hold, or on another account, is refused', () =>
    Effect.gen(function* () {
      const book = approvedA();
      const over = yield* Effect.flip(book.validateSettlement('Auth-A', 'ACC-001', 20_001));
      expect(over._tag).toBe('SettlementExceedsHold');
      const other = yield* Effect.flip(book.validateSettlement('Auth-A', 'ACC-002', 100));
      expect(other._tag).toBe('AuthorizationAccountMismatch');
    }),
  );

  it('the log is append-only: a settlement adds a record, it does not edit the decision', () => {
    const book = approvedA();
    book.recordSettlement('Auth-A', 18_500, 4);
    expect(book.log.map((r) => r.type)).toEqual(['DECIDED', 'SETTLED']);
    expect(book.log.every((r) => Object.isFrozen(r))).toBe(true);
  });
});
