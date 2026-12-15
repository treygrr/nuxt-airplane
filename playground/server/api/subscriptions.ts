// Subscriptions, over WebSocket with the `graphql-transport-ws` protocol.
// One socket carries every subscription of a tab.
//
// Protected like the HTTP endpoint. A browser cannot send headers with a
// WebSocket, so the token comes in the first message, where the module puts
// what `defineAirplaneRequest` gives as headers.

import { makeHooks } from 'graphql-ws/use/crossws'
import { chaos, stats } from '../utils/lab'
import { executableSchema } from '../utils/schema'

export default defineWebSocketHandler(makeHooks({
  schema: executableSchema,
  onConnect({ connectionParams }) {
    const { authorization } = (connectionParams ?? {}) as { authorization?: string }
    if (chaos.sessionExpired) stats.unauthorized++
    // `false` closes the socket with 4403; the module tries again later, with a fresh token.
    return !chaos.sessionExpired && !!authorization?.startsWith('Bearer ')
  },
}))
