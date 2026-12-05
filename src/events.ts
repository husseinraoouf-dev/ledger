// Input events. Amounts stay decimal strings here, exactly as an upstream
// system would send them. The engine parses them into minor units and
// rejects any amount it can't represent exactly.

import type { AccountId, Day } from './ledger.ts';
import type { Currency } from './money.ts';

/** Why a back-valued entry was allowed. Carried with the second approver's id. */
export const APPROVAL_REASONS = [
  'BANK_ERROR',
  'CUSTOMER_DISPUTE',
  'LATE_PRESENTMENT',
  'OPERATIONAL_CORRECTION',
] as const;
export type ApprovalReason = (typeof APPROVAL_REASONS)[number];

/** The checker's sign-off on a back-valued entry (maker-checker). */
export interface Approval {
  readonly approvedBy: string;
  readonly reason: ApprovalReason;
}

interface EventBase {
  readonly id: string;
  /** Processing day the event belongs to. */
  readonly day: Day;
  readonly account: AccountId;
  readonly valueDay: Day;
  /** Second approval, required by the back-valuation control for back-valued entries. */
  readonly approval?: Approval;
}

interface Monetary {
  readonly currency: Currency;
  readonly amount: string;
}

export type Event =
  | (EventBase &
      Monetary & {
        readonly _tag: 'Credit';
        /** Post as this many equal instalments that sum exactly to the amount. */
        readonly instalments?: number;
      })
  | (EventBase & Monetary & { readonly _tag: 'Debit' })
  | (EventBase & Monetary & { readonly _tag: 'Authorization'; readonly authId: string })
  | (EventBase & Monetary & { readonly _tag: 'Settlement'; readonly authId: string })
  | (EventBase & {
      readonly _tag: 'Reversal';
      /** Id of the ledger entry being reversed. */
      readonly target: string;
    });
