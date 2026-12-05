# NUMBERS

Every constant in the code, and why it has that value rather than half of it (or any other nearby value).
Some values come straight from the rules. For those, the question is how the value is represented and what would change if it were different.
The rest are choices made here. For those, the question is why this choice and not the alternative.

Amounts are written in currency units (AED 25.00), but the code stores **integer minor units**: fils for AED, thousandths (fils) for BHD. `2_500` in the code is AED 25.00.

## Constants from the rules

### Overdraft fee: AED 25.00 → `overdraftFee: { AED: 2_500 }` (`src/stream.ts`)

- **Representation:** 2500 fils, an integer. Not `25`, which would be AED 0.25 in minor units, and not `25.0` as a float.
- **Why not half (AED 12.50)?** The rules fix it at 25.00, so 25.00 is not a choice. What is worth knowing is how sensitive the outcome is to it:
  - With 12.50, the same three days are charged (value Days 2, 4 and 5). Day 3 would close at 17.50 instead of 5.00, still positive.
  - The count only changes **above 30.00**. Day 3 closes at 30.00 before Day 2's fee is carried in (650.00 − 620.00), so a fee over 30.00 would push Day 3 negative and add a fourth fee.
  - So the three-fee result, and the refusal of criterion 2, depend on the fee being at most 30.00. At 25.00 the margin is 5.00, which is exactly the Day 3 closing balance in the Day 5 report.
- **Only AED has a fee.** The rules give the fee in AED, and the BHD account never goes negative here. A BHD fee is not invented; see [AMBIGUITIES.md](AMBIGUITIES.md#8-the-bhd-account-has-no-overdraft-fee).

### Daily interest: 0.04% → `dailyInterest: { numerator: 4, denominator: 10_000 }`

- **Representation:** an exact fraction 4/10000, applied in integer arithmetic. Not the float `0.0004`, which has no exact binary representation, so `46500 * 0.0004` is not guaranteed to come out as exactly 18.6 before rounding.
- **Why not half (0.02%)?** Again fixed by the rules. At half the rate, ACC-001 would capitalize 0.50 instead of 1.03 (0.05 + 0.05 + 0.13 + 0.09 + 0.09 + 0.09) and ACC-002 0.004 instead of 0.008. No rounding tie would appear at either rate.
- **Per day, simple, not compounded.** The rate is applied to each day's closing balance. Accrued interest is not in the ledger until Day 6, so it earns nothing before then.

### Currency precision: AED 2 decimal places, BHD 3 → `EXPONENT` (`src/money.ts`)

- From the rules: "AED is 2 decimal places, BHD is 3. Amounts stored and rounded to their own precision."
- Every stored amount is a real, payable amount. There is no hidden extra precision: Day 3's restated interest of 0.002 AED rounds to 0.00 and is gone, rather than being carried in a 4-decimal buffer.
- One decimal less (AED 1 place) could not represent 0.19 or 1.03. One more (AED 3 places) would store amounts that can't be paid.
- `parse` **refuses** an amount with more decimal places than the currency allows ("10.0001" BHD). It does not round it, because an input amount that doesn't fit the currency is bad data, not a rounding question.

### Window: Day 1 to Day 6 → `FIRST_DAY = 1`, `lastDay: 6`

From the rules. Events dated outside the window are rejected (`OutsideWindow`). Capitalization happens at the close of `lastDay`.

### E10 instalments: 3

From the event ("posted as three equal instalments"). How 10.000 is split three ways is a choice; see below.

### Thresholds: `< 0` for fees, `>= 0` for approval, `> 0` for interest

All three are the rules' own wording, not choices:

| Rule                                                           | Code          | Exactly at 0.00 |
| -------------------------------------------------------------- | ------------- | --------------- |
| Fee when the closing balance "is negative"                     | `balance < 0` | no fee          |
| Approve if available after the hold "remains at or above zero" | `after >= 0`  | approved        |
| Interest on "positive balances only"                           | `closing > 0` | no interest     |

Nothing in the stream lands exactly on 0.00, so each boundary has its own test: `decide` approves a 200.00 hold against 200.00 available; a day closing at 0.00 is not charged a fee while one at −0.01 is; and a day at −100.00 earns no interest while 25.00 earns 0.01. For interest, exactly 0.00 can't tell `> 0` from `>= 0` apart (0 × rate is 0 either way), so the test that matters is the negative day: without the guard it would be charged −0.04.

## Choices made here

### Rounding: half-up (ties away from zero), in integers

- **Interest is computed by `mulDivRoundHalfUp(balance, 4, 10000)`:** multiply in BigInt, then round half-up. `divRoundHalfUp(n, d)` is the same rounding for an already-multiplied numerator: take the quotient q and remainder r of |n| / d, and round up when r ≥ d − r (at least half). All integer arithmetic, exact for every safe integer. Example: Day 4's interest is 46500 × 4 / 10000 = 186000 / 10000, which gives q = 18 and r = 6000 ≥ 4000, so 19 fils = 0.19.
- The first version computed floor((2n + d) / 2d). That is the same formula on paper, but it is off by one once 2n + d passes 2^53, the limit of exact integers in a JavaScript number. A property test found it (see [WORKLOG.md](WORKLOG.md)); no amount in this stream comes anywhere near that limit.
- **Why half-up and not half-even (banker's rounding)?** The rules don't name a mode. Half-up is the common convention for customer-facing amounts and is what a customer checking by hand would expect. Half-even removes a small upward bias over millions of roundings, which matters for a bank's books at scale, not for one account over six days.
- **Does the choice change anything here?** No. A tie needs a fractional part of exactly .5 fil. The raw daily accruals in this stream are 10, 10, 26, 18.6, 18.6, 18.6 and 0.2 fils for AED, and 4 for BHD, so none is a tie. Both modes give identical numbers. This is stated so nobody has to take it on trust: the test for `divRoundHalfUp` includes explicit tie cases.
- **Only interest is ever rounded.** Every other amount comes in at currency precision, and the instalment split is exact (below).
- **Interest uses `mulDivRoundHalfUp(balance, 4, 10000)`,** the same rounding computed in BigInt, so `balance × 4` can't overflow however large the balance.

### Instalment split: leftover units go to the first part(s)

- 10.000 BHD = 10000 fils; 10000 / 3 = 3333 remainder 1. `split` gives the 1 to the first part: **3.334 + 3.333 + 3.333 = 10.000**.
- "Three equal instalments" can't be met exactly at 3 decimal places. The sum has to be exact, because the account received 10.000, not 10.002 (3 × 3.334) or 9.999 (3 × 3.333). Equal is the part that gives.
- **First, not last?** All three parts have the same value day and are booked at once, so it changes no balance or interest. First is the convention that pays the customer the extra unit soonest when instalments do have different dates.

### Interest is rounded per day, not once at the end

The rules require the "rounded daily accruals" to sum exactly to the capitalized total, so each day is rounded on its own. Rounding once at the end would give different numbers:

|                                                         | ACC-001                                            |
| ------------------------------------------------------- | -------------------------------------------------- |
| Raw daily amounts on the final balances                 | 0.10 + 0.10 + 0.26 + 0.186 + 0.186 + 0.186 = 1.018 |
| Round once at the end                                   | 1.02                                               |
| **Sum of rounded daily accruals (what is capitalized)** | 0.10 + 0.10 + 0.26 + 0.19 + 0.19 + 0.19 = **1.03** |

### Back-value limit: `backValueDays: 0`, `beyondLimit: 'override'` (`src/stream.ts`)

Modelled on Oracle FLEXCUBE's "Back Value Days" branch parameter: how many calendar days back an entry may be value-dated as normal, and what happens beyond that. Error blocks the entry; Override posts it and logs the override; Ignore doesn't check ([FLEXCUBE Branch Parameters](https://docs.oracle.com/cd/E94300_01/html/CS/CS02_D.htm), [Data Entry guide](https://docs.oracle.com/cd/G41973_01/PDF/Core/DE.pdf)). Here a second approval (maker-checker) lets an entry through beyond the limit in any mode.

- **0 days:** every entry value-dated before its booking day is beyond the limit and needs a second approval. Half of 0 is still 0, so the real question is "why not 1 or more?". In this stream E10 is one day back, E7 three and E9 four. Any limit below 1 catches all three; 1 would let E10 through. A bank sets this per channel and per direction (FLEXCUBE funds transfers have separate debit and credit limits). Card-scheme presentments, which are routinely a day or two behind, would get a higher limit than manual postings.
- **'override', not 'error':** the stream's events carry no approvals. 'error' would reject E7, E9 and E10, which changes every number the spec asks about. So the replay posts them and flags each one (`beyond limit: OVERRIDE, NO SECOND APPROVAL`) on its day's control report. Unit tests cover 'error' and 'ignore'.
- **The value date is never moved.** An earlier version moved entries dated past a "horizon" to the first open day. It was dropped because no core system I found does that; see [REJECTED.md](REJECTED.md).

### Hold expiry: 7 days → `holdExpiryDays: 7` (`src/stream.ts`)

- **Why 7:** it is Mastercard's limit for a final authorization and a common issuer default. Visa uses 5 days for most card-present purchases, 10 for card-absent, and 30 for lodging and rentals, as Mastercard does for pre-authorizations ([AMBIGUITIES.md](AMBIGUITIES.md) item 40).
- **Why not half (3)?** In this stream it makes no difference, and neither does 2. Auth-A is approved on Day 2 and settled on Day 4, two days later; Auth-B is declined.
- **Only an expiry under 2 days changes the output.** With 1 day, Auth-A expires at Day 3's close, so Day 3 shows 650.00 available instead of 450.00. Its Day 4 settlement is then a flagged late presentment. The ledger is unchanged, because the settlement still posts 185.00.
- **That is the real risk of an expiry that is too short:** the customer is shown, and can spend, money already promised to a merchant. Too long has the opposite cost: money held for a transaction that will never come.

### Most instalments per credit: 12 → `MAX_INSTALMENTS` (`src/engine.ts`)

- **Why 12:** a year of monthly parts, the largest split a real credit would plausibly need. E10 uses 3. Above the cap a credit is refused (`InvalidAmount`).
- **Why not half (6)?** Six would also cover this stream. The cap is a sanity bound, not a business rule: without one, a single credit with 200,000 instalments wrote 200,000 entries. Any value from 3 to a few dozen would serve.

### Largest single event amount: 10^13 minor units → `MAX_EVENT_MINOR` (`src/engine.ts`)

AED 100 billion or BHD 10 billion in one event; anything larger is refused with `InvalidAmount`.

- **Why this value:** far above any real card payment or transfer, and far below the 2^53 limit of exact integers in a JavaScript number. So even the sum of hundreds of maximum-size events stays exact.
- **Why not half?** Half (AED 50 billion) works just as well. The value only has to sit between "larger than anything real" and "small enough that sums stay exact", and that range is wide. Without any ceiling, a single AED 30 trillion credit was accepted and then crashed the close (WORKLOG, 2026-12-05).

### Idempotency retention: 7 days → `idempotencyRetentionDays: 7` (`src/stream.ts`)

How long event ids are remembered to recognise resends. Events dated before `today − 7` (the idempotency cut) are refused as too old (`EventTooOld`). That is what would let a database archive ids before the cut without a late resend ever being processed twice.

- **Why 7:** long enough to cover any realistic redelivery delay (a network retry, a resent file). The cut tests the event's own date, not its authorization's age, so a settlement dated recently is accepted however old its authorization is: a late presentment is never refused as too old.
- **Why not half (3)?** No difference in this stream, and none at 1 either. The latest event in the stream is E10, listed for Day 5 and processed on Day 6: one day late.
- **Only 0 changes the output:** E10 would be refused as too old, and ACC-002 would end at 0.000 instead of 10.008.
- **The trade-off:** too short refuses genuine late messages; too long keeps more ids in the hot set that every incoming event has to check.

### No opening-balance entries

Both accounts open at 0.00 / 0.000, so there is nothing to post. A non-zero opening balance would be an ordinary CREDIT or DEBIT value-dated Day 1.

### Toolchain versions

Node 26.14.0, pnpm 12.26.0, nub 0.11.3 (in `mise.toml`) and every npm dependency are pinned to exact versions. That way the replay output and test results are reproducible from a fresh clone. "Half" doesn't apply to these, but the pinning is deliberate: no `^` or `~` ranges.

## Derived numbers, and where each comes from

ACC-001 (AED):

| Number                             | Derivation                                                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 250.00                             | Day 1: 1200.00 − 950.00                                                                                             |
| 50.00                              | Auth-A on Day 2: available 250.00 − 200.00 hold, ≥ 0, so approved                                                   |
| 650.00                             | Day 3: 250.00 + 400.00 (the hold doesn't touch the ledger)                                                          |
| 465.00                             | Day 4: 650.00 − 185.00 settled; the remaining 15.00 of the hold is released                                         |
| −370.00                            | Day 2 as known at end of Day 5, before fees: 250.00 − 620.00 (E7)                                                   |
| −155.00                            | Available when E8 arrives on Day 5: 465.00 − 620.00, no holds. Fees are only booked at close, after E8              |
| −245.00                            | −155.00 − 90.00, so Auth-B is declined                                                                              |
| −395.00 / 5.00 / −205.00 / −230.00 | Days 2–5 as known at end of Day 5: −370.00 − 25.00; then + 400.00; then − 185.00 − 25.00; then − 25.00              |
| −180.00                            | Day 4 before its own fee (5.00 − 185.00): negative, so charged                                                      |
| 75.00                              | Three fees charged at Day 5's close, all refunded at Day 6's close                                                  |
| 0.10, 0.10, 0.26, 0.19             | Interest accrued Days 1–4 (0.19 is 0.186 rounded)                                                                   |
| −0.55                              | Day 5 adjustments: Days 2, 3, 4 restated to −395.00, 5.00 (0.002 → 0.00), −205.00                                   |
| +0.74                              | Day 6 adjustments: Days 2, 3, 4 back to 0.10, 0.26, 0.19, plus Day 5 (now 465.00) 0.19                              |
| 0.19                               | Day 6 accrual on 465.00, before capitalization                                                                      |
| **1.03**                           | 0.65 − 0.55 + 0.74 + 0.19. Equals the sum of rounded daily accruals on the final balances                           |
| 0.84                               | What naive accruals would give without adjustments: 0.10 + 0.10 + 0.26 + 0.19 + 0.00 + 0.19. Wrong; see REJECTED.md |
| **466.03**                         | Day 6 closing: 465.00 + 1.03                                                                                        |

ACC-002 (BHD):

| Number                | Derivation                                                                                     |
| --------------------- | ---------------------------------------------------------------------------------------------- |
| 3.334 / 3.333 / 3.333 | E10 split exactly                                                                              |
| 0.004                 | Day 5 adjustment (Day 5 restated 0.000 → 10.000 when E10 arrives late): 10.000 × 0.0004, exact |
| 0.004                 | Day 6 accrual on 10.000                                                                        |
| **0.008**             | Capitalized                                                                                    |
| **10.008**            | Day 6 closing                                                                                  |
