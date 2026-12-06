import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:longbow/core/core.dart';
import 'package:longbow/data/data.dart' hide ToastTone;
import 'status_text.dart';

/// Market session with the countdown to the regular-session open or close.
/// While the scheduled overnight window is live (client clock inside its
/// interval) the label says so instead of presenting the regular session's
/// closure as the whole market being closed.
class SessionChip extends ConsumerWidget {
  const SessionChip({super.key, this.detailed = false});

  final bool detailed;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final market = ref.watch(harnessProvider.select((s) => s.feed.status?.market));
    if (market == null) return const SkeletonBlock(width: 120, height: 24);
    final stockNight = ref.watch(harnessProvider.select((s) => s.feed.status?.stockNight));
    final nowMs = ref.watch(clockProvider).millisecondsSinceEpoch;
    final presented = sessionPresentation(market, stockNight, nowMs);
    // Neutral tone overnight: a scheduled window is not a live regular session.
    final tone = market.isOpen ? StatusTone.live : StatusTone.neutral;

    if (!detailed) {
      return StatusChip(
        '${presented.label} \u00b7 ${presented.verb.toLowerCase()} ${coarseCountdown(presented.at - nowMs)}',
        tone: tone,
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Align(alignment: Alignment.centerLeft, child: StatusChip(presented.label, tone: tone)),
        const SizedBox(height: 6),
        Text.rich(
          TextSpan(
            style: LbText.muted(context),
            children: [
              TextSpan(text: '${presented.verb} '),
              TextSpan(text: countdown(presented.at - nowMs), style: LbText.number(context, size: 13)),
              const TextSpan(text: ' \u00b7 '),
              TextSpan(text: etClock(nowMs), style: LbText.number(context, size: 13, color: context.lb.mutedForeground)),
            ],
          ),
        ),
        if (presented.overnight) ...[
          const SizedBox(height: 6),
          Text(overnightWindowNote, style: LbText.muted(context)),
        ],
      ],
    );
  }
}
