// Turns the engine's structured day reports into the printed output.
// Formatting only: every number here was computed by the engine.

import type { Authorization } from './authorizations.ts';
import type { AccountDayReport, DayReport, Engine, EngineError, EventOutcome } from './engine.ts';
import type { Account, Day, Entry } from './ledger.ts';
import { type Currency, format, type Minor } from './money.ts';

/** Currency of each account id. An id the config doesn't know is a bug, so it throws. */
function currencyLookup(accounts: ReadonlyArray<Account>): (id: string) => Currency {
  const byId = new Map(accounts.map((a) => [a.id, a.currency]));
  return (id) => {
    const currency = byId.get(id);
    if (currency === undefined) throw new Error(`unknown account ${id} in a report`);
    return currency;
  };
}

/** "1 day back", "3 days back". */
const daysBack = (n: number): string => `${n} day${n === 1 ? '' : 's'} back`;

const money = (amount: Minor, currency: Currency): string =>
  `${currency} ${format(amount, currency)}`;

function describeEvent(outcome: EventOutcome, currencyOf: (id: string) => Currency): string {
  const { event } = outcome;
  const what =
    event._tag === 'Reversal'
      ? `REVERSAL of ${event.target}`
      : event._tag === 'Authorization' || event._tag === 'Settlement'
        ? `${event._tag.toUpperCase()} ${event.authId} ${event.currency} ${event.amount}`
        : `${event._tag.toUpperCase()} ${event.currency} ${event.amount}`;
  const late = outcome.late ? `  (late: listed for Day ${event.day})` : '';
  const resent =
    outcome.duplicateOf === undefined
      ? ''
      : `  (resend: already processed on Day ${outcome.duplicateOf}; nothing posted)`;
  const parts =
    outcome.entries.length > 1
      ? `  as ${outcome.entries.map((e) => format(e.amount, currencyOf(e.account))).join(' + ')}`
      : '';
  return `  ${event.id.padEnd(4)} ${event.account}  ${what}, value Day ${event.valueDay}  -> ${outcome.status}${parts}${late}${resent}`;
}

function describeError(error: EngineError): string {
  switch (error._tag) {
    case 'UnknownAccount':
      return `unknown account ${error.account}`;
    case 'CurrencyMismatch':
      return `${error.account} is ${error.expected}, event is in ${error.got}`;
    case 'UnknownAuthorization':
      return `settlement references ${error.authId}, which was never authorized; nothing posted`;
    case 'AuthorizationNotOpen':
      return `settlement references ${error.authId}, which is ${error.status}`;
    case 'AuthorizationAccountMismatch':
      return `${error.authId} belongs to ${error.authAccount}, not ${error.settlementAccount}`;
    case 'SettlementExceedsHold':
      return `settlement for ${error.authId} is larger than its hold`;
    case 'SettlementBeforeAuthorization':
      return `settlement for ${error.authId} is value-dated Day ${error.valueDay}, before the authorization (Day ${error.decidedDay}); nothing posted`;
    case 'ReversalTargetInvalid':
      return `cannot reverse ${error.target}: ${error.reason}`;
    case 'AlreadyReversed':
      return `${error.target} was already reversed by ${error.by}`;
    case 'EventTooOld':
      return `${error.eventId} is dated Day ${error.day}, before the idempotency cut (Day ${error.cutDay}): too old to accept; nothing posted`;
    case 'DuplicateEventId':
      return `${error.eventId} is already the id of ${error.clashesWith === 'event' ? 'a different event' : 'a ledger entry'} (Day ${error.firstDay}); nothing posted`;
    case 'AuthorizationIdReused':
      return `${error.eventId} reuses ${error.authId}, which was already decided; nothing posted`;
    case 'BackValueBeyondLimit':
      return `${error.eventId} is value-dated Day ${error.valueDay}, ${daysBack(error.bookingDay - error.valueDay)}, beyond the ${error.backValueDays}-day limit, without a second approval; nothing posted`;
    case 'ValueDateInFuture':
      return `${error.eventId} is value-dated Day ${error.valueDay}, after its booking day ${error.bookingDay}`;
    case 'WindowClosed':
      return `${error.eventId} arrived after the last day closed; nothing posted`;
    case 'MalformedEvent':
      return `${error.eventId === '' ? '(no id)' : error.eventId} is malformed: ${error.reason}; nothing posted`;
    case 'ReservedEventId':
      return `${error.eventId} uses the id prefix "${error.prefix}", reserved for entries the engine writes; nothing posted`;
    case 'OutsideWindow':
      return `${error.eventId} has ${error.field === 'day' ? 'day' : 'value day'} ${error.value}, not a whole day in the window; nothing posted`;
    case 'OverdraftFeeNotConfigured':
      return `${error.account} negative on Day ${error.valueDay}, but no overdraft fee is defined in ${error.currency}`;
    case 'InvalidAmount':
      return `amount "${error.text}" is not a valid ${error.currency} amount: ${error.reason}`;
  }
}

function describeAuthorization(auth: Authorization, currency: Currency): string {
  const held = money(auth.held, currency);
  if (auth.status === 'DECLINED') {
    const before = auth.availableAfter + auth.held;
    return `  ${auth.authId}  DECLINED on Day ${auth.decidedDay}: available ${format(before, currency)} - ${format(auth.held, currency)} = ${format(auth.availableAfter, currency)} < 0`;
  }
  if (auth.status === 'EXPIRED') {
    return `  ${auth.authId}  EXPIRED on Day ${auth.expiredDay}: approved on Day ${auth.decidedDay}, never settled; hold ${held} released`;
  }
  if (auth.status === 'SETTLED' && auth.latePresentment) {
    return `  ${auth.authId}  SETTLED on Day ${auth.settledDay} after its hold expired on Day ${auth.expiredDay ?? '?'}: ${format(auth.settledAmount, currency)} posted (LATE PRESENTMENT, flagged)`;
  }
  if (auth.status === 'SETTLED') {
    return `  ${auth.authId}  SETTLED on Day ${auth.settledDay}: held ${held}, settled ${format(auth.settledAmount, currency)}, released ${format(auth.released, currency)}`;
  }
  return `  ${auth.authId}  APPROVED on Day ${auth.decidedDay}: hold ${held} active, available after hold ${format(auth.availableAfter, currency)}`;
}

function describeFee(entry: Entry, currency: Currency): string {
  const label = entry.kind === 'FEE' ? 'fee     ' : 'refunded';
  return `${label} ${format(Math.abs(entry.amount), currency)} value Day ${entry.valueDay}`;
}

function describeAccount(a: AccountDayReport): string[] {
  const c = a.account.currency;
  const lines = [
    `${a.account.id} (${c})  closing ledger ${format(a.closing, c)}  holds ${format(a.activeHolds, c)}  available ${format(a.available, c)}`,
  ];
  for (const r of a.restated) {
    lines.push(
      `  restated   Day ${r.valueDay} closing ${format(r.before, c)} -> ${format(r.after, c)}${r.beforeFees === r.after ? '' : ` (before fees ${format(r.beforeFees, c)})`}`,
    );
  }
  lines.push(
    a.fees.length === 0
      ? '  fees       none'
      : a.fees
          .map((f, i) => `  ${i === 0 ? 'fees      ' : '          '} ${describeFee(f, c)}`)
          .join('\n'),
  );
  const interest = a.interest
    .map((r) =>
      r.kind === 'ACCRUAL'
        ? `accrual Day ${r.forDay} ${format(r.amount, c)}`
        : `adjust Day ${r.forDay} ${r.amount > 0 ? '+' : ''}${format(r.amount, c)}`,
    )
    .join(', ');
  lines.push(`  interest   ${interest}`);
  if (a.capitalized !== undefined) {
    lines.push(`  capitalized interest ${format(a.capitalized.amount, c)} credited`);
  }
  return lines;
}

function describeBackValued(report: DayReport, accounts: ReadonlyArray<Account>): string[] {
  if (report.backValued.length === 0) return ['  none'];
  const currencyOf = currencyLookup(accounts);
  const lines: string[] = [];
  for (const x of report.backValued) {
    const c = currencyOf(x.account);
    const back = x.bookingDay - x.valueDay;
    const approval =
      x.approval !== undefined
        ? `approved by ${x.approval.approvedBy} (${x.approval.reason})`
        : !x.beyondLimit
          ? 'within the limit'
          : x.checked
            ? 'beyond limit: OVERRIDE, NO SECOND APPROVAL (flagged)'
            : 'beyond limit: NOT CHECKED (ignore)';
    lines.push(
      `  ${x.event.id.padEnd(4)} ${x.account}  ${format(x.amount, c)}  value Day ${x.valueDay}, ${daysBack(back)}  ${approval}`,
    );
    for (const d of x.decisions) {
      lines.push(
        `       ${d.authId} was ${d.approved ? 'APPROVED' : 'DECLINED'} on Day ${d.decidedDay} (available after ${format(d.availableAfter, c)}); with ${x.event.id} known it would have been ${d.approved ? 'DECLINED' : 'APPROVED'} (${format(d.availableWith, c)})`,
      );
    }
  }
  // What the day's close changed in the past, per account touched: the customer impact.
  for (const id of new Set(report.backValued.map((x) => x.account))) {
    const a = report.accounts.find((r) => r.account.id === id);
    if (a === undefined) continue;
    const c = a.account.currency;
    // Fees this close booked for earlier days (today's own fee isn't a restatement).
    const past = a.fees.filter((f) => f.valueDay < report.day);
    const total = (kind: Entry['kind']) =>
      Math.abs(past.filter((f) => f.kind === kind).reduce((s, f) => s + f.amount, 0));
    const charged = total('FEE');
    const refunded = total('FEE_REVERSAL');
    const fees =
      [
        charged > 0 ? `${format(charged, c)} charged` : '',
        refunded > 0 ? `${format(refunded, c)} refunded` : '',
      ]
        .filter(Boolean)
        .join(' and ') || 'none';
    const adjusted = a.interest
      .filter((r) => r.kind === 'ADJUSTMENT')
      .reduce((s, r) => s + r.amount, 0);
    const n = a.restated.length;
    lines.push(
      `  impact on ${id}: ${n} past day${n === 1 ? '' : 's'} restated; fees for past days: ${fees}; interest adjustments ${adjusted > 0 ? '+' : ''}${format(adjusted, c)}`,
    );
  }
  return lines;
}

export function formatDay(report: DayReport, accounts: ReadonlyArray<Account>): string {
  const currencyOf = currencyLookup(accounts);
  const lines = [`=== Day ${report.day} ===`, 'Events'];
  lines.push(
    ...(report.events.length === 0
      ? ['  none']
      : report.events.map((o) => describeEvent(o, currencyOf))),
  );
  for (const a of report.accounts) lines.push(...describeAccount(a));
  lines.push('Authorizations');
  lines.push(
    ...(report.authorizations.length === 0
      ? ['  none']
      : report.authorizations.map((auth) => describeAuthorization(auth, currencyOf(auth.account)))),
  );
  lines.push('Errors');
  lines.push(
    ...(report.errors.length === 0
      ? ['  none']
      : report.errors.map(
          (e) =>
            `  ${e.eventId === undefined ? 'close' : e.eventId.padEnd(4)}  ${describeError(e.error)}`,
        )),
  );
  lines.push('Back-valued entries (control report)');
  lines.push(...describeBackValued(report, accounts));
  return lines.join('\n');
}

/** The whole replay as printed by `pnpm replay`: every day's section, then the final view. */
export function formatReplay(engine: Engine): string {
  const { accounts, lastDay } = engine.config;
  const sections = [
    ...engine.reports.map((report) => formatDay(report, accounts)),
    formatFinal(engine, accounts, lastDay),
  ];
  return `${sections.join('\n\n')}\n`;
}

/** Every day as known after the last close: the corrected history. */
function formatFinal(engine: Engine, accounts: ReadonlyArray<Account>, lastDay: Day): string {
  const lines = [`=== Final view: every day as known after Day ${lastDay} ===`];
  for (const account of accounts) {
    const c = account.currency;
    lines.push(`${account.id} (${c})`);
    lines.push('  day   closing      net fees    interest');
    for (let d = 1; d <= lastDay; d++) {
      const closing = engine.ledger.balance(account.id, { valueDay: d });
      const fees = engine.ledger.netFees(account.id, d);
      const interest = engine.interest
        .filter((r) => r.account === account.id && r.forDay === d)
        .reduce((sum, r) => sum + r.amount, 0);
      lines.push(
        `  ${String(d).padEnd(5)} ${format(closing, c).padStart(10)}  ${format(-fees, c).padStart(10)}  ${format(interest, c).padStart(10)}`,
      );
    }
    const total = engine.interest
      .filter((r) => r.account === account.id)
      .reduce((sum, r) => sum + r.amount, 0);
    lines.push(`  interest capitalized ${money(total, c)}`);
  }
  return lines.join('\n');
}
