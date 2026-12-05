# WORKLOG

Times are local (UTC+01:00). Each entry is committed together with the work it describes, and its time is within a minute or two of that commit's time: it is read from the clock while the entry is written, just before committing (see the correction at 16:40 on 2026-12-04). How the work was paced, and why some commits are seconds apart, is explained in the 09:36 entry on 2026-12-05.

## 2026-12-03

**~13:40–14:04 — Design discussion (no code).** Read the spec and replayed the event stream by hand before writing any code.

- Identified the central issue: booking date vs. value date. E7 (booked Day 5, value Day 2), E9 (booked Day 6, value Day 2) and E10 (listed for Day 5 but after E9, so it arrives once Day 5 has closed) all arrive after the day they affect.
- First pass over the acceptance criteria. Provisionally wrong: "E7 causes exactly one fee" (it causes fees on Days 2, 4 and 5); "after E9 everything returns to pre-E7 values" (append-only means fees stay unless explicitly reversed); "each BHD instalment is 3.334" (sums to 10.002); "interest remainder is discarded" (contradicts the exact-sum rule). Provisionally correct: Day 2 = −370.00 as of end of Day 5; Auth-A settlement accepted; Auth-Z settlement rejected. The Auth-B criterion is true but never applies, because Auth-B is declined.
- Decisions:
  - **All amounts are integer minor units** (fils / BHD thousandths), never floats.
  - **E9 also reverses the overdraft fees E7 caused.** The reversals are new entries booked Day 6, value-dated to each original fee day. To be documented in AMBIGUITIES.md and cross-referenced from REJECTED.md.
  - **Interest: lock each day's accrual, then book back-valued adjustments.** This is what core banking systems do. A late entry triggers a recomputation from its value date, and the difference is booked as a new rounded entry on the current day. Hand-computed ACC-001 total: 1.03 AED (only 0.84 without adjustments). ACC-002: 0.008 BHD.
  - **Output:** the per-day "as known at end of day K" view is the primary one; each day lists the past days its back-valued entries restated; a final restatement table follows.
  - **Rounding:** half-up. No value in this stream lands exactly on a half, so the choice doesn't change any total. To note in NUMBERS.md.

**14:04–14:33 — First build attempt.** A zero-dependency TypeScript skeleton on plain Node and `node:test`, plus a money module. Later discarded (see 2026-12-04).

## 2026-12-04

**~09:24 — Restarted the repository from zero commits.** The first attempt's history was dropped so the project could start over on a different toolchain. The design decisions above carried over unchanged; only the tooling changed.

**10:15 — New toolchain and skeleton.**

- **Effect 4.2.0** as the standard library: typed errors (`Data.TaggedError`) for rejected operations, `Result` for parsing, and Effect programs for the engine. Arithmetic stays as plain functions. (Planned here but not done: `Schema` for the event stream and `Data` for entries. Events stayed plain TypeScript types and entries are frozen objects. `Schema` ended up only in the currency type and the test generators.)
- **mise** pins the toolchain in `mise.toml`: Node 26.14.0, pnpm 12.26.0, nub 0.11.3, so a fresh clone gets exactly these versions.
- **pnpm** for dependencies, **nub** to run TypeScript directly (`pnpm replay`).
- **oxlint** with **tsrs** as the type-aware backend (`--type-aware --type-check`), **oxfmt** for formatting, and `tsrs --noEmit` for whole-program type checks.
- **vitest + @effect/vitest** for tests: `it.effect` runs Effect programs directly.
- Every dependency is pinned to an exact version.

**10:16 — Money module.** `src/money.ts`: amounts as integer minor units, `divRoundHalfUp` rounds exactly in integers (no floats), and `split` hands leftover minor units to the first parts (10.000 BHD → 3.334 / 3.333 / 3.333). Failures come in two kinds. An amount string that can't be represented exactly is bad data, so `parse` returns a `Result` with a typed `InvalidAmount` instead of rounding it. A zero divisor or non-integer arithmetic is a bug in our own code, so it throws. The tests pin the interest values from the hand calculation: 0.10, 0.26, 0.19 (from 0.186), 0.00 (from 0.002), 0.004 BHD. Lint caught a conditional `expect` in the first version of the test; fixed with `Result.flip`.

**10:22 — Append-only ledger.** `src/ledger.ts`: each entry carries a booking day (when we learned of it) and a value day (the day it counts for). Entries are frozen on append, and the ledger has no update or delete. Balances are never stored; they are summed from the entries, so a back-valued entry restates every later day automatically. Filtering on booking day reproduces any past view, which is how "Day 2 as known at end of Day 4" (250.00) and "as known at end of Day 5" (−370.00) can both be answered. Forward-dated entries (value day after booking day) are refused as out of scope; nothing in the stream needs them.

**10:23 — Authorizations and holds.** `src/authorizations.ts` and `src/errors.ts`. A hold is not a ledger entry: it moves no money and only reduces the available balance. The authorization log is append-only like the ledger; an authorization's status (APPROVED / DECLINED / SETTLED) is derived from its records. A decline is a business outcome, so it is recorded as a status, not an error. Settlement problems are typed Effect failures: unknown authorization (Auth-Z), not open, wrong account, or more than the hold. Over-settlement is refused rather than modelled; logged for AMBIGUITIES.md. A settlement releases the whole hold, so Auth-A's unused 15.00 goes back to available.

Correction to my hand calculation: when E8 arrives on Day 5, the ledger balance is −155.00, not −205.00. Fees are assessed at day close, after E8, so they aren't in the balance yet. Auth-B is still declined (−155.00 − 90.00 = −245.00).

Linter setup: allowed Effect's `_tag` field and taught the vitest rules that `it.effect` is a test block.

**10:27 — Engine, part 1: event intake.** `src/events.ts` and `src/engine.ts`.

- Events keep amounts as decimal strings, as an upstream system would send them. The engine parses them with `parse`, so a bad amount becomes a typed `InvalidAmount` rejection.
- Processing days only move forward. An event for a later day closes every day in between first.
- An event for a day that has already closed is a **late arrival**: it is booked on the current day, keeps its value date, and is flagged `late`. This is how E10 (Day 5, listed after E9 on Day 6) will be handled. The alternative, re-sorting the stream by day, would mean pretending we knew about E10 before Day 5 closed.
- Credits and debits are booked without a funds check: they are booked events, so they already happened. Only authorizations are approved or declined.
- `instalments` splits a credit with `split`, so E10 becomes E10-1/2/3 = 3.334 / 3.333 / 3.333.
- Rejections (unknown account, currency mismatch, bad amount, future value date, outside the window) go to the day's outcomes and errors, and the run carries on with the next event.
- Day close only reports closing balances so far; fees and interest come in the next commits.
- Turned off the `consistent-return` lint rule: it misfires on an exhaustive `switch`, and TypeScript already checks exhaustiveness.

**10:28 — Engine, part 2: authorizations and settlements.**

- **Available balance** = today's ledger balance minus active holds, read at the moment the authorization arrives. Auth-A on Day 2: 250.00 − 200.00 = 50.00 ≥ 0, so it is approved.
- A **settlement** checks its authorization first (unknown, not open, wrong account, over the hold). Only then does it post a SETTLEMENT entry and release the hold. Auth-A posts 185.00 and releases the full 200.00 hold; Day 4 closes at 465.00 with nothing held.
- **Auth-Z** has no authorization, so the settlement fails with `UnknownAuthorization` and nothing reaches the ledger: no money leaves.
- **Auth-B:** after E7 (−620.00 value Day 2) the available balance on Day 5 is −155.00, so the 90.00 hold is declined. No hold is placed and the ledger is unchanged.
- The day report now includes active holds, the available balance and every authorization's status.

**10:29 — Engine, part 3: reversals.** A reversal appends an equal and opposite REVERSAL entry pointing at its target; the original stays in the ledger. E9 (booked Day 6, value Day 2) adds +620.00, so Day 2 nets back to 250.00 while both E7 and E9 remain on record. Refused as typed errors:

- reversing an entry that doesn't exist on the account;
- reversing anything other than a CREDIT or DEBIT (a reversal, settlement, fee or interest entry);
- reversing the same entry twice.

The reversal uses the value day given in the event. E9's is Day 2, the same as E7's, so the pair nets to zero from Day 2 onward. Whether a reversal may carry a different value day than its target is noted for AMBIGUITIES.md.

**10:30 — Engine, part 4: overdraft fees at day close.**

- **Rule as implemented:** at each close, walk every value day from Day 1 to today. A day needs a fee when its closing balance, _not counting its own fee_, is negative. Leaving out the day's own fee avoids a circular rule (the fee would otherwise justify itself). Earlier days' fees do count, so the walk goes in order.
- A missing fee is charged as a new FEE entry booked today and value-dated to the negative day. A fee that is no longer warranted is refunded with a FEE_REVERSAL entry. At most one net fee per account per value day.
- **The E9 decision falls out of this rule:** fees follow the restated balances, so when E9 undoes E7, the fees E7 caused are refunded. The rejected alternative (fees stick once charged) would leave the customer paying 75.00 for a debit the bank itself reversed. To be documented in AMBIGUITIES.md and REJECTED.md.
- **Results match the hand calculation.** Day 5's close charges fees value-dated Day 2 (−370.00), Day 4 (5.00 − 185.00 = −180.00) and Day 5 (−205.00), and Day 5 closes at −230.00. Day 3 is 5.00, so no fee. Day 6's close, after E9, refunds all three; Day 6 closes at 465.00. The three FEE entries stay in the ledger next to their reversals.
- **A BHD account going negative** isn't charged: the only fee in the spec is AED 25.00, and charging it to a BHD account would need an invented FX rate. The close reports `OverdraftFeeNotConfigured` instead. It doesn't happen in this stream.
- **Updated the earlier reversal test.** Moving to Day 6 now closes Day 5, which charges a Day 2 fee, so the test leaves fees out of its Day 2 balance check.
- **Test bug fixed:** feeding events through Day 4 already closes Days 1–3, so the test closes only Day 4 explicitly.

**10:30 — Engine, part 5: interest accruals and back-valued adjustments.**

- Interest is not money in the account until it is capitalized, so accruals go in a **separate append-only interest journal**, not the ledger.
- **At each close:** for every past day, recompute that day's interest on its restated closing balance, and record any difference as an ADJUSTMENT dated today. Then record today's ACCRUAL, even when it is zero, so every day shows one.
- **Rate as an exact fraction:** 0.04% = 4 / 10000, applied with `divRoundHalfUp` to positive closing balances only.
- **Results match the hand calculation:**
  - Days 1–4 accrue 0.10, 0.10, 0.26, 0.19 (0.186 rounded).
  - Day 5's close, after E7: adjustments −0.10, −0.26, −0.19 (−0.55; Day 3 is 5.00, which earns 0.002 → 0.00), and Day 5 accrues 0.
  - Day 6's close, after E9: adjustments +0.10, +0.26, +0.19, +0.19 (+0.74; Day 5 is restated to 465.00), and Day 6 accrues 0.19.
  - **Total 1.03 AED.**
- A test pins the trap: adding up only the per-day accruals, without adjustments, gives 0.84.

**10:31 — Engine, part 6: capitalization on Day 6.**

- At the last close, after the Day 6 accrual, the sum of the account's interest journal (accruals plus adjustments) is credited as **one INTEREST entry** value-dated Day 6. Day 6's own interest is accrued on the balance _before_ capitalization; otherwise the credit would earn interest on itself.
- **The exact-sum rule is enforced, not hoped for.** Before posting, the engine checks that the journal total equals the sum of each day's rounded accrual on the final balances, and stops with an error if it doesn't. Because the adjustments keep every day current, there is never a remainder. That is why the criterion "discard the remainder" is wrong: it could only apply if the engine were broken.
- **Results match the hand calculation:**
  - ACC-001 capitalizes **1.03 AED** and closes Day 6 at **466.03**.
  - ACC-002: the late E10 restates Day 5 from 0 to 10.000. That gives a +0.004 adjustment and a 0.004 accrual on Day 6, so **0.008 BHD** is capitalized and it closes at **10.008**.
- Two earlier tests now include the capitalized interest in their Day 6 closing balance (651.24 for the credits-only test, 466.03 for the fee test). I dropped one weak test I had drafted; the invariant check in the code covers it.

**10:32 — Engine, part 7: restatement report.** Each close compares every past day's closing balance with the value it last reported, and lists the ones that changed (before → after). These are the "restated" lines in the per-day output.

- **Day 5's close (after E7 and its fees):** Day 2 250.00 → −395.00, Day 3 650.00 → 5.00, Day 4 465.00 → −205.00.
- **Day 6's close (after E9, the fee refunds and capitalization):** Day 2 → 250.00, Day 3 → 650.00, Day 4 → 465.00, Day 5 −230.00 → 465.00.
- Days 1–4 report no restatements, because nothing back-valued arrived.
- The comparison is against what was _reported_, not against the ledger as of an earlier booking day. That is deliberate: it shows the reader what changed since they last saw the numbers.

**10:32 — The spec's stream as data, plus an end-to-end replay test.** `src/stream.ts` holds the two accounts, the rules (fee AED 25.00 = 2500 fils, interest 4/10000, six days) and E1–E10 in the spec's order. `test/stream.test.ts` replays the whole stream and pins:

- ACC-001 closing per day: 250.00, 250.00, 650.00, 465.00, −230.00, 466.03.
- ACC-002: 0 through Day 5, then 10.008 on Day 6. E10 is booked on Day 6 and flagged late.
- Outcomes:
  - Day 1: E1, E2 booked.
  - Day 2: E3 approved.
  - Day 3: E4 booked.
  - Day 4: E5 settled; E6 rejected.
  - Day 5: E7 booked; E8 declined.
  - Day 6: E9 reversed; E10 booked.
- The only error in the window is `UnknownAuthorization` for Auth-Z on Day 4.

Every number matches the hand calculation from the design discussion, except the E8 available balance I corrected earlier (−155.00).

**10:33 — Printed report and `pnpm replay`.** `src/report.ts` formats the engine's structured day reports, and `src/replay.ts` runs the stream through `nub`.

- **Per day:** each event with its outcome (late arrivals flagged, instalments shown), then for each account the closing ledger balance, holds, available, restated past days, fees charged or refunded (with value day) and interest accruals or adjustments. Then every authorization's state, with the numbers behind a decline, and the day's errors in words.
- **After Day 6:** a final view of every day as now known (closing, net fees, interest), and the capitalized totals.
- **Removed the engine's `detail` strings.** They printed raw minor units ("25000"). The report now builds those lines from the structured data instead.
- Checked the output by eye against the hand calculation. It matches, including Auth-B's decline line: −155.00 − 90.00 = −245.00.

**10:34 — One test per acceptance criterion.** `test/criteria.test.ts` names each criterion with its verdict, so the test output reads as the review:

- **1 ACCEPTED:** Day 2 = −370.00 at the end of Day 5, before Day 5's close assesses any fee.
- **2 REFUSED:** E7 causes fees on value Days 2, 4 and 5, not one.
- **3 ACCEPTED:** the Auth-A settlement posts.
- **4 ACCEPTED:** the Auth-Z settlement is rejected and nothing is posted.
- **5 ACCEPTED, but vacuous:** the rule holds (shown with Auth-A: the ledger stays 250.00, available drops to 50.00), but Auth-B is declined, so its premise never happens.
- **6 REFUSED:** after E9 the balances net back to their pre-E7 values, and fees net to zero under our refund policy. But E7, the three fees and their refunds stay on record, and Auth-B, declined because of E7, stays declined.
- **7 REFUSED:** the instalments are 3.334 + 3.333 + 3.333 = 10.000; three times 3.334 would be 10.002.
- **8 REFUSED:** the interest journal equals the capitalized credit (1.03 AED, 0.008 BHD), so there is no remainder to discard.

Refused criteria assert what the ledger does instead. The reasons go in REJECTED.md.

**10:35 — The annotated failing test.** `test/failing/reversal-restores-state.test.ts` takes criterion 6 literally: after E9, ACC-001 should be exactly as if E7 had never been booked. It replays the real stream and a counterfactual one without E7 and E9, then compares them.

- **What passes:** the closing balance (466.03 in both) and the capitalized interest (1.03 in both). Back-valued restatement does its job.
- **What fails, on purpose:** Auth-B. In the real run it was declined on Day 5 against −155.00, a balance that only existed because of E7. In the counterfactual it is approved with a 90.00 hold, leaving 376.03 available instead of 466.03.
- **What it reveals:** a reversal corrects money, but it can't take back a decision we already sent out. The ledger restates; the authorization log must not, because it records what we told the merchant. The comments in the test lay this out, and the architecture doc picks it up as a production control: a report of decisions made while a back-valued error was live.
- **Kept out of `pnpm test` / `pnpm check`** through a separate vitest project, so the main suite stays green and a real regression is still visible. `pnpm test:failing` runs it and fails with `expected 'DECLINED' to be 'APPROVED'`.

**14:45 — README.** Replaced the placeholder README with how to install (mise, then pnpm) and run (`replay`, `test`, `test:failing`, `check`), and how to read the replay output line by line.

- Leads with the one point a reader most needs: each day section is the ledger _as known at the end of that day_. Back-valued entries show up as `restated` lines on the day they arrive, and the final view shows the corrected history.
- Explains why `pnpm test` is green while `pnpm test:failing` is red.
- Uses a real excerpt of Day 5's output, so the example can't drift from what the code prints. Rechecked it against a fresh `pnpm replay`.

**14:47 — NUMBERS.md.** Every constant, split into those the rules fix and those chosen here, plus a derivation table for every number the replay prints.

- For the fixed ones (fee, rate, precision, window, thresholds), "why not half" became "how is it represented, and what would change". Worked through it: a fee of 12.50 charges the same three days. The count only changes above 30.00, Day 3's balance before Day 2's fee. Half the rate gives 0.50 instead of 1.03.
- For the chosen ones: half-up rounding (and a check that this stream has no ties, so half-even would give identical numbers), leftover unit to the first instalment, and rounding interest per day. Per-day rounding gives 1.03; rounding the raw 1.018 once at the end would give 1.02.
- Caught an overclaim in my own draft: I had written that tests cover all three zero boundaries. Only the approval one has a test; the text now says so.

**14:49 — AMBIGUITIES.md.** 34 entries, grouped by fees, interest, ordering and timing, authorizations, reversals, and amounts. Each one gives the question, the alternatives, the choice, and what would change under the other reading.

- The two that change printed numbers get the most space. The first is the E9 fee refund (item 6). It is written up as a consequence of the general fee rule, not a special case. It also states what we can't know: why E7 was reversed, which a production system would carry as a reason code. The second is the fee value-date reading (item 1).
- Writing it surfaced a point I hadn't made explicit: reassessing back-dated days (item 3) is a separate choice from how the fee is value-dated (item 1). Testing only the current day would have given "one fee", but on Day 5, not Day 2.
- Removed a claim from my draft of item 25 (that a settlement's value date could make available double-count). Forward value dates are refused, so it can't happen.
- Fixed the anchor in NUMBERS.md that links to item 8.

**14:50 — REJECTED.md.** Two parts.

- **Criteria:** all eight in one table, then the reasoning for the four refused (2, 6, 7, 8) and notes on 4 (accepted; production would post to suspense) and 5 (accepted, but its premise never happens). Criterion 2 shows a per-day table of where the three fees come from. Criterion 6 separates what returns (balances, net fees, interest) from what doesn't (the record, the fees under the other policy, and Auth-B).
- **Approaches dropped mid-build:** the first toolchain and the restart; "fees stand after a reversal"; accruals without adjustments (0.84); the failing test as first planned (it would have passed once fee refunds went in, which led to Auth-B); the one-step engine rebuilt in seven stages; the `detail` strings; a test that proved nothing; and my −205.00 hand-calculation slip.
- Kept "re-sorting the stream" and "fee value-dated to the processing day" in a separate section. They were weighed at design time but never built, so listing them as mid-build changes would overstate it.

**15:06 — Tests for the zero boundaries.** NUMBERS.md admitted that only the approval boundary (`>= 0`) had a test. Added the other two to `test/engine.test.ts`:

- **Fee:** a day closing at exactly 0.00 is not charged; one at −0.01 is.
- **Interest:** 0.00 and −100.00 earn nothing; 25.00 earns 0.01.
- **Checked each test by breaking the code on purpose.** Changing the fee rule to `<= 0` makes the new fee test fail, plus three others, because the BHD account sitting at 0.000 would then need a fee. For interest, the check showed my first draft was useless. Exactly 0.00 earns 0 under `> 0` and `>= 0` alike, and −0.01 × 0.04% rounds to 0 too, so no mutation could make that test fail. Rewrote it around a −100.00 day, which would accrue −0.04 without the guard; with the guard removed, the test now fails. The 0.00 line stays, with a comment saying it documents the rule and can't discriminate.
- Updated NUMBERS.md to say exactly that.

**15:11 — Property tests for the money module, and a bug they found.** `test/money.properties.test.ts`, using `it.prop` from `@effect/vitest` with inputs generated from Schemas by Effect's built-in `Arbitrary`. No new dependency.

- **Properties:**
  - `split` conserves the total, its shares differ by at most one unit, and the larger shares come first.
  - `divRoundHalfUp` matches a BigInt reference for every safe numerator and divisor, and is never more than half a unit from the exact quotient.
  - `parse(format(x)) = x`; `format` prints exactly the currency's decimal places; one decimal place too many is refused.
- **The bug.** The first run was all green. A brute-force check I ran alongside (2 million cases near `Number.MAX_SAFE_INTEGER`) then found `divRoundHalfUp` wrong in 489 of them: `floor((2n + d) / 2d)` loses precision once `2n + d` passes 2^53. Uniformly random inputs almost never land there, so I added a property aimed at the top of the safe range (2,000 runs). It failed and shrank to the smallest case: `divRoundHalfUp(MAX_SAFE_INTEGER, 1)` returned 2^53. On the next run the general property happened to hit it too (shrunk to n = −8444249301319660, d = 7).
- **Fix:** quotient and remainder (`n % d`, then `(n − r) / d`), rounding up when `r >= d − r`. Every step is exact for safe integers. All properties pass and the brute-force check finds 0 failures. It never affected the event stream: the largest numerator there is 65000 × 4.
- **`split` has the same `Math.floor(a / b)` shape,** so I checked it the same way. Its targeted property passes 6,000 cases, and it should: dividing two safe integers gives a float error smaller than the distance to the next integer. Only the `2n + d` intermediate left the safe range. The targeted property stays as a guard.
- **Seeds:** left random, so each run explores new inputs. A failure prints its shrunk input and a replay token that reproduces it exactly. A fixed seed would re-test the same 100 cases forever; this bug was found only because the inputs changed between runs.
- **Lint:** registered `it.prop` and `it.effect.prop` as test blocks for `vitest/no-standalone-expect`, and moved the BigInt reference function to module scope.
- NUMBERS.md now describes the new formula and records the old one.

**15:14 — Property tests for the engine.** `test/support/streams.ts` generates random valid streams for ACC-001:

- processing days move forward, with deliberately late events listed after a later day has started;
- value days are up to 3 days back;
- settlements mostly reference a real authorization, for up to 120% of its hold, and sometimes an unknown one;
- reversals target earlier credits and debits, sometimes twice, and sometimes a missing entry.

The steps come from a Schema through Effect's `Arbitrary`, so a failure shrinks to a short stream.

`test/engine.properties.test.ts` checks five rules on every stream (300 each per run):

- **Fees:** each value day ends with exactly one net fee if it closed negative without it, otherwise none.
- **Interest:** the capitalized credit equals the sum of rounded daily accruals on the final balances.
- **Append-only:** after every event and every close, each earlier entry is the same frozen object, in the same place.
- **Authorizations:** approved exactly when available − hold ≥ 0, with available read after any days the event closes.
- **Settlements:** never more than the hold; `released = held − settled`; active holds equal the sum of open authorizations.

**Checking the checks:**

- **Sampled 300 streams to see what they contain:** 655 fees, 53 fee refunds, 442 back-valued entries, 245 late events and 133 reversals, but only 42 approvals and 13 settlements. Random debits kept the account too negative, so credits are now drawn up to 3× larger.
- **My first authorization property was muddled.** It read `available` before `submit`, but `submit` can first close days and book fees. Rewrote it to close those days explicitly, then compare against the rule.
- **One deep run at 5,000 streams per property** (25,000 in all): all pass.

**Two findings, both now in AMBIGUITIES.md (items 35, 36):**

- **Day 6 fee before capitalization.** The fee test runs before the Day 6 interest credit, so a Day 6 at −0.20 is charged even when 2.00 of interest follows. The fee property failed to find this, because the window is only as wide as the interest earned. I found it by reasoning about the close order, and confirmed it with a direct case, now a unit test. Kept the current order (one closing balance for all end-of-day rules) and documented the alternative. **Open for decision.**
- **A reversal can be value-dated before its target.** The generator produces this and the engine accepts it. No property breaks, but it makes no business sense. Documented, not fixed yet.

**15:14 — Reversal property.** Generalizes the passing half of the failing test: on any random stream of credits and debits (with back-valued and late ones), reversing one of them on Day 6 ends with the same closing balance, net fee and interest on every day as a stream where it was never booked.

- **Authorizations left out on purpose.** With them in the stream, a reversal can't undo a decline already sent; that is what `test/failing/` shows.
- **Deep run:** 5,000 streams, all pass.
- **Checked it can fail.** With fee refunds switched off in the engine (the "fees stand" policy from REJECTED.md), this property and the fee property both fail. The reversal property shrinks to a single 0.01 debit on Day 1, reversed on Day 6, which still leaves fees charged. Restored the engine afterwards.

**15:15 — Lint fix.** The previous commit went in with a lint error (`consistent-function-scoping` on the `outcome` helper): my commit command didn't stop on a failed `pnpm check`. Moved the helper to module scope. From now on I commit only after `pnpm check` exits 0.

**15:15 — Docs for the property tests.**

- **README:** what the property tests check, where the random streams come from, and how to read a failure: the shrunk input, plus a replay token that reruns exactly that case.
- **REJECTED.md**, three more dropped approaches: the old rounding formula; the fixed-seed plan (dropped because a random seed is what found the bug, and the replay token keeps failures reproducible); and the first, muddled authorization property.
- The Day 6 and reversal-value-day findings were already recorded in AMBIGUITIES.md (items 35, 36) with the engine property commit.

**15:26 — Day 6 fee now tested after the interest credit (AMBIGUITIES #35).**

- **Research first.** No standard states the rule. The available sources lean toward testing after interest is credited:
  - M&T Bank credits interest at the end of the nightly batch, posts fees last, and posts overdraft fees the next business day on the completed day.
  - Mambu runs end-of-day jobs in sequence, with interest application listed before fee application.
  - It is also the literal and the customer-favourable reading.
- **Tried two variants on the spec's stream before changing anything:**
  - **Moving the whole fee step after capitalization changes the stream:** 0.93 capitalized instead of 1.03, and 9 tests fail. E9's refunds for Days 2, 4 and 5 land after interest was capitalized, so interest is computed with the fees still in place.
  - **Moving only Day 6's own fee check after capitalization** leaves the replay output byte-identical.
- **Change:** the close now runs fees for earlier days, then interest, then capitalization (last day only), then today's own fee. Before Day 6, nothing posts after the fees, so the order is effectively the same. The reasoning is in a comment in `#closeAccount`: each step runs after every posting that changes what it reads.
- **Tests:**
  - The pinning test flips: −0.20 with 2.00 of interest is no longer charged.
  - A new test covers the other side: −2.20 + 2.00 is still charged.
  - The fee property no longer needs its interest exception; it is now the plain rule.
  - `pnpm check`: 77 tests. Deep run: 5,000 streams per property, all pass.

**15:28 — Refuse reversals value-dated before their target (AMBIGUITIES #36).** The random streams had shown that the engine accepted a reversal dated before the entry it undoes, which puts a credit on days where there was nothing to cancel. `#reverse` now fails with `ReversalTargetInvalid` when the reversal's value day is earlier than the target's. The same or a later value day is still allowed.

- **New unit test:** a debit value-dated Day 3, reversed with value Day 2, is refused and nothing is posted. Reversed with value Day 4, it is accepted.
- **Test bug in my first draft:** I forgot that Day 3, closing at −100.00, is charged a fee when Day 3 closes, so its balance is −125.00, not −100.00. Fixed the expectations.
- The generator keeps producing such reversals; they now exercise the refusal path. The reversal property already used the target's own value day, so it is unaffected.
- Replay output byte-identical (E9 and E7 share value Day 2). `pnpm check`: 78 tests.
- Updated AMBIGUITIES items 26 and 36.

**15:47 — Scale benchmark, before any optimization.** Measuring first, so the scale changes for the architecture doc start from numbers, not guesses.

- `src/scale.ts` (`pnpm scale`) generates deterministic synthetic streams (fixed-seed PRNG): N accounts, 10 events per account per day, 5% back-valued up to 3 days. It times `engine.run`. `--quick` skips the largest cases.
- **Baseline:**

  | Accounts | Days | Events | Time       |
  | -------- | ---- | ------ | ---------- |
  | 10       | 6    | 600    | 65 ms      |
  | 100      | 6    | 6,000  | 3,083 ms   |
  | 100      | 30   | 30,000 | 220,678 ms |

- 10× the events costs ~47× the time; a 5× longer window costs ~70×. That is the superlinear growth predicted: every balance query scans every entry in the ledger, all accounts included, and every close re-walks every day back to Day 1. The 100× case (1,000 accounts) is running in the background.

**15:48 — Indexes by id and by account.** No behaviour change; the replay output is byte-identical and all 78 tests pass.

- **Ledger:** entries indexed by id (`find`, the duplicate check), by account (`forAccount`, and `balance` now scans only that account's entries), and by reversal target (`reversalOf`, replacing a full scan in `#reverse`).
- **Authorizations:** the derived view of each authorization and each account's open-hold total are kept up to date as records are appended, instead of being rebuilt by replaying the whole log on every `get` / `activeHolds`. The append-only log stays the source; the view is derived from it as records arrive.
- **Interest journal:** a running sum per account and value day, instead of filtering the whole journal for every lookup.
- **Results:**

  | Case                                         | Before                   | After      |
  | -------------------------------------------- | ------------------------ | ---------- |
  | 100 accounts, 6 days (6,000 events)          | 3,083 ms                 | 143–194 ms |
  | 100 accounts, 30 days (30,000 events)        | 220,678 ms               | 661–712 ms |
  | 1,000 accounts, 6 days (60,000 events, 100×) | (baseline still running) | 1,045 ms   |
  | 100 accounts, 90 days (90,000 events)        | —                        | 7,015 ms   |

- **The lesson for the architecture doc:** the first thing to break at 100× was not append-only itself. It was every query scanning every account. Accounts never interact, so partitioning by account is the first, cheapest fix.
- Volume now scales about linearly (10× events ≈ 5× time). Window length is still superlinear (3× days ≈ 10× time): each close walks every day back to Day 1, and each balance re-sums the account's entries. Checkpoints and a back-value horizon come next.

**15:49 — Checkpoints: closing balance per value day, kept current.** `Ledger` now keeps each account's closing balance per value day. An entry adds its amount to its value day and every later day. For a back-valued entry that is the same delta a recomputation would find, so balance queries become lookups. Net fees per value day are kept the same way.

- `balance()` uses the checkpoints for the common "as known now" question. Past views (`asOfDay`) and exclusions still sum the entries, so the bitemporal query is unchanged.
- Fee assessment uses `closing(d) − netFees(d)` instead of summing with an exclusion filter.
- **New property:** on random streams, every checkpoint equals the full sum of the entries for every day, and every net-fee total equals the fee entries. 79 tests; replay output byte-identical.
- **Results:**

  | Case                   | Indexes only | + checkpoints |
  | ---------------------- | ------------ | ------------- |
  | 100 accounts, 90 days  | 7,015 ms     | 1,427 ms      |
  | 1,000 accounts, 6 days | 1,045 ms     | 895 ms        |

  Window length now scales about linearly: 30 → 90 days costs 3.3×.

- **Trade-off:** a back-valued entry now costs O(days after its value day) to append, instead of O(1). That is the right way round, because reads (every close, every authorization) far outnumber back-valued writes. It is also why an unbounded back-value range is a cost, not just a risk: the horizon comes next.

**15:52 — Back-value horizon (locked periods).** New optional `backValueHorizon` in the engine config. Value days older than `today − horizon` are locked. An entry asking for one is booked on the earliest open day, with `requestedValueDay` kept on the entry and printed (`value Day X is locked: booked value Day Y`). Each close now re-checks only the open days for fees, interest adjustments and restatements. The capitalization check still covers the whole window.

- **Spec's config: 4.** E9 is value-dated four days back, so 4 is the smallest horizon that keeps the replay identical. Ran 5, 4, 3 and 2: 5 and 4 are byte-identical, 3 and 2 differ.
- **The "half" case (2) is in NUMBERS.md.** E7 lands on Day 3. Then E9 can only reverse from Day 4, so Day 3 stays at 30.00 forever, and the customer gets 0.78 interest instead of 1.03. That 0.25 is what a horizon pushes onto manual compensation. It is not a bug: it is what "locked" means.
- **Tests:**
  - three unit tests: an entry moved to the first open day; nothing moved within the horizon; a reversal into a locked period undoes only from the first open day;
  - one property: a day never changes once it locks, on random streams with horizons 0–4.
  - The property was mutation-checked by disabling the move: it fails, shrunk to a 0.01 debit landing on locked Day 1.
  - 83 tests.
- **Benchmark:** added the window cases with a 3-day horizon. At 90 days: 1,496 → 1,124 ms. A modest gain, because the checkpoints already made each re-checked day cheap. What the horizon really buys is a cost per close that stays fixed however long the history grows, and a hard edge on what can be restated.
- AMBIGUITIES item 37: reject, book today, or book on the first open day (chosen).

**15:54 — Back-valuation control: maker-checker plus an exception report.**

- **Maker-checker:**
  - Events may carry `approval: { approvedBy, reason }`. The reason is one of BANK_ERROR, CUSTOMER_DISPUTE, LATE_PRESENTMENT, OPERATIONAL_CORRECTION.
  - New config `backValueControl: { approvalBeyondDays, mode }`. In 'enforce' mode, an entry value-dated more than the threshold back, without approval, fails with `BackValueNotApproved` and posts nothing. 'report' books it and flags it.
- **Exception report:** each day ends with "Back-valued entries (control report)". It lists every back-valued entry booked that day, with how far back it reaches and whether it was approved. Under each entry come the authorizations it would have flipped: decided before it was known (tracked by ledger position, recorded on each decision), on a day it now counts for, first order. Then, per account, what the close changed in the past.
- **Spec's config:** threshold 0, mode 'report'. The stream has no approvals, and 'enforce' would reject E7, E9 and E10.
- **Replay:** every number is unchanged. The only change is the new section:
  - Day 5: E7 is flagged, and flips Auth-A (50.00 − 620.00 = −570.00).
  - Day 6: E9 is flagged and flips Auth-B (−245.00 + 620.00 = 375.00); E10 is flagged; and the impact lines show +75.00 in refunded fees and +0.74 of interest adjustments.
- **This is the failing test's finding turned into a control.** The failing test's comment now points to it.
- **Tests:**
  - enforce rejects without approval;
  - enforce books within the threshold, or with an approval;
  - report lists only the decision that would flip (Auth-2 at 10.00 left, not Auth-1 at 20.00);
  - the stream test pins the whole report.
  - 87 tests.

**15:54 — Docs for the control.** README output table (the new report section), NUMBERS (threshold 0 and why 'report' mode for the replay), AMBIGUITIES items 38 (the control on a stream with no approvals) and 39 (how far "decisions it would have flipped" recomputes: first order, and why).

**16:04 — Removed the clamping horizon; the back-valuation control is now a back-value limit.** Checked how real cores handle back-dated entries before going further (sources in the next docs commit):

- **Oracle FLEXCUBE** has a "Back Value Days" limit in calendar days. Beyond it, the bank chooses Error (blocked), Override (posted, override logged) or Ignore (no check).
- **No system I found moves an entry's value date.** My horizon did exactly that: it moved an entry dated into a locked period to the first open day. That quietly changed the economics (the "half the horizon" case lost the customer 0.25 of interest), and it duplicated what the control should do.

The changes:

- **Removed** `backValueHorizon`, `firstOpenDay`, `requestedValueDay` on entries, the "locked" line in the report, three unit tests and the locked-day property.
- **`backValueControl` is now `{ backValueDays, beyondLimit: 'error' | 'override' | 'ignore' }`**, matching FLEXCUBE's three modes:
  - within the limit, an entry posts normally;
  - beyond it, a second approval lets it through;
  - without approval, 'error' rejects it (`BackValueBeyondLimit`), 'override' posts and flags it, and 'ignore' doesn't check.
  - The value date is never moved.
- **Spec's config:** `{ backValueDays: 0, beyondLimit: 'override' }`, the same behaviour as the former 'report' mode. The replay changed only in the flag wording (`beyond limit: OVERRIDE, NO SECOND APPROVAL`); every number is identical.
- New test: 'override' posts and flags, 'ignore' posts and doesn't check, and both keep the value date. 84 tests.
- Benchmark: dropped the horizon cases.

The horizon's other job, bounding the work at each close, moves to the next commit, done the way the cores do it: recheck only from the earliest value day actually touched.

**16:05 — The close re-checks only from the earliest value day touched.** This is how T24's end-of-day works: it processes today's entries (`ACCT.ENT.TODAY`) into value-dated balances, and recalculates interest from a back-value date only when a back-valued entry arrives. Each account now records the earliest value day any event touched since its last close. The close re-checks fees, interest adjustments and restatements from that day, or only today if nothing was back-valued. Earlier days were fully settled at a previous close and haven't changed.

- **Replay:** byte-identical. 84 tests pass.
- **Deep run:** 5,000 streams per property (35,000 in all), all pass.
- **Mutation check:** forcing the range to "today only" (ignoring the touched day) breaks 24 tests, including the fee, interest and reversal properties. The range is doing real work.
- **Benchmark:**

  | Window  | Before   | After    |
  | ------- | -------- | -------- |
  | 6 days  | 95 ms    | 95 ms    |
  | 30 days | 457 ms   | 457 ms   |
  | 90 days | 1,496 ms | 1,401 ms |

  Run time is now linear in events (about 15.5 µs per event at 6 days and at 90). The gain is small here because the synthetic stream back-values 5% of events, so most accounts are touched every day, and the checkpoints had already made each re-checked day cheap. What changed is the shape: an account with no back-valued entry now costs one day per close, not its whole history.

**16:06 — Docs for the back-value limit and the delta-based close.** Research into how cores handle back-valued entries, now in the docs with sources:

- **Temenos T24** keeps value-dated balances in `ACCT.ACTIVITY`, updated at end of day from today's entries only.
- **Finacle and Oracle FLEXCUBE** recalculate interest from a back-value date when a back-valued entry arrives. Interest for a period already paid is posted in the current period, never back into the paid one.
- **FLEXCUBE's "Back Value Days"** limit offers Error / Override / Ignore.
- **No core I found moves an entry's value date,** and none automatically re-charges or refunds past days' overdraft fees.

Doc changes:

- **NUMBERS:** the horizon section is replaced by the back-value limit (0 days, 'override', and why 0 and not more).
- **AMBIGUITIES 37** rewritten: moving the value date (built, then removed) vs a limit with an action (chosen). It also covers what cores do about the work (deltas, recalculate only on back-valued entries), where they really lock the past (the last interest payout), and where this engine deliberately differs (past fees are reassessed, because the spec's fee rule is about each day's closing balance).
- **AMBIGUITIES 38:** the mode names updated.
- **README:** control report row updated.
- **REJECTED:** "a back-value horizon that moved value dates", with the 0.78 vs 1.03 cost and the sources that led to dropping it.

**16:40 — The pre-optimization 100× run, stopped unfinished.** The baseline code (snapshot taken before the indexes commit) ran the 1,000-account, 6-day case (60,000 events) in the background. I stopped it after **53 minutes (3,186 s) without finishing**. So the baseline at 100× is "more than 53 minutes". After the indexes, checkpoints and touched-range close, the same case runs in under 1 second (895–1,045 ms). That fills the "(baseline still running)" cell in the 15:48 table.

| 1,000 accounts, 6 days (60,000 events) | Time                           |
| -------------------------------------- | ------------------------------ |
| Before optimization                    | > 53 min (stopped, unfinished) |
| After                                  | 0.9–1.0 s                      |

Since 10× the events took ~47× the time before (65 ms → 3,083 ms), the stopped run is consistent with quadratic-or-worse growth.

**16:40 — Corrected the timestamps of the entries from 14:47 onward.** I had been writing those times as estimates instead of reading the clock, and they ran ahead of reality by up to four and a half hours (the 100× entry said 21:15; it was 16:40). Each entry was committed together with the work it describes, so each one now carries its commit's time from `git log`. The content of the entries is unchanged. From here on, each entry's time comes from `date` when it is written.

## 2026-12-05

**08:34 — Hold expiry, with late presentments posted and flagged.** Card networks limit how long an issuer may keep an unsettled hold: about 7 days for a Mastercard final authorization (30 for a pre-authorization), and 5 days for most Visa card-present purchases (30 for lodging and rentals). Before this, our holds never expired, so "never settled" meant held forever.

- New config `holdExpiryDays`; the spec's config uses **7**. At the close of `decidedDay + N`, an approved hold still open is released, with status **EXPIRED**. Expiries run before the accounts close, so that close's available balance already reflects the release.
- Each close finds its expiring holds through an index by expiry day, not a scan.
- **Late presentment:** a settlement against an expired authorization is still posted, because the issuer generally still owes the network. The authorization becomes SETTLED with `latePresentment: true`, and the report flags it. The hold was already released at expiry, so it isn't released a second time. A late presentment larger than the hold is still refused.
- **Replay:** byte-identical at 7, and also at 3 and 2. Only an expiry under 2 days changes anything (1 day: Auth-A expires on Day 3 and its Day 4 settlement becomes a flagged late presentment). Even then the ledger is unchanged; only Day 3's available balance (650.00 instead of 450.00) and Auth-A's status differ.
- **Tests:**
  - four unit tests: expiry and release; settlement before expiry; a late presentment posted with no double release; an oversized late presentment refused;
  - one property on random streams with expiry 0–4: no hold outlives its expiry, and active holds always equal the open authorizations.
  - Mutation check (expiry switched off): 3 tests fail, including the property.
  - Deep run: 5,000 streams per property, all pass. 89 tests.

**08:34 — Docs for hold expiry.**

- **NUMBERS:** why 7 days, with the network sources; why half changes nothing here; what under 2 days would do, and the risk in each direction.
- **AMBIGUITIES:** item 24 updated (the model now expires holds). New item 40: when a hold expires, and reject vs post-and-flag for a late presentment.
- **README:** the Authorizations row lists EXPIRED and late presentments.

**08:38 — Idempotent event handling.** Before this, a repeated event id crashed the engine: `duplicate entry id` from the ledger, or `already decided` from the authorization book. Real payment messages get delivered more than once (network retries, a timeout then a resend, a file uploaded twice), so this has to be defined behaviour.

- The engine remembers every processed event by id, with its outcome.
- **The same event again** is a resend. It returns the original outcome, marked `duplicateOf` (the day first processed), posts nothing, and isn't counted as a second error. That applies to a resend of a rejected event too: it gets the same rejection.
- **A different event under a used id** is rejected with the typed `DuplicateEventId`. That is a conflict, not a retry. The original stays the reference for later resends.
- **An authorization id reused under a new event id** is rejected with `AuthorizationIdReused`.
- **An event id that clashes with an existing entry id** (for example an event named `C1-2` after C1 was split into C1-1 to C1-3) is rejected with `DuplicateEventId` instead of crashing.
- "Same event" means the same content: compared on a canonical form with keys sorted.
- The report marks a resend: `(resend: already processed on Day N; nothing posted)`.
- **Tests:** five unit tests, and one property: sending every event of a random stream twice ends exactly like sending it once (entries, authorizations, interest, and errors per day).
  - Mutation check (remembered ids ignored): 4 tests fail, including the property.
  - Deep run: 5,000 streams per property, all pass. 95 tests.
  - Replay byte-identical.

**08:39 — Docs for idempotency.** New AMBIGUITIES item 41: reprocess, reject or idempotent (chosen), what "the same event" means, why a resent rejection keeps its first answer, and the remembered-id map as one more unbounded state for the architecture doc. The README's Events row explains the `resend` marker.

**08:55 — Idempotency cut, and a content hash instead of the whole event.** This follows the discussion of what new operations still have to read. Ledger entries, finished authorizations and interest records all have a natural cut after which nothing reads them again, so in a database they could be archived by period. The idempotency map is read by _every_ event, so it needs a cut of its own.

- **New config `idempotencyRetentionDays`; the spec's config uses 7.** The cut is `today − retention`. An event dated before it is refused with the typed `EventTooOld`.
- **This is what makes archiving ids before the cut safe.** Without it, a resend arriving after its id was archived would be processed a second time.
- **The cut is checked before the resend check,** so the answer is the same whether or not an old id is still remembered. A resend of an event dated before the cut is "too old", not "duplicate".
- **The map keeps a SHA-256 of the event's canonical form,** plus the outcome status, any error and the day, instead of the event and its full outcome. The hash is enough to tell a resend from a conflict.
- Archiving itself is not implemented: in memory nothing is dropped. The cut is the rule a database version would archive against.
- **Replay:** byte-identical at 7, and also at 3 and 1. Only 0 changes it: E10, one day late, would be refused as too old and ACC-002 would end at 0.000.
- **Tests:** two unit tests (refused before the cut and accepted at it; a resend before the cut is too old), and one property on random streams with retention 0–2: an event is refused as too old exactly when it is dated before the cut, and then posts nothing.
  - Mutation check (cut removed): 3 tests fail.
  - Deep run: 5,000 streams per property, all pass. 98 tests.

**08:55 — Docs for the idempotency cut.** NUMBERS: why 7 days, why half changes nothing, and that only 0 would refuse E10. AMBIGUITIES item 41: what is remembered (the hash, not the event), and why the too-old check comes before the resend check, which makes archiving below the cut safe.

**09:09 — ARCHITECTURE.md and the PDF build.**

- **Toolchain:** pandoc 3.14 and typst 0.15.1 pinned in `mise.toml`; typst is the PDF engine, so no LaTeX install. `pnpm pdf` builds `dist/ARCHITECTURE.pdf` from `pdf.yaml` (A4, 10 pt). `dist/` is git-ignored: the PDF is a build output, not kept in the repo.
- **The document** (about 1,800 words), four sections:
  1. **Append-only at 100×:** measured before/after (220.7 s → 0.7 s at 30 days; more than 53 min → 1.5 s at 100×). What a new operation still reads, the one-cut-day / period-partition change, and what breaks next.
  2. **Value dating in a UAE bank:** the CBUAE consumer-protection rules, VAT on fees, books and returns, fraud and AML, decisions made on a wrong balance. The built control (back-value limit with maker-checker, plus the exception report), including the Auth-A credit-exposure finding.
  3. **Authorization lifecycle:** a table of every ending other than a matching settlement.
  4. **Cuts:** a table of each risk deferred, plus the three deliberate differences the spec's rules require.
- Re-ran `pnpm scale` first, so the doc quotes current numbers: 1.5 s at 100×, about 24 µs per event. That is slower than the 0.9 s before idempotency, because every event is now hashed.
- Checked both regulatory claims before writing them:
  - the CBUAE Consumer Protection Regulation (2020) and Standards (2021), from the official rulebook;
  - 5% VAT on fee-based services, from secondary tax guides.
  - Softened two lines that went beyond the sources.
- **Layout:** rendered the pages to PNG through typst to inspect them, since no PDF viewer is installed. Fixed centred, justified table cells and tables jumping whole to the next page, which stranded their headings: left-aligned columns, breakable table figures, no justification in cells. 4 pages.

**09:09 — README links ARCHITECTURE.md** and lists `pnpm scale` and `pnpm pdf`.

**09:13 — Trimmed ARCHITECTURE.md from 4 pages to 3** (1,836 → about 1,320 words). Nothing removed in substance. Each section keeps its argument and its table.

- **Section 1:** the before/after table is down to the two rows that make the point (30 days: 220.7 s → 0.7 s; 100×: more than 53 min → 1.5 s). The cut-day list became one sentence. The day-reports row is gone (output only, never read).
- **Section 2:** customers and tax merged into one bullet.
- **Section 3:** shorter cells. The wrong-account and reused-id rejections moved into the note under the table.
- **Section 4:** related cuts merged into shared rows.
- Re-rendered and checked: 3 pages, the last only partly filled.

**09:33 — Event amounts must be positive and unsigned (review finding).** I asked two independent reviewers to audit the repo: one against the spec, one for coherence and code quality. The quality review found, and I reproduced, two input bugs:

- **A zero amount crashed the run.** `Ledger.append` throws on zero, which is right for an internal bug but wrong for bad input. `instalments: 0` crashed in `split`. Worse, BHD 0.002 in 3 instalments wrote two parts before the third threw, leaving half an event in the ledger.
- **Negative amounts were accepted.** "-100.00" was booked as a CREDIT of −100.00. A negative authorization was approved and _raised_ available. A negative settlement credited the account.

The fix:

- `eventAmount` rejects a signed amount ("event amounts are unsigned; the event type gives the direction") and a zero one, with the typed `InvalidAmount`.
- `#post` rejects an `instalments` value that isn't a whole number from 1 up to the amount in minor units, so no part can be zero. All of this happens before anything is written.
- Signed amounts remain only on ledger entries, which the engine writes itself.
- Three tests: every event type refuses "-100.00", "+100.00", "0.00" and "0" and nothing moves; invalid instalment counts are refused; the BHD split is refused with nothing written. 101 tests, replay byte-identical.

**09:34 — Control report under 'ignore', and the whole replay pinned (review findings).**

- **Bug:** under `beyondLimit: 'ignore'`, the report printed "within the limit" for entries that were beyond it, because `beyondLimit` was forced to false when the limit wasn't checked. It now records the two facts separately: `beyondLimit` (always computed) and `checked` (false under 'ignore'). The report prints `beyond limit: NOT CHECKED (ignore)`. The existing test now also checks the printed line.
- **Gap that let it through:** no test looked at the printed report. Moved the replay's formatting into `formatReplay` (in `report.ts`; `replay.ts` just calls it), and added `test/replay.test.ts`. It compares the full output with `test/snapshots/replay.txt`, line for line.
  - Checked that it bites: changing 466.03 to 466.04 in the snapshot makes it fail.
  - Regenerate after an intended change with `pnpm test -u`.
- The `replay.ts` header now lists everything the replay prints. 102 tests, replay byte-identical.

**09:34 — Criterion 6 test now asserts what it says (review finding).** It used `expect.arrayContaining(['DEBIT','REVERSAL','FEE','FEE','FEE'])`, which ignores how many times each kind appears, so a single fee would have passed. Its comment said fees net to zero, but nothing asserted that. Now it checks that net fees are 0 on Days 2–5, that E7 is still a DEBIT and E9 reverses it, and that there are exactly 3 FEE and 3 FEE_REVERSAL entries.

**09:35 — Docs and code brought back into agreement (review findings).**

- **AMBIGUITIES #4** cited an `exclude: ownFees` filter that no longer exists. It now describes what the code does: `closing(d) − netFees(d)`.
- **"Balances are never stored / always computed"** (`ledger.ts` header, README layout) stopped being true with the per-day totals. Both now say balances are derived, never edited: running per-day totals from the entries, checked against the entries by a property test.
- **`LAST_DAY`** was exported and listed in NUMBERS, but nothing used it; the engine uses `config.lastDay`. Removed from both.
- **`BalanceQuery.exclude`:** the doc comment now says when a balance is summed from entries (past views, audits, tests) and when it comes from the per-day totals.
- **README:**
  - says up front what "the spec" and "the acceptance criteria" are, and links REJECTED.md;
  - setup is now `mise trust && mise install` and `pnpm install --frozen-lockfile`, and notes that pandoc and typst are only needed for `pnpm pdf`;
  - the layout table gains `errors.ts` and `scale.ts`;
  - the tests list no longer claims `stream.test.ts` pins every printed number (the new snapshot test does).
- **REJECTED.md:** criteria are now in order 1–8, with short entries for the accepted 1 and 3.
- **Small fixes:** NUMBERS links AMBIGUITIES item 40; AMBIGUITIES item 24 no longer reads like a changelog ("Holds now expire").

**09:36 — How this log was kept, and three corrections (review findings).** A reviewer reading the history flagged things a reader would ask about:

- **Why some commits are seconds apart.** The engine code was written in larger chunks and then committed in stages right after. So the seven engine commits (10:27–10:32 on 2026-12-04) are 30–60 seconds apart, and each stage's WORKLOG entry was written as it was committed. The same is true of other bursts, for example the four docs between 14:46 and 14:50: each was drafted with AI assistance and committed when it was finished.
- **No commits between 10:35 and 14:45 on 2026-12-04,** so no entries either.
- **The restart on 2026-12-04** dropped the first attempt's two commits. It is recorded above (09:24) and in REJECTED.md.
- **Header:** it used to say entries were never reconstructed afterwards. After the timestamp correction that read as a contradiction, so it now states what holds: every entry is committed with its work, at that commit's time.
- **Three stale statements corrected in place:**
  - E10 was described as "booked Day 5"; it is listed for Day 5 but booked on Day 6.
  - The toolchain entry claimed `Schema` for events and `Data` for entries; it now says what was actually used.
  - The 100× entry pointed to "the 18:40 table", an old wrong time; it is the 15:48 table.

**09:38 — Authorizations indexed by account, a property under the replay's own configuration, and code cleanups (review findings).**

- **The control report scanned every account's authorizations** for each back-valued entry, against the "partition reads by account" rule in ARCHITECTURE §1. `AuthorizationBook` now indexes ids by account (`forAccount`), and the report reads only that account.
  - Added a `pnpm scale` case with the replay's configuration: control on, 7-day expiry, 7-day cut. At 1,000 accounts × 6 days it takes 1.69 s, against 1.72 s without the controls (the reviewer measured 2.15 s before the index).
- **New property:** random streams under the replay's own configuration, which no property had used before:
  - the fee rule holds;
  - every back-valued entry appears on a control report;
  - resending every event changes nothing.
  - Deep run: 5,000 streams per property, all pass.
- **Cleanups:**
  - `dailyInterest` became the private `#interestFor` (it shared a name with the config field);
  - `atLedgerSeq` / `decidedAtSeq` unified as `decidedAtSeq`;
  - submitting after the window has closed returns a typed `OutsideWindow` instead of throwing;
  - error fields use `Day`, `Minor` and `AuthStatus` instead of plain `number` / `string`;
  - the report's duplicated `currencyOf` (with a silent 'AED' fallback) is now one lookup that throws on an unknown account;
  - the final view uses `ledger.netFees` instead of re-summing fee entries;
  - two index inserts that copied the whole array now push in place.
- 103 tests; replay byte-identical.

**09:39 — ARCHITECTURE touch-ups (review findings).**

- **§1 now opens with what breaks first in the current design:** the daily close visits every account, dormant ones included, and the idempotency map is read by every event. Each comes with its fix. The original version's bottleneck (cross-account scans) follows as history.
- **Current figures from today's `pnpm scale`:** 30 days 0.8 s, 100× 1.7 s, about 27 µs per event with the control report on or off. (The earlier quote was 1.5 s and 24 µs; validation and the index changed the mix slightly, and this machine varies by about 15% between runs.)
- **§3 gains the ending the model really has:** still APPROVED at the end of the window, held until decision day + 7. Merchant cancellation is marked "not modelled".
- Re-rendered and checked: still 3 pages.

**09:56 — Dates and ids are validated before anything else (second review round).** I re-ran both reviewers on the updated repo. The quality review found, and I reproduced, three more input gaps:

- **Dates weren't checked as whole days inside the window.** `valueDay: 0`, `valueDay: 1.5` and `day: NaN` were all booked. A fractional value day then vanished from the per-day balances and crashed the Day 6 capitalization check.
- **An event id could use the engine's own prefixes.** A credit named `FEE:ACC-001:value-day-1:booked-day-1` crashed the next close with `duplicate entry id`.
- **An event submitted after the last close was rejected silently,** into a buffer no report reads, and the message called Day 6 "outside the window".

The fix:

- `#malformed` runs first. It requires `day` and `valueDay` to be integers from Day 1 to the last day; the typed `OutsideWindow` now says which field failed and its value. It also refuses ids starting with `FEE:`, `FEE-REVERSAL:` or `INTEREST:` (`ReservedEventId`).
- Rejected malformed events don't spend their id, so a corrected event can reuse it.
- After the last close, `submit` fails with `WindowClosed` and writes nothing to any day's buffers.
- Three tests (seven bad dates; three reserved ids, plus the colliding overdraft now closing normally; WindowClosed outside any report). 106 tests, replay byte-identical.

**09:57 — Every error line names its event (review finding).** Day 4 printed "settlement references Auth-Z, which was never authorized" without saying it was E6. With more than one rejection on a day, reasons couldn't be matched to events.

- `DayReport.errors` now holds `{ eventId?, error }`. A rejected event's error carries its id; a day-close problem (`OverdraftFeeNotConfigured`) has none and prints as `close`.
- The report prefixes each line. Day 4 now reads `E6    settlement references Auth-Z, …`, the only change in the replay. The snapshot was updated after checking that this was the whole diff.
- Tests updated: the stream test pins `[4, 'E6', 'UnknownAuthorization']`, and the BHD fee test asserts the error has no event id. README's Errors row explains both prefixes.

**09:58 — Reversing a split event reverses every part (review finding).** Reversing a credit that had been split into instalments, by its event id, failed with the misleading "no such entry on account". Only one part could be reversed, by its entry id, which left the account partly reversed.

- `#reverse` now resolves a target that is an event id, not an entry id, to all of that event's parts. It reverses them together, one REVERSAL each (`R1-1`, `R1-2`, …), after checking every part first.
- An entry id still reverses just that entry. If one part was already reversed on its own, reversing the whole event is refused with `AlreadyReversed` instead of being half done.
- Two tests. AMBIGUITIES #26 describes both readings. 108 tests; replay byte-identical (E9 targets E7, a single entry).

**10:00 — Three test gaps closed (review findings).**

- **The control report's decided-day filter** (`decidedDay >= valueDay`) could be deleted without any test failing. New test: a Day 1 authorization that a Day 2 back-valued debit would flip on amount alone is not listed; the Day 2 one is. Mutation check: removing the filter now fails it.
- **The failing test compared less than the README claims.** It now also checks that every day's closing balance and net fee match the counterfactual, Days 1–6, before the Auth-B assertion. It still fails only on Auth-B.
- **The property generator only made AED events on ACC-001.** About a quarter of events now go to the BHD account. Credits are split into up to 3 instalments. Settlements and reversals go to the account of what they reference, so reversals by event id exercise the new split-reversal path.
  - Three properties assumed every authorization was on ACC-001 and failed at once. They now read each event's own account and currency and compare holds per account.
  - The checkpoint property now covers both accounts.
  - Deep run: 5,000 streams per property, all pass. 109 tests.

**10:02 — The replay shows criterion 1's −370.00.** The number existed only in tests: Day 5 printed Day 2 as `250.00 -> -395.00`, with the fee already in. Each restatement now also carries `beforeFees`, the new closing without any net overdraft fees up to that day. The report adds it in brackets when it differs:

- Day 5 now shows `Day 2 … -395.00 (before fees -370.00)`, `Day 3 … 5.00 (before fees 30.00)` and `Day 4 … -205.00 (before fees -155.00)`.
- Day 6 adds nothing, because the fees were refunded and the net is zero.

These three lines are the only change in the replay. Snapshot updated; README's Day 5 excerpt and its `restated` row updated. The criterion 1 test now also checks the printed Day 5 report gives −370.00, and the restatement tests pin `beforeFees`. 109 tests.

**10:03 — Docs from the second review round.**

- **ARCHITECTURE:** benchmark figures are ranges, with what they were measured on (single-threaded, Node 26, a 16-vCPU VM where runs vary by about 20%). "100×" is defined as 1,000 accounts against the 10-account base. Today's runs: 100× in 1.5–2.0 s, 30 days in 0.7–1.1 s, 25–35 µs per event. The earlier single figures (1.7 s, 27 µs) were inside that spread but read as more precise than they are. Still 3 pages.
- **AMBIGUITIES #19** said an authorization's value date "is ignored", but a future one is refused. It now says what holds: it must be a whole day in the window and not after the event's day; beyond that it plays no part in the decision.
- **REJECTED §4:** why rejecting Auth-Z isn't inconsistent with posting late presentments. A late presentment settles an authorization we approved and recorded; Auth-Z has none, and there's no suspense account to post it to.
- **README:** the control report row lists every flag wording, including `NOT CHECKED (ignore)`; `pnpm scale --quick` is documented.
- **WORKLOG:** the README entry on 2026-12-04 says 14:45, but its commit is at 14:46:24. The time was read from `date` while the entry was written, a minute before the commit. Left as written, since the header promises commit times and the difference is under two minutes; noted here.

**10:03 — Small fixes from the second review round.**

- "1 days back" in the back-value error is now "1 day back", through one `daysBack` helper shared with the control report.
- An id clashing with an instalment's entry id was reported as "already used … by a different event". `DuplicateEventId` now records what holds the id (`clashesWith: 'event' | 'entry'`), and the message says which.
- The canonical form used for the content hash sorted keys with `localeCompare`, which depends on locale. It now uses plain code-unit order.
- `describeError` and `formatFinal` are no longer exported; only `report.ts` uses them.
- `formatReplay(engine)` takes just the engine. The engine exposes its `config`, so the accounts and last day can't drift from what the engine ran with.
- Not done, by choice: splitting `engine.ts` (now 900 lines) into separate idempotency and control modules. Too much churn this late for a readability gain.
- 109 tests, replay byte-identical.

**10:16 — Three rules that depended on timing or ids (third review round).** I ran both reviewers a third time; the quality review found three bugs, each reproduced by a new test:

- **A forward-dated value day was accepted if the event arrived late.** The check compared the value day with the processing day, not the event's own day, so `{day 2, valueDay 4}` arriving on Day 4 was booked. `#malformed` now refuses `valueDay > day` (`ValueDateInFuture`) whatever the arrival day, and the old check in `#apply` is gone.
- **Maker-checker couldn't complete under 'error'.** A refusal for want of approval spent the event id, so the same event sent again with `approval` failed as a conflicting duplicate. `BackValueBeyondLimit` (and `ValueDateInFuture`, which is malformed input) no longer spend the id.
- **A settlement could be value-dated before its authorization was decided,** restating days on money not yet authorized. It now fails with `SettlementBeforeAuthorization`, mirroring the reversal rule.
- Docs: AMBIGUITIES #25 and #38. 112 tests, replay byte-identical.

**10:18 — Very large amounts no longer crash the close (third review round).** One accepted credit of AED 30 trillion crashed Day 1's close with `numerator must be a safe integer`: interest multiplied the balance by 4 in plain floating-point integers.

- **Interest is now computed exactly in BigInt** with `mulDivRoundHalfUp(amount, numerator, denominator)`, so no balance can overflow the multiplication.
- **Event amounts above 10^13 minor units** (AED 100 billion, BHD 10 billion) are refused with `InvalidAmount`. That is far above any real card or transfer, and far enough below 2^53 that sums of many events stay exact.
- **Tests:**
  - a property ties `mulDivRoundHalfUp` to a pure-BigInt reference, including products past 2^53;
  - the 30-trillion credit is refused;
  - ten credits at the ceiling (balance × 4 past 2^53) close and capitalize exactly.
  - 115 tests, replay byte-identical.

**10:19 — Doc fixes from the third review round.**

- **ARCHITECTURE §4 contradicted REJECTED and AMBIGUITIES.** It listed "past days' fees are charged _and refunded_ automatically" under "because the spec's rules require it". Only the charging follows from the rules (the fee is about each day's closing balance). The refund is my choice, as AMBIGUITIES #6 says. Reworded; PDF rebuilt, still 3 pages.
- **NUMBERS:** the hold/retention reasoning was muddled. The cut tests the event's own date, not its authorization's age, so a late presentment is never refused as too old. NUMBERS also gains the new event-amount ceiling (10^13 minor units, and why not half) and notes that interest uses the BigInt `mulDivRoundHalfUp`.
- **AMBIGUITIES #41** said a resent rejection never logs a second error. That holds only for rejections that spend the id; the exceptions are now listed.
- **Wording:** three phrases that read oddly out of context (one in the README, two in earlier WORKLOG entries) reworded in place. The WORKLOG header now points to the 09:36 entry for the pacing note, instead of "the end".

**10:19 — Clearer impact line in the control report (review finding).** It read `3 past day(s) restated, past-day fees -50.00`. That is a signed ledger amount next to fee lines printed unsigned, and Day 5 charges 75.00 in all, which made "50.00" puzzling. Now: `3 past days restated; fees for past days: 50.00 charged; …`, or `75.00 refunded` on Day 6, or `none`, with proper plurals. Today's own fee is left out because it restates nothing; the README row says so. Snapshot updated after checking the diff was exactly these three lines. Also reworded my previous entry so it no longer quotes the phrases it reworded.

**10:21 — Fee, interest and reversal properties now check both accounts (review finding).** The generator puts about a quarter of events on ACC-002, but these three properties only looked at ACC-001, so a run whose reversal targeted ACC-002 proved nothing.

- All three now check both accounts. The fee property expects no fee on the BHD account (it has none configured).
- My first version wrote that expectation as `-fee`, which is `-0` when the fee is zero, and `toEqual` treats `-0` and `+0` as different. That was a test bug; fixed.
- Deep run: 3,000 streams per property, all pass. 115 tests.

**10:22 — The engine refuses a bad configuration (review finding).** It never checked its config. A duplicate account id closed that account twice a day, doubling interest until the capitalization check crashed. A negative fee was booked as a credit. The constructor now throws a `RangeError` for:

- no accounts, duplicate or empty account ids;
- a fee that isn't a positive integer;
- interest that isn't a fraction from 0 up to (not including) 1;
- a last day before Day 1;
- negative or fractional day settings.

A bad config is a programming error, so it throws instead of becoming a typed business error. One test with ten bad configs. 116 tests.

**10:23 — `Authorization` is a union on its status (review finding).** It was one flat interface with every state's fields optional, so the report needed `settledAmount ?? 0` and `released ?? 0` and could have printed "Day undefined" for an expiry. Now:

- a SETTLED authorization always has its settled amount, day, release and `latePresentment` flag (a boolean, no longer an optional `true`);
- an EXPIRED one always has its expiry day;
- APPROVED and DECLINED carry only the shared fields, rebuilt explicitly with `baseOf`.

The report's fallbacks are gone. My first splice left a fragment of the old interface behind; the type check caught it. 116 tests, replay byte-identical.

**10:24 — The engine's ledger and authorization book are read-only from outside (review finding).** Both were public mutable objects, so a caller could `engine.ledger.append(...)` or record a decision behind the engine's back, skipping every check. They are now private. The `ledger` and `authorizations` getters return read-only views (`LedgerView`, `AuthorizationView`: the query methods only), enforced by the type checker. No test needed to write through them. 116 tests.

**10:25 — Last review nits.**

- **`'day-close'`**, the `source` of entries the engine writes at close, was also a valid event id. A reversal targeting it fell into the split-event path and failed with a misleading "FEE entries are not reversible". It is now a named constant (`DAY_CLOSE`) and reserved as an id, and the split-event lookup never matches day-close entries. A reversal naming it now gets "no such entry".
- **An empty id** and **an approval on an authorization** are refused with a new `MalformedEvent`. An authorization posts no entry, so an approval on it means nothing.
- **Sign policy in one place:** `parse` stays a general signed money parser, and its doc now says that event amounts' unsigned rule lives in the engine's `eventAmount`.
- **Criterion 8's test was true by construction:** it compared the credit with the journal the engine sums. It now recomputes each day's rounded interest on the final balances itself, and compares the credit with that.
- Three new tests. 119 tests, replay byte-identical.

**10:36 — An approval must name its checker and a known reason (fourth review round).** I ran the reviewers a fourth time. The quality review found that the maker-checker control accepted `approvedBy: ''` and a made-up reason code, so an empty string got past the very control ARCHITECTURE §2 presents. `#malformed` now refuses a blank approver and any reason outside `APPROVAL_REASONS` (now a runtime list in `events.ts`, with the type derived from it) as `MalformedEvent`. The test builds the bad events from untyped JSON, as a malformed message from outside would arrive. 120 tests.

**10:37 — A filter that could never filter, removed (review finding, checked first).** The reviewer noted that deleting `decidedAtSeq <= entry.seq` from the control report broke no test, and proposed a test case. Checking that case showed the filter is dead, not merely untested: the report is built _when the entry is booked_, so every authorization that exists at that moment was decided before it, and the condition is always true.

- Removed the condition and the `decidedAtSeq` field it needed (on the record, the view and the tests).
- Kept the reviewer's case as a test of the timing it relies on: an authorization decided later the same day, knowing the entry, is not on the entry's report.
- AMBIGUITIES #39 now explains "before it was known" by when the report is built, not by ledger position. 121 tests, replay byte-identical.

**10:38 — Resends compared on meaning, instalments capped, config frozen (review findings).**

- **Resends:** the same credit resent with `instalments: 1`, or with a key set to `undefined`, hashed differently and was rejected as a conflicting duplicate. The canonical form now drops undefined keys and treats one instalment as none.
- **Instalments:** there was no upper limit; one credit with 200,000 instalments wrote 200,000 entries. More than 12 (`MAX_INSTALMENTS`, a year of monthly parts) is now refused with `InvalidAmount`.
- **Config:** the engine kept the caller's config object, so pushing an account onto it later made that account appear in day reports while its events were refused. The engine now keeps a frozen copy.
- Three tests. 124 tests, replay byte-identical.

**10:40 — Remaining nits from the fourth review round.**

- **Dead condition removed:** `e.id !== event.target` in the split-reversal lookup could never be false; that branch only runs when no entry has that id.
- **Resends keep the `late` flag:** a resend reported `late: false` even when the original was late. The flag is now remembered with the outcome.
- **Surrounding spaces refused:** in ids (`MalformedEvent`) and in amounts (`InvalidAmount`). Before, `" 1.00 "` was accepted and printed with its spaces.
- **Late presentment typed:** a SETTLED authorization is now one of two variants. A late presentment always has its `expiredDay`, so the report's `?? '?'` fallback is gone.
- **Tests:** the property tests read the fee and rate from the config instead of hard-coding 2500 and 4/10000; the criteria test's non-null assertion became a clear error.
- **`Engine`:** the public getters now come after all the private fields.
- Two tests. 126 tests, replay byte-identical.

**10:40 — Docs brought in line with the code (fourth review round).**

- **"Re-check from Day 1" was stale** in four places: the `engine.ts` header and AMBIGUITIES #3, #7 and #9. The close re-checks only from the earliest value day touched since the last close. All four now say so; #7 now gives Day 2's actual checks (its own close, then Days 5 and 6).
- **Rounding:** `divRoundHalfUp` was described as the production rounding, but interest uses `mulDivRoundHalfUp`. The doc comment and NUMBERS now say which does what. NUMBERS also gains `MAX_INSTALMENTS` (12, and why not half).
- **WORKLOG header:** two entries are a minute off their commits (the README entry, and the impact-line entry). Times are read from the clock while writing, just before committing. The header now says "within a minute or two" instead of promising the exact commit time.
- **ARCHITECTURE:** the 100× range is widened to 1.5–2.2 s (one run measured 2.1 s). Auth-A's row now says what the replay prints: posts 185, releases the 200 hold, 15 back to available. §2 presents one control (the back-value limit with maker-checker), with the exception report as how its decisions are seen. PDF rebuilt, 3 pages.
- **README:** the property-test list now names all twelve rules checked.
