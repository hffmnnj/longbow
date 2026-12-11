import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SETTINGS,
  type AccountSnapshot,
  type BrokerStatus,
  type HistoryRange,
  type JournalEntry,
  type OrderIntent,
  type OrderRecord,
  type PriceHistory,
  type Quote,
  type Report,
  type ReportKind,
  type ReportSummary,
  type ServerEvent,
  type Settings,
  type SettingsPatch,
} from "@rh/shared";
import { createOrderGate } from "./gate.ts";
import { createEventBus } from "../events.ts";
import { createNyseCalendar } from "./calendar.ts";
import { watchStops } from "./stops.ts";
import { openStore } from "../db/store.ts";
import { BrokerMappingError, FractionalPreflightError, PlacementQuoteUnavailableError, fractionalExecution } from "../robinhood/mapping.ts";
import type { Broker, Clock, Logger, MarketData, Store } from "../ports.ts";
import type { SectorDirectory } from "../market/sectors.ts";
import type { AfterHoursEquityAdapter, EquityExecutionFacts } from "../robinhood/after-hours-equity.ts";
import { BUY_UNCONFIRMED, SELL_UNCONFIRMED } from "./managed-equity.ts";

const NOW = Date.UTC(2026, 10, 2, 15, 5, 0);

function baseIntent(): OrderIntent {
  return {
    symbol: "AAPL",
    side: "buy",
    quantity: 3,
    orderType: "limit",
    limitPrice: 150,
    timeInForce: "day",
    invalidationPrice: 140,
    timeStopDate: "2026-12-02",
    thesis: "breakout above resistance on strong volume",
    probabilityWin: 0.6,
    expectedGainPct: 10,
    expectedLossPct: 5,
    estimatedCostPct: 0.5,
    evidence: ["robinhood quote showed tight spread this morning"],
  };
}

function baseSnapshot(): AccountSnapshot {
  return {
    at: NOW,
    equity: 100_000,
    cash: 50_000,
    buyingPower: 50_000,
    settledCash: 50_000,
    positions: [
      { symbol: "AAPL", quantity: 20, averageCost: 145, marketValue: 3000, unrealizedPnl: 100, sector: "Technology" },
    ],
  };
}

function baseQuote(): Quote {
  return { symbol: "AAPL", bid: 149.95, ask: 150.05, last: 150, at: NOW };
}

class FakeStore implements Store {
  settings: Settings = structuredClone(DEFAULT_SETTINGS);
  orders = new Map<string, OrderRecord>();
  seq = 0;
  marks = new Map<string, number[]>();
  patchCalls = 0;

  getSettings(): Settings {
    return this.settings;
  }
  patchSettings(patch: SettingsPatch): Settings {
    this.patchCalls += 1;
    this.settings = {
      ...this.settings,
      ...patch,
      risk: { ...this.settings.risk, ...patch.risk },
      systemOne: { ...this.settings.systemOne, ...patch.systemOne },
      crypto: { ...this.settings.crypto, ...patch.crypto },
    };
    return this.settings;
  }
  addJournal(entry: Omit<JournalEntry, "id">): JournalEntry {
    return { ...entry, id: "j1" };
  }
  listJournal(_limit: number): JournalEntry[] {
    return [];
  }
  addOrder(order: Omit<OrderRecord, "id">): OrderRecord {
    this.seq += 1;
    const record = { ...order, id: `order-${this.seq}` };
    this.orders.set(record.id, record);
    return record;
  }
  updateOrder(id: string, patch: Partial<Omit<OrderRecord, "id" | "createdAt">>): OrderRecord {
    const existing = this.orders.get(id);
    if (!existing) throw new Error(`unknown ${id}`);
    const updated = { ...existing, ...patch };
    this.orders.set(id, updated);
    return updated;
  }
  getOrder(id: string): OrderRecord | undefined {
    return this.orders.get(id);
  }
  listOrders(limit: number): OrderRecord[] {
    return [...this.orders.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
  }
  ordersSince(since: number): OrderRecord[] {
    return [...this.orders.values()]
      .filter((o) => o.createdAt >= since)
      .sort((a, b) => a.createdAt - b.createdAt);
  }
  markEquity(_at: number, etDate: string, equity: number): void {
    this.marks.set(etDate, [...(this.marks.get(etDate) ?? []), equity]);
  }
  equityMarks(etDate: string): { dayStart?: number; monthPeak?: number } {
    const day = this.marks.get(etDate);
    const month = etDate.slice(0, 7);
    let peak: number | undefined;
    for (const [date, equities] of this.marks) {
      if (date.startsWith(month)) peak = Math.max(peak ?? -Infinity, ...equities);
    }
    return {
      ...(day?.[0] === undefined ? {} : { dayStart: day[0] }),
      ...(peak === undefined ? {} : { monthPeak: peak }),
    };
  }
  equitySeries(): { etDate: string; dayStart: number; dayHigh: number; dayLast: number }[] {
    return [...this.marks]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([etDate, equities]) => ({ etDate, dayStart: equities[0] ?? 0, dayHigh: Math.max(...equities), dayLast: equities.at(-1) ?? 0 }));
  }
  saveReport(_report: Report): void {}
  report(_id: string): Report | undefined {
    return undefined;
  }
  reports(_query: { kind?: ReportKind; limit: number }): ReportSummary[] {
    return [];
  }
}

class FakeBroker implements Broker {
  snapshotValue: AccountSnapshot = baseSnapshot();
  snapshotError?: string;
  quoteValue: Quote = baseQuote();
  statusState: BrokerStatus["state"] = "connected";
  snapshotCalls = 0;
  quoteCalls = 0;
  reviewCalls = 0;
  placeCalls = 0;
  lastPlaced?: OrderIntent;

  status(): BrokerStatus {
    return { state: this.statusState, tools: [] };
  }
  async beginConnect(): Promise<string> {
    return "https://example.test/connect";
  }
  async completeConnect(_params: URLSearchParams): Promise<void> {}
  async disconnect(): Promise<void> {}
  async snapshot(): Promise<AccountSnapshot> {
    this.snapshotCalls += 1;
    if (this.snapshotError !== undefined) throw new Error(this.snapshotError);
    return this.snapshotValue;
  }
  async quote(symbol: string): Promise<Quote> {
    this.quoteCalls += 1;
    return { ...this.quoteValue, symbol };
  }
  async reviewOrder(_intent: OrderIntent): Promise<string> {
    this.reviewCalls += 1;
    return "review: no warnings";
  }
  async placeOrder(intent: OrderIntent): Promise<{ brokerOrderId: string; raw: string }> {
    this.placeCalls += 1;
    this.lastPlaced = intent;
    return { brokerOrderId: `b${this.placeCalls}`, raw: "{}" };
  }
  onChange(_listener: () => void): () => void {
    return () => {};
  }
}

class FakeMarketData implements MarketData {
  earningsValue: string | undefined = undefined;
  earningsError?: string;
  earningsCalls = 0;
  volumeValue: number | undefined = 50_000_000;
  volumeError?: string;

  async history(symbol: string, _range: HistoryRange): Promise<PriceHistory> {
    return { symbol, bars: [], source: "fake", asOf: NOW };
  }
  async nextEarnings(_symbol: string): Promise<string | undefined> {
    this.earningsCalls += 1;
    if (this.earningsError !== undefined) throw new Error(this.earningsError);
    return this.earningsValue;
  }
  async avgDollarVolume(_symbol: string, _days: number): Promise<number | undefined> {
    if (this.volumeError !== undefined) throw new Error(this.volumeError);
    return this.volumeValue;
  }
}

function setup(options?: {
  mode?: Settings["mode"];
  market?: MarketData | null;
  sectors?: SectorDirectory;
  systemOne?: Settings["systemOne"];
  entryReview?: Parameters<typeof createOrderGate>[0]["entryReview"];
  haltEquity?: Parameters<typeof createOrderGate>[0]["haltEquity"];
  optionBroker?: Parameters<typeof createOrderGate>[0]["options"];
  afterHoursEquities?: AfterHoursEquityAdapter;
  managedReadOnlyEquities?: AfterHoursEquityAdapter;
  ownerMessages?: { id: string; at: number; text: string }[];
}) {
  const store = new FakeStore();
  if (options?.mode !== undefined) store.settings = { ...store.settings, mode: options.mode };
  if (options?.systemOne !== undefined) store.settings = { ...store.settings, systemOne: options.systemOne };
  const broker = new FakeBroker();
  const market = options?.market === undefined ? new FakeMarketData() : options.market;
  let now = NOW;
  const clock: Clock = { now: () => now };
  const events: ServerEvent[] = [];
  const bus = createEventBus();
  bus.subscribe((event) => { events.push(event); });
  const log: Logger = {
    info: () => {},
    warn: () => {},
    error: () => {},
    child: () => log,
  };
  const deps = {
    store,
    broker,
    calendar: createNyseCalendar(),
    clock,
    bus,
    log,
    ...(market === null ? {} : { market }),
    ...(options?.sectors === undefined ? {} : { sectors: options.sectors }),
    ...(options?.entryReview === undefined ? {} : { entryReview: options.entryReview }),
    ...(options?.haltEquity === undefined ? {} : { haltEquity: options.haltEquity }),
    ...(options?.optionBroker === undefined ? {} : { options: options.optionBroker }),
    ...(options?.afterHoursEquities === undefined ? {} : { afterHoursEquities: options.afterHoursEquities }),
    ...(options?.managedReadOnlyEquities === undefined ? {} : { managedEquityReadOnly: options.managedReadOnlyEquities }),
    ...(options?.ownerMessages === undefined ? {} : { ownerMessagesSince: (since: number) => options.ownerMessages!.filter((message) => message.at >= since) }),
  };
  const gate = createOrderGate(deps);
  return { store, broker, gate, bus, events, market, createGateForStore: (store: Store) => createOrderGate({ ...deps, store }), setNow: (t: number) => (now = t) };
}

describe("24 Hour Market reducing-sale gate", () => {
  const night = Date.parse("2026-12-07T02:00:00Z"); // Sunday 21:00 ET.
  const sale = (): OrderIntent => ({ ...baseIntent(), side: "sell", quantity: 2, limitPrice: 150 });
  function fixture(initialAt = night, mode: Settings["mode"] = "auto", ownerMessages?: NonNullable<Parameters<typeof setup>[0]>["ownerMessages"], database = ":memory:") {
    let now = initialAt;
    let available = 3;
    let accountPin = "account-a";
    let beforeSend = () => {};
    let afterReview = () => {};
    let placement: (order: OrderRecord) => Promise<string> = async () => "broker-24h-1";
    let cancelBuy: NonNullable<AfterHoursEquityAdapter["cancelTriggeredBuy"]> = async () => "unavailable";
    let quoteTime = () => now - 1_000;
    let spread = 0.10;
    let price = 150;
    let quantity = 20;
    let settledCash = 50_000;
    let equity = 100_000;
    let workingEquityIds: string[] = [];
    let workingBuyCommitments: EquityExecutionFacts["workingBuyCommitments"];
    let changedEquityIds: string[] = [];
    const byBrokerId = new Map<string, typeof brokerState>();
    const unreadableIds = new Set<string>();
    let brokerState: Awaited<ReturnType<AfterHoursEquityAdapter["state"]>> = {
      status: "submitted", filledQuantity: 0,
    };
    const calls = { placement: 0, review: 0, accountPins: [] as string[], tickets: [] as Array<{ intent: OrderIntent; marketHours: string | undefined }>,
      adoption: [] as Array<NonNullable<Parameters<AfterHoursEquityAdapter["state"]>[3]>> };
    const adapter: AfterHoursEquityAdapter = {
      cancelTriggeredBuy: (...args) => cancelBuy(...args),
      async facts(symbol) {
        return { accountPin, observedFrom: now, lastTradeAt: quoteTime(), workingEquityIds,
          ...(workingBuyCommitments === undefined ? {} : { workingBuyCommitments }), changedEquityIds,
          quote: { symbol, at: quoteTime(), last: price, bid: price - spread / 2, ask: price + spread / 2 },
          snapshot: { ...baseSnapshot(), equity, settledCash, positions: quantity > 0 ?
            [{ ...baseSnapshot().positions[0]!, quantity, sharesAvailableForSells: available }] : [] } };
      },
      async review(order, marketPin, marketHours) {
        assert.equal(marketPin, accountPin);
        ++calls.review;
        calls.tickets.push({ intent: order.intent, marketHours });
        afterReview();
        return { refId: `ref-for-${order.id}`, payloadDigest: `digest-for-${order.id}`, async place(check) {
          beforeSend();
          check();
          ++calls.placement;
          return placement(order);
        } };
      },
      async state(order, pin, _route, adoption) {
        calls.accountPins.push(pin);
        if (pin !== accountPin) throw new Error("different account");
        if (order.brokerOrderId && unreadableIds.has(order.brokerOrderId)) throw new Error("broker state unavailable");
        if (adoption) calls.adoption.push(adoption);
        return (order.brokerOrderId ? byBrokerId.get(order.brokerOrderId) : undefined) ?? brokerState;
      },
    };
    const core = setup({ afterHoursEquities: adapter, ...(ownerMessages === undefined ? {} : { ownerMessages }) });
    const clock = { now: () => now };
    const store = openStore(database, clock);
    store.patchSettings({ mode });
    const previous = initialAt - 86_400_000;
    store.markEquity(previous, createNyseCalendar().etDate(previous), 100_000);
    const setNow = (value: number) => { now = value; core.setNow(value); };
    setNow(now);
    return {
      gate: core.createGateForStore(store), events: core.events,
      recreateGate: () => core.createGateForStore(database === ":memory:" ? store : openStore(database, clock)), store, broker: core.broker,
      readOnlyGate: (configure?: (broker: FakeBroker) => void) => {
        const readonly = setup({ managedReadOnlyEquities: adapter });
        readonly.setNow(now);
        configure?.(readonly.broker);
        return readonly.createGateForStore(database === ":memory:" ? store : openStore(database, clock));
      },
      calls, setNow, setAvailable: (value: number) => { available = value; },
      setAccount: (value: string) => { accountPin = value; },
      beforeSend: (action: () => void) => { beforeSend = action; }, afterReview: (action: () => void) => { afterReview = action; },
      setPlacement: (action: typeof placement) => { placement = action; },
      setCancelBuy: (action: typeof cancelBuy) => { cancelBuy = action; },
      setQuoteTime: (fn: () => number) => { quoteTime = fn; },
      setSpread: (value: number) => { spread = value; },
      setPrice: (value: number) => { price = value; },
      setPosition: (value: number) => { quantity = value; available = value; },
      setSettledCash: (value: number) => { settledCash = value; },
      setEquity: (value: number) => { equity = value; },
      setWorkingIds: (value: string[]) => { workingEquityIds = value; },
      setWorkingBuys: (value: NonNullable<EquityExecutionFacts["workingBuyCommitments"]>) => { workingBuyCommitments = value; },
      setChangedIds: (value: string[]) => { changedEquityIds = value; },
      setState: (id: string, value: typeof brokerState) => { byBrokerId.set(id, value); },
      setStateUnreadable: (id: string, value: boolean) => { if (value) unreadableIds.add(id); else unreadableIds.delete(id); },
      setBrokerState: (value: typeof brokerState) => { brokerState = value; },
    };
  }

  it("runs eligible reducing sales in Sunday night and weekday pre/post without changing regular hours", async () => {
    for (const at of [night, Date.parse("2026-12-07T13:00:00Z"), Date.parse("2026-12-07T23:00:00Z")]) {
      const f = fixture(at);
      f.beforeSend(() => {
        const claimed = f.store.ordersSince(0)[0]!;
        assert.equal(claimed.status, "triggering");
        const evidence = f.store.managedEquity!.get(claimed.id);
        assert.equal(evidence?.standaloneReducing, true);
        assert.equal(evidence?.accountPin, "account-a");
        assert.equal(evidence?.refId, `ref-for-${claimed.id}`);
        assert.equal(evidence?.payloadDigest, `digest-for-${claimed.id}`);
      });
      const order = await f.gate.submit(sale());
      assert.equal(createNyseCalendar().clock(at).isOpen, false);
      assert.equal(order.status, "submitted", JSON.stringify(order.verdict.checks.filter((c) => !c.ok)));
      assert.equal(order.brokerOrderId, "broker-24h-1");
      assert.equal(f.store.managedEquity!.get(order.id)?.accountPin, "account-a");
      assert.equal(JSON.stringify(order).includes("account-a"), false);
      assert.equal(f.calls.placement, 1);
      assert.equal(f.broker.placeCalls, 0);
    }
  });

  it("expires local approvals at the phase boundary, not at midnight, without later-phase fallback", async () => {
    const overnight = fixture(night, "approve");
    const approved = await overnight.gate.submit(sale());
    assert.equal(approved.status, "pending_approval");
    overnight.setNow(Date.parse("2026-12-07T06:00:00Z")); // Monday 01:00 ET.
    assert.equal((await overnight.gate.approve(approved.id)).status, "submitted");

    const handoff = fixture(night, "approve");
    const pending = await handoff.gate.submit(sale());
    assert.equal(pending.status, "pending_approval");
    handoff.setNow(Date.parse("2026-12-07T09:00:00Z")); // 04:00 ET and a different phase.
    assert.equal((await handoff.gate.approve(pending.id)).status, "expired");
    assert.equal(handoff.calls.review, 0);
    assert.equal(handoff.broker.placeCalls, 0);
  });

  it("expires a half-day post-market approval at 17:00 ET, including across a broker review", async () => {
    const f = fixture(Date.parse("2026-12-24T21:59:57Z"), "approve");
    const pending = await f.gate.submit(sale());
    assert.equal(pending.status, "pending_approval");
    f.afterReview(() => f.setNow(Date.parse("2026-12-24T22:00:00Z")));
    assert.equal((await f.gate.approve(pending.id)).status, "expired");
    assert.equal(f.calls.review, 1);
    assert.equal(f.calls.placement, 0);
    assert.equal(f.broker.placeCalls, 0);
  });

  it("carries the established owner spread waiver through the after-hours review and final send only after a tap", async () => {
    const ownerInstruction = "Sell two AAPL shares at $149.25 or better.";
    const f = fixture(night, "auto", [{ id: "owner-msg-1", at: night - 60_000, text: ownerInstruction }]);
    f.store.patchSettings({ risk: { maxSpreadBps: 5 } });
    f.setSpread(0.8);

    const automatic = await f.gate.submit({ ...sale(), limitPrice: 149.25 });
    assert.equal(automatic.status, "rejected_risk");
    assert.equal(automatic.verdict.checks.find((c) => c.rule === "spread")?.ok, false);

    const owner = await f.gate.submit({ ...sale(), limitPrice: 149.25, ownerInstruction });
    assert.equal(owner.status, "pending_approval");
    assert.equal(owner.ownerMessageId, "owner-msg-1");
    assert.equal(owner.verdict.checks.find((c) => c.rule === "spread")?.detail, "owner order: waived");
    assert.equal(f.calls.review, 0);
    assert.equal(f.calls.placement, 0);

    const approved = await f.gate.approve(owner.id);
    assert.equal(approved.status, "submitted");
    assert.equal(approved.verdict.checks.find((c) => c.rule === "spread")?.detail, "owner order: waived");
    assert.equal(f.calls.review, 1);
    assert.equal(f.calls.placement, 1);
  });

  it("rejects unmatched owner quotes and does not waive the owner's hard price bound after hours", async () => {
    const ownerInstruction = "Sell two AAPL shares at $140 or better.";
    const f = fixture(night, "auto", [{ id: "owner-msg-1", at: night - 60_000, text: ownerInstruction }]);
    const unmatched = await f.gate.submit({ ...sale(), ownerInstruction: "Sell any AAPL shares at any price." });
    assert.equal(unmatched.status, "rejected_risk");
    assert.equal(unmatched.verdict.checks.find((c) => c.rule === "owner_instruction")?.ok, false);

    const belowBound = await f.gate.submit({ ...sale(), limitPrice: 140, ownerInstruction });
    assert.equal(belowBound.status, "rejected_risk");
    assert.equal(belowBound.ownerMessageId, "owner-msg-1");
    assert.equal(belowBound.verdict.checks.find((c) => c.rule === "limit_vs_mid")?.ok, false);
    assert.equal(f.calls.review, 0);
    assert.equal(f.calls.placement, 0);
  });

  it("does not place if the account, settings, eligibility window or spread changes after review", async () => {
    const cases: Array<(f: ReturnType<typeof fixture>) => void> = [
      (f) => f.setAccount("account-b"),
      (f) => f.store.patchSettings({ killSwitch: true }),
      (f) => f.setNow(Date.parse("2026-12-07T09:00:00Z")),
      (f) => f.setSpread(12),
      (f) => f.setQuoteTime(() => night - 61_000),
    ];
    for (const change of cases) {
      const f = fixture();
      f.afterReview(() => change(f));
      const order = await f.gate.submit(sale());
      assert.equal(f.calls.review, 1);
      assert.ok(["expired", "rejected_risk"].includes(order.status), order.status);
      assert.equal(f.calls.placement, 0);
      assert.equal(f.broker.placeCalls, 0);
    }
  });

  it("rechecks just before send and holds mode changes for a human instead of auto-placing", async () => {
    const afterAuth = fixture();
    afterAuth.beforeSend(() => afterAuth.store.patchSettings({ killSwitch: true }));
    assert.equal((await afterAuth.gate.submit(sale())).status, "rejected_risk");
    assert.equal(afterAuth.calls.placement, 0);

    const needsTap = fixture();
    needsTap.afterReview(() => needsTap.store.patchSettings({ mode: "approve" }));
    assert.equal((await needsTap.gate.submit(sale())).status, "pending_approval");
    assert.equal(needsTap.calls.placement, 0);
  });

  it("never displaces held stops or consumes broker-reserved shares", async () => {
    const held = fixture();
    const protection = held.store.addOrder({
      createdAt: night - 1, updatedAt: night - 1, intent: { ...sale(), quantity: 1.5, orderType: "stop_limit", stopPrice: 145 },
      status: "held", verdict: { approved: true, checks: [], isExit: true },
    });
    assert.equal((await held.gate.submit(sale())).status, "rejected_risk");
    assert.deepEqual(held.store.getOrder(protection.id), protection);
    assert.equal(held.calls.review, 0);

    const brokerReserved = fixture();
    brokerReserved.setAvailable(1);
    const blocked = await brokerReserved.gate.submit(sale());
    assert.equal(blocked.status, "rejected_risk");
    assert.ok(blocked.verdict.checks.some((c) => c.rule === "equity_sellable_shares" && !c.ok));
    assert.equal(brokerReserved.calls.review, 0);
  });

  it("quarantines ambiguous placement across restart and regular-session fallback", async () => {
    const f = fixture();
    f.setPlacement(async () => { throw new Error("timed out after send"); });
    const uncertain = await f.gate.submit(sale());
    assert.equal(uncertain.status, "triggering");
    assert.match(uncertain.error ?? "", /do not retry/i);
    const restarted = f.recreateGate();
    assert.equal((await restarted.submit(sale())).status, "rejected_risk");
    f.setNow(Date.parse("2026-12-07T16:30:00Z"));
    assert.equal((await restarted.submit(sale())).status, "rejected_risk");
    assert.equal(f.calls.placement, 1);
    assert.equal(f.broker.placeCalls, 0);
  });

  it("recovers a standalone sell claim with no response or error and adopts exact owner-attested evidence while locked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "equity-reducing-claim-"));
    const f = fixture(night, "approve", undefined, join(dir, "store.sqlite"));
    const pending = await f.gate.submit(sale());
    assert.equal(pending.status, "pending_approval");
    f.store.managedEquity!.claim(pending, {
      orderId: pending.id, standaloneReducing: true, accountPin: "account-a", refId: "reviewed-sale-reference",
      payloadDigest: "reviewed-sale-wire", ticket: { symbol: "AAPL", side: "sell", quantity: 2, limitPrice: 150, orderType: "limit", timeInForce: "day" },
      route: "all_day_hours", phaseOpenedAt: Date.parse("2026-12-07T01:00:00Z"), claimedAt: night, cashUsd: 0, triggerPrice: 0, limitFloor: 150,
    });
    assert.equal(f.store.getOrder(pending.id)?.error, undefined);
    const restarted = f.recreateGate();
    await restarted.recover();
    await restarted.recover();
    assert.equal(f.events.filter((e) => e.type === "order" && e.order.id === pending.id && e.order.status === "triggering").length, 1);
    assert.match(f.store.getOrder(pending.id)?.error ?? "", /sale unconfirmed.*do not retry/i);
    assert.equal((await restarted.submit(sale())).status, "rejected_risk");
    await assert.rejects(restarted.approve(pending.id), /triggering, not pending approval/);

    const locked = f.readOnlyGate();
    const duplicateId = "10000000-0000-4000-8000-000000000001";
    f.store.addOrder({ createdAt: night, updatedAt: night, status: "filled", brokerOrderId: duplicateId, intent: sale(),
      verdict: { approved: true, isExit: true, checks: [] } });
    await assert.rejects(locked.reconcileEquity!(pending.id, duplicateId), /not eligible/);
    await assert.rejects(locked.reconcileEquity!(pending.id, "not-a-uuid"), /not eligible/);
    const exactId = "10000000-0000-4000-8000-000000000002";
    f.setAccount("other-account");
    await assert.rejects(locked.reconcileEquity!(pending.id, exactId), /different account/);
    assert.equal(f.store.getOrder(pending.id)?.brokerOrderId, undefined);
    f.setAccount("account-a");
    f.setState(exactId, { status: "partially_filled", filledQuantity: 1, averageFillPrice: 150 });
    const adopted = await locked.reconcileEquity!(pending.id, exactId);
    assert.equal(adopted.status, "partially_filled");
    assert.equal(adopted.brokerOrderId, exactId);
    assert.equal(adopted.filledQuantity, 1);
    assert.equal(adopted.error, undefined);
    assert.match(adopted.review ?? "", /Owner attested/);
    assert.deepEqual(f.calls.adoption, [{ from: night - 5_000, until: night }]);
    assert.equal(f.calls.review, 0);
    assert.equal(f.calls.placement, 0);
  });

  it("warns but never guesses attribution for a legacy pin-only stranded sell", async () => {
    const f = fixture(night, "approve");
    const pending = await f.gate.submit(sale());
    f.store.afterHoursEquityPins!.save(pending.id, "account-a");
    f.store.updateOrder(pending.id, { status: "triggering" });
    const restarted = f.recreateGate();
    await restarted.recover();
    const warned = f.store.getOrder(pending.id);
    assert.equal(warned?.status, "triggering");
    assert.match(warned.error ?? "", /lacks the original claim.*do not retry/i);
    await assert.rejects(restarted.reconcileEquity!(pending.id, "10000000-0000-4000-8000-000000000002"), /not eligible/);
    assert.deepEqual(f.store.getOrder(pending.id), warned);
    assert.deepEqual(f.calls.accountPins, []);
    assert.equal(f.calls.placement, 0);
  });

  it("does not arm a legacy stop over an uncertain or working extended sale after the live lock is restored", async () => {
    for (const uncertain of [true, false]) {
      const f = fixture();
      f.setPosition(3.2);
      if (uncertain) f.setPlacement(async () => { throw new Error("no placement response"); });
      const saleOrder = await f.gate.submit({ ...sale(), quantity: 1 });
      assert.equal(saleOrder.status, uncertain ? "triggering" : "submitted");
      const regular = Date.parse("2026-12-07T16:30:00Z");
      f.setNow(regular);
      const readonly = f.readOnlyGate((broker) => {
        broker.snapshotValue.positions[0] = { ...baseSnapshot().positions[0]!, quantity: 3.2, sharesAvailableForSells: 2.2 };
        broker.quoteValue = { ...baseQuote(), at: regular };
        Object.assign(broker, {
          quotes: async () => [{ ...baseQuote(), last: 139 }],
          cancelOrder: async () => assert.fail("must not cancel protection"),
          orderState: async () => assert.fail("scoped order must not use the legacy sync path"),
          executeStop: async () => assert.fail("must not execute protection while locked"),
        });
      });
      const stop = { ...sale(), quantity: 2.2, orderType: "stop_limit", limitPrice: 139.3, stopPrice: 140, timeInForce: "gtc" } satisfies OrderIntent;

      const blocked = await readonly.submit(stop);
      assert.equal(blocked.status, "rejected_risk", JSON.stringify(blocked.verdict.checks.filter((check) => !check.ok)));
      assert.match(blocked.verdict.checks[0]?.detail ?? "", /Reconcile the existing 24 Hour Market order/);
      // A previously queued regular-hours approval must take the same path.
      const pending = f.store.addOrder({
        createdAt: blocked.createdAt, updatedAt: blocked.updatedAt, intent: stop, status: "pending_approval",
        verdict: { approved: true, checks: [], isExit: true },
      });
      assert.equal((await readonly.approve(pending.id)).status, "rejected_risk");
      assert.deepEqual(f.store.getOrder(saleOrder.id), saleOrder);
      if (!uncertain) {
        f.setBrokerState({ status: "cancelled", filledQuantity: 0 });
        await readonly.sync();
        assert.equal(f.store.getOrder(saleOrder.id)?.status, "cancelled");
        assert.deepEqual(f.calls.accountPins, ["account-a"]);
        const held = await readonly.submit({ ...stop, quantity: 2.1 });
        assert.equal(held.status, "held");
        await readonly.tick();
        assert.deepEqual(f.store.getOrder(held.id), held);
      } else {
        await readonly.sync();
        assert.deepEqual(f.store.getOrder(saleOrder.id), saleOrder);
        assert.deepEqual(f.calls.accountPins, []);
      }
      assert.equal(f.calls.placement, 1);
    }
  });

  it("refuses even a one-share surplus at the final send boundary if a legacy held stop appears", async () => {
    const f = fixture(night, "approve");
    f.setPosition(3.2);
    const pending = await f.gate.submit({ ...sale(), quantity: 1 });
    assert.equal(pending.status, "pending_approval");
    let protection: OrderRecord | undefined;
    f.beforeSend(() => {
      protection = f.store.addOrder({
        createdAt: night, updatedAt: night, intent: { ...sale(), quantity: 2.2, orderType: "stop_limit", limitPrice: 139.3, stopPrice: 140, timeInForce: "gtc" },
        status: "held", verdict: { approved: true, checks: [], isExit: true },
      });
    });
    assert.equal((await f.gate.approve(pending.id)).status, "rejected_risk");
    assert.ok(protection, "stop appeared after approval, broker review, and final inventory read");
    assert.deepEqual(f.store.getOrder(protection.id), protection);
    assert.equal(f.calls.review, 1);
    assert.equal(f.calls.placement, 0);
    assert.equal(f.broker.placeCalls, 0);
  });

  it("keeps a partially filled order reserved after handoff until same-account cancellation is confirmed", async () => {
    const f = fixture();
    const order = await f.gate.submit(sale());
    assert.equal(order.status, "submitted");
    f.setNow(Date.parse("2026-12-07T09:05:00Z"));
    f.setBrokerState({ status: "partially_filled", filledQuantity: 1, averageFillPrice: 150 });
    const restarted = f.recreateGate();
    f.setAccount("account-b");
    await restarted.sync();
    assert.equal(f.store.getOrder(order.id)?.status, "submitted");
    f.setAccount("account-a");
    await restarted.sync();
    assert.equal(f.store.getOrder(order.id)?.status, "partially_filled");
    assert.equal((await restarted.submit(sale())).status, "rejected_risk");
    await assert.rejects(restarted.cancel(order.id), /Cancel.*in Robinhood/);
    f.setBrokerState({ status: "cancelled", filledQuantity: 1, averageFillPrice: 150 });
    await restarted.sync();
    assert.equal(f.store.getOrder(order.id)?.status, "cancelled");
    assert.equal(f.store.getOrder(order.id)?.filledQuantity, 1);
    assert.deepEqual(f.calls.accountPins, ["account-a", "account-a", "account-a"]);
  });

  const purchase = (): OrderIntent => ({ ...baseIntent(), quantity: 2, timeStopDate: "2026-12-21" });
  const parentBrokerId = "11111111-1111-4111-8111-111111111111";
  const confirmationA = "22222222-2222-4222-8222-22222222222a";
  const confirmationB = "22222222-2222-4222-8222-22222222222b";
  const confirmationC = "22222222-2222-4222-8222-22222222222c";
  async function triggerWorkingBuy(f: ReturnType<typeof fixture>) {
    f.setPosition(0);
    f.setPlacement(async (order) => order.intent.side === "buy" ? parentBrokerId : "protective-child");
    const parent = await f.gate.submit(purchase());
    assert.equal(parent.brokerOrderId, parentBrokerId);
    f.setWorkingIds([parentBrokerId]);
    f.setPrice(135);
    await f.gate.tick();
    assert.equal(f.store.getOrder(parent.id)?.extendedProtection?.state, "triggered");
    return parent.id;
  }

  it("spends one owner confirmation on the pinned parent, keeps the ACK nonterminal and reconciles a late fill after restart", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "equity-cancel-")), "store.sqlite");
    const f = fixture(night, "auto", undefined, path);
    const id = await triggerWorkingBuy(f);
    const reopened = openStore(path, { now: () => night });
    const writes: unknown[] = [];
    const started = Promise.withResolvers<void>(), dispatched = Promise.withResolvers<void>();
    f.setCancelBuy(async (order, pin, route, check) => {
      const claim = reopened.managedBuyCancels!.active(id);
      assert.equal(claim?.state, "prepared", "durable before the effect boundary");
      assert.equal(claim?.confirmationId, confirmationA);
      assert.equal(claim?.brokerOrderId, parentBrokerId);
      assert.deepEqual(claim?.ticket, { symbol: "AAPL", side: "buy", quantity: 2, limitPrice: 150, orderType: "limit", timeInForce: "day" });
      check();
      writes.push([order.brokerOrderId, pin, route, order.intent.side]);
      started.resolve();
      await dispatched.promise; // The first request may have reached the broker.
      return "requested";
    });
    const pending = f.gate.cancelTriggeredBuy(id, confirmationA);
    await Promise.race([started.promise, pending.then(() => assert.fail("cancel did not reach the broker fixture"))]);
    const duplicate = await f.recreateGate().cancelTriggeredBuy(id, confirmationB);
    assert.equal(duplicate.outcome, "already_requested");
    assert.match(duplicate.order.error ?? "", /unconfirmed.*do not retry/i);
    dispatched.resolve();
    const first = await pending;
    assert.equal(first.outcome, "requested");
    assert.equal(first.order.status, "submitted");
    assert.equal(first.order.filledQuantity, 0);
    assert.match(first.order.error ?? "", /request was sent.*may still fill/);
    const restarted = f.recreateGate();
    await restarted.recover();
    assert.deepEqual(await restarted.cancelTriggeredBuy(id, confirmationA), { order: first.order, outcome: "already_requested" });
    assert.deepEqual(writes, [[parentBrokerId, "account-a", "all_day_hours", "buy"]]);

    f.setState(parentBrokerId, { status: "cancelled", filledQuantity: 0 });
    f.setWorkingIds([]);
    await restarted.tick();
    assert.match(reopened.getOrder(id)?.error ?? "", /final fill quantity is not yet verified/);
    await assert.rejects(restarted.cancelTriggeredBuy(id, confirmationC), { status: 409 });
    f.setNow(night + 60_000);
    f.setPosition(1);
    f.setState(parentBrokerId, { status: "cancelled", filledQuantity: 1, averageFillPrice: 150 });
    await restarted.tick();
    assert.equal(reopened.getOrder(id)?.filledQuantity, 1);
    assert.equal(reopened.getOrder(id)?.extendedProtection?.remainingShares, 1);
    assert.match(reopened.getOrder(id)?.error ?? "", /final fill quantity is not yet verified/);
    const child = reopened.ordersSince(0).find((o) => o.brokerOrderId === "protective-child");
    assert.ok(child);
    assert.deepEqual([child.intent.side, child.intent.quantity, child.intent.limitPrice], ["sell", 1, 140]);
    await assert.rejects(restarted.cancelTriggeredBuy(child.id, confirmationC), { status: 409 });
    assert.equal(writes.length, 1, "does not cancel the protective child or re-send the parent cancel");
  });

  it("never repeats an ambiguous or crash-prepared cancel against a working parent after SQLite reopen", async () => {
    for (const outcome of ["ambiguous", "crash-prepared"] as const) {
      const path = join(mkdtempSync(join(tmpdir(), "equity-uncertain-cancel-")), "store.sqlite");
      const f = fixture(night, "auto", undefined, path);
      const id = await triggerWorkingBuy(f);
      let writes = 0;
      f.setCancelBuy(async (_order, _pin, _route, check) => {
        check();
        writes++;
        throw new Error("lost broker response after send");
      });
      if (outcome === "ambiguous") {
        const result = await f.gate.cancelTriggeredBuy(id, confirmationA);
        assert.equal(result.outcome, "unconfirmed");
        assert.equal(result.order.status, "submitted");
        assert.match(result.order.error ?? "", /unconfirmed.*do not retry/i);
      } else {
        const row = f.store.getOrder(id)!, entry = f.store.managedEquity!.get(id)!;
        const db = f.store.managedBuyCancels!;
        assert.equal(db.consume(id, confirmationA), true);
        const attempt = { orderId: id, confirmationId: confirmationA, brokerOrderId: parentBrokerId, accountPin: entry.accountPin,
          route: entry.route, ticket: entry.ticket, payloadDigest: entry.payloadDigest, confirmedAt: night, state: "prepared" as const };
        assert.equal(db.claim({ ...row, brokerOrderId: confirmationB }, entry, attempt), "changed");
        assert.equal(db.claim(row, entry, { ...attempt, accountPin: "wrong-account" }), "changed");
        assert.equal(db.active(id), undefined);
        assert.equal(db.claim(row, entry, attempt), "claimed");
      }
      const restarted = f.recreateGate();
      await restarted.recover();
      await restarted.tick();
      const repeat = await restarted.cancelTriggeredBuy(id, confirmationB);
      assert.equal(repeat.outcome, "already_requested");
      assert.match(repeat.order.error ?? "", /unconfirmed.*do not retry/i);
      assert.equal(writes, outcome === "ambiguous" ? 1 : 0);
    }
  });

  it("uses a new owner confirmation after a definite no-send, never after a stale ID or blocked controls", async () => {
    const f = fixture();
    const id = await triggerWorkingBuy(f);
    let preflights = 0, writes = 0;
    f.setCancelBuy(async (_order, _pin, _route, check) => {
      await Promise.resolve();
      if (++preflights === 1) f.store.patchSettings({ killSwitch: true });
      try { check(); } catch { return "not_sent"; }
      writes++;
      return "requested";
    });
    await assert.rejects(f.gate.cancelTriggeredBuy(id, confirmationA), { status: 409 });
    assert.equal(f.store.managedBuyCancels!.active(id), undefined);
    assert.match(f.store.getOrder(id)?.error ?? "", /review the original buy in Longbow/);
    f.store.patchSettings({ killSwitch: false });
    await assert.rejects(f.recreateGate().cancelTriggeredBuy(id, confirmationA.toUpperCase()), { status: 409 });
    assert.equal(preflights, 1);

    f.store.updateOrder(id, { brokerOrderId: parentBrokerId.replace(/1$/, "2") });
    await assert.rejects(f.gate.cancelTriggeredBuy(id, confirmationB), { status: 409 });
    f.store.updateOrder(id, { brokerOrderId: parentBrokerId });
    const locked = f.readOnlyGate();
    await assert.rejects(locked.cancelTriggeredBuy(id, confirmationC), { status: 409 });
    await assert.rejects(f.gate.cancelTriggeredBuy(id, confirmationB), { status: 409 });
    await assert.rejects(f.gate.cancelTriggeredBuy(id, confirmationC), { status: 409 });
    assert.equal(writes, 0);
    const fresh = await f.gate.cancelTriggeredBuy(id, "22222222-2222-4222-8222-22222222222d");
    assert.equal(fresh.outcome, "requested");
    assert.equal(writes, 1);
  });

  it("won’t pass an unrelated stop or an unconfirmed protection plan to cancellation", async () => {
    const f = fixture();
    const id = await triggerWorkingBuy(f);
    const parent = f.store.getOrder(id)!;
    const stop = f.store.addOrder({ createdAt: night, updatedAt: night, brokerOrderId: confirmationC, status: "submitted",
      intent: { ...sale(), orderType: "stop_limit", stopPrice: 140, timeInForce: "gtc" }, verdict: { approved: true, isExit: true, checks: [] } });
    let adapterCalls = 0;
    f.setCancelBuy(async () => { adapterCalls++; return "requested"; });
    f.store.updateOrder(id, { extendedProtection: { ...parent.extendedProtection!, state: "unconfirmed" } });
    await assert.rejects(f.gate.cancelTriggeredBuy(id, confirmationA), { status: 409 });
    await assert.rejects(f.gate.cancelTriggeredBuy(stop.id, confirmationB), { status: 409 });
    assert.equal(adapterCalls, 0);
    assert.deepEqual(f.store.getOrder(stop.id), stop);
  });

  it("refuses a cancellation whose confirmation expires or broker disconnects before the effect boundary", async () => {
    for (const scenario of ["expired", "disconnected"] as const) {
      const f = fixture();
      const id = await triggerWorkingBuy(f);
      let writes = 0;
      const verifying = Promise.withResolvers<void>(), verified = Promise.withResolvers<void>();
      f.setCancelBuy(async (_order, _pin, _route, check) => {
        verifying.resolve();
        await verified.promise;
        try { check(); } catch { return "not_sent"; }
        writes++;
        return "requested";
      });
      const attempt = f.gate.cancelTriggeredBuy(id, confirmationA);
      await Promise.race([verifying.promise, attempt.then(() => assert.fail("preflight did not start"))]);
      if (scenario === "expired") f.setNow(night + 60_001);
      else f.broker.statusState = "needs_auth";
      verified.resolve();
      await assert.rejects(attempt, { status: 409 });
      assert.equal(writes, 0);
      assert.equal(f.store.managedBuyCancels!.active(id), undefined);
      assert.equal(f.store.getOrder(id)?.status, "submitted");
    }
  });

  it("binds the exact stop trigger and floor to owner approval and durably claims before transport", async () => {
    const f = fixture(night, "approve");
    f.setPosition(0);
    const pending = await f.gate.submit(purchase());
    assert.equal(pending.status, "pending_approval", JSON.stringify(pending.verdict.checks.filter((c) => !c.ok)));
    assert.deepEqual(pending.extendedProtection, { state: "awaiting_fill", triggerPrice: 140, limitFloor: 140, remainingShares: 0 });
    assert.equal(f.calls.placement, 0);
    const modified = await f.gate.submit(purchase());
    f.store.updateOrder(modified.id, { extendedProtection: { ...modified.extendedProtection!, limitFloor: 139 } });
    assert.equal((await f.gate.approve(modified.id)).status, "expired");
    assert.equal(f.calls.placement, 0);
    f.beforeSend(() => {
      const claimed = f.store.getOrder(pending.id);
      const proof = f.store.managedEquity!.get(pending.id);
      assert.equal(claimed?.status, "triggering");
      assert.equal(proof?.cashUsd, 300);
      assert.equal(proof?.triggerPrice, 140);
      assert.equal(proof?.limitFloor, 140);
      assert.equal(proof?.refId, `ref-for-${pending.id}`);
    });
    const [first, repeat] = await Promise.allSettled([f.gate.approve(pending.id), f.gate.approve(pending.id)]);
    assert.equal(first.status, "fulfilled");
    if (first.status !== "fulfilled") return assert.fail("First owner approval did not execute");
    assert.equal(first.value.status, "submitted", first.value.error ?? "owner approval failed");
    assert.equal(repeat.status, "rejected");
    assert.equal(first.value.extendedProtection?.state, "awaiting_fill");
    assert.equal(f.calls.placement, 1);
  });

  it("binds protection terms to an explicit owner overnight buy, waits for the tap, and fails closed on settled cash", async () => {
    const ownerInstruction = "Buy two AAPL shares at $150.";
    const owner = fixture(night, "auto", [{ id: "owner-buy", at: night - 1000, text: ownerInstruction }]);
    owner.setPosition(0);
    const pending = await owner.gate.submit({ ...purchase(), ownerInstruction });
    assert.equal(pending.status, "pending_approval", JSON.stringify(pending.verdict.checks.filter((c) => !c.ok)));
    assert.equal(pending.ownerMessageId, "owner-buy");
    assert.deepEqual(pending.extendedProtection, { state: "awaiting_fill", triggerPrice: 140, limitFloor: 140, remainingShares: 0 });
    assert.match(pending.verdict.checks.find((c) => c.rule === "market_hours_24h_owner")?.detail ?? "", /waits for the owner's tap/);
    assert.equal(owner.calls.review, 0);
    assert.equal(owner.calls.placement, 0);
    const submitted = await owner.gate.approve(pending.id);
    assert.equal(submitted.status, "submitted", submitted.error ?? JSON.stringify(submitted.verdict.checks.filter((c) => !c.ok)));
    assert.equal(owner.calls.placement, 1);
    const cash = fixture();
    cash.setPosition(0);
    cash.setSettledCash(299);
    const rejected = await cash.gate.submit(purchase());
    assert.equal(rejected.status, "rejected_risk");
    assert.equal(rejected.verdict.checks.find((c) => c.rule === "notional_cap")?.ok, false);
    assert.equal(cash.calls.placement, 0);
  });

  it("reserves cash for another symbol's working broker buy instead of refusing every overnight entry", async () => {
    const drip = fixture(night, "approve");
    drip.setPosition(0);
    drip.setWorkingIds(["drip-unp"]);
    drip.setWorkingBuys([{ symbol: "UNP", quantity: 0.001837, price: 299.27 }]);
    const pending = await drip.gate.submit(purchase());
    assert.equal(pending.status, "pending_approval", JSON.stringify(pending.verdict.checks.filter((c) => !c.ok)));
    assert.equal(drip.calls.placement, 0);

    const overlap = fixture(night, "approve");
    overlap.setPosition(0);
    overlap.setWorkingIds(["working-aapl"]);
    overlap.setWorkingBuys([{ symbol: "AAPL", quantity: 1, price: 150 }]);
    const refused = await overlap.gate.submit(purchase());
    assert.equal(refused.status, "rejected_risk");
    assert.match(refused.verdict.checks[0]?.detail ?? "", /flat symbol/);
    assert.equal(overlap.calls.placement, 0);

    // The reservation must bind: settled cash exactly covers the $300 buy, so
    // reserving the $0.55 DRIP notional is what tips it into refusal.
    const tight = fixture(night, "approve");
    tight.setPosition(0);
    tight.setSettledCash(300);
    tight.setWorkingIds(["drip-unp"]);
    tight.setWorkingBuys([{ symbol: "UNP", quantity: 0.001837, price: 299.27 }]);
    const refusedCash = await tight.gate.submit(purchase());
    assert.equal(refusedCash.status, "rejected_risk");
    assert.equal(tight.calls.placement, 0);
  });

  it("counts a Sunday-night entry against Monday across midnight and the regular open", async () => {
    const f = fixture();
    f.setPosition(0);
    f.store.patchSettings({ risk: { maxEntriesPerDay: 1 } });
    const order = await f.gate.submit(purchase());
    assert.equal(order.status, "submitted", JSON.stringify(order.verdict.checks.filter((c) => !c.ok)));
    for (const time of ["2026-12-07T06:00:00Z", "2026-12-07T09:15:00Z", "2026-12-07T16:00:00Z"]) {
      const at = Date.parse(time);
      f.setNow(at);
      f.broker.quoteValue = { ...baseQuote(), at };
      assert.equal(f.store.getOrder(order.id)?.status, "submitted");
      const competitor = await f.gate.submit({ ...purchase(), symbol: "MSFT" });
      assert.equal(competitor.status, "rejected_risk", time);
      assert.equal(competitor.verdict.checks.find((c) => c.rule === "entries_per_day")?.ok, false, time);
    }
    assert.equal(f.calls.placement, 1);
    assert.equal(f.broker.placeCalls, 0);
  });

  it("does not erase an overnight loss halt when a lower mark starts the next ET date", async () => {
    const f = fixture();
    f.setPosition(0);
    f.store.patchSettings({ risk: { dailyLossHaltPct: 1 } });
    f.store.markEquity(night, "2026-12-06", 100_000);
    f.setEquity(98_000);
    const beforeMidnight = await f.gate.submit(purchase());
    assert.equal(beforeMidnight.verdict.checks.find((c) => c.rule === "daily_loss")?.ok, false);
    const afterMidnight = Date.parse("2026-12-07T05:20:00Z");
    f.setNow(afterMidnight);
    f.store.markEquity(afterMidnight, "2026-12-07", 98_000);
    const nextDay = await f.gate.submit(purchase());
    assert.equal(nextDay.verdict.checks.find((c) => c.rule === "daily_loss")?.ok, false);
    assert.equal(f.calls.placement, 0);
  });

  it("reconciles confirmed fills with kill, Off or the hard live lock engaged, without sending a protective sale", async () => {
    for (const control of ["kill", "off", "live-lock"] as const) {
      const f = fixture();
      f.setPosition(0);
      const parent = await f.gate.submit(purchase());
      assert.equal(parent.status, "submitted", control);
      f.setState("broker-24h-1", { status: "filled", filledQuantity: 2, averageFillPrice: 150 });
      f.setPosition(2);
      f.setPrice(130);
      if (control === "kill") f.store.patchSettings({ killSwitch: true });
      if (control === "off") f.store.patchSettings({ mode: "off" });
      const running = control === "live-lock" ? f.readOnlyGate() : f.gate;
      await running.tick();
      const observed = f.store.getOrder(parent.id)!;
      assert.equal(observed.status, "filled", control);
      assert.equal(observed.extendedProtection?.remainingShares, 2, control);
      assert.equal(observed.extendedProtection?.state, "unconfirmed", control);
      assert.match(observed.error ?? "", /paused by trading controls/);
      assert.equal(f.calls.placement, 1, control);
    }
  });

  it("persists a single paused-protection update for denied child risk, then latches the first safe send across restart", async () => {
    const f = fixture();
    f.setPosition(0);
    f.setPlacement(async (order) => order.intent.side === "buy" ? "filled-parent" : "first-protective-sale");
    const parent = await f.gate.submit(purchase());
    assert.equal(parent.status, "submitted");
    f.setState("filled-parent", { status: "filled", filledQuantity: 2, averageFillPrice: 150 });
    f.setPosition(2);
    f.setPrice(135);
    f.store.patchSettings({ risk: { maxDayTrades5d: 0 } });

    await f.gate.tick();
    const paused = f.store.getOrder(parent.id)!;
    assert.equal(paused.extendedProtection?.state, "triggered");
    assert.equal(paused.extendedProtection?.remainingShares, 2);
    assert.match(paused.error ?? "", /paused by risk controls.*day_trades.*shares may be unprotected/i);
    const pausedEvents = () => f.events.filter((e) => e.type === "order" && e.order.id === parent.id && e.order.error === paused.error);
    assert.equal(pausedEvents().length, 1);
    const restarted = f.recreateGate();
    await restarted.recover();
    await restarted.recover();
    assert.equal(pausedEvents().length, 2, "startup replays the persisted warning once");
    f.setPrice(140.10); // Bid recovered above 140, but the breach remains latched.
    await restarted.tick();
    assert.equal(pausedEvents().length, 2, "the next denied risk evaluation does not republish the warning");
    assert.deepEqual(f.store.getOrder(parent.id), paused);
    assert.equal(f.store.ordersSince(0).length, 1);
    assert.equal(f.calls.review, 1);
    assert.equal(f.calls.placement, 1);

    f.store.patchSettings({ risk: { maxDayTrades5d: 3 } });
    await Promise.all([restarted.tick(), restarted.tick()]);
    assert.equal(f.store.getOrder(parent.id)?.error, undefined);
    assert.deepEqual(f.store.ordersSince(0).filter((o) => o.intent.side === "sell").map((o) =>
      [o.brokerOrderId, o.intent.quantity, o.intent.limitPrice]), [["first-protective-sale", 2, 140]]);
    assert.equal(f.store.getOrder(parent.id)?.extendedProtection?.triggerPrice, 140);
    assert.equal(f.calls.placement, 2);
  });

  it("warns on the triggered parent when the final protective sale recheck refuses to send", async () => {
    const f = fixture();
    f.setPosition(0);
    const parent = await f.gate.submit(purchase());
    assert.equal(parent.status, "submitted");
    f.setState("broker-24h-1", { status: "filled", filledQuantity: 2, averageFillPrice: 150 });
    f.setPosition(2);
    f.setPrice(135);
    f.afterReview(() => f.store.patchSettings({ risk: { maxDayTrades5d: 0 } }));

    await f.gate.tick();
    assert.equal(f.calls.review, 2);
    assert.equal(f.calls.placement, 1);
    const child = f.store.ordersSince(0).find((order) => order.intent.side === "sell");
    assert.equal(child?.status, "rejected_risk");
    assert.equal(f.store.managedEquity!.get(child.id), undefined, "nothing was sent or claimed");
    const blocked = f.store.getOrder(parent.id);
    assert.equal(blocked?.extendedProtection?.state, "triggered");
    assert.match(blocked?.error ?? "", /paused by risk controls.*day_trades.*shares may be unprotected/i);
  });

  it("alerts on failed parent or child reconciliation and only recovers after fresh protection facts", async () => {
    for (const failChild of [false, true]) {
      const f = fixture();
      f.setPosition(0);
      f.setPlacement(async (order) => order.intent.side === "buy" ? "parent-order" : "protective-order");
      const parent = await f.gate.submit(purchase());
      f.setState("parent-order", failChild ? { status: "filled", filledQuantity: 2, averageFillPrice: 150 }
        : { status: "partially_filled", filledQuantity: 1, averageFillPrice: 150 });
      f.setPosition(failChild ? 2 : 1);
      if (failChild) f.setPrice(135);
      await f.gate.tick();
      assert.equal(f.calls.placement, failChild ? 2 : 1);
      const expectedState = failChild ? "triggered" : "monitoring";
      assert.equal(f.store.getOrder(parent.id)?.extendedProtection?.state, expectedState);
      const failingId = failChild ? "protective-order" : "parent-order";
      f.setStateUnreadable(failingId, true);
      await f.gate.tick();
      const warned = f.store.getOrder(parent.id)!;
      assert.match(warned.error ?? "", /verified order state unavailable/);
      assert.equal(warned.extendedProtection?.state, expectedState);
      await f.gate.tick();
      assert.deepEqual(f.store.getOrder(parent.id), warned);
      assert.equal(f.events.filter((e) => e.type === "order" && e.order.id === parent.id && e.order.error === warned.error).length, 1);
      f.setStateUnreadable(failingId, false);
      f.setQuoteTime(() => night - 61_000);
      await f.gate.tick();
      assert.equal(f.store.getOrder(parent.id)?.error, warned.error);
      f.setQuoteTime(() => night - 1_000);
      await f.gate.tick();
      assert.equal(f.store.getOrder(parent.id)?.error, undefined);
      assert.equal(f.calls.placement, failChild ? 2 : 1);
    }
  });

  it("warns on a failed protective review or definitely unsent refusal, then allows only the first fresh send", async () => {
    for (const failure of ["review", "send"] as const) {
      const f = fixture();
      f.setPosition(0);
      f.setPlacement(async (order) => order.intent.side === "buy" ? "parent-order" : "protective-order");
      const parent = await f.gate.submit(purchase());
      f.setState("parent-order", { status: "filled", filledQuantity: 2, averageFillPrice: 150 });
      f.setPosition(2);
      f.setPrice(135);
      if (failure === "review") f.afterReview(() => { throw new Error("review unavailable"); });
      else f.beforeSend(() => f.store.patchSettings({ risk: { maxDayTrades5d: 0 } }));
      await f.gate.tick();
      assert.equal(f.calls.placement, 1);
      const child = f.store.ordersSince(0).find((o) => o.intent.side === "sell");
      assert.equal(child?.status, "rejected_risk");
      if (failure === "send") {
        assert.match(child.error ?? "", /no request sent/i);
        assert.equal(f.store.managedEquity!.get(child.id)?.parentId, parent.id);
        f.beforeSend(() => {});
        f.store.patchSettings({ risk: { maxDayTrades5d: 3 } });
      } else {
        assert.equal(f.store.managedEquity!.get(child.id), undefined);
        f.afterReview(() => {});
      }
      assert.equal(f.store.getOrder(parent.id)?.extendedProtection?.state, "triggered");
      assert.match(f.store.getOrder(parent.id)?.error ?? "", /protective sale could not be reviewed or sent/);
      await Promise.all([f.gate.tick(), f.gate.tick()]);
      assert.equal(f.calls.placement, 2);
      assert.equal(f.store.getOrder(parent.id)?.error, undefined);
      assert.deepEqual(f.calls.tickets.at(-1)?.intent.limitPrice, 140);
      assert.equal(f.store.getOrder(parent.id)?.extendedProtection?.triggerPrice, 140);
    }
  });

  it("recovers an unacknowledged durable claim without a retry and only adopts explicit broker evidence", async () => {
    const dir = mkdtempSync(join(tmpdir(), "equity-claim-"));
    const f = fixture(night, "approve", undefined, join(dir, "store.sqlite"));
    f.setPosition(0);
    const pending = await f.gate.submit(purchase());
    assert.equal(pending.status, "pending_approval");
    const claimed = f.store.managedEquity!.claim(pending, {
      orderId: pending.id, accountPin: "account-a", refId: "some-original-unique-ref", payloadDigest: "reviewed-wire",
      ticket: { symbol: "AAPL", side: "buy", quantity: 2, limitPrice: 150, orderType: "limit", timeInForce: "day" },
      route: "all_day_hours", phaseOpenedAt: Date.parse("2026-12-07T01:00:00Z"), claimedAt: night,
      cashUsd: 300, triggerPrice: 140, limitFloor: 140,
    });
    assert.equal(claimed.error, undefined);
    const restarted = f.recreateGate();
    await restarted.recover();
    await restarted.recover();
    const recovered = f.store.getOrder(pending.id);
    assert.equal(recovered?.status, "triggering");
    assert.equal(recovered?.error, BUY_UNCONFIRMED);
    assert.equal(recovered?.extendedProtection?.state, "unconfirmed");
    assert.equal(recovered?.brokerOrderId, undefined);
    assert.equal(f.calls.placement, 0);
    f.store.patchSettings({ mode: "auto" });
    f.setSettledCash(350);
    const other = await restarted.submit({ ...purchase(), symbol: "MSFT" });
    assert.equal(other.status, "rejected_risk");
    assert.equal(other.verdict.checks.find((c) => c.rule === "notional_cap")?.ok, false);
    f.setAccount("different");
    await assert.rejects(restarted.reconcileEquity!(pending.id, "11111111-1111-4111-8111-111111111111"), /different account/);
    assert.equal(f.store.getOrder(pending.id)?.brokerOrderId, undefined);
    f.setAccount("account-a");
    const verifiedId = "11111111-1111-4111-8111-111111111111";
    f.setState(verifiedId, { status: "partially_filled", filledQuantity: 1, averageFillPrice: 150 });
    const adopted = await restarted.reconcileEquity!(pending.id, verifiedId);
    assert.equal(adopted.brokerOrderId, verifiedId);
    assert.equal(adopted.extendedProtection?.remainingShares, 1);
    assert.equal(adopted.extendedProtection?.state, "monitoring");
    assert.equal(adopted.error, undefined);
    assert.equal(f.calls.placement, 0);
  });

  it("stops a managed buy at the effect boundary on a kill, mode or pinned-account change", async () => {
    for (const setting of ["kill", "approval-mode", "account"] as const) {
      const f = fixture();
      f.setPosition(0);
      if (setting === "kill") f.beforeSend(() => f.store.patchSettings({ killSwitch: true }));
      else if (setting === "approval-mode") f.beforeSend(() => f.store.patchSettings({ mode: "approve" }));
      else f.afterReview(() => f.setAccount("different"));
      const order = await f.gate.submit(purchase());
      assert.equal(order.status, "rejected_risk", setting);
      assert.equal(f.calls.review, 1, setting);
      assert.equal(f.calls.placement, 0, setting);
    }
  });

  it("durably latches a gap, protects confirmed partials without lowering the floor, and retains the working parent obligation", async () => {
    const f = fixture();
    f.setPosition(0);
    f.setPlacement(async (order) => order.intent.side === "buy" ? "parent-book" : `protect-${f.calls.placement}`);
    const parent = await f.gate.submit(purchase());
    assert.equal(parent.status, "submitted");
    f.setState("parent-book", { status: "partially_filled", filledQuantity: 1, averageFillPrice: 150 });
    f.setWorkingIds(["parent-book"]);
    f.setPosition(1);
    await f.gate.tick();
    assert.equal(f.store.getOrder(parent.id)?.extendedProtection?.state, "monitoring");
    f.setPrice(135); // Bid has gapped below the stop: no price lowering.
    f.setQuoteTime(() => night - 61_000);
    await f.gate.tick();
    assert.equal(f.calls.placement, 1);
    f.setQuoteTime(() => night - 1_000);
    f.setSpread(-0.5);
    await f.gate.tick();
    assert.equal(f.calls.placement, 1);
    f.setSpread(0.10);
    const nativeStop = f.store.addOrder({
      createdAt: night, updatedAt: night,
      intent: { ...sale(), quantity: 1, orderType: "stop_limit", stopPrice: 138, limitPrice: 137, timeInForce: "gtc" },
      status: "submitted", brokerOrderId: "native-stop", verdict: { approved: true, isExit: true, checks: [] },
    });
    const cancellations: string[] = [];
    Object.assign(f.broker, {
      quotes: async () => [],
      cancelOrder: async (id: string) => { cancellations.push(id); },
      orderState: async (id: string) => {
        assert.equal(id, "native-stop", "managed orders use only pinned reconciliation");
        return { status: "submitted" as const };
      },
      executeStop: async () => assert.fail("not a harness-held stop"),
    });
    f.setWorkingIds(["parent-book", "native-stop"]);
    await f.gate.tick();
    assert.equal(f.calls.placement, 1);
    assert.equal(f.store.getOrder(parent.id)?.extendedProtection?.state, "triggered");
    assert.deepEqual(f.store.getOrder(nativeStop.id), nativeStop);
    assert.deepEqual(cancellations, []);
    f.store.updateOrder(nativeStop.id, { status: "cancelled" }); // Owner cancellation, not part of protection.
    f.setWorkingIds(["parent-book"]);
    f.setChangedIds(["parent-book", "manual-round-trip-with-unchanged-balance"]);
    await f.gate.tick();
    assert.equal(f.calls.placement, 1);
    f.setChangedIds(["parent-book"]);
    await Promise.all([f.gate.tick(), f.gate.tick()]);
    assert.equal(f.calls.placement, 2);
    assert.deepEqual(f.calls.tickets.slice(-1).map(({ intent, marketHours }) => [intent.quantity, intent.limitPrice, marketHours]), [[1, 140, "all_day_hours"]]);
    assert.equal(f.store.getOrder(parent.id)?.extendedProtection?.state, "triggered");
    assert.equal(f.store.getOrder(parent.id)?.extendedProtection?.remainingShares, 1);
    assert.match(f.store.getOrder(parent.id)?.error ?? "", /buy remainder may still fill/i);
    f.setState("protect-2", { status: "filled", filledQuantity: 1, averageFillPrice: 140 });
    f.setPosition(0);
    const restarted = f.recreateGate();
    await restarted.tick();
    assert.equal(f.store.getOrder(parent.id)?.extendedProtection?.state, "triggered");
    assert.equal(f.store.getOrder(parent.id)?.status, "partially_filled");
    assert.equal(f.store.getOrder(parent.id)?.extendedProtection?.remainingShares, 0);
    assert.match(f.store.getOrder(parent.id)?.error ?? "", /buy remainder may still fill/i);
    assert.equal((await restarted.submit(purchase())).status, "rejected_risk");

    // A database written by the prior version can lose the visible latch
    // after a child sells the first fill while the parent is still working.
    const soldFirstFill = f.store.getOrder(parent.id)!;
    f.store.updateOrder(parent.id, { extendedProtection: { ...soldFirstFill.extendedProtection!, state: "awaiting_fill" }, error: undefined });
    const upgraded = f.recreateGate();
    await upgraded.recover();
    assert.equal(f.store.getOrder(parent.id)?.extendedProtection?.state, "triggered");
    assert.match(f.store.getOrder(parent.id)?.error ?? "", /buy remainder may still fill/i);
    assert.equal(f.calls.placement, 2, "latch recovery makes no placement");

    const regular = Date.parse("2026-12-07T16:00:00Z");
    f.setNow(regular);
    f.setWorkingIds([]);
    f.setQuoteTime(() => regular - 1_000);
    f.setState("parent-book", { status: "cancelled", filledQuantity: 2, averageFillPrice: 150 });
    f.setPosition(1);
    await upgraded.tick();
    assert.equal(f.store.getOrder(parent.id)?.extendedProtection?.remainingShares, 1);
    assert.equal(f.store.getOrder(parent.id)?.extendedProtection?.state, "triggered");
    assert.deepEqual(f.calls.tickets.slice(-1).map(({ intent, marketHours }) => [intent.quantity, intent.limitPrice, marketHours]), [[1, 140, "regular_hours"]]);
    assert.equal(f.calls.placement, 3);
    assert.deepEqual(cancellations, []);
  });

  it("persists a zero-fill breach in SQLite without a cancel and protects late fills after restart and price recovery", async () => {
    const db = join(mkdtempSync(join(tmpdir(), "equity-remainder-")), "store.sqlite");
    const f = fixture(night, "auto", undefined, db);
    f.setPosition(0);
    f.setPlacement(async (order) => order.intent.side === "buy" ? "open-buy" : `protect-${f.calls.placement}`);
    const cancellations: string[] = [], unpinnedReads: string[] = [];
    Object.assign(f.broker, {
      quotes: async () => [],
      cancelOrder: async (id: string) => { cancellations.push(id); },
      orderState: async (id: string) => {
        unpinnedReads.push(id);
        return { status: "filled", filledQuantity: 2, averageFillPrice: 150 };
      },
      executeStop: async () => assert.fail("no stop was created"),
    });
    const parent = await f.gate.submit(purchase());
    f.setWorkingIds(["open-buy"]);
    f.setPrice(135);
    await f.gate.tick();
    const warning = f.store.getOrder(parent.id);
    assert.equal(warning?.status, "submitted");
    assert.equal(warning?.filledQuantity, 0);
    assert.equal(warning?.extendedProtection?.remainingShares, 0);
    assert.equal(warning?.extendedProtection?.state, "triggered");
    assert.match(warning?.error ?? "", /buy remainder may still fill.*does not cancel it automatically/i);
    assert.equal(f.calls.placement, 1);

    const restarted = f.recreateGate();
    const warningEvents = () => f.events.filter((event) => event.type === "order" && event.order.id === parent.id && event.order.error === warning?.error);
    const beforeRecovery = warningEvents().length;
    await restarted.recover();
    await restarted.recover();
    assert.equal(warningEvents().length, beforeRecovery + 1);
    f.setPrice(140.10); // Above the trigger, but the floor still passes slippage checks.
    f.setAccount("account-b");
    f.setPosition(2);
    f.setState("open-buy", { status: "filled", filledQuantity: 2, averageFillPrice: 150 });
    await restarted.tick();
    assert.equal(f.store.getOrder(parent.id)?.filledQuantity, 0, "wrong-account state cannot create a fill");
    assert.match(f.store.getOrder(parent.id)?.error ?? "", /verified order state unavailable.*buy remainder may still fill/i);
    assert.equal(f.calls.placement, 1);

    f.setAccount("account-a");
    f.setState("open-buy", { status: "partially_filled", filledQuantity: 1, averageFillPrice: 150 });
    f.setPosition(1);
    await Promise.all([restarted.tick(), restarted.tick()]);
    const first = f.store.ordersSince(0).find((order) => order.brokerOrderId === "protect-2");
    assert.ok(first, f.store.getOrder(parent.id)?.error ?? "first protective sale not found");
    assert.deepEqual([first.intent.side, first.intent.quantity, first.intent.limitPrice], ["sell", 1, 140]);
    assert.match(f.store.getOrder(parent.id)?.error ?? "", /buy remainder may still fill/i);
    // Even absent the display verdict, the claimed child cannot take the
    // legacy (unpinned) cancellation or order-state path.
    f.store.updateOrder(first.id, { verdict: { approved: true, isExit: true, checks: [] } });
    await assert.rejects(restarted.cancel(parent.id), /Cancel.*in Robinhood/);
    await assert.rejects(restarted.cancel(first.id), /Cancel.*in Robinhood/);

    f.setWorkingIds(["protect-2"]);
    f.setState("open-buy", { status: "filled", filledQuantity: 2, averageFillPrice: 150 });
    f.setPosition(2);
    await restarted.tick();
    assert.equal(f.store.getOrder(parent.id)?.status, "filled");
    assert.equal(f.store.getOrder(parent.id)?.error, undefined);
    assert.equal(f.calls.placement, 2, "no overlapping sale while first child can still fill");

    f.setState("protect-2", { status: "filled", filledQuantity: 1, averageFillPrice: 140 });
    f.setWorkingIds([]);
    f.setPosition(1);
    await restarted.tick();
    const second = f.store.ordersSince(0).find((order) => order.brokerOrderId === "protect-3");
    assert.ok(second, f.store.getOrder(parent.id)?.error ?? "second protective sale not found");
    assert.deepEqual([second.intent.side, second.intent.quantity, second.intent.limitPrice], ["sell", 1, 140]);
    f.setState("protect-3", { status: "filled", filledQuantity: 1, averageFillPrice: 140 });
    f.setPosition(0);
    await restarted.tick();
    assert.equal(f.store.getOrder(parent.id)?.extendedProtection?.state, "complete");
    assert.equal(f.calls.placement, 3);
    assert.deepEqual(cancellations, []);
    assert.deepEqual(unpinnedReads, []);
  });

  it("keeps a cancelled buy reserved until a later same-account read and reopens obligations on a racing fill", async () => {
    const f = fixture();
    f.setPosition(0);
    f.setPlacement(async (order) => order.intent.side === "buy" ? "broker-24h-1" : "late-fill-protection");
    const parent = await f.gate.submit(purchase());
    assert.equal(parent.status, "submitted");
    f.setPrice(135);
    f.setWorkingIds(["broker-24h-1"]);
    await f.gate.tick();
    assert.equal(f.store.getOrder(parent.id)?.extendedProtection?.state, "triggered");
    f.setWorkingIds([]);
    f.setState("broker-24h-1", { status: "cancelled", filledQuantity: 0, averageFillPrice: undefined });
    await f.gate.tick();
    assert.equal(f.store.getOrder(parent.id)?.extendedProtection?.state, "triggered");
    assert.match(f.store.getOrder(parent.id)?.error ?? "", /final fill quantity is not yet verified/i);
    assert.equal((await f.gate.submit(purchase())).status, "rejected_risk");
    const next = night + 6 * 60_000;
    f.setNow(next);
    // A missing read or a working regression after a terminal observation
    // cannot disarm the trigger or confirm that the cancellation settled.
    f.setStateUnreadable("broker-24h-1", true);
    const restarted = f.recreateGate();
    await restarted.tick();
    f.setStateUnreadable("broker-24h-1", false);
    f.setState("broker-24h-1", { status: "submitted", filledQuantity: 0 });
    await restarted.tick();
    assert.equal(f.store.getOrder(parent.id)?.status, "cancelled");
    assert.match(f.store.getOrder(parent.id)?.error ?? "", /final fill quantity is not yet verified/i);
    assert.equal(f.store.managedEquity!.get(parent.id)?.terminalVerifiedAt, undefined);
    assert.equal((await restarted.submit(purchase())).status, "rejected_risk");
    f.setState("broker-24h-1", { status: "cancelled", filledQuantity: 1, averageFillPrice: 150 });
    f.setPosition(1);
    f.setPrice(140.10);
    await restarted.tick();
    assert.equal(f.store.getOrder(parent.id)?.extendedProtection?.remainingShares, 1);
    assert.equal(f.store.getOrder(parent.id)?.extendedProtection?.state, "triggered");
    assert.match(f.store.getOrder(parent.id)?.error ?? "", /final fill quantity is not yet verified/i);
    assert.equal(f.store.managedEquity!.get(parent.id)?.terminalVerifiedAt, undefined);
    assert.equal(f.calls.placement, 2);
    assert.deepEqual(f.calls.tickets.at(-1)?.intent, { ...purchase(), side: "sell", limitPrice: 140, quantity: 1 });

    f.setNow(next + 5 * 60_000);
    f.setState("late-fill-protection", { status: "filled", filledQuantity: 1, averageFillPrice: 140 });
    f.setPosition(0);
    await restarted.tick();
    assert.equal(f.store.managedEquity!.get(parent.id)?.terminalVerifiedAt, next + 5 * 60_000);
    assert.equal(f.store.getOrder(parent.id)?.extendedProtection?.state, "complete");
    assert.equal(f.store.getOrder(parent.id)?.error, undefined);
  });

  it("quarantines a latched working buy when its ID is missing or trading controls prohibit protection", async () => {
    for (const barrier of ["missing-id", "kill", "off", "live-lock"] as const) {
      const f = fixture();
      f.setPosition(0);
      const cancellations: string[] = [];
      const installLegacyBroker = (broker: FakeBroker) => Object.assign(broker, {
        quotes: async () => [],
        cancelOrder: async (id: string) => { cancellations.push(id); },
        orderState: async () => ({ status: "filled", filledQuantity: 2, averageFillPrice: 150 }),
        executeStop: async () => assert.fail("no stop was created"),
      });
      installLegacyBroker(f.broker);
      const parent = await f.gate.submit(purchase());
      f.setWorkingIds(["broker-24h-1"]);
      f.setPrice(135);
      await f.gate.tick();
      assert.equal(f.store.getOrder(parent.id)?.extendedProtection?.state, "triggered", barrier);

      if (barrier === "missing-id") f.store.updateOrder(parent.id, { brokerOrderId: undefined });
      if (barrier === "kill") f.store.patchSettings({ killSwitch: true });
      if (barrier === "off") f.store.patchSettings({ mode: "off" });
      const gate = barrier === "live-lock" ? f.readOnlyGate(installLegacyBroker) : f.recreateGate();
      f.setPosition(1);
      f.setState("broker-24h-1", { status: "partially_filled", filledQuantity: 1, averageFillPrice: 150 });
      await Promise.all([gate.tick(), gate.tick()]);
      const after = f.store.getOrder(parent.id);
      assert.equal(after?.status, barrier === "missing-id" ? "submitted" : "partially_filled", barrier);
      assert.equal(after?.extendedProtection?.remainingShares, barrier === "missing-id" ? 0 : 1, barrier);
      assert.equal(after?.extendedProtection?.state, "triggered", barrier);
      assert.match(after?.error ?? "", barrier === "missing-id" ? /verified order state unavailable.*buy remainder may still fill/i
        : /paused by trading controls.*buy remainder may still fill/i, barrier);
      await assert.rejects(gate.cancel(parent.id), /Cancel.*in Robinhood/);
      assert.equal(f.calls.placement, 1, barrier);
      assert.deepEqual(cancellations, [], barrier);
    }
  });

  it("quarantines lost buy and protective sell responses across restart", async () => {
    const buy = fixture();
    buy.setPosition(0);
    buy.setPlacement(async () => { throw new Error("lost buy response after request"); });
    const unknown = await buy.gate.submit(purchase());
    assert.equal(unknown.error, BUY_UNCONFIRMED);
    await buy.recreateGate().tick();
    assert.equal((await buy.gate.submit(purchase())).status, "rejected_risk");
    assert.equal(buy.calls.placement, 1);

    const sell = fixture();
    sell.setPosition(0);
    sell.setPlacement(async (order) => {
      if (order.intent.side === "sell") throw new Error("lost sell response after request");
      return "parent-book";
    });
    const parent = await sell.gate.submit(purchase());
    sell.setState("parent-book", { status: "filled", filledQuantity: 2, averageFillPrice: 150 });
    sell.setPosition(2);
    sell.setPrice(139);
    await sell.gate.tick();
    const child = sell.store.ordersSince(night).find((o) => o.intent.side === "sell");
    assert.equal(child?.error, SELL_UNCONFIRMED);
    assert.equal(sell.store.getOrder(parent.id)?.extendedProtection?.remainingShares, 2);
    assert.equal(sell.store.getOrder(parent.id)?.extendedProtection?.state, "unconfirmed");
    await sell.recreateGate().tick();
    assert.equal(sell.calls.placement, 2);
  });

  it("refuses buys on an occupied symbol, fractions, stop orders and unverified holiday hours before review", async () => {
    const f = fixture();
    for (const intent of [baseIntent(), { ...sale(), quantity: 1.5 }, { ...sale(), orderType: "stop_limit" as const, stopPrice: 145 }]) {
      assert.equal((await f.gate.submit(intent)).status, "rejected_risk");
    }
    for (const iso of ["2026-12-06T02:00:00Z", "2026-12-24T22:00:00Z", "2026-12-25T13:00:00Z", "2028-01-03T13:00:00Z"]) {
      f.setNow(Date.parse(iso));
      assert.equal((await f.gate.submit(sale())).status, "rejected_risk");
    }
    assert.equal(f.calls.review, 0);
    assert.equal(f.calls.placement, 0);
  });
});

const optionIntent = (): OrderIntent => ({
  ...baseIntent(), quantity: 1, limitPrice: 1.75,
  longOption: {
    instrumentId: "10000000-0000-0000-0000-000000000001", symbol: "AAPL", expiration: "2026-12-18",
    strikeCents: 15_000, contractType: "put", side: "buy-to-open", contracts: 1, limitCents: 175,
  },
});
const optionFacts: NonNullable<Parameters<typeof createOrderGate>[0]["options"]>["facts"] = async (ticket) => ({
  accountPin: "option-mcp-fixture",
  quote: { instrumentId: ticket.instrumentId, bidCents: 174, askCents: 175, bidSize: 2, askSize: 2, at: NOW - 1000 },
  equityCents: 2_000_000, settledUnreservedCashCents: 500_000, sellableContracts: 0,
  expirySession: ticket.expiration, sessionsUntilExpiry: 20, feeReservePerContractCents: 10,
  entriesUsed: 0, entryHalted: false, exerciseRiskControlled: true,
});

describe("long options in the shared order gate", () => {
  it("never diverts a contract to the stock path and measures full premium risk in cash", async () => {
    const absent = setup();
    assert.equal((await absent.gate.submit(optionIntent())).status, "rejected_risk");
    assert.equal(absent.broker.quoteCalls, 0);
    const optionBroker = { facts: async (...args: Parameters<typeof optionFacts>) => ({
      ...await optionFacts(...args), settledUnreservedCashCents: 17_500,
    }), review: async () => assert.fail("no review on an over-budget order"), reconcile: async () => undefined, cancel: async () => {} };
    const f = setup({ optionBroker });
    const order = await f.gate.submit(optionIntent());
    assert.equal(order.status, "rejected_risk");
    assert.equal(order.verdict.checks.find((c) => c.rule === "options_premium_at_risk")?.ok, false);
    assert.equal(order.verdict.maxQuantity, 0);
    assert.equal(f.broker.placeCalls, 0);
  });

  it("an owner-quoted premium budget governs a directed XSP order above the per-trade risk cap", async () => {
    const xspIntent = (): OrderIntent => {
      const base = optionIntent();
      return { ...base, symbol: "XSP", longOption: { ...base.longOption!, symbol: "XSP" } };
    };
    const broker = {
      xspOpenOnly: true,
      facts: async (...args: Parameters<typeof optionFacts>) => ({
        ...await optionFacts(...args),
        equityCents: 200_000, settledUnreservedCashCents: 100_000,
      }),
      review: async () => assert.fail("owner-directed ticket waits for the tap"),
      reconcile: async () => undefined, cancel: async () => {},
    };
    const directed = setup({ mode: "auto", optionBroker: broker, ownerMessages: [{ id: "owner-opts", at: NOW - 1000, text: "$200 in options" }] });
    // No spread patch: the fixture spread (~57 bps) exceeds the default 20 bps cap, as real XSP quotes do.
    const order = await directed.gate.submit({ ...xspIntent(), ownerInstruction: "$200 in options" });
    assert.equal(order.status, "pending_approval", JSON.stringify(order.verdict));
    assert.equal(order.verdict.checks.find((c) => c.rule === "options_premium_at_risk")?.ok, true);
    assert.deepEqual(order.verdict.checks.find((c) => c.rule === "options_owner_budget"),
      { rule: "options_owner_budget", ok: true, detail: "The all-in premium plus fees must fit the budget the owner quoted in their instruction." });
    assert.match(order.verdict.checks.find((c) => c.rule === "options_ev_after_costs")?.detail ?? "", /owner order: waived/);
    assert.match(order.verdict.checks.find((c) => c.rule === "options_entry_spread")?.detail ?? "", /owner order: waived/);
    assert.equal(order.verdict.checks.find((c) => c.rule === "options_entry_spread")?.ok, true);
    assert.equal(directed.broker.placeCalls, 0);

    // Composite message: the options amount nearest the keyword wins, not the
    // first dollar figure in the text (live Dec 9 failure: "$45 trade ... then
    // $200 in options" was read as a $45 budget).
    for (const [id, text, quote] of [
      ["owner-opts-3", "do a $45 trade into an AI-adjacent stock now, then $200 in options tomorrow", "$200 in options"],
      ["owner-opts-4", "options budget: 200 dollars; also $45 into a stock", "options budget: 200 dollars"],
    ] as const) {
      const composite = setup({ mode: "auto", optionBroker: broker, ownerMessages: [{ id, at: NOW - 1000, text }] });
      const compositeOrder = await composite.gate.submit({ ...xspIntent(), ownerInstruction: quote });
      assert.equal(compositeOrder.status, "pending_approval", JSON.stringify(compositeOrder.verdict));
      assert.equal(composite.broker.placeCalls, 0);
    }

    const noAmount = setup({ mode: "auto", optionBroker: broker, ownerMessages: [{ id: "owner-opts-2", at: NOW - 1000, text: "get options now today please" }] });
    noAmount.store.settings.risk.maxSpreadBps = 100;
    const refused = await noAmount.gate.submit({ ...xspIntent(), ownerInstruction: "get options now today please" });
    assert.equal(refused.status, "rejected_risk");
    assert.equal(refused.verdict.checks.find((c) => c.rule === "options_premium_at_risk")?.ok, false);
    assert.equal(refused.verdict.checks.some((c) => c.rule === "options_owner_budget"), false);

    const discretionary = setup({ mode: "auto", optionBroker: broker });
    discretionary.store.settings.risk.maxSpreadBps = 100;
    const ownOrder = await discretionary.gate.submit(xspIntent());
    assert.equal(ownOrder.status, "rejected_risk");
    assert.equal(ownOrder.verdict.checks.find((c) => c.rule === "options_premium_at_risk")?.ok, false);
  });

  it("an owner ticket survives ask drift within 20 cents at approval but not beyond it", async () => {
    // Live Dec 11 failure: tickets submitted marketable at the ask were
    // rejected at the approval recheck when the ask ticked a few cents lower
    // during the wait for the tap.
    let askCents = 175;
    const placed: string[] = [];
    const brokerFor = (xspOpenOnly: boolean, cash: { equityCents: number; settledUnreservedCashCents: number }, injectBudget = false) => ({
      ...(xspOpenOnly ? { xspOpenOnly: true } : {}),
      facts: async (...args: Parameters<typeof optionFacts>) => {
        const base = await optionFacts(...args);
        return {
          ...base, ...cash, quote: { ...base.quote, bidCents: askCents - 1, askCents },
          ...(injectBudget ? { ownerPremiumBudgetCents: 200_000 } : {}),
        };
      },
      review: async () => ({
        noAlerts: true, approvalRequired: false,
        place: async (id: string) => { placed.push(id); return { brokerOrderId: "broker-xsp" }; },
      }),
      reconcile: async () => undefined, cancel: async () => {},
    });
    const xspIntent = (): OrderIntent => {
      const base = optionIntent();
      return { ...base, symbol: "XSP", longOption: { ...base.longOption!, symbol: "XSP" } };
    };
    const directed = setup({
      mode: "auto",
      optionBroker: brokerFor(true, { equityCents: 200_000, settledUnreservedCashCents: 100_000 }),
      ownerMessages: [{ id: "owner-opts", at: NOW - 1000, text: "$200 in options" }],
    });
    const ticket = await directed.gate.submit({ ...xspIntent(), ownerInstruction: "$200 in options" });
    assert.equal(ticket.status, "pending_approval", JSON.stringify(ticket.verdict));

    askCents = 160; // Limit 175 now exceeds the verified ask by 15 cents.
    const approved = await directed.gate.approve(ticket.id);
    assert.equal(approved.status, "submitted", JSON.stringify(approved.verdict));
    assert.equal(approved.verdict.checks.find((c) => c.rule === "options_entry_limit")?.ok, true);
    assert.match(approved.verdict.checks.find((c) => c.rule === "options_entry_limit")?.detail ?? "", /Owner order/);
    assert.deepEqual(placed, [ticket.id]);

    askCents = 175;
    const ticket2 = await directed.gate.submit({ ...xspIntent(), ownerInstruction: "$200 in options" });
    assert.equal(ticket2.status, "pending_approval", JSON.stringify(ticket2.verdict));
    askCents = 140; // 35 cents of drift exceeds the tolerance.
    const refused = await directed.gate.approve(ticket2.id);
    assert.equal(refused.status, "rejected_risk");
    assert.equal(refused.verdict.checks.find((c) => c.rule === "options_entry_limit")?.ok, false);
    assert.deepEqual(placed, [ticket.id]);

    // Exact boundary: 20 cents of drift passes, 21 cents refuses.
    askCents = 175;
    const ticket3 = await directed.gate.submit({ ...xspIntent(), ownerInstruction: "$200 in options" });
    assert.equal(ticket3.status, "pending_approval", JSON.stringify(ticket3.verdict));
    askCents = 155;
    const boundary = await directed.gate.approve(ticket3.id);
    assert.equal(boundary.status, "submitted", JSON.stringify(boundary.verdict));
    askCents = 175;
    const ticket4 = await directed.gate.submit({ ...xspIntent(), ownerInstruction: "$200 in options" });
    assert.equal(ticket4.status, "pending_approval", JSON.stringify(ticket4.verdict));
    askCents = 154;
    const pastBoundary = await directed.gate.approve(ticket4.id);
    assert.equal(pastBoundary.status, "rejected_risk");
    assert.equal(pastBoundary.verdict.checks.find((c) => c.rule === "options_entry_limit")?.ok, false);
    assert.deepEqual(placed, [ticket.id, ticket3.id]);

    // Discretionary tickets keep the strict limit-at-or-below-ask rule, and an
    // adapter-injected owner budget is stripped by the gate.
    askCents = 175;
    const plain = setup({
      mode: "auto",
      optionBroker: brokerFor(false, { equityCents: 2_000_000, settledUnreservedCashCents: 500_000 }, true),
    });
    plain.store.settings.risk.maxSpreadBps = 100;
    const ownTicket = await plain.gate.submit(optionIntent());
    assert.equal(ownTicket.status, "pending_approval", JSON.stringify(ownTicket.verdict));
    assert.equal(ownTicket.verdict.checks.some((c) => c.rule === "options_owner_budget"), false);
    askCents = 170; // Only 5 cents of drift, but no owner budget governs.
    const ownRefused = await plain.gate.approve(ownTicket.id);
    assert.equal(ownRefused.status, "rejected_risk");
    assert.equal(ownRefused.verdict.checks.find((c) => c.rule === "options_entry_limit")?.ok, false);
  });

  it("auto still waits for an owner tap and a kill switch during review prevents the first send", async () => {
    const f = setup({ mode: "auto", optionBroker: {
      facts: optionFacts,
      review: async () => {
        f.store.patchSettings({ killSwitch: true });
        return { noAlerts: true, approvalRequired: false, place: async () => assert.fail("kill switch prevented send") };
      },
      reconcile: async () => undefined, cancel: async () => {},
    } });
    f.store.settings.risk.maxSpreadBps = 100;
    const order = await f.gate.submit(optionIntent());
    assert.equal(order.status, "pending_approval");
    const rejected = await f.gate.approve(order.id);
    assert.equal(rejected.status, "rejected_risk");
    assert.match(rejected.error!, /prevented placement/);
  });

  it("an options approval cannot move to a different brokerage account", async () => {
    let accountPin = "first-mcp-fixture";
    const f = setup({ optionBroker: {
      facts: async (...args) => ({ ...await optionFacts(...args), accountPin }),
      review: async () => assert.fail("account change must stop before broker review"),
      reconcile: async () => undefined, cancel: async () => {},
    } });
    f.store.settings.risk.maxSpreadBps = 100;
    const order = await f.gate.submit(optionIntent());
    assert.equal(order.status, "pending_approval");
    assert.doesNotMatch(JSON.stringify(order), /first-mcp-fixture/);
    accountPin = "new-mcp-fixture";
    const result = await f.gate.approve(order.id);
    assert.equal(result.status, "rejected_risk");
    assert.equal(result.verdict.checks[0]?.rule, "options_account");
  });

  it("claims the order before sending, refuses a second tap after restart, and preserves a partial fill on cancel", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "longbow-options-gate-")), "app.sqlite");
    const clock = { now: () => NOW };
    const store = openStore(path, clock);
    store.patchSettings({ risk: { maxSpreadBps: 100, maxRiskPerTradePct: 2 } });
    const sent: string[] = [];
    const cancelled: string[] = [];
    const f = setup({ mode: "auto", optionBroker: {
      facts: optionFacts,
      review: async () => ({
        noAlerts: true, approvalRequired: false,
        place: async (id) => {
          sent.push(id);
          assert.equal(openStore(path, clock).getOrder(id)?.status, "triggering");
          throw new Error("accepted but response lost");
        },
      }),
      reconcile: async (o) => {
        assert.equal(o.id, sent[0], "uses the same persisted attempt");
        return cancelled.length
          ? { status: "cancelled", filledQuantity: 1, averageFillPrice: 1.75 }
          : { status: "partially_filled", brokerOrderId: "broker-option", filledQuantity: 1, averageFillPrice: 1.75 };
      },
      cancel: async (o) => { cancelled.push(o.brokerOrderId!); },
    } });
    const initialGate = f.createGateForStore(store);
    const intent = optionIntent();
    const o = await initialGate.submit({ ...intent, quantity: 2, longOption: { ...intent.longOption!, contracts: 2 } });
    assert.equal(o.status, "pending_approval");
    assert.equal((await initialGate.approve(o.id)).status, "triggering");
    const gate = f.createGateForStore(openStore(path, clock));
    await assert.rejects(gate.approve(o.id), /not pending approval/);
    assert.deepEqual(sent, [o.id]);
    await gate.sync();
    const final = await gate.cancel(o.id);
    assert.deepEqual(cancelled, ["broker-option"]);
    assert.equal(final.status, "cancelled");
    assert.equal(final.filledQuantity, 1);
    assert.equal(f.broker.placeCalls, 0);
  });

  it("reconciliation never binds a broker order already bound to another local order", async () => {
    const f = setup({ mode: "auto", optionBroker: {
      facts: optionFacts,
      review: async () => assert.fail("no placement in this test"),
      reconcile: async (o) => o.id === bound.id
        ? undefined
        : { brokerOrderId: "broker-bound-1", status: "filled", filledQuantity: 1, averageFillPrice: 1.75 },
      cancel: async () => {},
    } });
    const bound = f.store.addOrder({
      createdAt: NOW, updatedAt: NOW, intent: optionIntent(),
      verdict: { approved: true, isExit: false, checks: [] },
      status: "filled", brokerOrderId: "broker-bound-1", filledQuantity: 1,
    });
    const attempt = f.store.addOrder({
      createdAt: NOW, updatedAt: NOW, intent: optionIntent(),
      verdict: { approved: true, isExit: false, checks: [] },
      status: "triggering",
      error: "Option submission is uncertain. Reconcile with Robinhood before any retry.",
    });
    await f.gate.sync();
    assert.equal(f.store.getOrder(attempt.id)?.status, "triggering");
    assert.equal(f.store.getOrder(attempt.id)?.brokerOrderId, undefined);
    assert.equal(f.store.getOrder(bound.id)?.status, "filled");
    assert.equal(f.store.getOrder(bound.id)?.brokerOrderId, "broker-bound-1");
  });
});

describe("uncertain option attempts", () => {
  type OptionBroker = NonNullable<Parameters<typeof createOrderGate>[0]["options"]>;
  const otherInstrument = "10000000-0000-0000-0000-000000000002";
  const closeIntent = (base: OrderIntent): OrderIntent => ({
    ...base, side: "sell", longOption: { ...base.longOption!, side: "sell-to-close" },
  });
  const otherContract = (): OrderIntent => {
    const base = optionIntent();
    return { ...base, symbol: "MSFT", longOption: {
      ...base.longOption!, instrumentId: otherInstrument, symbol: "MSFT", strikeCents: 40_000, contractType: "call",
    } };
  };
  const seedUncertain = (f: ReturnType<typeof setup>): OrderRecord => f.store.addOrder({
    createdAt: NOW, updatedAt: NOW, intent: optionIntent(),
    verdict: { approved: true, isExit: false, checks: [] },
    status: "triggering",
    error: "Option submission is uncertain. Reconcile with Robinhood before any retry.",
  });
  const unusedReview: OptionBroker["review"] = async () => assert.fail("a blocked ticket must not reach broker review");

  it("keeps an ambiguous send triggering and never retries it", async () => {
    let reviews = 0;
    let places = 0;
    const f = setup({ optionBroker: {
      facts: optionFacts,
      review: async () => {
        reviews += 1;
        return { noAlerts: true, approvalRequired: false,
          place: async () => { places += 1; throw new Error("accepted but response lost"); } };
      },
      reconcile: async () => undefined, cancel: async () => {},
    } });
    f.store.settings.risk.maxSpreadBps = 100;
    const order = await f.gate.submit(optionIntent());
    assert.equal(order.status, "pending_approval");
    const uncertain = await f.gate.approve(order.id);
    assert.equal(uncertain.status, "triggering");
    assert.match(uncertain.error ?? "", /uncertain/i);
    assert.match(uncertain.error ?? "", /reconcile/i);
    assert.equal(places, 1);
    await assert.rejects(f.gate.approve(order.id), /not pending approval/);
    await f.gate.sync();
    await f.gate.tick();
    assert.equal(f.store.getOrder(order.id)?.status, "triggering");
    assert.equal(places, 1);
    assert.equal(reviews, 1);
    const retry = await f.gate.submit(optionIntent());
    assert.equal(retry.status, "rejected_risk");
    assert.ok(retry.verdict.checks.some((check) => check.rule === "options_unreconciled" && !check.ok));
    assert.equal(places, 1);
  });

  it("blocks another open and a close of the same contract while the attempt is unresolved", async () => {
    let factsCalls = 0;
    const f = setup({ optionBroker: {
      facts: async (...args) => { factsCalls += 1; return optionFacts(...args); },
      review: unusedReview, reconcile: async () => undefined, cancel: async () => {},
    } });
    const uncertain = seedUncertain(f);
    const open = await f.gate.submit(optionIntent());
    assert.equal(open.status, "rejected_risk");
    assert.equal(open.verdict.checks.find((check) => check.rule === "options_unreconciled")?.ok, false);
    const close = await f.gate.submit(closeIntent(optionIntent()));
    assert.equal(close.status, "rejected_risk");
    assert.equal(close.verdict.checks.find((check) => check.rule === "options_unreconciled")?.ok, false);
    assert.equal(factsCalls, 0);
    assert.equal(f.store.getOrder(uncertain.id)?.status, "triggering");
    assert.equal(f.broker.placeCalls, 0);
  });

  it("lets an unrelated exact close proceed under its normal approval tap", async () => {
    let places = 0;
    const f = setup({ optionBroker: {
      facts: async (ticket, orders) => ({ ...await optionFacts(ticket, orders), sellableContracts: 1 }),
      review: async (ticket) => {
        assert.equal(ticket.instrumentId, otherInstrument);
        return { noAlerts: true, approvalRequired: false,
          place: async () => { places += 1; return { brokerOrderId: "option-close-1" }; } };
      },
      reconcile: async () => undefined, cancel: async () => {},
    } });
    const uncertain = seedUncertain(f);
    const close = await f.gate.submit(closeIntent(otherContract()));
    assert.equal(close.status, "pending_approval", JSON.stringify(close.verdict));
    assert.equal(places, 0);
    assert.equal(f.store.getOrder(uncertain.id)?.status, "triggering");
    const submitted = await f.gate.approve(close.id);
    assert.equal(submitted.status, "submitted", JSON.stringify(submitted.verdict));
    assert.equal(submitted.brokerOrderId, "option-close-1");
    assert.equal(places, 1);
    assert.equal(f.store.getOrder(uncertain.id)?.status, "triggering");
  });
});

describe("owner-routed orders", () => {
  const ownerMessages = [{ id: "owner-1", at: NOW - 1000, text: "Please BUY 100 shares of AAPL" }];
  const intent = (): OrderIntent => ({ ...baseIntent(), quantity: 100, ownerInstruction: "buy 100   shares of AAPL" });

  it("waives strategy checks but requires human approval in auto mode, then places once", async () => {
    let reviewGate: string | undefined;
    const f = setup({ mode: "auto", market: null, ownerMessages,
      systemOne: { ...DEFAULT_SETTINGS.systemOne, enabled: true, gate: "block" },
      entryReview: async (_intent, gate) => { reviewGate = gate; return { rule: "system_one", ok: false, detail: "concern" }; },
    });
    f.store.settings.risk.maxOrderNotionalUsd = 100;
    f.store.settings.risk.maxPositionPct = 1;
    const order = await f.gate.submit(intent());
    assert.equal(order.status, "pending_approval");
    assert.equal(order.ownerMessageId, "owner-1");
    assert.equal(f.broker.placeCalls, 0);
    assert.equal(reviewGate, "advise");
    for (const rule of ["position_size", "earnings_blackout", "liquidity"]) {
      assert.deepEqual(order.verdict.checks.find((c) => c.rule === rule), { rule, ok: true, detail: "owner order: waived" });
    }
    assert.match(order.verdict.checks.find((c) => c.rule === "notional_cap")!.detail, /cap waived/);
    const submitted = await f.gate.approve(order.id);
    assert.equal(submitted.status, "submitted");
    assert.equal(submitted.ownerMessageId, "owner-1");
    assert.equal(f.broker.placeCalls, 1);
    await assert.rejects(f.gate.approve(order.id), /not pending approval/);
  });

  it("refuses unmatched or expired message quotes without reaching the broker", async () => {
    for (const messages of [[], [{ ...ownerMessages[0]!, at: NOW - 14 * 86_400_000 - 1 }]]) {
      const f = setup({ mode: "auto", ownerMessages: messages });
      const order = await f.gate.submit(intent());
      assert.equal(order.status, "rejected_risk");
      assert.equal(order.verdict.checks[0]?.rule, "owner_instruction");
      assert.equal(f.broker.snapshotCalls, 0);
    }
  });

  it("rechecks hard safety constraints on submission and approval", async () => {
    for (const change of ["kill", "mode", "buyingPower", "settledCash", "price"] as const) {
      const f = setup({ mode: "auto", ownerMessages });
      if (change === "kill") f.store.settings.killSwitch = true;
      if (change === "mode") f.store.settings.mode = "off";
      if (change === "buyingPower") f.broker.snapshotValue.buyingPower = 100;
      if (change === "settledCash") f.broker.snapshotValue.settledCash = 100;
      if (change === "price") f.broker.quoteValue = { ...baseQuote(), bid: 140, ask: 141 };
      const order = await f.gate.submit(intent());
      assert.equal(order.status, "rejected_risk", change);
      assert.equal(f.broker.placeCalls, 0);
    }
    for (const change of ["kill", "price"] as const) {
      const f = setup({ mode: "auto", ownerMessages });
      const pending = await f.gate.submit(intent());
      assert.equal(pending.status, "pending_approval");
      if (change === "kill") f.store.settings.killSwitch = true;
      else f.broker.quoteValue = { ...baseQuote(), bid: 140, ask: 141 };
      const rejected = await f.gate.approve(pending.id);
      assert.equal(rejected.status, "rejected_risk", change);
      assert.equal(rejected.verdict.checks.find((c) => c.rule === (change === "kill" ? "kill_switch" : "limit_vs_mid"))?.ok, false);
      assert.equal(f.broker.placeCalls, 0);
    }
  });
});

function liveSetup(managedReadOnlyEquities?: AfterHoursEquityAdapter) {
  const fixture = setup({ mode: "auto", ...(managedReadOnlyEquities ? { managedReadOnlyEquities } : {}) });
  const executions: Array<{ intent: OrderIntent; refId: string }> = [];
  const cancellations: string[] = [];
  const broker = Object.assign(fixture.broker, {
    quotes: async (symbols: string[]) => Promise.all(symbols.map((s) => fixture.broker.quote(s))),
    cancelOrder: async (id: string) => { cancellations.push(id); },
    orderState: async (_id: string): Promise<Partial<OrderRecord>> => ({ status: "filled", filledQuantity: executions.at(-1)?.intent.quantity ?? 0, averageFillPrice: 139 }),
    executeStop: async (intent: OrderIntent, refId: string) => {
      const order = fixture.store.ordersSince(0).find((o) => o.status === "triggering");
      assert.ok(order, "the fire-once transition must be persisted before broker execution");
      executions.push({ intent, refId });
      return { brokerOrderId: "stop-broker-id", raw: "{}" };
    },
  });
  broker.snapshotValue.positions[0] = { symbol: "AAPL", quantity: 0.832971, sharesAvailableForSells: 0.832971, averageCost: 145, marketValue: 124.94565, unrealizedPnl: 0 };
  const stop = { ...baseIntent(), side: "sell" as const, quantity: 0.832971, orderType: "stop_limit" as const, limitPrice: 139.3, stopPrice: 140, invalidationPrice: 140, timeInForce: "gtc" as const };
  return { ...fixture, broker, executions, cancellations, stop };
}

describe("fractional equity limit compatibility", () => {
  it("distinguishes definite local fractional preflight refusals from mapping errors", () => {
    const intent = { ...baseIntent(), side: "sell" as const, quantity: 0.5, limitPrice: 150 };
    for (const run of [
      () => fractionalExecution(intent, baseQuote(), true),
      () => fractionalExecution(intent, baseQuote(), false),
      () => fractionalExecution({ ...intent, orderType: "stop_limit" }, baseQuote(), true),
    ]) assert.throws(run, (error: unknown) => error instanceof FractionalPreflightError && error instanceof BrokerMappingError);
  });
  it("rejects the observed SPY bid-priced buy before review or placement with an actionable check", async () => {
    const { gate, broker } = setup({ mode: "auto" });
    broker.quoteValue = { symbol: "SPY", bid: 770.51, ask: 770.53, last: 770.51, at: NOW };
    const intent = { ...baseIntent(), symbol: "SPY", quantity: 0.121, limitPrice: 770.51, invalidationPrice: 750 };
    const order = await gate.submit(intent);
    assert.equal(order.status, "rejected_risk");
    assert.deepEqual(order.verdict.checks.filter((c) => !c.ok).map((c) => c.rule), ["fractional_marketable"]);
    const detail = order.verdict.checks.find((c) => c.rule === "fractional_marketable")?.detail ?? "";
    assert.match(detail, /buy/);
    assert.match(detail, /ask 770\.53/);
    assert.match(detail, /ceiling 770\.51/);
    assert.match(detail, /not placed/i);
    assert.equal(broker.reviewCalls, 0);
    assert.equal(broker.placeCalls, 0);
  });

  it("reviews and places a marketable fractional buy via market conversion without changing the intent", async () => {
    const { gate, broker } = setup({ mode: "auto" });
    const intent = { ...baseIntent(), quantity: 0.5, limitPrice: 150.05 };
    const executions: unknown[] = [];
    broker.reviewOrder = async (order) => { broker.reviewCalls++; executions.push(fractionalExecution(order, broker.quoteValue, true)); return "review"; };
    broker.placeOrder = async (order) => { broker.placeCalls++; executions.push(fractionalExecution(order, broker.quoteValue, true)); broker.lastPlaced = order; return { brokerOrderId: "b1", raw: "{}" }; };
    const result = await gate.submit(intent);
    assert.equal(result.status, "submitted", JSON.stringify(result.verdict));
    assert.deepEqual(executions, [{ market: true }, { market: true }]);
    assert.deepEqual(broker.lastPlaced, intent);
    assert.equal(broker.reviewCalls, 1);
    assert.equal(broker.placeCalls, 1);
  });

  it("allows a whole-share buy limit to rest below the ask", async () => {
    const { gate, broker } = setup({ mode: "auto" });
    const result = await gate.submit({ ...baseIntent(), limitPrice: 149.95 });
    assert.equal(result.status, "submitted", JSON.stringify(result.verdict));
    assert.equal(broker.placeCalls, 1);
  });

  it("rejects a fractional sell floor above the bid and allows one at the bid", async () => {
    const { gate, broker } = setup({ mode: "auto" });
    const sell = { ...baseIntent(), side: "sell" as const, quantity: 0.5, invalidationPrice: 160 };
    const rejected = await gate.submit({ ...sell, limitPrice: 150 });
    assert.equal(rejected.status, "rejected_risk");
    assert.match(rejected.verdict.checks.find((c) => c.rule === "fractional_marketable")?.detail ?? "", /sell: bid 149\.95, floor 150/);
    assert.equal(broker.reviewCalls, 0);
    assert.equal(broker.placeCalls, 0);
    const accepted = await gate.submit({ ...sell, limitPrice: 149.95 });
    assert.equal(accepted.status, "submitted", JSON.stringify(accepted.verdict));
    assert.equal(broker.placeCalls, 1);
  });

  it("rechecks the fractional limit when approving an order", async () => {
    const { gate, broker } = setup({ mode: "approve" });
    const pending = await gate.submit({ ...baseIntent(), quantity: 0.5, limitPrice: 150.05 });
    assert.equal(pending.status, "pending_approval");
    broker.quoteValue = { ...baseQuote(), ask: 150.06 };
    const result = await gate.approve(pending.id);
    assert.equal(result.status, "rejected_risk");
    assert.match(result.verdict.checks.find((c) => c.rule === "fractional_marketable")?.detail ?? "", /ask 150\.06, ceiling 150\.05/);
    assert.equal(broker.reviewCalls, 0);
    assert.equal(broker.placeCalls, 0);
  });

  it("refuses placement if the ask moves outside the ceiling after review", async () => {
    const { gate, broker } = setup({ mode: "auto" });
    let remotePlacements = 0;
    broker.reviewOrder = async (order) => { broker.reviewCalls++; assert.deepEqual(fractionalExecution(order, broker.quoteValue, true), { market: true }); broker.quoteValue = { ...broker.quoteValue, ask: 150.06 }; return "review"; };
    broker.placeOrder = async (order) => { fractionalExecution(order, broker.quoteValue, true); remotePlacements++; return { brokerOrderId: "b1", raw: "{}" }; };
    const result = await gate.submit({ ...baseIntent(), quantity: 0.5, limitPrice: 150.05 });
    assert.equal(result.status, "failed");
    assert.match(result.error ?? "", /ask 150\.06, ceiling 150\.05/);
    assert.equal(broker.reviewCalls, 1);
    assert.equal(remotePlacements, 0);
  });

  it("keeps kill switch, off mode and oversell checks binding on marketable fractional orders", async () => {
    for (const scenario of ["kill_switch", "mode", "no_short"] as const) {
      const { gate, broker, store } = setup({ mode: "auto" });
      if (scenario === "kill_switch") store.settings.killSwitch = true;
      if (scenario === "mode") store.settings.mode = "off";
      const intent = scenario === "no_short"
        ? { ...baseIntent(), side: "sell" as const, quantity: 20.5, limitPrice: 149.95, invalidationPrice: 160 }
        : { ...baseIntent(), quantity: 0.5, limitPrice: 150.05 };
      const result = await gate.submit(intent);
      assert.equal(result.status, "rejected_risk");
      assert.equal(result.verdict.checks.find((c) => c.rule === scenario)?.ok, false);
      assert.equal(broker.reviewCalls, 0);
      assert.equal(broker.placeCalls, 0);
    }
  });
});

describe("sector cap with broker positions that carry no sector", () => {
  it("counts held exposure through the sector directory", async () => {
    const resolved: string[][] = [];
    const sectors: SectorDirectory = {
      get: (symbol) => (symbol === "AAPL" || symbol === "NVDA" ? "Technology" : undefined),
      resolve: async (symbols) => {
        resolved.push([...symbols]);
      },
    };
    const { gate, broker, store } = setup({ mode: "auto", sectors });
    const cap = store.settings.risk.maxSectorPct;
    // Robinhood reports no sector; the held AAPL already fills the Technology allowance.
    broker.snapshotValue.positions[0] = { symbol: "AAPL", quantity: 400, averageCost: 145, marketValue: 100_000 * (cap / 100), unrealizedPnl: 0 };
    const order = await gate.submit({ ...baseIntent(), symbol: "NVDA" });
    const check = order.verdict.checks.find((c) => c.rule === "sector");
    assert.equal(check?.ok, false, JSON.stringify(check));
    assert.deepEqual(resolved[0], ["NVDA", "AAPL"]);
  });

  it("uses the directory instead of conflicting order and holding labels, including on approval", async () => {
    const sectors: SectorDirectory = {
      get: (symbol) => (symbol === "AAPL" || symbol === "NVDA" ? "Technology" : undefined),
      resolve: async () => {},
    };
    const intent = { ...baseIntent(), symbol: "NVDA", sector: "Technology Services" };
    for (const mode of ["auto", "approve"] as const) {
      const { gate, broker, store } = setup({ mode, sectors });
      const fillSector = () => {
        broker.snapshotValue.positions[0] = { ...broker.snapshotValue.positions[0]!,
          sector: "Electronic Technology", marketValue: broker.snapshotValue.equity * store.settings.risk.maxSectorPct / 100 };
      };
      if (mode === "auto") fillSector();
      const submitted = await gate.submit(intent);
      if (mode === "approve") {
        assert.equal(submitted.status, "pending_approval");
        fillSector();
      }
      const order = mode === "auto" ? submitted : await gate.approve(submitted.id);
      assert.equal(order.status, "rejected_risk");
      assert.match(order.verdict.checks.find((c) => c.rule === "sector" && !c.ok)?.detail ?? "", /sector "Technology"/);
      assert.equal(broker.placeCalls, 0);
    }
  });
});

describe("harness-held fractional protection", () => {
  it("stores approved fractional stops without sending a Robinhood review or placement", async () => {
    const { gate, broker, stop, events } = liveSetup();
    const order = await gate.submit(stop);
    assert.equal(order.status, "held", JSON.stringify(order.verdict));
    assert.equal(broker.placeCalls, 0); assert.equal(broker.reviewCalls, 0);
    assert.ok(events.some((e) => e.type === "journal" && e.entry.orderId === order.id));
  });
  it("claims before execution, sells min(quantity, available) once, and syncs the fill", async () => {
    const { gate, broker, store, stop, executions } = liveSetup();
    const order = await gate.submit(stop);
    assert.equal(order.status, "held");
    broker.snapshotValue.positions[0]!.sharesAvailableForSells = 0.205652;
    broker.quoteValue = { ...baseQuote(), bid: 138.99, ask: 139.01, last: 139 };
    await Promise.all([gate.tick(), gate.tick()]);
    assert.equal(executions.length, 1); assert.equal(executions[0]!.intent.quantity, 0.205652);
    assert.match(executions[0]!.refId, /^[a-f0-9-]{36}$/);
    assert.equal(store.getOrder(order.id)?.status, "filled"); assert.equal(store.getOrder(order.id)?.brokerOrderId, "stop-broker-id");
    assert.equal(store.getOrder(order.id)?.filledQuantity, 0.205652);
  });
  it("keeps exact microshare quantities but never rounds above available inventory", async () => {
    for (const [available, expected] of [
      [4.1701, 4.1701],
      [4.0832, 4.0832],
      [4.170099999999999, 4.170099],
      [4.1700996, 4.170099],
    ] as const) {
      const f = liveSetup();
      f.broker.snapshotValue.positions[0]!.quantity = 4.1701;
      f.broker.snapshotValue.positions[0]!.sharesAvailableForSells = 4.1701;
      const stop = await f.gate.submit({ ...f.stop, quantity: 4.1701 });
      assert.equal(stop.status, "held");
      f.broker.snapshotValue.positions[0]!.sharesAvailableForSells = available;
      f.broker.quoteValue = { ...baseQuote(), last: 139 };
      await f.gate.tick();
      assert.equal(f.executions.length, 1);
      assert.equal(f.executions[0]?.intent.quantity, expected, `available ${available}`);
      assert.ok(expected <= available);
    }
  });
  it("reports quote-stage failure without claiming or executing held stops", async () => {
    const f = liveSetup();
    const order = await f.gate.submit(f.stop);
    const warnings: unknown[] = [];
    const log: Logger = { info() {}, error() {}, child() { return this; }, warn(msg, fields) { warnings.push({ msg, fields }); } };
    f.broker.quotes = async () => { throw new Error("private broker detail"); };
    const deps = { broker: f.broker, store: f.store, clock: { now: () => NOW }, calendar: createNyseCalendar(), bus: { publish: (_e: ServerEvent) => {}, subscribe: () => () => {} }, log };
    await assert.rejects(watchStops(deps), { message: "private broker detail" });
    assert.deepEqual(warnings, [{ msg: "protective stop watcher stage failed", fields: { stage: "quotes" } }]);
    assert.equal(f.store.getOrder(order.id)?.status, "held");
    assert.equal(f.executions.length, 0);
  });
  it("persists the fire-once claim across overlapping watcher invocations", async () => {
    const f = liveSetup();
    const order = await f.gate.submit(f.stop);
    f.broker.quoteValue = { ...baseQuote(), last: 139 };
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const entering = new Promise<void>((resolve) => { entered = resolve; });
    let count = 0;
    f.broker.executeStop = async () => { count++; entered(); await wait; return { brokerOrderId: "stop-id", raw: "{}" }; };
    const deps = { broker: f.broker, store: f.store, clock: { now: () => NOW }, calendar: createNyseCalendar(), bus: { publish: (_e: ServerEvent) => {}, subscribe: () => () => {} } };
    const first = watchStops(deps);
    await entering;
    assert.equal(f.store.getOrder(order.id)?.status, "triggering");
    await watchStops(deps);
    assert.equal(count, 1);
    release(); await first;
  });
  it("never triggers outside regular hours, above the stop, or under the kill switch", async () => {
    const f = liveSetup();
    await f.gate.submit(f.stop);
    await f.gate.tick(); assert.equal(f.executions.length, 0);
    f.broker.quoteValue = { ...baseQuote(), last: 139 };
    f.setNow(Date.UTC(2026, 10, 2, 22)); await f.gate.tick(); assert.equal(f.executions.length, 0);
    f.setNow(NOW); f.store.settings.killSwitch = true; await f.gate.tick(); assert.equal(f.executions.length, 0);
    f.store.settings.killSwitch = false; f.store.settings.drawdownHalted = true;
    await f.gate.tick(); assert.equal(f.executions.length, 1);
  });
  it("fails without selling unavailable shares and never retries an uncertain stop", async () => {
    const f = liveSetup(); const order = await f.gate.submit(f.stop);
    f.broker.quoteValue = { ...baseQuote(), last: 139 };
    f.broker.snapshotValue.positions[0]!.sharesAvailableForSells = 0;
    await f.gate.tick(); await f.gate.tick();
    assert.equal(f.executions.length, 0); assert.equal(f.store.getOrder(order.id)?.status, "failed");
    assert.match(f.store.getOrder(order.id)?.error ?? "", /No unreserved shares/);
  });
  it("cancels held stops locally and broker orders by saved broker id", async () => {
    const f = liveSetup(); const held = await f.gate.submit(f.stop);
    assert.equal((await f.gate.cancel(held.id)).status, "cancelled"); assert.deepEqual(f.cancellations, []);
    const submitted = f.store.addOrder({ createdAt: NOW, updatedAt: NOW, intent: baseIntent(), verdict: { approved: true, isExit: false, checks: [] }, status: "submitted", brokerOrderId: "real-broker-id" });
    f.broker.orderState = async () => ({ status: "cancelled", filledQuantity: 0 });
    assert.equal((await f.gate.cancel(submitted.id)).status, "cancelled"); assert.deepEqual(f.cancellations, ["real-broker-id"]);
  });
  it("cancels held protection automatically before a plain sell", async () => {
    const f = liveSetup(); const held = await f.gate.submit(f.stop);
    const sell = await f.gate.submit({ ...f.stop, orderType: "limit", limitPrice: 149.95, invalidationPrice: 160 });
    assert.equal(sell.status, "submitted", JSON.stringify(sell.verdict));
    assert.equal(f.store.getOrder(held.id)?.status, "cancelled"); assert.equal(f.broker.placeCalls, 1);
  });
  it("never changes held stops for a plain sell while Robinhood is locked", async () => {
    const unexpectedScopedCall = async () => assert.fail("regular-hours plain exit must not use the scoped adapter");
    const readOnlyAdapter = { facts: unexpectedScopedCall, review: unexpectedScopedCall, state: unexpectedScopedCall };
    for (const mode of ["auto", "approve"] as const) {
      const f = liveSetup(readOnlyAdapter);
      const held = await f.gate.submit(f.stop);
      assert.equal(held.status, "held");
      f.store.settings.mode = mode;
      f.broker.placeOrder = async () => { f.broker.placeCalls++; throw new Error("Live trading is locked"); };
      const submitted = await f.gate.submit({ ...f.stop, orderType: "limit", limitPrice: 149.95, invalidationPrice: 160 });
      if (mode === "approve") assert.equal(submitted.status, "pending_approval");
      const stopped = mode === "approve" ? await f.gate.approve(submitted.id) : submitted;
      assert.equal(stopped.status, "failed");
      assert.match(stopped.error ?? "", /live trading is locked/i);
      assert.deepEqual(f.store.getOrder(held.id), held);
      assert.deepEqual(f.events.filter((event) => event.type === "order" && event.order.id === held.id),
        [{ type: "order", order: held }]);
      assert.equal(f.broker.placeCalls, 0);
      assert.deepEqual(f.cancellations, []);
    }
  });
  it("rechecks controls after the broker review and leaves held stops intact on refusal", async () => {
    for (const mode of ["auto", "approve"] as const) {
      for (const changed of ["kill", "off", "disconnect", "close", ...(mode === "auto" ? ["require-tap"] : [])]) {
        const f = liveSetup();
        const held = await f.gate.submit(f.stop);
        assert.equal(held.status, "held");
        f.store.settings.mode = mode;
        f.broker.reviewOrder = async () => {
          f.broker.reviewCalls++;
          if (changed === "kill") f.store.settings.killSwitch = true;
          else if (changed === "off") f.store.settings.mode = "off";
          else if (changed === "disconnect") f.broker.statusState = "needs_auth";
          else if (changed === "close") f.setNow(Date.UTC(2026, 10, 2, 22));
          else if (changed === "require-tap") f.store.settings.mode = "approve";
          return "clean review";
        };
        const submitted = await f.gate.submit({ ...f.stop, orderType: "limit", limitPrice: 149.95, invalidationPrice: 160 });
        if (mode === "approve") assert.equal(submitted.status, "pending_approval");
        const stopped = mode === "approve" ? await f.gate.approve(submitted.id) : submitted;
        assert.equal(stopped.status, mode === "approve" && changed === "close" ? "expired" : "failed", changed);
        assert.equal(f.broker.reviewCalls, 1, changed);
        assert.equal(f.broker.placeCalls, 0, changed);
        assert.deepEqual(f.store.getOrder(held.id), held, changed);
        assert.deepEqual(f.cancellations, [], changed);
      }
    }
  });
  it("restores the original held stops when a synchronous cancellation subscriber blocks the equity send", async () => {
    for (const [mode, changed] of [["auto", "kill"], ["approve", "off"], ["approve", "disconnect"]] as const) {
      const f = liveSetup();
      const first = await f.gate.submit({ ...f.stop, quantity: 0.3 });
      const second = await f.gate.submit({ ...f.stop, quantity: 0.4 });
      assert.equal(first.status, "held");
      assert.equal(second.status, "held");
      f.store.patchSettings({ mode });
      f.setNow(NOW + 1_000);
      let observedCancellation = false;
      f.bus.subscribe((event) => {
        if (event.type !== "order" || event.order.id !== first.id || event.order.status !== "cancelled") return;
        observedCancellation = true;
        if (changed === "kill") f.store.patchSettings({ killSwitch: true });
        else if (changed === "off") f.store.patchSettings({ mode: "off" });
        else f.broker.statusState = "needs_auth";
      });

      const submitted = await f.gate.submit({ ...f.stop, orderType: "limit", limitPrice: 149.95, invalidationPrice: 160 });
      if (mode === "approve") assert.equal(submitted.status, "pending_approval");
      const refused = mode === "approve" ? await f.gate.approve(submitted.id) : submitted;
      assert.ok(observedCancellation, changed);
      assert.equal(refused.status, "failed", changed);
      assert.match(refused.error ?? "", changed === "disconnect" ? /not connected/i : /controls.*changed/i);
      assert.equal(f.broker.reviewCalls, 1, changed);
      assert.equal(f.broker.placeCalls, 0, changed);
      assert.deepEqual(f.cancellations, [], changed);
      assert.deepEqual(f.store.getOrder(first.id), first, changed);
      assert.deepEqual(f.store.getOrder(second.id), second, changed);
    }
  });
  it("restores held protection when a sell bid falls below its floor after review", async () => {
    const f = liveSetup();
    const held = await f.gate.submit(f.stop);
    assert.equal(held.status, "held");
    let remotePlacements = 0;
    f.broker.reviewOrder = async (intent) => {
      f.broker.reviewCalls++;
      assert.deepEqual(fractionalExecution(intent, f.broker.quoteValue, true), { market: true });
      f.broker.quoteValue = { ...baseQuote(), bid: 139, ask: 139.1, last: 139 };
      return "review";
    };
    f.broker.placeOrder = async (intent) => {
      f.broker.placeCalls++;
      fractionalExecution(intent, f.broker.quoteValue, true);
      remotePlacements++;
      return { brokerOrderId: "b1", raw: "{}" };
    };
    const sell = await f.gate.submit({ ...f.stop, orderType: "limit", limitPrice: 149.95, invalidationPrice: 160 });
    assert.equal(sell.status, "failed");
    assert.match(sell.error ?? "", /bid 139, floor 149\.95/);
    assert.equal(remotePlacements, 0);
    assert.equal(f.store.getOrder(held.id)?.status, "held");
    assert.deepEqual(f.events.filter((e) => e.type === "order" && e.order.id === held.id).map((e) => e.type === "order" && e.order.status), ["held", "cancelled", "held"]);
    assert.equal(f.executions.length, 0);
    await f.gate.tick();
    await f.gate.tick();
    assert.equal(f.executions.length, 1);
    assert.equal(f.store.getOrder(held.id)?.status, "filled");
    assert.equal(f.broker.placeCalls, 1);
  });
  it("restores only the same-symbol held stops after approval preflight refusal", async () => {
    const f = liveSetup();
    const first = await f.gate.submit({ ...f.stop, quantity: 0.3 });
    const second = await f.gate.submit({ ...f.stop, quantity: 0.4 });
    assert.equal(first.status, "held");
    assert.equal(second.status, "held");
    const other = f.store.addOrder({ createdAt: NOW, updatedAt: NOW, intent: { ...f.stop, symbol: "MSFT" }, verdict: first.verdict, status: "held" });
    f.store.settings.mode = "approve";
    const intent = { ...f.stop, orderType: "limit" as const, limitPrice: 149.95, invalidationPrice: 160 };
    const pending = await f.gate.submit(intent);
    assert.equal(pending.status, "pending_approval");
    let remotePlacements = 0;
    f.broker.reviewOrder = async (order) => {
      assert.deepEqual(fractionalExecution(order, f.broker.quoteValue, true), { market: true });
      f.broker.quoteValue = { ...baseQuote(), bid: 149, ask: 149.1, last: 149 };
      return "review";
    };
    f.broker.placeOrder = async (order) => {
      f.broker.placeCalls++;
      fractionalExecution(order, f.broker.quoteValue, true);
      remotePlacements++;
      return { brokerOrderId: "b1", raw: "{}" };
    };
    const result = await f.gate.approve(pending.id);
    assert.equal(result.status, "failed");
    assert.equal(remotePlacements, 0);
    assert.equal(f.broker.placeCalls, 1);
    for (const id of [first.id, second.id]) {
      assert.equal(f.store.getOrder(id)?.status, "held");
      assert.deepEqual(f.events.filter((e) => e.type === "order" && e.order.id === id).map((e) => e.type === "order" && e.order.status), ["held", "cancelled", "held"]);
    }
    assert.equal(f.store.getOrder(other.id)?.status, "held");
    assert.equal(f.events.filter((e) => e.type === "order" && e.order.id === other.id).length, 0);
    assert.equal(f.executions.length, 0);
  });
  it("restores held protection after a failed final quote without retrying placement", async () => {
    const f = liveSetup();
    const held = await f.gate.submit(f.stop);
    assert.equal(held.status, "held");
    f.broker.placeOrder = async () => {
      f.broker.placeCalls++;
      assert.equal(f.store.getOrder(held.id)?.status, "cancelled");
      throw new PlacementQuoteUnavailableError();
    };
    const sell = await f.gate.submit({ ...f.stop, orderType: "limit", limitPrice: 149.95, invalidationPrice: 160 });
    assert.equal(sell.status, "failed");
    assert.match(sell.error ?? "", /quote unavailable; no placement request was sent/);
    assert.equal(f.store.getOrder(held.id)?.status, "held");
    assert.equal(f.broker.placeCalls, 1);
    assert.equal(f.executions.length, 0);
  });
  for (const mode of ["auto", "approve"] as const) {
    for (const message of ["response could not be parsed", "fractional limit not marketable now: this equity order was not placed"] as const) {
      it(`${mode}: keeps protection cancelled after ambiguous mapping error: ${message}`, async () => {
        const f = liveSetup();
        const held = await f.gate.submit(f.stop);
        assert.equal(held.status, "held");
        f.store.settings.mode = mode;
        f.broker.placeOrder = async () => { f.broker.placeCalls++; throw new BrokerMappingError(message); };
        const pendingOrResult = await f.gate.submit({ ...f.stop, orderType: "limit", limitPrice: 149.95, invalidationPrice: 160 });
        if (mode === "approve") assert.equal(pendingOrResult.status, "pending_approval");
        const result = mode === "approve" ? await f.gate.approve(pendingOrResult.id) : pendingOrResult;
        assert.equal(result.status, "failed");
        assert.equal(f.store.getOrder(held.id)?.status, "cancelled");
        f.broker.quoteValue = { ...baseQuote(), bid: 139, ask: 139.1, last: 139 };
        await f.gate.tick();
        await f.gate.tick();
        assert.equal(f.executions.length, 0);
        assert.equal(f.broker.placeCalls, 1);
      });
    }
  }
  it("does not restore protection when a preflight-shaped error occurs after placement", async () => {
    const f = liveSetup();
    const held = await f.gate.submit(f.stop);
    assert.equal(held.status, "held");
    const addOrder = f.store.addOrder.bind(f.store);
    let injected = false;
    f.store.addOrder = (order) => {
      if (order.status === "submitted" && !injected) {
        injected = true;
        throw new FractionalPreflightError("post-placement persistence failure");
      }
      return addOrder(order);
    };
    const result = await f.gate.submit({ ...f.stop, orderType: "limit", limitPrice: 149.95, invalidationPrice: 160 });
    assert.equal(result.status, "failed");
    assert.equal(f.broker.placeCalls, 1);
    assert.equal(f.store.getOrder(held.id)?.status, "cancelled");
  });
  it("does not restore protection when cancellation publishing throws a preflight-shaped error", async () => {
    const f = liveSetup();
    const held = await f.gate.submit(f.stop);
    assert.equal(held.status, "held");
    const addJournal = f.store.addJournal.bind(f.store);
    f.store.addJournal = (entry) => {
      if (entry.summary === "AAPL order cancelled") throw new FractionalPreflightError("cancellation publishing failure");
      return addJournal(entry);
    };
    const result = await f.gate.submit({ ...f.stop, orderType: "limit", limitPrice: 149.95, invalidationPrice: 160 });
    assert.equal(result.status, "failed");
    assert.equal(f.broker.placeCalls, 0);
    assert.equal(f.store.getOrder(held.id)?.status, "cancelled");
  });
  it("keeps protection cancelled after a successful approved sell", async () => {
    const f = liveSetup();
    const held = await f.gate.submit(f.stop);
    assert.equal(held.status, "held");
    f.store.settings.mode = "approve";
    const pending = await f.gate.submit({ ...f.stop, orderType: "limit", limitPrice: 149.95, invalidationPrice: 160 });
    assert.equal(pending.status, "pending_approval");
    const result = await f.gate.approve(pending.id);
    assert.equal(result.status, "submitted");
    assert.equal(f.broker.placeCalls, 1);
    assert.equal(f.store.getOrder(held.id)?.status, "cancelled");
  });
});

describe("order gate", () => {
  it("places an approved order exactly once in auto mode", async () => {
    const { gate, broker, events } = setup({ mode: "auto" });
    const order = await gate.submit(baseIntent(), "cycle-1");
    assert.equal(order.status, "submitted");
    assert.equal(order.brokerOrderId, "b1");
    assert.equal(order.cycleId, "cycle-1");
    assert.equal(broker.reviewCalls, 1);
    assert.equal(broker.placeCalls, 1);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.type, "order");
  });

  it("queues risk-approved orders for a human in approve mode", async () => {
    const { gate, broker } = setup({ mode: "approve" });
    const pending = await gate.submit(baseIntent());
    assert.equal(pending.status, "pending_approval");
    assert.equal(broker.placeCalls, 0);
    const order = await gate.approve(pending.id);
    assert.equal(order.status, "submitted");
    assert.equal(order.brokerOrderId, "b1");
    assert.equal(broker.placeCalls, 1);
  });

  it("rejects a stale approval when the recheck no longer passes", async () => {
    const { gate, broker, store } = setup({ mode: "approve" });
    store.markEquity(NOW, "2026-11-02", 99_500);
    store.markEquity(NOW, "2026-11-01", 101_000);
    const pending = await gate.submit(baseIntent());
    assert.equal(pending.status, "pending_approval");
    broker.snapshotValue = { ...baseSnapshot(), equity: 90_000 };
    const order = await gate.approve(pending.id);
    assert.equal(order.status, "rejected_risk");
    assert.equal(broker.placeCalls, 0);
  });

  it("rejects orders while the kill switch is engaged", async () => {
    const { gate, store, broker } = setup({ mode: "auto" });
    store.settings = { ...store.settings, killSwitch: true };
    const order = await gate.submit(baseIntent());
    assert.equal(order.status, "rejected_risk");
    assert.ok(order.verdict.checks.some((c) => c.rule === "kill_switch" && !c.ok));
    assert.equal(broker.placeCalls, 0);
  });

  it("stores a failed order when the snapshot throws", async () => {
    const { gate, broker } = setup({ mode: "auto" });
    broker.snapshotError = "robinhood offline";
    const order = await gate.submit(baseIntent());
    assert.equal(order.status, "failed");
    assert.match(order.error ?? "", /robinhood offline/);
    assert.equal(broker.placeCalls, 0);
  });

  it("serializes concurrent submits so only one passes the daily entry cap", async () => {
    const { gate, broker, store } = setup({ mode: "auto" });
    store.settings = {
      ...store.settings,
      risk: { ...store.settings.risk, maxEntriesPerDay: 1 },
    };
    const [first, second] = await Promise.all([gate.submit(baseIntent()), gate.submit(baseIntent())]);
    const statuses = [first.status, second.status].sort();
    assert.deepEqual(statuses, ["rejected_risk", "submitted"]);
    assert.equal(broker.placeCalls, 1);
  });

  it("throws when approving an order that is not pending", async () => {
    const { gate } = setup({ mode: "auto" });
    const submitted = await gate.submit(baseIntent());
    assert.equal(submitted.status, "submitted");
    await assert.rejects(() => gate.approve(submitted.id), /not pending approval/);
  });

  it("expires a pending order when approved the next day", async () => {
    const { gate, broker, setNow } = setup({ mode: "approve" });
    const pending = await gate.submit(baseIntent());
    setNow(NOW + 24 * 3_600_000);
    const order = await gate.approve(pending.id);
    assert.equal(order.status, "expired");
    assert.equal(broker.placeCalls, 0);
  });

  it("expires a regular-hours approval at the scheduled close even if review began before it", async () => {
    const { gate, broker, setNow } = setup({ mode: "approve" });
    const pending = await gate.submit(baseIntent());
    assert.equal(pending.status, "pending_approval");
    broker.reviewOrder = async () => {
      setNow(Date.parse("2026-11-02T21:00:00Z")); // 16:00 ET.
      return "clean review just after close";
    };
    assert.equal((await gate.approve(pending.id)).status, "expired");
    assert.equal(broker.placeCalls, 0);
  });

  it("expires a regular-hours approval at a known early close before attempting a review", async () => {
    const { gate, broker, setNow } = setup({ mode: "approve" });
    const at = Date.parse("2026-11-27T16:00:00Z"); // 11:00 ET Black Friday.
    setNow(at);
    broker.quoteValue = { ...baseQuote(), at };
    const pending = await gate.submit(baseIntent());
    assert.equal(pending.status, "pending_approval");
    setNow(Date.parse("2026-11-27T18:00:00Z")); // 13:00 ET.
    assert.equal((await gate.approve(pending.id)).status, "expired");
    assert.equal(broker.reviewCalls, 0);
    assert.equal(broker.placeCalls, 0);
  });

  it("persists the drawdown latch when the breaker trips", async () => {
    const { gate, store, broker } = setup({ mode: "auto" });
    store.markEquity(NOW, "2026-11-02", 99_500);
    store.markEquity(NOW, "2026-11-01", 101_000);
    broker.snapshotValue = { ...baseSnapshot(), equity: 90_000 };
    const order = await gate.submit(baseIntent());
    assert.equal(order.status, "rejected_risk");
    assert.ok(order.verdict.checks.some((c) => c.rule === "drawdown" && !c.ok));
    assert.equal(store.settings.drawdownHalted, true);
    assert.equal(store.settings.drawdownHaltedMonth, "2026-11");
    assert.ok(store.patchCalls >= 1);
  });

  it("clears the drawdown halt itself when the ET month changes", async () => {
    const { gate, store, broker, setNow } = setup({ mode: "auto" });
    store.settings = { ...store.settings, drawdownHalted: true, drawdownHaltedMonth: "2026-11" };
    // Monday 2026-12-01 10:05 ET, in the regular session of the next month.
    const dec1 = Date.UTC(2026, 11, 1, 15, 5, 0);
    setNow(dec1);
    broker.quoteValue = { ...broker.quoteValue, at: dec1 };
    const order = await gate.submit(baseIntent());
    assert.equal(order.status, "submitted");
    assert.equal(store.settings.drawdownHalted, false);
    assert.equal(store.settings.drawdownHaltedMonth, "2026-11");

    // The halts() path clears a stale halt the same way.
    store.settings = { ...store.settings, drawdownHalted: true, drawdownHaltedMonth: "2026-11" };
    const halts = await gate.halts();
    assert.ok(!halts.includes("drawdown"));
    assert.equal(store.settings.drawdownHalted, false);
  });

  it("stamps a legacy halt without a month instead of clearing it", async () => {
    const { gate, store } = setup({ mode: "auto" });
    store.settings = { ...store.settings, drawdownHalted: true, drawdownHaltedMonth: undefined };
    const order = await gate.submit(baseIntent());
    assert.equal(order.status, "rejected_risk");
    assert.ok(order.verdict.checks.some((c) => c.rule === "drawdown" && !c.ok));
    assert.equal(store.settings.drawdownHalted, true);
    assert.equal(store.settings.drawdownHaltedMonth, "2026-11");
  });

  it("records a user rejection with its reason", async () => {
    const { gate } = setup({ mode: "approve" });
    const pending = await gate.submit(baseIntent());
    const order = await gate.reject(pending.id, "thesis changed");
    assert.equal(order.status, "rejected_user");
    assert.equal(order.error, "thesis changed");
  });

  it("stores a rejected_risk order when market data throws", async () => {
    const failing = new FakeMarketData();
    failing.earningsError = "earnings feed down";
    const { gate, broker } = setup({ mode: "auto", market: failing });
    const order = await gate.submit(baseIntent());
    assert.equal(order.status, "rejected_risk");
    assert.ok(order.verdict.checks.some((c) => c.rule === "earnings_blackout" && !c.ok));
    assert.equal(broker.placeCalls, 0);
  });

  it("halts on the kill switch without calling the broker", async () => {
    const { gate, store, broker } = setup();
    store.settings = { ...store.settings, killSwitch: true };
    const halts = await gate.halts();
    assert.ok(halts.includes("kill_switch"));
    assert.equal(broker.snapshotCalls, 0);
    assert.equal(broker.quoteCalls, 0);
  });

  it("halts on fresh paper equity across day and month thresholds without an order, then clears on recovery", async () => {
    let equity = 96_500;
    const f = setup({ haltEquity: async () => equity });
    f.store.markEquity(NOW, "2026-11-01", 102_000);
    f.store.markEquity(NOW, "2026-11-02", 100_000);

    // 3.5% below the day's start, but only 5.4% below the month peak.
    assert.deepEqual(await f.gate.halts(), ["daily_loss"]);
    // 7.0% day loss and 8.8% drawdown from the month peak.
    equity = 93_000;
    assert.deepEqual(await f.gate.halts(), ["daily_loss", "drawdown"]);
    assert.equal(f.store.settings.drawdownHalted, false);
    assert.equal(f.store.patchCalls, 0);
    assert.equal(f.store.orders.size, 0);
    assert.equal(f.broker.snapshotCalls, 0);
    assert.equal(f.broker.reviewCalls, 0);
    assert.equal(f.broker.placeCalls, 0);

    equity = 100_100;
    assert.deepEqual(await f.gate.halts(), []);
  });
});

describe("replay earnings coverage", () => {
  function replayMarket(
    coverage: "historical_unavailable" | "price_only",
    options: { volume: number; earnings?: string },
  ) {
    const calls = { earnings: 0, volume: 0 };
    const market: MarketData = {
      earningsCoverage: coverage,
      history: async (symbol: string) => ({ symbol, bars: [], source: "fake", asOf: NOW }),
      nextEarnings: async () => {
        calls.earnings += 1;
        return options.earnings;
      },
      avgDollarVolume: async () => {
        calls.volume += 1;
        return options.volume;
      },
    };
    return { market, calls };
  }

  it("historical replay fails entries on earnings while liquidity still uses volume", async () => {
    const { market, calls } = replayMarket("historical_unavailable", { volume: 50_000_000 });
    const { gate, broker } = setup({ mode: "auto", market });
    const order = await gate.submit(baseIntent());
    assert.equal(order.status, "rejected_risk");
    assert.deepEqual(
      order.verdict.checks.filter((c) => !c.ok).map((c) => c.rule),
      ["earnings_blackout"],
    );
    const earnings = order.verdict.checks.find((c) => c.rule === "earnings_blackout");
    assert.equal(earnings?.ok, false);
    assert.match(earnings?.detail ?? "", /point-in-time earnings schedule unavailable/);
    const liquidity = order.verdict.checks.find((c) => c.rule === "liquidity");
    assert.equal(liquidity?.ok, true);
    assert.match(liquidity?.detail ?? "", /20-session average dollar volume \$50000000 vs floor \$20000000/);
    assert.equal(calls.earnings, 0);
    assert.equal(calls.volume, 1);
    assert.equal(broker.placeCalls, 0);
  });

  it("historical replay admits a liquid buy when the blackout is explicitly disabled", async () => {
    const { market, calls } = replayMarket("historical_unavailable", { volume: 75_000_000 });
    const { gate, broker, store } = setup({ mode: "auto", market });
    store.settings = { ...store.settings, risk: { ...store.settings.risk, earningsBlackoutDays: 0 } };
    const order = await gate.submit(baseIntent());
    assert.equal(order.status, "submitted", JSON.stringify(order.verdict.checks.filter((c) => !c.ok)));
    const earnings = order.verdict.checks.find((c) => c.rule === "earnings_blackout");
    assert.equal(earnings?.ok, true);
    assert.match(earnings?.detail ?? "", /earnings blackout is disabled \(0d\)/);
    const liquidity = order.verdict.checks.find((c) => c.rule === "liquidity");
    assert.equal(liquidity?.ok, true);
    assert.match(liquidity?.detail ?? "", /20-session average dollar volume \$75000000 vs floor \$20000000/);
    assert.equal(calls.earnings, 0);
    assert.equal(calls.volume, 1);
    assert.equal(broker.placeCalls, 1);
  });

  it("price-only replay admits a buy without evaluating earnings or calling the source", async () => {
    const { market, calls } = replayMarket("price_only", { volume: 60_000_000 });
    const { gate, broker, store } = setup({ mode: "auto", market });
    assert.ok(store.settings.risk.earningsBlackoutDays > 0);
    const order = await gate.submit(baseIntent());
    assert.equal(order.status, "submitted", JSON.stringify(order.verdict.checks.filter((c) => !c.ok)));
    const earnings = order.verdict.checks.find((c) => c.rule === "earnings_blackout");
    assert.equal(earnings?.ok, true);
    assert.match(earnings?.detail ?? "", /price-only replay: earnings blackout not evaluated/);
    assert.equal(calls.earnings, 0);
    assert.equal(calls.volume, 1);
    assert.equal(broker.placeCalls, 1);
  });

  it("historical replay leaves exits unaffected and skips the market lookups", async () => {
    const { market, calls } = replayMarket("historical_unavailable", { volume: 1_000_000 });
    const { gate, broker } = setup({ mode: "auto", market });
    const order = await gate.submit({ ...baseIntent(), side: "sell", quantity: 2, invalidationPrice: 160 });
    assert.equal(order.status, "submitted", JSON.stringify(order.verdict.checks.filter((c) => !c.ok)));
    assert.equal(order.verdict.isExit, true);
    assert.equal(order.verdict.checks.find((c) => c.rule === "earnings_blackout")?.ok, true);
    assert.equal(order.verdict.checks.find((c) => c.rule === "liquidity")?.ok, true);
    assert.equal(calls.earnings, 0);
    assert.equal(calls.volume, 0);
    assert.equal(broker.placeCalls, 1);
  });

  it("live entries still call the earnings source and honor the blackout", async () => {
    const market = new FakeMarketData();
    market.earningsValue = "2026-11-05";
    const { gate, broker } = setup({ mode: "auto", market });
    const order = await gate.submit(baseIntent());
    assert.equal(order.status, "rejected_risk");
    const earnings = order.verdict.checks.find((c) => c.rule === "earnings_blackout");
    assert.equal(earnings?.ok, false);
    assert.match(earnings?.detail ?? "", /entry blocked: AAPL reports earnings on 2026-11-05/);
    assert.equal(market.earningsCalls, 1);
    assert.equal(broker.placeCalls, 0);
  });
});

describe("identical-retry guard", () => {
  it("refuses an identical retry within 30 minutes without a new order and names the failed rules", async () => {
    const { gate, store, broker } = setup({ mode: "auto" });
    store.settings = { ...store.settings, killSwitch: true };
    const first = await gate.submit(baseIntent());
    assert.equal(first.status, "rejected_risk");
    assert.ok(first.verdict.checks.some((c) => c.rule === "kill_switch" && !c.ok));
    const snapshotCalls = broker.snapshotCalls;
    const retry = await gate.submit({ ...baseIntent() });
    assert.equal(retry.id, first.id);
    assert.equal(retry.status, "rejected_risk");
    assert.match(
      retry.error ?? "",
      /Identical to order order-1 rejected at \d{2}:\d{2} ET for kill_switch\. Change the input that failed instead of retrying\./,
    );
    assert.equal(store.orders.size, 1);
    assert.equal(broker.snapshotCalls, snapshotCalls);
  });

  it("evaluates a retry with a changed limit price normally", async () => {
    const { gate, store, broker } = setup({ mode: "auto" });
    store.settings = { ...store.settings, killSwitch: true };
    const first = await gate.submit(baseIntent());
    const changed = await gate.submit({ ...baseIntent(), limitPrice: 151 });
    assert.notEqual(changed.id, first.id);
    assert.equal(changed.status, "rejected_risk");
    assert.equal(changed.error, undefined);
    assert.equal(store.orders.size, 2);
    assert.equal(broker.snapshotCalls, 2);
  });

  it("treats a sub-cent price difference as the same order", async () => {
    const { gate, store, broker } = setup({ mode: "auto" });
    store.settings = { ...store.settings, killSwitch: true };
    const first = await gate.submit(baseIntent());
    const retry = await gate.submit({ ...baseIntent(), limitPrice: 150.004 });
    assert.equal(retry.id, first.id);
    assert.match(retry.error ?? "", /Identical to order order-1/);
    assert.equal(store.orders.size, 1);
    assert.equal(broker.snapshotCalls, 1);
  });

  it("evaluates an identical retry after 31 minutes normally", async () => {
    const { gate, store, broker, setNow } = setup({ mode: "auto" });
    store.settings = { ...store.settings, killSwitch: true };
    const first = await gate.submit(baseIntent());
    setNow(NOW + 31 * 60_000);
    const retry = await gate.submit({ ...baseIntent() });
    assert.notEqual(retry.id, first.id);
    assert.equal(retry.status, "rejected_risk");
    assert.equal(store.orders.size, 2);
    assert.equal(broker.snapshotCalls, 2);
  });

  it("blocks only the exact duplicate of a rejected exit", async () => {
    const { gate, store, broker } = setup({ mode: "auto" });
    store.settings = { ...store.settings, killSwitch: true };
    const exit = { ...baseIntent(), side: "sell" as const, quantity: 5, invalidationPrice: 160 };
    const first = await gate.submit(exit);
    assert.equal(first.status, "rejected_risk");
    const retry = await gate.submit({ ...exit });
    assert.equal(retry.id, first.id);
    assert.match(retry.error ?? "", /Identical to order/);
    assert.equal(store.orders.size, 1);
    const snapshotCalls = broker.snapshotCalls;
    const changedQty = await gate.submit({ ...exit, quantity: 6 });
    assert.notEqual(changedQty.id, first.id);
    assert.equal(broker.snapshotCalls, snapshotCalls + 1);
  });
});

describe("system one entry review", () => {
  const concern = async () => ({ rule: "system_one", ok: false, detail: "concern: supported 0.10" });
  const passing = async () => ({ rule: "system_one", ok: true, detail: "clear" });

  it("appends a passing system_one check and still places the order", async () => {
    const { gate, broker } = setup({ mode: "auto", entryReview: passing });
    const order = await gate.submit(baseIntent());
    assert.equal(order.status, "submitted");
    assert.equal(order.verdict.checks.at(-1)?.rule, "system_one");
    assert.equal(broker.placeCalls, 1);
  });

  it("rejects an engine-approved entry when the review fails its check, naming it", async () => {
    const { gate, broker } = setup({ mode: "auto", systemOne: { enabled: true, gate: "block" }, entryReview: concern });
    const order = await gate.submit(baseIntent());
    assert.equal(order.status, "rejected_risk");
    assert.equal(order.verdict.approved, false);
    assert.deepEqual(order.verdict.checks.filter((c) => !c.ok).map((c) => c.rule), ["system_one"]);
    assert.equal(broker.placeCalls, 0);
  });

  it("skips the review when disabled or when the gate is off", async () => {
    for (const systemOne of [{ enabled: false, gate: "block" as const }, { enabled: true, gate: "off" as const }]) {
      let calls = 0;
      const { gate } = setup({ mode: "auto", systemOne, entryReview: async () => { calls += 1; return concern(); } });
      const order = await gate.submit(baseIntent());
      assert.equal(order.status, "submitted");
      assert.equal(calls, 0);
    }
  });

  it("never reviews exits", async () => {
    let calls = 0;
    const { gate } = setup({ mode: "auto", systemOne: { enabled: true, gate: "block" }, entryReview: async () => { calls += 1; return concern(); } });
    const sell = { ...baseIntent(), side: "sell" as const, quantity: 2, invalidationPrice: 160 };
    const order = await gate.submit(sell);
    assert.equal(calls, 0);
    assert.ok(order.verdict.checks.every((c) => c.rule !== "system_one"));
  });

  it("fails open when the review throws", async () => {
    const { gate } = setup({ mode: "auto", systemOne: { enabled: true, gate: "block" }, entryReview: async () => { throw new Error("boom"); } });
    const order = await gate.submit(baseIntent());
    assert.equal(order.status, "submitted");
  });

  it("cannot approve an entry the engine rejected, and does not call the model for it", async () => {
    let calls = 0;
    const { gate } = setup({ mode: "auto", entryReview: async () => { calls += 1; return passing(); } });
    const order = await gate.submit({ ...baseIntent(), quantity: 100_000 });
    assert.equal(order.status, "rejected_risk");
    assert.equal(calls, 0);
  });
});

describe("crypto protection rests natively at Robinhood", () => {
  function cryptoSetup() {
    const f = liveSetup();
    f.broker.snapshotValue = { ...baseSnapshot(), equity: 1235, cash: 665, buyingPower: 665, cryptoBuyingPower: 665, settledCash: undefined,
      positions: [{ symbol: "BTC-USD", quantity: 0.0005, sharesAvailableForSells: 0.0005, averageCost: 80_000, marketValue: 40, unrealizedPnl: 0, sector: "Crypto" }] };
    f.broker.quoteValue = { ...baseQuote(), symbol: "BTC-USD", bid: 79_300, ask: 80_800, last: 80_050 };
    const base = { ...baseIntent(), symbol: "BTC-USD", side: "sell" as const, quantity: 0.0005, limitPrice: 79_400, invalidationPrice: 85_000, timeInForce: "gtc" as const,
      expectedGainPct: 15, expectedLossPct: 6, estimatedCostPct: 2, probabilityWin: 0.6, timeStopDate: "2026-11-20" };
    return { ...f, base };
  }

  it("sends a fractional crypto stop to the broker instead of holding it", async () => {
    const { gate, broker, base } = cryptoSetup();
    const order = await gate.submit({ ...base, orderType: "stop_limit", stopPrice: 79_000, limitPrice: 78_500 });
    assert.equal(order.status, "submitted", JSON.stringify(order.verdict.checks.filter((c) => !c.ok)));
    assert.equal(broker.placeCalls, 1);
  });

  it("submits above-cap BTC protective stops and full exits through the gate", async () => {
    for (const orderType of ["limit", "stop_limit"] as const) {
      const { gate, broker, store, base } = cryptoSetup();
      store.settings.crypto.maxOrderNotionalUsd = 40;
      broker.snapshotValue.positions[0] = { symbol: "BTC-USD", quantity: 0.0006, sharesAvailableForSells: 0.0006, averageCost: 80_000, marketValue: 48, unrealizedPnl: 0 };
      const intent = orderType === "limit"
        ? { ...base, quantity: 0.0006, orderType }
        : { ...base, quantity: 0.0006, orderType, stopPrice: 79_000, limitPrice: 78_500 };
      const order = await gate.submit(intent);
      assert.equal(order.status, "submitted", JSON.stringify(order.verdict.checks.filter((c) => !c.ok)));
      assert.equal(order.verdict.isExit, true);
      assert.equal(order.verdict.maxQuantity, undefined);
      assert.equal(broker.reviewCalls, 1);
      assert.equal(broker.placeCalls, 1);
      assert.equal(broker.lastPlaced?.quantity, 0.0006);
    }
  });

  it("cancels the resting crypto stop before an exit by limit", async () => {
    const { gate, broker, cancellations, base } = cryptoSetup();
    const stop = await gate.submit({ ...base, orderType: "stop_limit", stopPrice: 79_000, limitPrice: 78_500 });
    const exit = await gate.submit({ ...base, orderType: "limit" });
    assert.equal(exit.status, "submitted", JSON.stringify(exit.verdict.checks.filter((c) => !c.ok)));
    assert.deepEqual(cancellations, [stop.id].map(() => stop.brokerOrderId));
    assert.equal(broker.placeCalls, 2);
  });
});
