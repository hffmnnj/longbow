import type { MarketClock } from "@rh/shared";
import { stockNightSession, type StockNightSession } from "../market/stock-night.ts";
import { tradingAccount } from "./mapping.ts";

export const overnightEquityTools = ["get_accounts", "get_equity_tradability", "get_equity_quotes"] as const;
export const MAX_OVERNIGHT_SYMBOLS = 20;
const MAX_AGE_MS = 120_000;

type Read = (name: (typeof overnightEquityTools)[number], input: Record<string, unknown>, signal?: AbortSignal) =>
  Promise<Record<string, unknown>>;

type Eligibility = "eligible" | "ineligible" | "unknown";
type OvernightQuote =
  | { state: "fresh"; bid: number; ask: number; bidAt: number; askAt: number; priorTrade?: { price: number; at: number } }
  | { state: "stale" | "unavailable" };

interface OvernightStock {
  symbol: string;
  eligibility: Eligibility;
  quote: OvernightQuote;
}

export function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function uniqueRow(rows: readonly (Record<string, unknown> | undefined)[], symbol: string) {
  const matches = rows.filter((row) => row?.symbol === symbol);
  return matches.length === 1 ? matches[0] : undefined;
}

export function eligibilityOf(row: Record<string, unknown> | undefined): Eligibility {
  if (!row) return "unknown";
  if (row.tradeable === false || row.all_day_tradability === "untradable") return "ineligible";
  return row.state === "active" && row.tradeable === true && row.all_day_tradability === "tradable" ? "eligible" : "unknown";
}

export function price(value: unknown): number {
  return typeof value === "number" || (typeof value === "string" && /^\d+(\.\d+)?$/.test(value)) ? Number(value) : NaN;
}

export function timestamp(value: unknown): number {
  return typeof value === "string" && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;
}

export function quoteOf(row: Record<string, unknown> | undefined, window: { openedAt: number }, now: number): OvernightQuote {
  if (!row) return { state: "unavailable" };
  const bid = price(row.bid_price), ask = price(row.ask_price);
  const bidAt = timestamp(row.venue_bid_time), askAt = timestamp(row.venue_ask_time);
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask < bid ||
      !Number.isFinite(bidAt) || !Number.isFinite(askAt) || bidAt > now || askAt > now) return { state: "unavailable" };
  if (Math.min(bidAt, askAt) < Math.max(window.openedAt, now - MAX_AGE_MS)) return { state: "stale" };
  const lastAt = timestamp(row.venue_last_trade_time), lastPrice = price(row.last_trade_price);
  const priorTrade = Number.isFinite(lastAt) && lastAt < window.openedAt && Number.isFinite(lastPrice) && lastPrice > 0
    ? { price: lastPrice, at: lastAt }
    : undefined;
  return { state: "fresh", bid, ask, bidAt, askAt, ...(priorTrade === undefined ? {} : { priorTrade }) };
}

export async function readOvernightEquities(
  symbols: readonly string[],
  read: Read,
  marketClock: () => MarketClock,
  signal?: AbortSignal,
): Promise<{ window: StockNightSession | null; observedAt: number; stocks: OvernightStock[] }> {
  const start = marketClock();
  const window = stockNightSession(start);
  if (window === null) return { window: null, observedAt: start.now, stocks: [] };
  const { accountId } = tradingAccount(await read("get_accounts", {}, signal));
  signal?.throwIfAborted();
  const [tradability, quotes] = await Promise.all([
    read("get_equity_tradability", { account_number: accountId, symbols }, signal),
    read("get_equity_quotes", { symbols }, signal),
  ]);
  const settled = marketClock();
  const observedAt = settled.now;
  const settledWindow = stockNightSession(settled);
  if (observedAt < start.now || settledWindow?.openedAt !== window.openedAt) return { window: null, observedAt, stocks: [] };
  const tradableRows = Array.isArray(tradability.results) ? tradability.results.map(object) : [];
  const quoteRows = Array.isArray(quotes.results) ? quotes.results.map((row) => object(object(row)?.quote)) : [];
  return {
    window: settledWindow,
    observedAt,
    stocks: symbols.map((symbol) => {
      const eligibility = eligibilityOf(uniqueRow(tradableRows, symbol));
      const quote: OvernightQuote = eligibility === "eligible"
        ? quoteOf(uniqueRow(quoteRows, symbol), window, observedAt)
        : { state: "unavailable" };
      return { symbol, eligibility, quote };
    }),
  };
}
