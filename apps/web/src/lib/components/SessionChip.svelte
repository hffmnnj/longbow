<script lang="ts">
  import { harness } from "$lib/store.svelte";
  import { clock } from "$lib/clock.svelte";
  import { countdown, etClock } from "$lib/format";
  import { OVERNIGHT_WINDOW_NOTE, sessionDisplay } from "$lib/marketSession";
  import { cn } from "$lib/utils.js";

  const market = $derived(harness.status?.market);
  const display = $derived(
    market ? sessionDisplay(market, harness.status?.stockNight, clock.now) : null,
  );
</script>

{#if market && display}
  <div class="flex flex-col leading-tight">
    <div class="flex items-center gap-1.5 text-[13px] font-medium">
      <span class={cn("size-1.5 rounded-full", market.isOpen ? "bg-live" : "bg-muted-foreground/60")}></span>
      {display.label}
      <span class="num text-muted-foreground font-normal">{etClock(clock.now)}</span>
    </div>
    <div class="text-muted-foreground text-[12px]">
      {display.verb} <span class="num text-foreground/85">{countdown(display.at - clock.now)}</span>
    </div>
    {#if display.overnight}
      <p class="text-muted-foreground mt-1 max-w-72 text-[11px] leading-snug">{OVERNIGHT_WINDOW_NOTE}</p>
    {/if}
  </div>
{:else}
  <div class="bg-muted h-8 w-36 animate-pulse rounded"></div>
{/if}
