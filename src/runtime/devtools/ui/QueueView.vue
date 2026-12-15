<script setup lang="ts">
import { computed, ref } from 'vue'
import type { QueueItem } from '../bridge'
import { app, live } from './bridge'
import { clock, json } from './format'

const queue = live(app => app.queue())
const state = live(app => app.state())
const error = ref('')
const here = computed(() => new Map(queue.value?.map(m => [m.id, m])))

function standing(m: QueueItem) {
  if (m.status === 'failed') return { text: 'failed', tone: 'bad' }
  if (m.status === 'syncing') return { text: 'sending', tone: 'good' }
  if (m.held) return { text: 'held back', tone: 'warn' }
  return { text: state.value?.online ? 'waiting' : 'waiting for a connection', tone: 'dim' }
}

/** Those it is linked to that are still in the queue. */
const links = (ids: number[] = []) => ids.flatMap(id => here.value.get(id) ?? []).map(m => `#${m.id} ${m.description}`)

function about(m: QueueItem) {
  const parts = [`#${m.id} ${m.document}`, `queued at ${clock(m.createdAt)}`]
  if (m.attempts) parts.push(`tried ${m.attempts} ${m.attempts === 1 ? 'time' : 'times'}`)
  if (m.dependents) parts.push(m.dependents === 1 ? '1 other depends on it' : `${m.dependents} others depend on it`)
  return parts.join(', ')
}

async function act(work: Promise<unknown> | undefined) {
  error.value = ''
  try {
    await work
  }
  catch (e) {
    error.value = (e as Error | undefined)?.message ?? String(e)
  }
}
</script>

<template>
  <div class="list">
    <p
      v-if="error"
      class="bad"
      role="alert"
    >
      {{ error }}
    </p>
    <p
      v-if="state?.retryAt"
      class="notice"
    >
      Tries again at {{ clock(state.retryAt) }}.
    </p>
    <article
      v-for="m in queue"
      :key="m.id"
    >
      <div class="row">
        <h2>{{ m.description }}</h2>
        <span :class="standing(m).tone">{{ standing(m).text }}</span>
        <span class="grow" />
        <button
          v-if="m.status === 'failed'"
          @click="act(app?.retry(m.id))"
        >
          Retry
        </button>
        <button
          :disabled="m.status === 'syncing'"
          :title="m.dependents ? 'Those that depend on it and have nothing left to do go with it' : undefined"
          @click="act(app?.rollback(m.id))"
        >
          Roll back
        </button>
      </div>
      <div class="dim">
        {{ about(m) }}
      </div>
      <p
        v-if="m.error"
        class="bad"
      >
        {{ m.error }}
      </p>
      <p v-if="links(m.dependsOn).length">
        Needs {{ links(m.dependsOn).join(', ') }} to succeed first.
      </p>
      <p v-if="links(m.after).length">
        Goes after {{ links(m.after).join(', ') }}, which changes the same thing.
      </p>
      <details>
        <summary>Variables and changed rows</summary>
        <pre>{{ json(m.variables, 2) }}</pre>
        <template v-if="m.local">
          <h3>Local variables</h3>
          <pre>{{ json(m.local, 2) }}</pre>
        </template>
        <h3>Rows it changed</h3>
        <pre>{{ m.keys?.length ? m.keys.map(([table, key]) => `${table} ${json(key)}`).join('\n') : 'None' }}</pre>
      </details>
    </article>
    <p
      v-if="queue && !queue.length"
      class="empty"
    >
      Nothing is waiting to be sent. Go offline and change something to see it queue.
    </p>
  </div>
</template>

<style scoped>
.list { height: 100%; overflow: auto; padding: 0 16px; }
article { border-bottom: 1px solid var(--line); padding: 12px 0; }
summary { color: var(--dim); cursor: pointer; margin-top: 4px; }
details pre { margin-top: 4px; }
</style>
