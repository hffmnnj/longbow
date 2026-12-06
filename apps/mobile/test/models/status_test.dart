import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:longbow/models/models.dart';

void main() {
  test('status_parsesLiveStatus', () {
    final json =
        jsonDecode(File('test/fixtures/status.json').readAsStringSync())
            as Map<String, dynamic>;
    final status = StatusResponse.fromJson(json);

    expect(status.agent.state, AgentState.idle);
    expect(status.agent.model, contains('gpt'));
    expect(status.broker.state, BrokerState.connected);
    expect(status.market.session, MarketSession.closed);
    expect(status.settings.mode, TradingMode.auto);
    expect(status.halts, isEmpty);
    expect(status.liveTrading, isTrue);
    expect(status.models.main, contains('gpt-6.2-sol'));
    expect(status.dayPnl, closeTo(-2.62, 1e-4));
    expect(status.account, isNotNull);
  });

  Map<String, dynamic> fixtureJson() =>
      jsonDecode(File('test/fixtures/status.json').readAsStringSync()) as Map<String, dynamic>;

  test('status_stockNightAbsentOnOlderServers', () {
    final status = StatusResponse.fromJson(fixtureJson());
    expect(status.stockNight, isNull);
  });

  test('status_stockNightParsesScheduledWindow', () {
    final json = fixtureJson()
      ..['stockNight'] = {'tradingDay': '2026-12-07', 'openedAt': 10, 'endsAt': 20};
    final status = StatusResponse.fromJson(json);
    expect(status.stockNight?.tradingDay, '2026-12-07');
    expect(status.stockNight?.openedAt, 10);
    expect(status.stockNight?.endsAt, 20);
  });

  test('status_stockNightIgnoresUnknownFieldsAndNull', () {
    final withExtra = fixtureJson()
      ..['stockNight'] = {
        'tradingDay': '2026-12-07',
        'openedAt': 10,
        'endsAt': 20,
        'somethingElse': true,
      };
    final parsed = StatusResponse.fromJson(withExtra);
    expect(parsed.stockNight?.tradingDay, '2026-12-07');
    expect(parsed.stockNight?.endsAt, 20);

    final explicitNull = fixtureJson()..['stockNight'] = null;
    expect(StatusResponse.fromJson(explicitNull).stockNight, isNull);
  });

  test('status_copyWithStockNightSetsAndClears', () {
    const night = StockNight(tradingDay: '2026-12-07', openedAt: 10, endsAt: 20);
    final base = StatusResponse.fromJson(fixtureJson());
    final set = base.copyWith(stockNight: () => night);
    expect(set.stockNight, night);
    final cleared = set.copyWith(stockNight: () => null);
    expect(cleared.stockNight, isNull);
    expect(base.copyWith().stockNight, isNull, reason: 'omitted copyWith keeps the old value');
  });

  test('status_copyWithReplacesHalts', () {
    final json =
        jsonDecode(File('test/fixtures/status.json').readAsStringSync())
            as Map<String, dynamic>;
    final status = StatusResponse.fromJson(json);

    final halted = status.copyWith(halts: [HaltReason.killSwitch]);

    expect(halted.halts, [HaltReason.killSwitch]);
    expect(halted.liveTrading, status.liveTrading);
    expect(halted.models.main, status.models.main);
  });
}
