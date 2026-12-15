import { HANDLER_KIND, type Locals, type LocalsTag, type SubscriptionHandler, type SubscriptionHandlers, type SubscriptionName } from '../types'

/**
 * Declare the handler of a single subscription, typed by its document name.
 * Handy for one file per subscription; the results can be spread into
 * `defineSubscriptionHandlers`.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export function defineSubscriptionHandler<N extends SubscriptionName, L extends Locals = {}>(name: N, handler: SubscriptionHandler<N, L>): SubscriptionHandlers & LocalsTag<unknown, unknown, { [K in N]: L }> {
  return Object.defineProperty({ [name]: handler } as SubscriptionHandlers, HANDLER_KIND, { value: 'subscriptions' })
}
