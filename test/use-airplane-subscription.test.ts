// useAirplaneSubscription against a real client, with a server whose event
// streams the test holds: what is stored, shown, closed and opened again.
import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import { createAirplaneClient, type AirplaneClient, type AirplaneClientOptions } from '../src/runtime/client'
import type { AirplaneDexie, MutationHandlers, OperationDocument, QueryHandlers, SubscriptionHandlers } from '../src/runtime/types'

let client: AirplaneClient | undefined
vi.mock('#app', () => ({ useNuxtApp: () => ({ $airplane: client }) }))
const { useAirplaneSubscription } = await import('../src/runtime/composables/useAirplaneSubscription')
const { useAirplaneQuery } = await import('../src/runtime/composables/useAirplaneQuery')

interface Item { id: string, siteId: string, qty: number }
const items = (db: AirplaneDexie) => db.table<Item, string>('Item')

const documents: Record<string, OperationDocument> = {
  GetItems: { name: 'GetItems', kind: 'query', source: 'query GetItems { items { id siteId qty } }', variables: [] },
  GetOther: { name: 'GetOther', kind: 'query', source: 'query GetOther { other }', variables: [] },
  SetQty: { name: 'SetQty', kind: 'mutation', source: 'mutation SetQty($id: ID!, $qty: Int!) { setQty(id: $id, qty: $qty) { id } }', variables: ['id', 'qty'] },
  ItemChanged: { name: 'ItemChanged', kind: 'subscription', source: 'subscription ItemChanged($siteId: ID!) { itemChanged(siteId: $siteId) { id siteId qty } }', variables: ['siteId'] },
  Ping: { name: 'Ping', kind: 'subscription', source: 'subscription Ping { ping }', variables: [] },
}

const store = ({ db }: { db: AirplaneDexie }, data: { itemChanged: Item }) => items(db).put(data.itemChanged)
const keepOnly = { ItemChanged: { store } } as unknown as SubscriptionHandlers
const withRead = {
  ItemChanged: {
    local: { empty: false },
    store,
    read: async ({ db, variables, local }: { db: AirplaneDexie, variables: { siteId: string }, local: { empty: boolean } }) => ({
      itemChanged: (await items(db).toArray()).filter(i => i.siteId === variables.siteId && (!local.empty || i.qty === 0)),
    }),
  },
} as unknown as SubscriptionHandlers

/** One subscription as the server sees it. */
interface Stream {
  op: string
  variables: Record<string, unknown> | undefined
  open: boolean
  send: (data: unknown) => void
  errors: (errors: { message: string, extensions?: Record<string, unknown> }[]) => void
  complete: () => void
  cut: () => void
}

let n = 0
function setup(extra: Partial<AirplaneClientOptions> = {}) {
  const streams: Stream[] = []
  const queries: string[] = []
  const serverItems: Item[] = [{ id: 'a', siteId: 's1', qty: 1 }]
  /** Answers the next subscriptions this way instead of opening them. */
  const refuse: (() => Response)[] = []
  const fetch = async (_: unknown, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as { query: string, variables?: Record<string, unknown> }
    const [, kind, op] = /^(\w+) (\w+)/.exec(body.query)!
    if (kind !== 'subscription') {
      queries.push(op!)
      return Response.json({ data: { items: structuredClone(serverItems), other: 1, setQty: { id: 'a' } } })
    }
    if (refuse.length) return refuse.shift()!()
    let out!: ReadableStreamDefaultController<Uint8Array>
    const write = (text: string) => out.enqueue(new TextEncoder().encode(text))
    const stream: Stream = {
      op: op!,
      variables: body.variables,
      open: true,
      send: data => write(`event: next\ndata: ${JSON.stringify({ data })}\n\n`),
      errors: errors => write(`event: next\ndata: ${JSON.stringify({ errors })}\n\n`),
      complete: () => write('event: complete\ndata:\n\n'),
      cut: () => {
        stream.open = false
        out.close()
      },
    }
    init.signal!.addEventListener('abort', () => (stream.open = false))
    streams.push(stream)
    return new Response(new ReadableStream({ start: c => void (out = c), cancel: () => void (stream.open = false) }), { headers: { 'content-type': 'text/event-stream' } })
  }
  client = createAirplaneClient({
    endpoint: 'http://api.test/graphql',
    dbName: `subscription-${++n}`,
    documentsHash: 'h',
    documents,
    entities: { Item: { key: 'id' } },
    mutationHandlers: {
      SetQty: { apply: ({ db, variables }: { db: AirplaneDexie, variables: Item }) => items(db).update(variables.id, { qty: variables.qty }) },
    } as unknown as MutationHandlers,
    queryHandlers: {
      GetItems: { store: ({ db }: { db: AirplaneDexie }, data: { items: Item[] }) => items(db).bulkPut(data.items), read: async ({ db }: { db: AirplaneDexie }) => ({ items: await items(db).toArray() }) },
      GetOther: { store: 'result' },
    } as unknown as QueryHandlers,
    subscriptionHandlers: keepOnly,
    stores: { stores: {} },
    storage: null,
    request: { fetch: fetch as unknown as typeof globalThis.fetch },
    ...extra,
  })
  return { client, streams, queries, refuse, serverItems }
}

const until = (check: () => unknown) => vi.waitFor(() => {
  if (!check()) throw new Error('not yet')
}, { timeout: 4000, interval: 5 })
const settle = () => new Promise(r => setTimeout(r, 40))

const scopes: ReturnType<typeof effectScope>[] = []
function run<T>(fn: () => T) {
  const scope = effectScope()
  scopes.push(scope)
  return Object.assign(scope.run(fn) as T & object, { stop: () => scope.stop() })
}
afterEach(() => {
  scopes.splice(0).forEach(s => s.stop())
  vi.restoreAllMocks()
})
type Options = Parameters<typeof useAirplaneSubscription>[2]
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const follow = (name: string, variables?: any, options?: any) => run(() => useAirplaneSubscription(name as never, variables as never, options as Options)) as any
const query = (name: string) => run(() => useAirplaneQuery(name as never))

describe('events', () => {
  it('go through `store` into the tables, so a query that reads them follows; `data` is the last event', async () => {
    const { streams } = setup()
    const list = query('GetItems')
    const s = follow('ItemChanged', { siteId: 's1' })
    expect(s.loading.value).toBe(true)
    await until(() => s.connected.value)
    expect(s.loading.value).toBe(false)
    expect(streams.map(x => [x.op, x.variables])).toEqual([['ItemChanged', { siteId: 's1' }]])
    await until(() => (list.data.value as { items: Item[] } | null)?.items.length === 1)

    streams[0]!.send({ itemChanged: { id: 'a', siteId: 's1', qty: 7 } })
    await until(() => (list.data.value as unknown as { items: Item[] }).items[0]!.qty === 7)
    expect(s.data.value).toEqual({ itemChanged: { id: 'a', siteId: 's1', qty: 7 } })
    expect(s.updatedAt.value).toBeTypeOf('number')
  })

  it('reach `onData` every one, in order, once stored', async () => {
    const { client, streams } = setup()
    const seen: [number, number | undefined][] = []
    const s = follow('ItemChanged', { siteId: 's1' }, { onData: async (d: { itemChanged: Item }) => {
      const { qty } = d.itemChanged
      seen.push([qty, (await items(client.db).get('a'))?.qty])
    } })
    await until(() => s.connected.value)
    for (let qty = 1; qty <= 5; qty++) streams[0]!.send({ itemChanged: { id: 'a', siteId: 's1', qty } })
    await until(() => seen.length === 5)
    expect(seen.map(([qty]) => qty)).toEqual([1, 2, 3, 4, 5])
    expect(seen.every(([qty, stored]) => stored! >= qty)).toBe(true)
  })

  it('without a handler are handed over and nothing is kept', async () => {
    const { client, streams } = setup()
    const s = follow('Ping')
    await until(() => s.connected.value)
    streams[0]!.send({ ping: 1 })
    await until(() => s.data.value)
    expect(s.data.value).toEqual({ ping: 1 })
    expect(await client.db.queries.count()).toBe(0)
  })

  it('sit under the queue: a change not sent yet stays on top, and rolls back to what the event said', async () => {
    const { client, streams } = setup({ autoStart: false })
    await client.fetchQuery('GetItems', undefined)
    const s = follow('ItemChanged', { siteId: 's1' })
    await until(() => s.connected.value)
    const row = await client.enqueue('SetQty', { id: 'a', qty: 50 })
    streams[0]!.send({ itemChanged: { id: 'a', siteId: 's1', qty: 9 } })
    await until(() => s.data.value)
    expect((await items(client.db).get('a'))!.qty).toBe(50)
    await client.rollback(row.id)
    expect((await items(client.db).get('a'))!.qty).toBe(9)
  })

  it('one that cannot be stored is an error, and the next is taken in', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { streams } = setup({ subscriptionHandlers: { ItemChanged: { store: (ctx: never, data: { itemChanged: Item }) => {
      if (data.itemChanged.qty < 0) throw new Error('bad event')
      return store(ctx, data)
    } } } as unknown as SubscriptionHandlers })
    const onData = vi.fn()
    const s = follow('ItemChanged', { siteId: 's1' }, { onData })
    await until(() => s.connected.value)
    streams[0]!.send({ itemChanged: { id: 'a', siteId: 's1', qty: -1 } })
    await until(() => s.error.value)
    expect(s.error.value.message).toBe('bad event')
    expect(s.connected.value).toBe(true)
    streams[0]!.send({ itemChanged: { id: 'a', siteId: 's1', qty: 2 } })
    await until(() => s.data.value)
    expect(s.error.value).toBeNull()
    expect(onData).toHaveBeenCalledTimes(1)
  })
})

describe('with a `read`', () => {
  it('`data` is read from the tables, live, also offline from an earlier visit', async () => {
    const { client, streams } = setup({ subscriptionHandlers: withRead })
    const first = follow('ItemChanged', { siteId: 's1' })
    await until(() => first.connected.value)
    streams[0]!.send({ itemChanged: { id: 'a', siteId: 's1', qty: 3 } })
    await until(() => first.data.value?.itemChanged.length === 1)
    first.stop()

    client.goOffline()
    const later = follow('ItemChanged', { siteId: 's1' })
    await until(() => later.data.value?.itemChanged.length === 1)
    expect(later.connected.value).toBe(false)
    expect(later.loading.value).toBe(false)
    expect(streams).toHaveLength(1)
    await items(client.db).update('a', { qty: 4 })
    await until(() => later.data.value.itemChanged[0].qty === 4)
  })

  it('a local variable reads again and leaves the connection alone; its own subscribes anew', async () => {
    const { client, streams } = setup({ subscriptionHandlers: withRead })
    await items(client.db).bulkPut([{ id: 'a', siteId: 's1', qty: 0 }, { id: 'b', siteId: 's1', qty: 2 }, { id: 'c', siteId: 's2', qty: 0 }])
    const siteId = ref('s1')
    const empty = ref(false)
    const s = follow('ItemChanged', () => ({ siteId: siteId.value, empty: empty.value }))
    const ids = () => s.data.value?.itemChanged.map((i: Item) => i.id).join()
    await until(() => ids() === 'a,b' && s.connected.value)
    expect(streams[0]!.variables).toEqual({ siteId: 's1' })
    empty.value = true
    await until(() => ids() === 'a')
    expect(streams).toHaveLength(1)
    siteId.value = 's2'
    await until(() => ids() === 'c' && streams.length === 2)
    await until(() => !streams[0]!.open)
    expect(streams[1]!.variables).toEqual({ siteId: 's2' })
  })
})

describe('one subscription', () => {
  it('is shared by those who ask for the same, and closed with the last', async () => {
    const { client, streams } = setup()
    const a = follow('ItemChanged', { siteId: 's1' })
    const b = follow('ItemChanged', { siteId: 's1' })
    await until(() => a.connected.value && b.connected.value)
    expect(streams).toHaveLength(1)
    streams[0]!.send({ itemChanged: { id: 'a', siteId: 's1', qty: 2 } })
    await until(() => a.data.value && b.data.value)
    a.stop()
    await settle()
    expect(streams[0]!.open).toBe(true)
    b.stop()
    await until(() => !streams[0]!.open)
    expect(client.subscriptions.keys()).toEqual([])
  })

  it('is off while not enabled, and clears when turned off', async () => {
    const { streams } = setup()
    const on = ref(false)
    const s = follow('ItemChanged', { siteId: 's1' }, { enabled: on })
    expect(s.loading.value).toBe(false)
    await settle()
    expect(streams).toHaveLength(0)
    on.value = true
    await until(() => s.connected.value)
    streams[0]!.send({ itemChanged: { id: 'a', siteId: 's1', qty: 2 } })
    await until(() => s.data.value)
    on.value = false
    await nextTick()
    expect([s.data.value, s.connected.value, s.loading.value]).toEqual([null, false, false])
    await until(() => !streams[0]!.open)
  })

  it('keeps its rows from being dropped to make room while it is mounted', async () => {
    const { client, streams } = setup()
    const s = follow('ItemChanged', { siteId: 's1' })
    await until(() => s.connected.value)
    streams[0]!.send({ itemChanged: { id: 'a', siteId: 's1', qty: 2 } })
    await until(() => s.data.value)
    expect(await client.evict()).toBe(0)
    s.stop()
    expect(await client.evict()).toBe(1)
  })
})

describe('the connection', () => {
  it('is let go offline and opened again online, and what was missed is asked for', async () => {
    const { client, streams, queries, serverItems } = setup()
    const list = query('GetItems')
    query('GetOther')
    const s = follow('ItemChanged', { siteId: 's1' })
    await until(() => s.connected.value && queries.length === 2)
    streams[0]!.send({ itemChanged: { id: 'a', siteId: 's1', qty: 2 } })
    await until(() => s.data.value)

    client.goOffline()
    expect(s.connected.value || !streams[0]!.open).toBe(true)
    await until(() => !streams[0]!.open && !s.connected.value)
    // Nobody hears this one.
    serverItems[0]!.qty = 99
    client.goOnline()
    await until(() => streams.length === 2 && s.connected.value)
    await until(() => (list.data.value as unknown as { items: Item[] }).items[0]!.qty === 99)
    // The query that fills the same table, not the one that has nothing to do with it.
    expect(queries).toEqual(['GetItems', 'GetOther', 'GetItems'])
  })

  it('asks for the queries its handler names instead, when it names any', async () => {
    const { client, queries } = setup({ subscriptionHandlers: { ItemChanged: { store, refetch: ['GetOther'] } } as unknown as SubscriptionHandlers })
    query('GetItems')
    query('GetOther')
    const s = follow('ItemChanged', { siteId: 's1' })
    await until(() => s.connected.value && queries.length === 2)
    client.goOffline()
    await nextTick()
    client.goOnline()
    await until(() => queries.length === 3)
    await settle()
    expect(queries[2]).toBe('GetOther')
    expect(queries).toHaveLength(3)
  })

  it('is tried again when it is cut, sooner or later', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const { streams } = setup()
    const s = follow('ItemChanged', { siteId: 's1' })
    await until(() => s.connected.value)
    streams[0]!.cut()
    await until(() => !s.connected.value)
    expect(s.error.value).toBeInstanceOf(Error)
    expect(s.ended.value).toBe(false)
    await until(() => streams.length === 2 && s.connected.value)
    expect(s.error.value).toBeNull()
  })

  it.each([
    ['an HTTP 401', (): Response => Response.json({ errors: [{ message: 'expired' }] }, { status: 401, headers: { 'retry-after': '0.2' } })],
    ['errors and nothing else', (): Response => new Response('event: next\ndata: {"errors":[{"message":"expired","extensions":{"code":"UNAUTHENTICATED"}}]}\n\nevent: complete\ndata:\n\n', { headers: { 'content-type': 'text/event-stream' } })],
  ])('tries again after an answer about the session: %s', async (_, answer) => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const { streams, refuse } = setup()
    refuse.push(answer)
    const s = follow('ItemChanged', { siteId: 's1' })
    await until(() => s.error.value)
    expect(s.ended.value).toBe(false)
    await until(() => streams.length === 1 && s.connected.value)
    expect(s.error.value).toBeNull()
  })

  it('ends when the server refuses it, until it is restarted', async () => {
    const { client, streams, refuse } = setup()
    refuse.push(() => Response.json({ errors: [{ message: 'not yours', extensions: { code: 'FORBIDDEN' } }] }))
    const s = follow('ItemChanged', { siteId: 's1' })
    await until(() => s.ended.value)
    expect(s.error.value.message).toBe('not yours')
    expect(s.loading.value).toBe(false)
    // Not by itself, also not when the network comes back.
    client.goOffline()
    client.goOnline()
    await settle()
    expect(streams).toHaveLength(0)
    s.restart()
    await until(() => s.connected.value)
    expect([s.ended.value, s.error.value]).toEqual([false, null])
  })

  it('ends when the server completes it, with the last event in', async () => {
    const { streams } = setup()
    const s = follow('ItemChanged', { siteId: 's1' })
    await until(() => s.connected.value)
    streams[0]!.send({ itemChanged: { id: 'a', siteId: 's1', qty: 2 } })
    streams[0]!.complete()
    await until(() => s.ended.value && s.data.value)
    expect([s.connected.value, s.error.value]).toEqual([false, null])
  })
})
