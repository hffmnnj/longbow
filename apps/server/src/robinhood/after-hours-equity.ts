import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Tool } from "@earendil-works/pi-mcp";
import type { AccountSnapshot, OrderIntent, OrderRecord, Quote } from "@rh/shared";
import { isCryptoSymbol } from "@rh/shared";
import { BUY_CANCEL_CONFIRMATION_ID, type Clock } from "../ports.ts";
import type { EquityExecutionWindow } from "../risk/calendar.ts";
import { BrokerMappingError, fetchSnapshot, numeric, orderMapping, orderRef, parseOrder, record, tradingAccount, validateReview, type ReadCall } from "./mapping.ts";
import { eligibilityOf, object, price, quoteOf, timestamp, uniqueRow } from "./overnight-equities.ts";

export const AFTER_HOURS_FRESH_MS = 60_000;
export interface EquityExecutionFacts {
  accountPin: string;
  observedFrom: number;
  lastTradeAt: number;
  quote: Quote;
  snapshot: AccountSnapshot;
  workingEquityIds?: string[];
  /** Working broker buys (symbol/qty/price) so entry risk can reserve their cash instead of refusing any entry while one exists (e.g. a Robinhood DRIP micro-buy). */
  workingBuyCommitments?: Array<{ symbol: string; quantity: number; price: number }>;
  changedEquityIds?: string[];
}

export interface AfterHoursEquityAdapter {
  facts(symbol: string, session: EquityExecutionWindow, expectedPin?: string, managed?: "entry" | "protection",
    since?: number): Promise<EquityExecutionFacts>;
  review(order: OrderRecord, accountPin: string, route?: "all_day_hours" | "regular_hours"): Promise<{
    refId?: string; payloadDigest?: string; place(check: () => void): Promise<string>;
  }>;
  state(order: OrderRecord, accountPin: string, route?: "all_day_hours" | "regular_hours",
    adoption?: { from: number; until: number }): Promise<ReturnType<typeof parseOrder>>;
  /** Private effect for a single durable, explicitly owner-confirmed BUY remainder. */
  cancelTriggeredBuy?(order: OrderRecord, accountPin: string, route: "all_day_hours" | "regular_hours",
    check: () => void): Promise<EquityCancelOutcome | "unavailable">;
}

type EquityCancelOutcome = "requested" | "unconfirmed" | "not_sent";
type CancelArgs = { account_number: string; order_id: string };
type Connection = {
  tools: Tool[];
  read: ReadCall;
  place(args: Record<string, unknown>, check: () => void): Promise<Record<string, unknown>>;
  cancel?(args: CancelArgs, verify: () => Promise<void>, check: () => void): Promise<EquityCancelOutcome>;
};

const accountPinOf = (accountId: string) => createHash("sha256").update(`after-hours-equity:${accountId}`).digest("hex");

/** The last effect boundary, after transport OAuth token retrieval. */
export function createEquityPlacementDispatch(network: (input: string | URL, init?: RequestInit) => Promise<Response>) {
  const guards = new Map<unknown, { check: (args: Record<string, unknown>) => void; used: boolean }>();
  const cancellation = new AsyncLocalStorage<{
    args: CancelArgs; verify: () => Promise<void>; check: () => void; used: boolean; sent: boolean; closed: boolean;
  }>();
  return {
    arm(ref: string, guard: (args: Record<string, unknown>) => void) {
      if (!ref || guards.has(ref)) throw new BrokerMappingError("Invalid reviewed equity placement reference.");
      guards.set(ref, { check: guard, used: false });
      return () => guards.delete(ref);
    },
    async cancel<T>(args: CancelArgs, verify: () => Promise<void>, check: () => void, send: () => Promise<T>) {
      const guard = { args: { ...args }, verify, check, used: false, sent: false, closed: false };
      try {
        const result = await cancellation.run(guard, send);
        if (!guard.sent) throw new BrokerMappingError("No guarded cancel request was sent.");
        return { sent: true as const, result };
      } catch (error) {
        return { sent: guard.sent, error };
      } finally {
        guard.closed = true;
      }
    },
    async fetch(input: string | URL, init?: RequestInit): Promise<Response> {
      if (init?.method === "POST" && typeof init.body === "string") {
        const message = JSON.parse(init.body) as { method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
        const args = message.params?.arguments;
        if (message.method === "tools/call" && message.params?.name === "cancel_equity_order") {
          const guard = cancellation.getStore();
          if (!args || !guard || guard.closed || guard.used || Object.keys(args).length !== 2 ||
              args.account_number !== guard.args.account_number || args.order_id !== guard.args.order_id) {
            throw new BrokerMappingError("No live binding for this equity cancellation.");
          }
          // Spend the transport authorization before any await. An auth
          // replay or timed-out preflight cannot issue a second HTTP write.
          guard.used = true;
          await guard.verify();
          if (guard.closed || init.signal?.aborted) throw new BrokerMappingError("Equity cancellation is no longer active.");
          guard.check();
          guard.sent = true;
          return network(input, { ...init, redirect: "error" });
        }
        if (message.method === "tools/call" && message.params?.name === "place_equity_order" && args &&
            (args.market_hours === "all_day_hours" || typeof args.ref_id === "string" && args.ref_id.startsWith("lb-managed-") || guards.has(args.ref_id))) {
          const guard = guards.get(args.ref_id);
          if (!guard || guard.used) throw new BrokerMappingError("No live review binding for this equity placement.");
          // Even the transport's automatic authorization recovery cannot
          // repeat a scoped placement after the first request.
          guard.used = true;
          guard.check(args);
          return network(input, { ...init, redirect: "error" });
        }
      }
      return network(input, init);
    },
  };
}

async function account(connection: Connection, expectedPin?: string) {
  const account = tradingAccount(await connection.read("get_accounts", {}));
  const pin = accountPinOf(account.accountId);
  if (expectedPin !== undefined && pin !== expectedPin) {
    throw new BrokerMappingError("The original dedicated Robinhood account could not be verified.");
  }
  return { ...account, pin };
}

function executionQuote(data: Record<string, unknown>, symbol: string, session: EquityExecutionWindow, now: number) {
  const quoteRows = Array.isArray(data.results) ? data.results.map((row) => object(object(row)?.quote)) : [];
  const row = uniqueRow(quoteRows, symbol);
  const book = quoteOf(row, session, now);
  if (!row || book.state !== "fresh" || Math.min(book.bidAt, book.askAt) < now - AFTER_HOURS_FRESH_MS) {
    throw new BrokerMappingError("No fresh venue-timestamped bid and ask for this execution window.");
  }
  // A historical last sale is display-only here. Only a recent sale within
  // the current window can support a young-lot stop-exit exception.
  const last = [
    { at: timestamp(row.venue_last_trade_time), value: price(row.last_trade_price) },
    { at: timestamp(row.venue_last_non_reg_trade_time), value: price(row.last_non_reg_trade_price) },
  ].filter(({ at, value }) => Number.isFinite(at) && at <= now && Number.isFinite(value) && value > 0)
    .sort((a, b) => b.at - a.at)[0];
  if (!last) throw new BrokerMappingError("No broker-reported last trade for this symbol.");
  return { quote: { symbol, bid: book.bid, ask: book.ask, last: last.value, at: Math.min(book.bidAt, book.askAt) }, lastTradeAt: last.at };
}

export function createAfterHoursEquityAdapter(connect: () => Connection, clock: Clock): AfterHoursEquityAdapter {
  async function state(connection: Connection, order: OrderRecord, accountId: string, route: string, adoption?: { from: number; until: number }) {
    const data = await connection.read("get_equity_orders", { account_number: accountId, order_id: order.brokerOrderId });
    const matches = Array.isArray(data.orders) ? data.orders.map(record).filter((row) => row.id === order.brokerOrderId) : [];
    if (matches.length !== 1) throw new BrokerMappingError("The original equity order could not be verified.");
    const row = matches[0]!;
    if (adoption) {
      const creation = timestamp(row.created_at);
      if (!Number.isFinite(creation) || creation < adoption.from || creation > adoption.until) {
        throw new BrokerMappingError("The supplied order cannot be tied to this placement window.");
      }
    }
    if (row.account_number != null && row.account_number !== accountId ||
        row.symbol !== order.intent.symbol || row.side !== order.intent.side || row.type !== "limit" ||
        row.market_hours !== route || row.time_in_force !== "gfd" || row.stop_price != null ||
        numeric(row, "quantity") !== order.intent.quantity || numeric(row, "price") !== order.intent.limitPrice) {
      throw new BrokerMappingError("Robinhood returned an order that does not match the reviewed ticket.");
    }
    const patch = parseOrder(row.state === "partially_filled_rest_cancelled" ? { ...row, state: "cancelled" } : row);
    const filled = patch.filledQuantity ?? 0;
    if (!Number.isSafeInteger(filled) || filled < (order.filledQuantity ?? 0) || filled > order.intent.quantity || filled < 0 ||
        (patch.status === "filled" && filled !== order.intent.quantity) ||
        (patch.status === "partially_filled" && !(filled > 0 && filled < order.intent.quantity)) ||
        (patch.status === "submitted" && filled !== 0) ||
        (filled > 0 && !(patch.averageFillPrice !== undefined && patch.averageFillPrice > 0))) {
      throw new BrokerMappingError("Robinhood returned inconsistent equity fill information.");
    }
    return patch;
  }

  return {
    async facts(symbol, session, expectedPin, managed, since) {
      const observedFrom = clock.now();
      const connection = connect();
      const { accountId, rhsAccountId, pin, account: info } = await account(connection, expectedPin);
      const [snapshot, tradability, quote, portfolio, working, advanced, changed] = await Promise.all([
        fetchSnapshot(connection.read, accountId, observedFrom, rhsAccountId),
        connection.read("get_equity_tradability", { account_number: accountId, symbols: [symbol] }),
        connection.read("get_equity_quotes", { symbols: [symbol] }),
        managed === "entry" ? connection.read("get_portfolio", { account_number: accountId }) : undefined,
        managed ? connection.read("get_equity_orders", { account_number: accountId, state_group: "open",
          ...(managed === "protection" ? { symbol } : {}) }) : undefined,
        managed ? connection.read("get_advanced_orders", { account_number: accountId }) : undefined,
        managed === "protection" && since !== undefined ? connection.read("get_equity_orders",
          { account_number: accountId, symbol, updated_at_gte: new Date(since).toISOString() }) : undefined,
      ]);
      const rows = Array.isArray(tradability.results) ? tradability.results.map(object) : [];
      const eligibility = uniqueRow(rows, symbol);
      if ((session.kind === "regular" ? eligibility?.state !== "active" || eligibility.tradeable !== true : eligibilityOf(eligibility) !== "eligible")) {
        throw new BrokerMappingError("Exact-symbol 24 Hour Market eligibility is not confirmed for the dedicated account.");
      }
      let workingEquityIds: string[] | undefined;
      let workingBuyCommitments: EquityExecutionFacts["workingBuyCommitments"];
      let changedEquityIds: string[] | undefined;
      if (managed) {
        // A populated advanced-order shape has not been verified. Never infer
        // non-overlap from unknown/omitted legs or a truncated page.
        if (!working || !Array.isArray(working.orders) || working.next != null && working.next !== "" || working.next_cursor != null && working.next_cursor !== "" ||
            !advanced || !Array.isArray(advanced.advanced_orders) || advanced.advanced_orders.length > 0 ||
            advanced.next != null && advanced.next !== "" || advanced.next_cursor != null && advanced.next_cursor !== "") {
          throw new BrokerMappingError("Cannot establish complete working equity orders.");
        }
        workingEquityIds = working.orders.map((value) => {
          const row = record(value);
          if (typeof row.symbol !== "string" || managed === "protection" && row.symbol !== symbol ||
              typeof row.id !== "string" || !row.id) throw new BrokerMappingError("Unknown working equity order shape.");
          return row.id;
        });
        workingBuyCommitments = working.orders.map(record).filter((row) => row.side === "buy").map((row) => ({
          symbol: row.symbol as string, quantity: numeric(row, "quantity"), price: numeric(row, "price"),
        }));
        if (managed === "protection") {
          if (!changed || !Array.isArray(changed.orders) || changed.next != null && changed.next !== "" ||
              changed.next_cursor != null && changed.next_cursor !== "") {
            throw new BrokerMappingError("Cannot establish complete same-symbol order changes since entry.");
          }
          changedEquityIds = changed.orders.map((value) => {
            const row = record(value);
            if (row.symbol !== symbol || typeof row.id !== "string" || !row.id) throw new BrokerMappingError("Unknown changed equity order shape.");
            return row.id;
          });
        }
      }
      if (portfolio) {
        const cash = numeric(portfolio, "cash"), deposits = numeric(portfolio, "pending_deposits"), unsettled = numeric(info, "unsettled_funds");
        const unleveraged = numeric(record(portfolio.buying_power), "unleveraged_buying_power");
        if (deposits < 0 || unsettled < 0) throw new BrokerMappingError("Invalid settled cash adjustments.");
        // Conservative cent arithmetic: round down positive cash and round up adjustments.
        snapshot.settledCash = Math.max(0, Math.min(Math.floor(unleveraged * 100),
          Math.floor(cash * 100) - Math.ceil(deposits * 100) - Math.ceil(unsettled * 100)) / 100);
        const positions = snapshot.positions.filter((p) => !isCryptoSymbol(p.symbol));
        const bookData: Record<string, unknown>[] = [];
        for (let i = 0; i < positions.length; i += 20) {
          bookData.push(await connection.read("get_equity_quotes", { symbols: positions.slice(i, i + 20).map((p) => p.symbol) }));
        }
        let conservativeEquity = cash - deposits + snapshot.positions.filter((p) => isCryptoSymbol(p.symbol)).reduce((sum, p) => sum + p.marketValue, 0);
        for (let i = 0; i < positions.length; i++) {
          const p = positions[i]!;
          if (p.quantity < 0) throw new BrokerMappingError("Cannot value an unsupported short equity position.");
          let heldBook: Quote;
          try {
            ({ quote: heldBook } = executionQuote(bookData[Math.floor(i / 20)]!, p.symbol, session, clock.now()));
          } catch {
            // A held name with no fresh overnight book (e.g. UNP) must not
            // poison facts for every other symbol: value it at the snapshot
            // mark, exactly as between regular snapshot refreshes. Settled
            // cash above remains the hard purchase bound; the entry symbol's
            // own book below stays strictly fresh-gated.
            conservativeEquity += p.marketValue;
            continue;
          }
          const upper = heldBook.ask * p.quantity;
          conservativeEquity += heldBook.bid * p.quantity;
          p.marketValue = upper;
          p.unrealizedPnl = upper - p.averageCost * p.quantity;
        }
        if (!Number.isFinite(conservativeEquity)) throw new BrokerMappingError("Could not value current positions.");
        snapshot.equity = Math.min(snapshot.equity, conservativeEquity);
      }
      return { accountPin: pin, observedFrom, snapshot, ...executionQuote(quote, symbol, session, clock.now()),
        ...(workingEquityIds === undefined ? {} : { workingEquityIds }),
        ...(workingBuyCommitments === undefined ? {} : { workingBuyCommitments }),
        ...(changedEquityIds === undefined ? {} : { changedEquityIds }) };
    },
    async review(order, accountPin, route = "all_day_hours") {
      const connection = connect();
      const { accountId } = await account(connection, accountPin);
      const options = { allDay: route === "all_day_hours", exactWholeDay: true };
      const review = orderMapping(connection.tools, "review", order.intent, accountId, options);
      const refId = `lb-managed-${orderRef(order.intent, `scoped-equity:${order.id}:`)}`;
      const { args } = orderMapping(connection.tools, "place", order.intent, accountId, { ...options, refId });
      const { ref_id, ...payload } = args;
      if (ref_id !== refId || JSON.stringify(payload) !== JSON.stringify(review.args)) {
        throw new BrokerMappingError("Discovered review and placement schemas do not preserve the same ticket.");
      }
      const response = await connection.read(review.tool.name, review.args);
      // Match the regular placement path's review semantics: live review
      // responses may omit customer_approval_required/order_checks or return
      // checks as an object. validateReview still refuses approval-required
      // and non-empty checks; ticket integrity comes from the refId payload
      // binding above plus the dispatch rechecks, not field presence.
      validateReview(response);
      let attempted = false;
      return {
        refId,
        payloadDigest: createHash("sha256").update(JSON.stringify(args)).digest("hex"),
        async place(check) {
          if (attempted) throw new BrokerMappingError("Reviewed equity ticket has already been used.");
          attempted = true;
          const placed = await connection.place(args, check);
          const row = placed.order == null ? undefined : record(placed.order);
          const id = row?.order_id ?? row?.id ?? placed.order_id;
          if (placed.customer_approval_required === true || typeof id !== "string" || !id) {
            throw new BrokerMappingError("No confirmed equity order ID.");
          }
          return id;
        },
      };
    },
    async state(order, accountPin, route = "all_day_hours", adoption) {
      if (!order.brokerOrderId) throw new BrokerMappingError("No confirmed equity order ID.");
      const connection = connect();
      const { accountId } = await account(connection, accountPin);
      return state(connection, order, accountId, route, adoption);
    },
    async cancelTriggeredBuy(order, accountPin, route, check) {
      const id = order.brokerOrderId;
      if (!id || !BUY_CANCEL_CONFIRMATION_ID.test(id) || route !== "all_day_hours" || order.intent.side !== "buy" ||
          !isWholeDayLimit(order.intent) || order.extendedProtection?.state !== "triggered" ||
          !["submitted", "partially_filled"].includes(order.status)) return "not_sent";
      const connection = connect();
      const tools = connection.tools.filter((tool) => tool.name === "cancel_equity_order");
      const schema = tools[0]?.inputSchema;
      const fields = object(schema?.properties);
      if (!connection.cancel || tools.length !== 1 || schema?.type !== "object" ||
          object(fields?.account_number)?.type !== "string" || object(fields?.order_id)?.type !== "string") {
        return "unavailable";
      }
      let accountId: string;
      try { ({ accountId } = await account(connection, accountPin)); }
      catch { return "not_sent"; }
      return connection.cancel({ account_number: accountId, order_id: id }, async () => {
        const began = clock.now();
        const pinned = await account(connection, accountPin);
        if (pinned.accountId !== accountId) throw new BrokerMappingError("The account changed before cancellation.");
        const result = await state(connection, order, accountId, route);
        if (!["submitted", "partially_filled"].includes(result.status) ||
            (result.filledQuantity ?? order.intent.quantity) >= order.intent.quantity) {
          throw new BrokerMappingError("The exact buy no longer has a verified working remainder.");
        }
        const current = await account(connection, accountPin);
        const now = clock.now();
        if (current.accountId !== accountId || now < began || now - began > AFTER_HOURS_FRESH_MS) {
          throw new BrokerMappingError("The cancellation evidence is stale or the account changed.");
        }
      }, check);
    },
  };
}

export function isWholeDayLimit(intent: OrderIntent): boolean {
  return intent.orderType === "limit" && Number.isSafeInteger(intent.quantity) &&
    intent.quantity > 0 && intent.timeInForce === "day" && intent.stopPrice === undefined;
}
