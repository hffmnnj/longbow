import { isCryptoSymbol, type LongOptionTicket, type OrderIntent, type OrderRecord, type OrderStatus, type RiskCheck } from "@rh/shared";
import { ago, etStamp, priceFor, qtyFor } from "./format.ts";

const OPTION_SYMBOL_RE = /^[A-Z][A-Z0-9.]{0,9}$/;
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d\d-\d\d$/;

function isRealDate(iso: string): boolean {
  if (!DATE_RE.test(iso)) return false;
  const at = Date.parse(`${iso}T00:00:00Z`);
  if (!Number.isFinite(at)) return false;
  return new Date(at).toISOString().slice(0, 10) === iso;
}

const isWhole = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n);

/** Any presence of longOption routes to the option ticket UI, never the stock ticket. */
export function isOptionIntent(i: OrderIntent): boolean {
  return i.longOption != null;
}

/** Shape check for the shared LongOptionTicket: standard 100-share long contracts only. */
export function isValidLongOptionTicket(t: unknown): t is LongOptionTicket {
  if (typeof t !== "object" || t === null) return false;
  const v = t as Record<string, unknown>;
  return (
    typeof v.instrumentId === "string" &&
    UUID_RE.test(v.instrumentId) &&
    typeof v.symbol === "string" &&
    OPTION_SYMBOL_RE.test(v.symbol) &&
    typeof v.expiration === "string" &&
    isRealDate(v.expiration) &&
    isWhole(v.strikeCents) &&
    (v.strikeCents as number) >= 1 &&
    (v.strikeCents as number) <= 10_000_000 &&
    (v.contractType === "call" || v.contractType === "put") &&
    (v.side === "buy-to-open" || v.side === "sell-to-close") &&
    isWhole(v.contracts) &&
    (v.contracts as number) >= 1 &&
    (v.contracts as number) <= 100 &&
    isWhole(v.limitCents) &&
    (v.limitCents as number) >= 1 &&
    (v.limitCents as number) <= 1_000_000
  );
}

/**
 * Why an option intent cannot be approved as written. Undefined when the
 * ticket and the order agree; a short human reason when they do not. Any
 * defined value must block approval and never fall back to a stock ticket.
 */
export function optionProblem(i: OrderIntent): string | undefined {
  const t = i.longOption;
  if (t == null) return undefined;
  if (!isValidLongOptionTicket(t)) return "Contract details are incomplete or malformed.";
  if (t.symbol !== i.symbol) return "Contract symbol does not match the order.";
  const expectedSide = t.side === "buy-to-open" ? "buy" : "sell";
  if (i.side !== expectedSide) return "Order side does not match buy to open or sell to close.";
  if (!Number.isInteger(i.quantity) || i.quantity !== t.contracts) return "Contracts must equal the order quantity in whole contracts.";
  if (!Number.isFinite(i.limitPrice) || Math.round(i.limitPrice * 100) !== t.limitCents) {
    return "Per-share limit must match the contract limit.";
  }
  if (i.orderType !== "limit" || i.timeInForce !== "day" || i.stopPrice != null) {
    return "Options use a whole-contract day limit with no stop.";
  }
  return undefined;
}

/** True only when the ticket is well formed and agrees with the order. */
export function isValidOptionIntent(i: OrderIntent): boolean {
  return i.longOption != null && optionProblem(i) === undefined;
}

/** "Buy to open" or "Sell to close" for a valid ticket. */
export function optionSideLabel(t: Pick<LongOptionTicket, "side">): string {
  return t.side === "buy-to-open" ? "Buy to open" : "Sell to close";
}

/** "Call" or "Put". */
export function optionTypeLabel(t: Pick<LongOptionTicket, "contractType">): string {
  return t.contractType === "call" ? "Call" : "Put";
}

/**
 * XSP Mini-SPX index options are cash settled: no stock changes hands at
 * exercise. Display discriminator is the validated ticket symbol only;
 * no new wire field.
 */
export function isCashSettledOption(t: Pick<LongOptionTicket, "symbol">): boolean {
  return t.symbol === "XSP";
}

/**
 * Badge for the option ticket: XSP never touches shares.
 */
export function optionBadgeLabel(t: Pick<LongOptionTicket, "symbol">): string {
  return isCashSettledOption(t) ? "Cash-settled option" : "Option";
}

/**
 * Section heading for the option ticket box.
 */
export function optionSectionHeading(t: Pick<LongOptionTicket, "symbol">): string {
  return isCashSettledOption(t) ? "Long option · cash settled" : "Long option · 100-share";
}

/**
 * Tooltip for the option badge.
 */
export function optionBadgeTitle(t: Pick<LongOptionTicket, "symbol">): string {
  return isCashSettledOption(t) ? "Cash-settled long option" : "Standard 100-share long option";
}

/**
 * Long-form quote-unit noun: XSP is quoted in index points, equities per share.
 */
export function optionPerUnit(t: Pick<LongOptionTicket, "symbol">): string {
  return isCashSettledOption(t) ? "per point" : "per share";
}

/**
 * Compact quote-unit suffix for dense rows: "/pt" for XSP, "/sh" otherwise.
 */
export function optionCompactUnit(t: Pick<LongOptionTicket, "symbol">): string {
  return isCashSettledOption(t) ? "/pt" : "/sh";
}

/**
 * "Limit / pt" for XSP, "Limit / share" for equity options.
 */
export function optionLimitHeading(t: Pick<LongOptionTicket, "symbol">): string {
  return isCashSettledOption(t) ? "Limit / pt" : "Limit / share";
}

/**
 * Settlement sentence for a valid option ticket. Cash-settled XSP never
 * delivers shares; every other symbol keeps the underlying-stock warning.
 * Pair with the no-fill-guarantee sentence wherever it already appears.
 */
export function optionSettlementNote(t: Pick<LongOptionTicket, "symbol">): string {
  return isCashSettledOption(t)
    ? "Cash settled; no shares are delivered."
    : `If exercised, this can create ${t.symbol} stock.`;
}

/** Per-share limit in dollars: limitCents is cents per share. */
export function optionLimitPerShare(t: Pick<LongOptionTicket, "limitCents">): number {
  return t.limitCents / 100;
}

/** Strike in dollars: strikeCents is cents per share. */
export function optionStrike(t: Pick<LongOptionTicket, "strikeCents">): number {
  return t.strikeCents / 100;
}

/**
 * Total debit (buy to open) or proceeds (sell to close) at the limit, before
 * fees, in dollars. One contract is 100 shares, so the per-share cents times
 * 100 shares is limitCents dollars per contract: 2 contracts at $1.75 shows
 * $350, never $3.50.
 */
export function optionTotal(t: Pick<LongOptionTicket, "contracts" | "limitCents">): number {
  return t.contracts * t.limitCents;
}

/** Filled total for option contracts: whole contracts times 100 shares at the per-share fill price. */
export function optionFilledTotal(contracts: number, perSharePrice: number): number {
  return contracts * perSharePrice * 100;
}

/** Risk-check rule the server stamps on orders routed through the after-hours equity session. */
export const AFTER_HOURS_RULE = "market_hours_24h";

/** True when the server verdict marks this as an after-hours (24 Hour Market) order. */
export function isAfterHoursOrder(o: OrderRecord): boolean {
  return o.verdict.checks.some((c) => c.rule === AFTER_HOURS_RULE);
}

/** A pending after-hours buy: approval needs proposed local protection terms on the ticket. */
export function isPendingAfterHoursBuy(o: OrderRecord): boolean {
  return o.status === "pending_approval" && o.intent.side === "buy" && !isOptionIntent(o.intent) && isAfterHoursOrder(o);
}

/**
 * Status text that never calls an option submission a held stop, and never
 * calls an after-hours send a stop firing: a triggering after-hours order
 * with no error is still being sent, and one carrying an error may already
 * have been accepted by the broker.
 */
export function orderStatusLabel(o: OrderRecord): string {
  if (isOptionIntent(o.intent)) {
    if (o.status === "triggering") return "Submission uncertain";
    if (o.status === "held") return "Held";
  } else if (o.status === "triggering" && isAfterHoursOrder(o)) {
    return o.error ? "Submission unconfirmed" : "Sending in progress";
  }
  return STATUS_LABEL[o.status];
}

/**
 * What to show when an after-hours submission is unconfirmed (triggering
 * with an error). Undefined in every other state, including a regular
 * held stop firing and an option submission, which keep their own wording.
 * Callers render this alongside the recorded order error; never offer a
 * retry from it.
 */
export function orderUncertaintyNote(o: OrderRecord): string | undefined {
  if (isOptionIntent(o.intent) || o.status !== "triggering" || !o.error || !isAfterHoursOrder(o)) return undefined;
  return o.intent.side === "buy"
    ? "This buy may have filled, and Longbow cannot protect an unverified fill. Verify it in Robinhood; do not retry the submission."
    : "This sale may have filled; remaining shares may be unprotected, and this may be a triggered protective child sale. Verify it in Robinhood; do not retry the submission (never retry a possibly accepted protective sale).";
}

/** True for a well-formed broker order ID (UUID shape); surrounding whitespace is ignored. */
export function isBrokerOrderId(value: string): boolean {
  return UUID_RE.test(value.trim());
}

/** Reconciliation is offered only for an unconfirmed after-hours submission. */
export function canReconcileEquity(o: OrderRecord): boolean {
  return orderUncertaintyNote(o) !== undefined;
}

/** Values held by the reconciliation dialog while it is open. */
export interface ReconcileEquityFormValues {
  brokerId: string;
  confirmed: boolean;
  error: string | null;
}

/**
 * The only form state a freshly opened reconciliation dialog may start
 * from: no broker ID carried over from a cancelled, closed, submitted or
 * previous-order attempt, and no confirmation carried over either.
 */
export function freshReconcileEquityForm(): ReconcileEquityFormValues {
  return { brokerId: "", confirmed: false, error: null };
}

/** Submit stays disabled until a valid ID was entered and confirmed in this opening. */
export function canSubmitReconcileEquity(
  values: Pick<ReconcileEquityFormValues, "brokerId" | "confirmed">,
  submitting: boolean,
): boolean {
  return isBrokerOrderId(values.brokerId) && values.confirmed && !submitting;
}

/**
 * Exact local ticket for the reconciliation confirmation, so the owner can
 * compare it in Robinhood before attesting. Never includes a broker ID.
 */
export function reconcileTicketSummary(o: OrderRecord): string {
  const i = o.intent;
  const side = i.side === "buy" ? "Buy" : "Sell";
  const qty = qtyFor(i.symbol, i.quantity);
  const priceLabel = fractionalQuoteLabel(i) ?? "Limit";
  return side + " " + qty + " " + i.symbol + " \u00b7 " + priceLabel + " " + priceFor(i.symbol, i.limitPrice) + " \u00b7 Created " + etStamp(o.createdAt);
}

/** Total at risk at the limit: full option premium for valid tickets, share notional otherwise. */
export const notional = (i: OrderIntent): number => {
  if (isValidOptionIntent(i) && i.longOption) return optionTotal(i.longOption);
  return i.quantity * i.limitPrice;
};

/** Fractional equity limit intents use the price only for a pre-placement quote check. Options never use a quote ceiling. */
export function fractionalQuoteLabel(i: OrderIntent): string | undefined {
  if (isOptionIntent(i)) return undefined;
  if (i.orderType !== "limit" || isCryptoSymbol(i.symbol) || Number.isInteger(i.quantity)) return undefined;
  return i.side === "buy" ? "Buy quote ceiling" : "Sell quote floor";
}

/** Expected value in % of notional after estimated round-trip costs. */
export function expectedValuePct(i: OrderIntent): number {
  return i.probabilityWin * i.expectedGainPct - (1 - i.probabilityWin) * i.expectedLossPct - i.estimatedCostPct;
}

/** Best-effort Longbow extended-hours protection carried on an order, when the server sent one. */
export type ExtendedProtection = NonNullable<OrderRecord["extendedProtection"]>;
export type ExtendedProtectionState = ExtendedProtection["state"];

const EXTENDED_PROTECTION_STATES: ReadonlySet<string> = new Set(["awaiting_fill", "monitoring", "triggered", "unconfirmed", "complete"]);

/**
 * Defensive read of the optional protection payload. Absent (older server
 * or pre-protection orders), unknown-state, and malformed values all fall
 * back to undefined so details simply omit the section.
 */
export function extendedProtectionOf(o: OrderRecord): ExtendedProtection | undefined {
  const p = o.extendedProtection as Partial<ExtendedProtection> | undefined;
  if (p == null || typeof p !== "object") return undefined;
  if (typeof p.state !== "string" || !EXTENDED_PROTECTION_STATES.has(p.state)) return undefined;
  if (!Number.isFinite(p.triggerPrice) || !Number.isFinite(p.limitFloor) || !Number.isFinite(p.remainingShares)) return undefined;
  if (p.checkedAt !== undefined && !Number.isFinite(p.checkedAt)) return undefined;
  return p as ExtendedProtection;
}

/** A triggered sale cannot prevent a still-working parent buy from filling. */
export function hasTriggeredWorkingBuy(o: OrderRecord): boolean {
  return o.intent.side === "buy" &&
    (o.status === "submitted" || o.status === "partially_filled") &&
    extendedProtectionOf(o)?.state === "triggered";
}

/** Display label for every local-protection state. */
export const EXTENDED_PROTECTION_LABEL: Record<ExtendedProtectionState, string> = {
  awaiting_fill: "Waiting for confirmed fill",
  monitoring: "Best-effort local monitoring",
  triggered: "Triggered; sale not confirmed",
  unconfirmed: "Protection unconfirmed",
  complete: "Protection complete",
};

/** A check older than this is stale and must not read as current monitoring. */
export const EXTENDED_PROTECTION_STALE_MS = 5 * 60_000;

/** Honest age text for the last local check: always in the past tense. */
export function extendedProtectionCheckedLabel(p: ExtendedProtection, nowMs: number = Date.now()): string {
  const at = p.checkedAt;
  if (at === undefined || !Number.isFinite(at)) return "No check recorded";
  if (at > nowMs) return "Last check recorded in the future; treat as stale";
  const stale = nowMs - at > EXTENDED_PROTECTION_STALE_MS;
  return `Last checked ${ago(at, nowMs)}${stale ? " (stale)" : ""}`;
}

/** True when there is no recent confirmed local check to stand behind. */
export function isExtendedProtectionStale(p: ExtendedProtection, nowMs: number = Date.now()): boolean {
  const at = p.checkedAt;
  return at === undefined || !Number.isFinite(at) || at > nowMs || nowMs - at > EXTENDED_PROTECTION_STALE_MS;
}

/**
 * A parent warning requires attention even with no confirmed shares or
 * after a terminal status; it does not necessarily mean monitoring paused.
 */
export function extendedProtectionUnavailable(
  p: ExtendedProtection,
  parentError?: string | null,
): boolean {
  return (
    parentError != null &&
    parentError.trim().length > 0
  );
}

/**
 * Heading label: monitoring with no recent confirmed check reads as
 * unconfirmed, never as active monitoring. A monitoring/triggered state
 * whose parent order has a warning needs attention, never confirmed active
 * monitoring. The warning alone does not prove monitoring has stopped.
 */
export function extendedProtectionDisplayLabel(
  p: ExtendedProtection,
  nowMs: number = Date.now(),
  pendingApproval: boolean = false,
  parentError?: string | null,
): string {
  if (pendingApproval) return "Proposed local protection";
  if (extendedProtectionUnavailable(p, parentError)) return "Protection status needs attention";
  if (p.state === "monitoring" && isExtendedProtectionStale(p, nowMs)) return "Monitoring status unconfirmed";
  return EXTENDED_PROTECTION_LABEL[p.state];
}

/** Guidance matching the display label, so stale or errored monitoring never reads as protection. */
export function extendedProtectionDisplayGuidance(
  p: ExtendedProtection,
  nowMs: number = Date.now(),
  pendingApproval: boolean = false,
  parentError?: string | null,
): string {
  if (pendingApproval) {
    return "Not active until a fill is confirmed. Local protection is best effort only, not a guaranteed or broker-native stop.";
  }
  if (extendedProtectionUnavailable(p, parentError)) {
    return `Longbow reports: ${parentError!.trim()} Do not rely on local monitoring as guaranteed protection; check the position in Robinhood.`;
  }
  if (p.state === "monitoring" && isExtendedProtectionStale(p, nowMs)) {
    return "Longbow has not confirmed a recent local check; treat monitoring as unconfirmed, not protection, and check the position in Robinhood.";
  }
  return extendedProtectionGuidance(p.state);
}

/**
 * Guidance under the protection state. Monitoring is local and best-effort:
 * never a guaranteed or broker-native stop.
 */
export function extendedProtectionGuidance(state: ExtendedProtectionState): string {
  switch (state) {
    case "awaiting_fill":
      return "Waiting for a confirmed fill before local protection can start.";
    case "monitoring":
      return "Longbow watches locally; this is best effort only, not a guaranteed or broker-native stop.";
    case "triggered":
      return "The protection trigger was reached; a sale may not have been sent or confirmed.";
    case "unconfirmed":
      return "Longbow could not confirm protection. Check the position in Robinhood.";
    case "complete":
      return "Local protection finished for the confirmed remaining shares.";
  }
}

export function failedChecks(o: OrderRecord): RiskCheck[] {
  return o.verdict.checks.filter((c) => !c.ok);
}

export const STATUS_LABEL: Record<OrderStatus, string> = {
  pending_approval: "Awaiting approval",
  rejected_risk: "Blocked by risk",
  rejected_user: "Rejected",
  expired: "Expired",
  submitted: "Submitted",
  held: "Stop held",
  triggering: "Stop firing",
  partially_filled: "Partly filled",
  filled: "Filled",
  cancelled: "Cancelled",
  failed: "Failed",
};

/** Orders still working or waiting on something (a human, the broker, the harness stop watcher). */
const OPEN_ORDER_STATUS: ReadonlySet<OrderStatus> = new Set([
  "pending_approval",
  "submitted",
  "held",
  "triggering",
  "partially_filled",
]);

/** Terminal states: the order will not move again without a brand-new order. */
const DONE_ORDER_STATUS: ReadonlySet<OrderStatus> = new Set([
  "rejected_risk",
  "rejected_user",
  "expired",
  "filled",
  "cancelled",
  "failed",
]);

/** True while the order is still working or waiting. */
export function isOpenOrderStatus(status: OrderStatus): boolean {
  return OPEN_ORDER_STATUS.has(status);
}

/** True once the order reached a terminal state. */
export function isDoneOrderStatus(status: OrderStatus): boolean {
  return DONE_ORDER_STATUS.has(status);
}

/** "max_position" becomes "Max position". */
export function ruleName(rule: string): string {
  const s = rule.replace(/_/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}
