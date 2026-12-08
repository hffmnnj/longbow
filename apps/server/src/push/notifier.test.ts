import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SETTINGS,
  type OrderRecord,
  type PushPayload,
  type ServerEvent,
  type SimRun,
  type StatusResponse,
} from "@rh/shared";
import { createEventBus } from "../events.ts";
import { startNotifier } from "./notifier.ts";
import type { PushSendResult, PushService } from "./service.ts";
import type { EventBus, Logger } from "../ports.ts";

const NOW = new Date("2026-10-26T14:00:00Z").getTime();

const log: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => log,
};

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

function fakePush(): PushService & { payloads: PushPayload[] } {
  const payloads: PushPayload[] = [];
  return {
    payloads,
    publicKey: () => Promise.resolve("test-key"),
    subscribe: () => Promise.resolve(),
    unsubscribe: () => Promise.resolve(true),
    send: (payload: PushPayload): Promise<PushSendResult> => {
      payloads.push(payload);
      return Promise.resolve({ sent: 1, removed: 0 });
    },
  };
}

function orderRecord(overrides?: Partial<OrderRecord>): OrderRecord {
  return {
    id: "o1",
    createdAt: NOW,
    updatedAt: NOW,
    intent: {
      symbol: "NVDA",
      side: "buy",
      quantity: 0.62,
      orderType: "limit",
      limitPrice: 187.42,
      timeInForce: "day",
      invalidationPrice: 175,
      timeStopDate: "2026-11-06",
      thesis: "NVDA breaks out above resistance on strong volume. Momentum should carry it higher.",
      probabilityWin: 0.6,
      expectedGainPct: 8,
      expectedLossPct: 5,
      estimatedCostPct: 0.1,
      evidence: ["price action from market data on 2026-10-24"],
    },
    verdict: { approved: true, isExit: false, checks: [] },
    status: "submitted",
    ...overrides,
  };
}

function optionOrderRecord(overrides?: Partial<OrderRecord>): OrderRecord {
  const ticket = {
    instrumentId: "11111111-1111-1111-1111-111111111111",
    symbol: "AAPL",
    expiration: "2026-12-19",
    strikeCents: 25_000,
    contractType: "call" as const,
    side: "buy-to-open" as const,
    contracts: 2,
    limitCents: 175,
  };
  return orderRecord({
    status: "pending_approval",
    intent: {
      ...orderRecord().intent,
      symbol: ticket.symbol,
      side: "buy",
      quantity: ticket.contracts,
      limitPrice: ticket.limitCents / 100,
      longOption: ticket,
    },
    ...overrides,
  });
}

const PROTECTION_PAUSED =
  "Contingent protection is paused by trading controls. Confirmed shares may be unprotected while it is paused.";
const PROTECTION_UNAVAILABLE =
  "Fresh quotes, pinned-account inventory, or verified order state unavailable; contingent protection may be inactive.";

/** A filled managed 24-hour parent buy carrying local protection. */
function managedParentRecord(overrides?: Partial<OrderRecord>): OrderRecord {
  return orderRecord({
    status: "filled",
    filledQuantity: 2,
    brokerOrderId: "broker-parent-1",
    intent: { ...orderRecord().intent, symbol: "NVDA", side: "buy", quantity: 2, limitPrice: 150 },
    verdict: {
      approved: true,
      isExit: false,
      checks: [{ rule: "market_hours_24h", ok: true, detail: "Robinhood 24 Hour Market" }],
    },
    extendedProtection: {
      state: "monitoring",
      triggerPrice: 140,
      limitFloor: 140,
      remainingShares: 2,
      checkedAt: NOW,
    },
    ...overrides,
  });
}

function afterHoursEquityRecord(overrides?: Partial<OrderRecord>): OrderRecord {
  return orderRecord({
    verdict: {
      approved: true,
      isExit: false,
      checks: [{ rule: "market_hours_24h", ok: true, detail: "Robinhood 24 Hour Market" }],
    },
    ...overrides,
  });
}

function statusResponse(
  halts: StatusResponse["halts"] = [],
  agentState: StatusResponse["agent"]["state"] = "idle",
  brokerState: StatusResponse["broker"]["state"] = "connected",
): StatusResponse {
  return {
    liveTrading: false,
    models: { main: "openai-codex/gpt-6.2-sol#xhigh", subagents: "meta/muse-spark-1.3-contributor#xhigh" },
    agent: { state: agentState, model: "muse-spark" },
    broker: { state: brokerState, tools: [] },
    market: {
      now: NOW,
      session: "regular",
      isOpen: true,
      tradingDay: "2026-10-26",
      nextOpen: NOW,
      nextClose: NOW,
      earlyClose: false,
    },
    settings: structuredClone(DEFAULT_SETTINGS),
    account: null,
    halts,
  };
}

function simRun(status: SimRun["status"], id = "sim1"): SimRun {
  return {
    id,
    createdAt: NOW,
    startedBy: "user",
    config: { startDate: "2026-09-01", days: 20, startingCash: 1200, cyclesPerDay: 2, mode: "historical", execution: "realistic", model: "main" },
    status,
    progress: { day: 20, days: 20, cycle: 2, cyclesPerDay: 2 },
    equity: [],
    positions: [],
    fills: [],
    metrics:
      status === "done"
        ? {
            returnPct: 12.3,
            benchmarkReturnPct: 8.1,
            maxDrawdownPct: 2,
            trades: 15,
            exposurePct: 40,
            ordersSubmitted: 15,
            ordersRejected: 1,
            roundTrips: 7,
            turnoverPct: 120,
            costsPaid: 1.5,
            costsPct: 0.13,
            riskBlocks: {},
          }
        : undefined,
  };
}

describe("push notifier", () => {
  let bus: EventBus;
  let push: PushService & { payloads: PushPayload[] };
  let nowMs: number;

  beforeEach(() => {
    bus = createEventBus();
    push = fakePush();
    nowMs = NOW;
    startNotifier({ bus, push, log, now: () => nowMs });
  });

  it("notifies once for an owner order awaiting approval without silencing its later submission", async () => {
    const pending = orderRecord({ status: "pending_approval", ownerMessageId: "owner-1",
      intent: { ...orderRecord().intent, symbol: "BTC-USD", quantity: 0.00001234, limitPrice: 187.425 } });
    bus.publish({ type: "order", order: orderRecord({ status: "pending_approval" }) });
    bus.publish({ type: "order", order: pending, simRunId: "sim1" });
    bus.publish({ type: "order", order: pending });
    bus.publish({ type: "order", order: pending });
    await flush();
    assert.deepEqual(push.payloads, [{ title: "Owner order awaiting approval", body: "buy 0.00001234 BTC-USD @ $187.425 limit", url: "/?order=o1", tag: "order-o1-approval" }]);
    bus.publish({ type: "order", order: { ...pending, status: "submitted" } });
    await flush();
    assert.equal(push.payloads.length, 2);
    assert.equal(push.payloads[1]?.tag, "order-o1");
  });

  it("pages option tickets awaiting approval, marks submissions unfilled, and only flags uncertain sends that carry an error", async () => {
    const pending = optionOrderRecord();
    bus.publish({ type: "order", order: pending, simRunId: "sim1" });
    bus.publish({ type: "order", order: pending });
    bus.publish({ type: "order", order: pending });
    await flush();
    assert.deepEqual(push.payloads, [
      {
        title: "Option order awaiting approval",
        body: "buy to open 2 contracts AAPL $250 call exp 2026-12-19 · limit $1.75/share · $350.00 total before fees.",
        url: "/?order=o1",
        tag: "order-o1-approval",
      },
    ]);

    const closing = optionOrderRecord({
      id: "o2",
      intent: { ...pending.intent, side: "sell", longOption: { ...pending.intent.longOption!, side: "sell-to-close" } },
    });
    bus.publish({ type: "order", order: closing });
    await flush();
    assert.equal(push.payloads.length, 2);
    assert.equal(push.payloads[1]?.title, "Option order awaiting approval");
    assert.match(push.payloads[1]?.body ?? "", /^sell to close 2 contracts AAPL \$250 call/);

    // The errorless transitional claim is not news; an error means the send may have reached Robinhood.
    bus.publish({ type: "order", order: { ...pending, status: "triggering" } });
    await flush();
    assert.equal(push.payloads.length, 2);
    const uncertain = { ...pending, status: "triggering" as const, error: "Option submission is uncertain. Reconcile with Robinhood before any retry." };
    bus.publish({ type: "order", order: uncertain });
    bus.publish({ type: "order", order: uncertain });
    await flush();
    assert.equal(push.payloads.length, 3);
    assert.equal(push.payloads[2]?.title, "Option submission uncertain");
    assert.equal(push.payloads[2]?.tag, "order-o1-uncertain");
    assert.match(push.payloads[2]?.body ?? "", /AAPL \$250 call exp 2026-12-19 · buy to open 2 contracts/);
    assert.match(push.payloads[2]?.body ?? "", /Reconcile with Robinhood/);

    bus.publish({ type: "order", order: { ...pending, status: "submitted", brokerOrderId: "b1" } });
    await flush();
    assert.equal(push.payloads.length, 4);
    const submitted = push.payloads[3];
    assert.ok(submitted);
    assert.equal(submitted.title, "Option order submitted");
    assert.equal(submitted.tag, "order-o1");
    assert.match(submitted.body, /Submitted to the broker; not filled/);
    assert.doesNotMatch(submitted.title, /Bought|Sold/);
  });

  it("pages one after-hours approval for a strategy order without an owner message", async () => {
    const pending = afterHoursEquityRecord({
      id: "o-after-pending",
      status: "pending_approval",
      intent: { ...orderRecord().intent, symbol: "XLE", side: "sell", quantity: 3, limitPrice: 95.5 },
    });
    // A general pending order with neither an owner message nor the after-hours marker stays silent.
    bus.publish({ type: "order", order: orderRecord({ id: "o-general-pending", status: "pending_approval" }) });
    bus.publish({ type: "order", order: pending, simRunId: "sim1" });
    await flush();
    assert.equal(push.payloads.length, 0);

    bus.publish({ type: "order", order: pending });
    bus.publish({ type: "order", order: pending });
    nowMs += 61_000;
    bus.publish({ type: "order", order: pending });
    await flush();
    assert.equal(push.payloads.length, 1);
    const alert = push.payloads[0];
    assert.ok(alert);
    assert.equal(alert.title, "After-hours order awaiting approval");
    assert.equal(alert.tag, "order-o-after-pending-approval");
    assert.equal(alert.url, "/?order=o-after-pending");
    assert.match(alert.body, /sell 3 XLE/);
    assert.match(alert.body, /\$95\.50/);
    assert.match(alert.body, /limit/);
    assert.doesNotMatch(alert.body, /submitted|filled|sent/i);
  });

  it("keeps owner and option approval precedence over after-hours approval notices", async () => {
    const ownerOption = optionOrderRecord({ id: "o-owner-option", ownerMessageId: "owner-1" });
    const afterHoursOption = optionOrderRecord({
      id: "o-after-option",
      verdict: {
        approved: true,
        isExit: false,
        checks: [{ rule: "market_hours_24h", ok: true, detail: "Robinhood 24 Hour Market" }],
      },
    });
    const afterHoursOwner = afterHoursEquityRecord({
      id: "o-after-owner",
      status: "pending_approval",
      ownerMessageId: "owner-1",
      intent: { ...orderRecord().intent, symbol: "NVDA", side: "buy", quantity: 2, limitPrice: 187.42 },
    });
    bus.publish({ type: "order", order: ownerOption });
    bus.publish({ type: "order", order: afterHoursOption });
    bus.publish({ type: "order", order: afterHoursOwner });
    await flush();
    assert.equal(push.payloads.length, 3);
    assert.equal(push.payloads[0]?.title, "Option order awaiting approval");
    assert.equal(push.payloads[0]?.tag, "order-o-owner-option-approval");
    assert.equal(push.payloads[1]?.title, "Option order awaiting approval");
    assert.equal(push.payloads[1]?.tag, "order-o-after-option-approval");
    assert.equal(push.payloads[2]?.title, "Owner order awaiting approval");
    assert.equal(push.payloads[2]?.tag, "order-o-after-owner-approval");
    assert.match(push.payloads[2]?.body ?? "", /buy 2 NVDA/);
    for (const payload of push.payloads) {
      assert.doesNotMatch(payload?.title ?? "", /After-hours order awaiting approval/);
    }
  });

  it("pages one uncertain after-hours buy submission and warns unverified fills cannot be protected", async () => {
    const claim = afterHoursEquityRecord({
      id: "o-after-buy",
      status: "triggering",
      intent: { ...orderRecord().intent, symbol: "NVDA", side: "buy", quantity: 2, limitPrice: 187.42 },
    });
    bus.publish({ type: "order", order: claim, simRunId: "sim1" });
    bus.publish({ type: "order", order: claim });
    await flush();
    assert.equal(push.payloads.length, 0);

    const uncertain = { ...claim, error: "placement timed out before a broker response" };
    bus.publish({ type: "order", order: uncertain });
    bus.publish({ type: "order", order: uncertain });
    nowMs += 61_000;
    bus.publish({ type: "order", order: uncertain });
    await flush();
    assert.equal(push.payloads.length, 1);
    const alert = push.payloads[0];
    assert.ok(alert);
    assert.equal(alert.title, "After-hours submission uncertain");
    assert.equal(alert.tag, "order-o-after-buy-uncertain");
    assert.equal(alert.url, "/?order=o-after-buy");
    assert.match(alert.body, /buy 2 NVDA/);
    assert.match(alert.body, /limit \$187\.42/);
    assert.match(alert.body, /submission unconfirmed/);
    assert.match(alert.body, /may have accepted or filled/);
    assert.match(alert.body, /do not retry/);
    assert.match(alert.body, /Unverified fills cannot be protected/);
    assert.doesNotMatch(alert.body, /Remaining shares may be unprotected/);
    assert.match(alert.body, /placement timed out/);
  });

  it("pages one uncertain after-hours sell submission and warns remaining shares may be unprotected", async () => {
    const claim = afterHoursEquityRecord({
      id: "o-night-sell",
      status: "triggering",
      intent: { ...orderRecord().intent, symbol: "XLE", side: "sell", quantity: 3, limitPrice: 95.5 },
    });
    bus.publish({ type: "order", order: claim });
    await flush();
    assert.equal(push.payloads.length, 0);

    const uncertain = { ...claim, error: "broker response lost" };
    bus.publish({ type: "order", order: uncertain });
    nowMs += 61_000;
    bus.publish({ type: "order", order: uncertain });
    await flush();
    assert.equal(push.payloads.length, 1);
    const alert = push.payloads[0];
    assert.ok(alert);
    assert.equal(alert.title, "After-hours submission uncertain");
    assert.equal(alert.tag, "order-o-night-sell-uncertain");
    assert.equal(alert.url, "/?order=o-night-sell");
    assert.match(alert.body, /sell 3 XLE/);
    assert.match(alert.body, /limit \$95\.50/);
    assert.match(alert.body, /submission unconfirmed/);
    assert.match(alert.body, /do not retry/);
    assert.match(alert.body, /Remaining shares may be unprotected\./);
    assert.doesNotMatch(alert.body, /cannot be protected/);
  });

  it("marks after-hours submitted equities as Order submitted and not filled, never Bought or Sold", async () => {
    const sell = afterHoursEquityRecord({
      id: "o-after-sell",
      intent: { ...orderRecord().intent, symbol: "XLE", side: "sell", quantity: 3, limitPrice: 95.5 },
    });
    bus.publish({ type: "order", order: sell });
    bus.publish({ type: "order", order: sell });
    nowMs += 61_000;
    bus.publish({ type: "order", order: sell });
    await flush();
    assert.equal(push.payloads.length, 1);
    const submittedSell = push.payloads[0];
    assert.ok(submittedSell);
    assert.equal(submittedSell.title, "Order submitted");
    assert.equal(submittedSell.tag, "order-o-after-sell");
    assert.equal(submittedSell.url, "/?order=o-after-sell");
    assert.match(submittedSell.body, /sell 3 XLE/);
    assert.match(submittedSell.body, /\$95\.50/);
    assert.match(submittedSell.body, /not filled/);
    assert.doesNotMatch(submittedSell.title, /Bought|Sold/);
    assert.doesNotMatch(submittedSell.body, /Bought|Sold/);

    const buy = afterHoursEquityRecord({
      id: "o-after-buy-submitted",
      intent: { ...orderRecord().intent, symbol: "NVDA", side: "buy", quantity: 0.62, limitPrice: 187.42 },
    });
    bus.publish({ type: "order", order: buy });
    await flush();
    assert.equal(push.payloads.length, 2);
    const submittedBuy = push.payloads[1];
    assert.ok(submittedBuy);
    assert.equal(submittedBuy.title, "Order submitted");
    assert.match(submittedBuy.body, /buy 0\.62 NVDA/);
    assert.match(submittedBuy.body, /\$187\.42/);
    assert.match(submittedBuy.body, /not filled/);
    assert.doesNotMatch(submittedBuy.title, /Bought|Sold/);
    assert.doesNotMatch(submittedBuy.body, /Bought|Sold/);
  });

  it("keeps crypto submitted notices unchanged even with a 24h-market check", async () => {
    bus.publish({
      type: "order",
      order: afterHoursEquityRecord({
        id: "o-crypto",
        intent: { ...orderRecord().intent, symbol: "BTC-USD", side: "buy", quantity: 0.5, limitPrice: 65000 },
      }),
    });
    await flush();
    assert.equal(push.payloads.length, 1);
    const submitted = push.payloads[0];
    assert.ok(submitted);
    assert.equal(submitted.title, "Bought 0.5 BTC-USD");
    assert.equal(submitted.tag, "order-o-crypto");
  });

  it("pages once when filled managed protection degrades to unconfirmed/paused and dedupes repeats", async () => {
    const degraded = managedParentRecord({
      id: "o-prot-filled",
      status: "filled",
      error: PROTECTION_PAUSED,
      extendedProtection: { state: "unconfirmed", triggerPrice: 140, limitFloor: 140, remainingShares: 2, checkedAt: NOW },
    });
    bus.publish({ type: "order", order: degraded, simRunId: "sim1" });
    bus.publish({ type: "order", order: degraded });
    await flush();
    assert.equal(push.payloads.length, 1);
    const alert = push.payloads[0];
    assert.ok(alert);
    assert.equal(alert.title, "Equity protection needs attention");
    assert.equal(alert.tag, "order-o-prot-filled-protection-1");
    assert.equal(alert.url, "/?order=o-prot-filled");
    assert.match(alert.body, /NVDA/);
    assert.match(alert.body, /2 shares remaining/);
    assert.match(alert.body, /paused by trading controls/);
    assert.match(alert.body, /Check the position in Robinhood/);
    assert.match(alert.body, /do not assume a protective sale will execute/);
    assert.match(alert.body, /best-effort, not guaranteed/);
    assert.doesNotMatch(alert.body, /broker-parent-1/);
    assert.doesNotMatch(alert.title + alert.tag + alert.url, /broker-parent-1/);

    bus.publish({ type: "order", order: degraded });
    nowMs += 61_000;
    bus.publish({ type: "order", order: degraded });
    await flush();
    assert.equal(push.payloads.length, 1);

    const changed = {
      ...degraded,
      error: PROTECTION_UNAVAILABLE,
      extendedProtection: { ...degraded.extendedProtection!, checkedAt: NOW + 61_000 },
    };
    bus.publish({ type: "order", order: changed });
    await flush();
    assert.equal(push.payloads.length, 2);
    assert.equal(push.payloads[1]?.tag, "order-o-prot-filled-protection-2");
    assert.match(push.payloads[1]?.body ?? "", /contingent protection may be inactive/);
  });

  it("asks for a decision once when a triggered buy can still fill even before the first fill", async () => {
    const triggered = managedParentRecord({
      id: "o-unfilled-triggered",
      status: "submitted",
      filledQuantity: 0,
      error: "The buy remainder may still fill.",
      extendedProtection: { state: "triggered", triggerPrice: 140, limitFloor: 140, remainingShares: 0, checkedAt: NOW },
    });
    bus.publish({ type: "order", order: triggered, simRunId: "sim-1" });
    bus.publish({ type: "order", order: triggered });
    bus.publish({ type: "order", order: triggered });
    await flush();
    assert.equal(push.payloads.length, 1);
    assert.equal(push.payloads[0]?.title, "Triggered buy still working");
    assert.equal(push.payloads[0]?.url, "/?order=o-unfilled-triggered");
    assert.match(push.payloads[0]?.body ?? "", /decide whether to request cancellation/);
    assert.match(push.payloads[0]?.body ?? "", /not a confirmed cancellation/);
  });

  it("pages partial, monitoring and triggered managed degradations carrying unavailable or risk-denied errors", async () => {
    bus.publish({
      type: "order",
      order: managedParentRecord({
        id: "o-prot-partial",
        status: "partially_filled",
        filledQuantity: 1,
        error: PROTECTION_UNAVAILABLE,
        extendedProtection: { state: "unconfirmed", triggerPrice: 140, limitFloor: 140, remainingShares: 1, checkedAt: NOW },
      }),
    });
    bus.publish({
      type: "order",
      order: managedParentRecord({
        id: "o-prot-stale",
        status: "filled",
        error: PROTECTION_UNAVAILABLE,
        extendedProtection: { state: "monitoring", triggerPrice: 140, limitFloor: 140, remainingShares: 3, checkedAt: NOW - 30 * 60_000 },
      }),
    });
    bus.publish({
      type: "order",
      order: managedParentRecord({
        id: "o-prot-risk",
        status: "filled",
        error: "Contingent protection paused by risk controls (day_trades). Confirmed shares may be unprotected.",
        extendedProtection: { state: "triggered", triggerPrice: 140, limitFloor: 140, remainingShares: 2, checkedAt: NOW },
      }),
    });
    bus.publish({
      type: "order",
      order: managedParentRecord({
        id: "o-prot-new-error",
        status: "filled",
        error: "A future protection check failed.",
        extendedProtection: { state: "triggered", triggerPrice: 140, limitFloor: 140, remainingShares: 2, checkedAt: NOW },
      }),
    });
    await flush();
    assert.equal(push.payloads.length, 4);
    assert.deepEqual(push.payloads.map((payload) => payload.tag), [
      "order-o-prot-partial-protection-1",
      "order-o-prot-stale-protection-1",
      "order-o-prot-risk-protection-1",
      "order-o-prot-new-error-protection-1",
    ]);
    for (const payload of push.payloads) assert.equal(payload.title, "Equity protection needs attention");
    assert.match(push.payloads[0]?.body ?? "", /1 share remaining/);
    assert.match(push.payloads[1]?.body ?? "", /3 shares remaining/);
    assert.match(push.payloads[1]?.body ?? "", /contingent protection may be inactive/);
    assert.match(push.payloads[2]?.body ?? "", /paused by risk controls \(day_trades\)/);
    assert.match(push.payloads[3]?.body ?? "", /future protection check failed/);
  });

  it("re-alerts after recovery to monitoring and after completion when protection degrades again", async () => {
    const degraded = managedParentRecord({
      id: "o-prot-recover",
      status: "filled",
      error: PROTECTION_PAUSED,
      extendedProtection: { state: "unconfirmed", triggerPrice: 140, limitFloor: 140, remainingShares: 2, checkedAt: NOW },
    });
    bus.publish({ type: "order", order: degraded });
    await flush();
    assert.equal(push.payloads.length, 1);
    assert.equal(push.payloads[0]?.tag, "order-o-prot-recover-protection-1");

    const recovery = { ...degraded, extendedProtection: { ...degraded.extendedProtection!, state: "monitoring" as const, checkedAt: NOW + 1_000 } };
    delete recovery.error;
    bus.publish({ type: "order", order: recovery });
    await flush();
    assert.equal(push.payloads.length, 1);

    // No clock advance: a new episode must not be swallowed by the per-tag debounce.
    bus.publish({ type: "order", order: degraded });
    bus.publish({ type: "order", order: degraded });
    await flush();
    assert.equal(push.payloads.length, 2);
    assert.equal(push.payloads[1]?.tag, "order-o-prot-recover-protection-2");

    const complete = { ...degraded, extendedProtection: { ...degraded.extendedProtection!, state: "complete" as const, remainingShares: 0 } };
    delete complete.error;
    bus.publish({ type: "order", order: complete });
    bus.publish({ type: "order", order: degraded });
    await flush();
    assert.equal(push.payloads.length, 3);
    assert.equal(push.payloads[2]?.tag, "order-o-prot-recover-protection-3");
  });

  it("keeps healthy, regular and pre-fill triggering orders off the protection-degraded path", async () => {
    bus.publish({ type: "order", order: orderRecord({ id: "o-regular-filled", status: "filled" }) });
    bus.publish({ type: "order", order: managedParentRecord({ id: "o-prot-healthy" }) });
    bus.publish({
      type: "order",
      order: managedParentRecord({
        id: "o-prot-complete",
        extendedProtection: { state: "complete", triggerPrice: 140, limitFloor: 140, remainingShares: 0, checkedAt: NOW },
      }),
    });
    await flush();
    assert.equal(push.payloads.length, 0);

    const triggeringParent = managedParentRecord({
      id: "o-prot-triggering",
      status: "triggering",
      error: "Buy submission unconfirmed: Robinhood may have accepted or filled it; Longbow cannot protect an unverified fill. Do not resubmit. Check Robinhood and reconcile.",
      extendedProtection: { state: "unconfirmed", triggerPrice: 140, limitFloor: 140, remainingShares: 2, checkedAt: NOW },
    });
    bus.publish({ type: "order", order: triggeringParent });
    await flush();
    assert.equal(push.payloads.length, 1);
    assert.equal(push.payloads[0]?.title, "After-hours submission uncertain");
    assert.equal(push.payloads[0]?.tag, "order-o-prot-triggering-uncertain");
    assert.doesNotMatch(push.payloads[0]?.title ?? "", /protection degraded/i);

    const child = orderRecord({
      id: "o-child-sell",
      status: "triggering",
      intent: { ...orderRecord().intent, symbol: "NVDA", side: "sell", quantity: 2, limitPrice: 140 },
      verdict: { approved: true, isExit: true, checks: [{ rule: "market_hours_24h", ok: true, detail: "Robinhood 24 Hour Market" }] },
      error: "Protective sale unconfirmed: Robinhood may have accepted or filled it. Do not resubmit. Check Robinhood and reconcile.",
    });
    bus.publish({ type: "order", order: child });
    await flush();
    assert.equal(push.payloads.length, 2);
    assert.equal(push.payloads[1]?.title, "After-hours submission uncertain");
    assert.equal(push.payloads[1]?.tag, "order-o-child-sell-uncertain");
    assert.match(push.payloads[1]?.body ?? "", /Remaining shares may be unprotected\./);
    for (const payload of push.payloads) assert.doesNotMatch(payload.title, /protection degraded/i);
  });

  it("alerts on the first degraded replay seen by a fresh notifier and dedupes repeats", async () => {
    const bus2 = createEventBus();
    const push2 = fakePush();
    const stop = startNotifier({ bus: bus2, push: push2, log });
    const degraded = managedParentRecord({
      id: "o-prot-startup",
      status: "partially_filled",
      error: PROTECTION_UNAVAILABLE,
      extendedProtection: { state: "monitoring", triggerPrice: 140, limitFloor: 140, remainingShares: 1, checkedAt: NOW - 30 * 60_000 },
    });
    bus2.publish({ type: "order", order: degraded });
    bus2.publish({ type: "order", order: degraded });
    await flush();
    assert.equal(push2.payloads.length, 1);
    assert.equal(push2.payloads[0]?.title, "Equity protection needs attention");
    assert.equal(push2.payloads[0]?.tag, "order-o-prot-startup-protection-1");
    stop();
  });

  it("sends once for a submitted order and again on failure", async () => {
    const order = orderRecord();
    bus.publish({ type: "order", order });
    bus.publish({ type: "order", order });
    await flush();
    assert.equal(push.payloads.length, 1);
    const first = push.payloads[0];
    assert.ok(first);
    assert.equal(first.title, "Bought 0.62 NVDA");
    assert.equal(first.tag, "order-o1");
    assert.equal(first.url, "/?order=o1");
    assert.match(first.body, /187\.42/);
    assert.match(first.body, /NVDA breaks out above resistance on strong volume\./);

    bus.publish({ type: "order", order: { ...order, status: "failed", error: "broker rejected: insufficient buying power" } });
    await flush();
    assert.equal(push.payloads.length, 2);
    const failed = push.payloads[1];
    assert.ok(failed);
    assert.equal(failed.title, "Order failed");
    assert.match(failed.body, /NVDA/);
    assert.match(failed.body, /insufficient buying power/);
  });

  it("says Sold with a whole quantity", async () => {
    bus.publish({
      type: "order",
      order: orderRecord({ intent: { ...orderRecord().intent, side: "sell", symbol: "XLE", quantity: 3 } }),
    });
    await flush();
    const first = push.payloads[0];
    assert.ok(first);
    assert.equal(first.title, "Sold 3 XLE");
  });

  it("ignores order events from simulation runs", async () => {
    bus.publish({ type: "order", order: orderRecord(), simRunId: "sim1" });
    await flush();
    assert.equal(push.payloads.length, 0);
  });

  it("notifies only when a halt is newly added, debounced per tag", async () => {
    bus.publish({ type: "status", status: statusResponse(["daily_loss"]) });
    bus.publish({ type: "status", status: statusResponse(["daily_loss"]) });
    await flush();
    assert.equal(push.payloads.length, 1);
    const halt = push.payloads[0];
    assert.ok(halt);
    assert.equal(halt.title, "Trading halted");
    assert.equal(halt.tag, "halt");
    assert.match(halt.body, /Daily loss limit reached/);

    // Cleared, then re-added inside the debounce window: still one push.
    nowMs += 10_000;
    bus.publish({ type: "status", status: statusResponse([]) });
    bus.publish({ type: "status", status: statusResponse(["daily_loss"]) });
    await flush();
    assert.equal(push.payloads.length, 1);

    // After the window the re-added halt pages again.
    nowMs += 61_000;
    bus.publish({ type: "status", status: statusResponse([]) });
    bus.publish({ type: "status", status: statusResponse(["daily_loss", "kill_switch"]) });
    await flush();
    assert.equal(push.payloads.length, 2);
    const second = push.payloads[1];
    assert.ok(second);
    assert.match(second.body, /Kill switch engaged/);
  });

  it("pages on agent sign-in and on broker drops after connected", async () => {
    bus.publish({ type: "status", status: statusResponse([], "running", "connected") });
    await flush();
    assert.equal(push.payloads.length, 0);

    bus.publish({ type: "status", status: statusResponse([], "needs_login", "connected") });
    bus.publish({ type: "status", status: statusResponse([], "needs_login", "needs_auth") });
    await flush();
    assert.equal(push.payloads.length, 2);
    assert.equal(push.payloads[0]?.title, "Muse sign-in needed");
    assert.equal(push.payloads[0]?.tag, "agent");
    assert.equal(push.payloads[1]?.title, "Robinhood disconnected");
    assert.equal(push.payloads[1]?.tag, "broker");

    // A broker error without a preceding connected state stays silent.
    nowMs += 61_000;
    bus.publish({ type: "status", status: statusResponse([], "idle", "disconnected") });
    bus.publish({ type: "status", status: statusResponse([], "idle", "error") });
    await flush();
    assert.equal(push.payloads.length, 2);
  });

  it("stays silent on post-close journal entries: the daily report replaces the day review", async () => {
    const entry = {
      id: "j1",
      at: NOW,
      cycleId: "post_close_2026-10-26",
      action: "hold" as const,
      summary: "Flat day, no entries. Awaiting breakout.",
      rationale: "No setups met the bar.",
      evidence: [],
    };
    bus.publish({ type: "journal", entry });
    bus.publish({ type: "journal", entry: { ...entry, id: "j2" } });
    await flush();
    assert.equal(push.payloads.length, 0);
  });

  it("pushes published reports with the headline and a deep link", async () => {
    const daily = {
      id: "daily-2026-10-26",
      kind: "daily" as const,
      at: NOW,
      periodStart: "2026-10-26",
      periodEnd: "2026-10-26",
      headline: "Flat day, no entries; one stop exit held the loss to plan.",
      pnl: 12.3,
      pnlPct: 1.02,
    };
    bus.publish({ type: "report", report: daily });
    bus.publish({ type: "report", report: daily });
    const weekly = {
      id: "weekly-2026-10-26",
      kind: "weekly" as const,
      at: NOW,
      periodStart: "2026-10-26",
      periodEnd: "2026-10-30",
      headline: "Up 2% on two disciplined exits.",
    };
    bus.publish({ type: "report", report: weekly });
    const trade = {
      id: "trade-NVDA-123",
      kind: "trade" as const,
      at: NOW,
      symbol: "NVDA",
      periodStart: "2026-10-20",
      periodEnd: "2026-10-26",
      headline: "Sold NVDA into strength at the time stop.",
      grade: "B" as const,
    };
    bus.publish({ type: "report", report: trade });
    await flush();
    // The duplicate daily publish collapses onto the same tag.
    assert.equal(push.payloads.length, 3);
    assert.equal(push.payloads[0]?.title, "Daily report");
    assert.equal(push.payloads[0]?.tag, "report-daily-2026-10-26");
    assert.equal(push.payloads[0]?.url, "/?report=daily-2026-10-26");
    assert.equal(push.payloads[0]?.body, daily.headline);
    assert.equal(push.payloads[1]?.title, "Weekly report");
    assert.equal(push.payloads[1]?.tag, "report-weekly-2026-10-26");
    assert.equal(push.payloads[2]?.title, "Trade report · NVDA");
    assert.equal(push.payloads[2]?.tag, "report-trade-NVDA-123");
    assert.equal(push.payloads[2]?.url, "/?report=trade-NVDA-123");
  });

  it("ignores report events from simulation runs", async () => {
    bus.publish({
      type: "report",
      report: {
        id: "daily-2026-10-26",
        kind: "daily",
        at: NOW,
        periodStart: "2026-10-26",
        periodEnd: "2026-10-26",
        headline: "Sim day.",
      },
      simRunId: "sim1",
    });
    await flush();
    assert.equal(push.payloads.length, 0);
  });

  it("sends one morning plan per day from the pre-open cycle", async () => {
    const entry = {
      id: "b1",
      at: NOW,
      cycleId: "pre_open_2026-10-26",
      action: "watch" as const,
      summary: "Sideways tape; exit CDNS before earnings, watch AAPL above 330.",
      rationale: "Plan for the day.",
      evidence: [],
    };
    bus.publish({ type: "journal", entry });
    bus.publish({ type: "journal", entry: { ...entry, id: "b2" } });
    await flush();
    assert.equal(push.payloads.length, 1);
    assert.equal(push.payloads[0]?.title, "Morning plan");
    assert.equal(push.payloads[0]?.tag, "brief");
    assert.equal(push.payloads[0]?.body, entry.summary);
  });

  it("notifies when a simulation finishes or fails, once per run", async () => {
    bus.publish({ type: "sim", run: simRun("running") });
    await flush();
    assert.equal(push.payloads.length, 0);

    bus.publish({ type: "sim", run: simRun("done") });
    bus.publish({ type: "sim", run: simRun("done") });
    await flush();
    assert.equal(push.payloads.length, 1);
    const done = push.payloads[0];
    assert.ok(done);
    assert.equal(done.title, "Simulation finished");
    assert.equal(done.tag, "sim-sim1");
    assert.equal(done.url, "/?sim=sim1");
    assert.match(done.body, /\+12\.3%/);
    assert.match(done.body, /\+8\.1%/);

    bus.publish({ type: "sim", run: { ...simRun("failed", "sim2"), error: "data gap on 2026-09-14" } });
    await flush();
    assert.equal(push.payloads.length, 2);
    assert.equal(push.payloads[1]?.title, "Simulation failed");
    assert.match(push.payloads[1]?.body ?? "", /data gap/);
  });

  it("stops after unsubscribe and never throws into the bus", async () => {
    const off = startNotifier({ bus, push, log, now: () => nowMs });
    off();
    bus.publish({ type: "order", order: orderRecord() });
    bus.publish({ type: "order", order: undefined as never });
    await flush();
    assert.equal(push.payloads.length, 1);
  });
});

describe("push notifier event filtering", () => {
  it("ignores non-terminal sim runs and unrelated events", async () => {
    const bus = createEventBus();
    const push = fakePush();
    startNotifier({ bus, push, log });
    const event: ServerEvent = {
      type: "message",
      message: { id: "m1", at: NOW, role: "assistant", text: "hello" },
      simRunId: "sim9",
    };
    bus.publish(event);
    bus.publish({ type: "status", status: statusResponse() });
    await flush();
    assert.equal(push.payloads.length, 0);
  });
});
