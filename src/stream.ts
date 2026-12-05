// The accounts, rules and event stream from the spec, as data.
// Events are listed in the order they are replayed, which is the order the
// spec gives them: E10 is listed for Day 5 but comes after E9 (Day 6).

import type { EngineConfig } from './engine.ts';
import type { Event } from './events.ts';

export const config: EngineConfig = {
  // Both accounts open at zero, so no opening-balance entries are needed.
  accounts: [
    { id: 'ACC-001', currency: 'AED' },
    { id: 'ACC-002', currency: 'BHD' },
  ],
  overdraftFee: { AED: 2_500 }, // AED 25.00
  dailyInterest: { numerator: 4, denominator: 10_000 }, // 0.04% per day
  lastDay: 6,
  // Holds expire 7 days after approval (Mastercard final authorization; Visa uses
  // 5 for most card-present purchases). Nothing in a six-day window expires.
  holdExpiryDays: 7,
  // Event ids are remembered for 7 days; anything dated earlier is refused as too
  // old. E10 is the latest event in the stream, one day late. See NUMBERS.md.
  idempotencyRetentionDays: 7,
  // Any back-valued entry is beyond the limit and needs a second approval. The
  // stream carries none, so the limit runs as 'override': E7, E9 and E10 are
  // posted and flagged. 'error' would reject all three. See NUMBERS.md.
  backValueControl: { backValueDays: 0, beyondLimit: 'override' },
};

export const events: ReadonlyArray<Event> = [
  {
    _tag: 'Credit',
    id: 'E1',
    day: 1,
    account: 'ACC-001',
    currency: 'AED',
    amount: '1200.00',
    valueDay: 1,
  },
  {
    _tag: 'Debit',
    id: 'E2',
    day: 1,
    account: 'ACC-001',
    currency: 'AED',
    amount: '950.00',
    valueDay: 1,
  },
  {
    _tag: 'Authorization',
    id: 'E3',
    day: 2,
    account: 'ACC-001',
    currency: 'AED',
    authId: 'Auth-A',
    amount: '200.00',
    valueDay: 2,
  },
  {
    _tag: 'Credit',
    id: 'E4',
    day: 3,
    account: 'ACC-001',
    currency: 'AED',
    amount: '400.00',
    valueDay: 3,
  },
  {
    _tag: 'Settlement',
    id: 'E5',
    day: 4,
    account: 'ACC-001',
    currency: 'AED',
    authId: 'Auth-A',
    amount: '185.00',
    valueDay: 4,
  },
  {
    _tag: 'Settlement',
    id: 'E6',
    day: 4,
    account: 'ACC-001',
    currency: 'AED',
    authId: 'Auth-Z', // no preceding authorization
    amount: '180.00',
    valueDay: 4,
  },
  {
    _tag: 'Debit',
    id: 'E7',
    day: 5,
    account: 'ACC-001',
    currency: 'AED',
    amount: '620.00',
    valueDay: 2, // back-valued three days
  },
  {
    _tag: 'Authorization',
    id: 'E8',
    day: 5,
    account: 'ACC-001',
    currency: 'AED',
    authId: 'Auth-B', // never settled inside the window
    amount: '90.00',
    valueDay: 5,
  },
  {
    _tag: 'Reversal',
    id: 'E9',
    day: 6,
    account: 'ACC-001',
    target: 'E7',
    valueDay: 2,
  },
  {
    _tag: 'Credit',
    id: 'E10',
    day: 5, // listed after E9, so it arrives once Day 5 has closed
    account: 'ACC-002',
    currency: 'BHD',
    amount: '10.000',
    valueDay: 5,
    instalments: 3,
  },
];
