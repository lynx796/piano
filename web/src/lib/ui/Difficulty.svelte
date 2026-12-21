<script lang="ts">
  /** Shows the three difficulty values side by side: estimate, your rating, predicted-for-you. */
  let { auto = null, manual = null, predicted = null, compact = false }: {
    auto?: number | null
    manual?: number | null
    predicted?: number | null
    compact?: boolean
  } = $props()
  const fmt = (v: number | null) => (v == null ? '–' : v.toFixed(1))
</script>

<span class={["diff", { compact }]}>
  <span class="badge" title="Calculated from the notes">calc {fmt(auto)}</span>
  {#if manual != null || !compact}
    <span class="badge info" title="Your own rating">you {fmt(manual)}</span>
  {/if}
  {#if predicted != null}
    <span class="badge warn" title="Predicted for you by your personal model">pred {fmt(predicted)}</span>
  {/if}
</span>

<style>
  .diff {
    display: inline-flex;
    gap: 4px;
    flex-wrap: wrap;
  }
</style>
