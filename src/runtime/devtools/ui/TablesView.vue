<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { TableRow } from '../bridge'
import { live } from './bridge'
import { table as picked } from './nav'
import { brief, json } from './format'

const PAGE = 50

const tables = live(app => app.tables())
const offset = ref(0)
const opened = ref<string>()
const table = computed(() => tables.value?.find(t => t.name === picked.value) ?? tables.value?.find(t => !t.own) ?? tables.value?.[0])
const groups = computed(() => [
  { title: 'App tables', items: tables.value?.filter(t => !t.own) ?? [] },
  { title: 'Module tables', items: tables.value?.filter(t => t.own) ?? [] },
].filter(g => g.items.length))

const name = computed(() => table.value?.name)
watch(name, () => {
  offset.value = 0
  opened.value = undefined
})
const page = live(async app => (name.value ? { of: name.value, ...await app.rows(name.value, offset.value, PAGE) } : undefined), () => [name.value, offset.value])
const rows = computed(() => (page.value?.of === name.value ? page.value?.rows ?? [] : []))
// Rows went while the last page was open.
watch(page, (p) => {
  if (p && p.of === name.value && offset.value && offset.value >= p.total) offset.value = Math.max(0, offset.value - PAGE)
})

const fields = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : value === undefined ? {} : { value })
const columns = computed(() => [...new Set(rows.value.flatMap(row => [...Object.keys(fields(row.shown)), ...Object.keys(fields(row.server))]))])

function cell(row: TableRow, column: string) {
  const shown = fields(row.shown)[column]
  const server = fields(row.server)[column]
  const differs = row.shown !== undefined && row.server !== undefined && json(shown) !== json(server)
  return { shown: row.shown === undefined ? server : shown, server, differs }
}

const what = (row: TableRow) => (!row.changed ? '' : row.shown === undefined ? 'deleted here' : row.server === undefined ? 'created here' : 'changed here')
</script>

<template>
  <div class="split tables">
    <div>
      <section
        v-for="group in groups"
        :key="group.title"
      >
        <h3 style="padding: 0 12px">
          {{ group.title }}
        </h3>
        <button
          v-for="t in group.items"
          :key="t.name"
          class="item row"
          style="display: flex"
          :aria-current="t === table"
          @click="picked = t.name"
        >
          <span class="grow cut">{{ t.name }}</span>
          <span
            v-if="t.changed"
            class="warn"
            title="Rows an unsent change touched"
          >{{ t.changed }} changed</span>
          <span class="dim">{{ t.count }}</span>
        </button>
      </section>
    </div>

    <div v-if="table">
      <div class="bar row">
        <h2>{{ table.name }}</h2>
        <code class="dim grow cut">{{ table.schema }}</code>
        <template v-if="page && page.total > PAGE">
          <button
            :disabled="!offset"
            @click="offset -= PAGE"
          >
            Previous
          </button>
          <span class="dim">{{ offset + 1 }} to {{ Math.min(offset + PAGE, page.total) }} of {{ page.total }}</span>
          <button
            :disabled="offset + PAGE >= page.total"
            @click="offset += PAGE"
          >
            Next
          </button>
        </template>
      </div>
      <table v-if="rows.length">
        <thead>
          <tr>
            <th>Key</th>
            <th
              v-for="column in columns"
              :key="column"
            >
              {{ column }}
            </th>
          </tr>
        </thead>
        <tbody>
          <template
            v-for="row in rows"
            :key="json(row.key)"
          >
            <tr :class="{ changed: row.changed, gone: row.shown === undefined }">
              <td>
                <button
                  class="link mono"
                  :aria-expanded="opened === json(row.key)"
                  @click="opened = opened === json(row.key) ? undefined : json(row.key)"
                >
                  {{ brief(row.key, 40) }}
                </button>
                <div
                  v-if="row.changed"
                  class="warn"
                >
                  {{ what(row) }}
                </div>
              </td>
              <td
                v-for="column in columns"
                :key="column"
                class="mono"
              >
                {{ brief(cell(row, column).shown, 60) }}
                <div
                  v-if="cell(row, column).differs"
                  class="dim"
                >
                  server: {{ brief(cell(row, column).server, 60) || 'not set' }}
                </div>
              </td>
            </tr>
            <tr v-if="opened === json(row.key)">
              <td :colspan="columns.length + 1">
                <div class="versions">
                  <div>
                    <h3>On screen</h3>
                    <pre>{{ row.shown === undefined ? 'Deleted' : json(row.shown, 2) }}</pre>
                  </div>
                  <div v-if="row.changed">
                    <h3>On the server</h3>
                    <pre>{{ row.server === undefined ? 'Not there yet' : json(row.server, 2) }}</pre>
                  </div>
                </div>
              </td>
            </tr>
          </template>
        </tbody>
      </table>
      <p
        v-else-if="page"
        class="empty"
      >
        No rows.
      </p>
    </div>
  </div>
</template>

<style scoped>
.tables { grid-template-columns: 220px 1fr; }
table { border-collapse: collapse; }
th, td { border-bottom: 1px solid var(--line); max-width: 420px; padding: 4px 12px; text-align: left; vertical-align: top; }
th { color: var(--dim); font-size: 12px; font-weight: 600; }
td.mono, td .link { white-space: nowrap; }
td[colspan] { max-width: none; }
.changed { background: var(--changed); }
.gone .mono { text-decoration: line-through; }
.versions { display: flex; flex-wrap: wrap; gap: 16px; }
.versions > div { flex: 1; min-width: 260px; }
</style>
