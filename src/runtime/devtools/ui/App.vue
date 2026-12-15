<script setup lang="ts">
import { computed, ref } from 'vue'
import { app, connect, followTheme, live } from './bridge'
import ActivityView from './ActivityView.vue'
import OperationsView from './OperationsView.vue'
import QueueView from './QueueView.vue'
import TablesView from './TablesView.vue'

connect()
followTheme()

const views = { Operations: OperationsView, Activity: ActivityView, Queue: QueueView, Tables: TablesView }
const view = ref<keyof typeof views>('Operations')
const state = live(app => app.state())

const standing = computed(() => {
  const s = state.value
  if (!s) return
  if (s.forcedOffline) return { text: 'Working offline', tone: 'warn' }
  if (!s.networkOnline) return { text: 'No connection', tone: 'warn' }
  if (!s.online) return { text: 'Server out of reach', tone: 'bad' }
  return s.syncing ? { text: 'Syncing', tone: 'good' } : { text: 'Online', tone: 'good' }
})
</script>

<template>
  <div
    v-if="app && state"
    class="app"
  >
    <header class="row">
      <nav class="row">
        <button
          v-for="(_, name) in views"
          :key="name"
          class="view"
          :aria-current="view === name"
          @click="view = name"
        >
          {{ name }}<span
            v-if="name === 'Queue' && state.pending"
            class="count"
            :class="{ bad: state.failed }"
          >{{ state.pending }}</span>
        </button>
      </nav>
      <span class="grow" />
      <span
        v-if="standing"
        :class="standing.tone"
        :title="state.lastError ?? undefined"
      >{{ standing.text }}</span>
      <button @click="state.forcedOffline ? app.goOnline() : app.goOffline()">
        {{ state.forcedOffline ? 'Go online' : 'Go offline' }}
      </button>
      <button
        :disabled="!state.online || state.syncing"
        @click="app.sync()"
      >
        Sync now
      </button>
    </header>
    <main>
      <KeepAlive>
        <component :is="views[view]" />
      </KeepAlive>
    </main>
  </div>
  <p
    v-else
    class="empty"
  >
    Looking for the app. This page works inside Nuxt DevTools, on a page of the app that has loaded.
  </p>
</template>

<style src="./style.css"></style>

<style scoped>
.app { display: flex; flex-direction: column; height: 100%; }
header { border-bottom: 1px solid var(--line); padding: 6px 12px; }
main { flex: 1; min-height: 0; overflow: hidden; }
.view { background: none; border-color: transparent; }
.view[aria-current="true"] { background: var(--raised); border-color: var(--line); font-weight: 600; }
.count { margin-left: 6px; }
</style>
