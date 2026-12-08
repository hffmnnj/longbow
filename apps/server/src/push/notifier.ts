import {
  isCryptoSymbol,
  type HaltReason,
  type JournalEntry,
  type LongOptionTicket,
  type OrderRecord,
  type PushPayload,
  type ReportSummary,
  type ServerEvent,
  type SimRun,
  type StatusResponse,
} from "@rh/shared";
import type { EventBus, Logger } from "../ports.ts";
import type { PushService } from "./service.ts";

export interface NotifierDeps {
  bus: EventBus;
  push: PushService;
  log: Logger;
  /** Defaults to Date.now; inject a fake clock in tests to control the debounce. */
  now?: () => number;
}

/** The same tag is not pushed twice inside this window. */
const DEBOUNCE_MS = 60_000;

/** Only these halts page the phone; mode_off and broker_disconnected have their own signals. */
const NOTIFY_HALTS = new Set<HaltReason>(["daily_loss", "drawdown", "kill_switch"]);

const HALT_LABELS: Record<"daily_loss" | "drawdown" | "kill_switch", string> = {
  daily_loss: "Daily loss limit reached",
  drawdown: "Monthly drawdown limit reached",
  kill_switch: "Kill switch engaged",
};

const AFTER_HOURS_EQUITY_RULE = "market_hours_24h";

/** After-Hours (24 Hour Market) equities, excluding option tickets and crypto pairs. */
function isAfterHoursEquity(order: OrderRecord): boolean {
  return (
    order.intent.longOption === undefined &&
    !isCryptoSymbol(order.intent.symbol) &&
    order.verdict.checks.some((check) => check.rule === AFTER_HOURS_EQUITY_RULE)
  );
}

function formatQty(quantity: number): string {
  return Number.isInteger(quantity) ? String(quantity) : String(Number(quantity.toFixed(4)));
}

function optionSideLabel(ticket: LongOptionTicket): string {
  return ticket.side === "buy-to-open" ? "buy to open" : "sell to close";
}

function optionStrike(cents: number): string {
  const dollars = cents / 100;
  return Number.isInteger(dollars) ? String(dollars) : dollars.toFixed(2);
}

function optionContracts(ticket: LongOptionTicket): string {
  return ticket.contracts === 1 ? "1 contract" : `${ticket.contracts} contracts`;
}

/** Ticker, type, strike and expiry: the exact contract the owner is deciding on. */
function optionContract(ticket: LongOptionTicket): string {
  return `${ticket.symbol} $${optionStrike(ticket.strikeCents)} ${ticket.contractType} exp ${ticket.expiration}`;
}

/**
 * Contract terms with the total at the limit before fees. `limitCents` is cents
 * per share and one contract is 100 shares, so contracts × limitCents is the
 * dollar total: 2 contracts at $1.75 is $350, never $3.50.
 */
function optionTerms(ticket: LongOptionTicket): string {
  const total = ticket.contracts * ticket.limitCents;
  return `${optionSideLabel(ticket)} ${optionContracts(ticket)} ${optionContract(ticket)} · limit $${(ticket.limitCents / 100).toFixed(2)}/share · $${total.toFixed(2)} total before fees`;
}

function firstSentence(text: string): string {
  const sentence = (text.match(/^.*?[.!?](\s|$)/s)?.[0] ?? text).trim();
  return sentence.length > 280 ? `${sentence.slice(0, 277)}…` : sentence;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown";
}

/**
 * Degraded managed protection on a filled parent buy, when confirmed shares
 * remain. Watch paths keep the monitoring/triggered state while reporting
 * unavailable/paused errors, so an `unconfirmed` state is not required. Treat
 * any parent error as degraded rather than depending on exact error wording.
 * Pre-fill statuses are excluded:
 * a `triggering` buy (or a protective-sell child, which carries no protection
 * payload) is submission uncertainty, handled by the uncertain-send notices.
 */
function protectionDegradation(order: OrderRecord): string | undefined {
  const protection = order.extendedProtection;
  if (
    protection === undefined ||
    protection.state === "complete" ||
    !Number.isFinite(protection.remainingShares) ||
    protection.remainingShares <= 0 ||
    order.intent.side !== "buy" ||
    order.intent.longOption !== undefined ||
    isCryptoSymbol(order.intent.symbol) ||
    order.status === "pending_approval" ||
    order.status === "triggering" ||
    order.status === "rejected_risk" ||
    order.status === "rejected_user" ||
    order.status === "expired"
  )
    return undefined;
  const error = order.error?.trim();
  if (error === undefined || error === "") return undefined;
  return error;
}

/**
 * Watches the bus and pushes what matters in an automatic system: owner
 * approvals, submissions and failures, trading halts, agent/broker disconnects,
 * report publications, and finished simulations. Simulation live events carry
 * `simRunId` and are ignored; only the terminal `sim` run event notifies.
 *
 * Sending never throws into the bus: failures are logged and dropped.
 */
export function startNotifier(deps: NotifierDeps): () => void {
  const { bus, push, log } = deps;
  const now = deps.now ?? Date.now;
  /** Order ids already notified, per id and status. */
  const seenOrders = new Set<string>();
  /** Current protection-degradation signature per protected order; cleared on recovery. */
  const degradedProtectionByOrder = new Map<string, string>();
  /** Degradation episode count per protected order, so a redegradation gets a fresh push tag. */
  const protectionEpisodeByOrder = new Map<string, number>();
  /** A triggered working buy needs its own per-order owner decision, even before its first fill. */
  const seenTriggeredBuys = new Set<string>();
  /** Simulation runs already notified, per run id. */
  const seenSims = new Set<string>();
  /** Last push time per tag, for the debounce. */
  const lastSentByTag = new Map<string, number>();
  let lastHalts: HaltReason[] = [];
  let lastAgentState: string | undefined;
  let lastBrokerState: string | undefined;
  /** ISO day of the last pre-open plan, so the morning brief is sent at most once a day. */
  let lastBriefDay: string | undefined;

  function deliver(payload: PushPayload): void {
    try {
      if (payload.tag !== undefined) {
        const at = now();
        const last = lastSentByTag.get(payload.tag);
        if (last !== undefined && at - last < DEBOUNCE_MS) return;
        lastSentByTag.set(payload.tag, at);
      }
      void Promise.resolve()
        .then(() => push.send(payload))
        .then(
          (result) => {
            log.info("push sent", { tag: payload.tag, ...result });
          },
          (error: unknown) => {
            log.warn("push failed", { tag: payload.tag, error: errorMessage(error) });
          },
        );
    } catch (error) {
      log.warn("push failed", { tag: payload.tag, error: errorMessage(error) });
    }
  }

  function onOrder(order: OrderRecord): void {
    const triggeredWorkingBuy = order.intent.side === "buy" && order.intent.longOption === undefined &&
      !isCryptoSymbol(order.intent.symbol) && order.brokerOrderId !== undefined &&
      (order.status === "submitted" || order.status === "partially_filled") &&
      order.extendedProtection?.state === "triggered";
    if (triggeredWorkingBuy && !seenTriggeredBuys.has(order.id)) {
      seenTriggeredBuys.add(order.id);
      deliver({
        title: "Triggered buy still working",
        body: `${order.intent.symbol}: the buy remainder may still fill. Review this order to decide whether to request cancellation. A request is not a confirmed cancellation; local protection is best effort.`,
        url: `/?order=${order.id}`,
        tag: `order-${order.id}-triggered-buy`,
      });
    }
    const degradation = protectionDegradation(order);
    if (order.extendedProtection !== undefined && degradation === undefined) {
      // A healthy/complete protected snapshot is a recovery: the next
      // degradation is a new episode and must page again.
      degradedProtectionByOrder.delete(order.id);
    }
    let protectionDegraded = false;
    if (degradation !== undefined && order.extendedProtection !== undefined) {
      protectionDegraded = true;
      const remainingShares = order.extendedProtection.remainingShares;
      const signature =
        order.extendedProtection.state + "|" + formatQty(remainingShares) + "|" + degradation;
      if (degradedProtectionByOrder.get(order.id) !== signature) {
        degradedProtectionByOrder.set(order.id, signature);
        const episode = (protectionEpisodeByOrder.get(order.id) ?? 0) + 1;
        protectionEpisodeByOrder.set(order.id, episode);
        deliver({
          title: "Equity protection needs attention",
          body: `${order.intent.symbol} · ${formatQty(remainingShares)} ${remainingShares === 1 ? "share" : "shares"} remaining. ${degradation.slice(0, 200)} Check the position in Robinhood; do not assume a protective sale will execute — local protection is best-effort, not guaranteed.`,
          url: "/?order=" + order.id,
          tag: "order-" + order.id + "-protection-" + episode,
        });
      }
    }
    if (
      protectionDegraded &&
      (order.status === "filled" || order.status === "partially_filled" || order.status === "cancelled")
    )
      return;
    if (triggeredWorkingBuy) return;
    const ticket = order.intent.longOption;
    const ownerPending = order.status === "pending_approval" && order.ownerMessageId !== undefined;
    /** Option tickets await explicit approval even when no owner chat message routed them. */
    const optionPending = order.status === "pending_approval" && ticket !== undefined;
    /** An uncertain option send keeps its durable `triggering` claim and only carries an error. */
    const optionUncertain = order.status === "triggering" && ticket !== undefined && order.error !== undefined;
    const afterHoursEquity = isAfterHoursEquity(order);
    /** An uncertain after-hours equity send likewise rests in `triggering` with an error. */
    const equityUncertain =
      order.status === "triggering" && afterHoursEquity && ticket === undefined && order.error !== undefined;
    /** Strategy after-hours equities await approval in approve mode, with no owner chat message. */
    const afterHoursPending =
      order.status === "pending_approval" && afterHoursEquity && order.ownerMessageId === undefined;
    if (
      !ownerPending &&
      !optionPending &&
      !optionUncertain &&
      !equityUncertain &&
      !afterHoursPending &&
      order.status !== "submitted" &&
      order.status !== "failed"
    )
      return;
    const key = `${order.id}:${order.status}`;
    if (seenOrders.has(key)) return;
    seenOrders.add(key);
    if (order.status === "pending_approval" && ticket !== undefined) {
      deliver({
        title: "Option order awaiting approval",
        body: `${optionTerms(ticket)}.`,
        url: `/?order=${order.id}`,
        tag: `order-${order.id}-approval`,
      });
      return;
    }
    if (ownerPending) {
      const { side, quantity, symbol, limitPrice, orderType, stopPrice } = order.intent;
      deliver({
        title: "Owner order awaiting approval",
        body: `${side} ${quantity} ${symbol} @ $${limitPrice} ${orderType === "stop_limit" ? `stop-limit (stop $${stopPrice})` : "limit"}`,
        url: `/?order=${order.id}`,
        tag: `order-${order.id}-approval`,
      });
      return;
    }
    if (afterHoursPending) {
      const { side, quantity, symbol, limitPrice } = order.intent;
      deliver({
        title: "After-hours order awaiting approval",
        body: `${side} ${formatQty(quantity)} ${symbol} @ $${limitPrice.toFixed(2)} limit.`,
        url: `/?order=${order.id}`,
        tag: `order-${order.id}-approval`,
      });
      return;
    }
    if (order.status === "triggering") {
      // The error proves a placement attempt may have reached Robinhood; the
      // errorless transitional claim is not news.
      if (ticket !== undefined && order.error !== undefined) {
        deliver({
          title: "Option submission uncertain",
          body: `${optionContract(ticket)} · ${optionSideLabel(ticket)} ${optionContracts(ticket)}: ${order.error.slice(0, 160)}`,
          url: `/?order=${order.id}`,
          tag: `order-${order.id}-uncertain`,
        });
      } else if (equityUncertain && order.error !== undefined) {
        const { side, quantity, symbol, limitPrice } = order.intent;
        deliver({
          title: "After-hours submission uncertain",
          body: `${side} ${formatQty(quantity)} ${symbol} · limit $${limitPrice.toFixed(2)}: submission unconfirmed — Robinhood may have accepted or filled it; do not retry.${side === "buy" ? " Unverified fills cannot be protected." : " Remaining shares may be unprotected."} Error: ${order.error.slice(0, 160)}`,
          url: `/?order=${order.id}`,
          tag: `order-${order.id}-uncertain`,
        });
      }
      return;
    }
    if (order.status === "submitted") {
      if (ticket !== undefined) {
        deliver({
          title: "Option order submitted",
          body: `${optionTerms(ticket)}. Submitted to the broker; not filled.`,
          url: `/?order=${order.id}`,
          // Distinct from the approval notice so an approved ticket pages twice.
          tag: `order-${order.id}`,
        });
        return;
      }
      const { side, symbol, quantity, limitPrice, thesis } = order.intent;
      const notional = quantity * limitPrice;
      if (afterHoursEquity) {
        deliver({
          title: "Order submitted",
          body: `${side} ${formatQty(quantity)} ${symbol} @ $${limitPrice.toFixed(2)} limit · $${notional.toFixed(2)} notional. Submitted to the broker; not filled.`,
          url: `/?order=${order.id}`,
          tag: `order-${order.id}`,
        });
        return;
      }
      deliver({
        title: `${side === "buy" ? "Bought" : "Sold"} ${formatQty(quantity)} ${symbol}`,
        body: `Limit $${limitPrice.toFixed(2)} · $${notional.toFixed(2)} notional. ${firstSentence(thesis)}`,
        url: `/?order=${order.id}`,
        tag: `order-${order.id}`,
      });
      return;
    }
    deliver({
      title: "Order failed",
      body: `${order.intent.symbol}: ${(order.error ?? "unknown error").slice(0, 160)}`,
      url: `/?order=${order.id}`,
      // A distinct tag from the submitted notice so a fast submit-then-fail still pages twice.
      tag: `order-${order.id}-failed`,
    });
  }

  function onStatus(status: StatusResponse): void {
    const fresh = status.halts.filter((halt) => NOTIFY_HALTS.has(halt) && !lastHalts.includes(halt));
    lastHalts = [...status.halts];
    if (fresh.length > 0) {
      const labels = fresh.map((halt) => HALT_LABELS[halt as keyof typeof HALT_LABELS]);
      deliver({
        title: "Trading halted",
        body: `${labels.join("; ")} — new entries are paused.`,
        tag: "halt",
      });
    }
    if (status.agent.state === "needs_login" && lastAgentState !== "needs_login") {
      deliver({
        title: "Muse sign-in needed",
        body: "The trading agent needs sign-in to continue.",
        tag: "agent",
      });
    }
    lastAgentState = status.agent.state;
    if (
      (status.broker.state === "needs_auth" || status.broker.state === "error") &&
      lastBrokerState === "connected"
    ) {
      deliver({
        title: "Robinhood disconnected",
        body: "The Robinhood connection dropped — reconnect to resume trading.",
        tag: "broker",
      });
    }
    lastBrokerState = status.broker.state;
  }

  function onJournal(entry: JournalEntry): void {
    const day = new Date(entry.at).toISOString().slice(0, 10);
    if (entry.cycleId === undefined || !entry.cycleId.startsWith("pre_open")) return;
    if (lastBriefDay === day) return;
    lastBriefDay = day;
    deliver({ title: "Morning plan", body: entry.summary, tag: "brief" });
  }

  function onReport(report: ReportSummary): void {
    const title =
      report.kind === "daily"
        ? "Daily report"
        : report.kind === "weekly"
          ? "Weekly report"
          : `Trade report · ${report.symbol ?? "?"}`;
    deliver({ title, body: report.headline, url: `/?report=${report.id}`, tag: `report-${report.id}` });
  }

  function onSim(run: SimRun): void {
    if (run.status !== "done" && run.status !== "failed") return;
    if (seenSims.has(run.id)) return;
    seenSims.add(run.id);
    if (run.status === "done") {
      const metrics = run.metrics;
      const signed = (value: number): string => `${value >= 0 ? "+" : ""}${value.toFixed(1)}%`;
      deliver({
        title: "Simulation finished",
        body:
          metrics !== undefined
            ? `Return ${signed(metrics.returnPct)} vs benchmark ${signed(metrics.benchmarkReturnPct)} over ${run.config.days}d, ${metrics.trades} trades.`
            : "The simulation run completed.",
        url: `/?sim=${run.id}`,
        tag: `sim-${run.id}`,
      });
      return;
    }
    deliver({
      title: "Simulation failed",
      body: (run.error ?? "The simulation run failed.").slice(0, 200),
      url: `/?sim=${run.id}`,
      tag: `sim-${run.id}`,
    });
  }

  return bus.subscribe((event: ServerEvent) => {
    try {
      if (event.type !== "sim") {
        const simRunId = event.type === "status" ? undefined : event.simRunId;
        if (simRunId !== undefined) return;
      }
      switch (event.type) {
        case "order":
          onOrder(event.order);
          break;
        case "status":
          onStatus(event.status);
          break;
        case "journal":
          onJournal(event.entry);
          break;
        case "report":
          onReport(event.report);
          break;
        case "sim":
          onSim(event.run);
          break;
        default:
          break;
      }
    } catch (error) {
      log.warn("push notify failed", { error: errorMessage(error) });
    }
  });
}
