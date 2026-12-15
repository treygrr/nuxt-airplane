<script setup lang="ts">
import { mdiPackageVariantClosed } from '@mdi/js'

// Order history, newest first. An order's status moves on by itself on the
// server, which says so as it happens: the list follows the orders while it
// is open.
useHead({ title: 'Orders · Toolshed' })
const { orders, loading } = useOrders()
const { connected } = useOrderUpdates()
const pending = usePendingRows('Order')
</script>

<template>
  <div>
    <div class="d-flex align-center ga-3 mb-6">
      <h1 class="text-headline-medium font-weight-bold">
        Your orders
      </h1>
      <LiveChip :connected="connected" />
    </div>
    <v-skeleton-loader
      v-if="loading && !orders.length"
      type="card@3"
    />
    <v-empty-state
      v-else-if="!orders.length"
      :icon="mdiPackageVariantClosed"
      title="No orders yet"
      text="Orders you place show up here."
      action-text="Start shopping"
      to="/"
    />
    <div
      v-else
      class="d-flex flex-column ga-3"
    >
      <OrderCard
        v-for="order in orders"
        :key="order.id"
        :order="order"
        :pending="pending.has(order.id)"
      />
    </div>
  </div>
</template>
