<script setup lang="ts">
// Whether a subscription is listening: what is on the page changes as it
// happens, or as of the last time it was.
defineProps<{ connected: boolean }>()
</script>

<template>
  <v-chip
    :color="connected ? 'success' : undefined"
    :title="connected ? 'Changes show up as they happen' : 'Not connected: this is how it last was'"
    size="small"
    variant="tonal"
  >
    <template #prepend>
      <v-badge
        :color="connected ? 'success' : 'medium-emphasis'"
        dot
        inline
        class="me-1"
      />
    </template>
    {{ connected ? 'Live' : 'Not live' }}
  </v-chip>
</template>
