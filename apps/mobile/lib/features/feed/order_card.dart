import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:longbow/app/nav.dart';
import 'package:longbow/core/charts/charts.dart';
import 'package:longbow/core/core.dart';
import 'package:longbow/data/data.dart';
import 'package:longbow/domain/orders.dart';
import 'package:longbow/features/shared/shared.dart';
import 'package:longbow/models/models.dart';
import 'package:uuid/uuid.dart';

import 'risk_checks.dart';

/// Tone of the status chip for an order status.
StatusTone orderStatusTone(OrderStatus status) => switch (status) {
      OrderStatus.pendingApproval => StatusTone.warn,
      OrderStatus.filled => StatusTone.gain,
      OrderStatus.rejectedRisk || OrderStatus.rejectedUser || OrderStatus.failed || OrderStatus.expired => StatusTone.loss,
      OrderStatus.submitted || OrderStatus.partiallyFilled || OrderStatus.triggering || OrderStatus.held => StatusTone.live,
      OrderStatus.cancelled => StatusTone.neutral,
    };

/// Tone for a specific order: an unconfirmed after-hours submission warns,
/// every other status keeps its status-only tone.
StatusTone orderStatusToneFor(OrderRecord order) =>
    orderUncertaintyNote(order) != null
        ? StatusTone.warn
        : orderStatusTone(order.status);

/// Visible, actionable uncertainty for an unconfirmed after-hours order:
/// what may have happened, the recorded error, and the no-retry instruction.
/// Renders nothing for regular stops, options, or confirmed orders. This
/// box never carries a retry action.
class OrderUncertaintyBox extends ConsumerWidget {
  const OrderUncertaintyBox({super.key, required this.order});

  final OrderRecord order;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final note = orderUncertaintyNote(order);
    if (note == null) return const SizedBox.shrink();
    final c = context.lb;
    final busy = ref.watch(harnessProvider.select((s) => s.busy['reconcile:${order.id}'] ?? false));
    return DecoratedBox(
      decoration: BoxDecoration(
        color: c.warnBg,
        border: Border.all(color: c.warn.withValues(alpha: 0.4)),
        borderRadius: BorderRadius.circular(LbRadius.md),
      ),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              'Submission unconfirmed',
              style: Theme.of(context).textTheme.bodySmall!.copyWith(
                color: c.warn,
                fontSize: 13,
                fontWeight: FontWeight.w600,
              ),
            ),
            const SizedBox(height: 4),
            Text(
              note,
              style: Theme.of(
                context,
              ).textTheme.bodySmall!.copyWith(fontSize: 12.5, height: 1.45),
            ),
            if (order.error != null && order.error!.isNotEmpty) ...[
              const SizedBox(height: 4),
              Text(
                order.error!,
                style: Theme.of(
                  context,
                ).textTheme.bodySmall!.copyWith(color: c.loss, fontSize: 12.5),
              ),
            ],
            const SizedBox(height: 8),
            Align(
              alignment: Alignment.centerLeft,
              child: OutlinedButton(
                style: OutlinedButton.styleFrom(minimumSize: const Size(0, kMinTarget)),
                onPressed: busy
                    ? null
                    : () => showLbSheet<void>(
                        context,
                        (_) => ReconcileEquityForm(order: order),
                        title: 'Reconcile unconfirmed order',
                      ),
                child: const Text('Reconcile with Robinhood order ID'),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Best-effort local extended-hours protection for one order: state,
/// trigger, limit floor, confirmed remaining shares, and the age of the
/// last local check. Renders nothing when the payload is absent or
/// malformed. Monitoring text never claims a guaranteed or broker-native
/// stop.
class ExtendedProtectionBox extends ConsumerWidget {
  const ExtendedProtectionBox({super.key, required this.order});

  final OrderRecord order;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final protection = extendedProtectionOf(order);
    if (protection == null) return const SizedBox.shrink();
    // Reactive clock: a screen left open crosses the stale boundary on its
    // own instead of forever repeating the age at first paint.
    final nowMs = ref.watch(clockProvider).millisecondsSinceEpoch;
    final c = context.lb;
    final i = order.intent;
    return DecoratedBox(
      decoration: BoxDecoration(
        color: Color.alphaBlend(c.primary.withValues(alpha: 0.08), c.card),
        border: Border.all(color: c.primary.withValues(alpha: 0.3)),
        borderRadius: BorderRadius.circular(LbRadius.md),
      ),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            SectionLabel(extendedProtectionDisplayLabel(protection, nowMs: nowMs, pendingApproval: order.status == OrderStatus.pendingApproval, parentError: order.error)),
            const SizedBox(height: 4),
            Text(
              extendedProtectionDisplayGuidance(protection, nowMs: nowMs, pendingApproval: order.status == OrderStatus.pendingApproval, parentError: order.error),
              style: LbText.muted(context, size: 12.5),
            ),
            if (hasTriggeredWorkingBuy(order)) ...[
              const SizedBox(height: 8),
              Text(
                'The buy remainder may still fill while protection is triggered. Additional shares may be unprotected until the buy is confirmed stopped and fills reconciled.',
                style: Theme.of(context).textTheme.bodySmall?.copyWith(color: c.foreground),
              ),
            ],
            const SizedBox(height: 8),
            KeyValueList(
              rows: [
                KeyValueRow('Trigger', value: usd(protection.triggerPrice)),
                KeyValueRow('Limit floor', value: usd(protection.limitFloor)),
                KeyValueRow(
                  'Confirmed remaining',
                  value:
                      '${qtyFor(i.symbol, protection.remainingShares)} ${qtyUnit(i.symbol)}',
                ),
                KeyValueRow(
                  'Last check',
                  value: extendedProtectionCheckedLabel(protection, nowMs: nowMs),
                  mono: false,
                ),
              ],
            ),
            if (hasTriggeredWorkingBuy(order) && order.brokerOrderId != null) ...[
              const SizedBox(height: 8),
              Align(
                alignment: Alignment.centerLeft,
                child: OutlinedButton(
                  onPressed: () => showLbSheet<void>(context, (_) => CancelTriggeredBuyForm(order: order), title: 'Cancel buy remainder?'),
                  child: const Text('Review cancellation of buy remainder'),
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

/// One explicit confirmation authorizes at most one cancellation request.
class CancelTriggeredBuyForm extends ConsumerStatefulWidget {
  const CancelTriggeredBuyForm({super.key, required this.order});
  final OrderRecord order;

  @override
  ConsumerState<CancelTriggeredBuyForm> createState() => _CancelTriggeredBuyFormState();
}

class _CancelTriggeredBuyFormState extends ConsumerState<CancelTriggeredBuyForm> {
  bool _confirmed = false;
  bool _submitting = false;
  bool _attempted = false;
  String? _message;

  @override
  void didUpdateWidget(CancelTriggeredBuyForm oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.order.id != widget.order.id && !_submitting) {
      _confirmed = false;
      _attempted = false;
      _message = null;
    }
  }

  Future<void> _submit() async {
    if (!_confirmed || _submitting || _attempted) return;
    final id = widget.order.id;
    setState(() { _submitting = true; _attempted = true; });
    try {
      final result = await ref.read(harnessProvider.notifier).cancelTriggeredBuy(id, const Uuid().v4());
      if (!mounted || widget.order.id != id) return;
      setState(() => _message = result.outcome == 'unconfirmed'
          ? 'The cancellation request is unconfirmed. Check the order in Robinhood; do not retry.'
          : 'A cancellation request was recorded. The buy is not confirmed canceled; it can still fill until Robinhood confirms otherwise.');
    } catch (_) {
      if (!mounted || widget.order.id != id) return;
      setState(() => _message = 'The request may have reached Longbow. Check the order in Robinhood before taking further action; do not retry blindly.');
    } finally {
      if (mounted) setState(() => _submitting = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final order = widget.order;
    final i = order.intent;
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, mainAxisSize: MainAxisSize.min, children: [
      const Text('This requests cancellation of the unfilled remainder only, not your protective stops. The buy may still fill and the request does not confirm cancellation. Longbow will reconcile reported fills.'),
      const SizedBox(height: 12),
      KeyValueList(rows: [
        KeyValueRow('Symbol', value: i.symbol, mono: false),
        const KeyValueRow('Side', value: 'Buy', mono: false),
        KeyValueRow('Original quantity', value: '${qtyFor(i.symbol, i.quantity)} ${qtyUnit(i.symbol)}'),
        if (order.filledQuantity != null)
          KeyValueRow('Confirmed filled', value: '${qtyFor(i.symbol, order.filledQuantity!)} ${qtyUnit(i.symbol)}'),
        KeyValueRow('Limit', value: usd(i.limitPrice)),
        KeyValueRow('Created', value: etStamp(order.createdAt), mono: false),
      ]),
      if (!_attempted) ...[
        const SizedBox(height: 12),
        Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Checkbox(value: _confirmed, onChanged: _submitting ? null : (value) => setState(() => _confirmed = value ?? false)),
          const Expanded(child: Text('I confirm cancellation of the unfilled remainder of this exact buy order.')),
        ]),
      ],
      if (_message != null) ...[const SizedBox(height: 12), Text(_message!)],
      const SizedBox(height: 12),
      if (!_attempted) FilledButton(onPressed: _confirmed && !_submitting ? _submit : null, child: const Text('Request cancellation')),
      TextButton(onPressed: _submitting ? null : () => Navigator.of(context).pop(), child: Text(_attempted ? 'Close' : 'Keep buy')),
    ]);
  }
}

/// One order with its plan, risk checks, outcome and, while it waits for a
/// human, Approve and Reject (port of OrderCard.svelte).
class OrderCard extends ConsumerStatefulWidget {
  const OrderCard({super.key, required this.order, this.showChart = true, this.compact = false});

  final OrderRecord order;

  /// A short card for the approvals strip: two lines of thesis, no chart, and
  /// a Details button that opens the full order sheet. Keeps Approve and
  /// Reject on screen without scrolling.
  final bool compact;

  /// Draws the three-month price path with limit and invalidation lines on
  /// orders that are waiting for approval.
  final bool showChart;

  @override
  ConsumerState<OrderCard> createState() => _OrderCardState();
}

enum _Acting { approve, reject }

class _OrderCardState extends ConsumerState<OrderCard> {
  bool _more = false;
  _Acting? _acting;

  Future<void> _approve() async {
    final store = ref.read(harnessProvider.notifier);
    setState(() => _acting = _Acting.approve);
    Haptics.success();
    await store.approve(widget.order.id);
  }

  Future<void> _reject() async {
    final store = ref.read(harnessProvider.notifier);
    final i = widget.order.intent;
    final t = i.longOption;
    final label = t != null && isValidOptionIntent(i)
        ? '${optionSideLabel(t)} ${t.contracts} ${i.symbol}'
        : t != null
            ? 'option order'
            : '${i.side.name} ${i.symbol}';
    final reason = await showLbSheet<String>(
      context,
      (_) => RejectReasonForm(label: label),
      title: 'Reject order',
    );
    if (reason == null || !mounted) return;
    setState(() => _acting = _Acting.reject);
    Haptics.error();
    await store.reject(widget.order.id, reason);
  }

  @override
  Widget build(BuildContext context) {
    final order = widget.order;
    final i = order.intent;
    final c = context.lb;
    final ev = expectedValuePct(i);
    final pending = order.status == OrderStatus.pendingApproval;
    final isOwner = order.ownerMessageId != null;
    final ownerPending = isOwner && pending;
    final quoteLabel = fractionalQuoteLabel(i);
    final isOption = isOptionIntent(i);
    final ticket = i.longOption;
    final validOption = isValidOptionIntent(i);
    final problem = isOption ? optionProblem(i) : null;
    final uncertainty = orderUncertaintyNote(order);
    final missingProtectionTerms =
        isPendingAfterHoursBuy(order) && extendedProtectionOf(order) == null;
    final approveBlocked = problem != null || missingProtectionTerms;
    final busy = ref.watch(harnessProvider.select((s) => s.busy['order:${order.id}'] ?? false));
    final killSwitch = ref.watch(harnessProvider.select((s) => s.feed.status?.settings.killSwitch ?? false));
    final compact = widget.compact;
    final long = !compact && i.thesis.length > 110;
    final semanticsLabel = isOption && ticket != null && validOption
        ? '${optionSideLabel(ticket)} ${ticket.contracts} ${i.symbol} ${usd(optionStrike(ticket))} ${ticket.contractType.name}, ${orderStatusLabel(order)}'
        : isOption
            ? 'Option details need review, ${orderStatusLabel(order)}'
            : '${i.side.name} ${i.symbol}, ${orderStatusLabel(order)}';

    return Semantics(
      container: true,
      label: semanticsLabel,
      child: LbCard(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              crossAxisAlignment: CrossAxisAlignment.center,
              children: [
                Expanded(
                  child: Wrap(
                    spacing: 10,
                    runSpacing: 0,
                    crossAxisAlignment: WrapCrossAlignment.center,
                    children: [
                      SideBadge(i.side.name),
                      if (isOption && validOption && ticket != null)
                        StatusChip(optionBadgeLabel(ticket), tone: StatusTone.live, showIcon: false)
                      else if (isOption)
                        StatusChip(ticket != null ? optionBadgeLabel(ticket) : 'Option', tone: StatusTone.warn, showIcon: false),
                      TickerLink(i.symbol, style: LbText.number(context, size: 15, weight: FontWeight.w600)),
                      if (isOwner) const StatusChip('Owner order', tone: StatusTone.live, showIcon: false),
                      if (isOption && ticket != null && validOption)
                        Text(
                          '${ticket.contracts} ${ticket.contracts == 1 ? 'contract' : 'contracts'} · ${usd(optionStrike(ticket))} ${optionTypeLabel(ticket).toLowerCase()} · Exp ${isoShort(ticket.expiration)}',
                          style: LbText.number(context, size: 13, weight: FontWeight.w400, color: c.mutedForeground),
                        )
                      else if (!isOption)
                        Text(
                          quoteLabel == null
                              ? '${qtyFor(i.symbol, i.quantity)} @ ${usd(i.limitPrice)}'
                              : '${qtyFor(i.symbol, i.quantity)} ${qtyUnit(i.symbol)} · $quoteLabel ${usd(i.limitPrice)}',
                          style: LbText.number(context, size: 13, weight: FontWeight.w400, color: c.mutedForeground),
                        ),
                      if (!isOption && i.orderType == OrderType.stopLimit && i.stopPrice != null && i.stopPrice! > 0)
                        Text('stop ${usd(i.stopPrice!)}', style: LbText.number(context, size: 12, weight: FontWeight.w400, color: c.mutedForeground)),
                    ],
                  ),
                ),
                const SizedBox(width: 8),
                Money(notional(i), size: 14, weight: FontWeight.w600),
              ],
            ),
            Wrap(
              spacing: 8,
              runSpacing: 4,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                StatusChip(orderStatusLabel(order), tone: orderStatusToneFor(order)),
                Text(etStamp(order.createdAt), style: LbText.number(context, size: 11.5, weight: FontWeight.w400, color: c.mutedForeground)),
                if (compact)
                  TextButton(
                    onPressed: () => AppNav.order(context, order.id),
                    child: const Text('Details'),
                  ),
              ],
            ),
            if (uncertainty != null) ...[
              const SizedBox(height: 10),
              OrderUncertaintyBox(order: order),
            ],
            if ((!compact || isPendingAfterHoursBuy(order)) &&
                extendedProtectionOf(order) != null) ...[
              const SizedBox(height: 10),
              ExtendedProtectionBox(order: order),
            ],
            if (missingProtectionTerms) ...[
              const SizedBox(height: 10),
              const _MissingProtectionBox(),
            ],
            if (isOption && ticket != null && validOption) ...[
              const SizedBox(height: 10),
              _OptionTicketBox(order: order),
            ] else if (isOption) ...[
              const SizedBox(height: 10),
              _OptionProblemBox(problem: problem),
            ] else if (ownerPending) ...[
              const SizedBox(height: 10),
              _OwnerOrderDetails(order: order),
            ] else if (pending && quoteLabel != null) ...[
              const SizedBox(height: 8),
              Text(fractionalQuoteDisclosure, style: LbText.muted(context, size: 12.5)),
            ],
            const SizedBox(height: 10),
            Text(
              i.thesis,
              maxLines: _more ? null : 2,
              overflow: _more ? TextOverflow.visible : TextOverflow.ellipsis,
              style: Theme.of(context).textTheme.bodyMedium!.copyWith(fontSize: 13.5, height: 1.45),
            ),
            if (long)
              Align(
                alignment: Alignment.centerLeft,
                child: TextButton(onPressed: () => setState(() => _more = !_more), child: Text(_more ? 'Show less' : 'Show more')),
              ),
            if (!isOption && pending && widget.showChart && !compact) ...[
              const SizedBox(height: 8),
              OrderMiniChart(symbol: i.symbol, limit: i.limitPrice, invalidation: i.invalidationPrice, limitLabel: quoteLabel ?? 'limit'),
            ],
            const SizedBox(height: 10),
            if (compact)
              _CompactFacts(order: order, ev: ev)
            else if (isOption && ticket != null && validOption)
              Wrap(
                spacing: 20,
                runSpacing: 10,
                children: [
                  Stat(label: 'Contracts', value: '${ticket.contracts}'),
                  Stat(label: optionLimitHeading(ticket), value: usd(optionLimitPerShare(ticket))),
                  Stat(
                    label: 'Total at limit',
                    value: '${usd(optionTotal(ticket))} ${ticket.side == OptionTicketSide.buyToOpen ? 'debit' : 'proceeds'}',
                    sub: 'before fees',
                  ),
                  Stat(label: 'Strike', value: '${usd(optionStrike(ticket))} ${optionTypeLabel(ticket).toLowerCase()}'),
                  Stat(label: 'Expiration', value: optionExpiryLabel(ticket.expiration)),
                  Stat(
                    label: 'Expected value',
                    value: pctSigned(ev),
                    sub: 'win ${(i.probabilityWin * 100).round()}%',
                    tone: ev < 0 ? Tone.loss : Tone.flat,
                  ),
                  Stat(label: 'Underlying invalidation', value: usd(i.invalidationPrice)),
                  Stat(label: 'Time stop', value: i.timeStopDate),
                  if (order.averageFillPrice != null)
                    Stat(
                      label: 'Filled',
                      value:
                          '${qtyFor(i.symbol, order.filledQuantity ?? 0)} of ${qtyFor(i.symbol, i.quantity)} @ ${usd(order.averageFillPrice!)}',
                      sub: usd(optionFilledTotal(order.filledQuantity ?? 0, order.averageFillPrice!)),
                    ),
                ],
              )
            else if (!isOption)
              Wrap(
                spacing: 20,
                runSpacing: 10,
                children: [
                  Stat(label: 'Invalidation', value: usd(i.invalidationPrice)),
                  Stat(label: 'Time stop', value: i.timeStopDate),
                  Stat(
                    label: 'Expected value',
                    value: pctSigned(ev),
                    sub: 'win ${(i.probabilityWin * 100).round()}%',
                    tone: ev < 0 ? Tone.loss : Tone.flat,
                  ),
                  if (order.averageFillPrice != null)
                    Stat(label: 'Filled', value: '${qtyFor(i.symbol, order.filledQuantity ?? 0)} @ ${usd(order.averageFillPrice!)}'),
                ],
              ),
            const SizedBox(height: 6),
            RiskChecks(verdict: order.verdict),
            if (order.review != null && order.review!.isNotEmpty) ...[
              const SizedBox(height: 4),
              Text(order.review!, style: LbText.muted(context, size: 13).copyWith(height: 1.45)),
            ],
            if (uncertainty == null && order.error != null && order.error!.isNotEmpty) ...[
              const SizedBox(height: 6),
              Text(order.error!, style: Theme.of(context).textTheme.bodySmall!.copyWith(color: c.loss, fontSize: 13)),
            ],
            if (pending) ...[
              const SizedBox(height: 10),
              Row(
                children: [
                  Expanded(
                    child: FilledButton(
                      style: FilledButton.styleFrom(minimumSize: const Size(0, kMinTarget)),
                      onPressed: busy || killSwitch || approveBlocked ? null : _approve,
                      child: Text(busy && _acting == _Acting.approve ? 'Approving\u2026' : 'Approve'),
                    ),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: OutlinedButton(
                      style: OutlinedButton.styleFrom(minimumSize: const Size(0, kMinTarget)),
                      onPressed: busy ? null : _reject,
                      child: Text(busy && _acting == _Acting.reject ? 'Rejecting\u2026' : 'Reject'),
                    ),
                  ),
                ],
              ),
              if (problem != null)
                Padding(
                  padding: const EdgeInsets.only(top: 8),
                  child: Text('$problem Approval is blocked; rejecting is still available.',
                      style: Theme.of(context).textTheme.bodySmall!.copyWith(color: c.loss)),
                ),
              if (killSwitch)
                Padding(
                  padding: const EdgeInsets.only(top: 8),
                  child: Text('Kill switch is engaged. Release it to approve.', style: Theme.of(context).textTheme.bodySmall!.copyWith(color: c.warn)),
                ),
            ],
          ],
        ),
      ),
    );
  }
}

/// Exact terms of an owner-requested order awaiting approval: full-precision
/// quantity and limit (the compact formatters round), order type, stop when
/// set, and expiry at today's close. The quoted instruction is context for
/// the decision, not a claim of authorization.
class _OwnerOrderDetails extends StatelessWidget {
  const _OwnerOrderDetails({required this.order});

  final OrderRecord order;

  @override
  Widget build(BuildContext context) {
    final c = context.lb;
    final i = order.intent;
    final side = i.side == OrderSide.buy ? 'Buy' : 'Sell';
    final type = i.orderType == OrderType.stopLimit ? 'Stop limit' : 'Limit';
    final quoteLabel = fractionalQuoteLabel(i);
    final price = quoteLabel == null ? '$type @ ${priceExact(i.limitPrice)}' : '$quoteLabel ${priceExact(i.limitPrice)}';
    final stop = i.orderType == OrderType.stopLimit && i.stopPrice != null && i.stopPrice! > 0
        ? ' · Stop ${priceExact(i.stopPrice!)}'
        : '';
    return DecoratedBox(
      decoration: BoxDecoration(
        color: Color.alphaBlend(c.primary.withValues(alpha: 0.08), c.card),
        border: Border.all(color: c.primary.withValues(alpha: 0.3)),
        borderRadius: BorderRadius.circular(LbRadius.md),
      ),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              '$side ${qtyExact(i.quantity)} ${qtyUnit(i.symbol)} of ${i.symbol} · $price$stop · Expires at today\'s close',
              style: LbText.number(context, size: 12.5, weight: FontWeight.w400),
            ),
            if (quoteLabel != null)
              Padding(
                padding: const EdgeInsets.only(top: 4),
                child: Text(fractionalQuoteDisclosure, style: LbText.muted(context, size: 12.5)),
              ),
            if (i.ownerInstruction != null && i.ownerInstruction!.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(top: 4),
                child: Text(
                  'From your message: “${i.ownerInstruction}”',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: LbText.muted(context, size: 12.5),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

/// Exact terms of a long option: contract, side, limit per share (per point
/// for cash-settled XSP) and total debit or proceeds at the limit before
/// fees. Always shown for valid options so the ticket never reads as shares.
class _OptionTicketBox extends StatelessWidget {
  const _OptionTicketBox({required this.order});

  final OrderRecord order;

  @override
  Widget build(BuildContext context) {
    final c = context.lb;
    final i = order.intent;
    final t = i.longOption!;
    final side = optionSideLabel(t);
    final contracts = '${t.contracts} ${t.contracts == 1 ? 'contract' : 'contracts'}';
    return DecoratedBox(
      decoration: BoxDecoration(
        color: Color.alphaBlend(c.primary.withValues(alpha: 0.08), c.card),
        border: Border.all(color: c.primary.withValues(alpha: 0.3)),
        borderRadius: BorderRadius.circular(LbRadius.md),
      ),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            SectionLabel(optionSectionHeading(t)),
            const SizedBox(height: 4),
            Text(
              '$side $contracts of ${t.symbol} · ${usd(optionStrike(t))} ${t.contractType.name} · Exp ${optionExpiryLabel(t.expiration)}',
              style: LbText.number(context, size: 12.5, weight: FontWeight.w400),
            ),
            const SizedBox(height: 2),
            Text(
              'Limit ${usd(optionLimitPerShare(t))} ${optionPerUnit(t)} · Total ${usd(optionTotal(t))} ${t.side == OptionTicketSide.buyToOpen ? 'debit' : 'proceeds'} before fees · Order expires at today\'s close',
              style: LbText.number(context, size: 12.5, weight: FontWeight.w400),
            ),
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Text(
                '${optionSettlementNote(t)} A fill is not guaranteed at the limit.',
                style: LbText.muted(context, size: 12.5),
              ),
            ),
            if (i.ownerInstruction != null && i.ownerInstruction!.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(top: 4),
                child: Text(
                  'From your message: “${i.ownerInstruction}”',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: LbText.muted(context, size: 12.5),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

/// A pending after-hours buy whose ticket carries no proposed local
/// protection terms: approval stays blocked until trigger and sell floor
/// are bound to the ticket. Unknown stop terms are never approved silently.
class _MissingProtectionBox extends StatelessWidget {
  const _MissingProtectionBox();

  @override
  Widget build(BuildContext context) {
    final c = context.lb;
    return DecoratedBox(
      decoration: BoxDecoration(
        color: Color.alphaBlend(c.loss.withValues(alpha: 0.08), c.card),
        border: Border.all(color: c.loss.withValues(alpha: 0.3)),
        borderRadius: BorderRadius.circular(LbRadius.md),
      ),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text('Approval blocked: no proposed local protection terms.', style: Theme.of(context).textTheme.bodyMedium!.copyWith(fontSize: 12.5, fontWeight: FontWeight.w600)),
            const SizedBox(height: 2),
            Text(
              'This after-hours buy has no trigger and sell floor on its ticket. Longbow will not approve unknown stop terms; the proposed terms must be bound to the ticket first.',
              style: LbText.muted(context, size: 12.5),
            ),
          ],
        ),
      ),
    );
  }
}

/// Malformed or mismatched option details: never a share ticket, never an
/// actionable approval.
class _OptionProblemBox extends StatelessWidget {
  const _OptionProblemBox({required this.problem});

  final String? problem;

  @override
  Widget build(BuildContext context) {
    final c = context.lb;
    return DecoratedBox(
      decoration: BoxDecoration(
        color: Color.alphaBlend(c.loss.withValues(alpha: 0.08), c.card),
        border: Border.all(color: c.loss.withValues(alpha: 0.3)),
        borderRadius: BorderRadius.circular(LbRadius.md),
      ),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text('Option details need review.', style: Theme.of(context).textTheme.bodyMedium!.copyWith(fontSize: 12.5, fontWeight: FontWeight.w600)),
            const SizedBox(height: 2),
            Text(
              '${problem ?? 'Contract details are incomplete or malformed.'} Do not approve from this ticket.',
              style: LbText.muted(context, size: 12.5),
            ),
          ],
        ),
      ),
    );
  }
}

/// Sheet body that asks for an optional reason before rejecting an order.
/// Pops the trimmed reason (possibly empty) on confirm, null on cancel.
class RejectReasonForm extends StatefulWidget {
  const RejectReasonForm({super.key, required this.label});

  final String label;

  @override
  State<RejectReasonForm> createState() => _RejectReasonFormState();
}

class _RejectReasonFormState extends State<RejectReasonForm> {
  final _reason = TextEditingController();

  @override
  void dispose() {
    _reason.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text('The agent sees your reason on its next cycle. You can leave it empty.', style: LbText.muted(context)),
        const SizedBox(height: LbSpace.gap),
        LbTextField(
          controller: _reason,
          label: 'Reason (optional)',
          hint: 'Why reject ${widget.label}?',
          autofocus: true,
          maxLines: 3,
          minLines: 1,
          textInputAction: TextInputAction.done,
          inputFormatters: [LengthLimitingTextInputFormatter(500)],
          onSubmitted: (_) => Navigator.of(context).pop(_reason.text.trim()),
        ),
        const SizedBox(height: LbSpace.gap),
        Row(
          children: [
            Expanded(
              child: OutlinedButton(
                style: OutlinedButton.styleFrom(minimumSize: const Size(0, kMinTarget)),
                onPressed: () => Navigator.of(context).pop(),
                child: const Text('Cancel'),
              ),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: FilledButton(
                style: FilledButton.styleFrom(
                  minimumSize: const Size(0, kMinTarget),
                  backgroundColor: context.lb.destructive,
                  foregroundColor: context.lb.primaryForeground,
                ),
                onPressed: () => Navigator.of(context).pop(_reason.text.trim()),
                child: const Text('Confirm reject'),
              ),
            ),
          ],
        ),
      ],
    );
  }
}

/// Sheet asking the owner for the exact Robinhood order ID for an
/// unconfirmed after-hours order. The ID starts empty and is never
/// inferred or prefilled; the local ticket is shown beside the input
/// for comparison. Confirming only updates local state through
/// reconciliation - no new broker order is sent. Requests fire once
/// per explicit confirm and are never auto-retried.
class ReconcileEquityForm extends ConsumerStatefulWidget {
  const ReconcileEquityForm({super.key, required this.order});

  final OrderRecord order;

  @override
  ConsumerState<ReconcileEquityForm> createState() => _ReconcileEquityFormState();
}

class _ReconcileEquityFormState extends ConsumerState<ReconcileEquityForm> {
  final _brokerId = TextEditingController();
  bool _confirmed = false;
  bool _submitting = false;
  String? _error;
  bool _resetting = false;

  @override
  void dispose() {
    _brokerId.dispose();
    super.dispose();
  }

  /// A fresh sheet already starts empty, unchecked, and error-free. This
  /// covers the remaining reuse path: the same form state handed a
  /// different order must never carry the previous order's entered broker
  /// ID, confirmation, or error into the new order's attempt.
  @override
  void didUpdateWidget(covariant ReconcileEquityForm oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.order.id != widget.order.id) {
      _resetting = true;
      _brokerId.clear();
      _resetting = false;
      _confirmed = false;
      _error = null;
    }
  }

  bool get _valid => isBrokerOrderId(_brokerId.text);
  bool get _canSubmit => _valid && _confirmed && !_submitting;

  String _errorText(ApiError e) {
    switch (e.status) {
      case 409:
        return 'Robinhood did not confirm that order ID belongs to this order. It remains unconfirmed and quarantined; do not retry the submission.';
      case 503:
        return 'Reconciliation is unavailable right now. The order remains unconfirmed and quarantined.';
      case 400:
        return 'That order ID was not accepted. Enter the exact order ID from Robinhood.';
      default:
        return e.message;
    }
  }

  Future<void> _submit() async {
    if (!_canSubmit) return;
    setState(() {
      _submitting = true;
      _error = null;
    });
    try {
      final result = await ref.read(harnessProvider.notifier).reconcileEquity(widget.order.id, _brokerId.text.trim());
      if (!mounted) return;
      if (result == null) {
        setState(() => _error = 'Reconciliation did not return an updated order. It remains unconfirmed and quarantined.');
      } else {
        Navigator.of(context).pop();
      }
    } on ApiError catch (e) {
      if (!mounted) return;
      setState(() => _error = _errorText(e));
    } catch (_) {
      if (!mounted) return;
      setState(() => _error = 'Reconciliation failed. The order remains unconfirmed.');
    } finally {
      if (mounted) setState(() => _submitting = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final order = widget.order;
    final i = order.intent;
    final c = context.lb;
    final quoteLabel = fractionalQuoteLabel(i);
    final showInvalid = _brokerId.text.trim().isNotEmpty && !_valid;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text('This only updates local state for the order below. No new broker order is sent. If you do not have the exact Robinhood order ID, cancel and leave this order quarantined.', style: LbText.muted(context)),
        const SizedBox(height: LbSpace.gap),
        KeyValueList(rows: [
          KeyValueRow('Symbol', value: i.symbol, mono: false),
          KeyValueRow('Side', value: i.side == OrderSide.buy ? 'Buy' : 'Sell', mono: false),
          KeyValueRow('Quantity', value: '${qtyFor(i.symbol, i.quantity)} ${qtyUnit(i.symbol)}'),
          KeyValueRow(quoteLabel ?? 'Limit', value: usd(i.limitPrice)),
          KeyValueRow('Created', value: etStamp(order.createdAt), mono: false),
        ]),
        const SizedBox(height: LbSpace.gap),
        LbTextField(
          controller: _brokerId,
          label: 'Robinhood order ID',
          hint: 'Paste the exact order ID from Robinhood',
          autofocus: true,
          enabled: !_submitting,
          textInputAction: TextInputAction.done,
          onChanged: (_) {
            if (_resetting) return;
            setState(() {});
          },
          onSubmitted: (_) => _submit(),
        ),
        if (showInvalid) ...[
          const SizedBox(height: 6),
          Text('Enter the exact order ID (UUID format) from Robinhood.', style: Theme.of(context).textTheme.bodySmall!.copyWith(color: c.loss)),
        ],
        const SizedBox(height: LbSpace.gap),
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Checkbox(
              value: _confirmed,
              onChanged: _submitting ? null : (v) => setState(() => _confirmed = v ?? false),
            ),
            const SizedBox(width: 6),
            Expanded(child: Text('I confirm this Robinhood order ID is for this exact order.')),
          ],
        ),
        if (_error != null) ...[
          const SizedBox(height: 8),
          Text(_error!, style: Theme.of(context).textTheme.bodySmall!.copyWith(color: c.loss)),
        ],
        const SizedBox(height: LbSpace.gap),
        Row(
          children: [
            Expanded(
              child: OutlinedButton(
                style: OutlinedButton.styleFrom(minimumSize: const Size(0, kMinTarget)),
                onPressed: _submitting ? null : () => Navigator.of(context).pop(),
                child: const Text('Cancel'),
              ),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: FilledButton(
                style: FilledButton.styleFrom(minimumSize: const Size(0, kMinTarget)),
                onPressed: _canSubmit ? _submit : null,
                child: Text(_submitting ? 'Reconciling\u2026' : 'Reconcile order'),
              ),
            ),
          ],
        ),
      ],
    );
  }
}

/// Three-month close path with the limit and invalidation lines, loaded on
/// demand through the harness store (the web MiniChart).
class OrderMiniChart extends ConsumerStatefulWidget {
  const OrderMiniChart({super.key, required this.symbol, required this.limit, required this.invalidation, this.limitLabel = 'limit'});

  final String symbol;
  final double limit;
  final double invalidation;
  final String limitLabel;

  @override
  ConsumerState<OrderMiniChart> createState() => _OrderMiniChartState();
}

class _OrderMiniChartState extends ConsumerState<OrderMiniChart> {
  static const _range = HistoryRange.threeMonths;

  @override
  void initState() {
    super.initState();
    Future.microtask(() {
      if (mounted) ref.read(harnessProvider.notifier).loadHistory(widget.symbol, _range);
    });
  }

  @override
  Widget build(BuildContext context) {
    final key = '${widget.symbol}:${historyRangeWire(_range)}';
    final loadable = ref.watch(harnessProvider.select((s) => s.history[key]));
    final bars = loadable?.data?.bars;
    if (loadable?.state == LoadState.error || (bars != null && bars.length < 2)) return const SizedBox.shrink();
    if (bars == null) return const SkeletonBlock(height: 96, radius: LbRadius.md);
    return RepaintBoundary(
      child: DitherAreaChart(
        values: [for (final b in bars) b.close],
        labels: [for (final b in bars) b.date],
        height: 96,
        tone: ChartTone.primary,
        showAxes: false,
        enableHaptics: false,
        valueFormatter: usd,
        name: widget.symbol,
        referenceLines: [
          ChartReferenceLine(value: widget.limit, label: widget.limitLabel, tone: ChartTone.primary),
          ChartReferenceLine(value: widget.invalidation, label: 'invalidation', tone: ChartTone.loss),
        ],
        semanticsLabel: '${widget.symbol} three month price with ${widget.limitLabel.toLowerCase()} ${usd(widget.limit)} and invalidation ${usd(widget.invalidation)}',
      ),
    );
  }
}

/// Two dense lines of plan facts for the compact card.
class _CompactFacts extends StatelessWidget {
  const _CompactFacts({required this.order, required this.ev});

  final OrderRecord order;
  final double ev;

  @override
  Widget build(BuildContext context) {
    final c = context.lb;
    final i = order.intent;
    final t = i.longOption;
    final label = LbText.muted(context, size: 12.5);
    TextSpan pair(String name, String value, {Color? color}) => TextSpan(children: [
          TextSpan(text: '$name ', style: label),
          TextSpan(text: value, style: LbText.number(context, size: 12.5, color: color)),
        ]);
    if (t != null && isValidOptionIntent(i)) {
      return Text.rich(
        TextSpan(children: [
          pair('Contracts', '${t.contracts}'),
          const TextSpan(text: '   '),
          pair('Total', '${usd(optionTotal(t))} ${t.side == OptionTicketSide.buyToOpen ? 'debit' : 'proceeds'}'),
          const TextSpan(text: '\n'),
          pair('Limit', '${usd(optionLimitPerShare(t))}${optionCompactUnit(t)}'),
          const TextSpan(text: '   '),
          pair('Exp', isoShort(t.expiration)),
          if (order.averageFillPrice != null) ...[
            const TextSpan(text: '   '),
            pair('Filled',
                '${qtyFor(i.symbol, order.filledQuantity ?? 0)} @ ${usd(order.averageFillPrice!)}${optionCompactUnit(t)}'),
          ],
        ]),
      );
    }
    if (t != null) {
      return Text('Option details need review.', style: LbText.muted(context, size: 12.5));
    }
    return Text.rich(
      TextSpan(children: [
        pair('Invalidation', usd(i.invalidationPrice)),
        const TextSpan(text: '   '),
        pair('Time stop', i.timeStopDate),
        const TextSpan(text: '\n'),
        pair('Expected value', pctSigned(ev), color: ev < 0 ? c.loss : null),
        const TextSpan(text: '   '),
        pair('Win', '${(i.probabilityWin * 100).round()}%'),
        if (order.averageFillPrice != null) ...[
          const TextSpan(text: '   '),
          pair('Filled', '${qtyFor(i.symbol, order.filledQuantity ?? 0)} @ ${usd(order.averageFillPrice!)}'),
        ],
      ]),
    );
  }
}
