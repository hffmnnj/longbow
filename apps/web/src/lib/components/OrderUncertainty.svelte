<script lang="ts">
  import type { OrderRecord } from "@rh/shared";
  import * as Dialog from "$lib/components/ui/dialog/index.js";
  import { Button } from "$lib/components/ui/button/index.js";
  import { Input } from "$lib/components/ui/input/index.js";
  import { ApiError } from "$lib/api";
  import { clock } from "$lib/clock.svelte";
  import { etStamp, priceFor, qtyFor, qtyUnit } from "$lib/format";
  import { harness } from "$lib/store.svelte";
  import { canSubmitReconcileEquity, fractionalQuoteLabel, freshReconcileEquityForm, isBrokerOrderId, orderUncertaintyNote } from "$lib/orders";

  let { order }: { order: OrderRecord } = $props();
  const note = $derived(orderUncertaintyNote(order));
  const ticket = $derived(order.intent);
  const quoteLabel = $derived(fractionalQuoteLabel(ticket));
  let open = $state(false);
  let brokerId = $state("");
  let confirmed = $state(false);
  let submitting = $state(false);
  let error = $state<string | null>(null);
  const valid = $derived(isBrokerOrderId(brokerId));
  const showInvalid = $derived(brokerId.trim().length > 0 && !valid);
  const canSubmit = $derived(canSubmitReconcileEquity({ brokerId, confirmed }, submitting));

  function resetForm() {
    const fresh = freshReconcileEquityForm();
    brokerId = fresh.brokerId;
    confirmed = fresh.confirmed;
    error = fresh.error;
  }

  // Every opening starts from a fresh, empty, unchecked form - after
  // Cancel, any other close, a successful submit, or switching to a
  // different order. Resetting only on close is not enough: the Cancel
  // button closes by setting `open` directly, which does not fire
  // bits-ui's onOpenChange, so stale values would survive into the next
  // opening and immediately enable submit.
  function openDialog() {
    if (submitting) return;
    resetForm();
    open = true;
  }

  function closeDialog() {
    if (submitting) return;
    resetForm();
    open = false;
  }

  // The same component instance can be reused for a different order
  // (for example inside the order sheet); entered values must never
  // carry across orders.
  let formOrderId = $state<string | undefined>(undefined);
  $effect(() => {
    if (order.id !== formOrderId) {
      const firstRun = formOrderId === undefined;
      formOrderId = order.id;
      if (!firstRun) resetForm();
    }
  });

  function reconcileErrorText(err: unknown): string {
    if (err instanceof ApiError) {
      if (err.status === 409) return "Robinhood did not confirm that order ID belongs to this order. It remains unconfirmed and quarantined; do not retry the submission.";
      if (err.status === 503) return "Reconciliation is unavailable right now. The order remains unconfirmed and quarantined.";
      if (err.status === 400) return "That order ID was not accepted. Enter the exact order ID from Robinhood.";
      return err.message;
    }
    return err instanceof Error ? err.message : "Reconciliation failed. The order remains unconfirmed.";
  }

  async function submit(e: Event) {
    e.preventDefault();
    if (!canSubmit) return;
    submitting = true;
    error = null;
    try {
      await harness.reconcileEquity(order.id, brokerId.trim());
      resetForm();
      open = false;
    } catch (err) {
      error = reconcileErrorText(err);
    } finally {
      submitting = false;
    }
  }
</script>

{#if note}
  <div class="border-warn/40 bg-warn-bg rounded-md border px-2.5 py-2" role="note" aria-label="Submission unconfirmed">
    <p class="text-warn text-[12.5px] font-medium">Submission unconfirmed</p>
    <p class="mt-0.5 text-[12.5px] leading-relaxed">{note}</p>
    {#if order.error}
      <p class="text-destructive mt-1 text-[12.5px] leading-relaxed">{order.error}</p>
    {/if}
    <Button variant="outline" class="mt-2 h-10 md:h-9" onclick={openDialog}>
      Reconcile with Robinhood order ID
    </Button>
  </div>

  <Dialog.Root
    bind:open
    onOpenChange={(o) => {
      if (!o && submitting) return;
      // Internal opens/closes (escape, overlay, close affordances) reset
      // here too; programmatic closes through closeDialog/the submit
      // path and every opening through openDialog already reset, and
      // bits-ui does not call this for direct `open` assignments.
      resetForm();
    }}
  >
    <Dialog.Content>
      <Dialog.Header>
        <Dialog.Title>Reconcile unconfirmed order</Dialog.Title>
        <Dialog.Description>
          This only updates Longbow's local state for the order below. No new broker order is sent.
          If you do not have the exact Robinhood order ID, cancel and leave this order quarantined.
        </Dialog.Description>
      </Dialog.Header>
      <dl class="num grid grid-cols-2 gap-x-3 gap-y-2 text-[13px]" aria-label="Local order ticket">
        <div><dt class="label-caps">Symbol</dt><dd class="mt-0.5">{ticket.symbol}</dd></div>
        <div><dt class="label-caps">Side</dt><dd class="mt-0.5">{ticket.side === "buy" ? "Buy" : "Sell"}</dd></div>
        <div><dt class="label-caps">Quantity</dt><dd class="mt-0.5">{qtyFor(ticket.symbol, ticket.quantity)} {qtyUnit(ticket.symbol)}</dd></div>
        <div><dt class="label-caps">{quoteLabel ?? "Limit"}</dt><dd class="mt-0.5">{priceFor(ticket.symbol, ticket.limitPrice)}</dd></div>
        <div><dt class="label-caps">Created</dt><dd class="mt-0.5">{etStamp(order.createdAt, clock.now)}</dd></div>
      </dl>
      <form class="flex flex-col gap-3" onsubmit={submit}>
        <div class="flex flex-col gap-1.5">
          <label class="text-[13px] font-medium" for={"reconcile-broker-" + order.id}>Robinhood order ID</label>
          <Input
            id={"reconcile-broker-" + order.id}
            bind:value={brokerId}
            placeholder="Paste the exact order ID from Robinhood"
            autocomplete="off"
            spellcheck={false}
            disabled={submitting}
            aria-invalid={showInvalid}
          />
          {#if showInvalid}
            <p class="text-destructive text-[12px]">Enter the exact order ID (UUID format) from Robinhood.</p>
          {/if}
        </div>
        <div class="flex items-start gap-2">
          <input id={"reconcile-confirm-" + order.id} type="checkbox" class="mt-0.5 size-4 shrink-0" bind:checked={confirmed} disabled={submitting} />
          <label class="text-[13px] leading-relaxed" for={"reconcile-confirm-" + order.id}>
            I confirm this Robinhood order ID is for this exact order ({ticket.symbol}, {ticket.side}, {qtyFor(ticket.symbol, ticket.quantity)} {qtyUnit(ticket.symbol)}).
          </label>
        </div>
        {#if error}
          <p class="text-destructive text-[13px] leading-relaxed" role="alert">{error}</p>
        {/if}
        <Dialog.Footer>
          <Button type="button" variant="outline" class="h-10 md:h-9" disabled={submitting} onclick={closeDialog}>Cancel</Button>
          <Button type="submit" class="h-10 md:h-9" disabled={!canSubmit}>{submitting ? "Reconciling\u2026" : "Reconcile order"}</Button>
        </Dialog.Footer>
      </form>
    </Dialog.Content>
  </Dialog.Root>
{/if}
