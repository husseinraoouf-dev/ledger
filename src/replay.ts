// Replays the spec's event stream and prints, per day: the events and their
// outcomes, each account's closing ledger balance, holds and available balance,
// restated past days, fees, interest, authorization states, errors and the
// back-valuation control report; then every day as known at the end.
// Run with: pnpm replay

import { Effect } from 'effect';
import { Engine } from './engine.ts';
import { formatReplay } from './report.ts';
import { config, events } from './stream.ts';

const engine = new Engine(config);
const reports = Effect.runSync(engine.run(events));
process.stdout.write(formatReplay(engine, reports, config.accounts, config.lastDay));
