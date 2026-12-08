import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:longbow/core/core.dart';
import 'package:longbow/data/data.dart';
import 'package:longbow/features/feed/order_card.dart';
import 'package:longbow/models/models.dart';

import '../../support/pump_screen.dart';
import 'feed_test_utils.dart';

/// Deterministic clock: no timer, advanced by hand across the stale
/// boundary (checkedAt ages from 4m fresh to 6m stale; threshold is 5m).
class _FakeClock extends Clock {
  _FakeClock(this._now);
  DateTime _now;

  @override
  DateTime build() => _now;

  void advance(Duration d) {
    _now = _now.add(d);
    state = _now;
  }
}

void main() {
  testWidgets('triggeredWorkingBuy_warnsUntilParentIsTerminal', (tester) async {
    const protection = ExtendedProtection(
      state: ExtendedProtectionState.triggered,
      triggerPrice: 400,
      limitFloor: 398,
      remainingShares: 2,
    );
    final container = ProviderContainer(overrides: [
      clockProvider.overrideWith(() => _FakeClock(DateTime.utc(2026, 12, 8))),
    ]);
    addTearDown(container.dispose);

    Future<void> show(OrderRecord o) async {
      await tester.pumpWidget(UncontrolledProviderScope(
        container: container,
        child: MaterialApp(
          theme: buildLongbowTheme(Brightness.dark),
          home: Scaffold(body: SingleChildScrollView(child: ExtendedProtectionBox(order: o))),
        ),
      ));
      await tester.pump();
    }

    final working = order('working', status: OrderStatus.submitted, error: 'Cancellation unconfirmed')
        .copyWith(brokerOrderId: 'broker-id', extendedProtection: () => protection);
    await show(working);
    expect(find.textContaining('The buy remainder may still fill'), findsOneWidget);
    expect(find.text('Review cancellation of buy remainder'), findsOneWidget);
    await show(working.copyWith(status: OrderStatus.partiallyFilled));
    expect(find.textContaining('Additional shares may be unprotected'), findsOneWidget);
    await show(working.copyWith(status: OrderStatus.cancelled));
    expect(find.textContaining('The buy remainder may still fill'), findsNothing);
    expect(find.text('Review cancellation of buy remainder'), findsNothing);
    const grace = 'Final fill quantity is not yet verified. Late fills may still be recorded.';
    await show(working.copyWith(
      status: OrderStatus.cancelled,
      error: grace,
      extendedProtection: () => const ExtendedProtection(
        state: ExtendedProtectionState.triggered, triggerPrice: 400, limitFloor: 398, remainingShares: 0,
      ),
    ));
    expect(find.textContaining(grace), findsOneWidget);
    expect(find.textContaining('monitoring paused'), findsNothing);
    await show(working.copyWith(status: OrderStatus.filled));
    expect(find.textContaining('The buy remainder may still fill'), findsNothing);
    await show(working.copyWith(extendedProtection: () => null));
    expect(find.textContaining('The buy remainder may still fill'), findsNothing);
    await show(working.copyWith(extendedProtection: () => const ExtendedProtection(
      state: ExtendedProtectionState.monitoring, triggerPrice: 400, limitFloor: 398, remainingShares: 2,
    )));
    expect(find.textContaining('The buy remainder may still fill'), findsNothing);
  });

  testWidgets('protectionBox_crossesStaleBoundaryWhenClockAdvances', (tester) async {
    const checkedAt = 1765000000000;
    final start = DateTime.fromMillisecondsSinceEpoch(checkedAt, isUtc: true);
    final clock = _FakeClock(start.add(const Duration(minutes: 4)));
    final container = ProviderContainer(overrides: [
      clockProvider.overrideWith(() => clock),
    ]);
    addTearDown(container.dispose);
    final guarded = order('ord-prot', status: OrderStatus.filled).copyWith(
      extendedProtection: () => const ExtendedProtection(
        state: ExtendedProtectionState.monitoring,
        triggerPrice: 400,
        limitFloor: 398,
        remainingShares: 3,
        checkedAt: checkedAt,
      ),
    );
    await tester.pumpWidget(
      UncontrolledProviderScope(
        container: container,
        child: MaterialApp(
          theme: buildLongbowTheme(Brightness.dark),
          home: Scaffold(
            body: SingleChildScrollView(child: ExtendedProtectionBox(order: guarded)),
          ),
        ),
      ),
    );
    await tester.pump();

    // Fresh at 4m: active monitoring heading, last-check age, no stale mark.
    expect(find.text('BEST-EFFORT LOCAL MONITORING'), findsOneWidget);
    expect(find.textContaining('Last checked 4m ago'), findsOneWidget);
    expect(find.textContaining('(stale)'), findsNothing);

    // Two minutes later the same left-open box must downgrade itself.
    clock.advance(const Duration(minutes: 2));
    await tester.pump();

    expect(find.text('MONITORING STATUS UNCONFIRMED'), findsOneWidget);
    expect(find.text('BEST-EFFORT LOCAL MONITORING'), findsNothing);
    expect(find.textContaining('Last checked 6m ago (stale)'), findsOneWidget);
    expect(find.textContaining('treat monitoring as unconfirmed, not protection'), findsOneWidget);
  });

  testWidgets('protectionBox_erroredMonitoringWithSharesRemainingReadsPaused', (tester) async {
    const checkedAt = 1765000000000;
    final start = DateTime.fromMillisecondsSinceEpoch(checkedAt, isUtc: true);
    final clock = _FakeClock(start.add(const Duration(minutes: 1)));
    final container = ProviderContainer(overrides: [
      clockProvider.overrideWith(() => clock),
    ]);
    addTearDown(container.dispose);
    const err = 'Managed risk denied the protective sale; protection unavailable.';
    final guarded = order('ord-prot-err', status: OrderStatus.filled).copyWith(
      error: err,
      extendedProtection: () => const ExtendedProtection(
        state: ExtendedProtectionState.monitoring,
        triggerPrice: 400,
        limitFloor: 398,
        remainingShares: 3,
        checkedAt: checkedAt,
      ),
    );
    await tester.pumpWidget(
      UncontrolledProviderScope(
        container: container,
        child: MaterialApp(
          theme: buildLongbowTheme(Brightness.dark),
          home: Scaffold(
            body: SingleChildScrollView(child: ExtendedProtectionBox(order: guarded)),
          ),
        ),
      ),
    );
    await tester.pump();

    // Fresh check, shares remaining, parent error: paused/unconfirmed,
    // never confirmed active monitoring, with the actionable error shown.
    expect(find.text('PROTECTION STATUS NEEDS ATTENTION'), findsOneWidget);
    expect(find.text('BEST-EFFORT LOCAL MONITORING'), findsNothing);
    expect(find.textContaining(err), findsOneWidget);
    expect(find.textContaining('check the position in Robinhood'), findsOneWidget);
  });

  group('pending after-hours buy approval', () {
    const ahCheck = RiskCheck(
      rule: 'market_hours_24h',
      ok: true,
      detail: 'Robinhood 24 Hour Market: overnight.',
    );
    const terms = ExtendedProtection(
      state: ExtendedProtectionState.awaitingFill,
      triggerPrice: 481.37,
      limitFloor: 476.29,
      remainingShares: 3,
    );

    Future<void> pumpCard(WidgetTester tester, OrderRecord o) async {
      final h = await startHarness(tester);
      await pumpScreen(
        tester,
        Scaffold(body: SingleChildScrollView(child: OrderCard(order: o, compact: true))),
        harness: h,
        size: const Size(360, 900),
      );
      await tester.pump(const Duration(milliseconds: 400));
      // The protection box watches the shared 1 Hz clock; pause it so no
      // real timer outlives the test (the fake-clock test above drives its
      // own clock by hand).
      h.container.read(clockProvider.notifier).pause();
      await tester.pump();
    }

    testWidgets('compactPendingAhBuy_showsProposedTermsBeforeApprove', (tester) async {
      final o = order('ord-pb', status: OrderStatus.pendingApproval, checks: const [ahCheck]).copyWith(extendedProtection: () => terms);
      await pumpCard(tester, o);

      expect(find.text('PROPOSED LOCAL PROTECTION'), findsOneWidget);
      expect(find.textContaining('Not active until a fill is confirmed'), findsOneWidget);
      expect(find.text(r'$481.37'), findsOneWidget);
      expect(find.text(r'$476.29'), findsOneWidget);
      final approve = tester.widget<FilledButton>(find.widgetWithText(FilledButton, 'Approve'));
      expect(approve.onPressed, isNotNull);
      // Terms render above the Approve button, never below it.
      final termsY = tester.getTopLeft(find.text('PROPOSED LOCAL PROTECTION')).dy;
      final approveY = tester.getTopLeft(find.widgetWithText(FilledButton, 'Approve')).dy;
      expect(termsY, lessThan(approveY));
    });

    testWidgets('compactPendingAhBuyMissingTerms_blocksApprove', (tester) async {
      final o = order('ord-pb-missing', status: OrderStatus.pendingApproval, checks: const [ahCheck]);
      await pumpCard(tester, o);

      expect(find.textContaining('Approval blocked: no proposed local protection terms.'), findsOneWidget);
      final approve = tester.widget<FilledButton>(find.widgetWithText(FilledButton, 'Approve'));
      expect(approve.onPressed, isNull);
    });

    testWidgets('compactPendingAhBuyMalformedTerms_blocksApprove', (tester) async {
      final o = order('ord-pb-bad', status: OrderStatus.pendingApproval, checks: const [ahCheck]).copyWith(
        extendedProtection: () => const ExtendedProtection(
          state: ExtendedProtectionState.awaitingFill,
          triggerPrice: double.nan,
          limitFloor: 476.29,
          remainingShares: 3,
        ),
      );
      await pumpCard(tester, o);

      expect(find.textContaining('Approval blocked: no proposed local protection terms.'), findsOneWidget);
      final approve = tester.widget<FilledButton>(find.widgetWithText(FilledButton, 'Approve'));
      expect(approve.onPressed, isNull);
    });

    testWidgets('regularPendingBuy_hasNoProtectionGate', (tester) async {
      final o = order('ord-reg', status: OrderStatus.pendingApproval);
      await pumpCard(tester, o);

      expect(find.text('PROPOSED LOCAL PROTECTION'), findsNothing);
      expect(find.textContaining('Approval blocked: no proposed'), findsNothing);
      final approve = tester.widget<FilledButton>(find.widgetWithText(FilledButton, 'Approve'));
      expect(approve.onPressed, isNotNull);
    });
  });
}
