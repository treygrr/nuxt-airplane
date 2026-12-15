import { HANDLER_KIND, type Locals, type LocalsTag, type SubscriptionHandler, type SubscriptionHandlers, type SubscriptionName } from '../types'

/**
 * Each handler typed by its key, with the local variables its own `local`
 * declares. The tag of a spread `define*` result may come along.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export type EachSubscriptionHandler<T> = { [N in keyof T]: N extends SubscriptionName ? SubscriptionHandler<N, T[N] extends Locals ? T[N] : {}> : N extends keyof LocalsTag ? unknown : never }

/**
 * Declare what each event of a subscription writes to the tables, and how
 * its result is read back from them. A subscription without a handler hands
 * its events to the component and keeps nothing.
 */
export function defineSubscriptionHandlers<T>(handlers: EachSubscriptionHandler<T>): SubscriptionHandlers & LocalsTag<unknown, unknown, T> {
  return Object.defineProperty(handlers as SubscriptionHandlers, HANDLER_KIND, { value: 'subscriptions' })
}
