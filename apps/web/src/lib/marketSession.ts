import type { MarketClock, StatusResponse } from "@rh/shared";

export type StockNight = NonNullable<StatusResponse["stockNight"]>;

/** What the overnight label must never imply: a scheduled window is not routing proof. */
export const OVERNIGHT_WINDOW_NOTE =
	"Eligibility and routing are not guaranteed. Existing stock stops and fractional orders remain regular-hours only; local overnight protection, where available, is best effort.";

/**
 * The overnight window currently in effect, judged by the client clock.
 * A snapshot may carry the next window before it opens, and stale copies
 * expire locally at `endsAt`; both fall back to regular-market labels.
 */
export function activeStockNight(
	stockNight: StockNight | null | undefined,
	nowMs: number,
): StockNight | null {
	if (!stockNight) return null;
	const { openedAt, endsAt } = stockNight;
	if (!Number.isFinite(openedAt) || !Number.isFinite(endsAt) || endsAt <= openedAt) return null;
	return nowMs >= openedAt && nowMs < endsAt ? stockNight : null;
}

export interface SessionDisplay {
	label: string;
	verb: string;
	at: number;
	overnight: boolean;
}

const SESSION_LABEL = {
	regular: "Market open",
	pre: "Pre-market",
	post: "After hours",
	// Not "market closed": other sessions may exist outside the regular hours.
	closed: "Regular market closed",
} as const;

/**
 * Label and countdown for the market clock. Regular-session semantics win:
 * `isOpen`/`nextClose` still mean the regular session, and the overnight
 * window only renames the closed state while its interval is live.
 */
export function sessionDisplay(
	market: MarketClock,
	stockNight: StockNight | null | undefined,
	nowMs: number,
): SessionDisplay {
	if (market.isOpen) {
		return {
			label: SESSION_LABEL.regular,
			verb: market.earlyClose ? "Early close in" : "Closes in",
			at: market.nextClose,
			overnight: false,
		};
	}
	const overnight = activeStockNight(stockNight, nowMs) !== null;
	return {
		label: overnight ? "Overnight window" : SESSION_LABEL[market.session],
		verb: "Regular session opens in",
		at: market.nextOpen,
		overnight,
	};
}