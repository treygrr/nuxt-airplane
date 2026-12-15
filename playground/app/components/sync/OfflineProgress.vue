<script setup lang="ts">
// What is being fetched to the end for offline use, and how far along it is.
const { prefetchProgress } = useSync()

const NAMES: Partial<Record<QueryName, string>> = { GetProducts: 'Catalog', GetSiteItems: 'Site stock' }

const walks = computed(() => (Object.keys(prefetchProgress.value) as QueryName[]).map((query) => {
  const { pages, done, total } = prefetchProgress.value[query]!
  return {
    query,
    name: NAMES[query] ?? query,
    percent: total ? (100 * done!) / total : undefined,
    text: total ? `${done!.toLocaleString()} of ${total.toLocaleString()}` : `${pages} page${pages === 1 ? '' : 's'}`,
  }
}))
</script>

<template>
  <div
    v-for="walk in walks"
    :key="walk.query"
    class="mb-3"
    data-test="offline-progress"
  >
    <div class="d-flex justify-space-between text-body-small mb-1">
      <span>Saving for offline: {{ walk.name }}</span>
      <span class="text-medium-emphasis">{{ walk.text }}</span>
    </div>
    <v-progress-linear
      :model-value="walk.percent"
      :indeterminate="walk.percent === undefined"
      :aria-label="`Saving ${walk.name} for offline`"
      color="primary"
    />
  </div>
</template>
