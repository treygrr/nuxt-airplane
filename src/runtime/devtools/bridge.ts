// Development only. What the DevTools tab can see and do.
//
// The tab is a page of its own in a frame of the app's, with its own copy of
// Vue, so nothing reactive crosses. It finds this object on the app's
// window, asks, and is told when there may be something new.

import { Dexie } from 'dexie'
import { watch } from 'vue'
import type { AirplaneClient } from '../client'
import { BOOKKEEPING_TABLES, MODULE_STORES } from '../db'
import { heldBack, queryKey, readQueryTableMap } from '../helpers'
import type { MutationRow, OperationDocument } from '../types'
import type { Port } from '../worker'
import { createActivity } from './activity'
import { createFlow } from './flow'
import { MUTATION_HOOKS, QUERY_HOOKS, messageOf, traceHandlers, type Collected, type HookRun } from './trace'

/** The name on `window` the tab looks for. */
export const BRIDGE = '__NUXT_AIRPLANE__'

/** At most one "something changed" per this many milliseconds. */
const TELL_EVERY = 150

export interface HandlerFile {
  file: string
  /** Relative to the app. */
  label: string
}

export interface HandlerNote {
  /** The hook, or `handler` when there is none at all. */
  missing: string
  text: string
}

export interface OperationInfo {
  name: string
  kind: OperationDocument['kind']
  source: string
  file?: HandlerFile
  /** Every hook this kind of handler can have, and whether this one has it. */
  hooks: { name: string, on: boolean }[]
  /** What follows from the hooks it does not have. */
  note?: HandlerNote
  local?: Record<string, unknown>
  reads?: { times: number, ms: number, error?: string }
}

export interface QueueItem extends MutationRow {
  /** Waits on one that failed. */
  held: boolean
  /** How many would be dropped with it, at most. */
  dependents: number
}

export interface TableRow {
  key: unknown
  /** As the app shows it; not there when a queued mutation deleted it. */
  shown?: unknown
  /** Whether a queued mutation changed it. */
  changed: boolean
  /** As the server has it, for a changed row; not there for one a queued mutation created. */
  server?: unknown
}

const text = (value: unknown) => {
  const json = JSON.stringify(value, null, 2) ?? String(value)
  return json.length > 50_000 ? `${json.slice(0, 50_000)}\n… cut off: ${json.length.toLocaleString()} characters` : json
}

/** What follows from a handler's missing hooks, where that tends to surprise. */
export function noteOn(kind: OperationDocument['kind'], has: (hook: string) => boolean): HandlerNote | undefined {
  if (kind === 'query') {
    if (!has('store') && !has('read')) return { missing: 'handler', text: 'Asked of the server each time, with nothing to show offline.' }
    if (!has('read')) return { missing: 'read', text: 'Without `read`, the answer is stored but the query itself shows nothing offline.' }
    if (!has('store')) return { missing: 'store', text: 'Without `store`, it only reads what other queries put in the tables.' }
  }
  if (kind === 'mutation' && !has('apply')) return { missing: 'apply', text: 'Without `apply`, the change does not show until the server has it.' }
  if (kind === 'subscription' && !has('store')) return { missing: 'store', text: 'Without `store`, events are handed to the component and not kept.' }
}

export function createDevtools({ documents, files = {}, worker }: { documents: Record<string, OperationDocument>, files?: Record<string, HandlerFile>, worker?: Port }) {
  let client: AirplaneClient | undefined
  let handlers: Collected | undefined
  const listeners = new Set<() => void>()
  let telling: ReturnType<typeof setTimeout> | undefined
  function tell() {
    if (!listeners.size) return
    telling ??= setTimeout(() => {
      telling = undefined
      for (const listener of [...listeners]) {
        try {
          listener()
        }
        catch {
          // A tab that has been closed.
          listeners.delete(listener)
        }
      }
    }, TELL_EVERY)
  }

  const handlerOf = (name: string) => {
    const all = { ...handlers?.queryHandlers, ...handlers?.subscriptionHandlers, ...handlers?.mutationHandlers } as Record<string, Record<string, unknown> | undefined>
    return all[name]
  }
  // `store: 'result'` brings a `read` of its own.
  const has = (name: string, hook: string) => {
    const handler = handlerOf(name)
    return !!handler?.[hook] || (hook === 'read' && handler?.store === 'result')
  }

  const activity = createActivity({
    documents,
    has,
    changed: tell,
    pending: () => client?.state.pending ?? [],
    stored: async (name, variables) => (await client?.db.queries.get(queryKey(name, variables)))?.rows,
  })

  const flow = createFlow({ documents, handlerOf })
  function heard(run: HookRun) {
    flow.heard(run)
    activity.hook(run)
  }

  // The hooks that ran in the worker. A message without `trace` is an answer to the page, and not for here.
  worker?.addEventListener('message', ({ data }) => {
    const { trace } = data as { trace?: HookRun }
    if (trace) heard(trace)
  })

  /** What the tab gets to see and do. */
  function bridge(client: AirplaneClient) {
    const { state, db } = client

    async function rowsOf(table: string, offset: number, limit: number): Promise<{ total: number, rows: TableRow[] }> {
      const t = db.table(table)
      const layered = !(table in MODULE_STORES)
      // Deleted here and not on the server: first, as they are in no table.
      const base = layered ? await db.base.where('[table+key]').between([table, Dexie.minKey], [table, Dexie.maxKey]).toArray() : []
      const deleted: TableRow[] = []
      for (const entry of base) if (!entry.absent && await t.get(entry.key) === undefined) deleted.push({ key: entry.key, changed: true, server: entry.row })
      const changed = new Map(base.map(entry => [JSON.stringify(entry.key), entry]))
      const rows: TableRow[] = deleted.slice(offset, offset + limit)
      const from = Math.max(0, offset - deleted.length)
      const room = limit - rows.length
      if (room > 0) {
        const keys = await t.toCollection().offset(from).limit(room).primaryKeys()
        const values = await t.bulkGet(keys)
        keys.forEach((key, i) => {
          const entry = changed.get(JSON.stringify(key))
          rows.push({ key, shown: values[i], changed: !!entry, ...(entry && !entry.absent && { server: entry.row }) })
        })
      }
      return { total: deleted.length + await t.count(), rows }
    }

    return {
      onChange(listener: () => void) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },

      state: () => ({
        online: state.online,
        forcedOffline: state.forcedOffline,
        networkOnline: state.networkOnline,
        syncing: state.syncing,
        pending: state.pending.length,
        failed: client.failed.value.length,
        lastError: state.lastError,
        retryAt: state.retryAt,
      }),
      goOffline: () => client.goOffline(),
      goOnline: () => client.goOnline(),
      sync: () => client.sync(),

      operations: (): OperationInfo[] => Object.values(documents).map(({ name, kind, source }) => ({
        name,
        kind,
        source,
        file: files[name],
        hooks: (kind === 'mutation' ? MUTATION_HOOKS : QUERY_HOOKS).map(hook => ({ name: hook, on: has(name, hook) })),
        note: noteOn(kind, hook => has(name, hook)),
        local: handlerOf(name)?.local as Record<string, unknown> | undefined,
        reads: activity.reads[name],
      })).sort((a, b) => a.name.localeCompare(b.name)),

      /** Which tables the hooks of an operation read and write. */
      flow: async (name: string) => flow.flow(name, db.tables.map(t => t.name), await readQueryTableMap(db)),

      /** Runs an operation as the app would: a query through its handler, a mutation through the queue. */
      async run(name: string, variables: unknown): Promise<string> {
        if (documents[name]?.kind === 'mutation') {
          const row = await client.enqueue(name, variables)
          return `Queued as #${row.id}: ${row.description}`
        }
        if (!state.online) throw new Error('Offline: nothing was asked of the server.')
        return text(await client.fetchQuery(name, variables))
      },

      /** Follows a subscription until the returned function is called. */
      listen(name: string, variables: unknown, hear: (event: string) => void) {
        const { server, key } = client.splitQuery(name, variables)
        const joined = client.subscriptions.join(name, key, server, event => hear(text(event)))
        const stop = watch(joined.status, ({ error, ended }) => {
          if (error || ended) hear(error ? messageOf(error) : 'The server has no more to send.')
        }, { immediate: true, deep: true })
        return () => {
          stop()
          joined.leave()
        }
      },

      activity: () => activity.list(),
      answer(id: number) {
        const answer = activity.answer(id)
        return answer === undefined ? undefined : text(answer)
      },
      clearActivity: () => activity.clear(),

      queue(): QueueItem[] {
        const held = heldBack(state.pending)
        return state.pending.map(row => ({
          ...JSON.parse(JSON.stringify(row)) as MutationRow,
          held: row.status === 'pending' && held.has(row.id),
          dependents: client.dependents(row.id).length,
        }))
      },
      retry: (id: number) => client.retry(id),
      rollback: async (id: number) => (await client.rollback(id)).length,

      tables: () => Promise.all(db.tables.map(async t => ({
        name: t.name,
        /** One of the module's own. */
        own: BOOKKEEPING_TABLES.has(t.name) || t.name in MODULE_STORES,
        count: await t.count(),
        changed: t.name in MODULE_STORES ? 0 : await db.base.where('[table+key]').between([t.name, Dexie.minKey], [t.name, Dexie.maxKey]).count(),
        schema: [t.schema.primKey.src, ...t.schema.indexes.map(i => i.src)].join(', '),
      }))),
      rows: rowsOf,
    }
  }

  return {
    tap: { engine: activity.engine, request: activity.request },

    /** The handlers, with every hook that runs on the page reporting it. */
    trace(collected: Collected): Collected {
      handlers = collected
      return traceHandlers(collected, heard)
    },

    attach(created: AirplaneClient) {
      client = created
      watch(() => [created.state.online, created.state.forcedOffline, created.state.syncing, created.state.pending, created.state.lastError, created.state.retryAt], tell)
      // Every commit to the database, also by the worker and by other tabs.
      Dexie.on('storagemutated', tell)
      const made = bridge(created)
      ;(window as unknown as Record<string, unknown>)[BRIDGE] = made
      return made
    },
  }
}

/** What the tab finds on the app's `window`. */
export type Bridge = ReturnType<ReturnType<typeof createDevtools>['attach']>
