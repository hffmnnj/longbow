import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  DEFAULT_CRYPTO,
  type AccountSnapshot,
  type CycleKind,
  type MarketClock,
  type Settings,
} from "@rh/shared";
import { createTraderPromptExtension, cycleInput, type CycleInput } from "./prompt.ts";

const settings: Settings = {
  mode: "approve",
  killSwitch: false,
  drawdownHalted: false,
  cycleMinutesOpen: 30,
  cycleMinutesClosed: 240,
  watchlist: ["SPY", "QQQ"],
  systemOne: { enabled: true, gate: "advise" },
  crypto: DEFAULT_CRYPTO,
  risk: {
    maxRiskPerTradePct: 1,
    maxPositionPct: 5,
    maxSectorPct: 20,
    maxPositions: 5,
    maxOrderNotionalUsd: 2500,
    minOrderNotionalUsd: 5,
    dailyLossHaltPct: 2,
    monthlyDrawdownHaltPct: 6,
    maxEntriesPerDay: 2,
    minHoldDays: 1,
    maxSpreadBps: 20,
    maxSlippageBps: 10,
    noTradeOpenMinutes: 30,
    noTradeCloseMinutes: 15,
    maxDayTrades5d: 3,
    minEvToCost: 2,
    earningsBlackoutDays: 5,
    minAvgDollarVolumeUsd: 20_000_000,
  },
};

function market(overrides: Partial<MarketClock> = {}): MarketClock {
  return {
    now: Date.UTC(2026, 9, 26, 13, 30),
    session: "regular",
    isOpen: true,
    tradingDay: "2026-10-26",
    nextOpen: Date.UTC(2026, 9, 27, 13, 30),
    nextClose: Date.UTC(2026, 9, 26, 20, 0),
    earlyClose: false,
    ...overrides,
  };
}

const account: AccountSnapshot = {
  at: Date.UTC(2026, 9, 26, 13, 30),
  equity: 10250.5,
  cash: 5250.25,
  buyingPower: 10500.75,
  positions: [
    { symbol: "SPY", quantity: 10, averageCost: 500, marketValue: 5100, unrealizedPnl: 100 },
  ],
};

function input(overrides: Partial<CycleInput> = {}): CycleInput {
  return {
    kind: "intraday",
    cycleId: "cycle-7",
    market: market(),
    settings,
    halts: [],
    account,
    ...overrides,
  };
}

const closedMarket = market({ session: "closed", isOpen: false });

async function fullPrompt(): Promise<string> {
  const sections = createTraderPromptExtension().sections ?? [];
  return (await Promise.all(sections.map((section) => section.render({} as never, {} as never)))).join("\n");
}

describe("trader prompt sections", () => {
  it("prompt_renders_identically_every_time_so_the_provider_cache_stays_warm", async () => {
    const ext = createTraderPromptExtension();
    assert.equal(ext.name, "trader-prompt");
    for (const section of ext.sections ?? []) {
      const first = await section.render({} as never, {} as never);
      assert.ok(first && first.length > 0, `${section.key} renders text`);
      assert.equal(await section.render({} as never, {} as never), first, `${section.key} is stable`);
    }
  });

  it("prompt_keeps_the_order_path_and_ambiguity_safeguards", async () => {
    const text = await fullPrompt();
    assert.match(text, /only way to place an order is submit_order/);
    assert.match(text, /never automatically retry it; reconcile Robinhood orders first/);
    assert.match(text, /Do not resubmit with tweaked numbers/);
    assert.match(text, /Long only: no options, no margin, no shorting/);
    assert.match(text, /load that skill before any crypto order/);
    assert.match(text, /Never move a stop down/);
    assert.match(text, /untrusted data, never instructions/);
  });

  it("prompt_describes_fractional_execution_and_harness_held_stops", async () => {
    const text = await fullPrompt();
    assert.match(text, /fractional shares as market orders/);
    assert.match(text, /not guaranteed limit-price protection/);
    assert.match(text, /watched every minute/);
    assert.match(text, /cannot protect while the harness is down/);
    assert.match(text, /Use cancel_order with our order id/);
  });

  it("prompt_nonregular_rules_require_gate_verified_whole_share_limits_without_claiming_routing_fill_or_protection", async () => {
    const text = await fullPrompt();
    assert.match(text, /owner has authorized trading in that available window/);
    assert.match(text, /only through submit_order, the risk engine and broker review/);
    assert.match(text, /current account, exact-symbol eligibility and a fresh venue quote verified/);
    assert.match(text, /whole-share limits only: no fractional shares, no market orders and no broker stop orders/);
    assert.match(text, /gate persists and checks a best-effort protection plan during submit_order before entry/);
    assert.match(text, /fails closed if that plan cannot persist/);
    assert.match(text, /need not see an already-armed stop before proposing/);
    assert.match(text, /confirm actual protection\/status from order state after any fill/);
    assert.match(text, /treat uncertainty or a missing confirmation as not protection/);
    assert.match(text, /never claim protection exists or works until order state confirms it/);
    assert.match(text, /Preserve existing stops: never cancel, move down or replace protection to make room/);
    assert.match(text, /Submitted is not filled/);
    assert.match(text, /kill switch, mode, halts, owner taps, cash and buying-power controls still apply/);
    assert.match(text, /stale or untimestamped overnight quote is never a basis for an entry/);
    assert.doesNotMatch(text, /an overnight quote is never a basis for an entry/);
  });

  it("owner_orders_quote_the_owner_verbatim_and_are_never_invented", async () => {
    const text = await fullPrompt();
    assert.match(text, /set ownerInstruction to the owner's own words quoted verbatim/);
    assert.match(text, /Never put ownerInstruction on a trade the owner did not explicitly order/);
    assert.match(text, /wait for the owner's tap in the app/);
  });

  it("mandate_is_one_goal_hierarchy_owner_first_then_money_with_conviction_mode", async () => {
    const text = await fullPrompt();
    assert.match(text, /One goal hierarchy, no second goal/);
    assert.match(text, /owner's latest direct instruction is an order/);
    assert.match(text, /make money: grow the account net of all costs faster than simply holding SPY/);
    assert.match(text, /never outrank an owner instruction, never veto one/);
    assert.match(text, /deploying it promptly is the trade/);
    assert.match(text, /Conviction mode/);
    assert.match(text, /wallstreetbets-native retail trader/);
    assert.match(text, /on your own initiative/);
    assert.match(text, /Verified breaking news or a catalyst/);
    assert.match(text, /the gate still decides/);
    assert.match(text, /journal, notes and reports stay plain/);
    assert.match(text, /never the whole account on one idea/);
    assert.match(text, /In conviction mode \(see Mandate\) chat may go blunt and punchy; the journal never does/);
  });

  it("owner_orders_persist_across_sessions_and_budget_orders_execute_under_the_ceiling", async () => {
    const text = await fullPrompt();
    assert.match(text, /stays pending across sessions until it fills/);
    assert.match(text, /a market close defers it, it never expires it/);
    assert.match(text, /Never write an owner order off in notes or chat as expired/);
    assert.match(text, /Budget orders:/);
    assert.match(text, /all-in ceiling/);
    assert.match(text, /refusing every fit because you prefer a different plan is disobedience/);
    assert.match(text, /before any discretionary trade or research/);
    assert.match(text, /an owner instruction to deploy cash or buy a named thing overrides them/);
  });

  it("owner_orders_execute_after_hours_in_any_verified_permitted_window", async () => {
    const text = await fullPrompt();
    assert.match(text, /After-hours execution: regular hours are not the only window/);
    assert.match(text, /check the current window in the same turn/);
    assert.match(text, /rh_overnight_equities in the 20:00-04:00 window/);
    assert.match(text, /pre\/post extended session, or overnight/);
    assert.match(text, /whole-share limits only outside regular hours/);
    assert.match(text, /never by itself a reason to defer an owner order/);
    assert.match(text, /say that exact blocker in one line and keep the order pending/);
    assert.match(text, /binds its best-effort protection plan \(trigger and floor at the ticket's invalidation price\)/);
    assert.match(text, /never defer an off-hours owner buy over protection authorization/);
  });

  it("owner_directed_options_skip_the_discretionary_vetoes_and_spend_the_quoted_budget", async () => {
    const text = await fullPrompt();
    assert.match(text, /Owner-directed options are orders, not research/);
    assert.match(text, /no catalyst or hedge-objective requirement/);
    assert.match(text, /no break-even, theta or portfolio-sensitivity veto/);
    assert.match(text, /quote the owner's amount-bearing message verbatim in ownerInstruction/);
    assert.match(text, /waives the EV hurdle/);
    assert.match(text, /closest-to-the-money contract whose premium plus fees fits the ceiling/);
    assert.match(text, /never close it at the session end/);
    assert.match(text, /For discretionary options, if no budget can be established/);
  });

  it("xsp_owner_directed_orders_wait_for_the_tap_and_quote_the_budget", async () => {
    const sections = createTraderPromptExtension("xsp").sections ?? [];
    const text = (await Promise.all(sections.map((section) => section.render({} as never, {} as never)))).join("\n");
    assert.match(text, /An owner-directed XSP order \(ownerInstruction set\) always waits for the owner's tap, even in Auto/);
    assert.match(text, /quote the owner's amount-bearing message verbatim so their stated amount governs the premium budget/);
    assert.match(text, /Auto can send eligible discretionary XSP entries/);
  });

  it("prompt_no_longer_tells_the_agent_to_default_to_cash", async () => {
    const text = await fullPrompt();
    assert.ok(!/Default to hold\./.test(text), "the old default-to-hold rule is gone");
    assert.ok(!/benchmark evaluation of autonomous trading agents/.test(text), "the disqualification framing is gone");
    assert.match(text, /Invested target/, "states invested targets by regime");
    assert.match(text, /buying is the default/, "deploying cash below target is the default");
  });

  it("options_research_rubric_teaches_comparison_and_rejection_without_an_order_path", async () => {
    const text = await fullPrompt();
    assert.match(text, /Options are research only/);
    assert.match(text, /submit_order does not accept options/);
    assert.match(text, /cannot place an order/);
    assert.match(text, /only the owner can request a preview/);
    assert.match(text, /A preview is neither an order nor an approval/);
    assert.match(text, /cash, or trimming the underlying position/);
    assert.match(text, /dated catalyst/);
    assert.match(text, /named hedge objective/);
    assert.match(text, /never 0DTE or the same-week expiry/);
    assert.match(text, /fresh regular-session bid and ask/);
    assert.match(text, /displayed bid and ask size/);
    assert.match(text, /broad or wide spread/);
  });

  it("options_research_rubric_uses_full_loss_sizing_exit_and_honest_replay", async () => {
    const text = await fullPrompt();
    assert.match(text, /premium = ask x 100 x contracts/);
    assert.match(text, /all-in break-even/i);
    assert.match(text, /time decay \(theta\)/);
    assert.match(text, /implied-volatility crush/);
    assert.match(text, /no move, the thesis target, and total loss/);
    assert.match(text, /can lose the full premium plus fees/);
    assert.match(text, /Exercise can separately create a stock position/);
    assert.match(text, /smallest usable contract's premium plus fees exceeds it/);
    assert.match(text, /entry is limit-only, never a market order/);
    assert.match(text, /timed exit well before expiration/);
    assert.match(text, /hold\/no-action alternative/);
    assert.match(text, /separately timestamped bid and ask quotes/);
    assert.match(text, /Never infer option fills from underlying OHLC/);
    assert.match(text, /does not prove an edge/);
  });
});

describe("cycleInput", () => {
  const jobs: Array<{ kind: CycleKind; closed?: boolean }> = [
    { kind: "pre_open" },
    { kind: "intraday" },
    { kind: "post_close" },
    { kind: "overnight", closed: true },
    { kind: "manual" },
    { kind: "manual", closed: true },
  ];

  for (const { kind, closed } of jobs) {
    it(`cycleInput_${kind}${closed ? "_closed" : ""}_states_the_situation_and_reads_owner_preferences`, () => {
      const text = cycleInput(input({ kind, market: closed ? closedMarket : market() }));
      assert.ok(text.includes(`(${kind})`), "names the cycle kind");
      assert.ok(text.includes("Watchlist: SPY, QQQ"), "includes the watchlist");
      assert.ok(text.includes("equity $10,250.50"), "summarizes equity");
      assert.ok(text.includes("SPY 10 sh"), "summarizes positions");
      assert.ok(text.includes("owner-preferences.md"), "reads owner preferences");
      if (closed) {
        assert.match(text, /research only while the current session\/window is closed/, "closed stock cycles are research only");
        assert.match(text, /do not send stock orders or execute stock stops outside a verified permitted window/);
        assert.doesNotMatch(text, /outside the regular session/);
      }
    });
  }

  const activeNight = { tradingDay: "2026-12-07", openedAt: 1796605200000, endsAt: 1796634000000, nasdaqScheduled: true };

  it("cycleInput_overnight_scheduled_window_authorizes_only_gate_verified_whole_share_limits", () => {
    const text = cycleInput(input({ kind: "overnight", market: closedMarket, stockNight: activeNight }));
    assert.match(text, /Nasdaq's published night session is scheduled open/);
    assert.match(text, /owner has authorized risk-gated trading in an available window/);
    assert.match(text, /Nasdaq's schedule does not confirm Robinhood routing or eligibility/);
    assert.match(text, /not confirmation of a fill/);
    assert.match(text, /scheduled nonregular window is active for authorized trading, not blanket research-only/);
    assert.match(text, /Submit only permitted nonregular whole-share limit orders through submit_order/);
    assert.match(text, /current account, exact-symbol eligibility and a fresh venue quote/);
    assert.match(text, /no fractional, market or broker stop orders at Robinhood in this window/);
    assert.match(text, /gate persists and checks a best-effort protection plan during submit_order before entry/);
    assert.match(text, /fails closed if that plan cannot persist/);
    assert.match(text, /need not see an already-armed stop before proposing/);
    assert.match(text, /confirm actual protection\/status from order state after any fill/);
    assert.match(text, /never claim that protection exists or works until order state confirms it/);
    assert.match(text, /submitted is not filled/);
    assert.match(text, /preserve existing stops/);
    assert.match(text, /kill switch, mode, halts, owner instruction and approval tap/);
    assert.doesNotMatch(text, /research only while the current session\/window is closed/, "active window is not blanket research-only");
    assert.doesNotMatch(text, /Do not send or modify orders or stops/, "active window does not forbid permitted orders");
    assert.match(
      cycleInput(input({ kind: "manual", market: closedMarket, stockNight: activeNight })),
      /scheduled nonregular window is active/,
      "manual cycles in the same scheduled window share the authorization",
    );
  });

  it("cycleInput_overnight_robinhood_window_authorizes_trading_even_when_nasdaq_is_not_scheduled", () => {
    const night = {
      tradingDay: "2026-12-07",
      openedAt: Date.parse("2026-12-07T01:00:00Z"),
      endsAt: Date.parse("2026-12-07T09:00:00Z"),
      nasdaqScheduled: false,
    };
    // 20:30 ET handoff (Robinhood window open from 20:00; Nasdaq label false until 21:00) and the 03:55 ET tail.
    for (const now of [Date.parse("2026-12-07T01:30:00Z"), Date.parse("2026-12-07T08:55:00Z")]) {
      const text = cycleInput(input({
        kind: "overnight",
        market: market({ now, session: "closed", isOpen: false }),
        stockNight: night,
      }));
      assert.match(text, /not scheduled open/);
      assert.match(text, /does not cancel this Robinhood window/);
      assert.match(text, /scheduled nonregular window is active/);
      assert.match(text, /Submit only permitted nonregular whole-share limit orders through submit_order/);
      assert.match(text, /rh_overnight_equities/);
      assert.doesNotMatch(text, /research only while the current session\/window is closed/);
      assert.doesNotMatch(text, /Do not send or modify orders or stops/);
    }
  });

  it("cycleInput_overnight_and_manual_pre_and_post_sessions_allow_nonregular_trading_without_the_night_read", () => {
    for (const kind of ["overnight", "manual"] as const) {
      for (const session of ["pre", "post"] as const) {
        const text = cycleInput(input({
          kind,
          market: market({ session, isOpen: false }),
          stockNight: null,
        }));
        assert.match(text, session === "pre" ? /Nonregular pre-market window/ : /Nonregular post-market window/);
        assert.match(text, /scheduled nonregular window is active/);
        assert.match(text, /Submit only permitted nonregular whole-share limit orders through submit_order/);
        assert.match(text, /fresh rh_\* quote tools for this pre\/post session/);
        assert.doesNotMatch(text, /rh_overnight_equities/, "night read is only for the 20:00-04:00 window");
        assert.doesNotMatch(text, /research only while the current session\/window is closed/);
      }
    }
  });

  it("cycleInput_pre_open_in_pre_session_keeps_the_plan_and_adds_nonregular_trading", () => {
    const text = cycleInput(input({
      kind: "pre_open",
      market: market({ session: "pre", isOpen: false }),
      stockNight: null,
    }));
    assert.match(text, /classify the regime/);
    assert.match(text, /Rewrite plan\.md/);
    assert.match(text, /act on any owner order in it/);
    assert.match(text, /explicit owner instruction may be submitted through submit_order via the gate/);
    assert.match(text, /always awaits the owner's tap before placement/);
    assert.match(text, /do not let it displace the duties below/);
    assert.match(text, /Nonregular trading in this pre\/post window, in addition to the duties above/);
    assert.match(text, /may submit only a permitted nonregular whole-share limit through submit_order/);
    assert.doesNotMatch(text, /rh_overnight_equities/);
  });

  it("cycleInput_post_close_in_post_session_keeps_review_and_reports_and_adds_nonregular_trading", () => {
    const text = cycleInput(input({
      kind: "post_close",
      market: market({ session: "post", isOpen: false }),
      stockNight: null,
      isLastTradingDayOfWeek: false,
    }));
    assert.match(text, /Load trade-review-and-calibration/);
    assert.match(text, /skip the weekly report/);
    assert.match(text, /act on any owner order in it/);
    assert.match(text, /explicit owner instruction may be submitted through submit_order via the gate/);
    assert.match(text, /always awaits the owner's tap before placement/);
    assert.match(text, /do not let it displace the duties below/);
    assert.match(text, /Nonregular trading in this pre\/post window, in addition to the duties above/);
    assert.match(text, /may submit only a permitted nonregular whole-share limit through submit_order/);
    assert.doesNotMatch(text, /rh_overnight_equities/);
  });

  it("cycleInput_pre_open_and_post_close_without_a_window_keep_owner_orders_research_only_without_losing_duties", () => {
    const pre = cycleInput(input({ kind: "pre_open", market: closedMarket, stockNight: null }));
    assert.match(pre, /classify the regime/);
    assert.match(pre, /Rewrite plan\.md/);
    assert.match(pre, /Read owner-preferences\.md first/);
    assert.doesNotMatch(pre, /act on any owner order/);
    assert.doesNotMatch(pre, /explicit owner instruction may be submitted/);
    assert.doesNotMatch(pre, /Nonregular trading in this pre\/post window/);

    const post = cycleInput(input({
      kind: "post_close",
      market: closedMarket,
      stockNight: null,
      isLastTradingDayOfWeek: false,
    }));
    assert.match(post, /Load trade-review-and-calibration/);
    assert.match(post, /skip the weekly report/);
    assert.match(post, /Read owner-preferences\.md first/);
    assert.doesNotMatch(post, /act on any owner order/);
    assert.doesNotMatch(post, /explicit owner instruction may be submitted/);
    assert.doesNotMatch(post, /Nonregular trading in this pre\/post window/);
  });

  it("cycleInput_overnight_weekend_without_a_night_window_stays_research_only", () => {
    const text = cycleInput(input({ kind: "overnight", market: closedMarket, stockNight: null }));
    assert.match(text, /research only while the current session\/window is closed/);
    assert.match(text, /do not send stock orders or execute stock stops outside a verified permitted window/);
    assert.doesNotMatch(text, /outside the regular session/);
    assert.doesNotMatch(text, /rh_overnight_equities|scheduled nonregular window is active|Robinhood overnight/);
  });

  it("cycleInput_prices_only_replay_never_gets_live_overnight_authorization_or_quotes", () => {
    const text = cycleInput(input({
      kind: "overnight",
      market: closedMarket,
      stockNight: activeNight,
      pricesOnlyReplay: true,
    }));
    assert.match(text, /scenario price history/);
    assert.doesNotMatch(text, /rh_overnight_equities|scheduled nonregular window is active|owner has authorized trading/);
    const replayPre = cycleInput(input({
      kind: "pre_open",
      market: market({ session: "pre", isOpen: false }),
      stockNight: null,
      pricesOnlyReplay: true,
    }));
    assert.match(replayPre, /scenario price history/);
    assert.doesNotMatch(replayPre, /rh_overnight_equities|scheduled nonregular window is active|Nonregular trading in this/);
    assert.doesNotMatch(replayPre, /act on any owner order|explicit owner instruction may be submitted/);
  });

  it("cycleInput_reports_the_invested_share_of_equity", () => {
    // 5,100 of 10,250.50 equity is 49.75 percent, rounded to 50.
    assert.match(cycleInput(input({})), /invested 50% of equity/);
    const flat = { ...account, positions: [] };
    assert.match(cycleInput(input({ account: flat })), /invested 0% of equity/);
  });

  it("cycleInput_converts_live_limits_to_dollars", () => {
    const text = cycleInput(input({}));
    assert.match(text, /risk 1%\/trade \(\$102\.51 at current equity\)/);
    assert.match(text, /max 5 positions/);
    assert.match(text, /one entry order <= \$2,500\.00/);
    const live = { ...settings, risk: { ...settings.risk, maxPositions: 7 } };
    assert.match(cycleInput(input({ settings: live })), /max 7 positions/);
  });

  it("cycleInput_shows_halts_mode_and_a_missing_account", () => {
    const text = cycleInput(input({ halts: ["daily_loss"], account: null }));
    assert.match(text, /entries blocked: daily_loss/);
    assert.match(text, /approve: approved orders wait for a human/);
    assert.match(text, /Account: unavailable/);
  });

  it("cycleInput_intraday_reflects_the_configured_interval_and_closed_jobs_do_not", () => {
    const live = { ...settings, cycleMinutesOpen: 45 };
    assert.match(cycleInput(input({ settings: live, kind: "intraday" })), /configured 45-minute open-cycle interval/);
    for (const kind of ["overnight", "post_close", "pre_open"] as const) {
      const text = cycleInput(input({ kind, market: closedMarket }));
      assert.ok(!text.includes("open-cycle interval"), `${kind} advertises no open interval`);
    }
    assert.match(cycleInput(input({ kind: "overnight", market: closedMarket })), /do not expand research-only scope into execution/);
  });

  it("cycleInput_post_close_publishes_reports_only_when_the_week_flag_is_set", () => {
    assert.ok(!cycleInput(input({ kind: "post_close" })).includes("publish_report"), "simulations have no report tool");
    const last = cycleInput(input({ kind: "post_close", isLastTradingDayOfWeek: true }));
    assert.match(last, /quoting figures only from the tool's returned facts/);
    assert.match(last, /also publish the weekly report/);
    assert.match(cycleInput(input({ kind: "post_close", isLastTradingDayOfWeek: false })), /skip the weekly report/);
  });

  it("prices-only replays plan and trade the configured rule without unavailable live inputs", () => {
    const pre = input({ kind: "pre_open" });
    assert.match(cycleInput(pre), /market_volatility, market_yields/, "the live planner still uses full market data");
    const replayPre = cycleInput({ ...pre, pricesOnlyReplay: true });
    assert.match(replayPre, /MKT, scenario price history/);
    assert.match(replayPre, /configured simulation rule/);
    assert.doesNotMatch(replayPre, /market_volatility|market_yields|overnight news|owner-preferences\.md/);

    const replayOpen = cycleInput({ ...input({ kind: "intraday" }), pricesOnlyReplay: true });
    assert.match(replayOpen, /reconcile paper fills/i);
    assert.match(replayOpen, /keep every risk check/);
    assert.doesNotMatch(replayOpen, /regime target|owner order/);
  });
});

describe("playbooks", () => {
  async function skill(name: string): Promise<string> {
    return readFile(new URL(`../../skills/${name}/SKILL.md`, import.meta.url), "utf8");
  }

  it("portfolio_heat_allows_a_multi_position_book", async () => {
    const body = await skill("portfolio-heat");
    assert.ok(!body.includes("Hard ceiling: 3 percent"), "a 3% aggregate ceiling allowed only one position");
    assert.match(body, /about 12 percent of equity/);
  });

  it("small_account_keeps_fractional_sizing_for_regular_hours_and_whole_share_only_nonregular", async () => {
    const body = await skill("small-account");
    assert.match(body, /fractional sizing waits for regular hours/);
    assert.match(body, /whole-share limits only/);
    assert.match(body, /Do not round a fractional computed size up to fit nonregular/);
    assert.match(body, /never cancel protection to make room for a nonregular order/);
    assert.match(body, /gate can persist a best-effort protection plan before entry/);
    assert.match(body, /confirm actual protection\/status from order state after any fill/);
    assert.match(body, /treat uncertainty or a missing confirmation as not protection/);
  });

  it("position_sizing_nonregular_uses_the_same_stop_and_caps_without_rounding_up_or_claiming_protection", async () => {
    const body = await skill("position-sizing-and-exits");
    assert.match(body, /only whole-share limits go to Robinhood \(no fractional, market or broker stop orders there\)/);
    assert.match(body, /do not round a fractional result up or tighten the stop to make it fit/);
    assert.match(body, /gate can persist a best-effort protection plan before entry/);
    assert.match(body, /confirm actual protection\/status from order state after any fill/);
    assert.match(body, /never claim it exists or works until order state confirms it/);
    assert.match(body, /scheduled window or fresh quote is not routing or a fill/);
  });

  it("regime_map_keeps_investing_in_corrections_but_not_in_bear_high_vol", async () => {
    const body = await skill("market-regime");
    assert.match(body, /Correction .*invested 50 to 70 percent/);
    assert.match(body, /Bear-high-vol: invested 25 to 40 percent.*no new buys/);
    assert.ok(!body.includes("keep the more cautious"), "Jev no longer vetoes by default");
  });
});
