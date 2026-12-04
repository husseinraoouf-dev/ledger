// Replays the spec's event stream and prints, per day: closing ledger
// balance, fee assessments, authorization states and errors.
// Run with: pnpm replay

import { Effect } from 'effect';
import { Engine } from './engine.ts';
import { formatDay, formatFinal } from './report.ts';
import { config, events } from './stream.ts';

const engine = new Engine(config);
const reports = Effect.runSync(engine.run(events));

const sections = [
  ...reports.map((report) => formatDay(report, config.accounts)),
  formatFinal(engine, config.accounts, config.lastDay),
];
process.stdout.write(`${sections.join('\n\n')}\n`);
