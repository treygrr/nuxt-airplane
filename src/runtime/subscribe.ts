// Subscriptions over the wire: one operation, many answers.
//
// Two transports, as servers speak one or the other:
// - Server-Sent Events over `fetch` (the GraphQL over SSE protocol, "distinct
//   connections"): the request an ordinary operation would be, answered with
//   a stream. It carries the same headers and cookies.
// - WebSocket (`graphql-transport-ws`, the protocol of the `graphql-ws`
//   package): one socket shared by every subscription of the page.
//
// This only opens, reads and closes. What to do with an event, and when to
// try again, is `subscriptions.ts`.

import { parseRetryAfter, requestHeaders, type RequesterOptions } from './request'
import {
  GraphQLRequestError,
  type AirplaneRequestContext,
  type GraphQLError,
  type GraphQLResponse,
  type OperationDocument,
  type SubscriptionsConfig,
} from './types'

/** What a subscription tells whoever opened it. After `complete` or `fail` it says nothing more. */
export interface SubscriptionSink {
  /** The server is listening: events come from here on. */
  open: () => void
  /** One event. */
  next: (event: GraphQLResponse) => void
  /** The server has no more to send. */
  complete: () => void
  /**
   * It ended early. A `GraphQLRequestError` is the server's answer; an error
   * marked `fatal` would be the same on every attempt; anything else is the
   * connection.
   */
  fail: (error: Error & { fatal?: boolean, retryAfter?: number }) => void
}

/** Opens a subscription; the returned function closes it, and the sink then hears nothing more. */
export type Subscriber = (name: string, variables: unknown, sink: SubscriptionSink) => () => void

export interface SubscriberOptions extends RequesterOptions {
  subscriptions?: SubscriptionsConfig
}

/** Which transport the options stand for: the one named, or what the URL says. */
export function subscriptionTransport(options: Pick<SubscriberOptions, 'endpoint' | 'subscriptions'>) {
  const endpoint = options.subscriptions?.endpoint || options.endpoint
  const protocol = options.subscriptions?.protocol || (/^wss?:/.test(endpoint) ? 'ws' : 'sse')
  return { endpoint, protocol }
}

export function createSubscriber(options: SubscriberOptions): Subscriber {
  const { endpoint, protocol } = subscriptionTransport(options)
  const transport = protocol === 'ws' ? socketSubscriber(options, endpoint) : streamSubscriber(options, endpoint)
  return (name, variables, sink) => {
    const doc = options.documents[name]
    if (doc?.kind !== 'subscription') throw new Error(`[nuxt-airplane] "${name}" is not a subscription`)
    // Closed, completed or failed: whatever the connection still has to say is dropped.
    let over = false
    const once = <A extends unknown[]>(fn: (...args: A) => void) => (...args: A) => {
      if (over) return
      over = true
      fn(...args)
    }
    const close = transport(doc, variables, {
      open: () => over || sink.open(),
      next: event => over || sink.next(event),
      complete: once(sink.complete),
      fail: once(sink.fail),
    })
    return () => {
      over = true
      close()
    }
  }
}

type Transport = (doc: OperationDocument, variables: unknown, sink: SubscriptionSink) => () => void

const contextOf = (doc: OperationDocument, variables: unknown): AirplaneRequestContext => ({ document: doc.name, kind: doc.kind, variables })

/**
 * What identifies the operation to the server. The text, also with automatic
 * persisted queries: a subscription is opened rarely, so asking by hash
 * first would only cost a round trip. With a manifest the hash alone.
 */
function operation(options: SubscriberOptions, doc: OperationDocument, variables: unknown) {
  const byHash = options.persistedQueries === 'manifest' && doc.hash
  return {
    query: byHash ? undefined : doc.source,
    variables: variables ?? undefined,
    extensions: byHash ? { persistedQuery: { version: 1, sha256Hash: doc.hash } } : undefined,
  }
}

const CONNECT_TIMEOUT = 30_000
const asError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)))
const fatal = (message: string) => Object.assign(new Error(`[nuxt-airplane] ${message}`), { fatal: true })

// ---------------------------------------------------------------------------
// Server-Sent Events
// ---------------------------------------------------------------------------

function streamSubscriber(options: SubscriberOptions, endpoint: string): Transport {
  return (doc, variables, sink) => {
    const abort = new AbortController()
    void read().catch(error => sink.fail(asError(error)))
    return () => abort.abort()

    async function read() {
      const ctx = contextOf(doc, variables)
      const headers = { ...await requestHeaders(options, ctx), accept: 'text/event-stream' }
      const doFetch = options.request.fetch ?? options.fetch ?? globalThis.fetch
      // The timeout is for the answer to start. The stream itself is meant to stay open.
      const timer = setTimeout(() => abort.abort(new Error(`[nuxt-airplane] "${doc.name}" got no answer in time`)), options.request.timeout ?? CONNECT_TIMEOUT)
      let res: Response
      try {
        res = await doFetch(endpoint, {
          method: 'POST',
          headers,
          credentials: options.request.credentials,
          body: JSON.stringify(operation(options, doc, variables)),
          signal: abort.signal,
        })
      }
      finally {
        clearTimeout(timer)
      }
      const { onResponse } = options.request
      if (onResponse) await (options.runWithContext ? options.runWithContext(() => onResponse(res, ctx)) : onResponse(res, ctx))

      if (!res.ok || !res.body || !res.headers.get('content-type')?.includes('text/event-stream')) {
        const body = await res.json().catch(() => ({})) as GraphQLResponse
        const retryAfter = parseRetryAfter(res.headers.get('retry-after'))
        if (body.errors?.length) throw new GraphQLRequestError(body.errors, res.status, retryAfter)
        if (!res.ok) throw Object.assign(new Error(`[nuxt-airplane] ${res.status} ${res.statusText}`), { status: res.status, retryAfter })
        throw fatal(`"${doc.name}" was not answered with an event stream. If the server takes subscriptions over WebSocket, set \`subscriptions.protocol\` to 'ws' in the module options.`)
      }

      sink.open()
      for await (const { event, data } of serverSentEvents(res.body)) {
        if (event === 'complete') return sink.complete()
        // Servers that name no event send results only.
        if ((event === 'next' || event === 'message') && data) sink.next(JSON.parse(data) as GraphQLResponse)
      }
      throw new Error(`[nuxt-airplane] The connection of "${doc.name}" was closed`)
    }
  }
}

/** The events of a `text/event-stream` body, as they come. */
export async function* serverSentEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string, data: string }> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffered = ''
  let event = ''
  let data: string[] = []
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      buffered += decoder.decode(value, { stream: true })
      // A `\r` at the very end may be half of a `\r\n`: it waits for the next chunk.
      const lines = buffered.split(/\r\n|\n|\r(?!$)/)
      buffered = lines.pop()!
      for (const line of lines) {
        if (!line) {
          if (event || data.length) yield { event: event || 'message', data: data.join('\n') }
          event = ''
          data = []
          continue
        }
        const colon = line.indexOf(':')
        // A line that starts with a colon is a comment, which servers send to keep the connection open.
        if (colon === 0) continue
        const field = colon < 0 ? line : line.slice(0, colon)
        const content = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '')
        if (field === 'event') event = content
        else if (field === 'data') data.push(content)
      }
    }
  }
  finally {
    reader.cancel().catch(() => {})
  }
}

// ---------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------

/** How often an idle socket is checked. One that answers nothing from one check to the next is dead. */
const PING_EVERY = 20_000
/** How long a socket nobody uses stays, so moving between pages does not open a new one each time. */
const SOCKET_LINGER = 3000
/** Close codes that say the client did something wrong, which it would do again. */
const FATAL_CODES = new Set([4004, 4005, 4400, 4406, 4409])

type Message
  = | { type: 'connection_ack' | 'ping' | 'pong' }
    | { type: 'next', id: string, payload: GraphQLResponse }
    | { type: 'error', id: string, payload: GraphQLError[] }
    | { type: 'complete', id: string }

interface Connection {
  /** Resolves with the socket once the server has let it in; never rejects, `end` tells the subscriptions. */
  ready: Promise<WebSocket>
  subscriptions: Map<string, SubscriptionSink>
  linger?: ReturnType<typeof setTimeout>
  /** Closes the socket and tells every subscription on it why. */
  end: (error: Error) => void
}

function socketSubscriber(options: SubscriberOptions, endpoint: string): Transport {
  let connection: Connection | undefined
  let nextId = 0

  /** What the server is told who this is with: a browser cannot put headers on a WebSocket. */
  async function connectionParams(ctx: AirplaneRequestContext) {
    const { connectionParams: own } = options.request
    if (own !== undefined) return typeof own === 'function' ? await (options.runWithContext ? options.runWithContext(() => own(ctx)) : own(ctx)) : own
    const { 'content-type': _, ...headers } = await requestHeaders(options, ctx)
    return headers
  }

  function connect(ctx: AirplaneRequestContext): Connection {
    let socket: WebSocket | undefined
    let pinger: ReturnType<typeof setInterval> | undefined
    let over = false
    let quiet = false
    const subscriptions: Connection['subscriptions'] = new Map()

    const end = (error: Error) => {
      if (over) return
      over = true
      if (connection === self) connection = undefined
      clearInterval(pinger)
      clearTimeout(timer)
      clearTimeout(self.linger)
      socket?.close(1000)
      for (const sink of subscriptions.values()) sink.fail(error)
      subscriptions.clear()
    }
    const timer = setTimeout(() => end(new Error('[nuxt-airplane] The subscription socket got no answer in time')), options.request.timeout ?? CONNECT_TIMEOUT)

    const ready = new Promise<WebSocket>((resolve) => {
      void (async () => {
        const params = await connectionParams(ctx)
        if (over) return
        const url = new URL(endpoint, globalThis.location?.href)
        url.protocol = url.protocol.replace(/^http/, 'ws')
        const ws = socket = new WebSocket(url, 'graphql-transport-ws')
        const send = (message: unknown) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(message))
        ws.addEventListener('open', () => send({ type: 'connection_init', payload: params }))
        ws.addEventListener('close', ({ code, reason }) => {
          const why = `The subscription socket was closed${reason ? `: ${reason}` : ''} (${code})`
          end(FATAL_CODES.has(code) ? fatal(why) : new Error(`[nuxt-airplane] ${why}`))
        })
        ws.addEventListener('message', ({ data }) => {
          quiet = false
          const message = JSON.parse(String(data)) as Message
          if (message.type === 'ping') return send({ type: 'pong' })
          if (message.type === 'connection_ack') {
            clearTimeout(timer)
            // A socket can be dead without anyone having closed it: a laptop that slept, a network that changed.
            pinger = setInterval(() => {
              if (quiet) return end(new Error('[nuxt-airplane] The subscription socket stopped answering'))
              quiet = true
              send({ type: 'ping' })
            }, PING_EVERY)
            return resolve(ws)
          }
          if (!('id' in message)) return
          const sink = subscriptions.get(message.id)
          if (message.type === 'next') return sink?.next(message.payload)
          subscriptions.delete(message.id)
          rest()
          if (message.type === 'error') sink?.fail(new GraphQLRequestError(message.payload))
          else sink?.complete()
        })
      })().catch(error => end(asError(error)))
    })

    const self: Connection = { ready, subscriptions, end }
    return self
  }

  /** Lets go of a socket nobody has used for a while. */
  function rest() {
    const idle = connection
    if (!idle || idle.subscriptions.size) return
    clearTimeout(idle.linger)
    idle.linger = setTimeout(() => idle.subscriptions.size || idle.end(new Error('[nuxt-airplane] Unused')), SOCKET_LINGER)
  }

  return (doc, variables, sink) => {
    const current = connection ??= connect(contextOf(doc, variables))
    clearTimeout(current.linger)
    const id = String(++nextId)
    current.subscriptions.set(id, sink)
    void current.ready.then((ws) => {
      if (!current.subscriptions.has(id) || ws.readyState !== WebSocket.OPEN) return
      // The protocol wants a text, also when the hash says it all.
      ws.send(JSON.stringify({ id, type: 'subscribe', payload: { ...operation(options, doc, variables), query: operation(options, doc, variables).query ?? '', operationName: doc.name } }))
      sink.open()
    })
    return () => {
      if (!current.subscriptions.delete(id)) return
      void current.ready.then(ws => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ id, type: 'complete' })))
      rest()
    }
  }
}
