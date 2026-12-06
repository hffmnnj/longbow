import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:longbow/data/data.dart';
import 'package:longbow/features/feed/order_card.dart';
import 'package:longbow/models/models.dart';

import '../../support/pump_screen.dart';
import 'feed_test_utils.dart';

const _ahCheck = RiskCheck(
  rule: 'market_hours_24h',
  ok: true,
  detail: 'Robinhood 24 Hour Market: overnight.',
);

const _uncertain = '24 Hour Market submission is uncertain. Verify in Robinhood; do not retry.';
const _uuid = '10000000-0000-4000-8000-000000000001';

/// Captures reconcile calls; every other endpoint uses FakeApi defaults
/// plus the scripted orders handler.
class _CapturingApi extends FakeApi {
  _CapturingApi() {
    defaults();
  }

  int reconcileCalls = 0;
  String? lastId;
  String? lastBroker;
  Object? errorToThrow;
  OrderRecord Function(String id, String broker)? onReconcile;

  @override
  Future<OrderRecord?> reconcileEquity(String id, String brokerOrderId) async {
    reconcileCalls++;
    lastId = id;
    lastBroker = brokerOrderId;
    final e = errorToThrow;
    if (e != null) throw e;
    return onReconcile?.call(id, brokerOrderId);
  }
}

void main() {
  group('reconcile equity', () {
    late _CapturingApi api;
    late StoreHarness h;
    late OrderRecord initial;

    setUp(() async {
      api = _CapturingApi();
      initial = order(
        'ord-ah-1',
        status: OrderStatus.triggering,
        checks: const [_ahCheck],
        error: _uncertain,
      );
      api.on('orders', () async => [initial]);
      h = await StoreHarness.create(api: api);
      await h.start();
    });

    Future<void> pumpCard(WidgetTester tester) async {
      await pumpScreen(
        tester,
        Scaffold(
          body: Consumer(
            builder: (context, ref, _) {
              final orders = ref.watch(harnessProvider.select((s) => s.feed.orders));
              final o = orders.isEmpty ? initial : orders.first;
              return SingleChildScrollView(child: OrderCard(order: o));
            },
          ),
        ),
        harness: h,
        size: const Size(360, 1000),
      );
      await tester.pump(const Duration(milliseconds: 400));
    }

    Future<void> settleSheet(WidgetTester tester) async {
      for (var i = 0; i < 12; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }
    }

    Future<void> tapVisible(WidgetTester tester, Finder finder) async {
      await tester.ensureVisible(finder);
      await tester.pump(const Duration(milliseconds: 300));
      await tester.tap(finder);
    }

    Future<void> openSheet(WidgetTester tester) async {
      await pumpCard(tester);
      expect(find.text('Submission unconfirmed'), findsWidgets);
      await tapVisible(tester, find.text('Reconcile with Robinhood order ID'));
      await tester.pump(const Duration(milliseconds: 500));
      // Exact local ticket is shown for comparison before attesting.
      expect(find.text('Symbol'), findsOneWidget);
      expect(find.text('NVDA'), findsWidgets);
      expect(find.text('Side'), findsOneWidget);
      expect(find.text('Quantity'), findsOneWidget);
      expect(find.text('Limit'), findsOneWidget);
      expect(find.text('Created'), findsOneWidget);
      expect(find.textContaining('No new broker order is sent'), findsOneWidget);
    }

    testWidgets('cancel_makesNoRequest', (tester) async {
      await openSheet(tester);
      await tapVisible(tester, find.text('Cancel'));
      await settleSheet(tester);
      expect(api.reconcileCalls, 0);
      expect(find.text('Reconcile order'), findsNothing);
    });

    testWidgets('cancelThenReopen_startsEmptyAndUnchecked', (tester) async {
      await openSheet(tester);
      await tester.enterText(find.byType(EditableText).first, _uuid);
      await tester.pump();
      await tapVisible(tester, find.byType(Checkbox));
      await tester.pump();
      // Precondition: this opening would submit if it were reopened as-is.
      final armed = tester.widget<FilledButton>(find.widgetWithText(FilledButton, 'Reconcile order'));
      expect(armed.onPressed, isNotNull);

      await tapVisible(tester, find.text('Cancel'));
      await settleSheet(tester);
      expect(find.text('Reconcile order'), findsNothing);

      await tapVisible(tester, find.text('Reconcile with Robinhood order ID'));
      await tester.pump(const Duration(milliseconds: 500));
      expect(find.text('Cancel'), findsOneWidget);
      final field = tester.widget<TextField>(find.byType(TextField).first);
      expect(field.controller!.text, isEmpty);
      expect(tester.widget<Checkbox>(find.byType(Checkbox)).value, isFalse);
      final submit = tester.widget<FilledButton>(find.widgetWithText(FilledButton, 'Reconcile order'));
      expect(submit.onPressed, isNull);
      expect(api.reconcileCalls, 0);
    });

    testWidgets('failedAttemptCancelAndReopen_startsFreshWithoutError', (tester) async {
      api.errorToThrow = const ApiError(409, 'proof failed');
      await openSheet(tester);
      await tester.enterText(find.byType(EditableText).first, _uuid);
      await tester.pump();
      await tapVisible(tester, find.byType(Checkbox));
      await tester.pump();
      await tapVisible(tester, find.widgetWithText(FilledButton, 'Reconcile order'));
      await tester.pump(const Duration(milliseconds: 500));
      await tester.pump();
      expect(api.reconcileCalls, 1);
      expect(find.textContaining('remains unconfirmed and quarantined'), findsOneWidget);

      await tapVisible(tester, find.text('Cancel'));
      await settleSheet(tester);
      await tapVisible(tester, find.text('Reconcile with Robinhood order ID'));
      await tester.pump(const Duration(milliseconds: 500));

      final field = tester.widget<TextField>(find.byType(TextField).first);
      expect(field.controller!.text, isEmpty);
      expect(tester.widget<Checkbox>(find.byType(Checkbox)).value, isFalse);
      expect(find.textContaining('remains unconfirmed and quarantined'), findsNothing);
      final submit = tester.widget<FilledButton>(find.widgetWithText(FilledButton, 'Reconcile order'));
      expect(submit.onPressed, isNull);
      expect(api.reconcileCalls, 1);
    });

    testWidgets('switchingOrder_clearsEnteredIdAndConfirmation', (tester) async {
      Future<void> pumpForm(OrderRecord o) async {
        await pumpScreen(
          tester,
          Scaffold(body: SingleChildScrollView(child: ReconcileEquityForm(order: o))),
          harness: h,
          size: const Size(360, 1000),
        );
        await tester.pump(const Duration(milliseconds: 300));
      }

      await pumpForm(initial);
      await tester.enterText(find.byType(EditableText).first, _uuid);
      await tester.pump();
      await tapVisible(tester, find.byType(Checkbox));
      await tester.pump();
      final armed = tester.widget<FilledButton>(find.widgetWithText(FilledButton, 'Reconcile order'));
      expect(armed.onPressed, isNotNull);

      final other = order(
        'ord-ah-2',
        status: OrderStatus.triggering,
        checks: const [_ahCheck],
        error: _uncertain,
      );
      await pumpForm(other);

      final field = tester.widget<TextField>(find.byType(TextField).first);
      expect(field.controller!.text, isEmpty);
      expect(tester.widget<Checkbox>(find.byType(Checkbox)).value, isFalse);
      final submit = tester.widget<FilledButton>(find.widgetWithText(FilledButton, 'Reconcile order'));
      expect(submit.onPressed, isNull);
      expect(api.reconcileCalls, 0);
    });

    testWidgets('invalidId_makesNoRequest', (tester) async {
      await openSheet(tester);
      await tester.enterText(find.byType(EditableText).first, 'not-a-uuid');
      await tester.pump();
      await tapVisible(tester, find.byType(Checkbox));
      await tester.pump();
      expect(find.textContaining('Enter the exact order ID (UUID format)'), findsOneWidget);
      final submit = tester.widget<FilledButton>(find.widgetWithText(FilledButton, 'Reconcile order'));
      expect(submit.onPressed, isNull);
      expect(api.reconcileCalls, 0);
    });

    testWidgets('explicitPayload_200RefreshesOrder', (tester) async {
      api.onReconcile = (id, broker) => order(
        id,
        status: OrderStatus.submitted,
        checks: const [_ahCheck],
      ).copyWith(brokerOrderId: broker);
      await openSheet(tester);
      await tester.enterText(find.byType(EditableText).first, '  $_uuid  ');
      await tester.pump();
      await tapVisible(tester, find.byType(Checkbox));
      await tester.pump();
      await tapVisible(tester, find.widgetWithText(FilledButton, 'Reconcile order'));
      await settleSheet(tester);

      expect(api.reconcileCalls, 1);
      expect(api.lastId, 'ord-ah-1');
      expect(api.lastBroker, _uuid);
      expect(h.state.feed.orders.single.status, OrderStatus.submitted);
      expect(h.state.feed.orders.single.brokerOrderId, _uuid);
      expect(find.text('Reconcile order'), findsNothing);
      expect(find.text('Submitted'), findsWidgets);
      expect(find.text('Submission unconfirmed'), findsNothing);
    });

    testWidgets('proofFailed409_remainsUnconfirmed', (tester) async {
      api.errorToThrow = const ApiError(409, 'proof failed');
      await openSheet(tester);
      await tester.enterText(find.byType(EditableText).first, _uuid);
      await tester.pump();
      await tapVisible(tester, find.byType(Checkbox));
      await tester.pump();
      await tapVisible(tester, find.widgetWithText(FilledButton, 'Reconcile order'));
      await tester.pump(const Duration(milliseconds: 500));
      await tester.pump();

      expect(api.reconcileCalls, 1);
      expect(find.textContaining('remains unconfirmed and quarantined'), findsOneWidget);
      expect(h.state.feed.orders.single.status, OrderStatus.triggering);
      expect(h.state.feed.orders.single.error, contains('uncertain'));
      await tapVisible(tester, find.text('Cancel'));
      await settleSheet(tester);
      expect(find.text('Submission unconfirmed'), findsWidgets);
    });
  });
}
