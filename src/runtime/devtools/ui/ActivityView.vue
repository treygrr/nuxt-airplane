<script setup lang="ts">
import { computed, ref } from 'vue'
import type { ActivityEntry, ActivityStatus } from '../activity'
import { app, live } from './bridge'
import { brief, clock, duration, json } from './format'

const entries = live(app => app.activity())
/** What can be shown, and the class each has its color by. */
const filters = { all: 'Everything', query: 'Queries', mutation: 'Mutations', subscription: 'Subscriptions', failed: 'Failed' }
const kind = ref<keyof typeof filters>('all')
const picked = ref<number>()

/** A failure stands out from its kind, which its badge still names. */
const colorOf = (e: ActivityEntry) => (e.status === 'failed' ? 'failed' : e.kind)

const shown = computed(() => entries.value?.filter(e => kind.value === 'all' || colorOf(e) === kind.value || e.kind === kind.value) ?? [])
const entry = computed(() => entries.value?.find(e => e.id === picked.value) ?? shown.value[0])
const answer = computed(() => entry.value && app.value?.answer(entry.value.id))

const tones: Partial<Record<ActivityStatus, string>> = { 'done': 'good', 'queued': 'warn', 'failed': 'bad', 'rolled back': 'dim', 'merged': 'dim' }
</script>

<template>
  <div class="split">
    <div>
      <div class="bar row">
        <div
          class="pick grow"
          :class="kind"
        >
          <span class="swatch" />
          <select
            v-model="kind"
            aria-label="Show"
          >
            <option
              v-for="(label, value) in filters"
              :key="value"
              :value="value"
              :class="value"
            >
              {{ label }}
            </option>
          </select>
        </div>
        <button @click="app?.clearActivity()">
          Clear
        </button>
      </div>
      <button
        v-for="e in shown"
        :key="e.id"
        class="item"
        :class="colorOf(e)"
        :aria-current="e === entry"
        @click="picked = e.id"
      >
        <div class="row">
          <span class="badge">{{ e.kind }}</span>
          <span class="grow cut">{{ e.name }}</span>
          <span :class="tones[e.status]">{{ e.status }}</span>
        </div>
        <div class="dim cut">
          {{ clock(e.at) }} <span class="mono">{{ brief(e.variables) }}</span>
        </div>
      </button>
      <p
        v-if="!shown.length"
        class="empty"
      >
        Nothing yet. What the app asks, stores and sends from here on is listed as it happens.
      </p>
    </div>

    <div
      v-if="entry"
      class="detail"
    >
      <div
        class="row"
        :class="colorOf(entry)"
      >
        <span class="badge">{{ entry.kind }}</span>
        <h2>{{ entry.name }}</h2>
        <span :class="tones[entry.status]">{{ entry.status }}</span>
        <span
          v-if="entry.mutation !== undefined"
          class="dim"
        >#{{ entry.mutation }}</span>
      </div>

      <h3>What happened</h3>
      <ol>
        <li
          v-for="(step, i) in entry.steps"
          :key="i"
          :class="{ hook: step.hook }"
        >
          <span class="mono dim">{{ clock(step.at) }}</span>
          <div>
            <component :is="step.hook ? 'code' : 'span'">
              {{ step.label }}
            </component>
            <span
              v-if="step.times"
              class="dim"
            > × {{ step.times }}</span>
            <span
              v-if="step.detail"
              class="dim"
            >, {{ step.detail }}</span>
            <div
              v-if="step.error"
              class="bad"
            >
              {{ step.error }}
            </div>
          </div>
          <span class="mono dim">{{ step.ms === undefined && entry.status !== 'running' ? '' : duration(step.ms) }}</span>
        </li>
      </ol>

      <template v-if="entry.variables !== undefined">
        <h3>Variables</h3>
        <pre>{{ json(entry.variables, 2) }}</pre>
      </template>
      <template v-if="answer">
        <h3>Answer</h3>
        <pre>{{ answer }}</pre>
      </template>
    </div>
  </div>
</template>

<style scoped>
/* One color per kind: full on the badges, a tint of it behind. */
.all, .cache { --kind: #a3abb6; }
.query { --kind: #3b9eff; }
.mutation { --kind: #c084fc; }
.subscription { --kind: #2dd4bf; }
.failed { --kind: #ff6b6b; }

.badge { background: var(--kind); border-radius: 4px; color: #111; font-size: 11px; font-weight: 600; padding: 0 6px; }
.item { background: color-mix(in srgb, var(--kind) 14%, var(--bg)); }
.item:hover { background: color-mix(in srgb, var(--kind) 22%, var(--bg)); }
.item[aria-current="true"] { background: color-mix(in srgb, var(--kind) 30%, var(--bg)); box-shadow: inset 3px 0 var(--kind); }
.item[aria-current="true"] .dim { color: inherit; }

.pick { position: relative; }
.swatch, option::before { background: var(--kind); border-radius: 3px; height: 12px; width: 12px; }
.swatch { left: 10px; pointer-events: none; position: absolute; top: calc(50% - 6px); }
select { background: color-mix(in srgb, var(--kind) 30%, var(--bg)); border-color: var(--kind); padding-left: 30px; width: 100%; }
option { background: color-mix(in srgb, var(--kind) 14%, var(--bg)); color: var(--text); }
option:checked { background: color-mix(in srgb, var(--kind) 30%, var(--bg)); }

/* Where the browser lets a list be styled, its items get their badge too. */
@supports (appearance: base-select) {
  select, ::picker(select) { appearance: base-select; }
  ::picker(select) { background: var(--bg); border: 1px solid var(--line); border-radius: 6px; }
  option { gap: 8px; padding: 5px 10px; }
  option:hover, option:focus-visible { background: color-mix(in srgb, var(--kind) 30%, var(--bg)); }
  option::before { content: ''; }
  option::checkmark { display: none; }
}

ol { list-style: none; margin: 0; padding: 0; }
li { border-bottom: 1px solid var(--line); display: grid; gap: 12px; grid-template-columns: auto 1fr auto; padding: 4px 0; }
.hook > div { padding-left: 16px; }
</style>
