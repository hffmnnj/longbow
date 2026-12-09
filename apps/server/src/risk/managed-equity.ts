import { isCryptoSymbol, type AccountSnapshot, type OrderIntent, type OrderRecord, type RiskCheck, type RiskVerdict, type Settings } from "@rh/shared";
import { BUY_CANCEL_CONFIRMATION_ID, TriggeredBuyCancelError, type Clock, type EventBus, type Logger,
  type ManagedBuyCancelClaim, type ManagedEquityClaim, type MarketCalendar, type Store, type TriggeredBuyCancelResult } from "../ports.ts";
import { AFTER_HOURS_FRESH_MS, isWholeDayLimit, type AfterHoursEquityAdapter, type EquityExecutionFacts } from "../robinhood/after-hours-equity.ts";
import { equityExtendedSession, equityProtectionWindow, type EquityExecutionWindow } from "./calendar.ts";
import { countDayTrades, evaluate, sevenDaysAgo } from "./engine.ts";
import { orderChanged } from "./stops.ts";

type Protection = NonNullable<OrderRecord["extendedProtection"]>;
const WORKING = new Set(["triggering", "submitted", "partially_filled"]);
const TERMINAL_STABILITY_MS = 5 * 60_000;
const SESSION_RULE = "market_hours_24h";
const BUY_REMAINDER_WARNING = "The buy remainder may still fill. Longbow does not cancel it automatically; review the original buy in Longbow to request cancellation.";
const BUY_LEGACY_REMAINDER_WARNING = "The buy remainder may still fill. Longbow cannot verify the original receipt for cancellation; check the original buy in Robinhood.";
const BUY_TERMINAL_GRACE_WARNING = "Robinhood reports the buy ended, but its final fill quantity is not yet verified. Late fills may still be recorded.";
const BUY_CANCEL_SENT_WARNING = "A cancellation request was sent to Robinhood. The buy remainder may still fill until the broker confirms it ended.";
const BUY_CANCEL_UNCERTAIN_WARNING = "Cancellation of the buy remainder is unconfirmed. It may still fill. Do not retry; check the original buy in Robinhood.";
export const BUY_UNCONFIRMED = "Buy submission unconfirmed: Robinhood may have accepted or filled it; Longbow cannot protect an unverified fill. Do not resubmit. Check Robinhood and reconcile.";
export const SELL_UNCONFIRMED = "Protective sale unconfirmed: Robinhood may have accepted or filled it. Do not resubmit. Check Robinhood and reconcile.";

interface EntryInputs {
  nextEarningsDate?: string;
  avgDollarVolume20?: number;
  marketDataAvailable: boolean;
  sectorOf: (symbol: string) => string | undefined;
}

interface Deps {
  clock: Clock; calendar: MarketCalendar; store: Store; bus: EventBus; log: Logger;
  adapter?: AfterHoursEquityAdapter;
  allowEffects: boolean;
  connected(): boolean;
  entryInputs(symbol: string, otherSymbols: string[]): Promise<EntryInputs>;
  entryReview?: (intent: OrderIntent, gate: Settings["systemOne"]["gate"]) => Promise<RiskCheck | undefined>;
}

function refused(detail: string, rule = SESSION_RULE): RiskVerdict {
  return { approved: false, isExit: false, checks: [
    { rule: SESSION_RULE, ok: false, detail },
    ...(rule === SESSION_RULE ? [] : [{ rule, ok: false, detail }]),
  ] };
}

/** Authored mapping messages are fixed strings (safe to log verbatim); anything else is logged by name only. */
function mappingDetail(error: unknown): { name?: string; detail?: string } {
  if (!(error instanceof Error)) return {};
  return error.name === "BrokerMappingError"
    ? { name: error.name, detail: error.message.slice(0, 240) }
    : { name: error.name };
}
const guardSettings = (s: Settings) => JSON.stringify([s.mode, s.killSwitch, s.drawdownHalted, s.risk, s.systemOne]);
const exactPrice = (price: number) => price > 0 && Number.isFinite(price) && Number(price.toFixed(price >= 1 ? 2 : 4)) === price;
const ticketOf = ({ symbol, side, quantity, limitPrice, orderType, timeInForce }: OrderIntent): ManagedEquityClaim["ticket"] =>
  ({ symbol, side, quantity, limitPrice, orderType, timeInForce });
const matchingClaim = (order: OrderRecord, claim: ManagedEquityClaim) => JSON.stringify(ticketOf(order.intent)) === JSON.stringify(claim.ticket);

export function createManagedEquity(deps: Deps) {
  const { store, clock, calendar, adapter, bus } = deps;
  const ledger = store.managedEquity;
  const cancels = store.managedBuyCancels;
  let startupRecovered = false;
  const pending = new Map<string, { pin: string; window: EquityExecutionWindow; intent: string; protection: string }>();
  const initialWindow = (time: number) => equityExtendedSession(calendar.clock(time));
  const protectionWindow = (time: number) => equityProtectionWindow(calendar.clock(time));
  const route = (window: EquityExecutionWindow) => window.kind === "regular" ? "regular_hours" : "all_day_hours";
  const sameWindow = (window: EquityExecutionWindow, now: number) => protectionWindow(now)?.openedAt === window.openedAt &&
    now >= window.openedAt && now < window.endsAt;
  const publish = (order: OrderRecord) => bus.publish({ type: "order", order });
  const effectAllowed = () => {
    const current = store.getSettings();
    return deps.allowEffects && !current.killSwitch && current.mode !== "off";
  };
  const PROTECTION_PAUSED = "Contingent protection is paused by trading controls. Confirmed shares may be unprotected while it is paused.";
  const PROTECTION_UNAVAILABLE = "Fresh quotes, pinned-account inventory, or verified order state unavailable; contingent protection may be inactive.";
  const PROTECTION_SEND_UNAVAILABLE = "The protective sale could not be reviewed or sent. Confirmed shares may be unprotected. Check the position and orders in Robinhood.";
  const PROTECTION_ORDER_ENDED = "The protective sale ended with confirmed shares remaining. No replacement will be sent in this phase. Check the position and orders in Robinhood.";

  const workingBuy = (order: OrderRecord) => order.intent.side === "buy" &&
    (order.status === "submitted" || order.status === "partially_filled");

  function remainderWarning(parent: OrderRecord, protection: Protection, error?: string, claim = ledger?.get(parent.id)): string | undefined {
    const base = [BUY_REMAINDER_WARNING, BUY_LEGACY_REMAINDER_WARNING, BUY_TERMINAL_GRACE_WARNING, BUY_CANCEL_SENT_WARNING, BUY_CANCEL_UNCERTAIN_WARNING]
      .reduce<string | undefined>((text, warning) => text === warning ? undefined : text?.replace(` ${warning}`, ""), error);
    const latched = protection.state === "triggered" || protection.state === "unconfirmed" && children(parent.id).length > 0;
    if (!latched || parent.intent.side !== "buy") return base;
    let warning: string | undefined;
    if (workingBuy(parent)) {
      const cancel = cancels?.active(parent.id);
      if (cancel) warning = cancel.state === "requested" ? BUY_CANCEL_SENT_WARNING : BUY_CANCEL_UNCERTAIN_WARNING;
      else warning = parent.brokerOrderId && claim?.confirmedBrokerOrderId === parent.brokerOrderId
        ? BUY_REMAINDER_WARNING : BUY_LEGACY_REMAINDER_WARNING;
    } else if (claim && unsettledTerminal(parent, claim)) {
      warning = BUY_TERMINAL_GRACE_WARNING;
    }
    return base && warning ? `${base} ${warning}` : warning ?? base;
  }

  function markProtectionUnavailable(parentId: string, reason = PROTECTION_UNAVAILABLE) {
    const parent = store.getOrder(parentId);
    const protection = parent?.extendedProtection;
    if (parent && protection && protection.state !== "complete") {
      const error = remainderWarning(parent, protection, reason);
      if ((protection.remainingShares > 0 || error !== reason) && parent.error !== error) patchOrder(parent, { error });
    }
  }

  function active() {
    return (ledger?.list() ?? []).flatMap((claim) => {
      const order = store.getOrder(claim.orderId);
      return order && !claim.standaloneReducing ? [{ claim, order }] : [];
    });
  }
  const unsettledTerminal = (order: OrderRecord, claim: ManagedEquityClaim) => order.brokerOrderId !== undefined &&
    (order.status === "cancelled" || order.status === "failed") && claim.terminalVerifiedAt === undefined;
  const reserved = (order: OrderRecord, claim: ManagedEquityClaim) => WORKING.has(order.status) || unsettledTerminal(order, claim);

  function conflict(symbol: string): boolean {
    return active().some(({ claim, order }) => order.intent.symbol === symbol &&
      (reserved(order, claim) || claim.parentId === undefined && order.extendedProtection?.state !== "complete"));
  }

  function reservedCash(): number {
    return active().reduce((sum, { claim, order }) => {
      return sum + (claim.parentId === undefined && reserved(order, claim)
        ? Math.max(0, claim.cashUsd - (order.filledQuantity ?? 0) * order.intent.limitPrice) : 0);
    }, 0);
  }

  function commitments(exceptId?: string) {
    return store.ordersSince(0)
      .filter((o) => {
        if (o.id === exceptId || o.intent.longOption || isCryptoSymbol(o.intent.symbol) || o.intent.side !== "buy") return false;
        const claim = ledger?.get(o.id);
        return WORKING.has(o.status) || claim !== undefined && reserved(o, claim);
      })
      .map((o) => ({ ...o.intent, quantity: Math.max(0, o.intent.quantity - (o.filledQuantity ?? 0)) }));
  }

  function possibleDays(order: OrderRecord): readonly string[] {
    const claim = ledger?.get(order.id);
    if (!claim) return [calendar.etDate(order.createdAt)];
    const submittedEt = calendar.etDate(claim.phaseOpenedAt);
    const initialDay = protectionWindow(claim.phaseOpenedAt)?.tradingDay ?? submittedEt;
    const activeOrLastAt = WORKING.has(order.status) ? clock.now() : claim.terminalObservedAt ?? order.updatedAt;
    const lastDay = calendar.etDate(activeOrLastAt);
    const lower = Date.parse(initialDay);
    const upper = Date.parse(lastDay);
    // Only the seven-day risk lookback matters. Keep the original assigned
    // trading date even before midnight, plus each plausible later ET date.
    const days = new Set([initialDay]);
    for (let t = Math.max(lower, upper - 7 * 86_400_000); t <= upper; t += 86_400_000) {
      days.add(new Date(t).toISOString().slice(0, 10));
    }
    return [...days];
  }

  const currentFacts = (facts: EquityExecutionFacts, window: EquityExecutionWindow, now: number) =>
    sameWindow(window, now) && now >= facts.observedFrom && now - facts.observedFrom <= AFTER_HOURS_FRESH_MS &&
    facts.quote.at >= Math.max(window.openedAt, now - AFTER_HOURS_FRESH_MS) && facts.quote.at <= now &&
    Number.isFinite(facts.quote.bid) && Number.isFinite(facts.quote.ask) && facts.quote.bid > 0 && facts.quote.ask >= facts.quote.bid;

  function entryRisk(intent: OrderIntent, window: EquityExecutionWindow, facts: EquityExecutionFacts, inputs: EntryInputs, currentId?: string, ownerDirected = false): RiskVerdict {
    const now = clock.now(), settings = store.getSettings();
    if (!currentFacts(facts, window, now) || facts.quote.symbol !== intent.symbol) return refused("No fresh, same-phase execution book.", "quote_fresh");
    // Broker working buys in other symbols (e.g. a Robinhood DRIP micro-buy)
    // no longer block every entry: their cash is reserved below instead.
    // Without commitment detail the strict blanket refusal stands.
    const brokerBuys = facts.workingBuyCommitments;
    const workingConflict = brokerBuys === undefined
      ? !facts.workingEquityIds || facts.workingEquityIds.length !== 0
      : brokerBuys.some((buy) => buy.symbol === intent.symbol);
    if (workingConflict ||
        facts.snapshot.positions.some((p) => p.symbol === intent.symbol) ||
        store.ordersSince(0).some((o) => o.id !== currentId && o.intent.symbol === intent.symbol &&
          !o.intent.longOption && (o.status === "held" || WORKING.has(o.status))) ||
        active().some(({ order }) => order.id !== currentId && order.intent.symbol === intent.symbol &&
          (WORKING.has(order.status) || order.extendedProtection !== undefined && order.extendedProtection.state !== "complete"))) {
      return refused("24 Hour Market buys require a flat symbol with no overlapping orders or protection.");
    }
    if (intent.invalidationPrice >= facts.quote.bid) return refused("The immutable protection trigger must start below the fresh bid.");
    if (facts.snapshot.settledCash === undefined || !Number.isFinite(facts.snapshot.settledCash)) return refused("Unleveraged settled cash could not be verified.", "cash");
    const open = commitments(currentId);
    const cashCommitments = open.reduce((sum, o) => sum + o.quantity * o.limitPrice, 0) +
      (brokerBuys ?? []).reduce((sum, buy) => sum + buy.quantity * buy.price, 0);
    const account: AccountSnapshot = { ...facts.snapshot, buyingPower: Math.max(0, facts.snapshot.buyingPower - cashCommitments),
      settledCash: Math.max(0, facts.snapshot.settledCash - cashCommitments) };
    const recentOrders = store.ordersSince(sevenDaysAgo(now)).filter((o) => o.id !== currentId);
    const currentMarks = store.equityMarks(window.tradingDay);
    const prior = store.equitySeries().filter((m) => m.etDate < window.tradingDay &&
      Date.parse(window.tradingDay) - Date.parse(m.etDate) <= 7 * 86_400_000).at(-1);
    if (!prior || !Number.isFinite(prior.dayStart) || prior.dayStart <= 0) {
      return refused("A verified prior equity baseline is required for the extended-session daily-loss halt.", "daily_loss");
    }
    const equityMarks = { ...currentMarks, dayStart: Math.max(prior.dayStart, currentMarks.dayStart ?? 0) };
    const possibleDayTrades = countDayTrades(recentOrders, window.tradingDay, calendar.tradingDaysBetween, possibleDays);
    if (possibleDayTrades >= settings.risk.maxDayTrades5d) return refused("Day-trade capacity cannot arm a same-day protective sale.", "day_trades");
    const verdict = evaluate({
      ...inputs, intent, settings, account, quote: facts.quote, market: calendar.clock(now), ownerDirected,
      ...(window.kind === "regular" ? {} : { afterHoursEquity: { session: window, freshTrade: false, guardedEntry: true } }),
      equityMarks, equityOrderDays: possibleDays,
      recentOrders, openBuyCommitments: open,
      tradingDaysBetween: calendar.tradingDaysBetween, now,
    });
    if (verdict.checks.some((c) => c.rule === "drawdown" && !c.ok) && !settings.drawdownHalted) {
      store.patchSettings({ drawdownHalted: true, drawdownHaltedMonth: calendar.etDate(now).slice(0, 7) });
    }
    return { ...verdict, checks: [{ rule: SESSION_RULE, ok: true, detail: "24 Hour Market day limit, with best-effort contingent protection." }, ...verdict.checks] };
  }

  async function inputsFor(intent: OrderIntent, facts: EquityExecutionFacts): Promise<EntryInputs> {
    return deps.entryInputs(intent.symbol, [...facts.snapshot.positions.map((p) => p.symbol), ...commitments().map((o) => o.symbol)]);
  }

  type Dispatch = {
    order: OrderRecord; pin: string; window: EquityExecutionWindow; facts: EquityExecutionFacts;
    reviewed: Awaited<ReturnType<AfterHoursEquityAdapter["review"]>>;
    recheck: () => boolean; parent?: OrderRecord; reviewBegan: number;
  };

  function patchOrder(order: OrderRecord, patch: Parameters<Store["updateOrder"]>[1]): OrderRecord {
    const p = order.extendedProtection;
    const closedUnsent = order.status === "pending_approval" && p &&
      (patch.status === "expired" || patch.status === "rejected_risk");
    const updated = store.updateOrder(order.id, { ...(closedUnsent ? {
      extendedProtection: { ...p, state: "complete" as const },
    } : {}), ...patch, updatedAt: clock.now() });
    publish(updated);
    return updated;
  }

  async function dispatch({ order, pin, window, facts, reviewed, recheck, parent, reviewBegan }: Dispatch): Promise<OrderRecord> {
    const protection = parent?.extendedProtection ?? order.extendedProtection;
    if (!ledger || !protection || !reviewed.refId || !reviewed.payloadDigest) {
      return patchOrder(order, { status: "rejected_risk", verdict: refused("Reviewed managed order cannot be durably claimed.") });
    }
    const claim: ManagedEquityClaim = {
      orderId: order.id, ...(parent ? { parentId: parent.id } : {}),
      accountPin: pin, route: route(window), refId: reviewed.refId, payloadDigest: reviewed.payloadDigest,
      ticket: ticketOf(order.intent),
      phaseOpenedAt: window.openedAt, claimedAt: clock.now(),
      cashUsd: parent ? 0 : order.intent.quantity * order.intent.limitPrice,
      triggerPrice: protection.triggerPrice, limitFloor: protection.limitFloor,
    };
    const settings = guardSettings(store.getSettings());
    ledger.claim(order, claim);
    let localRefusal = false;
    let id: string;
    try {
      id = await reviewed.place(() => {
        const now = clock.now(), claimed = store.getOrder(order.id);
        if (!effectAllowed() || now < reviewBegan || now - reviewBegan > AFTER_HOURS_FRESH_MS || !currentFacts(facts, window, now) ||
            guardSettings(store.getSettings()) !== settings || facts.accountPin !== pin ||
            JSON.stringify(ledger.get(order.id)) !== JSON.stringify(claim) ||
            claimed?.status !== "triggering" || JSON.stringify(claimed.intent) !== JSON.stringify(order.intent) ||
            (!parent && JSON.stringify(claimed.extendedProtection) !== JSON.stringify(order.extendedProtection)) ||
            !recheck()) {
          localRefusal = true;
          throw new Error("Managed equity venue facts, settings, or reservation changed before send");
        }
      });
      if (!id || store.ordersSince(0).some((o) => o.id !== order.id && o.brokerOrderId === id)) throw new Error("Missing or conflicting broker ID");
    } catch {
      if (localRefusal) {
        const next = ledger.apply(order.id, { status: "rejected_risk", updatedAt: clock.now(),
          ...(parent ? {} : { extendedProtection: { ...protection, state: "complete" } }),
          error: "No request sent: managed equity placement checks changed." });
        publish(next);
        return next;
      }
      return unconfirmed(order, claim);
    }
    const next = ledger.apply(order.id, { status: "submitted", brokerOrderId: id, updatedAt: clock.now() },
      undefined, { confirmedBrokerOrderId: id });
    publish(next);
    return next;
  }

  async function placeParent(order: OrderRecord, source: "auto" | "approval") {
    const binding = pending.get(order.id);
    if (!adapter || !deps.allowEffects || !binding || !sameWindow(binding.window, clock.now())) return patchOrder(order, { status: "expired" });
    if (JSON.stringify(order.intent) !== binding.intent || JSON.stringify(order.extendedProtection) !== binding.protection) {
      return patchOrder(order, { status: "expired", error: "The original protection or order terms changed; submit for a new approval." });
    }
    const { window, pin } = binding;
    const ownerDirected = order.ownerMessageId !== undefined;
    try {
      const first = await adapter.facts(order.intent.symbol, window, pin, "entry");
      const inputs = await inputsFor(order.intent, first);
      const initial = entryRisk(order.intent, window, first, inputs, undefined, ownerDirected);
      if (!initial.approved || first.accountPin !== pin) return patchOrder(order, { status: "rejected_risk", verdict: initial });
      const settings = store.getSettings();
      if (source === "auto" && settings.mode === "approve") return patchOrder(order, { verdict: initial });
      const systemOne = JSON.stringify(settings.systemOne);
      const rawAdvisory = settings.systemOne.enabled && settings.systemOne.gate !== "off"
        ? await deps.entryReview?.(order.intent, settings.systemOne.gate).catch(() => undefined) : undefined;
      const advisory = rawAdvisory === undefined || !ownerDirected ? rawAdvisory : { ...rawAdvisory, ok: true };
      if (advisory && !advisory.ok) return patchOrder(order, { status: "rejected_risk",
        verdict: { ...initial, approved: false, checks: [...initial.checks, advisory] } });
      const began = clock.now();
      const reviewed = await adapter.review(order, pin, route(window));
      const facts = await adapter.facts(order.intent.symbol, window, pin, "entry");
      const finalInputs = await inputsFor(order.intent, facts);
      const final = entryRisk(order.intent, window, facts, finalInputs, undefined, ownerDirected);
      const current = store.getSettings();
      if (!sameWindow(window, clock.now())) return patchOrder(order, { status: "expired" });
      if (!final.approved || facts.accountPin !== pin || systemOne !== JSON.stringify(current.systemOne) ||
          clock.now() - began > AFTER_HOURS_FRESH_MS) return patchOrder(order, { status: "rejected_risk",
        verdict: final.approved ? refused("Broker or System One review changed before send.") : final });
      if (source === "auto" && current.mode !== "auto") return patchOrder(order, { verdict: final });
      // This exact reviewed public order and its private claim are persisted
      // before the first possible HTTP attempt.
      const ready = store.updateOrder(order.id, { verdict: advisory ? { ...final, checks: [...final.checks, advisory] } : final, updatedAt: clock.now() });
      const placement = await dispatch({ order: ready, pin, window, facts, reviewed, reviewBegan: began,
        recheck: () => entryRisk(order.intent, window, facts, finalInputs, order.id, ownerDirected).approved });
      return placement;
    } catch (error) {
      deps.log.warn("managed placement recheck failed", { orderId: order.id, ...mappingDetail(error) });
      const current = store.getOrder(order.id);
      const claim = ledger?.get(order.id);
      if (current && claim && current.status === "triggering") return unconfirmed(current, claim);
      if (current && current.status !== "pending_approval") return current;
      return patchOrder(order, { status: sameWindow(window, clock.now()) ? "rejected_risk" : "expired",
        verdict: refused("Broker account, entry evidence, or review unavailable. No request sent.") });
    } finally {
      if (store.getOrder(order.id)?.status !== "pending_approval") pending.delete(order.id);
    }
  }

  async function submit(intent: OrderIntent, createdAt: number, cycleId?: string, ownerMessageId?: string): Promise<OrderRecord> {
    const window = initialWindow(createdAt);
    let verdict: RiskVerdict;
    let facts: EquityExecutionFacts | undefined;
    if (!window || !adapter || !ledger || !isWholeDayLimit(intent) || !exactPrice(intent.invalidationPrice) ||
        !exactPrice(intent.limitPrice) || intent.invalidationPrice >= intent.limitPrice) {
      verdict = refused("Eligible buys require a whole-share day limit and an exact, lower immutable protection floor.");
    } else {
      try {
        facts = await adapter.facts(intent.symbol, window, undefined, "entry");
        verdict = entryRisk(intent, window, facts, await inputsFor(intent, facts), undefined, ownerMessageId !== undefined);
        if (ownerMessageId !== undefined && verdict.approved) {
          verdict = { ...verdict, checks: [...verdict.checks, { rule: "market_hours_24h_owner", ok: true,
            detail: "owner order: protection trigger and floor at the invalidation price are bound to this ticket; placement waits for the owner's tap." }] };
        }
      } catch (error) {
        deps.log.warn("managed submit facts unavailable", { symbol: intent.symbol, ...mappingDetail(error) });
        verdict = refused("Fresh broker account, eligibility, settled cash or overlapping order facts unavailable.");
      }
    }
    const order = store.addOrder({ createdAt, updatedAt: clock.now(),
      ...(ownerMessageId === undefined ? {} : { ownerMessageId }), ...(cycleId === undefined ? {} : { cycleId }),
      intent, verdict, status: verdict.approved ? "pending_approval" : "rejected_risk",
      ...(verdict.approved ? { extendedProtection: { state: "awaiting_fill", triggerPrice: intent.invalidationPrice,
        limitFloor: intent.invalidationPrice, remainingShares: 0 } } : {}),
    });
    if (window && facts && order.extendedProtection) {
      pending.set(order.id, { pin: facts.accountPin, window, intent: JSON.stringify(order.intent),
        protection: JSON.stringify(order.extendedProtection) });
      if (ownerMessageId === undefined && store.getSettings().mode === "auto") return placeParent(order, "auto");
    }
    publish(order);
    return order;
  }

  function unconfirmed(order: OrderRecord, claim: ManagedEquityClaim) {
    if (!ledger) return order;
    const parent = claim.parentId ? store.getOrder(claim.parentId) : order;
    const p = parent?.extendedProtection;
    const patch = p ? { extendedProtection: { ...p, state: "unconfirmed" as const }, updatedAt: clock.now() } : {};
    const terminalMessage = claim.parentId ? SELL_UNCONFIRMED : BUY_UNCONFIRMED;
    if (order.error === terminalMessage && p?.state === "unconfirmed") return order;
    const next = ledger.apply(order.id, { error: terminalMessage, updatedAt: clock.now(), ...(claim.parentId ? {} : patch) },
      claim.parentId && parent ? { id: parent.id, patch } : undefined);
    orderChanged(deps, next);
    if (claim.parentId && parent) publish(store.getOrder(parent.id)!);
    return next;
  }

  function projection(parent: OrderRecord, parentClaim: ManagedEquityClaim, childRows: Array<{ claim: ManagedEquityClaim; order: OrderRecord }>): Protection {
    const old = parent.extendedProtection!;
    const remainingShares = (parent.filledQuantity ?? 0) - childRows.reduce((s, { order }) => s + (order.filledQuantity ?? 0), 0);
    const uncertain = parent.status === "triggering" && !parent.brokerOrderId ||
      childRows.some(({ order }) => order.status === "triggering" && !order.brokerOrderId);
    const done = !reserved(parent, parentClaim) && remainingShares === 0 && !childRows.some(({ order, claim }) => reserved(order, claim));
    const latched = old.state === "triggered" || childRows.length > 0;
    return { ...old, triggerPrice: parentClaim.triggerPrice, limitFloor: parentClaim.limitFloor, remainingShares: Math.max(0, remainingShares),
      state: remainingShares < 0 || uncertain ? "unconfirmed" : done ? "complete"
        : latched ? "triggered" : remainingShares === 0 ? "awaiting_fill" : "monitoring" };
  }

  function children(parentId: string) {
    return active().filter(({ claim }) => claim.parentId === parentId);
  }

  function applyState(order: OrderRecord, claim: ManagedEquityClaim, patch: Parameters<Store["updateOrder"]>[1],
    progress?: Pick<ManagedEquityClaim, "terminalObservedAt" | "terminalVerifiedAt" | "confirmedBrokerOrderId">) {
    if (!ledger) return order;
    const next = { ...order, ...patch };
    const parent = claim.parentId ? store.getOrder(claim.parentId) : next;
    if (!parent?.extendedProtection) return order;
    const revisedClaim = { ...claim, ...progress };
    const parentClaim = claim.parentId ? ledger.get(parent.id) : revisedClaim;
    if (!parentClaim) return order;
    const childRows = children(parent.id).map((row) => row.order.id === order.id ? { claim: revisedClaim, order: next } : row);
    if (childRows.reduce((sum, { order }) => sum + (order.filledQuantity ?? 0), 0) > (parent.filledQuantity ?? 0)) {
      throw new Error("Cumulative protective fills exceed confirmed parent shares");
    }
    const protection = projection(parent, parentClaim, childRows);
    const paused = !effectAllowed() && protection.remainingShares > 0 && protection.state !== "unconfirmed";
    const parentPatch = { extendedProtection: paused && protection.state !== "triggered"
      ? { ...protection, state: "unconfirmed" as const } : protection, updatedAt: clock.now(),
      error: remainderWarning(parent, protection, paused ? PROTECTION_PAUSED : parent.error, parentClaim) };
    const updated = ledger.apply(order.id, { ...patch, updatedAt: clock.now(), ...(claim.parentId ? {} : parentPatch) },
      claim.parentId ? { id: parent.id, patch: parentPatch } : undefined, progress);
    orderChanged(deps, updated);
    if (claim.parentId) publish(store.getOrder(parent.id)!);
    return updated;
  }

  function childRisk(intent: OrderIntent, parent: OrderRecord, claim: ManagedEquityClaim, window: EquityExecutionWindow, facts: EquityExecutionFacts, ownId?: string): RiskVerdict {
    const now = clock.now(), settings = store.getSettings();
    if (!currentFacts(facts, window, now) || facts.accountPin !== claim.accountPin || facts.quote.symbol !== intent.symbol) {
      return refused("Stale or wrong-account quote cannot drive protection.");
    }
    const held = facts.snapshot.positions.filter((p) => p.symbol === intent.symbol);
    const remaining = parent.extendedProtection?.remainingShares;
    const workingElsewhere = facts.workingEquityIds?.some((id) => id !== parent.brokerOrderId);
    const known = new Set([parent.brokerOrderId, ...children(parent.id).map(({ order }) => order.brokerOrderId)]);
    const sellable = held[0]?.sharesAvailableForSells;
    if (remaining !== intent.quantity || held.length !== 1 || held[0]!.quantity !== remaining ||
        sellable === undefined || !Number.isFinite(sellable) || sellable < intent.quantity || sellable > remaining ||
        !facts.workingEquityIds || workingElsewhere || !facts.changedEquityIds || facts.changedEquityIds.some((id) => !known.has(id)) ||
        children(parent.id).some(({ claim: c, order }) => order.id !== ownId && reserved(order, c))) {
      return refused("Broker inventory, sell reservations, or working-order facts do not match the confirmed protection obligation.");
    }
    const result = evaluate({
      intent, settings, account: facts.snapshot, quote: facts.quote, market: calendar.clock(now), managedProtection: true,
      ...(window.kind === "regular" ? {} : { afterHoursEquity: { session: window, freshTrade: true } }),
      equityMarks: store.equityMarks(calendar.etDate(now)), equityOrderDays: possibleDays,
      recentOrders: store.ordersSince(sevenDaysAgo(now)).filter((o) => o.id !== ownId),
      marketDataAvailable: false, sectorOf: () => undefined, tradingDaysBetween: calendar.tradingDaysBetween, now,
    });
    return { ...result, checks: [{ rule: SESSION_RULE, ok: true, detail: "Latched best-effort protective limit sale." }, ...result.checks] };
  }

  function pauseForChildRisk(parent: OrderRecord, protection: Protection, verdict: RiskVerdict) {
    const failures = verdict.checks.filter((check) => !check.ok && check.rule !== SESSION_RULE);
    const reason = failures.map((check) => check.rule).join(", ") || "protection review";
    const error = remainderWarning(parent, protection,
      `Contingent protection is paused by risk controls (${reason}). Confirmed shares may be unprotected. Check the position and orders in Robinhood.`);
    // Keep the trigger latched even if the book later recovers. A paused
    // trigger is not a sale in flight, nor authorization to change the floor.
    if (parent.extendedProtection?.state !== "triggered" || parent.error !== error) {
      patchOrder(parent, { extendedProtection: protection, error });
    }
  }

  async function watch(parent: OrderRecord, claim: ManagedEquityClaim) {
    const p = parent.extendedProtection;
    const window = protectionWindow(clock.now());
    if (!p || !parent.brokerOrderId || !adapter || (!p.remainingShares && !workingBuy(parent))) return;
    if (!matchingClaim(parent, claim)) {
      markProtectionUnavailable(parent.id);
      return;
    }
    const ownChildren = children(parent.id);
    if (ownChildren.some(({ order }) => order.status === "triggering" && !order.brokerOrderId)) return;
    if (!effectAllowed()) {
      const error = remainderWarning(parent, p, PROTECTION_PAUSED);
      if ((p.remainingShares > 0 || p.state === "triggered") && parent.error !== error) {
        patchOrder(parent, { error, extendedProtection: { ...p, state: p.state === "triggered" ? "triggered" : "unconfirmed" } });
      }
      return;
    }
    if (!window) {
      markProtectionUnavailable(parent.id);
      return;
    }
    const facts = await adapter.facts(parent.intent.symbol, window, claim.accountPin, "protection", claim.claimedAt - 5_000);
    if (!currentFacts(facts, window, clock.now()) || facts.accountPin !== claim.accountPin || facts.quote.symbol !== parent.intent.symbol) {
      markProtectionUnavailable(parent.id);
      return;
    }
    const triggered = p.state === "triggered" || ownChildren.length > 0 || facts.quote.bid <= claim.triggerPrice;
    const observed: Protection = { ...p, state: triggered ? "triggered" : p.remainingShares ? "monitoring" : "awaiting_fill", checkedAt: clock.now() };
    // A breach invalidates additional exposure even if the entry has not
    // filled yet. Latch it before a child review or any possible broker effect.
    if (triggered && p.state !== "triggered") {
      parent = patchOrder(parent, { extendedProtection: observed, error: remainderWarning(parent, observed, parent.error) });
    }
    if (p.remainingShares === 0) {
      const error = remainderWarning(parent, observed);
      if (parent.error !== error) patchOrder(parent, { extendedProtection: observed, error });
      return;
    }
    const knownWorking = new Set([parent.brokerOrderId, ...ownChildren.filter(({ order }) => WORKING.has(order.status))
      .flatMap(({ order }) => order.brokerOrderId ? [order.brokerOrderId] : [])]);
    const knownChanges = new Set([parent.brokerOrderId, ...ownChildren.map(({ order }) => order.brokerOrderId)]);
    const held = facts.snapshot.positions.filter((entry) => entry.symbol === parent.intent.symbol);
    if (held.length !== 1 || held[0]!.quantity !== p.remainingShares || !facts.workingEquityIds ||
        !facts.changedEquityIds || facts.changedEquityIds.some((id) => !knownChanges.has(id)) ||
        facts.workingEquityIds.some((id) => !knownWorking.has(id))) {
      markProtectionUnavailable(parent.id);
      return;
    }
    // A claimed child can be rejected_risk only by the deterministic local
    // no-send guard. It did not use up the phase's real placement attempt.
    const relatedWorking = ownChildren.some(({ claim: c, order }) => reserved(order, c));
    const attemptedThisPhase = ownChildren.some(({ claim: c, order }) =>
      c.phaseOpenedAt === window.openedAt && order.status !== "filled" && order.status !== "rejected_risk");
    if (!triggered || relatedWorking || attemptedThisPhase) {
      if (triggered && !relatedWorking) {
        markProtectionUnavailable(parent.id, PROTECTION_ORDER_ENDED);
        return;
      }
      patchOrder(parent, { extendedProtection: observed, error: remainderWarning(parent, observed) });
      return;
    }
    const intent: OrderIntent = { ...parent.intent, side: "sell", quantity: p.remainingShares, limitPrice: claim.limitFloor };
    const initial = childRisk(intent, parent, claim, window, facts);
    if (!initial.approved) { pauseForChildRisk(parent, observed, initial); return; }
    // Do not wait for manual cancellation to protect shares already
    // confirmed and sellable. A later fill is a separate obligation.
    const marked = parent;
    const child = store.addOrder({ createdAt: clock.now(), updatedAt: clock.now(), status: "pending_approval", intent, verdict: initial });
    const began = clock.now();
    try {
      const reviewed = await adapter.review(child, claim.accountPin, route(window));
      const finalFacts = await adapter.facts(intent.symbol, window, claim.accountPin, "protection", claim.claimedAt - 5_000);
      const final = childRisk(intent, marked, claim, window, finalFacts, child.id);
      if (!final.approved) {
        patchOrder(child, { status: "rejected_risk", verdict: final });
        pauseForChildRisk(marked, observed, final);
        return;
      }
      const ready = store.updateOrder(child.id, { verdict: final, updatedAt: clock.now() });
      const sale = await dispatch({ order: ready, pin: claim.accountPin, window, facts: finalFacts, parent: marked,
        reviewed, reviewBegan: began, recheck: () => {
          const current = store.getOrder(marked.id);
          return current?.brokerOrderId === marked.brokerOrderId && current?.extendedProtection?.state === "triggered" &&
            matchingClaim(current, claim) && childRisk(intent, current, claim, window, finalFacts, child.id).approved;
        } });
      if (sale.status === "rejected_risk") markProtectionUnavailable(marked.id, PROTECTION_SEND_UNAVAILABLE);
      else if (sale.status === "submitted") patchOrder(marked, { extendedProtection: observed, error: remainderWarning(marked, observed) });
    } catch {
      const current = store.getOrder(child.id);
      const claimed = ledger?.get(child.id);
      if (current?.status === "triggering" && claimed) unconfirmed(current, claimed);
      else if (current?.status === "pending_approval") {
        patchOrder(child, { status: "rejected_risk", verdict: refused("No protective sale sent; broker review unavailable.") });
        markProtectionUnavailable(marked.id, PROTECTION_SEND_UNAVAILABLE);
      }
    }
  }

  async function cancelTriggeredBuy(orderId: string, confirmationId: string, confirmedAt: number): Promise<TriggeredBuyCancelResult> {
    const conflict = (message: string) => new TriggeredBuyCancelError(409, message);
    if (!cancels || !ledger) throw new TriggeredBuyCancelError(503, "Durable buy cancellation is unavailable.");
    if (!BUY_CANCEL_CONFIRMATION_ID.test(orderId) || !BUY_CANCEL_CONFIRMATION_ID.test(confirmationId)) throw conflict("Invalid buy cancellation reference.");
    confirmationId = confirmationId.toLowerCase();
    const freshConfirmation = cancels.consume(orderId, confirmationId);
    const parent = store.getOrder(orderId), entry = ledger.get(orderId);
    function eligible(order: OrderRecord | undefined, claim: ManagedEquityClaim | undefined): order is OrderRecord {
      const p = order?.extendedProtection;
      return !!order && !!claim && claim.parentId === undefined && !claim.standaloneReducing && claim.route === "all_day_hours" &&
        workingBuy(order) && isWholeDayLimit(order.intent) && order.intent.longOption === undefined && !isCryptoSymbol(order.intent.symbol) &&
        p?.state === "triggered" && p.triggerPrice === claim.triggerPrice && p.limitFloor === claim.limitFloor &&
        !!order.brokerOrderId && order.brokerOrderId === claim.confirmedBrokerOrderId && BUY_CANCEL_CONFIRMATION_ID.test(order.brokerOrderId) &&
        (order.filledQuantity ?? 0) < order.intent.quantity && matchingClaim(order, claim) &&
        !store.ordersSince(0).some((other) => other.id !== order.id && other.brokerOrderId === order.brokerOrderId);
    }
    function attachWarning(order: OrderRecord) {
      const p = order.extendedProtection;
      if (!p) return order;
      const error = remainderWarning(order, p, order.error);
      return error === order.error ? order : patchOrder(order, { error });
    }
    if (!eligible(parent, entry) || !entry) throw conflict("The original triggered buy is not verified and working. Check it in Robinhood.");
    if (cancels.active(orderId)) return { order: attachWarning(parent), outcome: "already_requested" };
    if (!freshConfirmation) throw conflict("This confirmation was already used. Review the order and confirm again.");
    if (!adapter?.cancelTriggeredBuy) throw new TriggeredBuyCancelError(503, "The pinned Robinhood cancellation adapter is unavailable.");
    if (!effectAllowed()) throw conflict("Trading controls block cancellation; no request was sent.");
    const fresh = () => clock.now() >= confirmedAt && clock.now() - confirmedAt <= AFTER_HOURS_FRESH_MS;
    if (!fresh() || !deps.connected()) throw conflict("The confirmation or broker connection is stale; no request was sent.");
    const settings = guardSettings(store.getSettings());
    const attempt: ManagedBuyCancelClaim = { orderId, confirmationId, confirmedAt, state: "prepared", brokerOrderId: parent.brokerOrderId!,
      accountPin: entry.accountPin, route: entry.route, ticket: entry.ticket, payloadDigest: entry.payloadDigest };
    const claimed = cancels.claim(parent, entry, attempt);
    if (claimed === "changed") throw conflict("The buy changed before cancellation. Verify the original order and confirm again.");
    if (claimed === "duplicate") return { order: attachWarning(store.getOrder(orderId) ?? parent), outcome: "already_requested" };

    let outcome: Awaited<ReturnType<NonNullable<AfterHoursEquityAdapter["cancelTriggeredBuy"]>>> = "unconfirmed";
    try {
      patchOrder(parent, { error: remainderWarning(parent, parent.extendedProtection!, parent.error, entry) });
      outcome = await adapter.cancelTriggeredBuy(parent, entry.accountPin, entry.route, () => {
        const current = store.getOrder(orderId), currentEntry = ledger.get(orderId);
        const persisted = cancels.active(orderId);
        if (!effectAllowed() || !deps.connected() || !fresh() || guardSettings(store.getSettings()) !== settings ||
            !eligible(current, currentEntry) || current.brokerOrderId !== attempt.brokerOrderId ||
            JSON.stringify(currentEntry) !== JSON.stringify(entry) || !persisted || persisted.state !== "prepared" ||
            persisted.confirmationId !== confirmationId || persisted.brokerOrderId !== attempt.brokerOrderId ||
            persisted.accountPin !== attempt.accountPin || persisted.payloadDigest !== attempt.payloadDigest ||
            persisted.route !== attempt.route || JSON.stringify(persisted.ticket) !== JSON.stringify(attempt.ticket)) {
          throw conflict("The cancellation binding or trading controls changed before dispatch.");
        }
      });
    } catch {
      // An unexpected adapter failure does not prove that nothing was sent.
      deps.log.warn("Managed buy cancellation outcome is uncertain", { orderId });
    }
    const result = outcome === "unavailable" ? "not_sent" : outcome;
    try {
      cancels.finish(confirmationId, result);
    } catch {
      // The durable prepared claim still prevents another cancellation after restart.
      deps.log.warn("Managed buy cancellation result could not be persisted", { orderId });
      return { order: store.getOrder(orderId) ?? parent, outcome: "unconfirmed" };
    }
    const order = attachWarning(store.getOrder(orderId) ?? parent);
    if (outcome === "unavailable") throw new TriggeredBuyCancelError(503, "The pinned Robinhood cancellation adapter is unavailable.");
    if (outcome === "not_sent") throw conflict("No cancellation was sent. Verify the original working buy and confirm again.");
    return { order, outcome };
  }

  return {
    handles: (intent: OrderIntent, now: number) => deps.allowEffects && !!adapter && intent.side === "buy" && !intent.longOption &&
      !isCryptoSymbol(intent.symbol) && !calendar.clock(now).isOpen,
    submit,
    approve: (order: OrderRecord) => placeParent(order, "approval"),
    isExpired: (order: OrderRecord, now: number) => {
      const binding = pending.get(order.id);
      return !binding || !sameWindow(binding.window, now);
    },
    forget: (id: string) => pending.delete(id),
    managed: (order: OrderRecord) => {
      const claim = ledger?.get(order.id);
      return claim !== undefined && !claim.standaloneReducing || order.extendedProtection !== undefined;
    },
    conflict, reservedCash, possibleDays,
    cancelTriggeredBuy,
    riskCommitments: () => active().filter(({ claim, order }) => !claim.parentId && reserved(order, claim))
      .map(({ order }) => ({ ...order.intent, quantity: Math.max(0, order.intent.quantity - (order.filledQuantity ?? 0)) })),
    async reconcile(orderId: string, brokerOrderId: string) {
      const order = store.getOrder(orderId);
      const claim = ledger?.get(orderId);
      if (!adapter || !order || !claim || claim.standaloneReducing || !matchingClaim(order, claim) || order.status !== "triggering" || order.brokerOrderId ||
          store.ordersSince(0).some((o) => o.brokerOrderId === brokerOrderId)) {
        throw new Error("The original managed order is not eligible for reconciliation.");
      }
      const state = await adapter.state({ ...order, brokerOrderId }, claim.accountPin, claim.route,
        { from: claim.claimedAt - 5_000, until: Math.min(clock.now(), claim.claimedAt + 120_000) });
      return applyState(order, claim, { ...state, brokerOrderId, error: undefined,
        review: "Owner attested to the exact Robinhood order ID; the pinned broker account and ticket were verified." },
      { confirmedBrokerOrderId: brokerOrderId, ...(WORKING.has(state.status) ? {} : { terminalObservedAt: clock.now() }) });
    },
    recover() {
      if (startupRecovered) return;
      startupRecovered = true;
      for (const { order, claim } of active()) {
        if (order.status === "triggering" && !order.brokerOrderId) {
          if (unconfirmed(order, claim) === order) publish(order);
        } else if (!claim.parentId && order.extendedProtection?.state === "awaiting_fill" &&
            reserved(order, claim) && children(order.id).length > 0) {
          // Older versions dropped the latch when a child covered all
          // confirmed shares before the parent finished. The child proves it.
          const protection: Protection = { ...order.extendedProtection, state: "triggered" };
          patchOrder(order, { extendedProtection: protection, error: remainderWarning(order, protection, order.error, claim) });
        } else if (!claim.parentId && order.extendedProtection && order.extendedProtection.state !== "complete" &&
          (order.extendedProtection.remainingShares > 0 || order.extendedProtection.state === "triggered" && reserved(order, claim))) {
          // A notifier fresh from startup has not seen this persisted warning.
          const error = remainderWarning(order, order.extendedProtection, order.error, claim);
          if (error !== order.error) patchOrder(order, { error });
          else if (error) publish(order);
        }
      }
    },
    async sync(runProtection: boolean) {
      if (!adapter || !ledger) return;
      const rows = active();
      const failedParents = new Set<string>();
      for (const { claim, order } of rows) {
        if (!reserved(order, claim)) continue;
        if (!order.brokerOrderId) {
          if (order.status === "triggering") unconfirmed(order, claim);
          else failedParents.add(claim.parentId ?? order.id);
          continue;
        }
        try {
          if (!matchingClaim(order, claim) || (claim.confirmedBrokerOrderId !== undefined && order.brokerOrderId !== claim.confirmedBrokerOrderId)) {
            throw new Error("Managed equity record does not match its reviewed ticket or confirmed broker receipt");
          }
          const state = await adapter.state(order, claim.accountPin, claim.route);
          const changed = state.status !== order.status || state.filledQuantity !== order.filledQuantity || state.averageFillPrice !== order.averageFillPrice;
          if (unsettledTerminal(order, claim) && WORKING.has(state.status)) throw new Error("A terminal broker order regressed to working");
          const now = clock.now();
          const terminal = WORKING.has(state.status) ? undefined
            : changed || claim.terminalObservedAt === undefined ? { terminalObservedAt: now }
            : now - claim.terminalObservedAt >= TERMINAL_STABILITY_MS ? { terminalVerifiedAt: now } : undefined;
          if (changed || terminal) applyState(order, claim, state, terminal);
        } catch {
          failedParents.add(claim.parentId ?? order.id);
          deps.log.warn("Managed equity reconciliation unavailable", { orderId: order.id });
        }
      }
      if (!runProtection) return;
      for (const parentId of failedParents) markProtectionUnavailable(parentId);
      for (const { claim } of rows) {
        if (claim.parentId || failedParents.has(claim.orderId)) continue;
        const parent = store.getOrder(claim.orderId), currentClaim = ledger.get(claim.orderId);
        if (!parent || !currentClaim) continue;
        try { await watch(parent, currentClaim); }
        catch {
          markProtectionUnavailable(parent.id);
          deps.log.warn("Contingent equity protection unavailable; the last observation may be stale", { orderId: parent.id });
        }
      }
    },
  };
}
