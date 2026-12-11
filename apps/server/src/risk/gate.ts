import {
  OrderIntentSchema,
  isCryptoSymbol,
  type AccountSnapshot,
  type HaltReason,
  type OrderIntent,
  type OrderRecord,
  type LongOptionTicket,
  type Quote,
  type RiskCheck,
  type RiskVerdict,
  type SystemOneGate,
} from "@rh/shared";
import { etDayEndEpoch } from "./calendar.ts";
import { evaluate, sevenDaysAgo, countsAsSubmitted, countSubmittedBuysToday } from "./engine.ts";
import { supportsTrading, isHeldStop, cancelHeldStop, cancelOrder, watchStops, syncOrders, orderChanged, restingCryptoStops } from "./stops.ts";
import type { Broker, Clock, EventBus, Logger, MarketCalendar, MarketData, OptionApprovalReceipt, OrderGate, Store } from "../ports.ts";
import type { SectorDirectory } from "../market/sectors.ts";
import { FractionalPreflightError, PlacementQuoteUnavailableError } from "../robinhood/mapping.ts";
import { evaluateLongOption, type LongOptionRiskInputs } from "./long-option.ts";
import type { OptionPlacementAck } from "../robinhood/option-order-mapping.ts";
import type { AfterHoursEquityAdapter } from "../robinhood/after-hours-equity.ts";
import { createAfterHoursGate, isAfterHoursOrder } from "./after-hours-gate.ts";
import { createManagedEquity } from "./managed-equity.ts";

type OptionUpdate = Partial<Pick<OrderRecord, "status" | "brokerOrderId" | "filledQuantity" | "averageFillPrice" | "error">>;

/**
 * Order gate: validates the intent, gathers a fresh snapshot and quote,
 * runs the risk engine, and stores the order as rejected_risk,
 * pending_approval, submitted, or failed. All operations run through a
 * promise chain so two concurrent submits cannot both pass a counting check.
 */

export interface OrderGateDeps {
  store: Store;
  broker: Broker;
  calendar: MarketCalendar;
  clock: Clock;
  bus: EventBus;
  log: Logger;
  /** Actual owner chat messages; never sourced from the model transcript. */
  ownerMessagesSince?: (since: number) => { id: string; at: number; text: string }[];
  /** Free market-data provider for the earnings and liquidity entry rules. */
  market?: MarketData;
  /** Consistent sector groups for the concentration check when known. */
  sectors?: SectorDirectory;
  /** Optional paper broker snapshot of entry commitments. No simulated executions become inventory early. */
  openBuyCommitments?: () => readonly Pick<OrderIntent, "symbol" | "sector" | "quantity" | "limitPrice">[];
  /** Current paper equity for risk summaries, independent of order checks and the drawdown latch. */
  haltEquity?: () => Promise<number>;
  /**
   * System One review of an approved entry. Returns the `system_one` check to append, or undefined to skip.
   * It must fail open (an outage returns a passing check or undefined) and only fails the check when
   * `gate` is "block" and the model reports a high-confidence concern.
   */
  entryReview?: (intent: OrderIntent, gate: SystemOneGate) => Promise<RiskCheck | undefined>;
  afterHoursEquities?: AfterHoursEquityAdapter;
  /** Keep reconciling scoped orders when live trading is locked. */
  managedEquityReadOnly?: AfterHoursEquityAdapter;
  /** None until an option adapter can supply authoritative account, quote and lifecycle facts. */
  options?: {
    closeOnly?: boolean;
    /** Fixture adapters may exercise the generic workflow; production declares its sole entry route. */
    xspOpenOnly?: boolean;
    facts(ticket: LongOptionTicket, orders: OrderRecord[]): Promise<Omit<LongOptionRiskInputs, "market" | "settings"> & { accountPin: string }>;
    review(ticket: LongOptionTicket, accountPin: string): Promise<{
      noAlerts: boolean;
      approvalRequired: boolean;
      place(localOrderId: string): Promise<OptionPlacementAck | undefined>;
    }>;
    reconcile(order: OrderRecord, receipt?: OptionApprovalReceipt): Promise<OptionUpdate | { approvalTerminal: "declined" | "expired" } | undefined>;
    cancel(order: OrderRecord): Promise<void>;
  };
}

function shortError(error: unknown, max = 200): string {
  const text = error instanceof Error ? error.message : String(error);
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function failedVerdict(detail: string): RiskVerdict {
  return { approved: false, isExit: false, checks: [{ rule: "broker", ok: false, detail }] };
}

/** Identical retries of a recent risk rejection are refused without re-running the engine. */
const DUPLICATE_RETRY_WINDOW_MS = 30 * 60_000;
const OWNER_MESSAGE_WINDOW_MS = 14 * 86_400_000;
const normalizeInstruction = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * The owner's stated all-in option premium budget, in cents, taken from their
 * own message ("$200 in options", "200 dollars"). When a message names several
 * amounts ("do a $45 trade now, then $200 in options tomorrow"), the amount
 * nearest an options keyword wins; with no keyword the first amount stands.
 * The gate derives it from the matched owner message, never from the model's
 * ticket. Undefined when the owner named no amount.
 */
function ownerOptionBudgetCents(text: string): number | undefined {
  const candidates: Array<{ start: number; end: number; cents: number }> = [];
  for (const match of text.matchAll(/\$\s*(\d[\d,]*(?:\.\d{1,2})?)|(\d[\d,]*(?:\.\d{1,2})?)\s*(?:dollars|usd)\b/gi)) {
    const dollars = Number((match[1] ?? match[2]!).replace(/,/g, ""));
    if (!Number.isFinite(dollars) || dollars <= 0) continue;
    candidates.push({ start: match.index, end: match.index + match[0].length, cents: Math.round(dollars * 100) });
  }
  if (candidates.length === 0) return undefined;
  const keywords = [...text.matchAll(/\boptions?\b|\bputs?\b|\bcalls?\b|\bxsp\b/gi)]
    .map((match) => ({ start: match.index, end: match.index + match[0].length }));
  if (candidates.length === 1 || keywords.length === 0) return candidates[0]!.cents;
  const distance = (a: { start: number; end: number }, b: { start: number; end: number }) =>
    a.end <= b.start ? b.start - a.end : b.end <= a.start ? a.start - b.end : 0;
  let best = candidates[0]!;
  let bestDistance = Infinity;
  for (const candidate of candidates) {
    const nearest = Math.min(...keywords.map((keyword) => distance(candidate, keyword)));
    if (nearest < bestDistance) { best = candidate; bestDistance = nearest; }
  }
  return best.cents;
}

const etTimeFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** Cent-level price comparison so 150 and 150.004 count as the same price. */
function sameCent(a: number | undefined, b: number | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return Math.round(a * 100) === Math.round(b * 100);
}

/** Same tradable shape: symbol, side, order type, quantity, prices, and lifetime. Cycle and thesis ignored. */
function isIdenticalRetry(a: OrderIntent, b: OrderIntent): boolean {
  return (
    a.longOption?.instrumentId === b.longOption?.instrumentId &&
    a.symbol === b.symbol &&
    a.side === b.side &&
    a.orderType === b.orderType &&
    a.quantity === b.quantity &&
    sameCent(a.limitPrice, b.limitPrice) &&
    sameCent(a.stopPrice, b.stopPrice) &&
    a.timeInForce === b.timeInForce
  );
}

const MARKET_DATA_TIMEOUT_MS = 15_000;

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`market data timed out after ${ms}ms`)), ms);
  });
  return Promise.race([work, timeout]).then(
    (value) => {
      if (timer !== undefined) clearTimeout(timer);
      return value;
    },
    (error) => {
      if (timer !== undefined) clearTimeout(timer);
      throw error;
    },
  );
}

interface MarketInputs {
  nextEarningsDate?: string;
  avgDollarVolume20?: number;
  marketDataAvailable: boolean;
}

/**
 * Entry inputs for the earnings and liquidity rules. Never throws: the
 * result is unavailable when no provider is wired or either fetch fails or
 * times out, and the engine then fails those rules closed.
 */
async function fetchMarketInputs(
  market: MarketData | undefined,
  symbol: string,
): Promise<MarketInputs> {
  if (market === undefined) return { marketDataAvailable: false };
  const nextEarnings = market.earningsCoverage === undefined
    ? withTimeout(market.nextEarnings(symbol), MARKET_DATA_TIMEOUT_MS)
    : Promise.resolve(undefined);
  const [earnings, volume] = await Promise.all([
    nextEarnings.then(
      (value) => ({ ok: true as const, value }),
      () => ({ ok: false as const, value: undefined as string | undefined }),
    ),
    withTimeout(market.avgDollarVolume(symbol, 20), MARKET_DATA_TIMEOUT_MS).then(
      (value) => ({ ok: true as const, value }),
      () => ({ ok: false as const, value: undefined as number | undefined }),
    ),
  ]);
  if (!earnings.ok || !volume.ok) return { marketDataAvailable: false };
  return {
    marketDataAvailable: true,
    ...(earnings.value === undefined ? {} : { nextEarningsDate: earnings.value }),
    ...(volume.value === undefined ? {} : { avgDollarVolume20: volume.value }),
  };
}

/** True when the order adds exposure (every buy, or a sell larger than the held long). */
function isEntryOrder(side: OrderIntent["side"], heldQty: number, quantity: number): boolean {
  return !(side === "sell" && heldQty >= quantity);
}

function checkFractionalMarketability(verdict: RiskVerdict, intent: OrderIntent, quote: Quote): RiskVerdict {
  if (isCryptoSymbol(intent.symbol) || Number.isInteger(intent.quantity) || intent.orderType !== "limit") return verdict;
  const buy = intent.side === "buy";
  const price = buy ? quote.ask : quote.bid;
  const ok = buy ? price <= intent.limitPrice : price >= intent.limitPrice;
  const detail = `${intent.symbol} fractional ${intent.side}: ${buy ? "ask" : "bid"} ${price}, ${buy ? "ceiling" : "floor"} ${intent.limitPrice}. ` +
    (ok ? "Quote is inside the intent limit; market execution is not guaranteed at that price."
      : `Not placed: a fractional equity limit cannot rest. Reassess the fresh quote, costs, sizing and all risk and owner constraints; only choose a new ${buy ? "ceiling covering the ask" : "floor at or below the bid"} if acceptable, otherwise wait.`);
  return { ...verdict, approved: verdict.approved && ok, checks: [...verdict.checks, { rule: "fractional_marketable", ok, detail }] };
}

export function createOrderGate(deps: OrderGateDeps): OrderGate & Required<Pick<OrderGate, "cancelTriggeredBuy">> & {
  cancel(id: string): Promise<OrderRecord>; recover(): Promise<void>; tick(): Promise<void>; sync(): Promise<void>;
} {
  const { store, broker, calendar, clock, bus, log, market: marketData } = deps;
  const liveTradingLocked = deps.managedEquityReadOnly !== undefined && deps.afterHoursEquities === undefined;
  let tail: Promise<unknown> = Promise.resolve();
  let latestSnapshot: AccountSnapshot | null = null;
  const shareOrders = (since: number) => store.ordersSince(since).filter((order) => !order.intent.longOption);
  // An unapproved ticket is never portable to a new account or a new process.
  // This private in-memory binding never enters SQLite, an event, or the API.
  const optionApprovalPins = new Map<string, string>();
  const afterHours = createAfterHoursGate({ ...deps, ...(deps.afterHoursEquities ? { adapter: deps.afterHoursEquities } : {}),
    ...(deps.managedEquityReadOnly ? { readOnlyAdapter: deps.managedEquityReadOnly } : {}) });
  const managedAdapter = deps.afterHoursEquities ?? deps.managedEquityReadOnly;
  const managed = createManagedEquity({
    ...deps, ...(managedAdapter ? { adapter: managedAdapter } : {}), allowEffects: deps.afterHoursEquities !== undefined,
    connected: () => broker.status().state === "connected",
    async entryInputs(symbol, symbols) {
      const result = await fetchMarketInputs(marketData, symbol);
      await deps.sectors?.resolve([symbol, ...symbols.filter((s) => !isCryptoSymbol(s))]);
      return { ...result, sectorOf: (ticker: string) => deps.sectors?.get(ticker) };
    },
  });
  // A durable managed claim must never fall through to unpinned reads or
  // cancellation even if the display verdict no longer has its route marker.
  const isScopedEquity = (order: OrderRecord) => managed.managed(order) || isAfterHoursOrder(order);
  function scopedEquityConflict(symbol: string): boolean {
    // The effect lock is not a release of working or uncertain broker orders.
    // A local held stop needs this exclusion even when it sends nothing itself.
    return !isCryptoSymbol(symbol) && (managed.conflict(symbol) || afterHours.existingConflict(symbol));
  }
  function availableAccount(snapshot: AccountSnapshot, intent: OrderIntent): AccountSnapshot {
    if (intent.side !== "buy" || !deps.afterHoursEquities) return snapshot;
    const reserved = managed.reservedCash();
    if (reserved <= 0) return snapshot;
    return { ...snapshot, buyingPower: Math.max(0, snapshot.buyingPower - reserved),
      ...(snapshot.settledCash === undefined ? {} : { settledCash: Math.max(0, snapshot.settledCash - reserved) }) };
  }

  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = tail.then(work, work);
    tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function publish(order: OrderRecord): void {
    bus.publish({ type: "order", order });
  }

  async function checkOption(intent: OrderIntent, currentId?: string, remember?: (accountPin: string) => void): Promise<RiskVerdict> {
    const ticket = intent.longOption!;
    const isExit = ticket.side === "sell-to-close";
    function refused(rule: string, detail: string): RiskVerdict {
      return { approved: false, isExit, checks: [{ rule, ok: false, detail }] };
    }
    if (intent.symbol !== ticket.symbol || intent.side !== (isExit ? "sell" : "buy") ||
        intent.quantity !== ticket.contracts || intent.limitPrice !== ticket.limitCents / 100 ||
        intent.orderType !== "limit" || intent.timeInForce !== "day" || intent.stopPrice !== undefined) {
      return refused("options_intent", "Contract details must agree with the order ticket; options require a whole-contract day limit.");
    }
    const adapter = deps.options;
    if (!adapter) return refused("options_adapter", "Option order execution is unavailable.");
    if (adapter.closeOnly && !isExit) {
      return refused("options_close_only", "Longbow can close existing long options but cannot open option positions.");
    }
    if (adapter.xspOpenOnly && !isExit && (ticket.symbol !== "XSP" || ticket.contracts !== 1)) {
      return refused("options_xsp_only", "Opening is limited to one verified cash-settled XSP contract.");
    }
    let ownerPremiumBudgetCents: number | undefined;
    if (adapter.closeOnly || (adapter.xspOpenOnly && ticket.symbol !== "XSP") || intent.ownerInstruction !== undefined) {
      const now = clock.now();
      const words = intent.ownerInstruction === undefined ? "" : normalizeInstruction(intent.ownerInstruction);
      const matched = words.length >= 12 ? deps.ownerMessagesSince?.(now - OWNER_MESSAGE_WINDOW_MS)
        .find((message) => message.at >= now - OWNER_MESSAGE_WINDOW_MS && message.at <= now &&
          normalizeInstruction(message.text).includes(words)) : undefined;
      if (matched === undefined) return refused("options_owner_request", "An options order requires a recent, quoted owner request.");
      if (!isExit && intent.ownerInstruction !== undefined) {
        ownerPremiumBudgetCents = ownerOptionBudgetCents(matched.text);
      }
    }
    if (adapter.xspOpenOnly && !isExit) {
      const reviewDate = intent.timeStopDate;
      if (reviewDate <= calendar.etDate(clock.now()) || reviewDate >= ticket.expiration ||
          !calendar.clock(Date.parse(`${reviewDate}T15:30:00Z`)).isOpen) {
        return refused("options_exit_plan", "Set a trading-session exit review before expiration.");
      }
    }
    const orders = store.ordersSince(0).filter((order) => order.id !== currentId);
    if (orders.some((o) => o.intent.longOption && o.status === "triggering" &&
        (!isExit || o.intent.longOption.instrumentId === ticket.instrumentId))) {
      return refused("options_unreconciled", "Reconcile the outstanding option order before sending another.");
    }
    if (isExit && orders.some((o) => o.intent.longOption?.instrumentId === ticket.instrumentId &&
        o.intent.longOption.side === "sell-to-close" && ["submitted", "partially_filled"].includes(o.status))) {
      return refused("options_close_working", "A close for this contract is already working. Reconcile it before proposing another.");
    }
    try {
      const facts = await adapter.facts(ticket, orders);
      if (ticket.side === "buy-to-open" && deps.afterHoursEquities) {
        facts.settledUnreservedCashCents = Math.max(0, facts.settledUnreservedCashCents - Math.ceil(managed.reservedCash() * 100));
        facts.entriesUsed = Math.max(facts.entriesUsed, countSubmittedBuysToday(orders, calendar.etDate(clock.now()), managed.possibleDays));
      }
      if (!facts.accountPin || currentId !== undefined && facts.accountPin !== optionApprovalPins.get(currentId)) {
        return refused("options_account", "The original approval account could not be verified. Propose a new ticket.");
      }
      remember?.(facts.accountPin);
      const settings = store.getSettings();
      const verdict = evaluateLongOption(ticket, {
        ...facts,
        settings,
        market: calendar.clock(clock.now()),
        // Gate-derived only: an adapter must never inject an owner budget.
        ownerPremiumBudgetCents,
      });
      if (!adapter.xspOpenOnly || isExit || !verdict.approved) return verdict;
      if (intent.ownerInstruction !== undefined) {
        return { ...verdict, checks: [...verdict.checks, { rule: "options_ev_after_costs", ok: true,
          detail: "owner order: waived; the owner's quoted premium budget governs." }] };
      }
      const { bidCents, askCents } = facts.quote;
      const mid = (bidCents + askCents) / 2;
      const costFloor = ((askCents - bidCents) * 100 + 2 * facts.feeReservePerContractCents) / mid;
      const ev = intent.probabilityWin * intent.expectedGainPct -
        (1 - intent.probabilityWin) * intent.expectedLossPct - intent.estimatedCostPct;
      const ok = intent.estimatedCostPct >= costFloor && ev > settings.risk.minEvToCost * intent.estimatedCostPct;
      return { ...verdict, approved: ok, checks: [...verdict.checks, { rule: "options_ev_after_costs", ok,
        detail: `Estimated costs must cover the ${costFloor.toFixed(2)}% observed spread and round-trip fee floor, and estimated net EV must clear the configured hurdle.` }] };
    } catch {
      return refused("options_facts", "The broker did not provide enough current contract and account facts.");
    }
  }

  async function dispatchLongOption(existing: OrderRecord, source: "auto" | "approval"): Promise<OrderRecord> {
    const ticket = existing.intent.longOption!;
    function update(patch: Parameters<Store["updateOrder"]>[1]): OrderRecord {
      if (patch.status !== undefined && patch.status !== "pending_approval") optionApprovalPins.delete(existing.id);
      const order = store.updateOrder(existing.id, { ...patch, updatedAt: clock.now() });
      publish(order);
      return order;
    }
    const accountPin = optionApprovalPins.get(existing.id);
    const verdict = await checkOption(existing.intent, existing.id);
    if (!verdict.approved || !deps.options || !accountPin) return update({ verdict, status: "rejected_risk" });
    let reviewed: Awaited<ReturnType<NonNullable<OrderGateDeps["options"]>["review"]>>;
    try {
      reviewed = await deps.options.review(ticket, accountPin);
    } catch (error) {
      log.warn("options broker review failed", {
        orderId: existing.id,
        error: error instanceof Error ? error.message : "unknown",
      });
      return update({ verdict, status: "failed", error: "Broker options review failed; no placement attempted." });
    }
    const finalVerdict = await checkOption(existing.intent, existing.id);
    const settings = store.getSettings();
    if (settings.killSwitch || settings.mode === "off" || !calendar.clock(clock.now()).isOpen ||
        settings.drawdownHalted && ticket.side === "buy-to-open" || isExpired(existing, clock.now()) ||
        !finalVerdict.approved || reviewed.noAlerts !== true || reviewed.approvalRequired !== false) {
      return update({ verdict: finalVerdict, status: "rejected_risk", error: "Option review, approval rules, or trading controls prevented placement." });
    }
    if (source === "auto" && settings.mode !== "auto") return update({ verdict: finalVerdict });
    // Claim before the first possible send. A crash/timeout never turns a claim
    // into a retryable approval, and the UUID of this record fixes the ref_id.
    update({ verdict: finalVerdict, status: "triggering" });
    try {
      const ack = await reviewed.place(existing.id);
      if (ack?.brokerOrderId) return update({ status: "submitted", brokerOrderId: ack.brokerOrderId });
      if (ack?.approvalId && store.optionApprovals) {
        store.optionApprovals.save(existing.id, { accountPin, approvalId: ack.approvalId });
        return update({ error: "Robinhood returned an approval reference, not a confirmed order. Do not retry." });
      }
    } catch { /* May have reached Robinhood. Keep the durable claim. */ }
    return update({ error: "Option submission is uncertain. Reconcile with Robinhood before any retry." });
  }

  async function syncLongOptions(): Promise<void> {
    const adapter = deps.options;
    if (!adapter) return;
    for (const order of store.ordersSince(0)) {
      if (!order.intent.longOption || !["triggering", "submitted", "partially_filled"].includes(order.status)) continue;
      try {
        const receipt = store.optionApprovals?.get(order.id);
        const patch = await adapter.reconcile(order, receipt);
        if (!patch) continue;
        if ("approvalTerminal" in patch) {
          if (receipt && order.status === "triggering" && !order.brokerOrderId && !order.filledQuantity) {
            publish(store.updateOrder(order.id, { status: "cancelled", updatedAt: clock.now(),
              error: `Robinhood approval ${patch.approvalTerminal}; no order was confirmed.` }));
          }
        } else {
          applyOptionUpdate(order, patch);
        }
      } catch { log.warn("options reconciliation unavailable", { orderId: order.id }); }
    }
  }

  function applyOptionUpdate(order: OrderRecord, patch: OptionUpdate): OrderRecord {
    const id = patch.brokerOrderId ?? order.brokerOrderId;
    const quantity = patch.filledQuantity ?? order.filledQuantity ?? 0;
    const averagePrice = patch.averageFillPrice ?? order.averageFillPrice;
    const status = patch.status ?? order.status;
    if (!id || (order.brokerOrderId !== undefined && order.brokerOrderId !== id) ||
        !["submitted", "partially_filled", "filled", "cancelled", "failed"].includes(status) ||
        !Number.isInteger(quantity) || quantity < (order.filledQuantity ?? 0) || quantity > order.intent.quantity ||
        status === "filled" && quantity !== order.intent.quantity ||
        status === "partially_filled" && (quantity <= 0 || quantity >= order.intent.quantity) ||
        status === "submitted" && quantity !== 0 ||
        quantity > 0 && (averagePrice === undefined || !Number.isFinite(averagePrice) || averagePrice <= 0)) {
      log.warn("options reconciliation returned inconsistent order data", { orderId: order.id });
      return order;
    }
    // A broker order already bound to another local order can never adopt a
    // second one (e.g. a later identical uncertain send in the same window).
    if (store.ordersSince(0).some((other) => other.id !== order.id && other.intent.longOption !== undefined &&
        other.brokerOrderId === id)) {
      log.warn("options reconciliation matched an order already bound to another local order", { orderId: order.id, brokerOrderId: id });
      return order;
    }
    if (id === order.brokerOrderId && status === order.status &&
        quantity === (order.filledQuantity ?? 0) && averagePrice === order.averageFillPrice && patch.error === order.error) {
      return order;
    }
    const updated = store.updateOrder(order.id, { ...patch, error: patch.error, updatedAt: clock.now() });
    publish(updated);
    return updated;
  }

  function checkPlacementControls(intent: OrderIntent, source: "auto" | "approval"): void {
    const settings = store.getSettings();
    if (liveTradingLocked) throw new Error("Live trading is locked. No placement or stop cancellation was attempted.");
    if (broker.status().state !== "connected") throw new Error("Robinhood is not connected.");
    if (settings.killSwitch || settings.mode === "off" || source === "auto" && settings.mode !== "auto" ||
        !isCryptoSymbol(intent.symbol) && !calendar.clock(clock.now()).isOpen) {
      throw new Error("Trading controls or the market session changed before placement.");
    }
  }

  async function placeWithStopCancellation(intent: OrderIntent, source: "auto" | "approval"): ReturnType<Broker["placeOrder"]> {
    // A clean review does not authorize a trade after controls or the
    // session have changed. Check before touching any held stop.
    checkPlacementControls(intent, source);
    const crypto = isCryptoSymbol(intent.symbol);
    const cancelledHeld: OrderRecord[] = [];
    if (supportsTrading(broker) && intent.side === "sell") {
      for (const stop of shareOrders(0).filter((o) => o.status === "held" && o.intent.symbol === intent.symbol)) {
        cancelHeldStop(deps, stop);
        cancelledHeld.push(stop);
      }
      // A resting native crypto stop locks the coins, so clear it before an exit by limit.
      if (crypto && intent.orderType === "limit") {
        for (const stop of restingCryptoStops(store, intent.symbol)) {
          checkPlacementControls(intent, source);
          await cancelOrder({ ...deps, broker }, stop.id);
        }
        checkPlacementControls(intent, source);
      }
    }
    let placementInvoked = false;
    try {
      // Local cancellation publishes synchronously. A subscriber can change
      // the controls before this call ever reaches the broker.
      if (!crypto) checkPlacementControls(intent, source);
      placementInvoked = true;
      return await broker.placeOrder(intent);
    } catch (error) {
      if (!placementInvoked || error instanceof FractionalPreflightError || error instanceof PlacementQuoteUnavailableError) {
        for (const stop of cancelledHeld) {
          orderChanged(deps, store.updateOrder(stop.id, { status: "held", updatedAt: placementInvoked ? clock.now() : stop.updatedAt }));
        }
      }
      throw error;
    }
  }

  function isExpired(order: OrderRecord, now: number): boolean {
    if (order.status !== "pending_approval") return false;
    if (now < order.createdAt) return true;
    if (managed.managed(order)) return managed.isExpired(order, now);
    if (isAfterHoursOrder(order)) return afterHours.isExpired(order, now);
    if (isCryptoSymbol(order.intent.symbol)) return now >= etDayEndEpoch(calendar.etDate(order.createdAt));
    const original = calendar.clock(order.createdAt);
    return !original.isOpen || now >= original.nextClose;
  }

  function expireIfDue(order: OrderRecord, now = clock.now()): OrderRecord | undefined {
    if (!isExpired(order, now)) return;
    optionApprovalPins.delete(order.id);
    afterHours.forget(order.id);
    managed.forget(order.id);
    const updated = store.updateOrder(order.id, { status: "expired", updatedAt: now,
      ...(order.extendedProtection ? { extendedProtection: { ...order.extendedProtection, state: "complete" } } : {}) });
    publish(updated);
    log.info("order expired", {
      orderId: updated.id, symbol: updated.intent.symbol, side: updated.intent.side, quantity: updated.intent.quantity,
    });
    return updated;
  }

  function sweepExpired(now: number): void {
    for (const order of store.ordersSince(0)) expireIfDue(order, now);
  }

  function persistDrawdownTrip(
    settings: { drawdownHalted: boolean },
    verdict: RiskVerdict,
    month: string,
  ): void {
    const tripped = verdict.checks.some((c) => c.rule === "drawdown" && !c.ok);
    if (tripped && !settings.drawdownHalted) {
      store.patchSettings({ drawdownHalted: true, drawdownHaltedMonth: month });
      log.warn("drawdown breaker tripped", { month });
    }
  }

  /**
   * Self-clearing drawdown halt: a halt from an earlier ET month lifts itself
   * at the first gate entry of the new month. A legacy halt with no stamped
   * month is stamped with the current month rather than cleared, so it still
   * needs an explicit re-arm (or one more month rollover).
   */
  function refreshDrawdownHalt(now: number): void {
    const settings = store.getSettings();
    if (!settings.drawdownHalted) return;
    const currentMonth = calendar.etDate(now).slice(0, 7);
    if (settings.drawdownHaltedMonth === undefined) {
      store.patchSettings({ drawdownHaltedMonth: currentMonth });
      log.info("drawdown halt stamped with current month", { month: currentMonth });
    } else if (settings.drawdownHaltedMonth !== currentMonth) {
      store.patchSettings({ drawdownHalted: false });
      log.info("drawdown halt cleared for new month", {
        haltedMonth: settings.drawdownHaltedMonth,
        currentMonth,
      });
    }
  }

  async function submit(intent: OrderIntent, cycleId?: string): Promise<OrderRecord> {
    return enqueue(async () => {
      const now = clock.now();
      refreshDrawdownHalt(now);
      const parsed = OrderIntentSchema.safeParse(intent);
      if (!parsed.success) {
        const order = store.addOrder({
          createdAt: now,
          updatedAt: now,
          ...(cycleId === undefined ? {} : { cycleId }),
          intent,
          verdict: { approved: false, isExit: false, checks: [{ rule: "intent", ok: false, detail: parsed.error.issues[0]?.message ?? "invalid order intent" }] },
          status: "failed",
          error: shortError(`invalid order intent: ${parsed.error.issues[0]?.message ?? "unknown"}`),
        });
        publish(order);
        log.warn("order failed validation", { orderId: order.id });
        return order;
      }
      const valid = parsed.data;
      if (valid.longOption) {
        let accountPin: string | undefined;
        const verdict = await checkOption(valid, undefined, (pin) => { accountPin = pin; });
        const order = store.addOrder({
          createdAt: now, updatedAt: clock.now(), ...(cycleId === undefined ? {} : { cycleId }),
          intent: valid, verdict, status: verdict.approved ? "pending_approval" : "rejected_risk",
        });
        if (verdict.approved && accountPin) optionApprovalPins.set(order.id, accountPin);
        if (verdict.approved && accountPin && deps.options?.xspOpenOnly &&
            valid.longOption.symbol === "XSP" && valid.ownerInstruction === undefined &&
            store.getSettings().mode === "auto") {
          return dispatchLongOption(order, "auto");
        }
        publish(order);
        return order;
      }
      let ownerMessageId: string | undefined;
      if (valid.ownerInstruction !== undefined) {
        const instruction = normalizeInstruction(valid.ownerInstruction);
        const matched = instruction.length >= 3
          ? deps.ownerMessagesSince?.(now - OWNER_MESSAGE_WINDOW_MS).find((message) =>
            message.at >= now - OWNER_MESSAGE_WINDOW_MS && message.at <= now && normalizeInstruction(message.text).includes(instruction))
          : undefined;
        if (matched === undefined) {
          const order = store.addOrder({
            createdAt: now, updatedAt: now, ...(cycleId === undefined ? {} : { cycleId }), intent: valid,
            verdict: { approved: false, isExit: false, checks: [{ rule: "owner_instruction", ok: false, detail: "quoted owner instruction not found in owner messages from the last 14 days" }] },
            status: "rejected_risk",
          });
          publish(order);
          return order;
        }
        ownerMessageId = matched.id;
      }
      const ownerMetadata = ownerMessageId === undefined ? {} : { ownerMessageId };
      if (managed.handles(valid, now)) return managed.submit(valid, now, cycleId, ownerMessageId);
      if (scopedEquityConflict(valid.symbol)) {
        const order = store.addOrder({ createdAt: now, updatedAt: now, ...(cycleId === undefined ? {} : { cycleId }),
          ...ownerMetadata, intent: valid, status: "rejected_risk", verdict: failedVerdict("Reconcile the existing 24 Hour Market order before trading this symbol.") });
        publish(order);
        return order;
      }
      if (afterHours.handles(valid, now)) return afterHours.submit(valid, now, cycleId, ownerMessageId);

      const duplicate = ownerMessageId === undefined ? store
        .ordersSince(now - DUPLICATE_RETRY_WINDOW_MS)
        .find((o) => o.status === "rejected_risk" && !isAfterHoursOrder(o) && isIdenticalRetry(o.intent, valid)) : undefined;
      if (duplicate !== undefined) {
        const rules = duplicate.verdict.checks.filter((c) => !c.ok).map((c) => c.rule);
        const order: OrderRecord = {
          ...duplicate,
          error:
            `Identical to order ${duplicate.id} rejected at ` +
            `${etTimeFormat.format(new Date(duplicate.createdAt))} ET` +
            ` for ${rules.length === 0 ? "risk rules" : rules.join(", ")}.` +
            ` Change the input that failed instead of retrying.`,
        };
        publish(order);
        log.info("order rejected as identical retry", {
          orderId: duplicate.id,
          symbol: valid.symbol,
          side: valid.side,
          quantity: valid.quantity,
        });
        return order;
      }

      let snapshot: AccountSnapshot;
      try {
        snapshot = await broker.snapshot();
      } catch (error) {
        const order = store.addOrder({
          createdAt: now,
          updatedAt: now,
          ...(cycleId === undefined ? {} : { cycleId }),
          ...ownerMetadata,
          intent: valid,
          verdict: failedVerdict(`snapshot failed: ${shortError(error, 150)}`),
          status: "failed",
          error: shortError(error),
        });
        publish(order);
        log.warn("order failed on snapshot", { orderId: order.id, symbol: valid.symbol });
        return order;
      }
      latestSnapshot = snapshot;

      const heldQty = snapshot.positions.find((p) => p.symbol === valid.symbol)?.quantity ?? 0;
      const marketInputsPromise = ownerMessageId === undefined && isEntryOrder(valid.side, heldQty, valid.quantity) && !isCryptoSymbol(valid.symbol)
        ? fetchMarketInputs(marketData, valid.symbol)
        : Promise.resolve({ marketDataAvailable: true } as MarketInputs);

      let quote: Awaited<ReturnType<Broker["quote"]>>;
      try {
        quote = await broker.quote(valid.symbol);
      } catch (error) {
        const order = store.addOrder({
          createdAt: now,
          updatedAt: now,
          ...(cycleId === undefined ? {} : { cycleId }),
          ...ownerMetadata,
          intent: valid,
          verdict: { ...failedVerdict(`quote failed: ${shortError(error, 150)}`), quote: undefined },
          status: "failed",
          error: shortError(error),
        });
        publish(order);
        log.warn("order failed on quote", { orderId: order.id, symbol: valid.symbol });
        return order;
      }
      const marketInputs = await marketInputsPromise;

      const settings = store.getSettings();
      const market = calendar.clock(now);
      const recentOrders = store.ordersSince(sevenDaysAgo(now));
      const lotOpenedEtDate = shareOrders(0)
        .filter(
          (o) =>
            countsAsSubmitted(o) && o.intent.side === "buy" && o.intent.symbol === valid.symbol,
        )
        .map((o) => calendar.etDate(o.createdAt))
        .sort()[0];
      const account = availableAccount(snapshot, valid);
      const openBuyCommitments = deps.afterHoursEquities
        ? [...(deps.openBuyCommitments?.() ?? []), ...managed.riskCommitments()] : deps.openBuyCommitments?.();
      if (ownerMessageId === undefined) await deps.sectors?.resolve([valid.symbol, ...account.positions.map((p) => p.symbol), ...(openBuyCommitments ?? []).map((o) => o.symbol)].filter((s) => !isCryptoSymbol(s)));
      const engineVerdict = evaluate({
        intent: valid,
        ownerDirected: ownerMessageId !== undefined,
        settings,
        account,
        quote,
        market,
        equityMarks: store.equityMarks(calendar.etDate(now)),
        ...(deps.afterHoursEquities ? { equityOrderDays: managed.possibleDays } : {}),
        recentOrders,
        ...(openBuyCommitments === undefined ? {} : { openBuyCommitments }),
        ...(lotOpenedEtDate === undefined ? {} : { lotOpenedEtDate }),
        ...(marketInputs.nextEarningsDate === undefined
          ? {}
          : { nextEarningsDate: marketInputs.nextEarningsDate }),
        ...(marketData?.earningsCoverage === undefined ? {} : { earningsCoverage: marketData.earningsCoverage }),
        ...(marketInputs.avgDollarVolume20 === undefined
          ? {}
          : { avgDollarVolume20: marketInputs.avgDollarVolume20 }),
        marketDataAvailable: marketInputs.marketDataAvailable,
        sectorOf: (symbol: string) => deps.sectors?.get(symbol),
        tradingDaysBetween: (a: string, b: string) => calendar.tradingDaysBetween(a, b),
        now,
      });
      persistDrawdownTrip(settings, engineVerdict, calendar.etDate(now).slice(0, 7));

      // System One second opinion: entries the engine already approved only, never exits or protective
      // stops. It adds one `system_one` check; only gate "block" lets a concern reject, and an outage passes.
      let verdict = checkFractionalMarketability(engineVerdict, valid, quote);
      if (
        verdict.approved &&
        !engineVerdict.isExit &&
        valid.side === "buy" &&
        deps.entryReview !== undefined &&
        settings.systemOne.enabled &&
        settings.systemOne.gate !== "off"
      ) {
        const check = await deps.entryReview(valid, ownerMessageId === undefined ? settings.systemOne.gate : "advise").catch((error: unknown) => {
          log.warn("system one entry review failed", { error: shortError(error) });
          return undefined;
        });
        if (check !== undefined) {
          const advisory = ownerMessageId === undefined ? check : { ...check, ok: true };
          verdict = { ...verdict, approved: advisory.ok, checks: [...verdict.checks, advisory] };
        }
      }

      if (!verdict.approved) {
        const order = store.addOrder({
          createdAt: now,
          updatedAt: now,
          ...(cycleId === undefined ? {} : { cycleId }),
          ...ownerMetadata,
          intent: valid,
          verdict,
          status: "rejected_risk",
        });
        publish(order);
        log.info("order rejected by risk", {
          orderId: order.id,
          symbol: valid.symbol,
          side: valid.side,
          quantity: valid.quantity,
          status: order.status,
        });
        return order;
      }

      if (settings.mode !== "auto" || ownerMessageId !== undefined) {
        const order = store.addOrder({
          createdAt: now,
          updatedAt: now,
          ...(cycleId === undefined ? {} : { cycleId }),
          ...ownerMetadata,
          intent: valid,
          verdict,
          status: "pending_approval",
        });
        publish(order);
        log.info("order awaiting approval", {
          orderId: order.id,
          symbol: valid.symbol,
          side: valid.side,
          quantity: valid.quantity,
          status: order.status,
        });
        return order;
      }

      let review: string | undefined;
      if (supportsTrading(broker) && isHeldStop(valid)) {
        const reserved = shareOrders(0).filter((o) => o.status === "held" && o.intent.symbol === valid.symbol).reduce((sum, o) => sum + o.intent.quantity, 0);
        const available = snapshot.positions.find((p) => p.symbol === valid.symbol)?.sharesAvailableForSells ?? 0;
        const sufficient = reserved + valid.quantity <= available;
        const order = store.addOrder({ createdAt: now, updatedAt: clock.now(), ...(cycleId ? { cycleId } : {}), ...ownerMetadata, intent: valid, verdict,
          status: sufficient ? "held" : "failed", ...(!sufficient ? { error: "Insufficient unreserved shares for held stop" } : {}) });
        orderChanged(deps, order);
        return order;
      }
      try {
        review = await broker.reviewOrder(valid);
      } catch (error) {
        const order = store.addOrder({
          createdAt: now,
          updatedAt: clock.now(),
          ...(cycleId === undefined ? {} : { cycleId }),
          ...ownerMetadata,
          intent: valid,
          verdict,
          status: "failed",
          error: shortError(error),
        });
        publish(order);
        log.warn("order failed on review", { orderId: order.id, symbol: valid.symbol });
        return order;
      }
      try {
        const placed = await placeWithStopCancellation(valid, "auto");
        const order = store.addOrder({
          createdAt: now,
          updatedAt: clock.now(),
          ...(cycleId === undefined ? {} : { cycleId }),
          ...ownerMetadata,
          intent: valid,
          verdict,
          status: "submitted",
          review,
          brokerOrderId: placed.brokerOrderId,
        });
        publish(order);
        log.info("order submitted", {
          orderId: order.id,
          symbol: valid.symbol,
          side: valid.side,
          quantity: valid.quantity,
          status: order.status,
        });
        return order;
      } catch (error) {
        const order = store.addOrder({
          createdAt: now,
          updatedAt: clock.now(),
          ...(cycleId === undefined ? {} : { cycleId }),
          ...ownerMetadata,
          intent: valid,
          verdict,
          status: "failed",
          review,
          error: shortError(error),
        });
        publish(order);
        log.warn("order failed on place", { orderId: order.id, symbol: valid.symbol });
        return order;
      }
    });
  }

  async function approve(id: string): Promise<OrderRecord> {
    return enqueue(async () => {
      const now = clock.now();
      refreshDrawdownHalt(now);
      sweepExpired(now);
      const existing = store.getOrder(id);
      if (existing === undefined) throw new Error(`unknown order ${id}`);
      if (existing.status === "expired") return existing;
      if (existing.status !== "pending_approval") {
        throw new Error(`order ${id} is ${existing.status}, not pending approval`);
      }
      if (existing.intent.longOption) return dispatchLongOption(existing, "approval");
      if (managed.managed(existing)) return managed.approve(existing);
      if (isAfterHoursOrder(existing)) return afterHours.approve(existing);
      if (scopedEquityConflict(existing.intent.symbol)) {
        const order = store.updateOrder(id, { status: "rejected_risk", updatedAt: clock.now(),
          verdict: failedVerdict("Reconcile the existing 24 Hour Market order before trading this symbol.") });
        publish(order);
        return order;
      }

      let snapshot: AccountSnapshot;
      try {
        snapshot = await broker.snapshot();
      } catch (error) {
        const order = store.updateOrder(id, {
          verdict: failedVerdict(`recheck failed: ${shortError(error, 150)}`),
          status: "failed",
          error: shortError(error),
          updatedAt: clock.now(),
        });
        publish(order);
        log.warn("approval failed on market data", { orderId: id, symbol: existing.intent.symbol });
        return order;
      }
      latestSnapshot = snapshot;

      const heldQty = snapshot.positions.find((p) => p.symbol === existing.intent.symbol)?.quantity ?? 0;
      const marketInputsPromise = existing.ownerMessageId === undefined && isEntryOrder(existing.intent.side, heldQty, existing.intent.quantity) && !isCryptoSymbol(existing.intent.symbol)
        ? fetchMarketInputs(marketData, existing.intent.symbol)
        : Promise.resolve({ marketDataAvailable: true } as MarketInputs);

      let quote: Awaited<ReturnType<Broker["quote"]>>;
      try {
        quote = await broker.quote(existing.intent.symbol);
      } catch (error) {
        const order = store.updateOrder(id, {
          verdict: failedVerdict(`recheck failed: ${shortError(error, 150)}`),
          status: "failed",
          error: shortError(error),
          updatedAt: clock.now(),
        });
        publish(order);
        log.warn("approval failed on market data", { orderId: id, symbol: existing.intent.symbol });
        return order;
      }
      const marketInputs = await marketInputsPromise;
      const expiredAfterFacts = expireIfDue(existing);
      if (expiredAfterFacts) return expiredAfterFacts;

      const settings = store.getSettings();
      const checkAt = clock.now();
      const market = calendar.clock(checkAt);
      const recentOrders = store.ordersSince(sevenDaysAgo(checkAt));
      const lotOpenedEtDate = shareOrders(0)
        .filter(
          (o) =>
            countsAsSubmitted(o) &&
            o.intent.side === "buy" &&
            o.intent.symbol === existing.intent.symbol,
        )
        .map((o) => calendar.etDate(o.createdAt))
        .sort()[0];
      const openBuyCommitments = deps.afterHoursEquities
        ? [...(deps.openBuyCommitments?.() ?? []), ...managed.riskCommitments()] : deps.openBuyCommitments?.();
      if (existing.ownerMessageId === undefined) await deps.sectors?.resolve([existing.intent.symbol, ...snapshot.positions.map((p) => p.symbol), ...(openBuyCommitments ?? []).map((o) => o.symbol)].filter((s) => !isCryptoSymbol(s)));
      const expiredAfterSectors = expireIfDue(existing);
      if (expiredAfterSectors) return expiredAfterSectors;
      const engineVerdict = evaluate({
        intent: existing.intent,
        ownerDirected: existing.ownerMessageId !== undefined,
        settings,
        account: availableAccount(snapshot, existing.intent),
        quote,
        market,
        equityMarks: store.equityMarks(calendar.etDate(checkAt)),
        ...(deps.afterHoursEquities ? { equityOrderDays: managed.possibleDays } : {}),
        recentOrders,
        ...(openBuyCommitments === undefined ? {} : { openBuyCommitments }),
        ...(lotOpenedEtDate === undefined ? {} : { lotOpenedEtDate }),
        ...(marketInputs.nextEarningsDate === undefined
          ? {}
          : { nextEarningsDate: marketInputs.nextEarningsDate }),
        ...(marketData?.earningsCoverage === undefined ? {} : { earningsCoverage: marketData.earningsCoverage }),
        ...(marketInputs.avgDollarVolume20 === undefined
          ? {}
          : { avgDollarVolume20: marketInputs.avgDollarVolume20 }),
        marketDataAvailable: marketInputs.marketDataAvailable,
        sectorOf: (symbol: string) => deps.sectors?.get(symbol),
        tradingDaysBetween: (a: string, b: string) => calendar.tradingDaysBetween(a, b),
        now: checkAt,
      });
      persistDrawdownTrip(settings, engineVerdict, calendar.etDate(checkAt).slice(0, 7));
      const verdict = checkFractionalMarketability(engineVerdict, existing.intent, quote);

      if (!verdict.approved) {
        const order = store.updateOrder(id, {
          verdict,
          status: "rejected_risk",
          updatedAt: clock.now(),
        });
        publish(order);
        log.info("approval rejected by risk", {
          orderId: id,
          symbol: existing.intent.symbol,
          side: existing.intent.side,
          quantity: existing.intent.quantity,
          status: order.status,
        });
        return order;
      }

      let review: string | undefined;
      if (supportsTrading(broker) && isHeldStop(existing.intent)) {
        const reserved = shareOrders(0).filter((o) => o.status === "held" && o.intent.symbol === existing.intent.symbol).reduce((sum, o) => sum + o.intent.quantity, 0);
        const available = snapshot.positions.find((p) => p.symbol === existing.intent.symbol)?.sharesAvailableForSells ?? 0;
        const sufficient = reserved + existing.intent.quantity <= available;
        const order = store.updateOrder(id, { verdict, status: sufficient ? "held" : "failed", updatedAt: clock.now(), ...(!sufficient ? { error: "Insufficient unreserved shares for held stop" } : {}) });
        orderChanged(deps, order);
        return order;
      }
      try {
        review = await broker.reviewOrder(existing.intent);
      } catch (error) {
        const order = store.updateOrder(id, {
          verdict,
          status: "failed",
          error: shortError(error),
          updatedAt: clock.now(),
        });
        publish(order);
        log.warn("approval failed on review", { orderId: id, symbol: existing.intent.symbol });
        return order;
      }
      const expiredAfterReview = expireIfDue(existing);
      if (expiredAfterReview) return expiredAfterReview;
      try {
        const placed = await placeWithStopCancellation(existing.intent, "approval");
        const order = store.updateOrder(id, {
          verdict,
          status: "submitted",
          review,
          brokerOrderId: placed.brokerOrderId,
          updatedAt: clock.now(),
        });
        publish(order);
        log.info("order submitted", {
          orderId: id,
          symbol: existing.intent.symbol,
          side: existing.intent.side,
          quantity: existing.intent.quantity,
          status: order.status,
        });
        return order;
      } catch (error) {
        const order = store.updateOrder(id, {
          verdict,
          status: "failed",
          review,
          error: shortError(error),
          updatedAt: clock.now(),
        });
        publish(order);
        log.warn("approval failed on place", { orderId: id, symbol: existing.intent.symbol });
        return order;
      }
    });
  }

  async function reject(id: string, reason?: string): Promise<OrderRecord> {
    return enqueue(async () => {
      sweepExpired(clock.now());
      const existing = store.getOrder(id);
      if (existing === undefined) throw new Error(`unknown order ${id}`);
      if (existing.status !== "pending_approval") {
        throw new Error(`order ${id} is ${existing.status}, not pending approval`);
      }
      optionApprovalPins.delete(id);
      afterHours.forget(id);
      managed.forget(id);
      const order = store.updateOrder(id, {
        status: "rejected_user",
        ...(existing.extendedProtection ? { extendedProtection: { ...existing.extendedProtection, state: "complete" } } : {}),
        ...(reason === undefined ? {} : { error: reason.slice(0, 300) }),
        updatedAt: clock.now(),
      });
      publish(order);
      log.info("order rejected by user", {
        orderId: id,
        symbol: existing.intent.symbol,
        side: existing.intent.side,
        quantity: existing.intent.quantity,
        status: order.status,
      });
      return order;
    });
  }

  async function halts(): Promise<HaltReason[]> {
    return enqueue(async () => {
      const now = clock.now();
      refreshDrawdownHalt(now);
      sweepExpired(now);
      const settings = store.getSettings();
      const out: HaltReason[] = [];
      if (settings.killSwitch) out.push("kill_switch");
      if (settings.mode === "off") out.push("mode_off");
      if (broker.status().state !== "connected") out.push("broker_disconnected");
      const equity = deps.haltEquity === undefined ? latestSnapshot?.equity : await deps.haltEquity();
      if (equity !== undefined) {
        const marks = store.equityMarks(calendar.etDate(now));
        if (
          marks.dayStart !== undefined &&
          equity <= marks.dayStart * (1 - settings.risk.dailyLossHaltPct / 100)
        ) {
          out.push("daily_loss");
        }
        if (
          settings.drawdownHalted ||
          (marks.monthPeak !== undefined &&
            equity <=
              marks.monthPeak * (1 - settings.risk.monthlyDrawdownHaltPct / 100))
        ) {
          out.push("drawdown");
        }
      }
      return out;
    });
  }

  return { submit, approve, reject, halts,
    cancelTriggeredBuy: (id, confirmationId) => {
      const confirmedAt = clock.now();
      return enqueue(() => managed.cancelTriggeredBuy(id, confirmationId, confirmedAt));
    },
    reconcileEquity: (id, brokerOrderId) => enqueue(() => {
      const order = store.getOrder(id);
      return order && afterHours.standalone(order) ? afterHours.reconcile(id, brokerOrderId) : managed.reconcile(id, brokerOrderId);
    }),
    recover: () => enqueue(async () => { managed.recover(); afterHours.recover(); }),
    cancel: (id) => enqueue(async () => {
      const order = store.getOrder(id);
      if (order && isScopedEquity(order)) {
        throw new Error("Cancel this 24 Hour Market order in Robinhood. Longbow will reconcile the broker result.");
      }
      if (order?.intent.longOption) {
        if (!deps.options || !order.brokerOrderId || !["submitted", "partially_filled"].includes(order.status)) {
          throw new Error("Options cancellation requires a confirmed live broker order");
        }
        await deps.options.cancel(order);
        const patch = await deps.options.reconcile(order);
        if (!patch || "approvalTerminal" in patch) return order;
        return applyOptionUpdate(order, patch);
      }
      if (!supportsTrading(broker)) throw new Error("Broker does not support cancellation");
      return cancelOrder({ ...deps, broker }, id);
    }),
    tick: () => enqueue(async () => {
      if (deps.afterHoursEquities) sweepExpired(clock.now());
      await syncLongOptions();
      await managed.sync(true);
      await afterHours.sync();
      if (supportsTrading(broker)) {
        const stopDeps = { ...deps, broker, syncOrder: (o: OrderRecord) => !isScopedEquity(o) };
        if (liveTradingLocked) await syncOrders(stopDeps);
        else await watchStops(stopDeps);
      }
    }),
    sync: () => enqueue(async () => {
      await syncLongOptions();
      await managed.sync(false);
      await afterHours.sync();
      if (supportsTrading(broker)) await syncOrders({ ...deps, broker, syncOrder: (o) => !isScopedEquity(o) });
    }),
  };
}
