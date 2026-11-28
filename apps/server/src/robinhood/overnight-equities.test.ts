import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { MarketClock } from "@rh/shared";
import { stockNightSession } from "../market/stock-night.ts";
import { createNyseCalendar } from "../risk/calendar.ts";
import { etToMs } from "../scheduler/cycles.ts";
import { overnightEquityTools, readOvernightEquities } from "./overnight-equities.ts";

const calendar = createNyseCalendar();
const clockAt = (date: string, minutes: number): MarketClock => calendar.clock(etToMs(date, minutes));

describe("overnight stock window", () => {
  it("keeps the core 20:00-04:00 ET window before Nasdaq's announced launch", () => {
    const window = { tradingDay: "2026-12-04", openedAt: etToMs("2026-12-03", 20 * 60), endsAt: etToMs("2026-12-04", 4 * 60), nasdaqScheduled: false };
    assert.deepEqual(stockNightSession(clockAt("2026-12-03", 20 * 60)), window);
    assert.deepEqual(stockNightSession(clockAt("2026-12-04", 3 * 60 + 59)), window);
    assert.equal(stockNightSession(clockAt("2026-12-03", 19 * 60 + 59)), null);
    assert.equal(stockNightSession(clockAt("2026-12-04", 4 * 60)), null);
    assert.equal(stockNightSession(clockAt("2026-12-04", 19 * 60 + 59)), null);
  });

  it("flags Nasdaq from the December 6 launch and excludes the 03:55 ET handoff", () => {
    const eve = { tradingDay: "2026-12-07", openedAt: etToMs("2026-12-06", 20 * 60), endsAt: etToMs("2026-12-07", 4 * 60), nasdaqScheduled: false };
    assert.deepEqual(stockNightSession(clockAt("2026-12-06", 20 * 60)), eve);
    assert.deepEqual(stockNightSession(clockAt("2026-12-06", 20 * 60 + 59)), eve);
    assert.deepEqual(stockNightSession(clockAt("2026-12-06", 21 * 60)), { ...eve, nasdaqScheduled: true });
    assert.deepEqual(stockNightSession(clockAt("2026-12-07", 3 * 60 + 54)), { ...eve, nasdaqScheduled: true });
    assert.deepEqual(stockNightSession(clockAt("2026-12-07", 3 * 60 + 55)), eve);
    assert.equal(stockNightSession(clockAt("2026-12-06", 19 * 60 + 59)), null);
    assert.equal(stockNightSession(clockAt("2026-12-07", 4 * 60)), null);
  });

  it("stays closed on Friday night, the weekend, and before a holiday-shifted trading day", () => {
    assert.equal(stockNightSession(clockAt("2026-12-04", 22 * 60)), null);
    assert.equal(stockNightSession(clockAt("2026-12-05", 2 * 60)), null);
    assert.equal(stockNightSession(clockAt("2026-12-06", 12 * 60)), null);
    assert.equal(stockNightSession(clockAt("2026-11-25", 22 * 60)), null);
    assert.deepEqual(stockNightSession(clockAt("2026-11-26", 21 * 60)), {
      tradingDay: "2026-11-27", openedAt: etToMs("2026-11-26", 20 * 60), endsAt: etToMs("2026-11-27", 4 * 60), nasdaqScheduled: false,
    });
  });
});

describe("overnight equity read", () => {
  const now = etToMs("2026-12-07", 2 * 60 + 30);
  const symbols = ["SPY", "QQQ", "TSLA", "IWM"];
  const at = (offsetMs: number) => new Date(now + offsetMs).toISOString();
  const tradability = [
    { symbol: "SPY", state: "active", tradeable: true, all_day_tradability: "tradable" },
    { symbol: "QQQ", state: "active", tradeable: true, all_day_tradability: "tradable" },
    { symbol: "IWM", state: "active", tradeable: true, all_day_tradability: "untradable" },
  ];
  const quoteRow = (symbol: string, bid: string, ask: string, bidAt: string, askAt: string) => ({ quote: {
    symbol, bid_price: bid, ask_price: ask, venue_bid_time: bidAt, venue_ask_time: askAt,
    last_trade_price: "678.4", venue_last_trade_time: "2026-12-04T21:00:00Z",
  } });
  const quotes = [
    quoteRow("SPY", "678.12", "678.20", at(-30_000), at(-10_000)),
    quoteRow("QQQ", "560.10", "560.18", at(-300_000), at(-290_000)),
    quoteRow("TSLA", "430.00", "430.10", at(-20_000), at(-20_000)),
    quoteRow("IWM", "245.00", "245.10", at(-20_000), at(-20_000)),
  ];

  it("reads only the fixed account, tradability, and quotes, and never turns stale or unknown data into a quote", async () => {
    const calls: { name: string; input: Record<string, unknown> }[] = [];
    const read = async (name: string, input: Record<string, unknown>) => {
      calls.push({ name, input });
      if (name === "get_accounts") return { accounts: [
        { account_number: "personal", agentic_allowed: false },
        { account_number: "dedicated-mcp", agentic_allowed: true },
      ] };
      return name === "get_equity_tradability" ? { results: tradability } : { results: quotes };
    };
    const result = await readOvernightEquities(symbols, read, () => clockAt("2026-12-07", 2 * 60 + 30));

    assert.deepEqual(calls.map((call) => call.name), ["get_accounts", "get_equity_tradability", "get_equity_quotes"]);
    assert.deepEqual([...new Set(calls.map((call) => call.name))].sort(), [...overnightEquityTools].sort());
    assert.deepEqual(calls[0]!.input, {});
    assert.deepEqual(calls[1]!.input, { account_number: "dedicated-mcp", symbols });
    assert.deepEqual(calls[2]!.input, { symbols });
    assert.deepEqual(result, {
      window: { tradingDay: "2026-12-07", openedAt: etToMs("2026-12-06", 20 * 60), endsAt: etToMs("2026-12-07", 4 * 60), nasdaqScheduled: true },
      observedAt: now,
      stocks: [
        { symbol: "SPY", eligibility: "eligible", quote: { state: "fresh", bid: 678.12, ask: 678.2,
          bidAt: now - 30_000, askAt: now - 10_000, priorTrade: { price: 678.4, at: Date.parse("2026-12-04T21:00:00Z") } } },
        { symbol: "QQQ", eligibility: "eligible", quote: { state: "stale" } },
        { symbol: "TSLA", eligibility: "unknown", quote: { state: "unavailable" } },
        { symbol: "IWM", eligibility: "ineligible", quote: { state: "unavailable" } },
      ],
    });
  });

  it("returns no stocks and makes no broker read while the window is closed", async () => {
    const closed = clockAt("2026-12-04", 22 * 60);
    const result = await readOvernightEquities(["SPY"], async (name) => {
      assert.fail(`closed-window read: ${name}`);
    }, () => closed);
    assert.deepEqual(result, { window: null, observedAt: closed.now, stocks: [] });
  });
});
