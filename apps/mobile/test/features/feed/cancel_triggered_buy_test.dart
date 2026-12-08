import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:longbow/data/data.dart';
import 'package:longbow/features/feed/order_card.dart';
import 'package:longbow/models/models.dart';

import '../../support/pump_screen.dart';
import 'feed_test_utils.dart';

class _CancelApi extends FakeApi {
  _CancelApi(this.parent) { defaults(); }
  final OrderRecord parent;
  int sends = 0;
  String? confirmationId;
  bool responseLost = false;

  @override
  Future<CancelTriggeredBuyResult> cancelTriggeredBuy(String id, String confirmation) async {
    sends++;
    confirmationId = confirmation;
    if (responseLost) throw const ApiError(0, 'connection lost');
    return CancelTriggeredBuyResult(order: parent, outcome: 'unconfirmed');
  }
}

void main() {
  testWidgets('specificBuyRequiresConfirmationAndSendsOnce', (tester) async {
    final parent = order('buy-1', status: OrderStatus.partiallyFilled).copyWith(brokerOrderId: 'broker-id');
    final api = _CancelApi(parent);
    final harness = await StoreHarness.create(api: api);
    addTearDown(harness.dispose);
    await tester.runAsync(harness.start);
    await pumpScreen(tester, Scaffold(body: SingleChildScrollView(child: CancelTriggeredBuyForm(order: parent))), harness: harness);
    expect(find.text('NVDA'), findsOneWidget);
    expect(find.textContaining('not your protective stops'), findsOneWidget);
    expect(tester.widget<FilledButton>(find.widgetWithText(FilledButton, 'Request cancellation')).onPressed, isNull);
    expect(api.sends, 0);
    await tester.tap(find.byType(Checkbox));
    await tester.pump();
    await tester.ensureVisible(find.text('Request cancellation'));
    await tester.tap(find.text('Request cancellation'));
    await tester.pump();
    expect(api.sends, 1);
    expect(api.confirmationId, matches(RegExp(r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')));
    expect(find.textContaining('cancellation request is unconfirmed'), findsOneWidget);
    expect(find.text('Request cancellation'), findsNothing);
  });

  testWidgets('lostResponseDoesNotOfferRetry', (tester) async {
    final parent = order('buy-2', status: OrderStatus.submitted).copyWith(brokerOrderId: 'broker-id');
    final api = _CancelApi(parent)..responseLost = true;
    final harness = await StoreHarness.create(api: api);
    addTearDown(harness.dispose);
    await tester.runAsync(harness.start);
    await pumpScreen(tester, Scaffold(body: SingleChildScrollView(child: CancelTriggeredBuyForm(order: parent))), harness: harness);
    await tester.tap(find.byType(Checkbox));
    await tester.pump();
    await tester.ensureVisible(find.text('Request cancellation'));
    await tester.tap(find.text('Request cancellation'));
    await tester.pump();
    expect(api.sends, 1);
    expect(find.textContaining('may have reached Longbow'), findsOneWidget);
    expect(find.text('Request cancellation'), findsNothing);
  });
}
