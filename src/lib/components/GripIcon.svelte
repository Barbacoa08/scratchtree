<script lang="ts">
  let { nudge = 0 }: { nudge?: number } = $props();
</script>

<svg class="drag-icon" aria-hidden="true">
  <svg
    class="grip-drawing"
    viewBox="0 0 16 16"
    width="100%"
    height="100%"
    x={nudge}
  >
    <path d="M5 3h.01M11 3h.01M5 8h.01M11 8h.01M5 13h.01M11 13h.01" />
  </svg>
</svg>
