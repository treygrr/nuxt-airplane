<script setup lang="ts">
import { computed, onScopeDispose, reactive, ref, watch } from 'vue'
import { app, live, openFile } from './bridge'
import { declared, duration, template } from './format'
import FlowView from './FlowView.vue'
import { operation as picked } from './nav'

const operations = live(app => app.operations())
const search = ref('')
const tabs = ['Run', 'Data flow', 'Document'] as const
/** Stays as it is from one operation to the next. */
const tab = ref<typeof tabs[number]>('Run')

const groups = computed(() => {
  const wanted = search.value.trim().toLowerCase()
  const found = operations.value?.filter(o => o.name.toLowerCase().includes(wanted)) ?? []
  return (['query', 'mutation', 'subscription'] as const)
    .map(kind => ({ title: { query: 'Queries', mutation: 'Mutations', subscription: 'Subscriptions' }[kind], items: found.filter(o => o.kind === kind) }))
    .filter(g => g.items.length)
})
const operation = computed(() => operations.value?.find(o => o.name === picked.value) ?? groups.value[0]?.items[0])

/** What was typed and what came back, per operation. */
const forms = reactive<Record<string, { variables: string, running: boolean, result?: string, error?: string }>>({})
const form = computed(() => operation.value && forms[operation.value.name])
watch(operation, (o) => {
  if (o) forms[o.name] ??= { variables: template(o.source, o.local), running: false }
}, { immediate: true, flush: 'sync' })

let leave: (() => void) | undefined
const listening = ref<string>()
function stop() {
  leave?.()
  leave = undefined
  listening.value = undefined
}
onScopeDispose(stop)
// The app it listened through is gone.
watch(app, stop)

async function run() {
  const o = operation.value
  const f = form.value
  if (!o || !f || !app.value) return
  Object.assign(f, { result: undefined, error: undefined })
  let variables: unknown
  try {
    variables = JSON.parse(f.variables.trim() || '{}')
  }
  catch (error) {
    f.error = `The variables are not valid JSON: ${(error as Error).message}`
    return
  }
  try {
    if (o.kind === 'subscription') {
      stop()
      leave = app.value.listen(o.name, variables, (event) => {
        f.result = event
      })
      listening.value = o.name
      return
    }
    f.running = true
    f.result = await app.value.run(o.name, variables)
  }
  catch (error) {
    // Of the app's window, so not an `Error` of this one.
    f.error = (error as Error | undefined)?.message ?? String(error)
  }
  finally {
    f.running = false
  }
}
</script>

<template>
  <div class="split">
    <div>
      <div class="bar">
        <input
          v-model="search"
          type="search"
          aria-label="Find an operation"
          placeholder="Find an operation"
          style="width: 100%"
        >
      </div>
      <section
        v-for="group in groups"
        :key="group.title"
      >
        <h3 style="padding: 0 12px">
          {{ group.title }}
        </h3>
        <button
          v-for="o in group.items"
          :key="o.name"
          class="item"
          :aria-current="o === operation"
          @click="picked = o.name"
        >
          <div class="cut">
            {{ o.name }}
          </div>
          <div class="row hooks">
            <span
              v-for="hook in o.hooks.filter(h => h.on)"
              :key="hook.name"
              class="tag"
            >{{ hook.name }}</span>
            <span
              v-if="o.note"
              class="warn"
              :title="o.note.text"
            >no {{ o.note.missing }}</span>
          </div>
        </button>
      </section>
      <p
        v-if="!groups.length"
        class="empty"
      >
        {{ search ? 'Nothing by that name.' : 'The app has no GraphQL operations yet.' }}
      </p>
    </div>

    <div
      v-if="operation && form"
      class="detail"
    >
      <div class="row">
        <h2>{{ operation.name }}</h2>
        <span class="dim">{{ operation.kind }}</span>
      </div>
      <button
        v-if="operation.file"
        class="link mono"
        title="Open in the editor"
        @click="openFile(operation.file.file)"
      >
        {{ operation.file.label }}
      </button>
      <div
        class="row"
        style="margin-top: 8px"
      >
        <span
          v-for="hook in operation.hooks"
          :key="hook.name"
          class="tag"
          :class="{ off: !hook.on }"
          :title="hook.on ? 'The handler has it' : 'The handler does not have it'"
        >{{ hook.on ? hook.name : `no ${hook.name}` }}</span>
      </div>
      <p
        v-if="operation.note"
        class="notice"
      >
        {{ operation.note.text }}
      </p>
      <p
        v-if="operation.reads"
        class="dim"
      >
        <code>read</code> ran {{ operation.reads.times }} times on this page, last in {{ duration(operation.reads.ms) }}.
        <span
          v-if="operation.reads.error"
          class="bad"
        >It threw: {{ operation.reads.error }}</span>
      </p>

      <div
        class="tabs"
        role="tablist"
      >
        <button
          v-for="t in tabs"
          :key="t"
          role="tab"
          :aria-selected="tab === t"
          @click="tab = t"
        >
          {{ t }}
        </button>
      </div>

      <div
        v-if="tab === 'Run'"
        role="tabpanel"
      >
        <h3>Variables</h3>
        <p
          v-if="declared(operation.source).length"
          class="dim mono"
        >
          {{ declared(operation.source).map(v => `${v.name}: ${v.type}`).join(', ') }}
        </p>
        <textarea
          v-model="form.variables"
          aria-label="Variables, as JSON"
          spellcheck="false"
          @keydown.ctrl.enter="run"
          @keydown.meta.enter="run"
        />
        <p
          v-if="operation.kind === 'mutation'"
          class="notice"
        >
          This is the real thing: it goes through the app's queue and changes data on the server.
        </p>
        <p class="row">
          <button
            class="main"
            :disabled="form.running"
            @click="run"
          >
            {{ { query: 'Run query', mutation: 'Run mutation', subscription: 'Subscribe' }[operation.kind] }}
          </button>
          <button
            v-if="listening === operation.name"
            @click="stop"
          >
            Unsubscribe
          </button>
          <span
            v-if="form.running"
            class="dim"
          >Running</span>
          <span
            v-else-if="listening === operation.name"
            class="dim"
          >Listening: the latest event shows here</span>
        </p>
        <p
          v-if="form.error"
          class="bad"
          role="alert"
        >
          {{ form.error }}
        </p>
        <pre v-if="form.result">{{ form.result }}</pre>
      </div>
      <FlowView
        v-else-if="tab === 'Data flow'"
        role="tabpanel"
        :operation="operation"
      />
      <pre
        v-else
        class="document"
        role="tabpanel"
      >{{ operation.source }}</pre>
    </div>
  </div>
</template>

<style scoped>
.hooks { font-size: 11px; gap: 4px; }
.tabs { border-bottom: 1px solid var(--line); display: flex; gap: 4px; margin: 16px 0 12px; }
.tabs button { background: none; border: 0; border-bottom: 2px solid transparent; border-radius: 0; color: var(--dim); margin-bottom: -1px; padding: 6px 10px; }
.tabs button:hover { color: var(--text); }
.tabs button[aria-selected="true"] { border-color: var(--accent); color: var(--text); font-weight: 600; }
.document { max-height: none; }
</style>
