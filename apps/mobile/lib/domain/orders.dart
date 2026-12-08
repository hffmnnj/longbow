// Dart port of `apps/web/src/lib/orders.ts`. Pure Dart: no Flutter imports.
import 'package:longbow/core/format.dart';
import 'package:longbow/models/models.dart';

final _optionSymbolPattern = RegExp(r'^[A-Z][A-Z0-9.]{0,9}$');
final _uuidPattern = RegExp(
  r'^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$',
  caseSensitive: false,
);
final _datePattern = RegExp(r'^\d{4}-\d\d-\d\d$');

bool _isRealDate(String iso) {
  if (!_datePattern.hasMatch(iso)) return false;
  final parts = iso.split('-');
  final y = int.tryParse(parts[0]);
  final m = int.tryParse(parts[1]);
  final d = int.tryParse(parts[2]);
  if (y == null || m == null || d == null) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  final dt = DateTime.utc(y, m, d);
  return dt.year == y && dt.month == m && dt.day == d;
}

bool _isWhole(num? n) => n is int;

/// Any presence of longOption routes to the option ticket UI, never the stock ticket.
bool isOptionIntent(OrderIntent i) => i.longOption != null;

/// Shape check for the shared LongOptionTicket: standard 100-share long contracts only.
bool isValidLongOptionTicket(LongOptionTicket? t) {
  if (t == null) return false;
  return _uuidPattern.hasMatch(t.instrumentId) &&
      _optionSymbolPattern.hasMatch(t.symbol) &&
      _isRealDate(t.expiration) &&
      _isWhole(t.strikeCents) &&
      t.strikeCents >= 1 &&
      t.strikeCents <= 10000000 &&
      _isWhole(t.contracts) &&
      t.contracts >= 1 &&
      t.contracts <= 100 &&
      _isWhole(t.limitCents) &&
      t.limitCents >= 1 &&
      t.limitCents <= 1000000;
}

/// Why an option intent cannot be approved as written. Null when the ticket
/// and the order agree; a short human reason when they do not. Any non-null
/// value must block approval and never fall back to a stock ticket.
String? optionProblem(OrderIntent i) {
  final t = i.longOption;
  if (t == null) return null;
  if (!isValidLongOptionTicket(t)) {
    return 'Contract details are incomplete or malformed.';
  }
  if (t.symbol != i.symbol) return 'Contract symbol does not match the order.';
  final expectedSide =
      t.side == OptionTicketSide.buyToOpen ? OrderSide.buy : OrderSide.sell;
  if (i.side != expectedSide) {
    return 'Order side does not match buy to open or sell to close.';
  }
  if (i.quantity != t.contracts.toDouble()) {
    return 'Contracts must equal the order quantity in whole contracts.';
  }
  if ((i.limitPrice * 100).round() != t.limitCents) {
    return 'Per-share limit must match the contract limit.';
  }
  if (i.orderType != OrderType.limit ||
      i.timeInForce != TimeInForce.day ||
      i.stopPrice != null) {
    return 'Options use a whole-contract day limit with no stop.';
  }
  return null;
}

/// True only when the ticket is well formed and agrees with the order.
bool isValidOptionIntent(OrderIntent i) =>
    i.longOption != null && optionProblem(i) == null;

/// "Buy to open" or "Sell to close".
String optionSideLabel(LongOptionTicket t) =>
    t.side == OptionTicketSide.buyToOpen ? 'Buy to open' : 'Sell to close';

/// "Call" or "Put".
String optionTypeLabel(LongOptionTicket t) =>
    t.contractType == OptionContractType.call ? 'Call' : 'Put';

/// XSP Mini-SPX index options are cash settled: no stock changes hands at
/// exercise. Display discriminator is the validated ticket symbol only; no
/// new wire field.
bool isCashSettledOption(LongOptionTicket t) => t.symbol == 'XSP';

/// Badge for the option ticket: XSP never touches shares.
String optionBadgeLabel(LongOptionTicket t) =>
    isCashSettledOption(t) ? 'Cash-settled option' : 'Option';

/// Section heading for the option ticket box.
String optionSectionHeading(LongOptionTicket t) => isCashSettledOption(t)
    ? 'Long option · cash settled'
    : 'Long option · 100-share';

/// Long-form quote-unit noun: XSP is quoted in index points, equities per share.
String optionPerUnit(LongOptionTicket t) =>
    isCashSettledOption(t) ? 'per point' : 'per share';

/// Compact quote-unit suffix for dense rows: "/pt" for XSP, "/sh" otherwise.
String optionCompactUnit(LongOptionTicket t) =>
    isCashSettledOption(t) ? '/pt' : '/sh';

/// "Limit / pt" for XSP, "Limit / share" for equity options.
String optionLimitHeading(LongOptionTicket t) =>
    isCashSettledOption(t) ? 'Limit / pt' : 'Limit / share';

/// Settlement sentence for a valid option ticket. Cash-settled XSP never
/// delivers shares; every other symbol keeps the underlying-stock warning.
/// Pair with the no-fill-guarantee sentence wherever it already appears.
String optionSettlementNote(LongOptionTicket t) => isCashSettledOption(t)
    ? 'Cash settled; no shares are delivered.'
    : 'If exercised, this can create ${t.symbol} stock.';

/// Per-share limit in dollars: limitCents is cents per share.
double optionLimitPerShare(LongOptionTicket t) => t.limitCents / 100;

/// Strike in dollars: strikeCents is cents per share.
double optionStrike(LongOptionTicket t) => t.strikeCents / 100;

/// Total debit (buy to open) or proceeds (sell to close) at the limit, before
/// fees, in dollars. One contract is 100 shares, so the per-share cents times
/// 100 shares is limitCents dollars per contract: 2 contracts at $1.75 is
/// $350, never $3.50.
double optionTotal(LongOptionTicket t) => (t.contracts * t.limitCents).toDouble();

/// Filled total for option contracts: whole contracts times 100 shares at the
/// per-share fill price.
double optionFilledTotal(num contracts, num perSharePrice) =>
    contracts.toDouble() * perSharePrice.toDouble() * 100;

/// Risk-check rule the server stamps on orders routed through the
/// after-hours equity session.
const String afterHoursRule = 'market_hours_24h';

/// True when the server verdict marks this as an after-hours
/// (24 Hour Market) order.
bool isAfterHoursOrder(OrderRecord o) =>
    o.verdict.checks.any((c) => c.rule == afterHoursRule);

bool _hasError(OrderRecord o) => o.error != null && o.error!.isNotEmpty;

/// A pending after-hours buy: approval needs proposed local protection
/// terms on the ticket.
bool isPendingAfterHoursBuy(OrderRecord o) =>
    o.status == OrderStatus.pendingApproval &&
    o.intent.side == OrderSide.buy &&
    !isOptionIntent(o.intent) &&
    isAfterHoursOrder(o);

/// Status text that never calls an option submission a held stop, and never
/// calls an after-hours send a stop firing: a triggering after-hours order
/// with no error is still being sent, and one carrying an error may already
/// have been accepted by the broker.
String orderStatusLabel(OrderRecord o) {
  if (isOptionIntent(o.intent)) {
    if (o.status == OrderStatus.triggering) return 'Submission uncertain';
    if (o.status == OrderStatus.held) return 'Held';
  } else if (o.status == OrderStatus.triggering && isAfterHoursOrder(o)) {
    return _hasError(o) ? 'Submission unconfirmed' : 'Sending in progress';
  }
  return statusLabel(o.status);
}

/// What to show when an after-hours submission is unconfirmed (triggering
/// with an error). Null in every other state, including a regular held
/// stop firing and an option submission, which keep their own wording.
/// Render alongside the recorded order error; never offer a retry from it.
String? orderUncertaintyNote(OrderRecord o) {
  if (isOptionIntent(o.intent) ||
      o.status != OrderStatus.triggering ||
      !_hasError(o) ||
      !isAfterHoursOrder(o)) {
    return null;
  }
  return o.intent.side == OrderSide.buy
      ? 'This buy may have filled, and Longbow cannot protect an unverified fill. Verify it in Robinhood; do not retry the submission.'
      : 'This sale may have filled; remaining shares may be unprotected, and this may be a triggered protective child sale. Verify it in Robinhood; do not retry the submission (never retry a possibly accepted protective sale).';
}

/// Display label for every local-protection state.
const Map<ExtendedProtectionState, String> extendedProtectionLabels = {
  ExtendedProtectionState.awaitingFill: 'Waiting for confirmed fill',
  ExtendedProtectionState.monitoring: 'Best-effort local monitoring',
  ExtendedProtectionState.triggered: 'Triggered; sale not confirmed',
  ExtendedProtectionState.unconfirmed: 'Protection unconfirmed',
  ExtendedProtectionState.complete: 'Protection complete',
};

String extendedProtectionLabel(ExtendedProtectionState state) =>
    extendedProtectionLabels[state]!;

/// Guidance under the protection state. Monitoring is local and
/// best-effort: never a guaranteed or broker-native stop.
String extendedProtectionGuidance(ExtendedProtectionState state) =>
    switch (state) {
      ExtendedProtectionState.awaitingFill =>
        'Waiting for a confirmed fill before local protection can start.',
      ExtendedProtectionState.monitoring =>
        'Longbow watches locally; this is best effort only, not a guaranteed or broker-native stop.',
      ExtendedProtectionState.triggered =>
        'The protection trigger was reached; a sale may not have been sent or confirmed.',
      ExtendedProtectionState.unconfirmed =>
        'Longbow could not confirm protection. Check the position in Robinhood.',
      ExtendedProtectionState.complete =>
        'Local protection finished for the confirmed remaining shares.',
    };

/// True when there is no recent confirmed local check to stand behind.
bool isExtendedProtectionStale(ExtendedProtection p, {int? nowMs}) {
  final at = p.checkedAt;
  if (at == null) return true;
  final now = nowMs ?? DateTime.now().millisecondsSinceEpoch;
  return at > now || now - at > extendedProtectionStaleMs;
}

/// A parent warning requires attention even with no confirmed shares or
/// after a terminal status; it does not necessarily mean monitoring paused.
bool extendedProtectionUnavailable(ExtendedProtection p, String? parentError) {
  return parentError != null && parentError.trim().isNotEmpty;
}

/// Heading label: monitoring with no recent confirmed check reads as
/// unconfirmed, never as active monitoring. A monitoring/triggered state
/// whose parent order has a warning needs attention, never confirmed active
/// monitoring. The warning alone does not prove monitoring has stopped.
String extendedProtectionDisplayLabel(
  ExtendedProtection p, {
  int? nowMs,
  bool pendingApproval = false,
  String? parentError,
}) {
  if (pendingApproval) return 'Proposed local protection';
  if (extendedProtectionUnavailable(p, parentError)) {
    return 'Protection status needs attention';
  }
  if (p.state == ExtendedProtectionState.monitoring &&
      isExtendedProtectionStale(p, nowMs: nowMs)) {
    return 'Monitoring status unconfirmed';
  }
  return extendedProtectionLabel(p.state);
}

/// Guidance matching the display label, so stale or errored monitoring
/// never reads as protection.
String extendedProtectionDisplayGuidance(
  ExtendedProtection p, {
  int? nowMs,
  bool pendingApproval = false,
  String? parentError,
}) {
  if (pendingApproval) {
    return 'Not active until a fill is confirmed. Local protection is best effort only, not a guaranteed or broker-native stop.';
  }
  if (extendedProtectionUnavailable(p, parentError)) {
    return 'Longbow reports: ${parentError!.trim()} Do not rely on local monitoring as guaranteed protection; check the position in Robinhood.';
  }
  if (p.state == ExtendedProtectionState.monitoring &&
      isExtendedProtectionStale(p, nowMs: nowMs)) {
    return 'Longbow has not confirmed a recent local check; treat monitoring as unconfirmed, not protection, and check the position in Robinhood.';
  }
  return extendedProtectionGuidance(p.state);
}

/// A check older than this is stale and must not read as current monitoring.
const int extendedProtectionStaleMs = 5 * 60 * 1000;

/// Honest age text for the last local check: always in the past tense.
String extendedProtectionCheckedLabel(ExtendedProtection p, {int? nowMs}) {
  final at = p.checkedAt;
  if (at == null) return 'No check recorded';
  final now = nowMs ?? DateTime.now().millisecondsSinceEpoch;
  if (at > now) return 'Last check recorded in the future; treat as stale';
  final stale = now - at > extendedProtectionStaleMs;
  final age = ago(at, now: now);
  return stale ? 'Last checked $age (stale)' : 'Last checked $age';
}

/// The protection payload to display, if any. Absent (older server),
/// unknown-state, and malformed values fall back to null so details simply
/// omit the section. The model parser already drops unknown states; this
/// also guards non-finite numbers built by hand.
ExtendedProtection? extendedProtectionOf(OrderRecord o) {
  final p = o.extendedProtection;
  if (p == null) return null;
  if (!p.triggerPrice.isFinite ||
      !p.limitFloor.isFinite ||
      !p.remainingShares.isFinite) {
    return null;
  }
  return p;
}

/// A triggered sale cannot prevent a still-working parent buy from filling.
bool hasTriggeredWorkingBuy(OrderRecord o) =>
    o.intent.side == OrderSide.buy &&
    (o.status == OrderStatus.submitted || o.status == OrderStatus.partiallyFilled) &&
    extendedProtectionOf(o)?.state == ExtendedProtectionState.triggered;

/// True for a well-formed broker order ID (UUID shape); surrounding
/// whitespace is ignored.
bool isBrokerOrderId(String value) =>
    RegExp(r'^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$', caseSensitive: false).hasMatch(value.trim());

/// Reconciliation is offered only for an unconfirmed after-hours submission.
bool canReconcileEquity(OrderRecord o) => orderUncertaintyNote(o) != null;

/// Exact local ticket for the reconciliation confirmation, so the owner
/// can compare it in Robinhood before attesting. Never includes a
/// broker order ID.
String reconcileTicketSummary(OrderRecord o) {
  final i = o.intent;
  final side = i.side == OrderSide.buy ? 'Buy' : 'Sell';
  final qty = qtyFor(i.symbol, i.quantity);
  final priceLabel = fractionalQuoteLabel(i) ?? 'Limit';
  return '$side $qty ${i.symbol} \u00b7 $priceLabel ${usd(i.limitPrice)} \u00b7 Created ${etStamp(o.createdAt)}';
}

/// Total at risk at the limit: full option premium for valid tickets, share notional otherwise.
double notional(OrderIntent i) {
  final t = i.longOption;
  if (t != null && isValidOptionIntent(i)) return optionTotal(t);
  return i.quantity * i.limitPrice;
}

/// A fractional equity limit price is only a pre-placement quote check.
/// Options never use a quote ceiling.
String? fractionalQuoteLabel(OrderIntent i) {
  if (isOptionIntent(i)) return null;
  if (i.orderType != OrderType.limit || isCryptoSymbol(i.symbol) ||
      i.quantity.truncateToDouble() == i.quantity) {
    return null;
  }
  return i.side == OrderSide.buy ? 'Buy quote ceiling' : 'Sell quote floor';
}

const fractionalQuoteDisclosure =
    'If the quote passes, this is sent as a market order. The fill price can differ.';

/// Expected value in % of notional after estimated round-trip costs.
double expectedValuePct(OrderIntent i) {
  return i.probabilityWin * i.expectedGainPct -
      (1 - i.probabilityWin) * i.expectedLossPct -
      i.estimatedCostPct;
}

/// The risk checks that failed on an order record.
List<RiskCheck> failedChecks(OrderRecord o) =>
    o.verdict.checks.where((c) => !c.ok).toList();

/// Display label for every order status.
String statusLabel(OrderStatus status) => statusLabels[status]!;

/// Mirrors TS `STATUS_LABEL`: display label for every order status.
const Map<OrderStatus, String> statusLabels = {
  OrderStatus.pendingApproval: 'Awaiting approval',
  OrderStatus.rejectedRisk: 'Blocked by risk',
  OrderStatus.rejectedUser: 'Rejected',
  OrderStatus.expired: 'Expired',
  OrderStatus.submitted: 'Submitted',
  OrderStatus.held: 'Stop held',
  OrderStatus.triggering: 'Stop firing',
  OrderStatus.partiallyFilled: 'Partly filled',
  OrderStatus.filled: 'Filled',
  OrderStatus.cancelled: 'Cancelled',
  OrderStatus.failed: 'Failed',
};

/// Orders still working or waiting on something (a human, the broker, the
/// harness stop watcher).
const Set<OrderStatus> openOrderStatuses = {
  OrderStatus.pendingApproval,
  OrderStatus.submitted,
  OrderStatus.held,
  OrderStatus.triggering,
  OrderStatus.partiallyFilled,
};

/// Terminal states: the order will not move again without a brand-new order.
const Set<OrderStatus> doneOrderStatuses = {
  OrderStatus.rejectedRisk,
  OrderStatus.rejectedUser,
  OrderStatus.expired,
  OrderStatus.filled,
  OrderStatus.cancelled,
  OrderStatus.failed,
};

/// True while the order is still working or waiting.
bool isOpenOrderStatus(OrderStatus status) => openOrderStatuses.contains(status);

/// True once the order reached a terminal state.
bool isDoneOrderStatus(OrderStatus status) => doneOrderStatuses.contains(status);

/// "max_position" becomes "Max position".
String ruleName(String rule) {
  final s = rule.replaceAll('_', ' ');
  return s.isEmpty ? s : s[0].toUpperCase() + s.substring(1);
}

/// "2026-12-18" -> "Fri, Dec 18 2026" for option expirations. Falls back to
/// the input when it is not a real date.
String optionExpiryLabel(String expiration) {
  if (!_isRealDate(expiration)) return expiration;
  final year = expiration.substring(0, 4);
  return '${isoDay(expiration)} $year';
}
