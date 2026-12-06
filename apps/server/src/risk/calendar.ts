import type { MarketClock } from "@rh/shared";
import type { MarketCalendar } from "../ports.ts";

/**
 * NYSE calendar for the risk gate. Regular session 09:30-16:00 ET Monday to
 * Friday, pre-market 04:00-09:30, post-market 16:00-20:00. Times come from
 * `Intl.DateTimeFormat` in America/New_York so daylight saving is handled by
 * the platform, not by hand-rolled offsets.
 *
 * Full-closure and early-close tables cover 2018-2027. Outside that range
 * the calendar falls back to weekdays only.
 *
 * 2018-2020 dates and early closes come from the NYSE Group calendars in these
 * ICE press releases:
 * https://ir.theice.com/press/news-details/2017/NYSE-Group-Announces-2018-2019-and-2020-Holiday-and-Early-Closings-Calendar/default.aspx
 * https://ir.theice.com/press/news-details/2019/NYSE-Group-Announces-2020-2021-and-2022-Holiday-and-Early-Closings-Calendar/default.aspx
 * 2018-12-05 is the one-off National Day of Mourning for President George H.W.
 * Bush, announced after the annual calendar:
 * https://ir.theice.com/press/news-details/2018/New-York-Stock-Exchange-to-Honor-President-George-H-W-Bush/default.aspx
 *
 * 2021 dates and early closes, plus the revised 2022-2023 dates, come from the
 * NYSE Group calendars in these ICE press releases:
 * https://ir.theice.com/press/news-details/2020/NYSE-Group-Announces-2021-2022-and-2023-Holiday-and-Early-Closings-Calendar/default.aspx
 * https://ir.theice.com/press/news-details/2021/NYSE-Group-Announces-2022-2023-and-2024-Holiday-and-Early-Closings-Calendar/default.aspx
 * Juneteenth is first observed as a full closure in 2022, and 2021-12-31
 * remains a normal session because New Year's Day 2022 fell on a Saturday.
 * 2024-2026 dates and early closes come from the NYSE Group calendar in the
 * 11/10/2023 ICE press release:
 * https://ir.theice.com/press/news-details/2023/NYSE-Group-Announces-2024-2025-and-2026-Holiday-and-Early-Closings-Calendar/default.aspx
 * 2025-01-09 is the one-off National Day of Mourning for President Carter,
 * Nasdaq Trader notice ETA2024-87:
 * https://www.nasdaqtrader.com/TraderNews.aspx?id=ETA2024-87
 */

export const NYSE_HOLIDAY_COVERAGE = { first: "2018-01-01", last: "2027-12-31" } as const;

const FULL_CLOSURES = new Set<string>([
  // 2018: New Year's Day, MLK Day, Presidents Day, Good Friday, Memorial Day,
  // Independence Day, Labor Day, Thanksgiving, the one-off National Day of
  // Mourning for President George H.W. Bush, and Christmas.
  "2018-01-01",
  "2018-01-15",
  "2018-02-19",
  "2018-03-30",
  "2018-05-28",
  "2018-07-04",
  "2018-09-03",
  "2018-11-22",
  "2018-12-05",
  "2018-12-25",
  // 2019: New Year's Day, MLK Day, Presidents Day, Good Friday, Memorial Day,
  // Independence Day, Labor Day, Thanksgiving, Christmas.
  "2019-01-01",
  "2019-01-21",
  "2019-02-18",
  "2019-04-19",
  "2019-05-27",
  "2019-07-04",
  "2019-09-02",
  "2019-11-28",
  "2019-12-25",
  // 2020: New Year's Day, MLK Day, Presidents Day, Good Friday, Memorial Day,
  // Independence Day (observed Jul 3), Labor Day, Thanksgiving, Christmas.
  "2020-01-01",
  "2020-01-20",
  "2020-02-17",
  "2020-04-10",
  "2020-05-25",
  "2020-07-03",
  "2020-09-07",
  "2020-11-26",
  "2020-12-25",
  // 2021: New Year's Day, MLK Day, Presidents Day, Good Friday, Memorial Day,
  // Independence Day (observed Jul 5), Labor Day, Thanksgiving,
  // Christmas (observed Dec 24).
  "2021-01-01",
  "2021-01-18",
  "2021-02-15",
  "2021-04-02",
  "2021-05-31",
  "2021-07-05",
  "2021-09-06",
  "2021-11-25",
  "2021-12-24",
  // 2022: MLK Day, Presidents Day, Good Friday, Memorial Day,
  // Juneteenth (first observance, observed Jun 20), Independence Day,
  // Labor Day, Thanksgiving, Christmas (observed Dec 26). New Year's Day 2022
  // fell on a Saturday and was not observed on 2021-12-31.
  "2022-01-17",
  "2022-02-21",
  "2022-04-15",
  "2022-05-30",
  "2022-06-20",
  "2022-07-04",
  "2022-09-05",
  "2022-11-24",
  "2022-12-26",
  // 2023: New Year's Day (observed Jan 2), MLK Day, Presidents Day,
  // Good Friday, Memorial Day, Juneteenth, Independence Day, Labor Day,
  // Thanksgiving, Christmas.
  "2023-01-02",
  "2023-01-16",
  "2023-02-20",
  "2023-04-07",
  "2023-05-29",
  "2023-06-19",
  "2023-07-04",
  "2023-09-04",
  "2023-11-23",
  "2023-12-25",
  // 2024: New Year's Day, MLK Day, Presidents Day, Good Friday, Memorial Day,
  // Juneteenth, Independence Day, Labor Day, Thanksgiving, Christmas.
  "2024-01-01",
  "2024-01-15",
  "2024-02-19",
  "2024-03-29",
  "2024-05-27",
  "2024-06-19",
  "2024-07-04",
  "2024-09-02",
  "2024-11-28",
  "2024-12-25",
  // 2025: New Year's Day, MLK Day, Presidents Day, Good Friday, Memorial Day,
  // Juneteenth, Independence Day, Labor Day, Thanksgiving, Christmas, plus the
  // one-off National Day of Mourning on Jan 9.
  "2025-01-01",
  "2025-01-09",
  "2025-01-20",
  "2025-02-17",
  "2025-04-18",
  "2025-05-26",
  "2025-06-19",
  "2025-07-04",
  "2025-09-01",
  "2025-11-27",
  "2025-12-25",
  // 2026: New Year's Day, MLK Day, Presidents Day, Good Friday, Memorial Day,
  // Juneteenth, Independence Day (observed Jul 3), Labor Day, Thanksgiving, Christmas.
  "2026-01-01",
  "2026-01-19",
  "2026-02-16",
  "2026-04-03",
  "2026-05-25",
  "2026-06-19",
  "2026-07-03",
  "2026-09-07",
  "2026-11-26",
  "2026-12-25",
  // 2027: New Year's Day, MLK Day, Presidents Day, Good Friday, Memorial Day,
  // Juneteenth (observed Jun 18), Independence Day (observed Jul 5), Labor Day,
  // Thanksgiving, Christmas (observed Dec 24).
  "2027-01-01",
  "2027-01-18",
  "2027-02-15",
  "2027-03-26",
  "2027-05-31",
  "2027-06-18",
  "2027-07-05",
  "2027-09-06",
  "2027-11-25",
  "2027-12-24",
]);

/** ET dates with a 13:00 regular-session close. */
const EARLY_CLOSES = new Set<string>([
  // 2018-2020: Independence Day eve, the day after Thanksgiving, and Christmas
  // Eve, except 2020, whose Independence Day eve was the observed full closure.
  "2018-07-03",
  "2018-11-23",
  "2018-12-24",
  "2019-07-03",
  "2019-11-29",
  "2019-12-24",
  "2020-11-27",
  "2020-12-24",
  // 2021: day after Thanksgiving. New Year's Eve was a full session.
  "2021-11-26",
  // 2022: day after Thanksgiving.
  "2022-11-25",
  // 2023: Independence Day eve and the day after Thanksgiving.
  "2023-07-03",
  "2023-11-24",
  "2024-07-03",
  "2024-11-29",
  "2024-12-24",
  "2025-07-03",
  "2025-11-28",
  "2025-12-24",
  "2026-11-27",
  "2026-12-24",
  "2027-11-26",
]);

const PRE_OPEN_MIN = 4 * 60;
const REGULAR_OPEN_MIN = 9 * 60 + 30;
const REGULAR_CLOSE_MIN = 16 * 60;
const EARLY_CLOSE_MIN = 13 * 60;
const POST_CLOSE_END_MIN = 20 * 60;
const EQUITY_24H_EARLY_END_MIN = 17 * 60;
const MS_PER_DAY = 86_400_000;

const wallFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
  weekday: "short",
});

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

interface EtWall {
  date: string;
  minutes: number;
  weekday: number;
}

function etWall(now: number): EtWall {
  let y = 1970;
  let mo = 1;
  let d = 1;
  let h = 0;
  let mi = 0;
  let weekday = 0;
  for (const part of wallFormat.formatToParts(new Date(now))) {
    switch (part.type) {
      case "year":
        y = Number(part.value);
        break;
      case "month":
        mo = Number(part.value);
        break;
      case "day":
        d = Number(part.value);
        break;
      case "hour":
        h = Number(part.value);
        break;
      case "minute":
        mi = Number(part.value);
        break;
      case "weekday":
        weekday = WEEKDAYS.indexOf(part.value);
        break;
      default:
        break;
    }
  }
  const date = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  return { date, minutes: h * 60 + mi, weekday };
}

/** ET date (YYYY-MM-DD) of an instant. Shared with the engine so both agree on "today". */
export function etDateForInstant(now: number): string {
  return etWall(now).date;
}

/** Difference between Date.UTC of the NY wall time and the instant: the NY UTC offset. */
function nyOffsetMs(t: number): number {
  const w = etWall(t);
  const wholeMinutes = Math.floor(w.minutes);
  const h = Math.floor(wholeMinutes / 60);
  const mi = wholeMinutes % 60;
  const y = Number(w.date.slice(0, 4));
  const mo = Number(w.date.slice(5, 7));
  const day = Number(w.date.slice(8, 10));
  return Date.UTC(y, mo - 1, day, h, mi) - Math.floor(t / 60_000) * 60_000;
}

/** Epoch ms of an ET wall time on an ET date. Safe for 04:00-20:00 (never near a DST switch). */
function etToEpoch(etDate: string, minutes: number): number {
  const y = Number(etDate.slice(0, 4));
  const mo = Number(etDate.slice(5, 7));
  const d = Number(etDate.slice(8, 10));
  const h = Math.floor(minutes / 60);
  const mi = minutes % 60;
  const utc = Date.UTC(y, mo - 1, d, h, mi);
  let guess = utc - nyOffsetMs(utc);
  for (let i = 0; i < 3; i++) {
    guess = utc - nyOffsetMs(guess);
  }
  return guess;
}

/** End of an ET trading day for pending-order expiry: the 20:00 close of post-market. */
export function etDayEndEpoch(etDate: string): number {
  return etToEpoch(etDate, POST_CLOSE_END_MIN);
}

export interface EquityExtendedSession {
  kind: "overnight" | "pre" | "post";
  tradingDay: string;
  openedAt: number;
  endsAt: number;
}

export type EquityExecutionWindow = EquityExtendedSession | (Omit<EquityExtendedSession, "kind"> & { kind: "regular" });

/** Protection may monitor and use whole-share regular limits after handoff. */
export function equityProtectionWindow(market: MarketClock): EquityExecutionWindow | undefined {
  if (!market.isOpen) return equityExtendedSession(market);
  if (market.tradingDay < NYSE_HOLIDAY_COVERAGE.first || market.tradingDay > NYSE_HOLIDAY_COVERAGE.last) return;
  return { kind: "regular", tradingDay: market.tradingDay, openedAt: market.nextOpen, endsAt: market.nextClose };
}

/** A scheduled Robinhood window, not proof of venue availability or symbol eligibility. */
export function equityExtendedSession(market: MarketClock): EquityExtendedSession | undefined {
  const { now, tradingDay, earlyClose } = market;
  if (market.isOpen || tradingDay < NYSE_HOLIDAY_COVERAGE.first ||
      tradingDay > NYSE_HOLIDAY_COVERAGE.last || !isTradingDay(tradingDay)) return;
  const pre = etToEpoch(tradingDay, PRE_OPEN_MIN);
  const eve = addEtDays(tradingDay, -1);
  const evening = etDayEndEpoch(eve);
  // Do not infer an overnight restart after a full holiday or half-day
  // cutoff. Normal Sunday starts and full weekdays before a trading day
  // are the published 20:00 windows.
  if (now >= evening && now < pre && market.session === "closed" &&
      eve >= NYSE_HOLIDAY_COVERAGE.first && !EARLY_CLOSES.has(eve) &&
      (weekdayOfEtDate(eve) === 0 || isTradingDay(eve))) {
    return { kind: "overnight", tradingDay, openedAt: evening, endsAt: pre };
  }
  if (now >= pre && now < market.nextOpen && market.session === "pre") {
    return { kind: "pre", tradingDay, openedAt: pre, endsAt: market.nextOpen };
  }
  const post = etToEpoch(tradingDay, earlyClose ? EQUITY_24H_EARLY_END_MIN : POST_CLOSE_END_MIN);
  if (now >= market.nextClose && now < post && market.session === "post") {
    return { kind: "post", tradingDay, openedAt: market.nextClose, endsAt: post };
  }
}

function parseEtDate(date: string): { y: number; m: number; d: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) throw new Error(`bad ET date: ${date}`);
  return { y: Number(match[1]), m: Number(match[2]), d: Number(match[3]) };
}

function addEtDays(date: string, n: number): string {
  const { y, m, d } = parseEtDate(date);
  const t = new Date(Date.UTC(y, m - 1, d) + n * MS_PER_DAY);
  const mo = String(t.getUTCMonth() + 1).padStart(2, "0");
  const day = String(t.getUTCDate()).padStart(2, "0");
  return `${t.getUTCFullYear()}-${mo}-${day}`;
}

/** Noon UTC is morning ET on the same ET date, so the UTC weekday matches the ET weekday. */
function weekdayOfEtDate(date: string): number {
  const { y, m, d } = parseEtDate(date);
  return new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay();
}

function isTradingDay(date: string): boolean {
  const wd = weekdayOfEtDate(date);
  if (wd === 0 || wd === 6) return false;
  return date < NYSE_HOLIDAY_COVERAGE.first || date > NYSE_HOLIDAY_COVERAGE.last || !FULL_CLOSURES.has(date);
}

function nextTradingDay(fromEtDate: string): string {
  let cur = addEtDays(fromEtDate, 1);
  for (let i = 0; i < 500 && !isTradingDay(cur); i++) {
    cur = addEtDays(cur, 1);
  }
  return cur;
}

/** The earnings gate counts same-day events as 0 and includes the report date for future events. */
export function earningsSessionsUntil(todayEt: string, reportEt: string, tradingDaysBetween: MarketCalendar["tradingDaysBetween"]): number {
  return reportEt === todayEt ? 0 : tradingDaysBetween(todayEt, reportEt) + 1;
}

export function createNyseCalendar({ reuseRegularSession = false } = {}): MarketCalendar {
  let regular: Pick<MarketClock, "tradingDay" | "nextOpen" | "nextClose" | "earlyClose"> | undefined;
  const knownSession = (now: number) =>
    regular !== undefined && now >= regular.nextOpen && now < regular.nextClose ? regular : undefined;
  return {
    clock(now: number): MarketClock {
      const known = knownSession(now);
      if (known !== undefined) return { now, session: "regular", isOpen: true, ...known };
      const today = etWall(now).date;
      // The relevant session: today while its post-market is still ahead,
      // otherwise the next trading day.
      let day = today;
      if (!isTradingDay(day) || now >= etToEpoch(day, POST_CLOSE_END_MIN)) {
        day = nextTradingDay(today);
      }
      const earlyClose = EARLY_CLOSES.has(day);
      const nextOpen = etToEpoch(day, REGULAR_OPEN_MIN);
      const nextClose = etToEpoch(day, earlyClose ? EARLY_CLOSE_MIN : REGULAR_CLOSE_MIN);
      let session: MarketClock["session"] = "closed";
      let isOpen = false;
      if (day === today) {
        const pre = etToEpoch(today, PRE_OPEN_MIN);
        const postEnd = etToEpoch(today, POST_CLOSE_END_MIN);
        if (now >= pre && now < nextOpen) {
          session = "pre";
        } else if (now >= nextOpen && now < nextClose) {
          session = "regular";
          isOpen = true;
          // Paper runs step through one session minute by minute; only reuse
          // the calendar bounds inside the exact regular session we resolved.
          if (reuseRegularSession) regular = { tradingDay: day, nextOpen, nextClose, earlyClose };
        } else if (now >= nextClose && now < postEnd) {
          session = "post";
        }
      }
      return { now, session, isOpen, tradingDay: day, nextOpen, nextClose, earlyClose };
    },

    etDate(now: number): string {
      return knownSession(now)?.tradingDay ?? etWall(now).date;
    },

    tradingDaysBetween(fromEtDate: string, toEtDate: string): number {
      parseEtDate(fromEtDate);
      parseEtDate(toEtDate);
      let lo = fromEtDate;
      let hi = toEtDate;
      if (hi < lo) {
        [lo, hi] = [hi, lo];
      }
      let count = 0;
      for (let cur = addEtDays(lo, 1); cur < hi; cur = addEtDays(cur, 1)) {
        if (isTradingDay(cur)) count++;
      }
      return count;
    },
  };
}
