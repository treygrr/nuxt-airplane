import { computed, getCurrentInstance, onMounted, onScopeDispose, ref, shallowRef, toValue, watch, type MaybeRefOrGetter, type Ref } from 'vue'
import { hash } from 'ohash'
import type { SubscriptionInput, SubscriptionName, SubscriptionResult } from '../types'
import { useAirplane } from './useAirplane'

export interface UseAirplaneSubscriptionOptions<T> {
  /**
   * While `false` nothing is subscribed to or read, and `data` is `null`.
   * For variables that are not known yet, or a switch. Default `true`.
   */
  enabled?: MaybeRefOrGetter<boolean>
  /**
   * Called with each event, in order, once it is stored. `data` shows the
   * latest; this misses none, for what happens per event: a toast, a list
   * of what came by.
   */
  onData?: (data: T) => void
}

export interface UseAirplaneSubscriptionReturn<T> {
  /**
   * What the handler's `read` builds from the tables, live, online or not;
   * without a `read`, the last event.
   */
  data: Ref<T | null>
  /** `true` until the server is listening or there is something stored to show. `false` offline. */
  loading: Ref<boolean>
  /** The server is listening. `false` while offline, between attempts to connect, and once it has ended. */
  connected: Ref<boolean>
  /** The server completed it, or refused it: it is not opened again by itself. */
  ended: Ref<boolean>
  /** Why it is not connected, or the errors the last event carried. */
  error: Ref<Error | null>
  /** When the last event came, also one from an earlier visit, or `null`. */
  updatedAt: Ref<number | null>
  /** Connects anew, at once: after it ended, or with a token that changed. Does nothing while off. */
  restart: () => void
}

/**
 * Follows a subscription as `useAirplaneQuery` follows a query: each event
 * goes through its handler's `store` into the tables, so every query that
 * reads them shows it, and `data` is what its `read` makes of them.
 * Components that ask for the same one share one connection. It is let go
 * offline and opened again by itself.
 */
export function useAirplaneSubscription<N extends SubscriptionName>(
  name: N,
  /**
   * The subscription's variables, and any of the local variables its handler
   * declares. Changing one of its own subscribes anew; changing a local one
   * only runs `read` again.
   */
  variables?: MaybeRefOrGetter<SubscriptionInput<N> | undefined>,
  options: UseAirplaneSubscriptionOptions<SubscriptionResult<N>> = {},
): UseAirplaneSubscriptionReturn<SubscriptionResult<N>> {
  const enabled = computed(() => toValue(options.enabled ?? true))
  const data = shallowRef(null) as Ref<SubscriptionResult<N> | null>
  // One that is off is not loading, on the server as on the client, so both render it the same.
  const loading = ref(enabled.value)
  const connected = ref(false)
  const ended = ref(false)
  const error = shallowRef<Error | null>(null)
  const updatedAt = ref<number | null>(null)

  const client = useAirplane()
  // Server side: a page is rendered once, there is nothing to follow.
  if (!client) return { data, loading, connected, ended, error, updatedAt, restart: () => {} }

  const vars = computed(() => toValue(variables))
  const split = computed(() => client.splitQuery(name, vars.value))
  /** Which subscription this is, or `''` while it is off: the one value watched. */
  const key = computed(() => (enabled.value ? split.value.key : ''))
  /** Changes when a local variable does and nothing else. */
  const localKey = computed(() => hash(split.value.local))
  const readable = client.readable(name)

  let stopReading: (() => void) | undefined
  function read() {
    stopReading?.()
    const { snapshot, unsubscribe } = client!.watchQuery(name, vars.value)
    const stop = watch(snapshot, (s) => {
      data.value = (s.data as SubscriptionResult<N>) ?? null
      updatedAt.value = s.updatedAt
      if (s.cached) loading.value = false
    }, { immediate: true })
    stopReading = () => {
      stop()
      unsubscribe()
    }
  }

  let stopFollowing: (() => void) | undefined
  let restart: (() => void) | undefined
  function follow(k: string) {
    stopFollowing?.()
    stopReading?.()
    stopFollowing = stopReading = restart = undefined
    data.value = null
    updatedAt.value = null
    loading.value = !!k
    if (!k) {
      connected.value = ended.value = false
      error.value = null
      return
    }
    if (readable) read()
    const joined = client!.subscriptions.join(name, k, split.value.server, (event) => {
      if (!readable) {
        data.value = event as SubscriptionResult<N>
        updatedAt.value = Date.now()
      }
      options.onData?.(event as SubscriptionResult<N>)
    })
    const stop = watch([joined.status, () => client!.state.online] as const, ([status, online]) => {
      connected.value = status.connected
      ended.value = status.ended
      error.value = status.error
      if (status.connected || status.ended || status.error || !online) loading.value = false
    }, { immediate: true, deep: true })
    restart = joined.restart
    stopFollowing = () => {
      stop()
      joined.leave()
    }
  }

  let started = false
  watch(key, k => started && follow(k))
  // Only a local variable changed: the same subscription, read again.
  watch(localKey, () => stopReading && read())

  function start() {
    started = true
    follow(key.value)
  }
  // Inside a component, wait for hydration so the first render matches the server's.
  if (getCurrentInstance()) onMounted(start)
  else start()

  onScopeDispose(() => {
    stopFollowing?.()
    stopReading?.()
  })

  return { data, loading, connected, ended, error, updatedAt, restart: () => restart?.() }
}
