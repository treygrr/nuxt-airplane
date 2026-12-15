// Development only. Wraps the handlers so that each hook says when it ran,
// for how long, and what it threw: on the page for `read`, in the worker
// (which posts it to the page) for the ones that write.

import type { collect } from '../collect'
import { watchTables, type TableUse } from './watch-tables'

export type Collected = ReturnType<typeof collect>

/** One run of a handler's hook. */
export interface HookRun {
  /** The operation whose handler it is. */
  name: string
  hook: string
  /** When it started, as a timestamp. */
  at: number
  ms: number
  error?: string
  /** The tables it touched. */
  tables?: Record<string, TableUse>
  /** It gave a placeholder its real id. */
  resolved?: boolean
}

export const QUERY_HOOKS = ['store', 'read'] as const
export const MUTATION_HOOKS = ['describe', 'apply', 'merge', 'reconcile', 'revert'] as const

export const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

function traced<T extends Record<string, object | undefined>>(handlers: T, hooks: readonly string[], report: (run: HookRun) => void): T {
  return Object.fromEntries(Object.entries(handlers).map(([name, handler]) => {
    const copy = { ...handler } as Record<string, unknown>
    for (const hook of hooks) {
      const fn = copy[hook]
      if (typeof fn !== 'function') continue
      copy[hook] = function (this: unknown, ...args: unknown[]) {
        const at = Date.now()
        const started = performance.now()
        // `merge` gets variables only.
        const watched = hook !== 'merge' && (args[0] as { db?: unknown } | undefined)?.db ? watchTables(args[0] as never) : undefined
        if (watched) args = [watched.context, ...args.slice(1)]
        const done = (error?: unknown) => report({ name, hook, at, ms: performance.now() - started, ...watched?.used, ...(error !== undefined && { error: messageOf(error) }) })
        let returned: unknown
        try {
          returned = fn.apply(this, args)
        }
        catch (error) {
          done(error)
          throw error
        }
        // Handed back as it is: a hook that runs inside a transaction must not wait for anything else.
        if (typeof (returned as PromiseLike<unknown> | undefined)?.then === 'function') (returned as PromiseLike<unknown>).then(() => done(), done)
        else done()
        return returned
      }
    }
    return [name, copy]
  })) as T
}

/** The same handlers, each of whose hooks reports its runs. */
export function traceHandlers(collected: Collected, report: (run: HookRun) => void): Collected {
  return {
    ...collected,
    queryHandlers: traced(collected.queryHandlers as Record<string, object>, QUERY_HOOKS, report) as Collected['queryHandlers'],
    subscriptionHandlers: traced(collected.subscriptionHandlers as Record<string, object>, QUERY_HOOKS, report) as Collected['subscriptionHandlers'],
    mutationHandlers: traced(collected.mutationHandlers as Record<string, object>, MUTATION_HOOKS, report) as Collected['mutationHandlers'],
  }
}
