import { type LongOptionTicket, type MarketClock, type RiskVerdict, type Settings } from "@rh/shared";
import { optionContractMultiplier } from "../robinhood/option-order-mapping.ts";

type OptionQuote = {
  instrumentId: string;
  at: number;
  bidCents: number;
  askCents: number;
  bidSize: number;
  askSize: number;
};

/** Facts come from the broker and durable gate, never from a model ticket. */
export interface LongOptionRiskInputs {
  market: MarketClock;
  settings: Settings;
  quote: OptionQuote;
  equityCents: number;
  settledUnreservedCashCents: number;
  sellableContracts: number;
  expirySession: string;
  sessionsUntilExpiry: number;
  feeReservePerContractCents: number;
  entriesUsed: number;
  entryHalted: boolean;
  /** True only when the contract has no unbounded or stock-delivery exposure at expiry. */
  exerciseRiskControlled: boolean;
  /** The XSP route must establish both broker and locally reconciled capacity. */
  xspCapacity?: boolean;
  /**
   * All-in premium budget (cents, premium plus fees) quoted by the owner in
   * their own instruction. When present it replaces the per-trade risk
   * allowance as the loss bound; settled cash and the order-notional cap
   * still bound the trade. Set only by the gate from a matched owner message.
   */
  ownerPremiumBudgetCents?: number;
}

const whole = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;
const MAX_QUOTE_AGE_MS = 120_000;
const MIN_ENTRY_SESSIONS_TO_EXPIRY = 5;

export function evaluateLongOption(ticket: LongOptionTicket, facts: LongOptionRiskInputs): RiskVerdict {
  const { market, settings, quote } = facts;
  const isExit = ticket.side === "sell-to-close";
  const checks: RiskVerdict["checks"] = [];
  const check = (rule: string, ok: boolean, detail: string) => checks.push({ rule, ok, detail });
  check("options_mode", settings.mode !== "off" && !settings.killSwitch, "Mode must permit orders and kill switch must be off.");
  check("options_hours", market.isOpen && market.session === "regular" && market.now >= market.nextOpen && market.now < market.nextClose,
    "Options orders require the current regular equity session.");
  const quoteOk = quote.instrumentId === ticket.instrumentId && quote.at >= market.nextOpen && quote.at <= market.now &&
    market.now - quote.at <= MAX_QUOTE_AGE_MS && whole(quote.bidCents) && quote.bidCents > 0 &&
    whole(quote.askCents) && quote.askCents >= quote.bidCents &&
    whole(quote.bidSize) && whole(quote.askSize) && quote.bidSize > 0 && quote.askSize > 0;
  check("options_quote", quoteOk, "Exact contract needs a positive, uncrossed regular-session bid/ask and displayed size within two minutes.");
  check("options_expiry", facts.expirySession === ticket.expiration &&
    whole(facts.sessionsUntilExpiry) && (isExit || facts.sessionsUntilExpiry >= MIN_ENTRY_SESSIONS_TO_EXPIRY),
    "Opening requires at least five regular sessions before the verified expiry. A close may reduce exposure on expiry day.");

  if (isExit) {
    check("options_sellable", whole(facts.sellableContracts) && ticket.contracts <= facts.sellableContracts,
      "Contracts available to close must exclude live orders and unresolved attempts.");
    return { isExit, approved: checks.every((c) => c.ok), checks };
  }

  const risk = settings.risk;
  const legPremium = ticket.limitCents * optionContractMultiplier;
  const fee = facts.feeReservePerContractCents;
  const maxRiskCents = Math.floor(facts.equityCents * (risk.maxRiskPerTradePct / 100));
  const maxNotionalCents = Math.floor(risk.maxOrderNotionalUsd * 100);
  const costPerContract = legPremium + fee;
  const cashAndFeeKnown = whole(facts.settledUnreservedCashCents) && whole(facts.equityCents) && facts.equityCents > 0 &&
    whole(fee) && whole(costPerContract) && costPerContract > 0;
  const ownerBudgetCents = facts.ownerPremiumBudgetCents;
  const lossBoundCents = ownerBudgetCents !== undefined && whole(ownerBudgetCents) && ownerBudgetCents > 0
    ? ownerBudgetCents
    : maxRiskCents;
  const maxQuantity = cashAndFeeKnown
    ? Math.floor(Math.min(facts.settledUnreservedCashCents, lossBoundCents, maxNotionalCents) / costPerContract)
    : 0;
  check("options_premium_at_risk", cashAndFeeKnown && maxQuantity >= ticket.contracts,
    ownerBudgetCents !== undefined
      ? "One or more whole contracts must fit settled unreserved cash, the owner's quoted premium budget and order notional at the full premium plus fees."
      : "One or more whole contracts must fit settled unreserved cash, order notional and loss limits at the full premium plus fees.");
  if (ownerBudgetCents !== undefined) {
    check("options_owner_budget", whole(ownerBudgetCents) && ownerBudgetCents > 0 && costPerContract <= ownerBudgetCents,
      "The all-in premium plus fees must fit the budget the owner quoted in their instruction.");
  }
  check("options_exercise", facts.exerciseRiskControlled, "Opening requires verified settlement with no stock delivery or exercise debit.");
  if (facts.xspCapacity !== undefined) {
    check("options_capacity", facts.xspCapacity, "Opening requires no existing option exposure or working orders, and no unreconciled prior XSP entry.");
  }
  check("options_entry_halt", !facts.entryHalted && !settings.drawdownHalted, "Entry halts must be clear.");
  check("options_entry_budget", whole(facts.entriesUsed) && facts.entriesUsed < risk.maxEntriesPerDay,
    "Options entries share the existing daily entry budget.");
  check("options_entry_session", market.now >= market.nextOpen + risk.noTradeOpenMinutes * 60_000 &&
    market.now < market.nextClose - risk.noTradeCloseMinutes * 60_000, "Existing entry time buffers apply.");
  const spreadBps = (quote.askCents - quote.bidCents) * 20_000 / (quote.askCents + quote.bidCents);
  check("options_entry_spread", ownerBudgetCents !== undefined || (quoteOk && spreadBps <= risk.maxSpreadBps),
    ownerBudgetCents !== undefined
      ? "owner order: waived; the owner's quoted premium budget and limit price govern execution cost."
      : "The quoted option spread must fit the existing configured risk limit.");
  // A marketable owner ticket is submitted at the ask, so any approval-latency
  // downtick in the ask would reject it at recheck (three live XSP tickets died
  // exactly this way on Dec 11). For owner-budget tickets the quoted budget and
  // the limit itself still cap the all-in premium, and a limit order fills at
  // or below the limit, so allow up to 20 cents of ask drift; the displayed
  // ask must still cover the count and the premium must still fit the budget.
  const OWNER_ENTRY_LIMIT_DRIFT_CENTS = 20;
  const ownerBudgetGoverns = ownerBudgetCents !== undefined && whole(ownerBudgetCents) && ownerBudgetCents > 0 &&
    costPerContract <= ownerBudgetCents;
  const entryLimitOk = quoteOk && whole(ticket.limitCents) && ticket.contracts <= quote.askSize &&
    (ticket.limitCents <= quote.askCents ||
      (ownerBudgetGoverns && ticket.limitCents - quote.askCents <= OWNER_ENTRY_LIMIT_DRIFT_CENTS));
  check("options_entry_limit", entryLimitOk,
    ownerBudgetGoverns
      ? "Owner order: the limit may exceed the verified ask by up to 20 cents of drift since submission while the all-in premium fits the owner's quoted budget; displayed ask size must cover this count."
      : "An opening limit must not exceed the verified ask; displayed ask size must cover this count.");
  return { isExit, approved: checks.every((c) => c.ok), checks, maxQuantity };
}
