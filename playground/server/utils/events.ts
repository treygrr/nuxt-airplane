// What subscriptions hear: things happen on a topic, and whoever listens
// gets them. In memory, like the rest of the server's state.

type Listener = (event: unknown) => void
const topics = new Map<string, Set<Listener>>()

export const heard = (topic: string) => !!topics.get(topic)?.size

/** Tells everyone listening to `topic`. `event` is only built when someone is. */
export function publish<T>(topic: string, event: () => T) {
  const listeners = topics.get(topic)
  if (!listeners?.size) return
  const value = event()
  for (const listener of [...listeners]) listener(value)
}

/** What happens on `topic` from now on. Stops listening when the subscription ends. */
export function listen<T>(topic: string): AsyncIterableIterator<T> {
  const waiting: T[] = []
  let wake: ((result: IteratorResult<T>) => void) | undefined
  let over = false
  const listener: Listener = (event) => {
    if (wake) wake({ value: event as T, done: false })
    else waiting.push(event as T)
    wake = undefined
  }
  const listeners = topics.get(topic) ?? new Set()
  topics.set(topic, listeners.add(listener))
  return {
    [Symbol.asyncIterator]() {
      return this
    },
    next() {
      if (over) return Promise.resolve({ value: undefined, done: true })
      if (waiting.length) return Promise.resolve({ value: waiting.shift()!, done: false })
      return new Promise(resolve => (wake = resolve))
    },
    return() {
      over = true
      listeners.delete(listener)
      wake?.({ value: undefined, done: true })
      return Promise.resolve({ value: undefined, done: true })
    },
  }
}
