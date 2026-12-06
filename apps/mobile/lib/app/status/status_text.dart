import 'package:longbow/models/models.dart';

/// Plain wording for each halt reason (port of HaltBanner.svelte).
const Map<HaltReason, String> haltWords = {
  HaltReason.killSwitch: 'Kill switch is engaged. No orders will be placed.',
  HaltReason.modeOff: 'Mode is Off. The agent only researches.',
  HaltReason.dailyLoss: 'Daily loss limit reached. New entries are paused until the next session.',
  HaltReason.drawdown: 'Monthly drawdown limit reached. New entries stay halted until you re-arm.',
  HaltReason.brokerDisconnected: 'Robinhood is not connected. Nothing can trade.',
};

/// Countdown for pills: drops seconds above one minute so the header does not
/// reflow every tick. Falls back to seconds under a minute.
String coarseCountdown(int ms) {
  final total = ms <= 0 ? 0 : ms ~/ 1000;
  final d = total ~/ 86400;
  final h = (total % 86400) ~/ 3600;
  final m = (total % 3600) ~/ 60;
  if (d > 0) return '${d}d ${h}h';
  if (h > 0) return '${h}h ${m}m';
  if (m > 0) return '${m}m';
  return '${total}s';
}

String sessionLabel(MarketSession session) => switch (session) {
      MarketSession.regular => 'Market open',
      MarketSession.pre => 'Pre-market',
      MarketSession.post => 'After hours',
      // Not "market closed": other sessions may exist outside regular hours.
      MarketSession.closed => 'Regular market closed',
    };

/// "Closes in" while open (or "Early close in"), otherwise the regular
/// session open, with
/// the epoch-ms instant it counts down to.
({String verb, int at}) sessionNext(MarketClock market) => market.isOpen
    ? (verb: market.earlyClose ? 'Early close in' : 'Closes in', at: market.nextClose)
    : (verb: 'Regular session opens in', at: market.nextOpen);

/// What the overnight label must never imply: a scheduled window is not routing proof.
const String overnightWindowNote =
    'Eligibility and routing are not guaranteed. Existing stock stops and fractional orders remain regular-hours only; local overnight protection, where available, is best effort.';

/// The overnight window currently in effect, judged by the client clock.
/// A snapshot may carry the next window before it opens, and stale copies
/// expire locally at [StockNight.endsAt].
StockNight? activeStockNight(StockNight? stockNight, int nowMs) {
  if (stockNight == null) return null;
  if (stockNight.endsAt <= stockNight.openedAt) return null;
  return nowMs >= stockNight.openedAt && nowMs < stockNight.endsAt ? stockNight : null;
}

/// Label and countdown for the market clock. Regular-session semantics win:
/// [MarketClock.isOpen] still means the regular session, and the overnight
/// window only renames the closed state while its interval is live.
({String label, String verb, int at, bool overnight}) sessionPresentation(
  MarketClock market,
  StockNight? stockNight,
  int nowMs,
) {
  if (market.isOpen) {
    return (
      label: 'Market open',
      verb: market.earlyClose ? 'Early close in' : 'Closes in',
      at: market.nextClose,
      overnight: false,
    );
  }
  final overnight = activeStockNight(stockNight, nowMs) != null;
  return (
    label: overnight ? 'Overnight window' : sessionLabel(market.session),
    verb: 'Regular session opens in',
    at: market.nextOpen,
    overnight: overnight,
  );
}

String agentLabel(AgentState state) => switch (state) {
      AgentState.idle => 'Agent idle',
      AgentState.running => 'Agent working',
      AgentState.error => 'Agent error',
      AgentState.needsLogin => 'Agent needs login',
    };

String brokerLabel(BrokerState state) => switch (state) {
      BrokerState.connected => 'Connected',
      BrokerState.disconnected => 'Not connected',
      BrokerState.needsAuth => 'Sign-in needed',
      BrokerState.connecting => 'Connecting',
      BrokerState.error => 'Error',
    };

bool brokerNeedsConnect(BrokerState state) =>
    state == BrokerState.disconnected || state == BrokerState.needsAuth || state == BrokerState.error;

String modeLabel(TradingMode mode) => switch (mode) {
      TradingMode.off => 'Off',
      TradingMode.approve => 'Approve',
      TradingMode.auto => 'Auto',
    };
