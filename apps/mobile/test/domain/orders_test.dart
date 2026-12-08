import 'package:flutter_test/flutter_test.dart';
import 'package:longbow/domain/orders.dart';
import 'package:longbow/models/models.dart';

OrderRecord _order(
    String id,
    OrderStatus status, {
    List<RiskCheck>? checks,
    String? error,
    OrderSide side = OrderSide.buy,
  }) {
  return OrderRecord(
    id: id,
    createdAt: 1,
    updatedAt: 1,
    intent: OrderIntent(
      symbol: 'MSFT',
      side: side,
      quantity: 3,
      orderType: OrderType.limit,
      limitPrice: 413.2,
      timeInForce: TimeInForce.day,
      invalidationPrice: 407.1,
      timeStopDate: '2026-10-30',
      thesis: 'Post-earnings drift holds above the 20 day average.',
      probabilityWin: 0.58,
      expectedGainPct: 4.2,
      expectedLossPct: 1.5,
      estimatedCostPct: 0.08,
      evidence: ['get_quote MSFT bid 413.15 ask 413.25'],
    ),
    verdict: RiskVerdict(
      approved: true,
      isExit: false,
      checks: checks ?? const [],
    ),
    status: status,
    error: error,
  );
}

const _ahCheck = RiskCheck(
  rule: 'market_hours_24h',
  ok: true,
  detail: 'Robinhood 24 Hour Market: overnight, trading day 2026-12-07. Reducing sale only.',
);

void main() {
  test('orders_notionalMultipliesQuantityByLimitPrice', () {
    expect(notional(_order('o', OrderStatus.pendingApproval).intent), closeTo(1239.6, 1e-9));
  });

  test('orders_expectedValueSubtractsLossesAndCosts', () {
    // 0.58*4.2 - 0.42*1.5 - 0.08 = 1.726
    expect(
      expectedValuePct(_order('o', OrderStatus.pendingApproval).intent),
      closeTo(1.726, 1e-9),
    );
  });

  test('orders_failedChecksListsOnlyFailingRules', () {
    final order = _order(
      'o',
      OrderStatus.pendingApproval,
      checks: const [
        RiskCheck(rule: 'x', ok: false, detail: 'd'),
        RiskCheck(rule: 'y', ok: true, detail: 'ok'),
      ],
    );

    expect(failedChecks(order).map((c) => c.rule), ['x']);
    expect(
      failedChecks(_order('ok', OrderStatus.pendingApproval)),
      isEmpty,
    );
  });

  test('orders_ruleNameHumanizesSnakeCase', () {
    expect(ruleName('max_position'), 'Max position');
  });

  test('orders_optionTotalPricesFullPremium_twoContractsAt175Is350', () {
    const ticket = LongOptionTicket(
      instrumentId: '10000000-0000-0000-0000-000000000001',
      symbol: 'AAPL',
      expiration: '2026-12-18',
      strikeCents: 15000,
      contractType: OptionContractType.put,
      side: OptionTicketSide.buyToOpen,
      contracts: 2,
      limitCents: 175,
    );
    const intent = OrderIntent(
      symbol: 'AAPL',
      side: OrderSide.buy,
      quantity: 2,
      orderType: OrderType.limit,
      limitPrice: 1.75,
      timeInForce: TimeInForce.day,
      invalidationPrice: 140,
      timeStopDate: '2026-12-02',
      thesis: 't',
      probabilityWin: 0.6,
      expectedGainPct: 10,
      expectedLossPct: 5,
      estimatedCostPct: 0.5,
      evidence: ['e'],
      longOption: ticket,
    );

    // Regression: quantity * limitPrice is $3.50; the premium is $350.
    expect(isOptionIntent(intent), isTrue);
    expect(isValidLongOptionTicket(ticket), isTrue);
    expect(isValidOptionIntent(intent), isTrue);
    expect(optionProblem(intent), isNull);
    expect(optionLimitPerShare(ticket), closeTo(1.75, 1e-9));
    expect(optionStrike(ticket), closeTo(150, 1e-9));
    expect(optionSideLabel(ticket), 'Buy to open');
    expect(optionTypeLabel(ticket), 'Put');
    expect(optionTotal(ticket), closeTo(350, 1e-9));
    expect(notional(intent), closeTo(350, 1e-9));
    expect(optionFilledTotal(2, 1.75), closeTo(350, 1e-9));
    expect(fractionalQuoteLabel(intent), isNull);
  });

  test('orders_mismatchedOrMalformedOptionStaysAnOptionAndBlocksApproval', () {
    const good = LongOptionTicket(
      instrumentId: '10000000-0000-0000-0000-000000000001',
      symbol: 'AAPL',
      expiration: '2026-12-18',
      strikeCents: 15000,
      contractType: OptionContractType.put,
      side: OptionTicketSide.buyToOpen,
      contracts: 2,
      limitCents: 175,
    );
    OrderRecord optionWith({double quantity = 2, LongOptionTicket? ticket}) {
      return OrderRecord(
        id: 'opt',
        createdAt: 1,
        updatedAt: 1,
        intent: OrderIntent(
          symbol: 'AAPL',
          side: OrderSide.buy,
          quantity: quantity,
          orderType: OrderType.limit,
          limitPrice: 1.75,
          timeInForce: TimeInForce.day,
          invalidationPrice: 140,
          timeStopDate: '2026-12-02',
          thesis: 't',
          probabilityWin: 0.6,
          expectedGainPct: 10,
          expectedLossPct: 5,
          estimatedCostPct: 0.5,
          evidence: const ['e'],
          longOption: ticket ?? good,
        ),
        verdict: const RiskVerdict(approved: true, isExit: false, checks: []),
        status: OrderStatus.pendingApproval,
      );
    }

    final mismatched = optionWith(quantity: 1);
    expect(isOptionIntent(mismatched.intent), isTrue);
    expect(isValidOptionIntent(mismatched.intent), isFalse);
    expect(optionProblem(mismatched.intent), contains('Contracts must equal'));

    const malformed = LongOptionTicket(
      instrumentId: 'not-a-uuid',
      symbol: 'AAPL',
      expiration: '2026-02-30',
      strikeCents: 0,
      contractType: OptionContractType.put,
      side: OptionTicketSide.buyToOpen,
      contracts: 2,
      limitCents: 175,
    );
    final bad = optionWith(ticket: malformed);
    expect(isOptionIntent(bad.intent), isTrue);
    expect(isValidOptionIntent(bad.intent), isFalse);
    expect(optionProblem(bad.intent), contains('incomplete or malformed'));
    expect(isValidLongOptionTicket(malformed), isFalse);
  });

  test('orders_xspIsCashSettledWhileOtherSymbolsWarnOfStockDelivery', () {
    const xsp = LongOptionTicket(
      instrumentId: '10000000-0000-0000-0000-000000000001',
      symbol: 'XSP',
      expiration: '2026-12-18',
      strikeCents: 60000,
      contractType: OptionContractType.call,
      side: OptionTicketSide.buyToOpen,
      contracts: 1,
      limitCents: 250,
    );
    const aapl = LongOptionTicket(
      instrumentId: '10000000-0000-0000-0000-000000000001',
      symbol: 'AAPL',
      expiration: '2026-12-18',
      strikeCents: 15000,
      contractType: OptionContractType.put,
      side: OptionTicketSide.buyToOpen,
      contracts: 2,
      limitCents: 175,
    );

    expect(isCashSettledOption(xsp), isTrue);
    expect(isCashSettledOption(aapl), isFalse);
    expect(optionSettlementNote(xsp), 'Cash settled; no shares are delivered.');
    expect(
      optionSettlementNote(aapl),
      'If exercised, this can create AAPL stock.',
    );
  });

  test('orders_cashSettledXspUsesPointsWhileEquitiesUseShares', () {
    const xsp = LongOptionTicket(
      instrumentId: '10000000-0000-0000-0000-000000000001',
      symbol: 'XSP',
      expiration: '2026-12-18',
      strikeCents: 60000,
      contractType: OptionContractType.call,
      side: OptionTicketSide.buyToOpen,
      contracts: 1,
      limitCents: 250,
    );
    const aapl = LongOptionTicket(
      instrumentId: '10000000-0000-0000-0000-000000000001',
      symbol: 'AAPL',
      expiration: '2026-12-18',
      strikeCents: 15000,
      contractType: OptionContractType.put,
      side: OptionTicketSide.buyToOpen,
      contracts: 2,
      limitCents: 175,
    );

    expect(optionBadgeLabel(xsp), 'Cash-settled option');
    expect(optionBadgeLabel(aapl), 'Option');
    expect(optionSectionHeading(xsp), 'Long option · cash settled');
    expect(optionSectionHeading(aapl), 'Long option · 100-share');
    expect(optionPerUnit(xsp), 'per point');
    expect(optionPerUnit(aapl), 'per share');
    expect(optionCompactUnit(xsp), '/pt');
    expect(optionCompactUnit(aapl), '/sh');
    expect(optionLimitHeading(xsp), 'Limit / pt');
    expect(optionLimitHeading(aapl), 'Limit / share');
  });

  test('orders_optionTriggeringIsSubmissionUncertainNotAHeldStop', () {
    OrderRecord optionAt(OrderStatus status) => OrderRecord(
          id: 'opt',
          createdAt: 1,
          updatedAt: 1,
          intent: const OrderIntent(
            symbol: 'AAPL',
            side: OrderSide.buy,
            quantity: 1,
            orderType: OrderType.limit,
            limitPrice: 1.75,
            timeInForce: TimeInForce.day,
            invalidationPrice: 140,
            timeStopDate: '2026-12-02',
            thesis: 't',
            probabilityWin: 0.6,
            expectedGainPct: 10,
            expectedLossPct: 5,
            estimatedCostPct: 0.5,
            evidence: ['e'],
            longOption: LongOptionTicket(
              instrumentId: '10000000-0000-0000-0000-000000000001',
              symbol: 'AAPL',
              expiration: '2026-12-18',
              strikeCents: 15000,
              contractType: OptionContractType.put,
              side: OptionTicketSide.buyToOpen,
              contracts: 1,
              limitCents: 175,
            ),
          ),
          verdict: const RiskVerdict(approved: true, isExit: false, checks: []),
          status: status,
        );

    expect(orderStatusLabel(optionAt(OrderStatus.triggering)), 'Submission uncertain');
    expect(orderStatusLabel(optionAt(OrderStatus.held)), 'Held');
    expect(orderStatusLabel(_order('s', OrderStatus.triggering)), 'Stop firing');
  });

  test('orders_afterHoursTriggeringWithoutErrorIsSendingNotStopFiring', () {
    final sending = _order(
      'ah',
      OrderStatus.triggering,
      checks: const [_ahCheck],
    );
    expect(isAfterHoursOrder(sending), isTrue);
    expect(orderStatusLabel(sending), 'Sending in progress');
    expect(orderUncertaintyNote(sending), isNull);
  });

  test('orders_afterHoursTriggeringWithErrorIsUnconfirmedBuyWarning', () {
    final unconfirmed = _order(
      'ah-buy',
      OrderStatus.triggering,
      checks: const [_ahCheck],
      error: '24 Hour Market submission is uncertain. Verify in Robinhood; do not retry.',
    );
    expect(orderStatusLabel(unconfirmed), 'Submission unconfirmed');
    final note = orderUncertaintyNote(unconfirmed);
    expect(note, contains('may have filled'));
    expect(note, contains('cannot protect an unverified fill'));
    expect(note!.toLowerCase(), contains('do not retry'));
  });

  test('orders_afterHoursSaleUnconfirmedHasNoBuyProtectionWarning', () {
    final sell = _order(
      'ah-sell',
      OrderStatus.triggering,
      checks: const [_ahCheck],
      error: 'uncertain',
      side: OrderSide.sell,
    );
    expect(orderStatusLabel(sell), 'Submission unconfirmed');
    expect(orderUncertaintyNote(sell), contains('may have filled'));
    expect(orderUncertaintyNote(sell), contains('remaining shares may be unprotected'));
    expect(orderUncertaintyNote(sell), contains('triggered protective child'));
    expect(orderUncertaintyNote(sell)!.toLowerCase(), contains('never retry'));
    expect(orderUncertaintyNote(sell), isNot(contains('cannot protect an unverified fill')));
  });

  test('orders_regularTriggeringStaysStopFiringEvenWithError', () {
    final regular = _order('reg', OrderStatus.triggering, error: 'uncertain');
    expect(isAfterHoursOrder(regular), isFalse);
    expect(orderStatusLabel(regular), 'Stop firing');
    expect(orderUncertaintyNote(regular), isNull);
  });

  test('orders_afterHoursNonTriggeringIsNotUnconfirmed', () {
    final submitted = _order(
      'ah-sub',
      OrderStatus.submitted,
      checks: const [_ahCheck],
      error: 'uncertain',
    );
    expect(orderStatusLabel(submitted), 'Submitted');
    expect(orderUncertaintyNote(submitted), isNull);
  });

  test('orders_extendedProtectionLabelsCoverEveryState', () {
    expect(extendedProtectionLabels, {
      ExtendedProtectionState.awaitingFill: 'Waiting for confirmed fill',
      ExtendedProtectionState.monitoring: 'Best-effort local monitoring',
      ExtendedProtectionState.triggered: 'Triggered; sale not confirmed',
      ExtendedProtectionState.unconfirmed: 'Protection unconfirmed',
      ExtendedProtectionState.complete: 'Protection complete',
    });
    expect(
      extendedProtectionGuidance(ExtendedProtectionState.monitoring),
      contains('not a guaranteed or broker-native stop'),
    );
  });

  test('orders_extendedProtectionCheckedAgeIsPastTenseAndStaleAware', () {
    const now = 1765000000000;
    ExtendedProtection at(int? checkedAt) => ExtendedProtection(
      state: ExtendedProtectionState.monitoring,
      triggerPrice: 400,
      limitFloor: 398,
      remainingShares: 3,
      checkedAt: checkedAt,
    );
    expect(extendedProtectionCheckedLabel(at(now - 60000), nowMs: now), 'Last checked 1m ago');
    expect(
      extendedProtectionCheckedLabel(at(now - 30 * 60000), nowMs: now),
      contains('(stale)'),
    );
    expect(extendedProtectionCheckedLabel(at(null), nowMs: now), 'No check recorded');
    expect(
      extendedProtectionCheckedLabel(at(now + 60000), nowMs: now),
      contains('treat as stale'),
    );
  });

  test('orders_extendedProtectionOfFallsBackForAbsentAndMalformed', () {
    final plain = _order('old', OrderStatus.filled);
    expect(extendedProtectionOf(plain), isNull);
    const good = ExtendedProtection(
      state: ExtendedProtectionState.triggered,
      triggerPrice: 400,
      limitFloor: 398,
      remainingShares: 3,
      checkedAt: 1765000000000,
    );
    final guarded = plain.copyWith(extendedProtection: () => good);
    expect(extendedProtectionOf(guarded)?.triggerPrice, 400);
    final nan = plain.copyWith(
      extendedProtection: () => ExtendedProtection(
        state: ExtendedProtectionState.monitoring,
        triggerPrice: double.nan,
        limitFloor: 398,
        remainingShares: 3,
      ),
    );
    expect(extendedProtectionOf(nan), isNull);
    // Clearing works explicitly; omitting the argument preserves, exactly
    // like StatusResponse.copyWith(stockNight:).
    expect(guarded.copyWith().extendedProtection, good);
    expect(guarded.copyWith(extendedProtection: () => null).extendedProtection, isNull);
    expect(extendedProtectionOf(guarded.copyWith(extendedProtection: () => null)), isNull);
  });

  test('orders_staleMonitoringReadsUnconfirmedNotActive', () {
    const now = 1765000000000;
    ExtendedProtection monitoringAt(int? checkedAt) => ExtendedProtection(
      state: ExtendedProtectionState.monitoring,
      triggerPrice: 400,
      limitFloor: 398,
      remainingShares: 3,
      checkedAt: checkedAt,
    );
    expect(extendedProtectionDisplayLabel(monitoringAt(now - 60000), nowMs: now), 'Best-effort local monitoring');
    final stale = monitoringAt(now - 30 * 60000);
    expect(extendedProtectionDisplayLabel(stale, nowMs: now), 'Monitoring status unconfirmed');
    expect(extendedProtectionCheckedLabel(stale, nowMs: now), contains('(stale)'));
    expect(extendedProtectionDisplayGuidance(stale, nowMs: now), contains('treat monitoring as unconfirmed, not protection'));
    expect(extendedProtectionDisplayLabel(monitoringAt(null), nowMs: now), 'Monitoring status unconfirmed');
    expect(extendedProtectionDisplayLabel(monitoringAt(now + 60000), nowMs: now), 'Monitoring status unconfirmed');
    final triggered = ExtendedProtection(
      state: ExtendedProtectionState.triggered,
      triggerPrice: 400,
      limitFloor: 398,
      remainingShares: 3,
      checkedAt: now - 30 * 60000,
    );
    expect(extendedProtectionDisplayLabel(triggered, nowMs: now), 'Triggered; sale not confirmed');
  });

  test('orders_parentWarningsRemainVisibleWithoutAssertingMonitoringPaused', () {
    const now = 1765000000000;
    const err = 'Managed risk denied the protective sale; protection unavailable.';
    ExtendedProtection protectionAt(ExtendedProtectionState state, {double remaining = 3}) =>
        ExtendedProtection(
          state: state,
          triggerPrice: 400,
          limitFloor: 398,
          remainingShares: remaining,
          checkedAt: now - 60000,
        );
    for (final state in [ExtendedProtectionState.monitoring, ExtendedProtectionState.triggered]) {
      final p = protectionAt(state);
      expect(extendedProtectionUnavailable(p, err), isTrue);
      expect(extendedProtectionDisplayLabel(p, nowMs: now, parentError: err), 'Protection status needs attention');
      final guidance = extendedProtectionDisplayGuidance(p, nowMs: now, parentError: err);
      expect(guidance, contains(err));
      expect(guidance, contains('check the position in Robinhood'));
      expect(guidance, isNot(contains('monitoring paused')));
    }
    // A warning also matters without confirmed shares and after terminal state.
    final drained = protectionAt(ExtendedProtectionState.monitoring, remaining: 0);
    expect(extendedProtectionUnavailable(drained, err), isTrue);
    expect(extendedProtectionDisplayGuidance(drained, nowMs: now, parentError: err), contains(err));
    final fresh = protectionAt(ExtendedProtectionState.monitoring);
    expect(extendedProtectionUnavailable(fresh, '  '), isFalse);
    expect(extendedProtectionDisplayLabel(fresh, nowMs: now, parentError: '  '), 'Best-effort local monitoring');
    final complete = protectionAt(ExtendedProtectionState.complete);
    expect(extendedProtectionUnavailable(complete, err), isTrue);
    // Pending orders keep their proposed-terms behavior, error or not.
    expect(extendedProtectionDisplayLabel(fresh, nowMs: now, pendingApproval: true, parentError: err), 'Proposed local protection');
  });

  test('orders_pendingAfterHoursBuyGateOnlyForBuys', () {
    final buy = _order('b', OrderStatus.pendingApproval, checks: const [_ahCheck]);
    expect(isPendingAfterHoursBuy(buy), isTrue);
    final sell = _order('s', OrderStatus.pendingApproval, checks: const [_ahCheck], side: OrderSide.sell);
    expect(isPendingAfterHoursBuy(sell), isFalse);
    final submitted = _order('sub', OrderStatus.submitted, checks: const [_ahCheck]);
    expect(isPendingAfterHoursBuy(submitted), isFalse);
    final regular = _order('r', OrderStatus.pendingApproval);
    expect(isPendingAfterHoursBuy(regular), isFalse);
    // Pending display label: proposed terms, not an already-sent fill wait.
    const p = ExtendedProtection(state: ExtendedProtectionState.awaitingFill, triggerPrice: 400, limitFloor: 398, remainingShares: 3);
    expect(extendedProtectionDisplayLabel(p, pendingApproval: true), 'Proposed local protection');
    expect(extendedProtectionDisplayGuidance(p, pendingApproval: true), contains('Not active until a fill is confirmed'));
    expect(extendedProtectionDisplayLabel(p), 'Waiting for confirmed fill');
  });

  test('orders_reconcileEquityHelpersGateAndValidate', () {
    expect(isBrokerOrderId('10000000-0000-4000-8000-000000000001'), isTrue);
    expect(isBrokerOrderId(' 10000000-0000-4000-8000-000000000001 '), isTrue);
    expect(isBrokerOrderId(''), isFalse);
    expect(isBrokerOrderId('not-a-uuid'), isFalse);
    final unconfirmed = _order('ah', OrderStatus.triggering, checks: const [_ahCheck], error: 'uncertain');
    expect(canReconcileEquity(unconfirmed), isTrue);
    final sending = _order('ah2', OrderStatus.triggering, checks: const [_ahCheck]);
    expect(canReconcileEquity(sending), isFalse);
    final regular = _order('r', OrderStatus.triggering, error: 'uncertain');
    expect(canReconcileEquity(regular), isFalse);
    final summary = reconcileTicketSummary(unconfirmed);
    expect(summary, contains('Buy'));
    expect(summary, contains('MSFT'));
    expect(summary, contains('413.20'));
    expect(summary, contains('Created'));
  });

  test('orders_statusLabelCoversEveryStatus', () {
    expect(statusLabels, {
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
    });
  });

  test('orders_openAndDonePartitionAllStatuses', () {
    const open = [
      OrderStatus.pendingApproval,
      OrderStatus.submitted,
      OrderStatus.held,
      OrderStatus.triggering,
      OrderStatus.partiallyFilled,
    ];
    const done = [
      OrderStatus.rejectedRisk,
      OrderStatus.rejectedUser,
      OrderStatus.expired,
      OrderStatus.filled,
      OrderStatus.cancelled,
      OrderStatus.failed,
    ];

    expect({...open, ...done}, statusLabels.keys.toSet());
    for (final s in open) {
      expect(isOpenOrderStatus(s), isTrue, reason: '$s');
      expect(isDoneOrderStatus(s), isFalse, reason: '$s');
    }
    for (final s in done) {
      expect(isOpenOrderStatus(s), isFalse, reason: '$s');
      expect(isDoneOrderStatus(s), isTrue, reason: '$s');
    }
  });
}
