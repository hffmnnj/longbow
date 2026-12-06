import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:longbow/features/feed/order_card.dart';
import 'package:longbow/models/models.dart';

import '../../support/pump_screen.dart';
import 'feed_test_utils.dart';

const _ahCheck = RiskCheck(
  rule: 'market_hours_24h',
  ok: true,
  detail:
      'Robinhood 24 Hour Market: overnight, trading day 2026-12-07. Reducing sale only.',
);

const _uncertainError =
    '24 Hour Market submission is uncertain. Verify in Robinhood; do not retry.';

Future<void> _pumpOrder(WidgetTester tester, OrderRecord o) async {
  final h = await startHarness(tester);
  await pumpScreen(
    tester,
    Scaffold(body: SingleChildScrollView(child: OrderCard(order: o))),
    harness: h,
    size: const Size(360, 900),
  );
  await tester.pump(const Duration(milliseconds: 400));
}

void main() {
  group('after-hours order card', () {
    testWidgets(
      'unconfirmedBuy_showsSubmissionUnconfirmedBuyWarningAndNoRetry',
      (tester) async {
        await _pumpOrder(
          tester,
          order(
            'ord-ah-buy',
            status: OrderStatus.triggering,
            checks: const [_ahCheck],
            error: _uncertainError,
          ),
        );

        // Chip plus box heading; the recorded error shows once, inside the box.
        expect(find.text('Submission unconfirmed'), findsWidgets);
        expect(find.textContaining('may have filled'), findsOneWidget);
        expect(
          find.textContaining('cannot protect an unverified fill'),
          findsOneWidget,
        );
        expect(find.textContaining(_uncertainError), findsOneWidget);
        expect(find.text('Stop firing'), findsNothing);
        expect(find.text('Sending in progress'), findsNothing);
        // No retry (or approval) action is offered for an unconfirmed send.
        expect(find.text('Retry'), findsNothing);
        expect(find.text('Approve'), findsNothing);
      },
    );

    testWidgets(
      'sendingAfterHours_showsSendingInProgressNotStopFiring',
      (tester) async {
        await _pumpOrder(
          tester,
          order(
            'ord-ah-sending',
            status: OrderStatus.triggering,
            checks: const [_ahCheck],
          ),
        );

        expect(find.text('Sending in progress'), findsOneWidget);
        expect(find.text('Stop firing'), findsNothing);
        expect(find.text('Submission unconfirmed'), findsNothing);
      },
    );

    testWidgets(
      'regularTriggering_stillStopFiringWithoutUncertaintyBox',
      (tester) async {
        await _pumpOrder(
          tester,
          order('ord-reg-triggering', status: OrderStatus.triggering),
        );

        expect(find.text('Stop firing'), findsOneWidget);
        expect(find.text('Submission unconfirmed'), findsNothing);
        expect(find.text('Sending in progress'), findsNothing);
      },
    );
  });
}
