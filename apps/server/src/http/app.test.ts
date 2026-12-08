import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DEFAULT_SETTINGS, type OrderRecord } from "@rh/shared";
import { buildStatus, createApp, type AppDeps } from "./app.ts";
import { loadConfig } from "../config.ts";
import { createEventBus } from "../events.ts";
import { openStore } from "../db/store.ts";
import { createOrderGate } from "../risk/gate.ts";
import { createRiskExtension } from "../risk/tools.ts";
import { createNyseCalendar } from "../risk/calendar.ts";
import { createRobinhoodOptionAdapter } from "../robinhood/option-adapter.ts";
import type {
  AgentControl,
  Broker,
  Clock,
  EventBus,
  Logger,
  MarketCalendar,
  OrderGate,
  Store,
} from "../ports.ts";
import { TriggeredBuyCancelError } from "../ports.ts";

const NOW = new Date("2026-10-26T14:00:00Z").getTime();
const clock: Clock = { now: () => NOW };

const log: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => log,
};

function fakeStore(): Store & { settings: ReturnType<Store["getSettings"]> } {
  const state = {
    settings: structuredClone(DEFAULT_SETTINGS),
    journals: [] as ReturnType<Store["listJournal"]>,
    orders: [] as OrderRecord[],
  };
  return {
    settings: state.settings,
    getSettings: () => structuredClone(state.settings),
    patchSettings: (patch) => {
      state.settings = {
        ...state.settings,
        ...patch,
        risk: { ...state.settings.risk, ...(patch.risk ?? {}) },
        systemOne: { ...state.settings.systemOne, ...(patch.systemOne ?? {}) },
        crypto: { ...state.settings.crypto, ...(patch.crypto ?? {}) },
      };
      return structuredClone(state.settings);
    },
    addJournal: (entry) => {
      const full = { ...entry, id: "j1" };
      state.journals.push(full);
      return full;
    },
    listJournal: () => [...state.journals],
    addOrder: (order) => {
      const full = { ...order, id: "o1" };
      state.orders.push(full);
      return full;
    },
    updateOrder: (id, patch) => {
      const order = state.orders.find((o) => o.id === id);
      if (!order) throw new Error(`Order not found: ${id}`);
      return Object.assign(order, patch);
    },
    getOrder: (id) => state.orders.find((o) => o.id === id),
    listOrders: () => [...state.orders],
    ordersSince: (since) => state.orders.filter((o) => o.createdAt >= since),
    markEquity: () => {},
    equityMarks: () => ({}),
    equitySeries: () => [],
    saveReport: () => {},
    report: () => undefined,
    reports: () => [],
  };
}

const orderRecord: OrderRecord = {
  id: "order-1",
  createdAt: NOW,
  updatedAt: NOW,
  intent: {
    symbol: "SPY",
    side: "buy",
    quantity: 1,
    orderType: "limit",
    limitPrice: 500,
    timeInForce: "day",
    invalidationPrice: 490,
    timeStopDate: "2026-11-30",
    thesis: "Uptrend intact with room to the recent high.",
    probabilityWin: 0.55,
    expectedGainPct: 3,
    expectedLossPct: 2,
    estimatedCostPct: 0.05,
    evidence: ["price above 50-day average"],
  },
  verdict: { approved: true, isExit: false, checks: [] },
  status: "pending_approval",
};

function deps(overrides: Partial<AppDeps> = {}): AppDeps & {
  sent: string[];
  ran: string[];
  approved: string[];
  rejected: { id: string; reason?: string }[];
  callbackParams: URLSearchParams | undefined;
  seen: { params: URLSearchParams | undefined };
  bus: EventBus;
} {
  const sent: string[] = [];
  const ran: string[] = [];
  const approved: string[] = [];
  const rejected: { id: string; reason?: string }[] = [];
  const seen: { params: URLSearchParams | undefined } = { params: undefined };
  const bus = createEventBus();
  const agent: AgentControl = {
    status: () => ({ state: "idle", model: "test-model" }),
    sendMessage: async (text) => {
      sent.push(text);
    },
    runCycle: async (kind) => {
      ran.push(kind);
    },
    listMessages: async () => [],
  };
  const broker: Broker = {
    status: () => ({ state: "connected", tools: ["quote"] }),
    beginConnect: async () => "https://example.com/auth",
    completeConnect: async (params) => {
      seen.params = params;
    },
    disconnect: async () => {},
    snapshot: async () => {
      throw new Error("not connected");
    },
    quote: async () => {
      throw new Error("not connected");
    },
    reviewOrder: async () => "",
    placeOrder: async () => ({ brokerOrderId: "b1", raw: "" }),
    onChange: () => () => {},
  };
  const gate: OrderGate = {
    submit: async () => orderRecord,
    approve: async (id) => {
      approved.push(id);
      return orderRecord;
    },
    reject: async (id, reason) => {
      rejected.push({ id, reason });
      return { ...orderRecord, status: "rejected_user" };
    },
    halts: async () => [],
  };
  const calendar: MarketCalendar = {
    clock: (now) => ({
      now,
      session: "regular",
      isOpen: true,
      tradingDay: "2026-10-26",
      nextOpen: now,
      nextClose: now,
      earlyClose: false,
    }),
    etDate: () => "2026-10-26",
    tradingDaysBetween: () => 0,
  };
  const config = loadConfig({ PUBLIC_URL: "http://127.0.0.1:4520", WEB_DIR: "/nonexistent-web-dir" });
  return {
    sent,
    ran,
    approved,
    rejected,
    seen,
    callbackParams: undefined,
    bus,
    config,
    store: fakeStore(),
    agent,
    broker,
    gate,
    calendar,
    clock,
    scheduler: { next: () => ({ at: NOW + 1000, kind: "overnight" as const }) },
    getAccount: () => null,
    log,
    ...overrides,
  };
}

const CSRF = { "x-harness": "1" };

it("sends the exact reducing option close only after the owner approves it", async () => {
  const appDeps = deps();
  const calendar = createNyseCalendar();
  const id = "10000000-0000-0000-0000-000000000001";
  const chain = "20000000-0000-0000-0000-000000000002";
  const orderId = "30000000-0000-0000-0000-000000000003";
  const placed: Record<string, unknown>[] = [];
  const ownerInstruction = "Sell to close two of my SPY puts at $1.75.";
  appDeps.store.patchSettings({ mode: "auto", risk: { maxSpreadBps: 100 } });
  const gate = createOrderGate({
    ...appDeps, calendar,
    ownerMessagesSince: () => [{ id: "fixture-owner", at: NOW, text: ownerInstruction }],
    options: { closeOnly: true, ...createRobinhoodOptionAdapter({
      calendar, clock, store: appDeps.store, feeReservePerContractCents: 15,
      async call(name, args) {
        switch (name) {
          case "get_accounts": return { accounts: [{ agentic_allowed: true, account_number: "mcp-fixture", option_level: "option_level_2", unsettled_funds: "20.00" }] };
          case "get_option_instruments": return { instruments: [{ id, chain_id: chain, chain_symbol: "SPY", expiration_date: "2026-12-18",
            type: "put", strike_price: "500.00", trade_value_multiplier: "100", state: "active", tradability: "tradable", underlying_type: "equity" }] };
          case "get_option_chains": return { chains: [{ id: chain, symbol: "SPY", trade_value_multiplier: "100", cash_component: null, underlying_instruments: [{ symbol: "" }], can_open_position: true }] };
          case "get_option_quotes": return { results: [{ quote: { instrument_id: id, bid_price: "1.74", ask_price: "1.75", bid_size: 2, ask_size: 2, updated_at: new Date(NOW - 1000).toISOString() } }] };
          case "get_option_positions": return { positions: [{ option_id: id, type: "long", quantity: "2.0000", quantity_available_for_sells: "2.0000" }] };
          case "review_option_order": return { order_checks: [], customer_approval_required: false };
          case "place_option_order": {
            const claimed = appDeps.store.listOrders(1)[0];
            assert.equal(claimed?.status, "triggering");
            placed.push(args);
            return { customer_approval_required: false, order: { id: orderId } };
          }
          default: return assert.fail(`unexpected fixture call ${name}`);
        }
      },
    }) },
  });
  const app = createApp({ ...appDeps, gate });
  const tool = createRiskExtension({ ...appDeps, gate, calendar, optionTickets: "close-only", currentCycleId: () => undefined })
    .tools!.find((candidate) => candidate.name === "submit_order")!;
  const execute = tool.execute as (input: unknown, api: object, ctx: object) => Promise<{ details: { orderId: string; status: string } }>;
  const proposal = await execute({
    ...orderRecord.intent, side: "sell", quantity: 2, limitPrice: 1.75, ownerInstruction,
    longOption: { instrumentId: id, symbol: "SPY", strikeCents: 50_000, expiration: "2026-12-18", contractType: "put", side: "sell-to-close", contracts: 2, limitCents: 175 },
  }, {}, {});
  assert.equal(proposal.details.status, "pending_approval");
  assert.equal(placed.length, 0);
  const route = `/api/orders/${proposal.details.orderId}/approve`;
  assert.equal((await app.request(route, { method: "POST" })).status, 403);
  assert.equal(placed.length, 0);
  const result = await app.request(route, { method: "POST", headers: CSRF });
  assert.equal(result.status, 200);
  const record = await result.json() as OrderRecord;
  assert.equal(record.status, "submitted");
  assert.equal(record.brokerOrderId, orderId);
  assert.equal(record.intent.longOption?.limitCents, 175);
  assert.equal(placed.length, 1);
  const { ref_id, ...args } = placed[0]!;
  assert.match(String(ref_id), /^[a-f0-9]{64}$/);
  assert.deepEqual(args, { account_number: "mcp-fixture", legs: [{ option_id: id, side: "sell", position_effect: "close", ratio_quantity: 1 }],
    type: "limit", quantity: "2", price: "1.75", time_in_force: "gfd", market_hours: "regular_hours" });
  await app.request(route, { method: "POST", headers: CSRF });
  assert.equal(placed.length, 1);
});

it("a live-style close-only adapter never authorizes opening an option", async () => {
  const appDeps = deps();
  const gate = createOrderGate({
    ...appDeps,
    options: {
      closeOnly: true,
      facts: async () => assert.fail("opening must fail before broker reads"),
      review: async () => assert.fail("opening must not review"),
      cancel: async () => assert.fail("opening must not cancel"),
      reconcile: async () => assert.fail("opening must not reconcile"),
    },
  });
  const proposed = await gate.submit({
    ...orderRecord.intent, quantity: 2, limitPrice: 1.75,
    longOption: { instrumentId: "10000000-0000-0000-0000-000000000001", symbol: "SPY",
      expiration: "2026-12-18", strikeCents: 50_000, contractType: "put", contracts: 2, limitCents: 175, side: "buy-to-open" },
  });
  assert.equal(proposed.status, "rejected_risk");
  assert.equal(proposed.verdict.checks[0]?.rule, "options_close_only");
});

const XSP_INSTRUMENT = "10000000-0000-0000-0000-000000000011";
const XSP_CHAIN = "20000000-0000-0000-0000-000000000012";
const XSP_BROKER_ORDER = "30000000-0000-0000-0000-000000000013";
const XSP_EXPIRY = "2026-11-20";
const XSP_EXIT_REVIEW = "2026-11-19";

const xspTicket = {
  instrumentId: XSP_INSTRUMENT, symbol: "XSP", strikeCents: 68_000, expiration: XSP_EXPIRY,
  contractType: "put" as const, side: "buy-to-open" as const, contracts: 1, limitCents: 175,
};

const xspIntent = {
  ...orderRecord.intent, symbol: "XSP", side: "buy" as const, quantity: 1, limitPrice: 1.75,
  invalidationPrice: 1.2, timeStopDate: XSP_EXIT_REVIEW,
  thesis: "Cash-settled XSP put keeps premium risk fixed while the index holds its 50-day average.",
  probabilityWin: 0.65, expectedGainPct: 20, expectedLossPct: 6, estimatedCostPct: 3,
  evidence: ["fixture quote: XSP put bid 1.74 ask 1.75 with displayed size"],
};

const XSP_LEGS = [{ option_id: XSP_INSTRUMENT, side: "buy", position_effect: "open", ratio_quantity: 1 }];
const XSP_REVIEW_ARGS = {
  account_number: "mcp-fixture", legs: XSP_LEGS,
  type: "limit", quantity: "1", price: "1.75", time_in_force: "gfd", market_hours: "regular_hours",
};
const XSP_PLACEMENT_ARGS = {
  account_number: "mcp-fixture", legs: XSP_LEGS,
  type: "limit", quantity: "1", price: "1.75", time_in_force: "gfd", market_hours: "regular_hours",
};

type XspBrokerFixture = {
  mode?: "auto" | "approve" | "off";
  quoteAgeMs?: number;
  approvalRequired?: boolean;
  alerts?: Record<string, unknown>[];
  positions?: Record<string, unknown>[];
  workingOrders?: Record<string, unknown>[];
  onReview?: (store: Store) => void;
  store?: Store;
  placeResponse?: Record<string, unknown>;
  optionOrderPage?: (args: Record<string, unknown>) => Record<string, unknown>;
  approvalRead?: (args: Record<string, unknown>) => Record<string, unknown>;
};

function xspFixture(fixture: XspBrokerFixture = {}) {
  const appDeps = deps(fixture.store ? { store: fixture.store } : {});
  const calendar = createNyseCalendar();
  appDeps.store.patchSettings({ mode: fixture.mode ?? "auto", risk: { maxSpreadBps: 100 } });
  const placed: Record<string, unknown>[] = [];
  const reviewed: Record<string, unknown>[] = [];
  const brokerCalls: string[] = [];
  const gate = createOrderGate({
    ...appDeps,
    calendar,
    options: {
      xspOpenOnly: true,
      ...createRobinhoodOptionAdapter({
        calendar, clock, store: appDeps.store, feeReservePerContractCents: 4, allowXspOpen: true,
        async call(name, args) {
          brokerCalls.push(name);
          switch (name) {
            case "get_accounts":
              return { accounts: [{ agentic_allowed: true, account_number: "mcp-fixture", option_level: "option_level_2", unsettled_funds: "20.00" }] };
            case "get_option_instruments":
              return { instruments: [{ id: XSP_INSTRUMENT, chain_id: XSP_CHAIN, chain_symbol: "XSP", expiration_date: XSP_EXPIRY,
                type: "put", strike_price: "680.00", trade_value_multiplier: "100", state: "active", tradability: "tradable", underlying_type: "index" }] };
            case "get_option_chains":
              return { chains: [{ id: XSP_CHAIN, symbol: "XSP", trade_value_multiplier: "100", cash_component: null,
                settle_on_open: false, underlying_instruments: [], can_open_position: true }] };
            case "get_option_quotes":
              return { results: [{ quote: { instrument_id: XSP_INSTRUMENT, bid_price: "1.74", ask_price: "1.75",
                bid_size: 2, ask_size: 2, updated_at: new Date(NOW - (fixture.quoteAgeMs ?? 1000)).toISOString() } }] };
            case "get_portfolio":
              return { total_value: "100000.00", cash: "100000.00", pending_deposits: "0.00",
                buying_power: { unleveraged_buying_power: "100000.00" } };
            case "get_option_positions":
              return { positions: fixture.positions ?? [] };
            case "get_option_orders":
              return fixture.optionOrderPage?.(args) ?? { orders: fixture.workingOrders ?? [] };
            case "get_trade_approvals":
              return fixture.approvalRead?.(args) ?? assert.fail("unexpected trade approval lookup");
            case "review_option_order":
              reviewed.push(args);
              fixture.onReview?.(appDeps.store);
              return { order_checks: fixture.alerts ?? [], customer_approval_required: fixture.approvalRequired ?? false };
            case "place_option_order": {
              assert.equal(appDeps.store.listOrders(1)[0]?.status, "triggering");
              placed.push(args);
              return fixture.placeResponse ?? { customer_approval_required: false, order: { id: XSP_BROKER_ORDER } };
            }
            default: return assert.fail(`unexpected fixture call ${name}`);
          }
        },
      }),
    },
  });
  const app = createApp({ ...appDeps, gate });
  const tool = createRiskExtension({ ...appDeps, gate, calendar, optionTickets: "xsp", currentCycleId: () => undefined })
    .tools!.find((candidate) => candidate.name === "submit_order")!;
  const execute = tool.execute as (input: unknown, api: object, ctx: object) => Promise<{ details: { orderId: string; status: string } }>;
  async function submit(overrides: Record<string, unknown> = {}) {
    const proposal = await execute({ ...xspIntent, longOption: xspTicket, ...overrides }, {}, {});
    const record = appDeps.store.getOrder(proposal.details.orderId);
    assert.ok(record, "the gate persists every submitted ticket");
    return { proposal, record };
  }
  return { appDeps, app, gate, placed, reviewed, brokerCalls, submit };
}

it("XSP auto entry sends the exact reviewed day limit once without an owner instruction or approve tap", async () => {
  const fx = xspFixture();
  const { proposal, record } = await fx.submit();
  assert.equal(proposal.details.status, "submitted");
  assert.deepEqual(fx.reviewed, [XSP_REVIEW_ARGS]);
  assert.equal(fx.placed.length, 1);
  const { ref_id, ...placement } = fx.placed[0]!;
  assert.match(String(ref_id), /^[a-f0-9]{64}$/);
  assert.deepEqual(placement, XSP_PLACEMENT_ARGS);
  assert.equal(record.status, "submitted");
  assert.equal(record.brokerOrderId, XSP_BROKER_ORDER);
  assert.equal(record.intent.ownerInstruction, undefined);
});

it("XSP retains Robinhood's private approval receipt across restart and adopts only the matching paginated broker order", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "longbow-option-receipt-")), "app.sqlite");
  const approvalId = "e06a9f0a-f76e-4fa9-abaa-1b8ad7226c22";
  const first = xspFixture({ store: openStore(path, clock),
    placeResponse: { customer_approval_required: true, approval_id: approvalId } });
  const { record } = await first.submit();
  assert.equal(record.status, "triggering");
  assert.equal(record.brokerOrderId, undefined);
  assert.equal(first.placed.length, 1);
  assert.doesNotMatch(JSON.stringify(await (await first.app.request("/api/orders")).json()), /e06a9f0a|mcp-fixture/);

  const reopened = openStore(path, clock);
  const next = xspFixture({ store: reopened, optionOrderPage(args) {
    assert.equal(args.account_number, "mcp-fixture");
    assert.equal(args.agent_initiated, true);
    return args.cursor === undefined
      ? { orders: [], next: "page-two" }
      : { orders: [{ id: XSP_BROKER_ORDER, ref_id: approvalId, legs: XSP_LEGS,
        quantity: "1", price: "1.75", state: "filled", processed_quantity: "1", average_price: "1.74" }] };
  } });
  await next.gate.sync();
  const filled = reopened.getOrder(record.id);
  assert.equal(filled?.status, "filled");
  assert.equal(filled.brokerOrderId, XSP_BROKER_ORDER);
  assert.equal(filled.filledQuantity, 1);
  assert.equal(filled.averageFillPrice, 1.74);
  assert.equal(filled.error, undefined);
  assert.equal(next.placed.length, 0);
});

it("an exact declined Robinhood approval closes the attempt without fabricating an order", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "longbow-option-decline-")), "app.sqlite");
  const approvalId = "e06a9f0a-f76e-4fa9-abaa-1b8ad7226c22";
  const fx = xspFixture({ store: openStore(path, clock),
    placeResponse: { customer_approval_required: true, approval_id: approvalId },
    approvalRead(args) {
      assert.deepEqual(args, { account_number: "mcp-fixture", approval_ids: [approvalId] });
      return { approvals: [{ id: approvalId, asset_class: "option", state: "declined" }] };
    },
  });
  const { record } = await fx.submit();
  assert.equal(record.status, "triggering");
  await fx.gate.sync();
  const declined = fx.appDeps.store.getOrder(record.id);
  assert.equal(declined?.status, "cancelled");
  assert.equal(declined.brokerOrderId, undefined);
  assert.equal(declined.filledQuantity, undefined);
  assert.match(declined.error ?? "", /approval declined/);
  assert.equal(fx.placed.length, 1);
});

it("XSP approve entry reviews and places only after the CSRF-protected owner tap", async () => {
  const fx = xspFixture({ mode: "approve" });
  const { proposal } = await fx.submit();
  assert.equal(proposal.details.status, "pending_approval");
  assert.deepEqual(fx.reviewed, []);
  const route = `/api/orders/${proposal.details.orderId}/approve`;
  assert.equal((await fx.app.request(route, { method: "POST" })).status, 403);
  assert.equal(fx.placed.length, 0);
  const approved = await fx.app.request(route, { method: "POST", headers: CSRF });
  assert.equal(approved.status, 200);
  const submitted = await approved.json() as OrderRecord;
  assert.equal(submitted.status, "submitted");
  assert.equal(submitted.brokerOrderId, XSP_BROKER_ORDER);
  assert.deepEqual(fx.reviewed, [XSP_REVIEW_ARGS]);
  assert.equal(fx.placed.length, 1);
  const { ref_id, ...placement } = fx.placed[0]!;
  assert.match(String(ref_id), /^[a-f0-9]{64}$/);
  assert.deepEqual(placement, XSP_PLACEMENT_ARGS);
  await fx.app.request(route, { method: "POST", headers: CSRF });
  assert.equal(fx.placed.length, 1);
});

it("XSP auto entry never places when Robinhood requires approval or reports pre-trade alerts", async (t) => {
  const cases: Record<string, XspBrokerFixture> = {
    "customer approval required": { approvalRequired: true },
    "pre-trade alerts": { alerts: [{ check: "buying power" }] },
  };
  for (const [name, fixture] of Object.entries(cases)) {
    await t.test(name, async () => {
      const fx = xspFixture(fixture);
      const { record } = await fx.submit();
      assert.equal(record.status, "rejected_risk");
      assert.match(record.error ?? "", /prevented placement/);
      assert.deepEqual(fx.reviewed, [XSP_REVIEW_ARGS]);
      assert.equal(fx.placed.length, 0);
    });
  }
});

it("XSP auto entry refuses to advance on a broker position or working option order", async (t) => {
  const cases: Record<string, XspBrokerFixture> = {
    "existing position": { positions: [{ option_id: XSP_INSTRUMENT, type: "long", quantity: "1.0000", quantity_available_for_sells: "1.0000" }] },
    "working order": { workingOrders: [{ id: XSP_BROKER_ORDER, state: "queued" }] },
  };
  for (const [name, fixture] of Object.entries(cases)) {
    await t.test(name, async () => {
      const fx = xspFixture(fixture);
      const { record } = await fx.submit();
      assert.equal(record.status, "rejected_risk");
      assert.ok(record.verdict.checks.some((check) => check.rule === "options_capacity" && !check.ok));
      assert.deepEqual(fx.reviewed, []);
      assert.equal(fx.placed.length, 0);
    });
  }
});

it("XSP mode refuses openings for other products or more than one contract before any broker call", async () => {
  for (const [symbol, contracts] of [["SPY", 1], ["XSP", 2]] as const) {
    const fx = xspFixture();
    const order = await fx.gate.submit({ ...xspIntent, symbol, quantity: contracts, longOption: { ...xspTicket, symbol, contracts } });
    assert.equal(order.status, "rejected_risk");
    assert.equal(order.verdict.checks[0]?.rule, "options_xsp_only");
    assert.deepEqual(fx.brokerCalls, []);
  }
});

it("XSP mode never reaches broker review with a stale quote or while Off", async () => {
  for (const [fixture, rule] of [[{ quoteAgeMs: 120_001 }, "options_quote"], [{ mode: "off" }, "options_mode"]] as const) {
    const fx = xspFixture(fixture);
    const { record } = await fx.submit();
    assert.equal(record.status, "rejected_risk");
    assert.ok(record.verdict.checks.some((check) => check.rule === rule && !check.ok));
    assert.deepEqual(fx.reviewed, []);
    assert.deepEqual(fx.placed, []);
  }
});

it("XSP auto entry that loses auto mode during review waits for an owner tap", async () => {
  const fx = xspFixture({ onReview: (store) => store.patchSettings({ mode: "approve" }) });
  const { proposal } = await fx.submit();
  assert.equal(proposal.details.status, "pending_approval");
  assert.deepEqual(fx.reviewed, [XSP_REVIEW_ARGS]);
  assert.equal(fx.placed.length, 0);
  const route = `/api/orders/${proposal.details.orderId}/approve`;
  const approved = await fx.app.request(route, { method: "POST", headers: CSRF });
  assert.equal(approved.status, 200);
  assert.equal((await approved.json() as OrderRecord).status, "submitted");
  assert.equal(fx.reviewed.length, 2);
  assert.equal(fx.placed.length, 1);
  const { ref_id, ...placement } = fx.placed[0]!;
  assert.match(String(ref_id), /^[a-f0-9]{64}$/);
  assert.deepEqual(placement, XSP_PLACEMENT_ARGS);
});

it("logs failed mutations and unexpected errors without request bodies or query strings", async () => {
  const warnings: unknown[] = [];
  const errors: unknown[] = [];
  const logger: Logger = { ...log, warn: (msg, fields) => warnings.push({ msg, fields }), error: (msg, fields) => errors.push({ msg, fields }) };
  const d = deps({ log: logger });
  d.agent.sendMessage = async () => { throw new Error("message service unavailable"); };
  const app = createApp(d);
  const res = await app.request("/api/messages?token=private", {
    method: "POST", headers: { ...CSRF, "content-type": "application/json" }, body: JSON.stringify({ text: "private message" }),
  });
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: "internal error" });
  assert.deepEqual(errors, [{ msg: "HTTP request failed", fields: { method: "POST", path: "/api/messages", error: "message service unavailable" } }]);
  assert.deepEqual(warnings, [{ msg: "HTTP request rejected", fields: { method: "POST", path: "/api/messages", status: 500 } }]);
  const forbidden = await app.request("/api/cycles?secret=value", { method: "POST" });
  assert.equal(forbidden.status, 403);
  assert.deepEqual(warnings[1], { msg: "HTTP request rejected", fields: { method: "POST", path: "/api/cycles", status: 403 } });
});

describe("app CSRF and origin rules", () => {
  let d: ReturnType<typeof deps>;
  beforeEach(() => {
    d = deps();
  });

  it("rejects mutating requests without the header", async () => {
    const app = createApp(d);
    for (const init of [
      { method: "POST", url: "/api/cycles" },
      { method: "POST", url: "/api/messages" },
      { method: "PATCH", url: "/api/settings" },
    ]) {
      const res = await app.request(init.url, { method: init.method });
      assert.equal(res.status, 403, init.url);
    }
  });

  it("runs a manual cycle with the header", async () => {
    const app = createApp(d);
    const res = await app.request("/api/cycles", { method: "POST", headers: CSRF });
    assert.equal(res.status, 200);
    assert.deepEqual(d.ran, ["manual"]);
  });

  it("rejects a forged Origin even with the header", async () => {
    const app = createApp(d);
    const res = await app.request("/api/cycles", {
      method: "POST",
      headers: { ...CSRF, Origin: "http://evil.example:4520" },
    });
    assert.equal(res.status, 403);
  });

  it("accepts the configured PUBLIC_URL origin and host origins", async () => {
    const app = createApp(d);
    for (const origin of ["http://127.0.0.1:4520", "http://127.0.0.1:4520"]) {
      const res = await app.request("/api/cycles", { method: "POST", headers: { ...CSRF, Origin: origin } });
      assert.equal(res.status, 200, origin);
    }
  });

  it("accepts an origin listed in HARNESS_ORIGINS", async () => {
    const config = loadConfig({ WEB_DIR: "/nonexistent-web-dir", HARNESS_ORIGINS: "https://laptop.example.ts.net:8443" });
    const app = createApp({ ...d, config });
    const allowed = await app.request("/api/cycles", { method: "POST", headers: { ...CSRF, Origin: "https://laptop.example.ts.net:8443" } });
    assert.equal(allowed.status, 200);
    const other = await app.request("/api/cycles", { method: "POST", headers: { ...CSRF, Origin: "https://evil.example.ts.net:8443" } });
    assert.equal(other.status, 403);
  });

  it("leaves GET routes open without the header", async () => {
    const app = createApp(d);
    assert.equal((await app.request("/api/status")).status, 200);
    assert.equal((await app.request("/api/settings")).status, 200);
  });
});

describe("app routes", () => {
  let d: ReturnType<typeof deps>;
  beforeEach(() => {
    d = deps();
  });

  it("requires an exact cancel confirmation inside the peer and CSRF boundary and preserves all outcomes", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const confirmationId = "22222222-2222-4222-8222-22222222222a";
    const calls: string[][] = [];
    const order = { ...orderRecord, id, status: "submitted" as const };
    let result: "requested" | "unconfirmed" | "already_requested" | 409 | 503 = "requested";
    const gate: OrderGate = { ...d.gate, async cancelTriggeredBuy(id, confirmation) {
      calls.push([id, confirmation]);
      if (typeof result === "number") throw new TriggeredBuyCancelError(result, "No cancellation request sent.");
      return { order, outcome: result };
    } };
    const app = createApp({ ...d, gate });
    const req = (body: unknown, { pathId = id, headers = CSRF, address = "127.0.0.1" }: {
      pathId?: string; headers?: Record<string, string>; address?: string;
    } = {}) => app.request(`/api/orders/${pathId}/cancel-triggered-buy`, {
      method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body),
    }, { incoming: { socket: { remoteAddress: address } } });
    const confirmation = { confirmed: true, confirmationId: confirmationId.toUpperCase() };
    assert.equal((await req(confirmation, { headers: {} })).status, 403);
    assert.equal((await req(confirmation, { headers: { ...CSRF, Origin: "https://not-allowed.example" } })).status, 403);
    assert.equal((await req(confirmation, { address: "192.168.1.44" })).status, 403);
    assert.equal((await req(confirmation, { pathId: "invalid" })).status, 400);
    for (const invalid of [undefined, { confirmed: true }, { confirmed: false, confirmationId },
      { confirmed: "true", confirmationId }, { confirmed: true, confirmationId: "bad" }, { ...confirmation, order_id: id }]) {
      assert.equal((await req(invalid)).status, 400);
    }
    assert.deepEqual(calls, []);
    for (const next of ["requested", "unconfirmed", "already_requested"] as const) {
      result = next;
      const response = await req(confirmation, { address: "100.64.1.23" });
      assert.equal(response.status, 200);
      const body = await response.json() as { order: OrderRecord; outcome: string };
      assert.equal(body.outcome, next);
      assert.equal(body.order.status, "submitted", "transport outcomes cannot imply cancellation");
      assert.equal(body.order.id, id);
    }
    for (const status of [409, 503] as const) {
      result = status;
      assert.equal((await req(confirmation)).status, status);
    }
    assert.deepEqual(calls, Array.from({ length: 5 }, () => [id, confirmationId]));
    const unavailable = createApp(d);
    assert.equal((await unavailable.request(`/api/orders/${id}/cancel-triggered-buy`, {
      method: "POST", headers: { ...CSRF, "content-type": "application/json" }, body: JSON.stringify(confirmation),
    })).status, 503);
  });

  it("requires CSRF and explicit exact-ID attestation for read-only equity reconciliation", async () => {
    const brokerOrderId = "11111111-1111-4111-8111-111111111111";
    const calls: Array<[string, string]> = [];
    const gate: OrderGate = {
      ...d.gate,
      async reconcileEquity(id, ref) {
        calls.push([id, ref]);
        if (id !== "order-1") throw new Error("internal account reference must not leak");
        return { ...orderRecord, brokerOrderId: ref, status: "submitted" };
      },
    };
    const app = createApp({ ...d, gate });
    const req = (id: string, body: unknown, csrf = true) => app.request(`/api/orders/${id}/reconcile-equity`, {
      method: "POST", headers: { ...(csrf ? CSRF : {}), "content-type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal((await req("order-1", { brokerOrderId, confirmed: true }, false)).status, 403);
    assert.equal((await req("order-1", { brokerOrderId, confirmed: false })).status, 400);
    assert.equal((await req("order-1", { brokerOrderId: "not-an-id", confirmed: true })).status, 400);
    assert.equal(calls.length, 0);
    const accepted = await req("order-1", { brokerOrderId, confirmed: true });
    assert.equal(accepted.status, 200);
    assert.equal((await accepted.json() as OrderRecord).brokerOrderId, brokerOrderId);
    const declined = await req("other", { brokerOrderId, confirmed: true });
    assert.equal(declined.status, 409);
    assert.match(await declined.text(), /remains quarantined; do not resubmit/);
    assert.deepEqual(calls, [["order-1", brokerOrderId], ["other", brokerOrderId]]);
  });

  it("serves the published Android app and says plainly when there is none", async () => {
    const dataDir = mkdtempSync("/tmp/apk-test-");
    try {
      const app = createApp({ ...d, config: { ...d.config, DATA_DIR: dataDir } });
      assert.equal((await app.request("/download/longbow.apk")).status, 404);
      mkdirSync(join(dataDir, "downloads"));
      writeFileSync(join(dataDir, "downloads", "longbow.apk"), "PK-apk-bytes");
      const res = await app.request("/download/longbow.apk");
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "application/vnd.android.package-archive");
      assert.equal(await res.text(), "PK-apk-bytes");
      const latest = await app.request("/api/releases/latest");
      assert.equal(latest.headers.get("cache-control"), "no-store");
      assert.deepEqual(await latest.json(), { release: null });
      mkdirSync(join(dataDir, "downloads", "releases"));
      writeFileSync(join(dataDir, "downloads", "releases", "longbow-42.apk"), "new-apk");
      const release = { id: "release-1", version: "1", title: "Update", notes: "", publishedAt: 123,
        android: { versionCode: 42, versionName: "1", size: 7, sha256: "a".repeat(64) } };
      writeFileSync(join(dataDir, "downloads", "release.json"), JSON.stringify(release));
      assert.deepEqual(await (await app.request("/api/releases/latest")).json(), { release });
      assert.equal(await (await app.request("/download/longbow.apk")).text(), "new-apk");
      const immutable = await app.request("/download/releases/longbow-42.apk");
      assert.equal(await immutable.text(), "new-apk");
      assert.match(immutable.headers.get("cache-control")!, /immutable/);
      assert.equal((await app.request("/download/releases/longbow-042.apk")).status, 404);
      assert.equal((await app.request("/download/releases/longbow-2100000001.apk")).status, 404);
      writeFileSync(join(dataDir, "downloads", "release.json"), "{broken");
      assert.equal((await app.request("/api/releases/latest")).status, 503);
      assert.equal((await app.request("/download/longbow.apk")).status, 503);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("returns 400 on an invalid message body", async () => {
    const app = createApp(d);
    const res = await app.request("/api/messages", {
      method: "POST",
      headers: { ...CSRF, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: string }).error, /.+/);
  });

  it("sends a chat message", async () => {
    const app = createApp(d);
    const res = await app.request("/api/messages", {
      method: "POST",
      headers: { ...CSRF, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(d.sent, ["hello"]);
  });

  it("PATCHes settings with a partial risk object", async () => {
    const app = createApp(d);
    const res = await app.request("/api/settings", {
      method: "PATCH",
      headers: { ...CSRF, "Content-Type": "application/json" },
      body: JSON.stringify({ risk: { maxRiskPerTradePct: 2 }, mode: "off" }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as ReturnType<Store["getSettings"]>;
    assert.equal(body.risk.maxRiskPerTradePct, 2);
    assert.equal(body.risk.maxPositionPct, DEFAULT_SETTINGS.risk.maxPositionPct);
    assert.equal(body.mode, "off");
  });

  it("returns 400 on an invalid settings patch", async () => {
    const app = createApp(d);
    const res = await app.request("/api/settings", {
      method: "PATCH",
      headers: { ...CSRF, "Content-Type": "application/json" },
      body: JSON.stringify({ risk: { maxRiskPerTradePct: -5 } }),
    });
    assert.equal(res.status, 400);
  });

  it("serves a status snapshot with halts and next cycle", async () => {
    const app = createApp(d);
    const res = await app.request("/api/status");
    assert.equal(res.status, 200);
    const body = (await res.json()) as { agent: { state: string }; halts: unknown[]; settings: { mode: string } };
    assert.equal(body.agent.state, "idle");
    assert.deepEqual(body.halts, []);
    assert.equal(body.settings.mode, DEFAULT_SETTINGS.mode);
  });

  it("reports the scheduled overnight window without changing the regular-session clock", async () => {
    const calendar = createNyseCalendar();
    const now = Date.parse("2026-12-07T02:30:00Z"); // Sunday 21:30 ET
    const app = createApp(deps({ calendar, clock: { now: () => now } }));
    const body = await (await app.request("/api/status")).json() as {
      market: { isOpen: boolean; session: string }; stockNight: { tradingDay: string; openedAt: number; endsAt: number } | null;
    };
    assert.equal(body.market.isOpen, false);
    assert.equal(body.market.session, "closed");
    assert.deepEqual(body.stockNight, {
      tradingDay: "2026-12-07", openedAt: Date.parse("2026-12-07T01:00:00Z"),
      endsAt: Date.parse("2026-12-07T09:00:00Z"),
    });
    const weekend = createApp(deps({ calendar, clock: { now: () => Date.parse("2026-12-05T03:00:00Z") } }));
    const closed = await (await weekend.request("/api/status")).json() as { stockNight: { openedAt: number; endsAt: number } | null };
    assert.equal(closed.stockNight?.openedAt, Date.parse("2026-12-07T01:00:00Z"));
    assert.equal(closed.stockNight?.endsAt, Date.parse("2026-12-07T09:00:00Z"));
  });

  it("approves and rejects orders through the gate", async () => {
    const app = createApp(d);
    assert.equal((await app.request("/api/orders/order-1/approve", { method: "POST", headers: CSRF })).status, 200);
    assert.deepEqual(d.approved, ["order-1"]);
    const reject = await app.request("/api/orders/order-1/reject", {
      method: "POST",
      headers: { ...CSRF, "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "too big" }),
    });
    assert.equal(reject.status, 200);
    assert.deepEqual(d.rejected, [{ id: "order-1", reason: "too big" }]);
  });

  it("redirects the OAuth callback without echoing errors", async () => {
    const app = createApp(d);
    const ok = await app.request("/api/robinhood/callback?code=abc&state=xyz", { redirect: "manual" });
    assert.equal(ok.status, 302);
    assert.equal(ok.headers.get("location"), "/?robinhood=connected");
    assert.equal(d.seen.params?.get("code"), "abc");

    const badBrokerD = deps();
    badBrokerD.broker.completeConnect = async () => {
      throw new Error("secret-provider-stuff token=abc123");
    };
    const badApp = createApp(badBrokerD);
    const err = await badApp.request("/api/robinhood/callback?error=access_denied", { redirect: "manual" });
    assert.equal(err.status, 302);
    assert.equal(err.headers.get("location"), "/?robinhood=error");
    assert.ok(!(await err.text()).includes("abc123"));
  });

  it("returns a plain-text page when the web build is missing", async () => {
    const app = createApp(d);
    const res = await app.request("/");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/plain/);
    assert.match(await res.text(), /not built/i);
  });

  it("streams an initial status event over SSE", async () => {
    const app = createApp(d);
    const res = await app.request("/api/events");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = res.body?.getReader();
    assert.ok(reader);
    const decoder = new TextDecoder();
    let text = "";
    const deadline = Date.now() + 2000;
    while (!text.includes("\n\n") && Date.now() < deadline) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    await reader.cancel();
    assert.match(text, /^data: /);
    const first = JSON.parse(text.split("\n")[0]?.slice("data: ".length) ?? "{}") as { type: string };
    assert.equal(first.type, "status");
  });

  it("streams events while the initial status is still being built", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    d.gate.halts = async () => {
      started.resolve();
      await release.promise;
      return [];
    };
    const response = await createApp(d).request("/api/events");
    const reader = response.body!.getReader();
    await started.promise;
    const event = { type: "delta", text: "streaming" } as const;
    d.bus.publish(event);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("event was not delivered while status was pending")), 250); }),
      ]);
      assert.equal(new TextDecoder().decode(chunk.value), `data: ${JSON.stringify(event)}\n\n`);
    } finally {
      clearTimeout(timeout);
      release.resolve();
      await reader.cancel();
    }
  });

  it("does not replace a newer status with a delayed initial snapshot", async () => {
    const status = await buildStatus(d);
    const release = Promise.withResolvers<void>();
    d.gate.halts = async () => { await release.promise; return []; };
    const response = await createApp(d).request("/api/events");
    const reader = response.body!.getReader();
    const newer = { type: "status", status: { ...status, agent: { ...status.agent, state: "running" } } } as const;
    try {
      d.bus.publish(newer);
      assert.equal(new TextDecoder().decode((await reader.read()).value), `data: ${JSON.stringify(newer)}\n\n`);
      release.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      const delta = { type: "delta", text: "next" } as const;
      d.bus.publish(delta);
      assert.equal(new TextDecoder().decode((await reader.read()).value), `data: ${JSON.stringify(delta)}\n\n`);
    } finally {
      release.resolve();
      await reader.cancel();
    }
  });

  it("unsubscribes when disconnected before the initial status resolves", async () => {
    const release = Promise.withResolvers<void>();
    d.gate.halts = async () => { await release.promise; return []; };
    const bus = d.bus;
    let subscribers = 0;
    d.bus = {
      publish: (event) => bus.publish(event),
      subscribe: (listener) => {
        subscribers += 1;
        const off = bus.subscribe(listener);
        return () => { subscribers -= 1; off(); };
      },
    };
    const reader = (await createApp(d).request("/api/events")).body!.getReader();
    assert.equal(subscribers, 1);
    await reader.cancel();
    release.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(subscribers, 0);
  });
});

describe("settings change journaling", () => {
  function patch(body: unknown) {
    const app = createApp(d);
    return app.request("/api/settings", {
      method: "PATCH",
      headers: { ...CSRF, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  let d: ReturnType<typeof deps>;
  beforeEach(() => {
    d = deps();
  });

  it("journals a mode change and publishes a journal event", async () => {
    const seen: { type: string }[] = [];
    d.bus.subscribe((event) => {
      seen.push(event);
    });
    const res = await patch({ mode: "off" });
    assert.equal(res.status, 200);
    const journals = d.store.listJournal(100);
    assert.equal(journals.length, 1);
    assert.equal(journals[0]?.action, "none");
    assert.equal(journals[0]?.summary, "Settings changed: mode auto → off");
    assert.equal(journals[0]?.rationale, "Changed from the app.");
    assert.deepEqual(journals[0]?.evidence, []);
    assert.equal(journals[0]?.symbol, undefined);
    assert.equal(seen.filter((e) => e.type === "journal").length, 1);
  });

  it("names changed keys for watchlist and risk fields, with old and new values for the kill switch", async () => {
    const res = await patch({ watchlist: ["SPY"], risk: { maxPositionPct: 10 }, killSwitch: true });
    assert.equal(res.status, 200);
    const journals = d.store.listJournal(100);
    assert.equal(journals.length, 1);
    assert.equal(journals[0]?.summary, "Settings changed: killSwitch false → true, watchlist, risk.maxPositionPct");
  });

  it("does not journal a PATCH that changes nothing", async () => {
    const seen: { type: string }[] = [];
    d.bus.subscribe((event) => {
      seen.push(event);
    });
    assert.equal((await patch({})).status, 200);
    assert.equal((await patch({ mode: "auto" })).status, 200);
    assert.equal(d.store.listJournal(100).length, 0);
    assert.ok(!seen.some((e) => e.type === "journal"));
  });
});
