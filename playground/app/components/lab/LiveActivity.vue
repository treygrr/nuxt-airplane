<script setup lang="ts">
// Each mutation as the server deals with it, from any tab or device. The
// subscription has no handler: nothing is kept, its events come here and go.
// `data` would be the last one; the list is made of every one.
const on = ref(true)
type Activity = SubscriptionResult<'LabActivity'>['labActivity']
const recent = ref<(Activity & { key: number })[]>([])
let count = 0

const { connected, error } = useAirplaneSubscription('LabActivity', undefined, {
  enabled: on,
  onData({ labActivity }) {
    recent.value = [{ ...labActivity, key: count++ }, ...recent.value].slice(0, 8)
  },
})
</script>

<template>
  <v-card
    title="Live activity"
    subtitle="Mutations as the server deals with them"
  >
    <template #append>
      <LiveChip :connected="connected" />
    </template>
    <v-card-text>
      <v-switch
        v-model="on"
        label="Follow"
        density="compact"
        hide-details
      />
      <div
        v-if="error"
        class="text-body-small text-error"
      >
        {{ error.message }}
      </div>
      <v-list
        v-if="recent.length"
        density="compact"
        data-test="live-activity"
      >
        <v-list-item
          v-for="entry in recent"
          :key="entry.key"
          :title="entry.op"
          :subtitle="entry.error ?? entry.entity ?? ''"
        >
          <template #append>
            <v-chip
              size="x-small"
              :color="entry.outcome === 'applied' ? 'success' : entry.outcome === 'repeated' ? 'info' : 'error'"
            >
              {{ entry.outcome }}
            </v-chip>
          </template>
        </v-list-item>
      </v-list>
      <div
        v-else
        class="text-body-small text-medium-emphasis"
      >
        Nothing yet. Change something in the shop, here or in another tab.
      </div>
    </v-card-text>
  </v-card>
</template>
