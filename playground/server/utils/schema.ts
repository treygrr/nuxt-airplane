// The executable schema, from ./graphql/schema.graphql and the resolvers,
// for the two ways in: api/graphql.ts (queries and mutations over HTTP) and
// api/subscriptions.ts (subscriptions over WebSocket).

import { makeExecutableSchema } from '@graphql-tools/schema'
import type { GraphQLSchema } from 'graphql'
import { resolvers } from '../graphql/resolvers'

let schema: Promise<GraphQLSchema> | undefined

// The SDL is a server asset (see `nitro.serverAssets` in nuxt.config.ts), so
// the same file feeds the server here and the module's type generation.
export const executableSchema = () => schema ??= (async () => {
  const raw = await useStorage('assets:graphql').getItemRaw('schema.graphql')
  return makeExecutableSchema({ typeDefs: Buffer.from(raw as Uint8Array).toString('utf8'), resolvers })
})()
