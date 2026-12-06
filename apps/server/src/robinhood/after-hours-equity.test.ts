import assert from "node:assert/strict";
import { test } from "node:test";
import { StreamableHttpTransport, type Tool } from "@earendil-works/pi-mcp";
import type { OrderRecord } from "@rh/shared";
import { createNyseCalendar, equityExtendedSession } from "../risk/calendar.ts";
import { createAfterHoursEquityAdapter, createEquityPlacementDispatch } from "./after-hours-equity.ts";

const now = Date.parse("2026-12-07T02:30:00Z");
const session = equityExtendedSession(createNyseCalendar().clock(now))!;
const ticket: OrderRecord = {
  id: "locally-generated-order-reference", createdAt: now, updatedAt: now, status: "pending_approval",
  intent: {
    symbol: "SPY", side: "sell", quantity: 2, orderType: "limit", limitPrice: 501.25,
    timeInForce: "day", invalidationPrice: 515, timeStopDate: "2026-12-11",
    thesis: "Trim a previously held ETF position after its planned allocation changed.", probabilityWin: 0.6,
    expectedGainPct: 10, expectedLossPct: 4, estimatedCostPct: 0.5, evidence: ["Broker venue bid and ask"],
  },
  verdict: { approved: true, isExit: true, checks: [] },
};

function fixture() {
  let account = "synthetic-dedicated-account";
  let book: Record<string, unknown> = {
    symbol: "SPY", bid_price: "501.24", ask_price: "501.26",
    venue_bid_time: "2026-12-07T02:29:58Z", venue_ask_time: "2026-12-07T02:29:59Z",
    last_trade_price: "501.40", venue_last_trade_time: "2026-12-04T20:59:59Z",
    last_non_reg_trade_price: "501.25", venue_last_non_reg_trade_time: "2026-12-07T02:29:57Z",
  };
  let eligibility: Record<string, unknown> = { symbol: "SPY", state: "active", tradeable: true, all_day_tradability: "tradable" };
  let heldBidAt = "2026-12-07T02:29:58Z";
  let differentHolding = false;
  let review: Record<string, unknown> = { customer_approval_required: false, order_checks: [] };
  let brokerOrder: Record<string, unknown> = {
    id: "real-order-id-in-fixture", state: "partially_filled_rest_cancelled", symbol: "SPY", side: "sell", type: "limit",
    market_hours: "all_day_hours", time_in_force: "gfd", price: "501.25", quantity: "2.000000",
    cumulative_quantity: "1.000000", average_price: "501.250000", stop_price: null,
  };
  const keys = ["account_number", "symbol", "side", "type", "quantity", "limit_price", "time_in_force", "market_hours"];
  const tool = (name: string, fields: string[]): Tool => ({
    name,
    inputSchema: { type: "object", properties: Object.fromEntries(fields.map((key) => [key, { type: "string" }])),
      required: keys, additionalProperties: false },
  });
  const tools = [tool("review_equity_order", keys), tool("place_equity_order", [...keys, "ref_id"])];
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const adapter = createAfterHoursEquityAdapter(() => ({
    tools,
    async read(name, args) {
      calls.push({ name, args });
      switch (name) {
        case "get_accounts": return { accounts: [{ account_number: account, agentic_allowed: true, unsettled_funds: "1.00" }] };
        case "get_portfolio": return { total_value: "2500", cash: "20", pending_deposits: "5.00",
          buying_power: { buying_power: "25", unleveraged_buying_power: "17.50" } };
        case "get_equity_positions": return { positions: [
          { symbol: differentHolding ? "AAPL" : "SPY", quantity: "4.5", average_buy_price: "478", shares_available_for_sells: "2" },
        ] };
        case "get_equity_tradability": return { results: [eligibility] };
        case "get_equity_quotes": return { results: Array.isArray(args.symbols) && args.symbols.includes("AAPL")
          ? [{ quote: { ...book, symbol: "AAPL", venue_bid_time: heldBidAt } }] : [{ quote: book }] };
        case "review_equity_order": return review;
        case "get_equity_orders": return { orders: args.state_group === "open" ? [] : [brokerOrder] };
        case "get_advanced_orders": return { advanced_orders: [] };
        default: throw new Error("Unexpected call in the read-only broker fixture");
      }
    },
    async place(args, check) {
      check();
      calls.push({ name: "place_equity_order", args });
      return { order: { id: "real-order-id-in-fixture" } };
    },
  }), { now: () => now });
  return {
    adapter, calls, book,
    updateBook: (patch: Record<string, unknown>) => { book = { ...book, ...patch }; },
    updateEligibility: (patch: Record<string, unknown>) => { eligibility = { ...eligibility, ...patch }; },
    updateReview: (value: Record<string, unknown>) => { review = value; },
    updateOrder: (patch: Record<string, unknown>) => { brokerOrder = { ...brokerOrder, ...patch }; },
    changeAccount: () => { account = "synthetic-different-account"; },
    setHeldBook: (value: string) => { differentHolding = true; heldBidAt = value; },
  };
}

test("uses the exact dedicated account for eligibility and sends only the ticket reviewed as all_day_hours", async () => {
  const { adapter, calls } = fixture();
  const facts = await adapter.facts("SPY", session);
  assert.equal(facts.quote.at, Date.parse("2026-12-07T02:29:58Z"));
  assert.deepEqual(calls.find((c) => c.name === "get_equity_tradability")?.args,
    { account_number: "synthetic-dedicated-account", symbols: ["SPY"] });
  assert.equal(facts.snapshot.positions[0]?.sharesAvailableForSells, 2);
  const reviewed = await adapter.review(ticket, facts.accountPin);
  assert.equal(await reviewed.place(() => {}), "real-order-id-in-fixture");
  await assert.rejects(reviewed.place(() => {}), /already been used/);
  const effects = calls.filter((c) => c.name.startsWith("review_") || c.name.startsWith("place_"));
  assert.equal(effects.length, 2);
  const request = { account_number: "synthetic-dedicated-account", symbol: "SPY", side: "sell", type: "limit", quantity: "2",
    limit_price: "501.25", time_in_force: "gfd", market_hours: "all_day_hours" };
  assert.deepEqual(effects[0], { name: "review_equity_order", args: request });
  assert.equal(effects[1]?.name, "place_equity_order");
  const { ref_id, ...sent } = effects[1]!.args;
  assert.equal(typeof ref_id, "string");
  assert.deepEqual(sent, request);
});

test("refuses missing, stale, future and out-of-phase venue book data without promoting old last prices", async () => {
  for (const patch of [
    { venue_bid_time: undefined }, { venue_ask_time: "2026-12-07T02:28:59Z" },
    { venue_bid_time: "2026-12-07T02:30:01Z" },
  ]) {
    const f = fixture();
    f.updateBook(patch);
    await assert.rejects(f.adapter.facts("SPY", session), /fresh venue-timestamped bid and ask/);
  }
  const f = fixture();
  await assert.rejects(f.adapter.facts("SPY", { ...session, openedAt: now - 1_000 }), /fresh venue-timestamped bid and ask/);
  f.updateBook({ bid_price: "502.00" });
  await assert.rejects(f.adapter.facts("SPY", session), /invalid quote|fresh venue-timestamped bid and ask/);
});

test("does not infer eligibility from fractional eligibility or accept an ambiguous review", async () => {
  const f = fixture();
  f.updateEligibility({ all_day_tradability: undefined, extended_hours_fractional_tradability: true });
  await assert.rejects(f.adapter.facts("SPY", session), /eligibility is not confirmed/);
  f.updateEligibility({ all_day_tradability: "tradable" });
  const { accountPin } = await f.adapter.facts("SPY", session);
  for (const review of [{}, { order_checks: [] }, { customer_approval_required: false, order_checks: null },
    { customer_approval_required: false, order_checks: {} }, { customer_approval_required: true, order_checks: [] },
    { customer_approval_required: false, order_checks: ["restriction"] }]) {
    f.updateReview(review);
    await assert.rejects(f.adapter.review(ticket, accountPin), /explicitly confirm|require resolution/);
  }
  assert.equal(f.calls.some((c) => c.name === "place_equity_order"), false);
});

test("does not re-round an owner price and does not send after account changes", async () => {
  const f = fixture();
  const { accountPin } = await f.adapter.facts("SPY", session);
  const differentPrice = { ...ticket, intent: { ...ticket.intent, limitPrice: 501.251 } };
  await assert.rejects(f.adapter.review(differentPrice, accountPin), /exact day-limit/);
  f.changeAccount();
  await assert.rejects(f.adapter.review(ticket, accountPin), /original dedicated Robinhood account/);
  assert.equal(f.calls.some((c) => c.name === "review_equity_order" || c.name === "place_equity_order"), false);
});

test("reconciles terminal partial fills only when the broker row still matches the exact reviewed sale", async () => {
  const f = fixture();
  const { accountPin } = await f.adapter.facts("SPY", session);
  const order = { ...ticket, brokerOrderId: "real-order-id-in-fixture", filledQuantity: 1 };
  assert.deepEqual(await f.adapter.state(order, accountPin),
    { status: "cancelled", filledQuantity: 1, averageFillPrice: 501.25 });
  f.updateOrder({ market_hours: "regular_hours" });
  await assert.rejects(f.adapter.state(order, accountPin), /does not match/);
  f.updateOrder({ market_hours: "all_day_hours", cumulative_quantity: "0" });
  await assert.rejects(f.adapter.state(order, accountPin), /inconsistent equity fill/);
  f.changeAccount();
  await assert.rejects(f.adapter.state(order, accountPin), /original dedicated Robinhood account/);
});

test("a managed buy uses only bounded settled cash and a current held-equity book for concentration", async () => {
  const f = fixture();
  f.setHeldBook("2026-12-07T02:29:58Z");
  const facts = await f.adapter.facts("SPY", session, undefined, "entry");
  assert.equal(facts.snapshot.settledCash, 14);
  assert.equal(facts.snapshot.positions[0]?.marketValue, 501.26 * 4.5);
  assert.equal(facts.snapshot.equity, 15 + 501.24 * 4.5);
  f.setHeldBook("2026-12-07T02:28:00Z");
  await assert.rejects(f.adapter.facts("SPY", session, undefined, "entry"), /fresh venue-timestamped bid and ask/);
});

test("explicit reconciliation also requires authoritative creation time for the supplied broker ID", async () => {
  const f = fixture();
  const { accountPin } = await f.adapter.facts("SPY", session);
  const order = { ...ticket, brokerOrderId: "real-order-id-in-fixture" };
  const bounds = { from: now - 10_000, until: now + 20_000 };
  await assert.rejects(f.adapter.state(order, accountPin, "all_day_hours", bounds), /placement window/);
  f.updateOrder({ created_at: "2026-12-07T02:25:00Z" });
  await assert.rejects(f.adapter.state(order, accountPin, "all_day_hours", bounds), /placement window/);
  f.updateOrder({ created_at: "2026-12-07T02:30:00Z" });
  assert.equal((await f.adapter.state(order, accountPin, "all_day_hours", bounds)).filledQuantity, 1);
});

test("the real MCP transport checks the permission after token retrieval and before HTTP dispatch", async () => {
  let active = true;
  let httpAttempts = 0;
  const wire = createEquityPlacementDispatch(async () => {
    httpAttempts++;
    return new Response("Unexpected HTTP call", { status: 500 });
  });
  const transport = new StreamableHttpTransport({
    url: "https://fixture.invalid/mcp",
    fetch: wire.fetch,
    authProvider: { async token() { active = false; return undefined; } },
  });
  const release = wire.arm("ref-1", () => { if (!active) throw new Error("not authorized after token lookup"); });
  await transport.start();
  try {
    await assert.rejects(transport.send({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "place_equity_order", arguments: { ref_id: "ref-1", market_hours: "all_day_hours" } },
    }), /not authorized after token lookup/);
    assert.equal(httpAttempts, 0);
  } finally { release(); await transport.close(); }
});

test("the transport cannot resend a scoped placement even after an HTTP authorization challenge", async () => {
  const redirects: Array<RequestInit["redirect"]> = [];
  let refreshes = 0;
  const wire = createEquityPlacementDispatch(async (_url, init) => {
    redirects.push(init?.redirect);
    return new Response("Unauthorized", { status: 401 });
  });
  const transport = new StreamableHttpTransport({
    url: "https://fixture.invalid/mcp",
    fetch: wire.fetch,
    authProvider: { async token() { return undefined; }, async onUnauthorized() { refreshes++; } },
  });
  const release = wire.arm("ref-1", () => {});
  await transport.start();
  try {
    await assert.rejects(transport.send({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "place_equity_order", arguments: { ref_id: "ref-1", market_hours: "all_day_hours" } },
    }), /No live review binding/);
    assert.deepEqual(redirects, ["error"]);
    assert.equal(refreshes, 1);
  } finally { release(); await transport.close(); }
});
