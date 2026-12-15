// The open subscriptions: one per document and variables, shared by every
// component that asks for it, stored event by event, and opened again when
// the connection goes.
//
// An event is the server's word like any response, so it goes the same way:
// through the handler's `store`, under the queue. What the server sent while
// the connection was down is lost, so once it is back the mounted queries
// that fill the same tables are asked again.

import { reactive, watch } from 'vue'
import type { Subscriber } from './subscribe'
import { GraphQLRequestError, type GraphQLResponse } from './types'

/** What a component sees of a subscription. */
export interface SubscriptionStatus {
  /** The server is listening. */
  connected: boolean
  /** It is over: the server completed it, or refused it. Only `restart` opens it again. */
  ended: boolean
  /** Why it is not connected, or what the last event carried instead of data. Cleared by the next event. */
  error: Error | null
}

export interface SubscriptionsOptions {
  subscribe: Subscriber
  /** The client's reactive state; only whether it is online matters here. */
  state: { readonly online: boolean }
  /** Writes one event to the tables, and resolves once it shows. */
  store: (name: string, variables: unknown, data: unknown) => Promise<void>
  /** Asks again what may have changed unheard while `name` was not connected. */
  catchUp: (name: string) => Promise<void>
  /** Whether an answer with errors is about the session or the server, so worth another try. */
  retryLater: (error: GraphQLRequestError) => boolean
  backoff: (failures: number, retryAfter?: number) => number
}

export type EventListener = (data: unknown) => void

interface Subscription {
  status: SubscriptionStatus
  listeners: Set<EventListener>
  open: () => void
  close: () => void
  restart: () => void
}

/** Connected this long, a subscription counts as having worked: the next failure starts the waits over. */
const SETTLED = 10_000

export function createSubscriptions({ subscribe, state, store, catchUp, retryLater, backoff }: SubscriptionsOptions) {
  const live = new Map<string, Subscription>()

  function create(name: string, variables: unknown): Subscription {
    const status = reactive<SubscriptionStatus>({ connected: false, ended: false, error: null })
    const listeners = new Set<EventListener>()
    let disconnect: (() => void) | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    let failures = 0
    let openedAt = 0
    /** Events may have been sent since it was last connected. */
    let missed = false
    /** The events taken in so far: each is stored after the one before it. */
    let stored: Promise<void> = Promise.resolve()

    async function take({ data, errors }: GraphQLResponse) {
      status.error = errors?.length ? new GraphQLRequestError(errors) : null
      if (data == null) return
      try {
        await store(name, variables, data)
      }
      catch (error) {
        // The handler's, or the database's. The event is lost to the tables, so nobody is told it is there.
        status.error = error as Error
        console.warn(`[nuxt-airplane] An event of "${name}" could not be stored:`, error)
        return
      }
      for (const listener of [...listeners]) {
        try {
          listener(data)
        }
        catch (error) {
          console.error(`[nuxt-airplane] \`onData\` of "${name}" threw:`, error)
        }
      }
    }

    function open() {
      if (disconnect || status.ended || !state.online) return
      clearTimeout(retry)
      retry = undefined
      /** The last event carried errors and no data. If the server then completes, that was its answer. */
      let refusal: GraphQLRequestError | undefined
      function fail(error: Error & { fatal?: boolean, retryAfter?: number }) {
        disconnect = undefined
        if (status.connected && Date.now() - openedAt > SETTLED) failures = 0
        status.connected = false
        status.error = error
        if (error.fatal || (error instanceof GraphQLRequestError && !retryLater(error))) {
          status.ended = true
          return
        }
        missed = true
        retry = setTimeout(open, backoff(failures++, error.retryAfter))
        // Never the reason a process stays alive (Node, tests).
        ;(retry as { unref?: () => void }).unref?.()
      }
      disconnect = subscribe(name, variables, {
        open() {
          openedAt = Date.now()
          status.connected = true
          status.error = null
          if (missed) void catchUp(name).catch(() => {})
          missed = false
        },
        next(event) {
          refusal = event.data == null && event.errors?.length ? new GraphQLRequestError(event.errors) : undefined
          if (refusal) {
            status.error = refusal
            return
          }
          failures = 0
          stored = stored.then(() => take(event))
        },
        complete() {
          if (refusal) return fail(refusal)
          disconnect = undefined
          status.connected = false
          status.ended = true
        },
        fail,
      })
    }

    function close() {
      clearTimeout(retry)
      retry = undefined
      disconnect?.()
      disconnect = undefined
      if (status.connected) missed = true
      status.connected = false
    }

    function restart() {
      close()
      failures = 0
      status.ended = false
      status.error = null
      open()
    }

    return { status, listeners, open, close, restart }
  }

  // Offline, the connection is let go at once instead of found dead later.
  // Back online, every one of them opens again.
  watch(() => state.online, (online) => {
    for (const subscription of live.values()) {
      if (online) subscription.open()
      else subscription.close()
    }
  }, { flush: 'sync' })

  /**
   * Joins the subscription of `name` under `key`, opening it if it is the
   * first to. `leave` closes it with the last.
   */
  function join(name: string, key: string, variables: unknown, listener: EventListener) {
    let subscription = live.get(key)
    if (!subscription) {
      subscription = create(name, variables)
      subscription.open()
      live.set(key, subscription)
    }
    const joined = subscription
    joined.listeners.add(listener)
    return {
      status: joined.status,
      restart: joined.restart,
      leave() {
        joined.listeners.delete(listener)
        if (joined.listeners.size || live.get(key) !== joined) return
        live.delete(key)
        joined.close()
      },
    }
  }

  return { join, keys: () => [...live.keys()] }
}
