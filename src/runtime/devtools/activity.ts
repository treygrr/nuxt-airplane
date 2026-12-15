// Development only. What the client did, one entry per operation.
//
// Every request and every write goes from the page through two functions: the
// requester and the engine (which may be in the worker). Wrapping those two
// sees it all, without the client knowing. What belongs together is found by
// what is passed along: the answer itself, the idempotency key, the row's id.

import type { Requester } from '../request'
import type { AirplaneEngine, MutationRow, OperationDocument } from '../types'
import { messageOf, type HookRun } from './trace'

export interface ActivityStep {
  label: string
  /** When it started, as a timestamp. */
  at: number
  /** Not there while it is under way. */
  ms?: number
  detail?: string
  error?: string
  /** A hook of a handler, run by the step before it that is not one. */
  hook?: boolean
  /** How often it ran in a row. */
  times?: number
}

export type ActivityStatus = 'running' | 'done' | 'queued' | 'failed' | 'merged' | 'rolled back'

export interface ActivityEntry {
  id: number
  kind: OperationDocument['kind'] | 'cache'
  name: string
  variables?: unknown
  at: number
  status: ActivityStatus
  steps: ActivityStep[]
  /** The outbox row of a queued mutation. */
  mutation?: number
}

export interface ActivityOptions {
  documents: Record<string, OperationDocument>
  /** The queue as it stands, for mutations an earlier session left. */
  pending: () => MutationRow[]
  /** The rows a query's fetch record lists, once it was stored. */
  stored?: (name: string, variables: unknown) => Promise<[string, unknown][] | undefined>
  /** Whether the handler of `name` has this hook. */
  has: (name: string, hook: string) => boolean
  changed: () => void
}

/** Entries kept, and of how many of those the answer. */
const MAX_ENTRIES = 200
const MAX_ANSWERS = 50

/** `Site × 3, Item`: the rows by table. */
export function countRows(rows: [string, unknown][] = []) {
  const counts = new Map<string, number>()
  for (const [table] of rows) counts.set(table, (counts.get(table) ?? 0) + 1)
  return [...counts].map(([table, n]) => (n > 1 ? `${table} × ${n}` : table)).join(', ')
}

/** As it is now: what a caller hands over may be reactive, and may change. */
function copy(value: unknown) {
  try {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value)) as unknown
  }
  catch {
    return String(value)
  }
}

export function createActivity(options: ActivityOptions) {
  const { changed } = options
  /** Newest last. */
  const entries: ActivityEntry[] = []
  const answers = new Map<number, unknown>()
  const byAnswer = new WeakMap<object, ActivityEntry>()
  const byKey = new Map<string, ActivityEntry>()
  const byMutation = new Map<number, ActivityEntry>()
  /** Engine calls under way: a hook that runs was run by one of them. */
  const calls: { entry: ActivityEntry, name: string }[] = []
  /** `read` runs on every change to its tables: counted, not listed. */
  const reads: Record<string, { times: number, ms: number, error?: string }> = {}
  let next = 1

  function forget(entry: ActivityEntry) {
    answers.delete(entry.id)
    if (entry.mutation !== undefined && byMutation.get(entry.mutation) === entry) byMutation.delete(entry.mutation)
    for (const [key, e] of byKey) if (e === entry) byKey.delete(key)
  }

  function open(kind: ActivityEntry['kind'], name: string, variables?: unknown, status: ActivityStatus = 'running') {
    const entry: ActivityEntry = { id: next++, kind, name, variables: copy(variables), at: Date.now(), status, steps: [] }
    entries.push(entry)
    while (entries.length > MAX_ENTRIES) forget(entries.shift()!)
    changed()
    return entry
  }

  /** Runs `work` as a step of `entry`. */
  async function during<T>(entry: ActivityEntry, label: string, work: () => Promise<T>): Promise<T> {
    const step: ActivityStep = { label, at: Date.now() }
    const started = performance.now()
    entry.steps.push(step)
    changed()
    try {
      return await work()
    }
    catch (error) {
      step.error = messageOf(error)
      throw error
    }
    finally {
      step.ms = performance.now() - started
      changed()
    }
  }

  /** The same for a call to the engine, whose hooks then count as its. */
  async function calling<T>(entry: ActivityEntry, label: string, work: () => Promise<T>): Promise<T> {
    const call = { entry, name: entry.name }
    calls.push(call)
    try {
      return await during(entry, label, work)
    }
    finally {
      calls.splice(calls.indexOf(call), 1)
    }
  }

  function hook(run: HookRun) {
    if (run.hook === 'read') {
      const read = reads[run.name] ??= { times: 0, ms: 0 }
      Object.assign(read, { times: read.times + 1, ms: run.ms, error: run.error })
      return changed()
    }
    const call = calls.findLast(c => c.name === run.name) ?? calls.at(-1)
    if (!call) return
    const { steps } = call.entry
    const label = call.name === run.name ? run.hook : `${run.hook} of ${run.name}, again`
    const last = steps.at(-1)
    // Putting a long queue back on runs the same hook many times over.
    if (last?.hook && last.label === label && !last.error && !run.error) Object.assign(last, { ms: (last.ms ?? 0) + run.ms, times: (last.times ?? 1) + 1 })
    else steps.push({ label, at: run.at, ms: run.ms, hook: true, ...(run.error !== undefined && { error: run.error }) })
    changed()
  }

  /** The entry of a mutation being sent: the one it was queued under, or a new one if that was before this page. */
  function sending(name: string, variables: unknown, key?: string) {
    const known = key ? byKey.get(key) : undefined
    if (known) return known
    const entry = open('mutation', name, variables)
    const row = options.pending().find(m => m.idempotencyKey === key)
    if (row) {
      entry.mutation = row.id
      byMutation.set(row.id, entry)
      entry.steps.push({ label: 'queued earlier', at: row.createdAt })
    }
    if (key) byKey.set(key, entry)
    return entry
  }

  function request(send: Requester): Requester {
    return async <T>(name: string, variables: unknown, idempotencyKey?: string): Promise<T> => {
      const kind = options.documents[name]?.kind ?? 'query'
      const entry = kind === 'mutation' ? sending(name, variables, idempotencyKey) : open(kind, name, variables)
      entry.status = 'running'
      const attempts = entry.steps.filter(s => s.label.startsWith('sent')).length
      const label = kind !== 'mutation' ? 'requested' : attempts ? `sent, attempt ${attempts + 1}` : 'sent'
      try {
        const data = await during(entry, label, () => send<T>(name, variables, idempotencyKey))
        entry.status = 'done'
        if (data && typeof data === 'object') byAnswer.set(data, entry)
        answers.set(entry.id, data)
        if (answers.size > MAX_ANSWERS) answers.delete(answers.keys().next().value!)
        return data
      }
      catch (error) {
        entry.status = 'failed'
        throw error
      }
    }
  }

  function engine(write: AirplaneEngine): AirplaneEngine {
    const answered = (data: unknown) => (data && typeof data === 'object' ? byAnswer.get(data) : undefined)

    /** Something done to the whole cache. */
    const cache = <T>(name: string, work: () => Promise<T>) => {
      const entry = open('cache', name)
      return calling(entry, 'done', work).then((value) => {
        entry.status = 'done'
        return value
      }, (error) => {
        entry.status = 'failed'
        throw error
      })
    }

    return {
      ready: () => write.ready(),

      async storeResponse(name, variables, data) {
        let entry = answered(data)
        if (!entry) {
          // Not asked for: an event of a subscription.
          entry = open(options.documents[name]?.kind ?? 'query', name, variables)
          answers.set(entry.id, data)
          entry.steps.push({ label: 'received', at: entry.at })
        }
        if (!options.has(name, 'store') && !options.has(name, 'read')) {
          entry.steps.push({ label: 'not kept', at: Date.now(), detail: 'its handler has no `store`' })
          entry.status = 'done'
          changed()
          return write.storeResponse(name, variables, data)
        }
        const { steps } = entry
        const from = steps.length
        try {
          await calling(entry, 'stored', () => write.storeResponse(name, variables, data))
          entry.status = 'done'
        }
        catch (error) {
          entry.status = 'failed'
          throw error
        }
        void options.stored?.(name, variables).then((rows) => {
          if (rows?.length) steps[from]!.detail = `holds ${countRows(rows)}`
          changed()
        }).catch(() => {})
      },

      async enqueue(name, input) {
        const entry = open('mutation', name, input)
        let row: MutationRow
        try {
          row = await calling(entry, 'queued', () => write.enqueue(name, input))
        }
        catch (error) {
          entry.status = 'failed'
          throw error
        }
        const into = byMutation.get(row.id)
        if (into?.steps[0]?.label === 'queued') {
          entry.status = 'merged'
          entry.steps.push({ label: 'merged', at: Date.now(), detail: `into the earlier ${name}, #${row.id}` })
          into.steps.push({ label: 'took in a later one', at: Date.now() })
          into.variables = copy(row.variables)
          changed()
          return row
        }
        // A sync under way may have sent it before this reply came: those steps are its own.
        const early = row.idempotencyKey ? byKey.get(row.idempotencyKey) : undefined
        entry.status = early?.status ?? 'queued'
        if (early) {
          entry.steps.push(...early.steps.filter(s => s.label !== 'queued earlier'))
          early.steps = entry.steps
          if (answers.has(early.id)) answers.set(entry.id, answers.get(early.id))
          const answer = answers.get(early.id)
          if (answer && typeof answer === 'object') byAnswer.set(answer, entry)
          forget(early)
          entries.splice(entries.indexOf(early), 1)
        }
        entry.mutation = row.id
        entry.steps[0]!.detail = options.has(name, 'apply') ? (row.keys?.length ? `changed ${countRows(row.keys)}` : '`apply` changed nothing') : 'no `apply`: nothing shows until it is sent'
        byMutation.set(row.id, entry)
        if (row.idempotencyKey) byKey.set(row.idempotencyKey, entry)
        changed()
        return row
      },

      async reconcile(name, variables, tempIds, result, local) {
        const entry = answered(result)
        const work = () => write.reconcile(name, variables, tempIds, result, local)
        return entry && options.has(name, 'reconcile') ? calling(entry, 'reconciled', work) : work()
      },

      async acknowledge(id) {
        const entry = byMutation.get(id)
        return entry ? calling(entry, 'taken off the queue', () => write.acknowledge(id)) : write.acknowledge(id)
      },

      async rollback(id) {
        const entry = byMutation.get(id)
        const dropped = await (entry ? calling(entry, 'rolled back', () => write.rollback(id)) : write.rollback(id))
        for (const row of dropped) {
          const gone = byMutation.get(row.id)
          if (!gone) continue
          gone.status = 'rolled back'
          if (gone !== entry) gone.steps.push({ label: 'rolled back', at: Date.now(), detail: `with ${entry?.name ?? 'the one'} #${id} it depended on` })
        }
        changed()
        return dropped
      },

      clearCache: () => cache('Cached data cleared', () => write.clearCache()),
      clear: () => cache('Everything cleared', () => write.clear()),
      async evict(keep) {
        const dropped = await write.evict(keep)
        if (dropped) open('cache', 'Made room', undefined, 'done').steps.push({ label: 'dropped', at: Date.now(), detail: `${dropped} rows of the queries fetched longest ago` })
        return dropped
      },
    }
  }

  return {
    request,
    engine,
    hook,
    reads,
    /** Newest first. A mutation still in the queue says how it stands there. */
    list(): ActivityEntry[] {
      const queue = new Map(options.pending().map(m => [m.id, m.status]))
      return entries.map((entry) => {
        const row = entry.mutation !== undefined && entry.status !== 'rolled back' ? queue.get(entry.mutation) : undefined
        const status = row === 'failed' ? 'failed' : row === 'pending' ? 'queued' : entry.status
        return { ...entry, status, steps: entry.steps.map(step => ({ ...step })) }
      }).reverse()
    },
    answer: (id: number) => answers.get(id),
    clear() {
      // What is in the queue is still going somewhere.
      const waiting = new Set(options.pending().map(m => m.id))
      for (const entry of entries.splice(0)) {
        if (entry.status === 'running' || entry.status === 'queued' || (entry.mutation !== undefined && waiting.has(entry.mutation))) entries.push(entry)
        else forget(entry)
      }
      changed()
    },
  }
}
