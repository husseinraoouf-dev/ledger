// Measures how the engine's run time grows with volume and with window length.
// Run with: pnpm scale
//
// Streams are synthetic and deterministic (fixed PRNG seed), so runs compare.
// Each account gets `perDay` events a day: mostly credits and debits, some
// authorizations and settlements, and 5% back-valued up to 3 days.

import { Effect } from 'effect';
import { Engine, type EngineConfig } from './engine.ts';
import type { Event } from './events.ts';
import { format } from './money.ts';

/** Small deterministic PRNG (mulberry32), so every run sees the same stream. */
function prng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d_2b_79_f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function stream(
  accounts: number,
  perDay: number,
  days: number,
): { config: EngineConfig; events: Event[] } {
  const random = prng(42);
  const ids = Array.from({ length: accounts }, (_, i) => `ACC-${String(i + 1).padStart(6, '0')}`);
  const events: Event[] = [];
  let n = 0;
  for (let day = 1; day <= days; day++) {
    for (const account of ids) {
      for (let k = 0; k < perDay; k++) {
        n += 1;
        const id = `S${n}`;
        const back = random() < 0.05 ? 1 + Math.floor(random() * 3) : 0;
        const valueDay = Math.max(1, day - back);
        const amount = format(1 + Math.floor(random() * 50_000), 'AED');
        const roll = random();
        const base = { id, day, account, valueDay, currency: 'AED' as const, amount };
        if (roll < 0.45) events.push({ ...base, _tag: 'Credit' });
        else if (roll < 0.85) events.push({ ...base, _tag: 'Debit' });
        else if (roll < 0.95) events.push({ ...base, _tag: 'Authorization', authId: `A-${id}` });
        else events.push({ ...base, _tag: 'Settlement', authId: `A-S${Math.max(1, n - 3)}` });
      }
    }
  }
  return {
    config: {
      accounts: ids.map((id) => ({ id, currency: 'AED' as const })),
      overdraftFee: { AED: 2_500 },
      dailyInterest: { numerator: 4, denominator: 10_000 },
      lastDay: days,
    },
    events,
  };
}

function time(accounts: number, perDay: number, days: number, controls = false): void {
  const { config: base, events } = stream(accounts, perDay, days);
  const config: EngineConfig = controls
    ? {
        ...base,
        backValueControl: { backValueDays: 0, beyondLimit: 'override' },
        holdExpiryDays: 7,
        idempotencyRetentionDays: 7,
      }
    : base;
  const engine = new Engine(config);
  const start = performance.now();
  Effect.runSync(engine.run(events));
  const ms = performance.now() - start;
  const cols = [
    `${String(accounts).padStart(5)} accounts`,
    `${String(perDay).padStart(3)}/day`,
    `${String(days).padStart(3)} days`,
    `${String(events.length).padStart(7)} events`,
    `${ms.toFixed(0).padStart(7)} ms`,
  ];
  process.stdout.write(`${cols.join('  ')}\n`);
}

const args = process.argv.slice(2);
const quick = args.includes('--quick');
process.stdout.write('Volume (events), 6-day window:\n');
for (const accounts of quick ? [10, 100] : [10, 100, 1_000]) time(accounts, 10, 6);
process.stdout.write('Window length, 100 accounts x 10 events a day:\n');
for (const days of quick ? [6, 30] : [6, 30, 90]) time(100, 10, days);
// The replay's controls on: back-value limit 0 (override, with the report),
// 7-day hold expiry, 7-day idempotency cut.
process.stdout.write('With the replay configuration (control report, expiry, idempotency cut):\n');
time(quick ? 100 : 1_000, 10, 6, true);
