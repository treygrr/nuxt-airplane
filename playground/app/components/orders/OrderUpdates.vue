<script setup lang="ts">
// Follows the shopper's orders on every page, and says so when one moves on.
// The orders pages follow the same subscription: the tab has it open once.
const shown = ref(false)
const latest = ref<{ id: string, number: string, status: OrderStatus } | null>(null)

useAirplaneSubscription('OrderChanged', undefined, {
  onData({ orderChanged: order }) {
    // Placing and cancelling are the shopper's own doing.
    if (order.status === 'PLACED' || order.status === 'CANCELLED') return
    latest.value = order
    shown.value = true
  },
})
</script>

<template>
  <v-snackbar
    v-model="shown"
    location="bottom start"
    timeout="6000"
  >
    <template v-if="latest">
      Order {{ latest.number }}: {{ ORDER_STATUS[latest.status].label.toLowerCase() }}
    </template>
    <template #actions>
      <v-btn
        variant="text"
        :to="`/orders/${latest?.id}`"
        @click="shown = false"
      >
        View
      </v-btn>
    </template>
  </v-snackbar>
</template>
