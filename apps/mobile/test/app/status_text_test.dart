import 'package:flutter_test/flutter_test.dart';
import 'package:longbow/app/status/status_text.dart';
import 'package:longbow/models/models.dart';

void main() {
  test('coarseCountdown_dropsSecondsOnceAboveAMinute', () {
    expect(coarseCountdown(45 * 1000), '45s');
    expect(coarseCountdown(5 * 60 * 1000 + 7000), '5m');
    expect(coarseCountdown(3 * 3600 * 1000 + 12 * 60 * 1000 + 59000), '3h 12m');
    expect(coarseCountdown(2 * 86400 * 1000 + 2 * 3600 * 1000), '2d 2h');
    expect(coarseCountdown(-5000), '0s');
  });

  test('sessionNext_openCountsToCloseAndClosedCountsToOpen', () {
    MarketClock clock({required bool open, bool early = false}) => MarketClock(
          now: 1,
          session: open ? MarketSession.regular : MarketSession.closed,
          isOpen: open,
          tradingDay: '2026-10-26',
          nextOpen: 111,
          nextClose: 222,
          earlyClose: early,
        );

    expect(sessionNext(clock(open: true)), (verb: 'Closes in', at: 222));
    expect(sessionNext(clock(open: true, early: true)), (verb: 'Early close in', at: 222));
    expect(sessionNext(clock(open: false)), (verb: 'Regular session opens in', at: 111));
  });

  group('overnight window presentation', () {
    const openedAt = 1000000;
    const endsAt = 2000000;
    const night = StockNight(tradingDay: '2026-12-07', openedAt: openedAt, endsAt: endsAt);
    MarketClock closed() => const MarketClock(
          now: 1,
          session: MarketSession.closed,
          isOpen: false,
          tradingDay: '2026-12-07',
          nextOpen: 3000000,
          nextClose: 2000000,
          earlyClose: false,
        );

    test('activeStockNight_onlyInsideOpenedAtToEndsAt', () {
      expect(activeStockNight(null, openedAt), isNull);
      expect(activeStockNight(night, openedAt - 1), isNull, reason: 'next window not yet open');
      expect(activeStockNight(night, openedAt), night);
      expect(activeStockNight(night, endsAt - 1), night);
      expect(activeStockNight(night, endsAt), isNull, reason: 'expired locally');
      expect(
        activeStockNight(const StockNight(tradingDay: '2026-12-07', openedAt: 5, endsAt: 5), 5),
        isNull,
        reason: 'empty interval',
      );
    });

    test('sessionPresentation_overnightCountsToRegularOpen', () {
      expect(sessionPresentation(closed(), night, openedAt + 1000), (
        label: 'Overnight window',
        verb: 'Regular session opens in',
        at: 3000000,
        overnight: true,
      ));
    });

    test('sessionPresentation_fallsBackOutsideWindowOrWithoutIt', () {
      expect(sessionPresentation(closed(), night, openedAt - 1).label, 'Regular market closed');
      expect(sessionPresentation(closed(), night, endsAt).label, 'Regular market closed');
      expect(sessionPresentation(closed(), null, openedAt).label, 'Regular market closed');
      expect(sessionPresentation(closed(), null, openedAt).overnight, isFalse);
    });

    test('sessionPresentation_preservesRegularOpenSemantics', () {
      const open = MarketClock(
        now: 1,
        session: MarketSession.regular,
        isOpen: true,
        tradingDay: '2026-12-07',
        nextOpen: 3000000,
        nextClose: 2500000,
        earlyClose: false,
      );
      expect(sessionPresentation(open, night, openedAt + 1000), (
        label: 'Market open',
        verb: 'Closes in',
        at: 2500000,
        overnight: false,
      ));
    });
  });
  test('overnightWindowNote_isHonestScheduledWindowCopy', () {
    expect(
      overnightWindowNote,
      'Eligibility and routing are not guaranteed. '
      'Existing stock stops and fractional orders remain regular-hours only; local overnight protection, where available, is best effort.',
    );
  });

  test('haltWords_coverEveryReasonWithADistinctSentence', () {
    expect(haltWords.keys.toSet(), HaltReason.values.toSet());
    expect(haltWords.values.toSet(), hasLength(HaltReason.values.length));
  });

  test('brokerNeedsConnect_onlyForStatesWhereSignInHelps', () {
    expect(BrokerState.values.where(brokerNeedsConnect), [BrokerState.disconnected, BrokerState.needsAuth, BrokerState.error]);
  });
}
