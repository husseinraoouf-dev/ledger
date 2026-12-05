// Pins the whole printed replay, line for line, against test/snapshots/replay.txt.
// Any change to a number, a status or a report line shows up as a diff here.
// After an intended change, regenerate with: pnpm test -u

import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { Engine } from '../src/engine.ts';
import { formatReplay } from '../src/report.ts';
import { config, events } from '../src/stream.ts';

describe('Printed replay', () => {
  it('matches the pinned output exactly', async () => {
    const engine = new Engine(config);
    const reports = Effect.runSync(engine.run(events));
    const text = formatReplay(engine, reports, config.accounts, config.lastDay);
    await expect(text).toMatchFileSnapshot('./snapshots/replay.txt');
  });
});
