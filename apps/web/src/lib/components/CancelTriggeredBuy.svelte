<script lang="ts">
  import type { OrderRecord } from "@rh/shared";
  import * as Dialog from "$lib/components/ui/dialog/index.js";
  import { Button } from "$lib/components/ui/button/index.js";
  import { etStamp, priceFor, qtyFor, qtyUnit } from "$lib/format";
  import { harness } from "$lib/store.svelte";

  let { order }: { order: OrderRecord } = $props();
  let open = $state(false);
  let confirmed = $state(false);
  let submitting = $state(false);
  let attempted = $state(false);
  let message = $state("");
  let shownId = $state<string | undefined>(undefined);

  function reset() { confirmed = false; attempted = false; message = ""; }
  function openDialog() { if (!submitting) { reset(); open = true; } }
  function closeDialog() { if (!submitting) { open = false; reset(); } }
  $effect(() => {
    if (order.id !== shownId) { shownId = order.id; open = false; reset(); }
  });

  function confirmationId(): string {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6]! & 15) | 64;
    bytes[8] = (bytes[8]! & 63) | 128;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  async function submit() {
    if (!confirmed || submitting || attempted) return;
    const id = order.id;
    attempted = true;
    submitting = true;
    try {
      const result = await harness.cancelTriggeredBuy(id, confirmationId());
      if (order.id !== id) return;
      message = result.outcome === "unconfirmed"
        ? "The cancellation request is unconfirmed. Check the order in Robinhood; do not retry."
        : "A cancellation request was recorded. The buy is not confirmed canceled; it can still fill until Robinhood confirms otherwise.";
    } catch {
      if (order.id !== id) return;
      message = "The request may have reached Longbow. Check the order in Robinhood before taking further action; do not retry blindly.";
    } finally { submitting = false; }
  }
</script>

<Button variant="outline" class="mt-2 h-10 md:h-9" onclick={openDialog}>Review cancellation of buy remainder</Button>
<Dialog.Root bind:open onOpenChange={(value) => { if (!value && !submitting) reset(); }}>
  <Dialog.Content>
    <Dialog.Header>
      <Dialog.Title>Cancel this buy remainder?</Dialog.Title>
      <Dialog.Description>This requests cancellation of the unfilled remainder only, not your protective stops. The buy may still fill and the request does not confirm cancellation. Longbow will reconcile reported fills.</Dialog.Description>
    </Dialog.Header>
    <dl class="num grid grid-cols-2 gap-x-3 gap-y-2 text-[13px]" aria-label="Buy order to cancel">
      <div><dt class="label-caps">Symbol</dt><dd>{order.intent.symbol}</dd></div>
      <div><dt class="label-caps">Side</dt><dd>Buy</dd></div>
      <div><dt class="label-caps">Original quantity</dt><dd>{qtyFor(order.intent.symbol, order.intent.quantity)} {qtyUnit(order.intent.symbol)}</dd></div>
      {#if order.filledQuantity !== undefined}<div><dt class="label-caps">Confirmed filled</dt><dd>{qtyFor(order.intent.symbol, order.filledQuantity)} {qtyUnit(order.intent.symbol)}</dd></div>{/if}
      <div><dt class="label-caps">Limit</dt><dd>{priceFor(order.intent.symbol, order.intent.limitPrice)}</dd></div>
      <div><dt class="label-caps">Created</dt><dd>{etStamp(order.createdAt)}</dd></div>
    </dl>
    {#if !attempted}
      <div class="flex items-start gap-2">
        <input id={"cancel-confirm-" + order.id} type="checkbox" class="mt-0.5 size-4 shrink-0" bind:checked={confirmed} disabled={submitting} />
        <label class="text-[13px] leading-relaxed" for={"cancel-confirm-" + order.id}>I confirm cancellation of the unfilled remainder of this exact buy order.</label>
      </div>
    {/if}
    {#if message}<p role="status" class="text-[13px] leading-relaxed">{message}</p>{/if}
    <Dialog.Footer>
      <Button variant="outline" class="h-10 md:h-9" disabled={submitting} onclick={closeDialog}>{attempted ? "Close" : "Keep buy"}</Button>
      {#if !attempted}<Button class="h-10 md:h-9" disabled={!confirmed || submitting} onclick={submit}>Request cancellation</Button>{/if}
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
