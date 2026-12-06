import { isCryptoSymbol, type AccountSnapshot, type OrderIntent, type OrderRecord, type RiskCheck, type RiskVerdict, type Settings } from "@rh/shared";
import type { Clock, EventBus, Logger, ManagedEquityClaim, MarketCalendar, Store } from "../ports.ts";
import { AFTER_HOURS_FRESH_MS, isWholeDayLimit, type AfterHoursEquityAdapter, type EquityExecutionFacts } from "../robinhood/after-hours-equity.ts";
import { equityExtendedSession, equityProtectionWindow, type EquityExecutionWindow } from "./calendar.ts";
import { countDayTrades, evaluate, sevenDaysAgo } from "./engine.ts";
import { orderChanged } from "./stops.ts";

type Protection = NonNullable<OrderRecord["extendedProtection"]>;
const WORKING = new Set(["triggering", "submitted", "partially_filled"]);
const TERMINAL_STABILITY_MS = 5 * 60_000;
const SESSION_RULE = "market_hours_24h";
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
  entryInputs(symbol: string, otherSymbols: string[]): Promise<EntryInputs>;
  entryReview?: (intent: OrderIntent, gate: Settings["systemOne"]["gate"]) => Promise<RiskCheck | undefined>;
}

function refused(detail: string, rule = SESSION_RULE): RiskVerdict {
  return { approved: false, isExit: false, checks: [
    { rule: SESSION_RULE, ok: false, detail },
    ...(rule === SESSION_RULE ? [] : [{ rule, ok: false, detail }]),
  ] };
}
const guardSettings = (s: Settings) => JSON.stringify([s.mode, s.killSwitch, s.drawdownHalted, s.risk, s.systemOne]);
const exactPrice = (price: number) => price > 0 && Number.isFinite(price) && Number(price.toFixed(price >= 1 ? 2 : 4)) === price;
const ticketOf = ({ symbol, side, quantity, limitPrice, orderType, timeInForce }: OrderIntent): ManagedEquityClaim["ticket"] =>
  ({ symbol, side, quantity, limitPrice, orderType, timeInForce });
const matchingClaim = (order: OrderRecord, claim: ManagedEquityClaim) => JSON.stringify(ticketOf(order.intent)) === JSON.stringify(claim.ticket);

export function createManagedEquity(deps: Deps) {
  const { store, clock, calendar, adapter, bus } = deps;
  const ledger = store.managedEquity;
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

  function markProtectionUnavailable(parentId: string, error = PROTECTION_UNAVAILABLE) {
    const parent = store.getOrder(parentId);
    const protection = parent?.extendedProtection;
    if (parent && protection && protection.remainingShares > 0 && protection.state !== "complete" && parent.error !== error) {
      patchOrder(parent, { error });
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

  function entryRisk(intent: OrderIntent, window: EquityExecutionWindow, facts: EquityExecutionFacts, inputs: EntryInputs, currentId?: string): RiskVerdict {
    const now = clock.now(), settings = store.getSettings();
    if (!currentFacts(facts, window, now) || facts.quote.symbol !== intent.symbol) return refused("No fresh, same-phase execution book.", "quote_fresh");
    if (!facts.workingEquityIds || facts.workingEquityIds.length !== 0 ||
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
    const cashCommitments = open.reduce((sum, o) => sum + o.quantity * o.limitPrice, 0);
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
      ...inputs, intent, settings, account, quote: facts.quote, market: calendar.clock(now),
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
    const next = ledger.apply(order.id, { status: "submitted", brokerOrderId: id, updatedAt: clock.now() });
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
    try {
      const first = await adapter.facts(order.intent.symbol, window, pin, "entry");
      const inputs = await inputsFor(order.intent, first);
      const initial = entryRisk(order.intent, window, first, inputs);
      if (!initial.approved || first.accountPin !== pin) return patchOrder(order, { status: "rejected_risk", verdict: initial });
      const settings = store.getSettings();
      if (source === "auto" && settings.mode === "approve") return patchOrder(order, { verdict: initial });
      const systemOne = JSON.stringify(settings.systemOne);
      const advisory = settings.systemOne.enabled && settings.systemOne.gate !== "off"
        ? await deps.entryReview?.(order.intent, settings.systemOne.gate).catch(() => undefined) : undefined;
      if (advisory && !advisory.ok) return patchOrder(order, { status: "rejected_risk",
        verdict: { ...initial, approved: false, checks: [...initial.checks, advisory] } });
      const began = clock.now();
      const reviewed = await adapter.review(order, pin, route(window));
      const facts = await adapter.facts(order.intent.symbol, window, pin, "entry");
      const finalInputs = await inputsFor(order.intent, facts);
      const final = entryRisk(order.intent, window, facts, finalInputs);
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
        recheck: () => entryRisk(order.intent, window, facts, finalInputs, order.id).approved });
      return placement;
    } catch {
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
    if (ownerMessageId !== undefined) verdict = refused("An owner-directed buy needs separate explicit authorization for protection; no stop was attached.");
    else if (!window || !adapter || !ledger || !isWholeDayLimit(intent) || !exactPrice(intent.invalidationPrice) ||
        !exactPrice(intent.limitPrice) || intent.invalidationPrice >= intent.limitPrice) {
      verdict = refused("Eligible buys require a whole-share day limit and an exact, lower immutable protection floor.");
    } else {
      try {
        facts = await adapter.facts(intent.symbol, window, undefined, "entry");
        verdict = entryRisk(intent, window, facts, await inputsFor(intent, facts));
      } catch { verdict = refused("Fresh broker account, eligibility, settled cash or overlapping order facts unavailable."); }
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
      if (store.getSettings().mode === "auto") return placeParent(order, "auto");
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
        : remainingShares === 0 ? "awaiting_fill" : latched ? "triggered" : "monitoring" };
  }

  function children(parentId: string) {
    return active().filter(({ claim }) => claim.parentId === parentId);
  }

  function applyState(order: OrderRecord, claim: ManagedEquityClaim, patch: Parameters<Store["updateOrder"]>[1],
    terminal?: Pick<ManagedEquityClaim, "terminalObservedAt" | "terminalVerifiedAt">) {
    if (!ledger) return order;
    const next = { ...order, ...patch };
    const parent = claim.parentId ? store.getOrder(claim.parentId) : next;
    if (!parent?.extendedProtection) return order;
    const revisedClaim = { ...claim, ...terminal };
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
      ...(paused ? { error: PROTECTION_PAUSED } : {}) };
    const updated = ledger.apply(order.id, { ...patch, updatedAt: clock.now(), ...(claim.parentId ? {} : parentPatch) },
      claim.parentId ? { id: parent.id, patch: parentPatch } : undefined, terminal);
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
    const error = `Contingent protection is paused by risk controls (${reason}). Confirmed shares may be unprotected. Check the position and orders in Robinhood.`;
    // Keep the trigger latched even if the book later recovers. A paused
    // trigger is not a sale in flight, nor authorization to change the floor.
    if (parent.extendedProtection?.state !== "triggered" || parent.error !== error) {
      patchOrder(parent, { extendedProtection: protection, error });
    }
  }

  async function watch(parent: OrderRecord, claim: ManagedEquityClaim) {
    const p = parent.extendedProtection;
    const window = protectionWindow(clock.now());
    if (!p || !parent.brokerOrderId || !p.remainingShares || !adapter) return;
    if (!matchingClaim(parent, claim)) {
      if (parent.error !== PROTECTION_UNAVAILABLE) patchOrder(parent, { error: PROTECTION_UNAVAILABLE });
      return;
    }
    const ownChildren = children(parent.id);
    if (ownChildren.some(({ order }) => order.status === "triggering" && !order.brokerOrderId)) return;
    if (!effectAllowed()) {
      if (parent.error !== PROTECTION_PAUSED) patchOrder(parent, { error: PROTECTION_PAUSED,
        extendedProtection: { ...p, state: p.state === "triggered" ? "triggered" : "unconfirmed" } });
      return;
    }
    if (!window) {
      if (parent.error !== PROTECTION_UNAVAILABLE) patchOrder(parent, { error: PROTECTION_UNAVAILABLE });
      return;
    }
    const facts = await adapter.facts(parent.intent.symbol, window, claim.accountPin, "protection", claim.claimedAt - 5_000);
    if (!currentFacts(facts, window, clock.now()) || facts.accountPin !== claim.accountPin || facts.quote.symbol !== parent.intent.symbol) {
      if (parent.error !== PROTECTION_UNAVAILABLE) patchOrder(parent, { error: PROTECTION_UNAVAILABLE });
      return;
    }
    const triggered = p.state === "triggered" || facts.quote.bid <= claim.triggerPrice;
    const knownWorking = new Set([parent.brokerOrderId, ...ownChildren.filter(({ order }) => WORKING.has(order.status))
      .flatMap(({ order }) => order.brokerOrderId ? [order.brokerOrderId] : [])]);
    const knownChanges = new Set([parent.brokerOrderId, ...ownChildren.map(({ order }) => order.brokerOrderId)]);
    const held = facts.snapshot.positions.filter((entry) => entry.symbol === parent.intent.symbol);
    if (held.length !== 1 || held[0]!.quantity !== p.remainingShares || !facts.workingEquityIds ||
        !facts.changedEquityIds || facts.changedEquityIds.some((id) => !knownChanges.has(id)) ||
        facts.workingEquityIds.some((id) => !knownWorking.has(id))) {
      if (parent.error !== PROTECTION_UNAVAILABLE || triggered && p.state !== "triggered") {
        patchOrder(parent, { error: PROTECTION_UNAVAILABLE, ...(triggered ? {
          extendedProtection: { ...p, state: "triggered" },
        } : {}) });
      }
      return;
    }
    const observed: Protection = { ...p, state: triggered ? "triggered" : "monitoring", checkedAt: clock.now() };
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
      patchOrder(parent, { extendedProtection: observed, error: undefined });
      return;
    }
    const intent: OrderIntent = { ...parent.intent, side: "sell", quantity: p.remainingShares, limitPrice: claim.limitFloor };
    const initial = childRisk(intent, parent, claim, window, facts);
    if (!initial.approved) { pauseForChildRisk(parent, observed, initial); return; }
    // Persist a newly observed breach before review, without clearing a
    // previous risk warning until the reviewed sale passes the final check.
    const marked = p.state === "triggered" ? parent : patchOrder(parent, { extendedProtection: observed });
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
          return current?.extendedProtection?.state === "triggered" && childRisk(intent, current, claim, window, finalFacts, child.id).approved;
        } });
      if (sale.status === "rejected_risk") markProtectionUnavailable(marked.id, PROTECTION_SEND_UNAVAILABLE);
      else if (sale.status === "submitted") patchOrder(marked, { extendedProtection: observed, error: undefined });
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
      WORKING.has(state.status) ? undefined : { terminalObservedAt: clock.now() });
    },
    recover() {
      if (startupRecovered) return;
      startupRecovered = true;
      for (const { order, claim } of active()) {
        if (order.status === "triggering" && !order.brokerOrderId) {
          if (unconfirmed(order, claim) === order) publish(order);
        } else if (!claim.parentId && order.error && order.extendedProtection &&
          order.extendedProtection.state !== "complete" && order.extendedProtection.remainingShares > 0) {
          // A notifier fresh from startup has not seen this persisted warning.
          publish(order);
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
          continue;
        }
        try {
          if (!matchingClaim(order, claim)) throw new Error("Managed equity record does not match its reviewed ticket");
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
        const parent = store.getOrder(claim.orderId);
        if (!parent) continue;
        try { await watch(parent, claim); }
        catch {
          markProtectionUnavailable(parent.id);
          deps.log.warn("Contingent equity protection unavailable; the last observation may be stale", { orderId: parent.id });
        }
      }
    },
  };
}
