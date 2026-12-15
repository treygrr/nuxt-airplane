<script setup lang="ts">
// How an operation's data goes: the server, the hooks, the tables and the
// app, left to right, with an arrow for each way something is written or read.
import { computed, onScopeDispose, ref, watch } from 'vue'
import type { OperationInfo } from '../bridge'
import type { Flow, FlowLink } from '../flow'
import { live } from './bridge'
import { openTable, operation as picked } from './nav'

const props = defineProps<{ operation: OperationInfo }>()

const answer = live(async app => ({ of: props.operation.name, flow: await app.flow(props.operation.name) }), () => props.operation.name)
const flow = computed<Flow | undefined>(() => (answer.value?.of === props.operation.name ? answer.value.flow : undefined))

// ---------------------------------------------------------------------------
// Layout: five columns, each centered on the tallest
// ---------------------------------------------------------------------------

const WIDTHS = [60, 88, 132, 88, 60]
const HEIGHT = 46
const ROW = 60
const PAD = 8

interface Node { id: string, kind: 'end' | 'hook' | 'table', label: string, sub?: string, off?: boolean, x: number, y: number, w: number }
interface Edge { from: string, to: string, use: 'read' | 'write' | 'plain', seen: boolean, path: string }

/** As wide as there is room for: the arrows give way first. */
const box = ref<HTMLElement>()
const room = ref(0)
const gap = computed(() => Math.min(72, Math.max(28, (room.value - WIDTHS.reduce((a, b) => a + b)) / 4)))
const observer = new ResizeObserver(([entry]) => {
  room.value = Math.floor(entry!.contentRect.width)
})
watch(box, (el, old) => {
  if (old) observer.unobserve(old)
  if (el) observer.observe(el)
})
onScopeDispose(() => observer.disconnect())

const mutation = computed(() => props.operation.kind === 'mutation')

const graph = computed(() => {
  const f = flow.value
  if (!f) return
  const hook = (name: string): Omit<Node, 'x' | 'y' | 'w'> => {
    const h = f.hooks.find(h => h.name === name)!
    return { id: `hook:${name}`, kind: 'hook', label: name, off: !h.on, sub: !h.on ? 'not there' : h.resolves ? 'gives real ids' : undefined }
  }
  const end = (id: string, label: string, sub?: string) => ({ id, kind: 'end' as const, label, sub })
  const tables = f.tables.map(t => ({ id: `table:${t.name}`, kind: 'table' as const, label: t.name }))
  // On a mutation's left, what runs before it is sent; those that touch no table only when there is nothing else.
  const before = ['describe', 'apply', 'revert'].filter(name => name === 'apply' || f.links.some(l => l.hook === name))
  const columns: Omit<Node, 'x' | 'y' | 'w'>[][] = mutation.value
    ? [[end('app', 'App', 'mutate()')], before.map(hook), tables, [hook('reconcile')], [end('server', 'Server')]]
    : [[end('server', 'Server')], [hook('store')], tables, [hook('read')], [end('app', 'App')]]

  const tallest = Math.max(...columns.map(c => c.length))
  const height = PAD * 2 + tallest * ROW - (ROW - HEIGHT)
  const nodes = new Map<string, Node>()
  let x = 0
  columns.forEach((column, i) => {
    const top = (height - (column.length * ROW - (ROW - HEIGHT))) / 2
    column.forEach((node, n) => nodes.set(node.id, { ...node, x, y: top + n * ROW, w: WIDTHS[i]! }))
    x += WIDTHS[i]! + gap.value
  })

  /** From side to side, moved down a little when the same two have an arrow the other way. */
  function edge(from: string, to: string, use: Edge['use'], seen: boolean, shift = 0): Edge {
    const a = nodes.get(from)!
    const b = nodes.get(to)!
    const right = a.x < b.x
    const [x1, x2] = right ? [a.x + a.w, b.x - 3] : [a.x, b.x + b.w + 3]
    const [y1, y2] = [a.y + HEIGHT / 2 + shift, b.y + HEIGHT / 2 + shift]
    const bend = (x2 - x1) / 2
    return { from, to, use, seen, path: `M${x1} ${y1} C${x1 + bend} ${y1} ${x2 - bend} ${y2} ${x2} ${y2}` }
  }
  const edges: Edge[] = []
  for (const { hook, table, read, write, seen } of f.links) {
    if (!nodes.has(`hook:${hook}`)) continue
    const shift = read && write ? 5 : 0
    if (write) edges.push(edge(`hook:${hook}`, `table:${table}`, 'write', seen, -shift))
    if (read) edges.push(edge(`table:${table}`, `hook:${hook}`, 'read', seen, shift))
  }
  const on = (name: string) => f.hooks.some(h => h.name === name && h.on)
  if (mutation.value) {
    for (const name of before) if (on(name)) edges.push(edge('app', `hook:${name}`, 'plain', true))
    if (on('reconcile')) edges.push(edge('server', 'hook:reconcile', 'plain', true))
  }
  else {
    if (on('store')) edges.push(edge('server', 'hook:store', 'plain', true))
    if (on('read')) edges.push(edge('hook:read', 'app', 'plain', true))
  }
  return { nodes: [...nodes.values()], edges, width: x - gap.value, height }
})

/** Pointed at: its arrows stay, the rest steps back. */
const hot = ref<string>()
const faded = (edge: Edge) => !!hot.value && edge.from !== hot.value && edge.to !== hot.value

// ---------------------------------------------------------------------------
// The same in words
// ---------------------------------------------------------------------------

const list = (names: string[]) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0])

function said(links: FlowLink[]) {
  const written = links.filter(l => l.write).map(l => l.table)
  const read = links.filter(l => l.read).map(l => l.table)
  return [written.length && `writes ${list(written)}`, read.length && `reads ${list(read)}`].filter(Boolean).join(' and ')
}
const sentences = computed(() => flow.value?.hooks.filter(h => h.on).flatMap((h) => {
  const links = flow.value!.links.filter(l => l.hook === h.name)
  return links.length ? [{ hook: h.name, text: `${said(links)}.` }] : []
}) ?? [])
const unseen = computed(() => flow.value?.links.some(l => !l.seen))

const by = (others: Flow['tables'][number]['others'], which: (o: Flow['tables'][number]['others'][number]) => unknown) => others.filter(which)
const uses = computed(() => flow.value?.tables.map(t => ({
  name: t.name,
  groups: [
    { title: 'Filled by', items: by(t.others, o => o.write && o.kind !== 'mutation') },
    { title: 'Changed by', items: by(t.others, o => o.write && o.kind === 'mutation') },
    { title: 'Read by', items: by(t.others, o => o.read && o.kind !== 'mutation') },
  ].filter(g => g.items.length),
})) ?? [])
</script>

<template>
  <div v-if="graph && flow">
    <div
      ref="box"
      class="scroll"
    >
      <div
        class="graph"
        :style="{ width: `${graph.width}px`, height: `${graph.height}px` }"
      >
        <svg
          :width="graph.width"
          :height="graph.height"
          aria-hidden="true"
        >
          <defs>
            <marker
              v-for="use in ['read', 'write', 'plain']"
              :id="`arrow-${use}`"
              :key="use"
              :class="use"
              viewBox="0 0 8 8"
              refX="7"
              refY="4"
              markerWidth="8"
              markerHeight="8"
              markerUnits="userSpaceOnUse"
              orient="auto"
            >
              <path d="M0 0 8 4 0 8z" />
            </marker>
          </defs>
          <path
            v-for="edge in graph.edges"
            :key="`${edge.from} ${edge.to} ${edge.use}`"
            class="edge"
            :class="[edge.use, { unseen: !edge.seen, faded: faded(edge) }]"
            :d="edge.path"
            :marker-end="`url(#arrow-${edge.use})`"
          />
        </svg>
        <component
          :is="node.kind === 'table' ? 'button' : 'div'"
          v-for="node in graph.nodes"
          :key="node.id"
          class="node"
          :class="[node.kind, { off: node.off }]"
          :style="{ left: `${node.x}px`, top: `${node.y}px`, width: `${node.w}px`, height: `${HEIGHT}px` }"
          :title="node.kind === 'table' ? `Open ${node.label} in Tables` : undefined"
          @click="node.kind === 'table' && openTable(node.label)"
          @mouseenter="hot = node.id"
          @mouseleave="hot = undefined"
          @focus="hot = node.id"
          @blur="hot = undefined"
        >
          <span class="cut">{{ node.label }}</span>
          <small
            v-if="node.sub"
            class="dim"
          >{{ node.sub }}</small>
        </component>
        <p
          v-if="!flow.tables.length"
          class="none dim"
          :style="{ left: `${WIDTHS[0]! + WIDTHS[1]! + gap * 2}px`, width: `${WIDTHS[2]}px` }"
        >
          No tables
        </p>
      </div>
    </div>

    <p class="row legend">
      <span class="write">Writes</span>
      <span class="read">Reads</span>
      <span
        v-if="unseen"
        class="unseen"
      >In the code, not seen to happen yet</span>
    </p>
    <p v-if="sentences.length">
      <template
        v-for="s in sentences"
        :key="s.hook"
      >
        <code>{{ s.hook }}</code> {{ s.text }}{{ ' ' }}
      </template>
    </p>

    <template v-if="uses.some(t => t.groups.length)">
      <h3>Who else uses these tables</h3>
      <dl>
        <template
          v-for="t in uses"
          :key="t.name"
        >
          <dt>
            <button
              class="link"
              @click="openTable(t.name)"
            >
              {{ t.name }}
            </button>
          </dt>
          <dd>
            <div
              v-for="group in t.groups"
              :key="group.title"
              class="row"
            >
              <span class="dim">{{ group.title }}</span>
              <button
                v-for="o in group.items"
                :key="o.name"
                class="link"
                @click="picked = o.name"
              >
                {{ o.name }}
              </button>
            </div>
            <span
              v-if="!t.groups.length"
              class="dim"
            >Nothing else</span>
          </dd>
        </template>
      </dl>
    </template>
  </div>
</template>

<style scoped>
.read { --use: #3b9eff; }
.write { --use: #f0843c; }
.plain { --use: var(--dim); }

.scroll { overflow-x: auto; }
.graph { margin: 0 auto; position: relative; }
svg { inset: 0; position: absolute; }
marker path { fill: var(--use); }
.edge { fill: none; stroke: var(--use); stroke-width: 2; transition: opacity .12s; }
.edge.plain { stroke-width: 1.5; }
.edge.unseen { stroke-dasharray: 5 4; }
.edge.faded { opacity: .15; }

.node { align-items: center; background: var(--bg); border: 1px solid var(--line); border-radius: 8px; display: flex; flex-direction: column; justify-content: center; line-height: 1.3; padding: 0 8px; position: absolute; text-align: center; }
.node .cut { max-width: 100%; }
.node small { font-size: 11px; white-space: nowrap; }
.hook { background: var(--raised); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
.hook small { font-family: system-ui, sans-serif; }
.table { border-color: var(--dim); font-weight: 600; }
.end { border-color: transparent; font-weight: 600; }
.end small { font-weight: 400; }
.off { background: none; border-style: dashed; color: var(--dim); }
.none { margin: 0; position: absolute; text-align: center; top: calc(50% - 10px); }

.legend { font-size: 12px; gap: 16px; }
.legend span::before { border-top: 2px solid var(--use, var(--dim)); content: ''; display: inline-block; margin-right: 6px; vertical-align: middle; width: 20px; }
.legend .unseen::before { border-top-style: dashed; }

dl { display: grid; gap: 8px 16px; grid-template-columns: auto 1fr; margin: 0; }
dd { margin: 0; }
dd .row { gap: 2px 10px; }
</style>
