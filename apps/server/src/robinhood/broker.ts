import { McpClient, McpHttpError, StreamableHttpTransport, type Tool, type CallToolResult } from "@earendil-works/pi-mcp";
import type { Extension, Registry } from "@earendil-works/pi-durable";
import type { BrokerStatus, OrderIntent, OrderRecord, Quote } from "@rh/shared";
import { isCryptoSymbol } from "@rh/shared";
import type { Broker, Config, Logger, Clock, Store } from "../ports.ts";
import { RobinhoodOAuth, MCP_URL, type Authorize } from "./oauth.ts";
import { TokenStore, privateWrite } from "./token-store.ts";
import { robinhoodCallAllowed, robinhoodExtension } from "./tools.ts";
import { BrokerMappingError, PlacementQuoteUnavailableError, cryptoOrderMapping, findTool, orderMapping, orderRef, parseCryptoOrder, parseOpenStopOrders, parseOrder, parsePnlTrades, record, fetchSnapshot, fetchQuotes, fractionalExecution, responseObject, tradingAccount, validateArguments, validateReview, type ExecutionOptions, type OpenStopOrder, type PnlTrade } from "./mapping.ts";
import { createNyseCalendar } from "../risk/calendar.ts";
import { createRobinhoodOptionAdapter, optionAdapterTools } from "./option-adapter.ts";
import { createAfterHoursEquityAdapter, createEquityPlacementDispatch, type AfterHoursEquityAdapter } from "./after-hours-equity.ts";

export type { OpenStopOrder, PnlTrade };

const diagnosticOperations = new Set([
  "get_accounts", "get_portfolio", "get_equity_positions", "get_equity_quotes", "get_equity_tradability", "get_equity_orders", "get_advanced_orders",
  "get_crypto_positions", "get_crypto_quotes", "get_crypto_orders", "get_pnl_trade_history",
  "review_equity_order", "place_equity_order", "cancel_equity_order", "preview_crypto_order",
  "place_crypto_order", "cancel_crypto_order", "search", "run_scan", "preview_scan",
  "get_trade_approval_setting", "get_trade_approvals", "get_option_instruments", "get_option_chains", "review_option_order",
  "get_option_quotes", "get_option_positions", "get_option_orders", "place_option_order", "cancel_option_order",
]);
const diagnosticOperation = (name: string): string => diagnosticOperations.has(name) ? name : "unknown";

export interface RobinhoodBroker extends Broker {
  extension(): Extension;
  attach(registry: Registry): void;
  quotes(symbols: string[]): Promise<Quote[]>;
  cancelOrder(id: string, symbol?: string): Promise<void>;
  orderState(id: string, symbol?: string): Promise<Partial<OrderRecord>>;
  executeStop(intent: OrderIntent, refId: string): Promise<{ brokerOrderId: string; raw: string }>;
  /** Closed trades from Robinhood's PnL hub (span "all"), oldest first. Read-only. */
  tradeHistory(): Promise<PnlTrade[]>;
  /** Open sell stop orders resting at Robinhood. Read-only. */
  openStopOrders(): Promise<OpenStopOrder[]>;
  /** Private option adapter for the shared order gate; never installed on the agent registry. */
  optionOrderAdapter(store: Pick<Store, "equityMarks" | "getSettings">): ReturnType<typeof createRobinhoodOptionAdapter>;
  /** Private 24 Hour Market adapter for the order gate. */
  afterHoursEquityAdapter(): AfterHoursEquityAdapter;
}

export function liveTradingLockedMessage(tool: string): string {
  return `Live trading is locked: ${tool} was not sent to Robinhood (set HARNESS_LIVE_TRADING=1 to unlock)`;
}

type BrokerClient = Pick<McpClient, "connect" | "close" | "listTools" | "callTool" | "onClose" | "onNotification">;

export function createRobinhoodBroker(deps: {
  config: Config; log: Logger; clock: Clock;
  authorize?: Authorize;
  createClient?: () => BrokerClient;
  scheduleReconnect?: (callback: () => void, delayMs: number) => () => void;
}): RobinhoodBroker {
  const { config, log, clock } = deps;
  if (config.ROBINHOOD_MCP_URL !== MCP_URL) throw new Error("Robinhood MCP endpoint must be the verified trading endpoint");
  const store = new TokenStore(config.DATA_DIR);
  const oauth = new RobinhoodOAuth({ store, clock, authorize: deps.authorize, redirectUrl: `${config.PUBLIC_URL.replace(/\/$/, "")}/api/robinhood/callback` });
  const listeners = new Set<() => void>();
  const registries = new Set<Registry>();
  let state: BrokerStatus = { state: "connecting", tools: [] };
  let tools: Tool[] = [];
  let client: BrokerClient | undefined;
  let accountId: string | undefined;
  let rhsAccountId: string | undefined;
  let refresh: Promise<void> | undefined;
  let lifecycle: Promise<unknown> = Promise.resolve();
  let generation = 0;
  let identityRevision = 0;
  let identityChanges = 0;
  let equitySchemaCurrent = false;
  let retryGeneration = 0;
  let cancelRetry: (() => void) | undefined;
  let retryDelay = 15_000;
  const calendar = createNyseCalendar();
  const executionDispatch = createEquityPlacementDispatch(fetch);

  function cancelReconnect() {
    retryGeneration++;
    cancelRetry?.();
    cancelRetry = undefined;
  }
  function scheduleReconnect(): number {
    if (cancelRetry) return 0;
    const delay = Math.min(600_000, Math.round(retryDelay * (0.9 + Math.random() * 0.2)));
    retryDelay = Math.min(600_000, retryDelay * 2);
    const retry = retryGeneration;
    const version = generation;
    const schedule = deps.scheduleReconnect ?? ((callback: () => void, ms: number) => {
      const timer = setTimeout(callback, ms);
      timer.unref();
      return () => clearTimeout(timer);
    });
    cancelRetry = schedule(() => {
      if (retry !== retryGeneration || version !== generation) return;
      cancelRetry = undefined;
      void serial(async () => {
        if (retry !== retryGeneration || version !== generation) return;
        try { await connect(); } catch { /* connect already published and scheduled the failure */ }
      });
    }, delay);
    return delay;
  }
  function safeError(error: unknown): { name: string; code?: string; status?: number } {
    let current: unknown = error;
    let name = "Error";
    let code: string | undefined;
    let status: number | undefined;
    for (let i = 0; i < 4 && current instanceof Error; i++) {
      if (/^(Error|TypeError|AbortError|TimeoutError|OAuthError|OAuthInsecureEndpointError|OAuthIssuerMismatchError|McpHttpError|McpAuthRequiredError|McpSessionExpiredError|McpTimeoutError|BrokerMappingError|RobinhoodRefreshUnavailableError)$/.test(current.name)) name = current.name;
      const candidate = (current as Error & { code?: unknown }).code;
      if (typeof candidate === "string" && /^(invalid_grant|invalid_client|unauthorized_client|server_error|temporarily_unavailable|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_SOCKET)$/.test(candidate)) code = candidate;
      if (current instanceof McpHttpError && Number.isInteger(current.status) && current.status >= 100 && current.status <= 599) status = current.status;
      current = current.cause;
    }
    return { name, ...(code ? { code } : {}), ...(status === undefined ? {} : { status }) };
  }
  async function connectionFailure(error: unknown) {
    let hasRefreshToken: boolean;
    try { hasRefreshToken = Boolean((await oauth.provider.tokens())?.refresh_token); }
    catch { hasRefreshToken = true; } // An unreadable store is not evidence that credentials are absent.
    if (!hasRefreshToken) {
      cancelReconnect();
      publish({ state: "needs_auth", tools: [], error: "Robinhood sign-in required" });
      log.warn("Robinhood connection failed", { ...safeError(error) });
      return;
    }
    publish({ state: "error", tools: tools.map((tool) => tool.name), error: "Robinhood unreachable; retrying" });
    const retryDelayMs = scheduleReconnect();
    log.warn("Robinhood connection failed", { ...safeError(error), retryDelayMs });
  }

  function publish(next: BrokerStatus) {
    state = next;
    for (const listener of listeners) { try { listener(); } catch { log.warn("Robinhood change listener failed"); } }
  }
  function installTools() { for (const registry of registries) registry.install(broker.extension()); }
  function setTools(next: Tool[]) {
    tools = next;
    installTools();
    publish({ ...state, tools: tools.map((tool) => tool.name) });
  }
  function serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = lifecycle.then(operation);
    lifecycle = result.catch(() => {});
    return result;
  }
  function changeIdentity<T>(operation: () => Promise<T>) {
    identityRevision++;
    identityChanges++;
    return serial(operation).finally(() => { identityChanges--; });
  }
  async function refreshTokens() {
    const version = generation;
    refresh ??= oauth.refresh().catch((error: unknown) => {
      if (state.state === "connected") void serial(async () => {
        if (version !== generation) return;
        await close();
        setTools([]);
        await connectionFailure(error);
      });
      throw error;
    }).finally(() => { refresh = undefined; });
    await refresh;
  }
  async function close() {
    generation++;
    equitySchemaCurrent = false;
    const previous = client;
    client = undefined;
    accountId = undefined;
    rhsAccountId = undefined;
    await previous?.close().catch(() => {});
  }
  async function connect() {
    await close();
    publish({ state: "connecting", tools: [] });
    const current = deps.createClient?.() ?? new McpClient({ name: "robinhood-harness", version: "1.0.0", requestTimeoutMs: 30_000 });
    const version = generation;
    let closed = false;
    current.onClose(() => {
      closed = true;
      if (version === generation) {
        client = undefined;
        void serial(async () => {
          if (version !== generation) return;
          await close();
          setTools([]);
          await connectionFailure(new Error("Robinhood connection closed"));
        });
      }
    });
    try {
      await current.connect(new StreamableHttpTransport({ url: MCP_URL, fetch: executionDispatch.fetch, authProvider: {
        async token() {
          const stored = await store.load();
          if (stored?.tokensExpireAt !== undefined && stored.tokensExpireAt <= clock.now() + 30_000) await refreshTokens();
          return (await oauth.provider.tokens())?.access_token;
        },
        async onUnauthorized(context) {
          const token = (await oauth.provider.tokens())?.access_token;
          if (context.token && token && context.token !== token) return;
          await refreshTokens();
        },
      } }));
      const discovered = await current.listTools();
      await privateWrite(store.directory, "tools.json", discovered.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })));
      client = current;
      setTools(discovered);
      const accountsTool = findTool(discovered, ["get_accounts"]);
      const identifiedConnect = tradingAccount(responseObject(await current.callTool(accountsTool.name, validateArguments(accountsTool, {}))));
      if (closed) throw new Error("Robinhood connection closed");
      accountId = identifiedConnect.accountId;
      rhsAccountId = identifiedConnect.rhsAccountId;
      equitySchemaCurrent = true;
      publish({ state: "connected", tools: discovered.map((tool) => tool.name) });
      retryDelay = 15_000;
      let toolUpdate: Promise<void> = Promise.resolve();
      current.onNotification("notifications/tools/list_changed", () => {
        if (version !== generation) return;
        identityRevision++;
        identityChanges++;
        equitySchemaCurrent = false;
        toolUpdate = toolUpdate.then(async () => {
          const next = await current.listTools();
          if (version !== generation) return;
          await privateWrite(store.directory, "tools.json", next.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })));
          if (version !== generation) return;
          accountId = undefined;
          rhsAccountId = undefined;
          setTools(next);
          equitySchemaCurrent = true;
        }).catch(() => {
          if (version === generation) equitySchemaCurrent = false;
          log.warn("Robinhood tool discovery failed");
        }).finally(() => { identityChanges--; });
      });
    } catch (error) {
      await current.close().catch(() => {});
      await close();
      setTools([]);
      await connectionFailure(error);
      throw new Error("Robinhood connection unavailable", { cause: error });
    }
  }
  async function call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult> {
    if (!client || state.state !== "connected") throw new Error("Robinhood is not connected");
    // Hard lock independent of the app's mode: without HARNESS_LIVE_TRADING=1 only read tools reach Robinhood.
    if (!robinhoodCallAllowed(name, deps.config.LIVE_TRADING)) throw new Error(liveTradingLockedMessage(name));
    try {
      const result = await client.callTool(name, args, { signal });
      if (result.isError) log.warn("Robinhood tool response failed", { operation: diagnosticOperation(name), classification: "tool_error" });
      return result;
    }
    catch (error) {
      log.warn("Robinhood tool request failed", { operation: diagnosticOperation(name), ...safeError(error) });
      throw new Error("Robinhood tool request failed; reconcile any uncertain order before retrying");
    }
  }
  async function identifyAccount() {
    if (accountId) return;
    const tool = findTool(tools, ["get_accounts"]);
    const identified = tradingAccount(responseObject(await call(tool.name, validateArguments(tool, {}))));
    accountId = identified.accountId;
    rhsAccountId = identified.rhsAccountId;
  }
  async function mappedCall(name: string, args: Record<string, unknown>) {
    return responseObject(await call(name, validateArguments(findTool(tools, [name]), args)));
  }
  function equityConnection() {
    const expectedClient = client;
    const expectedTools = tools;
    const expectedIdentity = identityRevision;
    function assertCurrent() {
      if (!expectedClient || expectedClient !== client || expectedTools !== tools || state.state !== "connected" ||
          identityChanges !== 0 || expectedIdentity !== identityRevision || !equitySchemaCurrent) {
        throw new BrokerMappingError("Robinhood connection or tool schema changed.");
      }
    }
    async function scoped(name: string, args: Record<string, unknown>) {
      assertCurrent();
      const output = await mappedCall(name, args);
      assertCurrent();
      return output;
    }
    return {
      tools: expectedTools,
      read: scoped,
      async place(args: Record<string, unknown>, check: () => void) {
        assertCurrent();
        const ref = args.ref_id;
        if (typeof ref !== "string") {
          throw new BrokerMappingError("Invalid reviewed equity placement reference.");
        }
        const release = executionDispatch.arm(ref, (sending) => {
          assertCurrent();
          if (JSON.stringify(args) !== JSON.stringify(sending)) throw new BrokerMappingError("Reviewed equity payload changed.");
          check();
        });
        try { return await scoped("place_equity_order", args); }
        finally { release(); }
      },
      async cancel(args: { account_number: string; order_id: string }, verify: () => Promise<void>, check: () => void) {
        const recheck = () => {
          assertCurrent();
          if (!deps.config.LIVE_TRADING) throw new BrokerMappingError(liveTradingLockedMessage("cancel_equity_order"));
        };
        const outcome = await executionDispatch.cancel(args, async () => {
          recheck();
          await verify();
        }, () => { recheck(); check(); }, () => scoped("cancel_equity_order", args));
        // A valid non-error MCP data envelope acknowledges the tool call,
        // not a terminal order. All errors after dispatch remain uncertain.
        return "result" in outcome ? "requested" as const : outcome.sent ? "unconfirmed" as const : "not_sent" as const;
      },
    };
  }
  async function execution(intent: OrderIntent, phase: "review" | "place"): Promise<ExecutionOptions> {
    if (Number.isInteger(intent.quantity)) return {};
    const quotes = await fetchQuotes(mappedCall, [intent.symbol], clock.now()).catch((error: unknown) => {
      if (phase === "place") throw new PlacementQuoteUnavailableError();
      throw error;
    });
    return fractionalExecution(intent, quotes[0]!, calendar.clock(clock.now()).isOpen);
  }
  async function place(intent: OrderIntent, options: ExecutionOptions) {
    await identifyAccount();
    if (isCryptoSymbol(intent.symbol)) {
      if (options.market) throw new BrokerMappingError("Robinhood crypto orders do not use market orders");
      const preview = cryptoOrderMapping(tools, "review", intent, rhsAccountId);
      const previewData = responseObject(await call(preview.tool.name, preview.args));
      validateReview(previewData);
      const previewedQuantity = previewData.order == null ? undefined : record(previewData.order).quantity;
      if (typeof previewedQuantity !== "string" || !previewedQuantity) throw new BrokerMappingError("Robinhood crypto preview missing order quantity; do not retry without reconciliation");
      const mapping = cryptoOrderMapping(tools, "place", intent, rhsAccountId, { refId: options.refId ?? orderRef(intent), quantity: previewedQuantity });
      const result = await call(mapping.tool.name, mapping.args);
      const response = responseObject(result);
      if (response.customer_approval_required === true) throw new BrokerMappingError("Robinhood order requires customer approval; reconcile before retrying");
      const order = response.order == null ? response : record(response.order);
      const id = order.order_id ?? order.id;
      if (typeof id !== "string" || !id) throw new BrokerMappingError("Robinhood order response missing order id; do not retry without reconciliation");
      return { brokerOrderId: id, raw: JSON.stringify(order).slice(0, 12_000) };
    }
    const mapping = orderMapping(tools, "place", intent, accountId, options);
    const result = await call(mapping.tool.name, mapping.args);
    const response = responseObject(result);
    if (response.customer_approval_required === true) throw new BrokerMappingError("Robinhood order requires customer approval; reconcile before retrying");
    const order = response.order == null ? response : record(response.order);
    const id = order.order_id ?? order.id;
    if (typeof id !== "string" || !id) throw new BrokerMappingError("Robinhood order response missing order id; do not retry without reconciliation");
    return { brokerOrderId: id, raw: JSON.stringify(order).slice(0, 12_000) };
  }
  const broker: RobinhoodBroker = {
    status: () => ({ ...state, tools: [...state.tools] }),
    beginConnect: () => serial(() => oauth.beginConnect()),
    completeConnect: (params) => { cancelReconnect(); return changeIdentity(async () => {
      cancelReconnect();
      await oauth.completeConnect(params);
      await connect();
    }); },
    disconnect: () => { cancelReconnect(); return changeIdentity(async () => {
      cancelReconnect();
      await close();
      await oauth.clear();
      setTools([]);
      publish({ state: "needs_auth", tools: [] });
    }); },
    async snapshot() {
      await identifyAccount();
      return fetchSnapshot(mappedCall, accountId!, clock.now(), rhsAccountId);
    },
    async quote(symbol) {
      if (isCryptoSymbol(symbol)) await identifyAccount();
      return (await fetchQuotes(mappedCall, [symbol], clock.now(), rhsAccountId))[0]!;
    },
    quotes: async (symbols) => {
      if (symbols.some(isCryptoSymbol)) await identifyAccount();
      return fetchQuotes(mappedCall, symbols, clock.now(), rhsAccountId);
    },
    async tradeHistory() {
      await identifyAccount();
      const trades: PnlTrade[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const data = await mappedCall("get_pnl_trade_history", { account_number: accountId, span: "all", ...(cursor === undefined ? {} : { cursor }) });
        trades.push(...parsePnlTrades(data));
        const next = typeof data.next_cursor === "string" && data.next_cursor !== "" ? data.next_cursor : undefined;
        if (next === undefined || next === cursor) break;
        cursor = next;
      }
      return trades.sort((a, b) => a.closedAt - b.closedAt);
    },
    async openStopOrders() {
      await identifyAccount();
      const stops: OpenStopOrder[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const data = await mappedCall("get_equity_orders", { account_number: accountId, ...(cursor === undefined ? {} : { cursor }) });
        stops.push(...parseOpenStopOrders(data));
        const next = typeof data.next === "string" && data.next !== "" ? data.next : undefined;
        if (next === undefined || next === cursor) break;
        cursor = next;
      }
      return stops;
    },
    async cancelOrder(id, symbol) {
      await identifyAccount();
      if (symbol !== undefined && isCryptoSymbol(symbol)) {
        await mappedCall("cancel_crypto_order", { rhs_account_number: rhsAccountId, order_id: id });
        return;
      }
      const args = { account_number: accountId!, order_id: id };
      const expectedClient = client, expectedIdentity = identityRevision;
      const outcome = await executionDispatch.cancel(args, async () => {}, () => {
        if (!deps.config.LIVE_TRADING || !equitySchemaCurrent || identityChanges !== 0 || identityRevision !== expectedIdentity ||
            expectedClient !== client || accountId !== args.account_number) throw new BrokerMappingError("Cannot verify the cancellation account.");
      }, () => mappedCall("cancel_equity_order", args));
      if ("error" in outcome) throw outcome.error;
    },
    async orderState(id, symbol) {
      await identifyAccount();
      if (symbol !== undefined && isCryptoSymbol(symbol)) {
        const data = await mappedCall("get_crypto_orders", { rhs_account_number: rhsAccountId, order_id: id });
        const order = Array.isArray(data.results) ? data.results.map(record).find((o) => o.id === id) : undefined;
        if (!order) throw new BrokerMappingError("Robinhood crypto order not found during reconciliation");
        return parseCryptoOrder(order);
      }
      const data = await mappedCall("get_equity_orders", { account_number: accountId, order_id: id });
      const order = Array.isArray(data.orders) ? data.orders.map(record).find((o) => o.id === id) : undefined;
      if (!order) throw new BrokerMappingError("Robinhood order not found during reconciliation");
      return parseOrder(order);
    },
    async executeStop(intent, refId) {
      if (intent.longOption) throw new BrokerMappingError("Options cannot use an equity stop");
      if (isCryptoSymbol(intent.symbol)) throw new BrokerMappingError("executeStop does not support crypto symbols; crypto trades 24/7 without held stops");
      if (!calendar.clock(clock.now()).isOpen) throw new BrokerMappingError("Stop execution requires regular hours");
      await identifyAccount();
      const mapping = orderMapping(tools, "review", intent, accountId, { market: true });
      validateReview(responseObject(await call(mapping.tool.name, mapping.args)));
      return place(intent, { market: true, refId });
    },
    async reviewOrder(intent: OrderIntent) {
      if (intent.longOption) throw new BrokerMappingError("Use the contract-specific option review");
      await identifyAccount();
      if (isCryptoSymbol(intent.symbol)) {
        const mapping = cryptoOrderMapping(tools, "review", intent, rhsAccountId);
        const result = await call(mapping.tool.name, mapping.args);
        if (result.isError) throw new BrokerMappingError("Robinhood order review failed");
        return validateReview(responseObject(result));
      }
      const mapping = orderMapping(tools, "review", intent, accountId, await execution(intent, "review"));
      const result = await call(mapping.tool.name, mapping.args);
      if (result.isError) throw new BrokerMappingError("Robinhood order review failed");
      return validateReview(responseObject(result));
    },
    async placeOrder(intent: OrderIntent) {
      if (intent.longOption) throw new BrokerMappingError("Use the contract-specific option order gate");
      if (isCryptoSymbol(intent.symbol)) return place(intent, {});
      return place(intent, await execution(intent, "place"));
    },
    afterHoursEquityAdapter() { return createAfterHoursEquityAdapter(equityConnection, clock); },
    optionOrderAdapter(store) {
      const xsp = deps.config.LIVE_TRADING && deps.config.XSP_OPTIONS === true;
      const adapter = createRobinhoodOptionAdapter({
        clock, calendar, store,
        // Robinhood's current options regulatory and OCC clearing fee, per contract.
        feeReservePerContractCents: 4,
        allowXspOpen: xsp,
        call: (name, args) => {
          if (!optionAdapterTools.every((needed) => tools.some((tool) => tool.name === needed))) {
            throw new BrokerMappingError("Robinhood did not advertise the full option order tool set");
          }
          return mappedCall(name, args);
        },
      });
      return {
        ...adapter,
        closeOnly: !xsp,
        xspOpenOnly: xsp,
        review(ticket, accountPin) {
          if (ticket.side !== "sell-to-close" && !(xsp && ticket.symbol === "XSP" && ticket.contracts === 1)) {
            throw new BrokerMappingError("Only long-option closes and explicitly enabled single-contract XSP entries are supported");
          }
          return adapter.review(ticket, accountPin);
        },
      };
    },
    onChange(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    extension() {
      return robinhoodExtension({ tools, status: () => broker.status(), call,
        stockClock: () => calendar.clock(clock.now()),
        optionExecution: deps.config.LIVE_TRADING && optionAdapterTools.every((name) => tools.some((tool) => tool.name === name))
          ? deps.config.XSP_OPTIONS ? "xsp" : "close-only"
          : "unavailable",
        marketClock: () => {
        const now = clock.now();
        const session = calendar.clock(now);
        return { now, date: calendar.etDate(now), isOpen: session.isOpen, sessionOpen: session.nextOpen };
      } });
    },
    attach(registry) { registries.add(registry); registry.install(broker.extension()); },
  };
  void serial(async () => {
    try {
      if ((await oauth.provider.tokens())?.refresh_token) await connect();
      else { publish({ state: "needs_auth", tools: [] }); log.warn("Robinhood startup requires sign-in"); }
    } catch (error) {
      if (state.state === "connecting") await connectionFailure(error);
      if (state.state === "needs_auth") log.warn("Robinhood startup requires sign-in");
    }
  });
  return broker;
}
