import { isCryptoSymbol, ReconcileEquityOrderSchema, type OrderIntent, type OrderRecord, type RiskVerdict } from "@rh/shared";
import type { Clock, EventBus, Logger, ManagedEquityClaim, MarketCalendar, Store } from "../ports.ts";
import { AFTER_HOURS_FRESH_MS, isWholeDayLimit, type AfterHoursEquityAdapter, type EquityExecutionFacts } from "../robinhood/after-hours-equity.ts";
import { equityExtendedSession, type EquityExtendedSession } from "./calendar.ts";
import { countsAsSubmitted, evaluate, sevenDaysAgo } from "./engine.ts";
import { orderChanged } from "./stops.ts";

const SESSION_RULE = "market_hours_24h";
const WORKING = ["held", "triggering", "submitted", "partially_filled"];
type Binding = { session: EquityExtendedSession; pin: string; ownerMessageId: string | undefined; intent: string };
const UNCERTAIN = "24 Hour Market sale unconfirmed: Robinhood may have accepted or filled it. Check the exact order in Robinhood, reconcile it here, and do not retry.";
const LEGACY_UNCERTAIN = "24 Hour Market sale unconfirmed. Longbow lacks the original claim needed to verify it here. Check Robinhood and do not retry.";
const ticketOf = ({ symbol, side, quantity, limitPrice, orderType, timeInForce }: OrderIntent): ManagedEquityClaim["ticket"] =>
  ({ symbol, side, quantity, limitPrice, orderType, timeInForce });

export const isAfterHoursOrder = (order: OrderRecord): boolean => order.verdict.checks.some((c) => c.rule === SESSION_RULE);

export function createAfterHoursGate(deps: {
  store: Store; calendar: MarketCalendar; clock: Clock; bus: EventBus; log: Logger; adapter?: AfterHoursEquityAdapter;
  readOnlyAdapter?: Pick<AfterHoursEquityAdapter, "state">;
}) {
  const { store, calendar, clock, bus, adapter } = deps;
  const ledger = store.managedEquity;
  const reconciliation = adapter ?? deps.readOnlyAdapter;
  let startupRecovered = false;
  // A pending local approval never survives a process or phase change. A
  // sent order is different: its durable pin remains until reconciliation.
  const pending = new Map<string, Binding>();
  const sessionAt = (now: number) => equityExtendedSession(calendar.clock(now));
  function inSession(session: EquityExtendedSession, now: number): boolean {
    const current = sessionAt(now);
    return current?.openedAt === session.openedAt && current.endsAt === session.endsAt && current.kind === session.kind;
  }

  function refused(detail: string, rule = SESSION_RULE): RiskVerdict {
    return { approved: false, isExit: false, checks: [
      { rule: SESSION_RULE, ok: false, detail: rule === SESSION_RULE ? detail : "24 Hour Market order not authorized." },
      ...(rule === SESSION_RULE ? [] : [{ rule, ok: false, detail }]),
    ] };
  }

  function existingConflict(symbol: string): boolean {
    return store.ordersSince(0).some((o) => o.intent.symbol === symbol &&
      isAfterHoursOrder(o) && WORKING.includes(o.status));
  }

  function standalone(order: OrderRecord): boolean {
    const claim = ledger?.get(order.id);
    return isAfterHoursOrder(order) && order.intent.side === "sell" && (!claim || claim.standaloneReducing === true);
  }

  function check(intent: OrderIntent, binding: Binding, facts: EquityExecutionFacts, currentId?: string): RiskVerdict {
    const now = clock.now(), market = calendar.clock(now), settings = store.getSettings();
    if (!inSession(binding.session, now)) return refused("The original execution phase has ended.");
    if (facts.accountPin !== binding.pin) return refused("The original dedicated account could not be verified.", "equity_account");
    if (now < facts.observedFrom || now - facts.observedFrom > AFTER_HOURS_FRESH_MS) {
      return refused("The fresh account and eligibility read expired.", "equity_eligibility");
    }
    if (facts.quote.symbol !== intent.symbol || facts.quote.at > now ||
        facts.quote.at < Math.max(binding.session.openedAt, now - AFTER_HOURS_FRESH_MS)) {
      return refused("A current-phase venue quote is required.", "quote_fresh");
    }
    const matches = facts.snapshot.positions.filter((p) => p.symbol === intent.symbol);
    const available = matches[0]?.sharesAvailableForSells;
    if (matches.length !== 1 || !Number.isFinite(matches[0]!.quantity) || available === undefined ||
        !Number.isFinite(available) || available > matches[0]!.quantity || available < intent.quantity ||
        matches[0]!.quantity < intent.quantity) {
      return refused("Robinhood did not confirm enough unreserved long shares. No stop or other order was cancelled.", "equity_sellable_shares");
    }
    const orders = store.ordersSince(0);
    // Legacy held stops have no account binding and the broker cannot enforce
    // a local reservation in an equity placement request. Apparent surplus
    // in a snapshot is not sufficient to let the two orders coexist.
    if (orders.some((o) => o.id !== currentId && !o.intent.longOption && o.intent.symbol === intent.symbol && WORKING.includes(o.status))) {
      return refused("An existing working order or protective stop overlaps this sale. Reconcile without cancelling protection.", "equity_order_conflict");
    }
    const entries = orders.filter((o) => !o.intent.longOption && o.intent.symbol === intent.symbol &&
      o.intent.side === "buy" && countsAsSubmitted(o));
    const lotOpenedEtDate = entries.map((o) => calendar.etDate(o.createdAt)).sort().at(-1);
    const verdict = evaluate({
      intent, ownerDirected: binding.ownerMessageId !== undefined,
      settings, market, quote: facts.quote, account: facts.snapshot,
      afterHoursEquity: { session: binding.session, freshTrade: facts.lastTradeAt <= now &&
        facts.lastTradeAt >= Math.max(binding.session.openedAt, now - AFTER_HOURS_FRESH_MS) &&
        entries.every(({ intent: entry }) => Math.max(facts.quote.last, facts.quote.ask) <= entry.invalidationPrice) },
      equityMarks: store.equityMarks(calendar.etDate(now)),
      recentOrders: orders.filter((o) => o.createdAt >= sevenDaysAgo(now) && countsAsSubmitted(o)),
      ...(lotOpenedEtDate === undefined ? {} : { lotOpenedEtDate }),
      marketDataAvailable: false,
      sectorOf: () => undefined,
      tradingDaysBetween: calendar.tradingDaysBetween,
      now,
    });
    return { ...verdict, checks: [
      { rule: SESSION_RULE, ok: true, detail: `Robinhood 24 Hour Market: ${binding.session.kind}, trading day ${binding.session.tradingDay}. Reducing sale only.` },
      ...verdict.checks,
    ] };
  }

  async function dispatch(order: OrderRecord, source: "auto" | "approval"): Promise<OrderRecord> {
    const binding = pending.get(order.id);
    function update(patch: Parameters<Store["updateOrder"]>[1]) {
      if (patch.status !== undefined && patch.status !== "pending_approval") pending.delete(order.id);
      const next = store.updateOrder(order.id, { ...patch, updatedAt: clock.now() });
      bus.publish({ type: "order", order: next });
      return next;
    }
    if (!binding || !inSession(binding.session, clock.now())) return update({ status: "expired" });
    if (binding.ownerMessageId !== order.ownerMessageId || binding.intent !== JSON.stringify(order.intent) ||
        source === "auto" && binding.ownerMessageId !== undefined) {
      return update({ status: "rejected_risk", verdict: refused("The original owner approval could not be verified.") });
    }
    if (!adapter || !ledger) return update({ status: "rejected_risk", verdict: refused("Private equity execution or reconciliation is unavailable.") });
    let reviewed: Awaited<ReturnType<AfterHoursEquityAdapter["review"]>>;
    let finalFacts: EquityExecutionFacts;
    let reviewStarted: number;
    try {
      const initial = check(order.intent, binding, await adapter.facts(order.intent.symbol, binding.session, binding.pin));
      if (source === "auto" && store.getSettings().mode === "approve" && initial.approved) return update({ verdict: initial });
      if (!initial.approved) return update({ verdict: initial, status: inSession(binding.session, clock.now()) ? "rejected_risk" : "expired" });
      reviewStarted = clock.now();
      reviewed = await adapter.review(order, binding.pin);
      if (!inSession(binding.session, clock.now())) return update({ status: "expired" });
      finalFacts = await adapter.facts(order.intent.symbol, binding.session, binding.pin);
    } catch {
      return update({ status: inSession(binding.session, clock.now()) ? "rejected_risk" : "expired",
        verdict: refused("Robinhood could not confirm a fresh account, quote, eligibility, and clean review. No order was sent.") });
    }
    const verdict = check(order.intent, binding, finalFacts);
    if (!inSession(binding.session, clock.now())) return update({ status: "expired", verdict });
    if (!verdict.approved || clock.now() - reviewStarted > AFTER_HOURS_FRESH_MS) {
      return update({ status: "rejected_risk", verdict: verdict.approved ? refused("The broker review expired.") : verdict });
    }
    if (source === "auto" && store.getSettings().mode !== "auto") return update({ verdict });

    if (!reviewed.refId || !reviewed.payloadDigest) {
      return update({ status: "rejected_risk", verdict: refused("The reviewed sale could not be durably bound to its exact broker ticket.") });
    }
    const claimedAt = clock.now();
    const claim: ManagedEquityClaim = {
      orderId: order.id, standaloneReducing: true, accountPin: binding.pin, refId: reviewed.refId, payloadDigest: reviewed.payloadDigest,
      ticket: ticketOf(order.intent), route: "all_day_hours", phaseOpenedAt: binding.session.openedAt, claimedAt,
      cashUsd: 0, triggerPrice: 0, limitFloor: order.intent.limitPrice,
    };
    try {
      // Commit the private reviewed ticket and one-shot status atomically, before any HTTP request.
      const ready = store.updateOrder(order.id, { verdict, updatedAt: claimedAt });
      ledger.claim(ready, claim);
    } catch {
      const current = store.getOrder(order.id);
      if (current?.status === "triggering") return current;
      return update({ status: "rejected_risk", verdict: refused("The reviewed sale could not be durably claimed. No request was sent.") });
    }
    pending.delete(order.id);
    let refusedBeforeEffect = false;
    let next: OrderRecord;
    try {
      const brokerOrderId = await reviewed.place(() => {
        try {
          const now = clock.now();
          const storeOrder = store.getOrder(order.id);
          if (!storeOrder || storeOrder.status !== "triggering" ||
              JSON.stringify(ledger.get(order.id)) !== JSON.stringify(claim) ||
              JSON.stringify(storeOrder.intent) !== binding.intent || storeOrder.ownerMessageId !== binding.ownerMessageId ||
              now < reviewStarted || now - reviewStarted > AFTER_HOURS_FRESH_MS ||
              (source === "auto" && store.getSettings().mode !== "auto") ||
              !check(order.intent, binding, finalFacts, order.id).approved) {
            throw new Error("The reviewed order is no longer eligible for placement.");
          }
        } catch (error) {
          refusedBeforeEffect = true;
          throw error;
        }
      });
      if (!brokerOrderId) throw new Error("Missing broker order ID");
      next = ledger.apply(order.id, { status: "submitted", brokerOrderId, updatedAt: clock.now() });
    } catch {
      if (refusedBeforeEffect) {
        return update({ status: "rejected_risk", verdict: refused("Trading controls, quote, or original execution window changed before send.") });
      }
      return update({ error: UNCERTAIN });
    }
    bus.publish({ type: "order", order: next });
    return next;
  }

  async function submit(intent: OrderIntent, createdAt: number, cycleId?: string, ownerMessageId?: string): Promise<OrderRecord> {
    const session = sessionAt(createdAt);
    let binding: Binding | undefined;
    let verdict: RiskVerdict;
    if (!session || !adapter || !ledger) {
      verdict = refused("No verified Robinhood 24 Hour Market execution window is available.");
    } else if (intent.side !== "sell" || !isWholeDayLimit(intent)) {
      verdict = refused(intent.side === "buy"
        ? "24 Hour Market buys are blocked because required protection cannot be armed with the order."
        : "24 Hour Market permits only whole-share day-limit reducing sales, with no stop.");
    } else {
      try {
        const facts = await adapter.facts(intent.symbol, session);
        binding = { session, pin: facts.accountPin, ownerMessageId, intent: JSON.stringify(intent) };
        verdict = check(intent, binding, facts);
      } catch {
        verdict = refused("No fresh venue quote or exact-symbol 24 Hour Market eligibility was verified for the dedicated account.");
      }
    }
    const order = store.addOrder({ createdAt, updatedAt: clock.now(),
      ...(cycleId === undefined ? {} : { cycleId }), ...(ownerMessageId === undefined ? {} : { ownerMessageId }),
      intent, verdict, status: verdict.approved ? "pending_approval" : "rejected_risk" });
    if (binding && verdict.approved) {
      pending.set(order.id, binding);
      if (ownerMessageId === undefined && store.getSettings().mode === "auto") return dispatch(order, "auto");
    }
    bus.publish({ type: "order", order });
    return order;
  }

  return {
    handles: (intent: OrderIntent, now: number) => adapter !== undefined && !intent.longOption &&
      !isCryptoSymbol(intent.symbol) && !calendar.clock(now).isOpen,
    existingConflict,
    submit,
    approve: (order: OrderRecord) => dispatch(order, "approval"),
    isExpired(order: OrderRecord, now: number) {
      const binding = pending.get(order.id);
      return !binding || !inSession(binding.session, now);
    },
    forget: (id: string) => pending.delete(id),
    standalone,
    recover() {
      if (startupRecovered) return;
      startupRecovered = true;
      for (const order of store.ordersSince(0)) {
        if (!standalone(order) || order.status !== "triggering" || order.brokerOrderId) continue;
        // Legacy uncertain rows cannot be safely adopted without the exact
        // original reference and claim time. Keep them quarantined.
        const error = ledger?.get(order.id)?.standaloneReducing ? UNCERTAIN : LEGACY_UNCERTAIN;
        bus.publish({ type: "order", order: order.error === error ? order : store.updateOrder(order.id, { error }) });
      }
    },
    async reconcile(orderId: string, brokerOrderId: string) {
      const order = store.getOrder(orderId);
      const claim = ledger?.get(orderId);
      if (!reconciliation || !ledger || !order || !standalone(order) || !claim?.standaloneReducing ||
          order.status !== "triggering" || order.brokerOrderId ||
          !ReconcileEquityOrderSchema.safeParse({ brokerOrderId, confirmed: true }).success ||
          !isWholeDayLimit(order.intent) || claim.route !== "all_day_hours" ||
          JSON.stringify(ticketOf(order.intent)) !== JSON.stringify(claim.ticket) ||
          store.ordersSince(0).some((candidate) => candidate.brokerOrderId === brokerOrderId)) {
        throw new Error("The original reducing sale is not eligible for exact reconciliation.");
      }
      const state = await reconciliation.state({ ...order, brokerOrderId }, claim.accountPin, claim.route,
        { from: claim.claimedAt - 5_000, until: Math.min(clock.now(), claim.claimedAt + 120_000) });
      const next = ledger.apply(orderId, { ...state, brokerOrderId, updatedAt: clock.now(), error: state.error,
        review: "Owner attested to the exact Robinhood order ID; Longbow verified the pinned account, ticket and placement window." });
      orderChanged(deps, next);
      return next;
    },
    async sync() {
      if (!reconciliation) return;
      for (const order of store.ordersSince(0).filter((o) => standalone(o) && o.brokerOrderId && WORKING.includes(o.status))) {
        try {
          const claim = ledger?.get(order.id);
          const pin = claim?.accountPin ?? store.afterHoursEquityPins?.get(order.id);
          if (!pin) continue;
          if (claim && JSON.stringify(ticketOf(order.intent)) !== JSON.stringify(claim.ticket)) throw new Error("Reducing sale ticket changed");
          const patch = await reconciliation.state(order, pin);
          if (patch.status !== order.status || patch.filledQuantity !== order.filledQuantity || patch.averageFillPrice !== order.averageFillPrice) {
            orderChanged(deps, store.updateOrder(order.id, { ...patch, updatedAt: clock.now() }));
          }
        } catch {
          deps.log.warn("24 Hour Market equity order reconciliation unavailable", { orderId: order.id });
        }
      }
    },
  };
}
