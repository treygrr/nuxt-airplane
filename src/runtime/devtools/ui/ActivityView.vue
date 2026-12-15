<script setup lang="ts">
import { computed, ref } from 'vue'
import type { ActivityStatus } from '../activity'
import { app, live } from './bridge'
import { brief, clock, duration, json } from './format'

const entries = live(app => app.activity())
const kind = ref('')
const picked = ref<number>()

const shown = computed(() => entries.value?.filter(e => !kind.value || (kind.value === 'failed' ? e.status === 'failed' : e.kind === kind.value)) ?? [])
const entry = computed(() => entries.value?.find(e => e.id === picked.value) ?? shown.value[0])
const answer = computed(() => entry.value && app.value?.answer(entry.value.id))

const tones: Partial<Record<ActivityStatus, string>> = { 'done': 'good', 'queued': 'warn', 'failed': 'bad', 'rolled back': 'dim', 'merged': 'dim' }
</script>

<template>
  <div class="split">
    <div>
      <div class="bar row">
        <select
          v-model="kind"
          aria-label="Show"
          class="grow"
        >
          <option value="">
            Everything
          </option>
          <option value="query">
            Queries
          </option>
          <option value="mutation">
            Mutations
          </option>
          <option value="subscription">
            Subscriptions
          </option>
          <option value="failed">
            Failed
          </option>
        </select>
        <button @click="app?.clearActivity()">
          Clear
        </button>
      </div>
      <button
        v-for="e in shown"
        :key="e.id"
        class="item"
        :aria-current="e === entry"
        @click="picked = e.id"
      >
        <div class="row">
          <span class="grow cut">{{ e.name }}</span>
          <span :class="tones[e.status]">{{ e.status }}</span>
        </div>
        <div class="dim cut">
          {{ clock(e.at) }} {{ e.kind }} <span class="mono">{{ brief(e.variables) }}</span>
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
      <div class="row">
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
ol { list-style: none; margin: 0; padding: 0; }
li { border-bottom: 1px solid var(--line); display: grid; gap: 12px; grid-template-columns: auto 1fr auto; padding: 4px 0; }
.hook > div { padding-left: 16px; }
</style>
