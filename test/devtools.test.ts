// What the DevTools tab is told: the recorder and the bridge around a real
// client, with the handlers on the page and in a worker.
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { devtoolsOn } from '../src/devtools'
import { createAirplaneClient, type AirplaneClient } from '../src/runtime/client'
import type { Collected } from '../src/runtime/devtools/trace'
import { traceHandlers } from '../src/runtime/devtools/trace'
import { BRIDGE, createDevtools, noteOn, type Bridge } from '../src/runtime/devtools/bridge'
import { declared, template } from '../src/runtime/devtools/ui/format'
import { createEngine } from '../src/runtime/engine'
import { createDb } from '../src/runtime/db'
import { tablesInCode } from '../src/runtime/devtools/flow'
import { watchTables } from '../src/runtime/devtools/watch-tables'
import { resultAccessor } from '../src/runtime/helpers'
import type { AirplaneDexie, OperationDocument } from '../src/runtime/types'
import { remoteEngine, serveEngine, type Port } from '../src/runtime/worker'

interface Site { id: string, name: string }

const documents: Record<string, OperationDocument> = {
  GetSites: { name: 'GetSites', kind: 'query', source: 'query GetSites { sites { id name } }' },
  CountSites: { name: 'CountSites', kind: 'query', source: 'query CountSites { count }' },
  CreateSite: { name: 'CreateSite', kind: 'mutation', source: 'mutation CreateSite($name: String!) { createSite(name: $name) { id name } }' },
  RenameSite: { name: 'RenameSite', kind: 'mutation', source: 'mutation RenameSite($id: ID!, $name: String!) { renameSite(id: $id, name: $name) { id name } }' },
  DeleteSite: { name: 'DeleteSite', kind: 'mutation', source: 'mutation DeleteSite($id: ID!) { deleteSite(id: $id) }' },
}

type Ctx<V = unknown> = { db: AirplaneDexie, variables: V }
const sites = (db: AirplaneDexie) => db.table<Site, string>('Site')

const handlers = {
  queryHandlers: {
    GetSites: {
      store: ({ db }: Ctx, data: { sites: Site[] }) => sites(db).bulkPut(data.sites),
      read: async ({ db }: Ctx) => ({ sites: await sites(db).toArray() }),
    },
  },
  subscriptionHandlers: {},
  mutationHandlers: {
    CreateSite: {
      apply: ({ db, variables, tempId }: Ctx<{ name: string }> & { tempId: () => string }) => sites(db).put({ id: tempId(), name: variables.name }),
      reconcile: ({ tempIds, resolve }: { tempIds: string[], resolve: (tempId: string, id: string) => Promise<void> }, result: { createSite: Site }) => resolve(tempIds[0]!, result.createSite.id),
    },
    RenameSite: {
      apply: ({ db, variables }: Ctx<Site>) => sites(db).update(variables.id, { name: variables.name }),
      merge: (a: Site, b: Site) => a.id === b.id && b,
    },
    DeleteSite: { apply: ({ db, variables }: Ctx<Site>) => sites(db).delete(variables.id) },
  },
  stores: { stores: {} },
  request: {},
} as unknown as Collected

const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
  const { query, variables } = JSON.parse(init!.body as string) as { query: string, variables: Record<string, string> }
  const op = /(?:query|mutation) (\w+)/.exec(query)![1]
  if (variables?.name === 'bad') return Response.json({ errors: [{ message: 'name rejected' }] })
  if (op === 'GetSites') return Response.json({ data: { sites: [{ id: 's1', name: 'North' }, { id: 's2', name: 'South' }] } })
  if (op === 'CreateSite') return Response.json({ data: { createSite: { id: 's9', name: variables.name } } })
  if (op === 'RenameSite') return Response.json({ data: { renameSite: variables } })
  return Response.json({ data: op === 'CountSites' ? { count: 2 } : { deleteSite: true } })
})

/** Two ends of a channel, each hearing what the other posts, in order. */
function channel(): [Port, Port] {
  const heard: ((event: { data?: unknown }) => void)[][] = [[], []]
  const end = (mine: number): Port => ({
    postMessage: message => queueMicrotask(() => heard[1 - mine]!.forEach(listener => listener({ data: structuredClone(message) }))),
    addEventListener: (type, listener) => {
      if (type === 'message') heard[mine]!.push(listener)
    },
  })
  return [end(0), end(1)]
}

let n = 0
let client: AirplaneClient
let app: Bridge

function start(inWorker: boolean) {
  const config = { endpoint: 'http://api.test/graphql', dbName: `devtools-${++n}`, documentsHash: 'h', documents, entities: { Site: { key: 'id' } } }
  let port: Port | undefined
  if (inWorker) {
    const [page, worker] = channel()
    port = page
    const traced = traceHandlers(handlers, trace => worker.postMessage({ trace }))
    serveEngine(worker, init => createEngine({ ...init, ...traced } as never))
  }
  const remote = port && remoteEngine(port, config as never)
  const devtools = createDevtools({ documents, files: { GetSites: { file: '/app/get-sites.ts', label: 'get-sites.ts' } }, worker: port })
  client = createAirplaneClient({ ...config, ...devtools.trace(handlers), tap: devtools.tap, remote, request: { fetch: fetchMock as never } } as never)
  app = devtools.attach(client)
}

const steps = (name: string) => app.activity().find(e => e.name === name)?.steps.map(s => s.label)

beforeEach(() => {
  vi.stubGlobal('window', new EventTarget())
})
afterEach(() => {
  fetchMock.mockClear()
  vi.unstubAllGlobals()
})

describe.each([['on the page', false], ['in a worker', true]])('with the handlers %s', (_, inWorker) => {
  beforeEach(() => start(inWorker))

  it('follows a query from the request to the tables', async () => {
    await app.run('GetSites', {})
    expect(steps('GetSites')).toEqual(['requested', 'stored', 'store'])
    const [entry] = app.activity()
    expect(entry).toMatchObject({ kind: 'query', status: 'done' })
    expect(entry!.steps.every(s => typeof s.ms === 'number')).toBe(true)
    await vi.waitFor(() => expect(app.activity()[0]!.steps[1]!.detail).toBe('holds Site × 2'))
    expect(app.answer(entry!.id)).toContain('North')
  })

  it('follows a mutation from the queue to the server and off it', async () => {
    await app.run('GetSites', {})
    app.goOffline()
    expect(await app.run('CreateSite', { name: 'West' })).toBe('Queued as #1: Create site')
    expect(app.activity()[0]).toMatchObject({ name: 'CreateSite', status: 'queued', mutation: 1 })
    expect(steps('CreateSite')).toEqual(['queued', 'apply'])
    app.goOnline()
    await app.sync()
    await vi.waitFor(() => expect(client.state.pending).toHaveLength(0))
    expect(steps('CreateSite')).toEqual(['queued', 'apply', 'sent', 'reconciled', 'reconcile', 'taken off the queue'])
    expect(app.activity().find(e => e.name === 'CreateSite')!.status).toBe('done')
  })

  it('keeps every attempt of a refused mutation under one entry', async () => {
    await app.run('RenameSite', { id: 's1', name: 'bad' })
    await vi.waitFor(() => expect(app.queue()[0]?.status).toBe('failed'))
    expect(app.queue()[0]!.error).toBe('name rejected')
    await app.retry(1)
    await vi.waitFor(() => expect(steps('RenameSite')).toContain('sent, attempt 2'))
    const renames = app.activity().filter(e => e.name === 'RenameSite')
    expect(renames).toHaveLength(1)
    expect(renames[0]!.steps.find(s => s.label === 'sent')!.error).toBe('name rejected')
  })

  it('says what was merged and what went with a roll back', async () => {
    app.goOffline()
    await app.run('CreateSite', { name: 'West' })
    const id = (await app.rows('Site', 0, 10)).rows[0]!.key
    await app.run('RenameSite', { id, name: 'A' })
    await app.run('RenameSite', { id, name: 'B' })
    const [second, first] = app.activity()
    expect(second!.status).toBe('merged')
    expect(first).toMatchObject({ status: 'queued', variables: { id, name: 'B' } })
    await vi.waitFor(() => expect(app.queue().map(m => m.dependents)).toEqual([1, 0]))
    expect(await app.rollback(1)).toBe(2)
    expect(app.activity().map(e => e.status)).toEqual(['merged', 'rolled back', 'rolled back'])
  })

  it('shows rows as the app does, with the server\'s version of those an unsent change touched', async () => {
    await app.run('GetSites', {})
    app.goOffline()
    await app.run('RenameSite', { id: 's1', name: 'Up' })
    await app.run('DeleteSite', { id: 's2' })
    await app.run('CreateSite', { name: 'West' })
    const { total, rows } = await app.rows('Site', 0, 10)
    expect(total).toBe(3)
    expect(rows).toEqual([
      { key: 's2', changed: true, server: { id: 's2', name: 'South' } },
      { key: 's1', changed: true, shown: { id: 's1', name: 'Up' }, server: { id: 's1', name: 'North' } },
      { key: expect.stringMatching(/^tmp-/), changed: true, shown: expect.objectContaining({ name: 'West' }) },
    ])
    // The same rows, a page at a time.
    const paged = [await app.rows('Site', 0, 1), await app.rows('Site', 1, 1), await app.rows('Site', 2, 1)].flatMap(p => p.rows)
    expect(paged).toEqual(rows)
    expect((await app.tables()).find(t => t.name === 'Site')).toMatchObject({ own: false, count: 2, changed: 3 })
  })
})

describe.each([['on the page', false], ['in a worker', true]])('the data flow with the handlers %s', (_, inWorker) => {
  beforeEach(() => start(inWorker))

  it('is guessed from the code first, then what was seen', async () => {
    const links = async (name: string) => (await app.flow(name)).links
    expect(await links('GetSites')).toEqual([])
    await app.run('GetSites', {})
    expect(await links('GetSites')).toEqual([{ hook: 'store', table: 'Site', write: true, seen: true }])
    const { unsubscribe } = client.watchQuery('GetSites', {})!
    await vi.waitFor(async () => expect(await links('GetSites')).toContainEqual({ hook: 'read', table: 'Site', read: true, seen: true }))
    unsubscribe()
    await app.run('CreateSite', { name: 'West' })
    await vi.waitFor(async () => expect((await app.flow('CreateSite')).hooks.find(h => h.name === 'reconcile')).toMatchObject({ ran: true, resolves: true }))
    const { tables } = await app.flow('CreateSite')
    expect(tables).toEqual([{ name: 'Site', others: [{ name: 'GetSites', kind: 'query', read: true, write: true }] }])
  })
})

describe('the bridge', () => {
  beforeEach(() => start(false))

  it('is on the window, and says when something changed', async () => {
    expect((window as never)[BRIDGE]).toBe(app)
    const heard = vi.fn()
    const stop = app.onChange(heard)
    await app.run('GetSites', {})
    await vi.waitFor(() => expect(heard).toHaveBeenCalled())
    stop()
    await new Promise(r => setTimeout(r, 200))
    heard.mockClear()
    await app.run('GetSites', {})
    await new Promise(r => setTimeout(r, 200))
    expect(heard).not.toHaveBeenCalled()
  })

  it('lists the operations with their handler file and hooks', () => {
    const operations = Object.fromEntries(app.operations().map(o => [o.name, o]))
    expect(operations.GetSites).toMatchObject({ file: { label: 'get-sites.ts' }, hooks: [{ name: 'store', on: true }, { name: 'read', on: true }], note: undefined })
    expect(operations.CountSites!.note).toMatchObject({ missing: 'handler' })
  })

  it('asks the server nothing while offline', async () => {
    app.goOffline()
    await expect(app.run('GetSites', {})).rejects.toThrow('Offline')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('says a query without a handler was not kept', async () => {
    await app.run('CountSites', {})
    expect(app.activity()[0]).toMatchObject({ status: 'done', steps: [{ label: 'requested' }, { label: 'not kept' }] })
  })

  it('keeps the last 200 entries, and what is still queued when cleared', async () => {
    app.goOffline()
    await app.run('CreateSite', { name: 'West' })
    app.clearActivity()
    expect(app.activity().map(e => e.name)).toEqual(['CreateSite'])
    app.goOnline()
    await app.sync()
    for (let i = 0; i < 205; i++) await client.fetchQuery('CountSites', {})
    expect(app.activity()).toHaveLength(200)
    app.clearActivity()
    expect(app.activity()).toHaveLength(0)
  })
})

it('hands back what a hook returns, and reports what it throws', async () => {
  const runs: unknown[] = []
  const boom = () => {
    throw new Error('boom')
  }
  const traced = traceHandlers({ ...handlers, mutationHandlers: { A: { apply: boom, describe: () => 'said', merge: async () => boom() } } } as never, run => runs.push(run))
  const { A } = traced.mutationHandlers as unknown as Record<string, Record<string, () => unknown>>
  expect(A!.describe!()).toBe('said')
  expect(A!.apply).toThrow('boom')
  await expect(A!.merge!()).rejects.toThrow('boom')
  expect(runs).toMatchObject([{ hook: 'describe' }, { hook: 'apply', error: 'boom' }, { hook: 'merge', error: 'boom' }])
})

describe('the tables a hook uses', () => {
  const use = async (hook: (ctx: { db: AirplaneDexie, result: (name: string) => { get: () => Promise<unknown> } }) => unknown) => {
    const db = createDb(`uses-${++n}`, { Site: '&id, name', Item: '&id' })
    await sites(db).put({ id: 's1', name: 'North' })
    const { context, used } = watchTables({ db, result: resultAccessor(db) } as never)
    const returned = await hook(context as never)
    return { returned, tables: used.tables, db }
  }

  it('tells reads from writes, through a chain and a helper', async () => {
    const rename = (table: ReturnType<typeof sites>) => table.where('name').equals('North').modify({ name: 'Up' })
    const { db, tables } = await use(({ db }) => rename(sites(db)))
    expect(tables).toEqual({ Site: { write: true } })
    expect(await sites(db).get('s1')).toEqual({ id: 's1', name: 'Up' })
    expect((await use(({ db }) => sites(db).orderBy('name').filter(s => s.name > 'A').toArray()))).toMatchObject({ returned: [{ id: 's1' }], tables: { Site: { read: true } } })
    expect((await use(({ result }) => result('GetSites').get())).tables).toEqual({ results: { read: true } })
  })

  it('works inside a transaction, and counts a table only named as unused', async () => {
    const { tables, returned } = await use(({ db }) => db.transaction('rw', sites(db), db.table('Item'), async () => {
      await sites(db).put({ id: 's2', name: (await sites(db).get('s1'))!.name })
      return sites(db).count()
    }))
    expect(returned).toBe(2)
    expect(tables).toEqual({ Site: { read: true, write: true } })
  })

  it('finds them in the code', () => {
    const names = ['Site', 'SiteItem', 'Order']
    expect(tablesInCode('({ db }) => db.SiteItem.toArray()', names)).toEqual(['SiteItem'])
    expect(tablesInCode('({ db }) => db.table("Order").get(1)', names)).toEqual(['Order'])
    expect(tablesInCode('() => "Order a Site"', names)).toEqual([])
    // Names are matched as they are, whatever characters they have.
    expect(tablesInCode('db.table("a.b")', ['a.b', 'a+b', 'a\\'])).toEqual(['a.b'])
    expect(tablesInCode('db.table("axb")', ['a.b'])).toEqual([])
  })
})

it('points out the hook whose absence surprises', () => {
  const missing = (kind: OperationDocument['kind'], ...hooks: string[]) => noteOn(kind, hook => hooks.includes(hook))?.missing
  expect(missing('query')).toBe('handler')
  expect(missing('query', 'store')).toBe('read')
  expect(missing('query', 'read')).toBe('store')
  expect(missing('query', 'store', 'read')).toBeUndefined()
  expect(missing('mutation', 'reconcile')).toBe('apply')
  expect(missing('subscription')).toBe('store')
})

it('starts the variables from what the operation declares', () => {
  const source = 'query Find($id: ID!, $tags: [String!]!, $first: Int = 10, $in: SiteInput!) { find { id } }'
  expect(declared(source)).toEqual([{ name: 'id', type: 'ID!' }, { name: 'tags', type: '[String!]!' }, { name: 'first', type: 'Int' }, { name: 'in', type: 'SiteInput!' }])
  expect(JSON.parse(template(source, { open: true }))).toEqual({ id: '', tags: [], in: {}, open: true })
  expect(template('query All { all }')).toBe('{}')
})

it('is there in development with DevTools on, and nowhere else', () => {
  const on = (options: object) => devtoolsOn({ options: { dev: true, test: false, builder: '@nuxt/vite-builder', ...options } } as never)
  expect(on({})).toBe(true)
  expect(on({ devtools: { enabled: true } })).toBe(true)
  expect(on({ dev: false })).toBe(false)
  expect(on({ devtools: false })).toBe(false)
  expect(on({ devtools: { enabled: false } })).toBe(false)
  expect(on({ builder: '@nuxt/webpack-builder' })).toBe(false)
})
