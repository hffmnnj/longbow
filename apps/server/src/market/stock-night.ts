import type { MarketClock } from "@rh/shared";
import { etToMs } from "../scheduler/cycles.ts";

export interface StockNightSession {
  tradingDay: string;
  openedAt: number;
  endsAt: number;
  nasdaqScheduled: boolean;
}

const NASDAQ_LAUNCH_ET = "2026-12-06";

/** Published overnight research windows, separate from the regular-hours execution clock. */
export function stockNightSession(market: MarketClock): StockNightSession | null {
  const { now, tradingDay } = market;
  if (market.isOpen) return null;
  const endsAt = etToMs(tradingDay, 4 * 60);
  if (now >= endsAt) return null;
  const eve = new Date(Date.parse(`${tradingDay}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const openedAt = etToMs(eve, 20 * 60);
  if (now < openedAt) return null;
  return {
    tradingDay,
    openedAt,
    endsAt,
    nasdaqScheduled: eve >= NASDAQ_LAUNCH_ET && now >= etToMs(eve, 21 * 60),
  };
}
