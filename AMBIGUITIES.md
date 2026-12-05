# AMBIGUITIES

Every point where the rules or the event stream allow more than one reading, the reading chosen, and why.
Each entry gives the question, the alternatives, the choice, and what changes if you pick differently.
Where a choice shows up in the output or a test, the entry says where.

Terms used throughout:

- **Booking day:** the processing day on which the ledger learns of an entry.
- **Value day:** the day the entry counts for when balances are computed.
- **"As known at end of Day K":** only entries booked on or before Day K.

---

## Overdraft fees

### 1. What "the day assessed" means for a fee's value date

> Fee "assessed once per day per account when that day's closing ledger balance … is negative. Booked with value_date equal to the day assessed."

- **Reading A:** the day assessed is the day whose balance is negative. A fee for Day 2's overdraft is value-dated Day 2, even if it is discovered and booked on Day 5.
- **Reading B:** the day assessed is the processing day on which the assessment runs. E7's Day 2 overdraft, discovered on Day 5, would get a fee value-dated Day 5.
- **Chosen: A.** "That day's closing balance" ties the fee to the day being tested, and criterion 2 itself speaks of a fee "assessed, on Day 2", although no processing on Day 2 could have known about E7. Under B a fee would sit on a different day from the overdraft it charges for, and could never be refunded by restating that day.
- **Shows up:** the Day 5 report books three fees with `value Day 2`, `value Day 4` and `value Day 5`. Fee entry ids carry both days: `FEE:ACC-001:value-day-2:booked-day-5`.

### 2. When fees are assessed: at day close, not when an event arrives

- **Alternatives:** charge a fee as soon as an entry makes a day negative, or test every day once, at the processing day's close.
- **Chosen: at close.** "Closing ledger balance" only exists once the day is closed. Charging intraday would also charge for overdrafts that a later same-day credit cures.
- **Consequence:** when E8 arrives on Day 5, E7 is already booked but its fees are not. Auth-B sees available −155.00, not −205.00 or −230.00. It is declined either way, so this reading doesn't change the outcome here, but it is the number printed in the decline line.

### 3. Back-dated days are reassessed, not just the current day

- **Alternative:** only ever test the current processing day. E7 would then cause a single fee, on Day 5, and Days 2 and 4 would never be charged.
- **Chosen:** at every close, re-check the value days from the earliest one an event touched since the last close, through today, and charge any day that is negative and has no net fee. (Earlier days were checked at a previous close and haven't changed.) Under the rule "assessed when that day's closing balance is negative", a day that turns out to have closed negative should carry a fee, whenever that is learned.
- **Consequence:** E7 causes three fees (value Days 2, 4 and 5). That is why criterion 2 ("exactly one fee") is refused; see [REJECTED.md](REJECTED.md).
- **What the alternative would mean:** the outcome would depend on when the bank happened to learn of an entry, not on what the account's balance was. Two customers with identical value-dated histories would pay different fees.

### 4. Does a day's own fee count in that day's balance test?

- The fee is itself an entry with value day ≤ that day, so read literally, "all entries with value_date ≤ that day" includes it.
- **Chosen: the day's own fee is excluded from its own test.** Otherwise the rule is circular: a day at +10.00 that is charged 25.00 by mistake would close at −15.00 and so "justify" its own fee forever. It could never be refunded. Excluding it makes the test "would this day be negative without its fee?".
- **Code:** `#assessFees` in `src/engine.ts` tests each day on its closing balance minus that day's own net fees (`closing(d) − netFees(d)`).

### 5. Do earlier days' fees count in later days' balances?

- **Chosen: yes.** A fee is an ordinary ledger entry, and the rule says all entries with value_date ≤ that day. Day 2's 25.00 fee is part of Day 3's balance.
- **Consequence:** Day 3, as known at end of Day 5, is 650.00 − 620.00 − 25.00 = **5.00**, not 30.00. Still positive, so no Day 3 fee, but it earns 0.002 → 0.00 interest instead of 0.012 → 0.01. It is also why the fee walk goes day by day in order.
- **Alternative:** test each day on non-fee entries only. That ignores fees the customer has actually been charged and makes the printed "closing ledger" different from the balance the fee was tested on.

### 6. Does reversing E7 also reverse the fees E7 caused?

The most consequential choice in the ledger.

- **Reading A, fees stand:** the fees were correctly charged on the information available, and a reversal undoes E7 only. The customer keeps paying 75.00.
- **Reading B, fees follow the balance:** a fee is owed only while the day it charges for is negative. Once E9 restates Days 2, 4 and 5 to positive, those fees are no longer owed and are refunded.
- **Chosen: B.** Not as a special case for E9: it is the same rule as item 3, run at every close. A fee is charged when a day is negative without one, and refunded with a FEE_REVERSAL when a day with a net fee is no longer negative. E9 is simply the case that exercises the refund.
- **Why:** under A, the customer pays 75.00 for a debit that the bank itself withdrew. The same overdraft, discovered and corrected the same way, would cost the customer only because of timing. A fee that cannot survive the question "was the account actually overdrawn?" is hard to defend to a customer or a regulator.
- **What is not known:** the stream says E9 reverses E7, not why. If E7 was a genuine customer debit later charged back by a merchant, a bank could argue the fees were earned. A production system would carry a reason code on the reversal and let policy decide. This ledger applies the customer-favourable rule throughout.
- **Append-only is kept:** the three FEE entries stay in the ledger, next to three FEE_REVERSAL entries booked Day 6 and value-dated to the original fee days.
- **Shows up:** Day 6 report, `refunded 25.00 value Day 2/4/5`. Criterion 6 in REJECTED.md.

### 7. "Once per day per account" across repeated assessments

A value day can be tested at many closes: in this stream Day 2 is tested at its own close and again at the closes of Days 5 and 6, when E7 and E9 touch it.
"Once" is read as **at most one net fee per value day per account**, whatever the number of assessments. The fee walk checks the net of fees and refunds already booked for that value day before charging again. So Day 5's close charges Day 2's fee, and Day 6's close does not charge it a second time.

### 8. The BHD account has no overdraft fee

- The only fee in the rules is in AED. ACC-002 is a BHD account.
- **Alternatives:** charge AED 25.00 to a BHD account (impossible without a cross-currency entry); convert it at some rate (no rate is given, and inventing one is worse than leaving it out); charge BHD 25.000 (no basis in the rules); or charge nothing.
- **Chosen:** charge nothing, and if a BHD account ever closes a day negative, report `OverdraftFeeNotConfigured` in that day's errors. The gap is then visible instead of silently ignored.
- **In this stream** ACC-002 never goes below 0.000, so the error never appears.

---

## Interest

### 9. Interest on days restated by back-valued entries

Each day's interest depends on that day's closing balance, and E7, E9 and E10 change past closing balances.

- **Reading A, accruals are final:** record each day's accrual when the day closes and never revisit it. ACC-001 would capitalize **0.84**.
- **Reading B, recompute on the final balances:** recompute every day at the end and capitalize the sum, with no record of what was accrued along the way.
- **Chosen: C, lock and adjust.** Each day's accrual is recorded when it closes and never changed. At each later close, every past day from the earliest one an event touched is recomputed on its restated balance, and any difference is recorded as an ADJUSTMENT dated today. This is how core banking systems handle back-valued entries: the daily accrual report stays true as of the day it was produced, and the corrections are visible.
- **Result:** the same total as B (**1.03**) with the audit trail of A. Day 5 records −0.55 for Days 2–4, Day 6 records +0.74 for Days 2–5, plus Day 6's 0.19.
- **Why not A:** 0.84 is not the sum of rounded daily accruals on the account's actual daily balances, so it breaks the exact-sum rule. It underpays the customer 0.19 for Day 5, which was really at 465.00.

### 10. What balance interest is computed on

- **Chosen:** the day's closing ledger balance, as now known, including fees and any back-valued entries.
- **Holds are ignored,** because the rules say "closing ledger balance", and a hold is not in the ledger. Auth-A's 200.00 hold on Days 2–3 does not reduce interest.
- **Fees count:** Day 3's 5.00 (after Day 2's fee) earns 0.002 → 0.00. After E9 and the refunds, Day 3 is 650.00 and earns 0.26 again.

### 11. Day 6: interest before or after capitalization?

- The Day 6 closing balance could include the capitalized interest (466.03) or not (465.00).
- **Chosen: before.** Day 6's 0.19 is computed on 465.00. Otherwise the credit would earn interest on itself, and the amount to capitalize would depend on itself.
- **Consequence:** the printed Day 6 closing ledger is 466.03, but Day 6's interest is on 465.00. Both appear in the Day 6 report.
- This is about interest only. The Day 6 overdraft test does include the credit; see item 35.

### 12. Capitalization entry

One INTEREST credit per account, booked and value-dated Day 6, for the sum of the account's interest journal (accruals plus adjustments).
For ACC-002 that is 0.008 BHD, because E10 made it positive. An account that earned nothing would get no entry (no zero-amount entries).

### 13. Accrued interest is not ledger money until capitalized

Accruals live in a separate append-only interest journal, not the ledger, so they don't change the closing balance or compound before Day 6.
This follows "accruals capitalize as a single credit at end of Day 6": until then they are a liability the bank tracks, not money in the account.

---

## Ordering and timing

### 14. E10: Day 5, listed after E9 (Day 6)

> "Event stream, replayed in this order"

- **Reading A, sort by day:** process E10 on Day 5, before Day 5 closes. ACC-002 closes Day 5 at 10.000 in the Day 5 report.
- **Reading B, replay as listed:** by the time E10 is read, Day 6 has started. E10 is booked on Day 6, value-dated Day 5, and flagged `late`.
- **Chosen: B.** The stream says to replay it in this order. Re-sorting by day would mean pretending we knew about E10 before Day 5 closed, which a real ledger can't do. Late events are the normal case for value-dated entries anyway, so this is the same path E7 takes, just with a different cause.
- **Consequence:** the Day 5 report shows ACC-002 at 0.000. The Day 6 report shows `restated Day 5 closing 0.000 -> 10.000`, a +0.004 interest adjustment for Day 5, and E10 marked `(late: listed for Day 5)`. The final total (0.008 capitalized, 10.008) is the same under either reading, because the adjustment catches up the missed day.

### 15. Processing order within a day

Events within a day are processed in the listed order. It matters on Day 5: E7 comes before E8, so Auth-B is decided after E7 is booked.
Day close (fees, interest) runs after the day's last event.

### 16. "Closing ledger balance" printed per day: as known then, or as known now?

The spec asks for a closing balance per day, but Day 2's closing balance has three values depending on when you ask (250.00, −395.00, 250.00).

- **Chosen:** print both. Each day's section shows the balance as known at its own close, plus `restated` lines for any earlier day that changed. A final view shows every day as known after Day 6.
- **Why:** the per-day view is what the bank actually reported at the time, and the final view is the corrected truth. Showing only one would hide either the restatement or the correction.

### 17. Criterion 1's "evaluated at end of Day 5 and before any fee is assessed"

Read as: all entries booked by end of Day 5 (so E7 is included), before Day 5's close books the fees.
That gives 250.00 − 620.00 = −370.00. A test pins it (criterion 1).

---

## Authorizations and settlements

### 18. Which balance an authorization is decided against

- **Chosen:** the ledger balance as known at that moment, value-dated up to today, minus active holds. E7 was booked earlier on Day 5 with value Day 2, so it counts against Auth-B.
- **Alternative:** the balance as reported at the last close (Day 4: 465.00), under which Auth-B would be approved. Rejected, because the bank knew about E7 when it decided Auth-B, and "available" should mean what is available now.

### 19. An authorization's value_date

E3 and E8 carry value dates, but a hold is not a ledger entry and moves no money, so it has no value date to apply.
Like every event's, it must be a whole day in the window and not after the event's own day (otherwise `OutsideWindow` or `ValueDateInFuture`). Beyond that it plays no part: the decision uses the available balance at that moment, and the hold is placed on the processing day.

### 20. A declined authorization is not an error

The spec asks for "authorization states and errors" separately.
A decline is a normal business outcome of a valid request, so it is a state (`DECLINED`), not an error. Errors are reserved for events that could not be processed at all (Auth-Z). Auth-B appears under Authorizations, and Day 5's Errors section is empty.

### 21. Partial settlement: Auth-A held 200.00, settled 185.00

- **Alternatives:** release the unused 15.00, or keep it held for a possible second settlement (split shipments, some card schemes).
- **Chosen:** a settlement closes the authorization and releases the whole hold. The rules model one settlement per authorization, and a hold kept open for a settlement that never comes would understate the customer's available balance indefinitely.
- **Shows up:** `Auth-A SETTLED on Day 4: held AED 200.00, settled 185.00, released 15.00`; available on Day 4 is 465.00.

### 22. A settlement larger than its hold

Not in the stream. Refused with `SettlementExceedsHold` rather than posted.
In production some merchant types settle above the authorized amount (tips, fuel), within a scheme-defined tolerance. That needs a tolerance rule the spec doesn't give, so the strict reading is used.

### 23. Settlement for an unknown authorization (Auth-Z)

Rejected with `UnknownAuthorization`, and nothing is posted.
This is criterion 4, accepted. In production, a card network can present a settlement without a prior authorization (an offline or force-posted transaction), and the bank may be obliged to pay the network. The realistic handling is to post it to a suspense account for investigation, not to drop it. That needs a suspense account, which the spec doesn't include. See criterion 4 in REJECTED.md.

### 24. A hold that is never settled

The spec notes Auth-B is never settled inside the window. Since it is declined, it places no hold, so the question of holds outstanding at the end of the window doesn't arise.
An approved hold that is never settled expires and is released at the close of `decidedDay + 7` (item 40). If Auth-B had been approved on Day 5, it would still be held through Day 6, so criterion 5's "the hold reduces available balance but not ledger" would hold at the end of the window.

### 25. Settlement value date vs the hold's release

The settlement posts with its own value date (Day 4), and the hold is released on the processing day the settlement arrives.
Because value dates can't be in the future (item 33), the money and the release both count in the available balance from the same moment, so available never double-counts the amount.
A settlement may not be value-dated before its authorization was decided (`SettlementBeforeAuthorization`): money can't move on a day before the decision that allowed it, the same reasoning as for reversals (item 36).

---

## Reversals

### 26. What a reversal reverses, and on which value day

- E9 carries no amount. It is read as a **full** reversal: an equal and opposite REVERSAL entry pointing at E7. Partial reversals are not modelled.
- **Value day:** the reversal uses its own event's value date (Day 2), which matches E7's. If a reversal carried a later value day than its target, the original would stand on the days in between. The engine allows that, because a reversal value-dated to "today" is a real practice. It just doesn't occur here. An _earlier_ value day than the target's is refused (item 36).
- **A split event:** E10-style credits are booked as several entries (`C1-1`, `C1-2`, …). Reversing by the _event_ id (`C1`) reverses every part together, one REVERSAL each (`R1-1`, …), because "reverse that credit" means all of it. Reversing by an _entry_ id (`C1-2`) undoes just that part. If one part was already reversed on its own, reversing the whole event is refused (`AlreadyReversed`) rather than half-done.
- **Refused:** reversing something that doesn't exist on the account, reversing a reversal, settlement, fee or interest entry by an event, reversing the same entry twice, and a reversal value-dated before its target.

### 27. Does a reversal restore "everything"?

Balances, fees and interest are restored, because they are computed from entries.
Decisions are not. Auth-B was declined on Day 5 because of E7, and a reversal on Day 6 cannot un-send that decline. This is the subject of the failing test and of criterion 6 in REJECTED.md.

---

## Amounts and accounts

### 28. Rounding mode

Not specified. Half-up is used; there are no ties in this stream, so half-even would give identical results. See [NUMBERS.md](NUMBERS.md#rounding-half-up-ties-away-from-zero-in-integers).

### 29. "Three equal instalments" of BHD 10.000

Not divisible at 3 decimal places. Split as 3.334 + 3.333 + 3.333 so the total is exact. All three share E10's value day and booking day.
Criterion 7 (3.334 each) is refused; see REJECTED.md.

### 30. Input amounts with extra precision

An amount like "10.0001" BHD is rejected as invalid input (`InvalidAmount`), not rounded. Rounding someone else's amount silently changes money the ledger didn't create.

### 31. Credits and debits are not funds-checked

A DEBIT is a booked event: the money has already moved. So E7 and E2 are booked even when they take the account negative. Only authorizations are approved or declined.
This is why ACC-001 can go to −230.00.

### 32. Opening balances

Both accounts open at zero, so no opening entries are posted.

### 33. Forward-dated entries

An entry with a value day after its booking day is refused (`ValueDateInFuture`). Nothing in the stream needs it, and supporting it would mean showing balances for days that haven't happened yet.

### 34. Days are business days

Day 1 to Day 6 are treated as consecutive processing days. No calendar, weekends or holidays.
Interest is per processing day as the rules state, with no day-count convention (actual/365 etc.).

---

## Found by property testing

These came up while writing property tests over random streams (see [WORKLOG.md](WORKLOG.md)). Neither changes the spec's stream.

### 35. Day 6: is the fee tested before or after interest is capitalized?

The interest credit is value-dated Day 6, so it is part of Day 6's closing ledger balance. The question is whether the Day 6 overdraft test sees it.

- **Reading A, before:** test the overdraft before the interest credit. A Day 6 at −0.20 is charged 25.00, even though 2.00 of interest lands on the same day.
- **Reading B, after:** test it on the balance including the credit. The same day closes at +1.80 and is not charged.
- **Chosen: B.** The first version used A, to keep a single pre-capitalization balance for every end-of-day rule. Changed after looking at what real systems do:
  - [M&T Bank](https://www.mtb.com/personal-banking/checking/understanding-checking-account-transactions) credits interest "at the end of the batch" and posts fees "last". It posts overdraft fees "on the business day after an overdraft occurs", so they are judged on a completed day that includes that day's interest credit.
  - [Mambu](https://docs.mambu.com/docs/automatic-end-of-day-actions/)'s end-of-day jobs run in sequence, with interest application (`LOAN_INTEREST_APPLY`) listed before due-fee application.
  - Neither source states the rule outright. No standard says so; these lean toward B.
  - B is also the literal reading ("closing ledger balance" includes every entry value-dated that day) and the customer-favourable one.
- **Why only Day 6's own fee moves, not the whole fee step.** Each end-of-day step runs after every posting that changes what it reads:
  1. **Fees for earlier days** first. A refund or charge on Day 2 changes every later day's balance, so interest must see it.
  2. **Interest, then capitalization.** The credit is value-dated Day 6, so it changes Day 6 and nothing earlier.
  3. **Day 6's own fee** last, on the balance including the credit.

  There's no loop. A fee is charged only on a day already negative, which earns 0 interest either way, and Day 6 is the last day.

- **The trap: moving every fee check after capitalization changes the stream.** Tried and rejected. E9's fee refunds for Days 2, 4 and 5 would land after interest was capitalized, so interest would be computed with the fees still in place (Day 3 at 625.00 earns 0.25, not 0.26). That capitalizes 0.93 instead of 1.03 and breaks the exact-sum rule.
- **Before Day 6** nothing is posted after the fee step, so the order is unchanged.
- **In this stream** Day 6 is at 465.00 either way; the replay output is identical under A and B. Unit tests pin B on both sides: −0.20 + 2.00 is not charged, and −2.20 + 2.00 is.

### 36. A reversal value-dated before the entry it reverses

The engine first accepted a reversal whose value day is earlier than its target's. The reversal then counted on days when the original did not yet apply, so those days showed a credit that never had a matching debit.
The random streams generate this case. Every property still held, because fees and interest simply follow the resulting balances, but it makes no business sense.

- **Now refused** with `ReversalTargetInvalid` ("value Day 2 is before the target's value Day 3"). Nothing is posted.
- **The same or a later value day is still allowed.** A reversal value-dated to the day it is processed is a real practice: the original stands until then.
- **In this stream** E9 has the same value day as E7 (Day 2), so nothing changes. A unit test pins both sides.

---

## Added with the scale work

### 37. How far back an entry may be value-dated, and what happens beyond that

The spec puts no limit on back-valuation: any day in the window can be restated. A real bank does limit it.

- **Reading A, move the value date:** an entry dated too far back is booked on the earliest allowed day instead. _Built first and then removed._ No core system I found does this, and it quietly changes the economics. With a 2-day limit, E9 could no longer undo E7 on Day 3, and the customer lost 0.25 of interest with nothing on record saying why.
- **Reading B, a limit with an action:** the entry keeps its value date. Beyond the limit it needs a second approval, and without one the bank's chosen action applies: block it, post it with a logged override, or don't check. This is Oracle FLEXCUBE's "Back Value Days" with Error / Override / Ignore.
- **Chosen: B.** See [NUMBERS.md](NUMBERS.md) for the limit used here (0 days, 'override').
- **What a real core does about the work this creates.** It doesn't re-walk history at each close. Value-dated balances are kept as deltas: T24's `ACCT.ACTIVITY` holds balances by value date, and the end-of-day job applies only today's entries to it. Interest is recalculated from a back-value date only when a back-valued entry arrives. This engine does the same: checkpoints per value day, and a close that re-checks only from the earliest value day touched since the last one.
- **Where real cores do lock the past:** at the last interest payout or capitalization. Recomputed interest for a period already paid is not booked back into that period; it is posted in the current period as an adjustment (Finacle dates it at the last interest run date; FLEXCUBE posts it as a consolidated amount on the normal liquidation date). The window here has a single capitalization, at the end, so every adjustment already lands in the open period.
- **Where this engine differs from them, and why:** the cores I found don't automatically re-charge or refund _past days'_ overdraft fees. Fees are charged in the nightly batch on that day's balance, and corrections go through operations or disputes. This engine reassesses past fees because the spec's fee rule is about each day's closing balance, which back-valued entries change (items 3 and 6).

### 38. The back-valuation control on a stream with no approvals

A back-valued entry needs a second approval (maker-checker). The spec's events carry no approver, so:

- **'error'** would reject E7, E9 and E10 as `BackValueBeyondLimit`, and nothing the spec asks about would happen.
- **Chosen: 'override'** for the replay. The entries are posted as the spec intends, and each one is flagged on its day's control report (`beyond limit: OVERRIDE, NO SECOND APPROVAL`). 'error' and 'ignore' are unit-tested.
- **Approving after a refusal.** Under 'error', a refusal for want of approval doesn't spend the event id. The checker's approval is sent as the same event with `approval` added, and it goes through under the same id.
- **What counts as back-valued:** any entry whose value day is before its booking day. That includes E10: it is late, so it is booked on Day 6 with value Day 5. Authorizations are excluded; they post no entries.

### 39. "Decisions this entry would have flipped": how far to recompute

For each back-valued entry, the control report lists authorizations that were decided _before_ the entry was known, on a day the entry now counts for, and whose decision would differ.

- **First order only:** the check adds the entry's own amount to the available balance recorded at decision time. It ignores the fees the entry causes and other entries that arrived since. A full replay of the alternative history would catch more, at the cost of re-running the past for every back-valued entry. For an operations queue, first order is enough to find the cases worth a look.
- **"Before it was known"** follows from when the report is built: at the moment the entry is booked, so every decision that exists then was made without it. A decision made later, even the same day, already counted the entry and is never listed. Auth-B on Day 5 came after E7 that day, so E7 doesn't list it; E9 on Day 6 does.
- **In this stream:** E7 flips Auth-A (approved on Day 2 with 50.00 left; 50.00 − 620.00 = −570.00), and E9 flips Auth-B (declined on Day 5; −245.00 + 620.00 = 375.00). Auth-A was already settled, so for E7 the flag means the bank approved a payment the customer could not afford: credit exposure, not a customer complaint.

### 40. When a hold expires, and what a settlement after that means

The spec's rules don't mention expiry. Card networks do: an issuer may keep an unsettled hold only for a limited time. About 7 days for a Mastercard final authorization and 30 for a pre-authorization; 5 days for most Visa card-present purchases, 10 for card-absent, and 30 for lodging and rentals ([PayKings](https://paykings.com/blog/card-authorization-hold-time-limits/), [Payments & Risk](https://paymentsandrisk.com/docs/payments/reference/auth-windows/)).

- **Chosen: one setting, `holdExpiryDays` (7 for the spec's stream).** The hold is released at the close of `decidedDay + 7`, with status EXPIRED. A bank would vary this by network, merchant type and authorization type; one number is enough to model the behaviour. See NUMBERS.md for why 7 and what shorter values would do.
- **A settlement that arrives after expiry (a late presentment):**
  - **Reading A, reject it** as if the authorization were gone. But the merchant presented a transaction the bank approved, and the issuer generally still owes the network.
  - **Reading B, post it and flag it.** The money moves as presented. There is no hold left to release, and the authorization is marked SETTLED with `latePresentment` for operations to review. The issuer may have lost some dispute rights, but that is a separate process.
  - **Chosen: B.** A late presentment larger than the original hold is still refused, as for any settlement (item 22).
- **In this stream** nothing expires: Auth-A is settled two days after approval, and Auth-B is declined.

### 41. The same event id arriving twice

The spec's stream has unique ids, and the rules don't say what a repeated one means. Payment messages do get delivered more than once (a network retry, a resend after a timeout, a file uploaded twice), so the engine needs an answer.

- **Reading A, process it again:** double-posts a retried credit or settlement. Not acceptable for money.
- **Reading B, reject any repeated id:** safe, but a genuine retry then shows up as an error, and the sender can't tell "you already have it" from "something is wrong".
- **Reading C, idempotent:** the same event again gets the original outcome back and posts nothing. A _different_ event under a used id is a conflict, rejected with `DuplicateEventId`.
- **Chosen: C,** which is how payment APIs and card networks treat a message id.
  - "The same event" means identical content (compared on a canonical form).
  - A resend of a rejected event gets the same rejection, not a second attempt and not a second error. The first answer stands. The exception is a rejection that doesn't spend the id: malformed input (bad dates, a reserved id), an event too old to check, an id clash, or a back-valued entry refused for want of approval. Those are re-checked each time, so a corrected or approved version can still go through, and each attempt is reported.
  - Two related clashes are rejected with typed errors instead of crashing: an authorization id reused under a new event id (`AuthorizationIdReused`), and an event id equal to an existing entry id, such as an instalment's `C1-2`.
- **What is remembered:** a SHA-256 of the event's canonical form, the outcome status, any error and the day. Not the event itself; the hash is enough to tell a resend from a conflict.
- **The cut.** Every incoming event checks this map, so unlike ledger entries it can't just be left to grow. Ids are remembered for `idempotencyRetentionDays` (7 here). An event dated before the cut is refused as too old (`EventTooOld`), and that check comes _before_ the resend check. So the answer is the same whether an old id is still remembered or has been archived, which is what makes archiving below the cut safe. A database version would archive or drop key partitions older than the cut; this in-memory engine applies the rule but drops nothing.
- **In this stream** every id is unique, so nothing changes.
