<script lang="ts">
  import type { OrderRecord } from "@rh/shared";
  import { clock } from "$lib/clock.svelte";
  import { priceFor, qtyFor, qtyUnit } from "$lib/format";
  import { extendedProtectionCheckedLabel, extendedProtectionDisplayGuidance, extendedProtectionDisplayLabel, extendedProtectionOf, hasTriggeredWorkingBuy } from "$lib/orders";
  import CancelTriggeredBuy from "$lib/components/CancelTriggeredBuy.svelte";

  let { order }: { order: OrderRecord } = $props();
  const protection = $derived(extendedProtectionOf(order));
</script>

{#if protection}
  <section class="border-border bg-muted/40 rounded-md border px-2.5 py-2" aria-label={"Extended protection: " + extendedProtectionDisplayLabel(protection, clock.now, order.status === "pending_approval", order.error)}>
    <p class="label-caps">{extendedProtectionDisplayLabel(protection, clock.now, order.status === "pending_approval", order.error)}</p>
    <p class="text-muted-foreground mt-1 text-[12.5px] leading-relaxed">{extendedProtectionDisplayGuidance(protection, clock.now, order.status === "pending_approval", order.error)}</p>
    {#if hasTriggeredWorkingBuy(order)}
      <p class="mt-2 text-[12.5px] leading-relaxed">The buy remainder may still fill while protection is triggered. Additional shares may be unprotected until the buy is confirmed stopped and fills reconciled.</p>
    {/if}
    <dl class="num mt-2 grid grid-cols-2 gap-x-3 gap-y-2 text-[12.5px]">
      <div>
        <dt class="label-caps">Trigger</dt>
        <dd class="mt-0.5">{priceFor(order.intent.symbol, protection.triggerPrice)}</dd>
      </div>
      <div>
        <dt class="label-caps">Limit floor</dt>
        <dd class="mt-0.5">{priceFor(order.intent.symbol, protection.limitFloor)}</dd>
      </div>
      <div>
        <dt class="label-caps">Confirmed remaining</dt>
        <dd class="mt-0.5">{qtyFor(order.intent.symbol, protection.remainingShares)} {qtyUnit(order.intent.symbol)}</dd>
      </div>
      <div>
        <dt class="label-caps">Last check</dt>
        <dd class="mt-0.5">{extendedProtectionCheckedLabel(protection, clock.now)}</dd>
      </div>
    </dl>
    {#if hasTriggeredWorkingBuy(order) && order.brokerOrderId}
      <CancelTriggeredBuy {order} />
    {/if}
  </section>
{/if}
