# ledger

An in-memory account ledger core. It covers value-dated entries, authorization holds, overdraft fees and daily interest with capitalization.
There is no web layer, persistence, UI or database. The ledger is exercised by replaying a fixed six-day event stream (Day 1 to Day 6) and by a test suite.

"The spec" in these docs is the source document: it gives the accounts, the rules (overdraft fee, daily interest, currency precision, the approval rule), the event stream E1–E10 (in `src/stream.ts`), and eight acceptance criteria. Not every criterion holds up; [REJECTED.md](REJECTED.md) gives a verdict and the reasoning for each of the eight.

## Run it

The toolchain is pinned in `mise.toml` (Node 26.14.0, pnpm 12.26.0, nub 0.11.3; pandoc and typst only for `pnpm pdf`). Every npm dependency is pinned to an exact version.

```sh
mise trust && mise install        # trust this repo's mise.toml, then install the pinned tools
pnpm install --frozen-lockfile    # exactly the versions in pnpm-lock.yaml

pnpm replay           # replays the event stream and prints each day's report
pnpm test             # the main test suite (green)
pnpm test:failing     # the one deliberately failing test (red, see below)
pnpm check            # format check, lint, type check and the main suite
pnpm scale            # run-time benchmark on synthetic streams (--quick skips the largest cases)
pnpm pdf              # builds dist/ARCHITECTURE.pdf (pandoc + typst, pinned by mise)
```

If mise isn't activated in your shell, prefix commands with `mise exec --`, for example `mise exec -- pnpm replay`.

## Read the replay output

`pnpm replay` prints one section per processing day, then a final view.
Each day section shows **what the ledger knew at the end of that day**. A later back-valued entry does not rewrite an earlier section. It shows up as `restated` lines on the day it arrived, and on that day's control report.

```text
=== Day 5 ===
Events
  E7   ACC-001  DEBIT AED 620.00, value Day 2  -> BOOKED
  E8   ACC-001  AUTHORIZATION Auth-B AED 90.00, value Day 5  -> DECLINED
ACC-001 (AED)  closing ledger -230.00  holds 0.00  available -230.00
  restated   Day 2 closing 250.00 -> -395.00 (before fees -370.00)
  restated   Day 3 closing 650.00 -> 5.00 (before fees 30.00)
  restated   Day 4 closing 465.00 -> -205.00 (before fees -155.00)
  fees       fee      25.00 value Day 2
             fee      25.00 value Day 4
             fee      25.00 value Day 5
  interest   adjust Day 2 -0.10, adjust Day 3 -0.26, adjust Day 4 -0.19, accrual Day 5 0.00
...
Authorizations
  Auth-A  SETTLED on Day 4: held AED 200.00, settled 185.00, released 15.00
  Auth-B  DECLINED on Day 5: available -155.00 - 90.00 = -245.00 < 0
Errors
  none
```

| Line                                   | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Events`                               | Each event processed that day and its outcome: `BOOKED`, `APPROVED`, `DECLINED`, `SETTLED`, `REVERSED` or `REJECTED`. `late` marks an event for a day that had already closed. It is booked on the current day and keeps its value date. `resend` marks an event id already processed: it gets its original outcome back and posts nothing. Split credits show their parts.                                                                                                                                                                       |
| `closing ledger`                       | Sum of every entry known so far with value day ≤ this day, including fees and capitalized interest. Holds are not included.                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `holds` / `available`                  | Active authorization holds, and the closing ledger balance minus those holds.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `restated`                             | A past day whose closing balance changed since it was last printed, shown as before → after. When fees are part of the new figure, `before fees` gives it without them: Day 2's −370.00 on Day 5 is criterion 1's number.                                                                                                                                                                                                                                                                                                                         |
| `fees`                                 | Fee entries booked at this day's close, each with the value day it is charged to. `refunded` is a fee reversal. The value day of a fee is the day that was negative, so a fee booked on Day 5 can say `value Day 2`.                                                                                                                                                                                                                                                                                                                              |
| `interest`                             | `accrual Day N` is this day's interest. `adjust Day N` corrects an earlier day's interest after its balance was restated. On Day 6, `capitalized interest` is the single credit of all of it into the ledger.                                                                                                                                                                                                                                                                                                                                     |
| `Authorizations`                       | The state of every authorization seen so far: APPROVED with its hold, DECLINED with the numbers behind it, SETTLED with what was released, or EXPIRED (never settled within 7 days, hold released). A settlement after expiry shows as a flagged late presentment.                                                                                                                                                                                                                                                                                |
| `Errors`                               | Each line starts with the event it belongs to (`E6`), then the reason in words. A line starting with `close` is a problem found at the day's close rather than in an event, such as a negative account with no fee defined in its currency. A declined authorization is a normal outcome, not an error.                                                                                                                                                                                                                                           |
| `Back-valued entries (control report)` | Every entry booked that day with a value day in the past: how far back, and whether it was within the back-value limit, approved, posted as a flagged override (`OVERRIDE, NO SECOND APPROVAL`), or not checked at all (`NOT CHECKED (ignore)`). Under each: authorizations decided before it was known that it would have flipped (Auth-A on Day 5, Auth-B on Day 6). Then, per account, what the close changed in the past: days restated, fees charged or refunded for earlier days (today's own fee isn't counted), and interest adjustments. |

The **final view** after Day 6 lists every day as the ledger knows it at the end of the window: closing balance, net fees and net interest per value day.
Compare it with the per-day sections to see what the back-valued events changed. For example, Day 2 was 250.00 when it closed, −395.00 after E7 and its fee, and 250.00 again after E9 and the fee refund.

## Tests

- `test/criteria.test.ts` has one test per acceptance criterion, named with its verdict (`ACCEPTED` or `REFUSED`). Refused criteria assert what the ledger does instead. The reasons are in [REJECTED.md](REJECTED.md).
- `test/stream.test.ts` replays the whole stream and checks the key numbers and outcomes; `test/replay.test.ts` pins the entire printed output, line for line, against `test/snapshots/replay.txt`.
- `test/money.test.ts`, `ledger.test.ts`, `authorizations.test.ts` and `engine.test.ts` are unit tests for each module.
- `test/money.properties.test.ts` and `test/engine.properties.test.ts` are **property tests**. They state rules that must hold for any input and check them on generated inputs: hundreds of random amounts per money rule, and 300 random event streams per engine rule. The streams come from `test/support/streams.ts`, and include back-valued entries, late events, unknown authorizations, over-settlements and double reversals. They use Effect's built-in `Arbitrary` and `it.prop` / `it.effect.prop` from `@effect/vitest`.
  - The rules checked: money is never created or destroyed; at most one net fee per day, charged exactly when the day closed negative; capitalized interest equals the rounded daily accruals; per-day balances always equal the sum of the entries; entries never change once written; authorizations follow the approval rule; settlements never exceed their hold; no hold outlives its expiry; reversing a posting ends as if it was never booked; sending every event twice ends like sending it once; nothing dated before the idempotency cut is processed; and all of these still hold under the replay's own configuration.
  - Seeds are random, so each run tries new inputs. On failure, the output shows the **shrunk input** (the smallest case that still fails) and a **replay token**. To rerun exactly that case, pass the token as the test's options: `{ arbitrary: { replay: '<token>' } }`.
- `test/failing/reversal-restores-state.test.ts` **fails on purpose**. It runs in its own vitest project, so `pnpm test` and `pnpm check` stay meaningful.
  It checks whether reversing E7 returns the account to exactly the state it would have had without E7. Balances, fees and interest do return. Auth-B's decline does not. The comments in the test explain what that reveals about the design.

## Layout

| File                             | Role                                                                                           |
| -------------------------------- | ---------------------------------------------------------------------------------------------- |
| `src/money.ts`                   | Integer minor units, parsing, half-up rounding, exact splitting                                |
| `src/ledger.ts`                  | Append-only entries with booking day and value day; per-day running balances derived from them |
| `src/authorizations.ts`          | Append-only authorization log, holds, the approval rule, settlement checks                     |
| `src/engine.ts`                  | Event intake, day close (fees, interest, capitalization), restatements                         |
| `src/events.ts`, `src/stream.ts` | Event types; the accounts, rules and event stream as data                                      |
| `src/errors.ts`                  | Typed errors for every rejected event                                                          |
| `src/scale.ts`                   | The run-time benchmark (`pnpm scale`)                                                          |
| `src/report.ts`, `src/replay.ts` | Printing                                                                                       |

## Other docs

- [ARCHITECTURE.md](ARCHITECTURE.md): scale, value dating in a regulated bank, the authorization lifecycle, and what was cut.
- [NUMBERS.md](NUMBERS.md): every constant and why it has that value.
- [AMBIGUITIES.md](AMBIGUITIES.md): every point where the rules allow more than one reading, and the reading chosen.
- [REJECTED.md](REJECTED.md): acceptance criteria refused, and approaches dropped along the way.
- [WORKLOG.md](WORKLOG.md): what was done, and when.
