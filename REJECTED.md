# REJECTED

Two parts: the acceptance criteria refused, with reasons, and the approaches dropped while building.

## Acceptance criteria

Each criterion has a test in `test/criteria.test.ts`, named with its verdict. Refused criteria are tested against what the ledger does instead.

| #   | Criterion (paraphrased)                                                                  | Verdict                                |
| --- | ---------------------------------------------------------------------------------------- | -------------------------------------- |
| 1   | Day 2 closing, at end of Day 5 before fees, is −370.00                                   | Accepted                               |
| 2   | E7 causes exactly one overdraft fee, on Day 2                                            | **Refused**                            |
| 3   | Auth-A's Day 4 settlement is accepted                                                    | Accepted                               |
| 4   | A settlement for an unknown authorization is rejected and no money leaves                | Accepted, with a production caveat     |
| 5   | If Auth-B is approved, its hold reduces available but not ledger                         | Accepted, but its premise never occurs |
| 6   | After E9, all balances and fees return to their pre-E7 values                            | **Refused**                            |
| 7   | The three BHD instalments are 3.334 each                                                 | **Refused**                            |
| 8   | If rounded daily accruals don't sum to the capitalized total, the remainder is discarded | **Refused**                            |

### 1. Accepted

Day 2's closing balance, with every entry booked by the end of Day 5 counted and before Day 5's close books any fee, is 250.00 − 620.00 = −370.00. See [AMBIGUITIES.md](AMBIGUITIES.md) item 17 for how "evaluated at end of Day 5 and before any fee" is read.

### 2. "E7 causes exactly one overdraft fee, on Day 2": refused

E7 (−620.00, value Day 2) makes three days negative, not one:

| Value day | Balance before its own fee, at end of Day 5 | Fee   |
| --------- | ------------------------------------------- | ----- |
| 2         | 250.00 − 620.00 = −370.00                   | 25.00 |
| 3         | −395.00 + 400.00 = 5.00                     | none  |
| 4         | 5.00 − 185.00 = −180.00                     | 25.00 |
| 5         | −205.00, no new entries                     | 25.00 |

The fee rule is per day: any day whose closing balance is negative is charged. Without E7, Days 2, 4 and 5 close at 250.00, 465.00 and 465.00, so all three fees are caused by E7.
"Exactly one" would only hold if back-dated days were never reassessed. But then the single fee would fall on Day 5, not Day 2 ([AMBIGUITIES.md](AMBIGUITIES.md) items 1 and 3). So the criterion can't be right under either reading.
Day 3 escapes only because Day 2's fee leaves it at 5.00; a fee above 30.00 would make it four ([NUMBERS.md](NUMBERS.md)).

### 3. Accepted

Auth-A was approved on Day 2 and is still open on Day 4, on the same account, and 185.00 is within its 200.00 hold. The settlement posts and the unused 15.00 is released ([AMBIGUITIES.md](AMBIGUITIES.md) item 21).

### 4. Accepted, with a production caveat

Rejecting Auth-Z's settlement is right for this model: there is no authorization to settle against, and nothing is posted. In a real card programme a settlement can arrive without an authorization (an offline or force-posted transaction), and the issuer may still owe the network. The production behaviour would be to post it to a suspense account and investigate, not to drop it. This model has no suspense account, so it rejects. See [AMBIGUITIES.md](AMBIGUITIES.md) item 23.

This is not inconsistent with posting a _late presentment_ after a hold expires (item 40). A late presentment settles an authorization the bank approved and recorded, so the money has an owner on our books and a decision behind it. Auth-Z has neither, and with no suspense account there is nowhere honest to post it.

### 5. Accepted, but vacuous here

The rule is right, and the tests show it with Auth-A: a 200.00 hold leaves the ledger at 250.00 and cuts available to 50.00.
But Auth-B is declined (−155.00 − 90.00 = −245.00 < 0), so "if Auth-B is approved" never happens in this stream. The test asserts both the rule and the fact that its premise doesn't occur.

### 6. "After E9, all balances and fees return to their pre-E7 values": refused

Partly true, and the true part depends on a choice the rules don't make. Refused because, as stated, it is not true of an append-only ledger, nor of any system that makes decisions in real time.

- **What does return:** each day's closing balance (Days 2–5 are back to 250.00, 650.00, 465.00, 465.00), and the net fees, because this ledger refunds fees once the day they charged for is no longer negative ([AMBIGUITIES.md](AMBIGUITIES.md) item 6). Interest also returns, through adjustments, to 1.03.
- **What does not return:**
  - **The record.** Append-only means E7, the three fees and the reversals all stay in the ledger. The state is equivalent, not identical. "Return to pre-E7 values" would require deleting entries, which the rules forbid.
  - **The fees, under the other policy.** If fees stand once charged (a defensible policy for a customer-caused debit), the 75.00 is never returned. The criterion silently assumes a refund policy.
  - **Auth-B.** It was declined on Day 5 against −155.00, a balance that only existed because of E7. After E9, without E7, it would have been approved. The decline was already sent to the merchant, and a ledger reversal can't recall it. Available after Day 6 is 466.03; without E7 it would be 376.03, with a 90.00 hold.
- **Tests:** criterion 6 in `test/criteria.test.ts` asserts what does and doesn't return. The literal reading is the deliberately failing test, `test/failing/reversal-restores-state.test.ts` (`pnpm test:failing`), which fails on Auth-B.

### 7. "The three BHD instalments are 3.334 each": refused

3 × 3.334 = 10.002, so the account would receive 0.002 BHD that was never sent.
The split has to be exact, so it is 3.334 + 3.333 + 3.333 = 10.000. "Equal" can't be met at 3 decimal places, and conserving money comes first.

### 8. "If the rounded daily accruals don't sum to the capitalized total, the remainder is discarded": refused

The rules require the rounded daily accruals to sum exactly to the capitalized total. A remainder can only exist if the capitalized amount was computed some other way, for example by rounding the raw total once (1.018 → 1.02 instead of 1.03), or by never adjusting for back-valued entries (0.84). Either is a bug, and discarding the difference would hide it while under- or overpaying the customer.

Instead the capitalized total is, by construction, the sum of the interest journal, and the adjustments keep every day equal to its rounded accrual on the final balance. Before posting, the code checks that the two agree and **stops with an error** if they don't. Discarding is never an option.

---

## Approaches dropped along the way

In the order they happened. Times are in [WORKLOG.md](WORKLOG.md).

### The first toolchain: zero dependencies, `node:test`

The first build used plain TypeScript on Node with the built-in test runner, and no dependencies. After the skeleton and the money module, the repository was restarted from zero on the current toolchain: Effect, oxlint with tsrs, oxfmt, vitest, all pinned through mise and pnpm.
The design was not the problem, and the decisions carried over unchanged. The restart was a deliberate choice of a stricter, modern toolchain before the code grew. In practice the main gain is Effect's typed error channel: settlement failures, reversal failures and invalid amounts are part of the domain, and the compiler checks that each one is handled and reported. That first attempt's commits are not in this history; the restart is recorded in the WORKLOG.

### Fees stand after a reversal

The first pass over criterion 6 assumed the fees stay: they were correct when charged, and append-only seemed to argue against touching them.
Dropped because append-only forbids changing entries, not adding new ones; a FEE_REVERSAL is a new entry. And keeping the fees charges the customer 75.00 for a debit the bank withdrew. See [AMBIGUITIES.md](AMBIGUITIES.md) item 6.

### Interest accruals without adjustments

Recording each day's interest at close and summing at the end gives 0.84 for ACC-001. It was the obvious first model.
Dropped during the hand calculation: E7 and E9 change past balances, so the locked accruals stop matching the days they're for. Day 5's accrual of 0.00, on −230.00, is wrong once Day 5 is restated to 465.00. Replaced by locked accruals plus dated adjustments (1.03). A test keeps the 0.84 trap pinned.

### The failing test as first planned

The plan was for the failing test to show that fees do not return after E9 (criterion 6).
Once the fee-refund rule was in, that test passed: balances, fees and interest all return. Looking for what truly doesn't return led to Auth-B's decline, which is the more important finding, so the failing test is about Auth-B.

### The engine as one large change

The engine was first drafted as a single piece covering intake, authorizations, reversals, fees, interest, capitalization and restatements.
It was rebuilt in seven stages, each committed with its own tests. Each rule could then be checked against the hand calculation on its own, and later stages show which earlier tests they had to update (and why).

### Human-readable `detail` strings in the engine

The engine first produced description strings alongside its results. They printed raw minor units ("25000") and mixed formatting into the domain code.
Removed: the engine returns structured data only, and `src/report.ts` formats it.

### A capitalization test that proved nothing

One drafted test only re-added the same journal the engine sums. Dropped in favour of the invariant check inside `#capitalize`, which compares against an independent recomputation and throws on mismatch, plus the end-to-end tests that pin 1.03 and 0.008.

### `divRoundHalfUp` as floor((2n + d) / 2d)

The first rounding function computed `Math.floor((2 * n + d) / (2 * d))`. That is correct on paper, but in JavaScript `2n + d` stops being exact once it passes 2^53. A property test aimed at the top of the safe integer range found it, and shrank it to `divRoundHalfUp(MAX_SAFE_INTEGER, 1)`, which returned 2^53. Replaced with quotient and remainder, which stay exact. No amount in the stream comes close, so no printed number changed.

### A fixed seed for property tests

The plan was to fix the random seed so every run tests the same cases. Dropped once the tests ran: the general rounding property passed on one run and caught the bug on the next, only because the inputs changed. A failure still prints a replay token that reproduces it exactly, so a random seed costs no reproducibility.

### A muddled authorization property

The first version read the available balance before submitting the event. But submitting can first close days, and closing books fees, so it compared against the wrong number. Rewritten to close those days explicitly, then check the approval rule against the available balance at the moment of decision.

### A back-value horizon that moved value dates

To bound the work at each close, I added a horizon: value days older than N days were "locked", and an entry dated into a locked day was booked on the first open day instead. It worked, and the replay was unchanged at N = 4. But at N = 2 it showed its cost: E9 could no longer undo E7 on Day 3, so Day 3 stayed at 30.00 and the customer got 0.78 of interest instead of 1.03, with nothing on record saying why.

I then checked what real cores do, and dropped it:

- **They never move the value date.** Oracle FLEXCUBE has a "Back Value Days" limit, and beyond it the bank chooses to block the entry, post it with a logged override, or not check ([Branch Parameters](https://docs.oracle.com/cd/E94300_01/html/CS/CS02_D.htm)).
- **They bound the work differently.** Value-dated balances are kept as deltas, and only back-valued entries trigger recalculation from their value date (Temenos T24 `ACCT.ACTIVITY`; [Finacle](https://img1.wsimg.com/blobby/go/66699ca7-1f87-4fc2-be65-53fdcc50073b/downloads/Finacle%20Handbook.pdf?ver=1681541245834); [FLEXCUBE interest](https://docs.oracle.com/cd/G27840_01/RHTML/Int_Chargs/Responsive%20HTML5/Int_Chargs/IC09_Int_Apli/IC09_Int_Apli.htm)).

So the limit became part of the back-valuation control (error / override / ignore), and the close now re-checks only from the earliest value day touched since the last close. See [AMBIGUITIES.md](AMBIGUITIES.md) item 37.

### A wrong number in the hand calculation

Not an approach, but a correction worth recording. The hand calculation had Auth-B deciding against −205.00, as if Day 2's and Day 4's fees were already booked. Fees are booked at close, after E8, so the real figure is −155.00. The decision (declined) is the same. Found when the engine disagreed with the notes.

### Considered at design time, never built

These never reached code, so they are not mid-build changes, but they are real alternatives that were weighed.

#### Re-sorting the stream by day

Sorting the events by day would process E10 on Day 5. Not chosen because the stream is to be replayed in the given order, and processing an event before it arrives is not something a real ledger can do. E10 goes through the late-arrival path instead.

#### Fee value-dated to the processing day

Booking each fee with the processing day as its value date (E7's fees all on Day 5). Not chosen because then the fee no longer sits on the day it charges for, can't be checked against that day's balance, and so can't be refunded when that day is restated.
