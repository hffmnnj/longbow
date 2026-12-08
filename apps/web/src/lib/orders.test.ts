import { describe, expect, it } from "vitest";
import type { OrderRecord, OrderStatus } from "@rh/shared";
import { fixtureOrder } from "./mock/fixtures.ts";
import {
  STATUS_LABEL,
  EXTENDED_PROTECTION_LABEL,
  canReconcileEquity,
  canSubmitReconcileEquity,
  expectedValuePct,
  extendedProtectionCheckedLabel,
  extendedProtectionDisplayGuidance,
  extendedProtectionDisplayLabel,
  extendedProtectionGuidance,
  extendedProtectionOf,
  extendedProtectionUnavailable,
  failedChecks,
  fractionalQuoteLabel,
  hasTriggeredWorkingBuy,
  freshReconcileEquityForm,
  isBrokerOrderId,
  isCashSettledOption,
  isAfterHoursOrder,
  isDoneOrderStatus,
  isOpenOrderStatus,
  isPendingAfterHoursBuy,
  isOptionIntent,
  isValidLongOptionTicket,
  isValidOptionIntent,
  notional,
  optionBadgeLabel,
  optionBadgeTitle,
  optionCompactUnit,
  optionFilledTotal,
  optionLimitHeading,
  optionLimitPerShare,
  optionPerUnit,
  optionProblem,
  optionSectionHeading,
  optionSettlementNote,
  optionSideLabel,
  optionStrike,
  optionTotal,
  optionTypeLabel,
  orderStatusLabel,
  orderUncertaintyNote,
  reconcileTicketSummary,
  ruleName,
} from "./orders.ts";

describe("order helpers", () => {
  const order = fixtureOrder("o", "pending_approval");
  it("computes notional from quantity and limit", () => {
    expect(notional(order.intent)).toBeCloseTo(1239.6, 6);
  });
  it("distinguishes fractional equity quote checks from actual limits and protective stops", () => {
    const fraction = { ...order.intent, quantity: 0.5 };
    expect(fractionalQuoteLabel(fraction)).toBe("Buy quote ceiling");
    expect(fractionalQuoteLabel({ ...fraction, side: "sell" })).toBe("Sell quote floor");
    expect(fractionalQuoteLabel(order.intent)).toBeUndefined();
    expect(fractionalQuoteLabel({ ...fraction, symbol: "BTC-USD" })).toBeUndefined();
    expect(fractionalQuoteLabel({ ...fraction, side: "sell", orderType: "stop_limit", stopPrice: 408 })).toBeUndefined();
  });
  it("computes EV after costs from win probability, gain, loss and cost", () => {
    // 0.58*4.2 - 0.42*1.5 - 0.08 = 1.726
    expect(expectedValuePct(order.intent)).toBeCloseTo(1.726, 6);
  });
  it("lists only failing checks", () => {
    expect(failedChecks(order)).toHaveLength(0);
    const bad = { ...order, verdict: { ...order.verdict, checks: [{ rule: "x", ok: false, detail: "d" }, ...order.verdict.checks] } };
    expect(failedChecks(bad).map((c) => c.rule)).toEqual(["x"]);
  });
  it("humanizes rule ids", () => {
    expect(ruleName("max_position")).toBe("Max position");
  });
});

describe("long option tickets", () => {
  const base = fixtureOrder("opt", "pending_approval").intent;
  const ticket = {
    instrumentId: "10000000-0000-0000-0000-000000000001",
    symbol: "AAPL",
    expiration: "2026-12-18",
    strikeCents: 15_000,
    contractType: "put" as const,
    side: "buy-to-open" as const,
    contracts: 2,
    limitCents: 175,
  };
  const option = { ...base, symbol: "AAPL", side: "buy" as const, quantity: 2, limitPrice: 1.75, orderType: "limit" as const, timeInForce: "day" as const, stopPrice: undefined, longOption: ticket };

  it("prices the full 100-share premium: 2 contracts at $1.75 is $350", () => {
    expect(isOptionIntent(option)).toBe(true);
    expect(isValidLongOptionTicket(ticket)).toBe(true);
    expect(isValidOptionIntent(option)).toBe(true);
    expect(optionProblem(option)).toBeUndefined();
    expect(optionLimitPerShare(ticket)).toBeCloseTo(1.75, 6);
    expect(optionStrike(ticket)).toBeCloseTo(150, 6);
    expect(optionSideLabel(ticket)).toBe("Buy to open");
    expect(optionTypeLabel(ticket)).toBe("Put");
    // The regression this guards: quantity * limitPrice is $3.50.
    expect(optionTotal(ticket)).toBe(350);
    expect(notional(option)).toBe(350);
    expect(optionFilledTotal(2, 1.75)).toBe(350);
    expect(fractionalQuoteLabel(option)).toBeUndefined();
  });

  it("routes any longOption presence to the option UI and blocks mismatched tickets", () => {
    const mismatched = { ...option, quantity: 1 };
    expect(isOptionIntent(mismatched)).toBe(true);
    expect(isValidOptionIntent(mismatched)).toBe(false);
    expect(optionProblem(mismatched)).toMatch(/Contracts must equal/);
    const malformed = { ...option, longOption: { ...ticket, limitCents: 0 } };
    expect(isOptionIntent(malformed)).toBe(true);
    expect(isValidOptionIntent(malformed)).toBe(false);
    expect(optionProblem(malformed)).toMatch(/incomplete or malformed/);
    // Stock math must not leak into the option path: the UI branches on
    // isOptionIntent first and disables approval when optionProblem is set.
    expect(isValidLongOptionTicket({ ...ticket, expiration: "2026-02-30" })).toBe(false);
    expect(isValidLongOptionTicket({ ...ticket, contractType: "stock" })).toBe(false);
  });

  it("states cash settlement for XSP and stock delivery for everything else", () => {
    expect(isCashSettledOption({ symbol: "XSP" })).toBe(true);
    expect(isCashSettledOption({ symbol: "AAPL" })).toBe(false);
    expect(optionSettlementNote({ symbol: "XSP" })).toBe("Cash settled; no shares are delivered.");
    expect(optionSettlementNote({ symbol: "AAPL" })).toBe("If exercised, this can create AAPL stock.");
  });

  it("labels cash-settled XSP in points and equities in shares", () => {
    const xsp = { symbol: "XSP" };
    const aapl = { symbol: "AAPL" };
    expect(optionBadgeLabel(xsp)).toBe("Cash-settled option");
    expect(optionBadgeLabel(aapl)).toBe("Option");
    expect(optionBadgeTitle(xsp)).toBe("Cash-settled long option");
    expect(optionBadgeTitle(aapl)).toBe("Standard 100-share long option");
    expect(optionSectionHeading(xsp)).toBe("Long option · cash settled");
    expect(optionSectionHeading(aapl)).toBe("Long option · 100-share");
    expect(optionPerUnit(xsp)).toBe("per point");
    expect(optionPerUnit(aapl)).toBe("per share");
    expect(optionCompactUnit(xsp)).toBe("/pt");
    expect(optionCompactUnit(aapl)).toBe("/sh");
    expect(optionLimitHeading(xsp)).toBe("Limit / pt");
    expect(optionLimitHeading(aapl)).toBe("Limit / share");
  });

  it("never calls an option submission a held stop", () => {
    const triggering = { ...fixtureOrder("t", "triggering"), intent: option };
    const held = { ...fixtureOrder("h", "held"), intent: option };
    expect(orderStatusLabel(triggering)).toBe("Submission uncertain");
    expect(orderStatusLabel(held)).toBe("Held");
    const stockTriggering = fixtureOrder("s", "triggering");
    expect(orderStatusLabel(stockTriggering)).toBe("Stop firing");
  });
});

describe("after-hours order status", () => {
  const ahCheck = { rule: "market_hours_24h", ok: true, detail: "Robinhood 24 Hour Market: overnight, trading day 2026-12-07. Reducing sale only." };
  const afterHours = (status: OrderStatus, overrides: Partial<Parameters<typeof fixtureOrder>[2]> = {}) => {
    const base = fixtureOrder("ah", status, overrides);
    return { ...base, verdict: { ...base.verdict, checks: [ahCheck, ...base.verdict.checks] } };
  };

  it("calls a triggering after-hours order with no error sending, not a stop firing", () => {
    const sending = afterHours("triggering");
    expect(isAfterHoursOrder(sending)).toBe(true);
    expect(orderStatusLabel(sending)).toBe("Sending in progress");
    expect(orderUncertaintyNote(sending)).toBeUndefined();
  });

  it("calls a triggering after-hours order with an error unconfirmed and warns a buy may have filled unprotected", () => {
    const unconfirmed = afterHours("triggering", { error: "24 Hour Market submission is uncertain. Verify in Robinhood; do not retry." });
    expect(orderStatusLabel(unconfirmed)).toBe("Submission unconfirmed");
    const note = orderUncertaintyNote(unconfirmed);
    expect(note).toContain("may have filled");
    expect(note).toContain("cannot protect an unverified fill");
    expect(note?.toLowerCase()).toContain("do not retry");
    expect(unconfirmed.error).toContain("do not retry");
  });

  it("gives a sale the same unconfirmed label without the buy protection warning", () => {
    const base = fixtureOrder("ah-sell", "triggering", { error: "uncertain" });
    const sell = { ...afterHours("triggering", { error: "uncertain", intent: { ...base.intent, side: "sell" as const } }) };
    expect(orderStatusLabel(sell)).toBe("Submission unconfirmed");
    expect(orderUncertaintyNote(sell)).toContain("may have filled");
    expect(orderUncertaintyNote(sell)).toContain("remaining shares may be unprotected");
    expect(orderUncertaintyNote(sell)).toContain("triggered protective child");
    expect(orderUncertaintyNote(sell)?.toLowerCase()).toContain("never retry");
    expect(orderUncertaintyNote(sell)).not.toContain("cannot protect an unverified fill");
  });

  it("keeps regular triggering stocks as stop firing, with or without an error", () => {
    const regular = fixtureOrder("reg", "triggering", { error: "uncertain" });
    expect(isAfterHoursOrder(regular)).toBe(false);
    expect(orderStatusLabel(regular)).toBe("Stop firing");
    expect(orderUncertaintyNote(regular)).toBeUndefined();
  });

  it("keeps option semantics even if an after-hours check is present", () => {
    const ticket = {
      instrumentId: "10000000-0000-0000-0000-000000000001",
      symbol: "AAPL",
      expiration: "2026-12-18",
      strikeCents: 15_000,
      contractType: "put" as const,
      side: "buy-to-open" as const,
      contracts: 1,
      limitCents: 175,
    };
    const base = fixtureOrder("opt-ah", "triggering", { error: "uncertain" });
    const optOrder = afterHours("triggering", {
      error: "uncertain",
      intent: { ...base.intent, symbol: "AAPL", quantity: 1, limitPrice: 1.75, longOption: ticket },
    });
    expect(orderStatusLabel(optOrder)).toBe("Submission uncertain");
    expect(orderUncertaintyNote(optOrder)).toBeUndefined();
  });

  it("does not flag after-hours orders in other statuses as unconfirmed", () => {
    const submitted = afterHours("submitted", { error: "uncertain" });
    expect(orderStatusLabel(submitted)).toBe("Submitted");
    expect(orderUncertaintyNote(submitted)).toBeUndefined();
  });
});

describe("extended protection", () => {
  const now = Date.UTC(2026, 11, 7, 4, 0, 0);
  const ahCheckForPending = () => ({ rule: "market_hours_24h", ok: true, detail: "overnight" });
  const protForPending = () => ({ state: "awaiting_fill" as const, triggerPrice: 400, limitFloor: 398, remainingShares: 3, checkedAt: now - 60_000 });
  const protection = (over: Record<string, unknown> = {}) => ({
    state: "monitoring" as const,
    triggerPrice: 400,
    limitFloor: 398,
    remainingShares: 3,
    checkedAt: now - 60_000,
    ...over,
  });
  const withProtection = (p: unknown) =>
    ({ ...fixtureOrder("p", "filled"), extendedProtection: p }) as unknown as ReturnType<typeof fixtureOrder>;

  it("warns when a triggered parent buy can still fill, including with an error", () => {
    const triggered = protection({ state: "triggered" });
    const working = fixtureOrder("p", "submitted", { extendedProtection: triggered });
    expect(hasTriggeredWorkingBuy(working)).toBe(true);
    expect(hasTriggeredWorkingBuy({ ...working, status: "partially_filled", error: "Cancellation unconfirmed" })).toBe(true);
    expect(hasTriggeredWorkingBuy({ ...working, status: "filled" })).toBe(false);
    expect(hasTriggeredWorkingBuy({ ...working, status: "cancelled" })).toBe(false);
    expect(hasTriggeredWorkingBuy({ ...working, extendedProtection: protection() })).toBe(false);
    expect(hasTriggeredWorkingBuy({ ...working, extendedProtection: undefined })).toBe(false);
    expect(hasTriggeredWorkingBuy({ ...working, intent: { ...working.intent, side: "sell" } })).toBe(false);
  });

  it("labels every protection state", () => {
    expect(EXTENDED_PROTECTION_LABEL).toEqual({
      awaiting_fill: "Waiting for confirmed fill",
      monitoring: "Best-effort local monitoring",
      triggered: "Triggered; sale not confirmed",
      unconfirmed: "Protection unconfirmed",
      complete: "Protection complete",
    });
  });

  it("never describes monitoring as guaranteed or broker-native", () => {
    const guidance = extendedProtectionGuidance("monitoring");
    expect(guidance).toContain("not a guaranteed or broker-native stop");
    expect(extendedProtectionGuidance("triggered")).toContain("may not have been sent or confirmed");
  });

  it("reads a valid payload and shows trigger, floor, remaining and check age", () => {
    const p = extendedProtectionOf(withProtection(protection()));
    expect(p?.triggerPrice).toBe(400);
    expect(p?.limitFloor).toBe(398);
    expect(p?.remainingShares).toBe(3);
    expect(p).not.toBeUndefined();
    expect(extendedProtectionCheckedLabel(p!, now)).toBe("Last checked 1m ago");
  });

  it("marks old checks stale and never presents them as current", () => {
    const stale = extendedProtectionOf(withProtection(protection({ checkedAt: now - 30 * 60_000 })))!;
    expect(extendedProtectionCheckedLabel(stale, now)).toContain("(stale)");
    expect(extendedProtectionCheckedLabel(stale, now)).toContain("Last checked");
    const unchecked = extendedProtectionOf(withProtection(protection({ checkedAt: undefined })))!;
    expect(extendedProtectionCheckedLabel(unchecked, now)).toBe("No check recorded");
    const future = extendedProtectionOf(withProtection(protection({ checkedAt: now + 60_000 })))!;
    expect(extendedProtectionCheckedLabel(future, now)).toContain("treat as stale");
  });

  it("downgrades stale monitoring to unconfirmed, keeping the last-check text", () => {
    const fresh = extendedProtectionOf(withProtection(protection()))!;
    expect(extendedProtectionDisplayLabel(fresh, now)).toBe("Best-effort local monitoring");
    const stale = extendedProtectionOf(withProtection(protection({ checkedAt: now - 30 * 60_000 })))!;
    expect(extendedProtectionDisplayLabel(stale, now)).toBe("Monitoring status unconfirmed");
    expect(extendedProtectionCheckedLabel(stale, now)).toContain("(stale)");
    const guidance = extendedProtectionDisplayGuidance(stale, now);
    expect(guidance).toContain("treat monitoring as unconfirmed, not protection");
    const absent = extendedProtectionOf(withProtection(protection({ checkedAt: undefined })))!;
    expect(extendedProtectionDisplayLabel(absent, now)).toBe("Monitoring status unconfirmed");
    const future = extendedProtectionOf(withProtection(protection({ checkedAt: now + 60_000 })))!;
    expect(extendedProtectionDisplayLabel(future, now)).toBe("Monitoring status unconfirmed");
    const triggered = extendedProtectionOf(withProtection(protection({ state: "triggered", checkedAt: now - 30 * 60_000 })))!;
    expect(extendedProtectionDisplayLabel(triggered, now)).toBe("Triggered; sale not confirmed");
  });

  it("surfaces parent warnings without asserting monitoring is paused", () => {
    const err = "Managed risk denied the protective sale; protection unavailable.";
    for (const state of ["monitoring", "triggered"] as const) {
      const p = extendedProtectionOf(withProtection(protection({ state })))!;
      expect(extendedProtectionUnavailable(p, err)).toBe(true);
      expect(extendedProtectionDisplayLabel(p, now, false, err)).toBe("Protection status needs attention");
      const guidance = extendedProtectionDisplayGuidance(p, now, false, err);
      expect(guidance).toContain(err);
      expect(guidance).toContain("check the position in Robinhood");
      expect(guidance).not.toContain("monitoring paused");
    }
    // A warning also matters without confirmed shares and after terminal state.
    const drained = extendedProtectionOf(withProtection(protection({ remainingShares: 0 })))!;
    expect(extendedProtectionUnavailable(drained, err)).toBe(true);
    expect(extendedProtectionDisplayGuidance(drained, now, false, err)).toContain(err);
    const blank = extendedProtectionOf(withProtection(protection()))!;
    expect(extendedProtectionUnavailable(blank, "  ")).toBe(false);
    expect(extendedProtectionDisplayLabel(blank, now, false, "  ")).toBe("Best-effort local monitoring");
    const complete = extendedProtectionOf(withProtection(protection({ state: "complete" })))!;
    expect(extendedProtectionUnavailable(complete, err)).toBe(true);
    // Pending orders keep their proposed-terms behavior, error or not.
    const pending = extendedProtectionOf(withProtection(protForPending()))!;
    expect(extendedProtectionDisplayLabel(pending, now, true, err)).toBe("Proposed local protection");
  });

  it("labels pending terms as proposed, not active or sent", () => {
    const p = extendedProtectionOf(withProtection(protForPending()))!;
    expect(extendedProtectionDisplayLabel(p, now, true)).toBe("Proposed local protection");
    expect(extendedProtectionDisplayGuidance(p, now, true)).toContain("Not active until a fill is confirmed");
    expect(extendedProtectionDisplayLabel(p, now)).toBe("Waiting for confirmed fill");
  });

  it("detects only pending after-hours buys for the approval gate", () => {
    const buy = { ...fixtureOrder("b", "pending_approval"), verdict: { approved: true, isExit: false, checks: [ahCheckForPending()] } };
    expect(isPendingAfterHoursBuy(buy)).toBe(true);
    const sellBase = fixtureOrder("s", "pending_approval");
    const sell = { ...sellBase, intent: { ...sellBase.intent, side: "sell" as const }, verdict: buy.verdict };
    expect(isPendingAfterHoursBuy(sell)).toBe(false);
    const submitted = { ...buy, status: "submitted" as const };
    expect(isPendingAfterHoursBuy(submitted)).toBe(false);
    expect(isPendingAfterHoursBuy(fixtureOrder("r", "pending_approval"))).toBe(false);
  });

  it("falls back to absent for old records, unknown states and malformed numbers", () => {
    expect(extendedProtectionOf(fixtureOrder("old", "filled"))).toBeUndefined();
    expect(extendedProtectionOf(withProtection(protection({ state: "bogus" })))).toBeUndefined();
    expect(extendedProtectionOf(withProtection(protection({ triggerPrice: "400" })))).toBeUndefined();
    expect(extendedProtectionOf(withProtection("nope"))).toBeUndefined();
  });
});

describe("reconcile equity helpers", () => {
  const ah = (status: OrderStatus, over: Partial<OrderRecord> = {}) => {
    const base = fixtureOrder("ah", status, over);
    return { ...base, verdict: { ...base.verdict, checks: [{ rule: "market_hours_24h", ok: true, detail: "overnight" }, ...base.verdict.checks] } };
  };

  it("validates broker order IDs as UUIDs, ignoring surrounding whitespace", () => {
    expect(isBrokerOrderId("10000000-0000-4000-8000-000000000001")).toBe(true);
    expect(isBrokerOrderId(" 10000000-0000-4000-8000-000000000001 ")).toBe(true);
    expect(isBrokerOrderId("")).toBe(false);
    expect(isBrokerOrderId("not-a-uuid")).toBe(false);
    expect(isBrokerOrderId("10000000-0000-4000-8000-00000000001")).toBe(false);
  });

  it("offers reconciliation only for after-hours triggering orders with an error", () => {
    expect(canReconcileEquity(ah("triggering", { error: "uncertain" }))).toBe(true);
    expect(canReconcileEquity(ah("triggering"))).toBe(false);
    expect(canReconcileEquity(fixtureOrder("r", "triggering", { error: "uncertain" }))).toBe(false);
    expect(canReconcileEquity(ah("submitted", { error: "uncertain" }))).toBe(false);
  });

  it("starts every opening fresh: no carried-over broker ID or confirmation can submit", () => {
    const uuid = "10000000-0000-4000-8000-000000000001";
    // The filled, confirmed state a cancelled attempt would leave behind.
    expect(canSubmitReconcileEquity({ brokerId: uuid, confirmed: true }, false)).toBe(true);
    const fresh = freshReconcileEquityForm();
    expect(fresh).toEqual({ brokerId: "", confirmed: false, error: null });
    expect(canSubmitReconcileEquity(fresh, false)).toBe(false);
  });

  it("summarizes the exact local ticket without leaking any broker order ID", () => {
    const brokerId = "20000000-0000-4000-8000-000000000002";
    const summary = reconcileTicketSummary(ah("triggering", { error: "uncertain", brokerOrderId: brokerId }));
    expect(summary).toContain("Buy");
    expect(summary).toContain("MSFT");
    expect(summary).toContain("413.20");
    expect(summary).toContain("Created");
    expect(summary).not.toContain(brokerId);
  });
});

describe("order status labels", () => {
  it("labels every status, including the harness-held and terminal ones", () => {
    expect(STATUS_LABEL).toEqual({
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
    });
  });

  it("treats working orders as open and terminal ones as done", () => {
    const open: OrderStatus[] = ["pending_approval", "submitted", "held", "triggering", "partially_filled"];
    const done: OrderStatus[] = ["rejected_risk", "rejected_user", "expired", "filled", "cancelled", "failed"];
    expect([...open, ...done].sort()).toEqual(Object.keys(STATUS_LABEL).sort());
    for (const s of open) {
      expect(isOpenOrderStatus(s)).toBe(true);
      expect(isDoneOrderStatus(s)).toBe(false);
    }
    for (const s of done) {
      expect(isOpenOrderStatus(s)).toBe(false);
      expect(isDoneOrderStatus(s)).toBe(true);
    }
  });
});
