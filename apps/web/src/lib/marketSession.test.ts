import { describe, expect, it } from "vitest";
import type { MarketClock } from "@rh/shared";
import { activeStockNight, OVERNIGHT_WINDOW_NOTE, sessionDisplay, type StockNight } from "./marketSession.ts";

const OPENED_AT = Date.UTC(2026, 11, 6, 20, 0, 0);
const ENDS_AT = Date.UTC(2026, 11, 7, 4, 0, 0);
const NEXT_OPEN = Date.UTC(2026, 11, 7, 14, 30, 0);

const night: StockNight = {
	tradingDay: "2026-12-07",
	openedAt: OPENED_AT,
	endsAt: ENDS_AT,
};

function market(overrides: Partial<MarketClock> = {}): MarketClock {
	return {
		now: OPENED_AT,
		session: "closed",
		isOpen: false,
		tradingDay: "2026-12-07",
		nextOpen: NEXT_OPEN,
		nextClose: ENDS_AT,
		earlyClose: false,
		...overrides,
	};
}

describe("activeStockNight", () => {
	it("returns the window only inside [openedAt, endsAt) on the client clock", () => {
		expect(activeStockNight(night, OPENED_AT - 1)).toBeNull();
		expect(activeStockNight(night, OPENED_AT)).toEqual(night);
		expect(activeStockNight(night, ENDS_AT - 1)).toEqual(night);
		expect(activeStockNight(night, ENDS_AT)).toBeNull();
	});

	it("treats absent and malformed windows as no window", () => {
		expect(activeStockNight(undefined, OPENED_AT)).toBeNull();
		expect(activeStockNight(null, OPENED_AT)).toBeNull();
		expect(activeStockNight({ ...night, endsAt: OPENED_AT }, OPENED_AT)).toBeNull();
	});
});

describe("overnight copy", () => {
	it("states the scheduled window honestly without promising a fill", () => {
		expect(OVERNIGHT_WINDOW_NOTE).toBe(
			"Eligibility and routing are not guaranteed. Existing stock stops and fractional orders remain regular-hours only; local overnight protection, where available, is best effort.",
		);
	});
});

describe("sessionDisplay", () => {
	it("shows the overnight window while the regular session is closed, counting to the regular open", () => {
		expect(sessionDisplay(market(), night, OPENED_AT + 60_000)).toEqual({
			label: "Overnight window",
			verb: "Regular session opens in",
			at: NEXT_OPEN,
			overnight: true,
		});
	});

	it("falls back to regular-market labels outside the window or without it", () => {
		// Before the next window opens, after it expires, and on older servers.
		expect(sessionDisplay(market(), night, OPENED_AT - 1).label).toBe("Regular market closed");
		expect(sessionDisplay(market(), night, ENDS_AT).label).toBe("Regular market closed");
		expect(sessionDisplay(market(), undefined, OPENED_AT).label).toBe("Regular market closed");
		expect(sessionDisplay(market(), null, OPENED_AT)).toMatchObject({
			verb: "Regular session opens in",
			at: NEXT_OPEN,
			overnight: false,
		});
		expect(sessionDisplay(market({ session: "pre" }), night, OPENED_AT - 1).label).toBe("Pre-market");
		expect(sessionDisplay(market({ session: "post" }), night, ENDS_AT).label).toBe("After hours");
	});

	it("preserves regular-session semantics while the market is open", () => {
		const open = market({ session: "regular", isOpen: true, nextClose: ENDS_AT });
		expect(sessionDisplay(open, night, OPENED_AT + 60_000)).toEqual({
			label: "Market open",
			verb: "Closes in",
			at: ENDS_AT,
			overnight: false,
		});
		expect(sessionDisplay({ ...open, earlyClose: true }, night, OPENED_AT + 60_000).verb).toBe("Early close in");
	});
});