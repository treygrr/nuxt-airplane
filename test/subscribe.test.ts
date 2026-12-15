// The two subscription transports, against the reference servers of their
// protocols: `graphql-sse` over HTTP and `graphql-ws` over a WebSocket.
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { makeExecutableSchema } from '@graphql-tools/schema'
import { GraphQLError } from 'graphql'
import { createHandler } from 'graphql-sse/lib/use/http'
import { useServer } from 'graphql-ws/use/ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { createSubscriber, serverSentEvents, subscriptionTransport, type SubscriberOptions, type SubscriptionSink } from '../src/runtime/subscribe'
import { GraphQLRequestError, type OperationDocument } from '../src/runtime/types'

const documents: Record<string, OperationDocument> = {
  Count: { name: 'Count', kind: 'subscription', source: 'subscription Count($to: Int!) { count(to: $to) }', hash: 'h-count' },
  Forever: { name: 'Forever', kind: 'subscription', source: 'subscription Forever { forever }' },
  Refused: { name: 'Refused', kind: 'subscription', source: 'subscription Refused { refused }' },
  Invalid: { name: 'Invalid', kind: 'subscription', source: 'subscription Invalid { nope }' },
  Hello: { name: 'Hello', kind: 'query', source: 'query Hello { hello }' },
}

/** Subscriptions to `forever` the server is serving right now. */
let serving = 0
const schema = makeExecutableSchema({
  typeDefs: 'type Query { hello: String } type Subscription { count(to: Int!): Int!, forever: Int!, refused: Int! }',
  resolvers: {
    Subscription: {
      count: {
        async* subscribe(_: unknown, { to }: { to: number }) {
          for (let i = 1; i <= to; i++) yield { count: i }
        },
      },
      forever: {
        async* subscribe() {
          serving++
          try {
            for (let i = 1; ; i++) {
              yield { forever: i }
              await new Promise(r => setTimeout(r, 20))
            }
          }
          finally {
            serving--
          }
        },
      },
      refused: { subscribe: () => {
        throw new GraphQLError('not for you', { extensions: { code: 'FORBIDDEN' } })
      } },
    },
  },
})

const closing: (() => unknown)[] = []
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close()
  vi.useRealTimers()
})

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, resolve))
  closing.push(() => new Promise((resolve) => {
    server.closeAllConnections()
    server.close(resolve)
  }))
  return `localhost:${(server.address() as AddressInfo).port}`
}

/** Everything a subscription said, in order, and a way to wait for some of it. */
function heard() {
  const log: string[] = []
  const errors: (Error & { fatal?: boolean, status?: number })[] = []
  const sink: SubscriptionSink = {
    open: () => log.push('open'),
    next: ({ data, errors }) => log.push(data ? JSON.stringify(data) : `errors:${errors!.map(e => e.message)}`),
    complete: () => log.push('complete'),
    fail: (error) => {
      errors.push(error)
      log.push('fail')
    },
  }
  return { log, errors, sink }
}
const until = (check: () => unknown) => vi.waitFor(() => {
  if (!check()) throw new Error('not yet')
}, { timeout: 5000, interval: 5 })

const open = (options: Partial<SubscriberOptions>) => createSubscriber({ endpoint: '', documents, request: {}, ...options })

describe('over Server-Sent Events', () => {
  async function serve() {
    const handler = createHandler({ schema })
    const headers: IncomingHttpHeaders[] = []
    const server = createServer((req, res) => {
      headers.push(req.headers)
      void handler(req, res)
    })
    const host = await listen(server)
    return { endpoint: `http://${host}/graphql`, headers, server }
  }

  it('opens, passes each event on and completes, with the headers of any request', async () => {
    const { endpoint, headers } = await serve()
    const { log, sink } = heard()
    open({ endpoint, headers: { 'x-key': 'k' }, request: { headers: () => ({ Authorization: 'Bearer t' }) } })('Count', { to: 3 }, sink)
    await until(() => log.includes('complete'))
    expect(log).toEqual(['open', '{"count":1}', '{"count":2}', '{"count":3}', 'complete'])
    expect(headers[0]).toMatchObject({ 'authorization': 'Bearer t', 'x-key': 'k', 'accept': 'text/event-stream' })
  })

  it('closed, it ends on the server and says nothing more', async () => {
    const { endpoint } = await serve()
    const { log, sink } = heard()
    const close = open({ endpoint })('Forever', undefined, sink)
    await until(() => log.length > 2)
    expect(serving).toBe(1)
    close()
    const said = log.length
    await until(() => serving === 0)
    expect(log).toHaveLength(said)
  })

  it('fails when the connection is cut, and that is worth another try', async () => {
    const { endpoint, server } = await serve()
    const { log, errors, sink } = heard()
    open({ endpoint })('Forever', undefined, sink)
    await until(() => log.length > 2)
    server.closeAllConnections()
    await until(() => log.at(-1) === 'fail')
    expect(errors[0]!.fatal).toBeUndefined()
    expect(errors[0]).not.toBeInstanceOf(GraphQLRequestError)
  })

  it('tells an answer with errors, an HTTP error and an answer that is no stream apart', async () => {
    const answers = [
      () => Response.json({ errors: [{ message: 'expired' }] }, { status: 401, headers: { 'retry-after': '2' } }),
      () => new Response('busy', { status: 503 }),
      () => Response.json({ data: { count: 1 } }),
    ]
    const request = { fetch: (async () => answers.shift()!()) as unknown as typeof fetch }
    const { errors, sink } = heard()
    const subscribe = open({ endpoint: '/graphql', request })
    for (let i = 1; i <= 3; i++) {
      subscribe('Count', { to: 1 }, sink)
      await until(() => errors.length === i)
    }
    expect(errors[0]).toMatchObject({ name: 'GraphQLRequestError', status: 401, retryAfter: 2000 })
    expect(errors[1]).toMatchObject({ status: 503 })
    expect(errors[1]!.fatal).toBeUndefined()
    // It would be the same every time: the message says what to set.
    expect(errors[2]).toMatchObject({ fatal: true, message: expect.stringContaining('subscriptions.protocol') })
  })

  it('gives up on an answer that never starts, but not on a stream that is quiet', async () => {
    const hangs = vi.fn((_url: unknown, init: RequestInit) => new Promise<Response>((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason))))
    const first = heard()
    open({ endpoint: '/g', request: { timeout: 20, fetch: hangs as unknown as typeof fetch } })('Count', { to: 1 }, first.sink)
    await until(() => first.log.includes('fail'))
    expect(first.errors[0]!.message).toMatch(/no answer in time/)

    const quiet = heard()
    const body = new ReadableStream()
    open({ endpoint: '/g', request: { timeout: 20, fetch: (async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } })) as unknown as typeof fetch } })('Count', { to: 1 }, quiet.sink)
    await new Promise(r => setTimeout(r, 60))
    expect(quiet.log).toEqual(['open'])
  })

  it('sends the hash alone with a manifest, the text otherwise', async () => {
    const bodies: Record<string, unknown>[] = []
    const request = { fetch: (async (_: unknown, init: RequestInit) => {
      bodies.push(JSON.parse(init.body as string))
      return new Response('', { headers: { 'content-type': 'text/event-stream' } })
    }) as unknown as typeof fetch }
    for (const persistedQueries of ['manifest', 'automatic'] as const) {
      const { log, sink } = heard()
      open({ endpoint: '/g', request, persistedQueries })('Count', { to: 1 }, sink)
      await until(() => log.includes('fail'))
    }
    expect(bodies[0]).toEqual({ variables: { to: 1 }, extensions: { persistedQuery: { version: 1, sha256Hash: 'h-count' } } })
    expect(bodies[1]).toEqual({ query: documents.Count!.source, variables: { to: 1 } })
  })

  it('reads events however the chunks fall', async () => {
    const text = ': hello\n\nevent: next\r\ndata: {"a":\r\ndata: "é"}\r\n\r\ndata: plain\n\nevent: complete\ndata:\n\n'
    const bytes = new TextEncoder().encode(text)
    for (const size of [1, 2, 3, 7, bytes.length]) {
      const body = new ReadableStream<Uint8Array>({ start(c) {
        for (let i = 0; i < bytes.length; i += size) c.enqueue(bytes.slice(i, i + size))
        c.close()
      } })
      const events = []
      for await (const event of serverSentEvents(body)) events.push(event)
      expect(events).toEqual([{ event: 'next', data: '{"a":\n"é"}' }, { event: 'message', data: 'plain' }, { event: 'complete', data: '' }])
    }
  })
})

describe('over WebSocket', () => {
  async function serve({ allow = () => true }: { allow?: (params: unknown) => boolean } = {}) {
    const server = createServer()
    const sockets = new WebSocketServer({ server })
    const params: unknown[] = []
    const ws = useServer({ schema, onConnect: ({ connectionParams }) => {
      params.push(connectionParams)
      return allow(connectionParams)
    } }, sockets)
    const host = await listen(server)
    closing.push(() => ws.dispose())
    return { endpoint: `ws://${host}/`, sockets, params }
  }

  it('opens, passes each event on and completes, introduced with the request headers', async () => {
    const { endpoint, params } = await serve()
    const { log, sink } = heard()
    open({ endpoint, request: { headers: { Authorization: 'Bearer t' } } })('Count', { to: 2 }, sink)
    await until(() => log.includes('complete'))
    expect(log).toEqual(['open', '{"count":1}', '{"count":2}', 'complete'])
    expect(params).toEqual([{ authorization: 'Bearer t' }])
  })

  it('introduces itself with `connectionParams` when they are given', async () => {
    const { endpoint, params } = await serve()
    const { log, sink } = heard()
    open({ endpoint, request: { headers: { Authorization: 'no' }, connectionParams: async () => ({ token: 't' }) } })('Count', { to: 1 }, sink)
    await until(() => log.includes('complete'))
    expect(params).toEqual([{ token: 't' }])
  })

  it('carries every subscription on one socket, and ends each on its own', async () => {
    const { endpoint, params, sockets } = await serve()
    const subscribe = open({ endpoint })
    const a = heard()
    const b = heard()
    const closeA = subscribe('Forever', undefined, a.sink)
    const closeB = subscribe('Forever', undefined, b.sink)
    await until(() => a.log.length > 2 && b.log.length > 2)
    expect(serving).toBe(2)
    closeA()
    await until(() => serving === 1)
    const said = b.log.length
    await until(() => b.log.length > said)
    // The socket outlives its last subscription a little, for the next page's.
    closeB()
    await until(() => serving === 0)
    const c = heard()
    subscribe('Count', { to: 1 }, c.sink)
    await until(() => c.log.includes('complete'))
    expect(params).toHaveLength(1)
    expect(sockets.clients.size).toBe(1)
    // And then goes.
    await until(() => sockets.clients.size === 0)
  })

  it('hears the server refuse one subscription, and the others go on', async () => {
    const { endpoint } = await serve()
    const subscribe = open({ endpoint })
    const good = heard()
    const bad = heard()
    closing.push(subscribe('Forever', undefined, good.sink))
    // A resolver that refuses is an answer with errors; a document that does not validate is an `error` message.
    subscribe('Refused', undefined, bad.sink)
    await until(() => bad.log.includes('complete'))
    expect(bad.log).toEqual(['open', 'errors:not for you', 'complete'])
    const invalid = heard()
    subscribe('Invalid', undefined, invalid.sink)
    await until(() => invalid.log.includes('fail'))
    expect(invalid.errors[0]).toBeInstanceOf(GraphQLRequestError)
    expect(invalid.errors[0]!.message).toMatch(/Cannot query field "nope"/)
    const said = good.log.length
    await until(() => good.log.length > said)
  })

  it('fails them all when the socket goes, and connects anew for the next', async () => {
    const { endpoint, sockets, params } = await serve()
    const subscribe = open({ endpoint })
    const a = heard()
    const b = heard()
    subscribe('Forever', undefined, a.sink)
    subscribe('Forever', undefined, b.sink)
    await until(() => a.log.length > 2 && b.log.length > 2)
    for (const socket of sockets.clients) socket.terminate()
    await until(() => a.log.at(-1) === 'fail' && b.log.at(-1) === 'fail')
    expect(a.errors[0]!.fatal).toBeUndefined()
    const c = heard()
    subscribe('Count', { to: 1 }, c.sink)
    await until(() => c.log.includes('complete'))
    expect(params).toHaveLength(2)
  })

  it('treats a refused connection as worth another try: the token may be good later', async () => {
    const { endpoint } = await serve({ allow: () => false })
    const { errors, sink } = heard()
    open({ endpoint })('Count', { to: 1 }, sink)
    await until(() => errors.length)
    expect(errors[0]!.message).toMatch(/Forbidden \(4403\)/)
    expect(errors[0]!.fatal).toBeUndefined()
  })

  it('finds a socket dead that no longer answers pings', async () => {
    const server = createServer()
    const sockets = new WebSocketServer({ server })
    let pings = 0
    sockets.on('connection', ws => ws.on('message', (raw) => {
      const { type } = JSON.parse(String(raw)) as { type: string }
      if (type === 'connection_init') ws.send('{"type":"connection_ack"}')
      // Answers the first ping, then goes silent without closing.
      if (type === 'ping' && ++pings === 1) ws.send('{"type":"pong"}')
    }))
    const host = await listen(server)
    const { log, errors, sink } = heard()
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    open({ endpoint: `ws://${host}/` })('Forever', undefined, sink)
    const real = () => new Promise(r => setTimeout(r, 30))
    while (!log.includes('open')) await real()
    vi.advanceTimersByTime(20_000)
    await real()
    vi.advanceTimersByTime(20_000)
    await real()
    expect(pings).toBe(2)
    expect(log).toEqual(['open'])
    vi.advanceTimersByTime(20_000)
    expect(log).toEqual(['open', 'fail'])
    expect(errors[0]!.message).toMatch(/stopped answering/)
  })
})

describe('createSubscriber', () => {
  it('picks the transport by option, or by the URL', () => {
    expect(subscriptionTransport({ endpoint: '/api/graphql' })).toEqual({ endpoint: '/api/graphql', protocol: 'sse' })
    expect(subscriptionTransport({ endpoint: '/api/graphql', subscriptions: { endpoint: '', protocol: '' } })).toEqual({ endpoint: '/api/graphql', protocol: 'sse' })
    expect(subscriptionTransport({ endpoint: '/api/graphql', subscriptions: { endpoint: 'wss://x.test/g' } })).toEqual({ endpoint: 'wss://x.test/g', protocol: 'ws' })
    expect(subscriptionTransport({ endpoint: '/api/graphql', subscriptions: { protocol: 'ws' } })).toEqual({ endpoint: '/api/graphql', protocol: 'ws' })
  })

  it('refuses what is not a subscription', () => {
    expect(() => open({ endpoint: '/g' })('Hello', undefined, heard().sink)).toThrow(/not a subscription/)
    expect(() => open({ endpoint: '/g' })('Nope', undefined, heard().sink)).toThrow(/not a subscription/)
  })
})
