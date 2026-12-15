// Build-time pieces: document loading with fragment resolution, type
// generation, and schema loading from file, introspection and the cache.
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Kind, buildSchema, graphqlSync, getIntrospectionQuery, parse, visit, type SelectionSetNode } from 'graphql'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateTypes, loadDocuments, loadSchema } from '../src/codegen'

const SDL = `
  type Site { id: ID!, name: String!, archived: Boolean! }
  type Query { sites(archived: Boolean): [Site!]!, site(id: ID!): Site }
  type Mutation { renameSite(id: ID!, name: String!): Site! }
  type Subscription { siteChanged(id: ID!): Site! }
`

async function tempDir() {
  return mkdtemp(join(tmpdir(), 'nuxt-airplane-'))
}

const log = () => ({ warn: vi.fn() })

afterEach(() => vi.unstubAllGlobals())

describe('loadDocuments', () => {
  it('collects named operations and inlines the fragments they spread, recursively', async () => {
    const dir = await tempDir()
    await mkdir(join(dir, 'graphql'), { recursive: true })
    await writeFile(join(dir, 'graphql/fragments.gql'), `
      fragment SiteFields on Site { id ...SiteName }
      fragment SiteName on Site { name }
    `)
    await writeFile(join(dir, 'graphql/sites.gql'), `
      query GetSites { sites { ...SiteFields } }
      mutation RenameSite($id: ID!, $name: String!) { renameSite(id: $id, name: $name) { ...SiteName } }
      query GetSite($id: ID!) { site(id: $id) { id } }
    `)
    const logger = log()
    const docs = await loadDocuments(['**/*.gql'], dir, logger)

    expect(Object.keys(docs.operations).sort()).toEqual(['GetSite', 'GetSites', 'RenameSite'])
    expect(docs.operations.GetSites).toMatchObject({ kind: 'query' })
    expect(docs.operations.RenameSite).toMatchObject({ kind: 'mutation' })
    // What each declares is what is sent; any other key passed with it is local, or dropped.
    expect(docs.operations.GetSites!.variables).toEqual([])
    expect(docs.operations.RenameSite!.variables).toEqual(['id', 'name'])
    expect(docs.operations.GetSite!.variables).toEqual(['id'])
    // Both fragments travel with GetSites, only SiteName with RenameSite, none with GetSite.
    expect(docs.operations.GetSites!.source).toMatch(/fragment SiteFields on Site[\s\S]*fragment SiteName on Site/)
    expect(docs.operations.RenameSite!.source).toContain('fragment SiteName')
    expect(docs.operations.RenameSite!.source).not.toContain('fragment SiteFields')
    expect(docs.operations.GetSite!.source).not.toContain('fragment')
    expect(docs.files).toHaveLength(2)
    expect(logger.warn).not.toHaveBeenCalled()
    // The persisted query id: SHA-256 of exactly the text that is sent.
    for (const op of Object.values(docs.operations)) {
      expect(op.hash).toBe(createHash('sha256').update(op.source).digest('hex'))
    }
  })

  it('skips anonymous and duplicate operations, and files that do not parse, with a warning', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'a.gql'), 'query GetSites { sites { id } }\nquery { sites { id } }')
    await writeFile(join(dir, 'b.gql'), 'query GetSites { sites { name } }')
    await writeFile(join(dir, 'broken.gql'), 'query {{{')
    const logger = log()
    const docs = await loadDocuments(['*.gql'], dir, logger)

    expect(Object.keys(docs.operations)).toEqual(['GetSites'])
    expect(docs.operations.GetSites!.source).toContain('id') // the first one wins
    const warnings = logger.warn.mock.calls.map(c => c[0] as string)
    expect(warnings.some(w => /anonymous query/.test(w))).toBe(true)
    expect(warnings.some(w => /Duplicate operation "GetSites"/.test(w))).toBe(true)
    expect(warnings.some(w => /Skipping .*broken\.gql/.test(w))).toBe(true)
  })

  it('warns about unknown fragments but keeps the operation', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'a.gql'), 'query GetSites { sites { ...Missing } }')
    const logger = log()
    const docs = await loadDocuments(['*.gql'], dir, logger)
    expect(docs.operations.GetSites).toBeDefined()
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/unknown fragment "Missing"/))
  })
})

describe('entities', () => {
  const NESTED = buildSchema(`
    type SiteItem { id: ID!, name: String!, onHand: Int! }
    type User { id: ID!, name: String!, email: String! }
    type Team { id: ID!, name: String!, size: Int! }
    union Contact = User | Team
    type Site { id: ID!, name: String!, archived: Boolean!, items: [SiteItem!]!, tags: [String!], owner: User, contact: Contact! }
    type PageInfo { hasNextPage: Boolean! }
    type Query { sites: [Site!]!, site(id: ID!): Site, pageInfo: PageInfo! }
    type Mutation { renameSite(id: ID!, name: String!): Site! }
  `)

  async function nestedDocs() {
    const dir = await tempDir()
    await writeFile(join(dir, 'ops.gql'), `
      fragment SiteFields on Site { id name }
      query GetSites { sites { ...SiteFields archived items { id name onHand } owner { name } contact { ... on User { name } ... on Team { size } } } }
      query GetSite($id: ID!) { site(id: $id) { ...SiteFields tags owner { name email } } }
      query GetSiteItems($id: ID!) { site(id: $id) { id items { id name onHand } } }
      query GetPage { pageInfo { hasNextPage } }
      mutation RenameSite($id: ID!, $name: String!) { renameSite(id: $id, name: $name) { id } }
    `)
    return loadDocuments(['*.gql'], dir, log(), NESTED)
  }

  it('finds the types selected with an id and the union of their fields', async () => {
    const docs = await nestedDocs()
    expect(Object.keys(docs.entities).sort()).toEqual(['Site', 'SiteItem'])
    expect(docs.entities.Site).toEqual({ key: 'id' })
    // The documents are sent as written: nothing is injected.
    expect(docs.operations.GetSites!.source).not.toContain('__typename')
    // Selected in every node selection of Site (GetSites, GetSite): required.
    // Only in some: optional. GetSiteItems and RenameSite only navigate to
    // children or select the id, so they do not loosen the row; `items` is
    // on it all the same. A nested object, another entity included: the
    // fields selected on it there, merged the same way, never the schema
    // type (User has a required email the documents do not always select)
    // and never the other entity's row. A union: one object per member selected.
    expect(docs.rows.Site).toEqual({
      id: { ts: 'string', required: true },
      name: { ts: 'string', required: true },
      archived: { ts: 'boolean', required: false },
      items: { ts: 'Array<{ id: string, name: string, onHand: number }>', required: false, entity: true },
      owner: { ts: '{ name: string, email?: string } | null', required: true },
      contact: { ts: '{ name: string } | { size: number }', required: false },
      tags: { ts: 'Array<string> | null', required: false },
    })
    expect(docs.rows.SiteItem).toEqual({
      id: { ts: 'string', required: true },
      name: { ts: 'string', required: true },
      onHand: { ts: 'number', required: true },
    })
    expect(docs.entities.User).toBeUndefined()
  })

  it('does not count a selection that only reaches below the type through a connection or an embedded object', async () => {
    const schema = buildSchema(`
      enum Status { OPEN, CLOSED }
      type Item { id: ID!, label: String! }
      type ItemConnection { nodes: [Item!], totalCount: Int! }
      type Settings { theme: String! }
      type Site { id: ID!, name: String!, status: Status!, items(first: Int): ItemConnection!, settings: Settings! }
      type Query { site(id: ID!): Site }
    `)
    const dir = await tempDir()
    await writeFile(join(dir, 'ops.gql'), `
      query GetSite($id: ID!) { site(id: $id) { id name status } }
      query GetSiteItems($id: ID!) { site(id: $id) { id items { totalCount nodes { id label } } } }
      query GetSiteSettings($id: ID!) { site(id: $id) { id settings { theme } } }
      query GetSiteKey($id: ID!) { site(id: $id) { siteId: id name } }
    `)
    const docs = await loadDocuments(['*.gql'], dir, log(), schema)
    // GetSite is the only full node selection: name and status required. What
    // the navigation queries reach is on the row, optional, with its own
    // fields required as selected. GetSiteKey aliases the id, so it is not a
    // selection of Site at all.
    expect(docs.rows.Site).toEqual({
      id: { ts: 'string', required: true },
      name: { ts: 'string', required: true },
      status: { ts: 'Status', required: true },
      items: { ts: '{ totalCount: number, nodes: Array<{ id: string, label: string }> | null }', required: false, entity: true },
      settings: { ts: '{ theme: string }', required: false },
    })
    expect(docs.rows.Item).toEqual({ id: { ts: 'string', required: true }, label: { ts: 'string', required: true } })
  })

  it('does not let a mutation\'s result decide what a row holds, unless no query selects the type', async () => {
    const schema = buildSchema(`
      type Site { id: ID!, name: String!, archived: Boolean! }
      type Receipt { id: ID!, total: Int!, note: String }
      type Query { sites: [Site!]! }
      type Mutation { renameSite(id: ID!, name: String!): Site!, pay: Receipt!, refund: Receipt! }
    `)
    const dir = await tempDir()
    await writeFile(join(dir, 'ops.gql'), `
      query GetSites { sites { id name archived } }
      mutation RenameSite($id: ID!, $name: String!) { renameSite(id: $id, name: $name) { id name } }
      mutation Pay { pay { id total note } }
      mutation Refund { refund { id total } }
    `)
    const docs = await loadDocuments(['*.gql'], dir, log(), schema)
    // The rename returns two fields of a row the query stores in full: `archived` stays required.
    expect(docs.rows.Site).toEqual({
      id: { ts: 'string', required: true },
      name: { ts: 'string', required: true },
      archived: { ts: 'boolean', required: true },
    })
    // Only mutations return a receipt, so they decide between themselves.
    expect(docs.rows.Receipt).toEqual({
      id: { ts: 'string', required: true },
      total: { ts: 'number', required: true },
      note: { ts: 'string | null', required: false },
    })
  })

  it('lets a write leave off the fields that hold other entities, which may live in their own table', async () => {
    const schema = buildSchema(`
      type Item { id: ID!, name: String! }
      type Address { city: String! }
      type List { id: ID!, name: String!, address: Address!, items: [Item!]! }
      type Query { lists: [List!]! }
    `)
    const dir = await tempDir()
    await writeFile(join(dir, 'ops.gql'), 'query GetLists { lists { id name address { city } items { id name } } }')
    const docs = await loadDocuments(['*.gql'], dir, log(), schema)
    const out = await generateTypes(schema, docs)
    // Read as it was stored by the query: everything there.
    expect(out).toContain('export type ListRow = { id: string, name: string, address: { city: string }, items: Array<{ id: string, name: string }> }')
    // Written with or without `items`; the address has no table to go to, so it stays required.
    expect(out).toContain(`export type ListRowWrite = Omit<ListRow, "items"> & Partial<Pick<ListRow, "items">>`)
    expect(out).toMatch(/interface NuxtAirplaneWrites \{\s+"List": ListRowWrite\s+\}/)
    // A row with nothing to leave off is written as it is read.
    expect(out).not.toContain('ItemRowWrite')
  })

  /** Type-checks a fixture's handlers against the types generated for its documents. */
  async function typeCheck(handlers: string, nonOptionalTypename = false) {
    const ts = await import('typescript')
    const fixture = fileURLToPath(new URL('./fixtures/rows', import.meta.url))
    const schema = buildSchema(await readFile(join(fixture, 'schema.graphql'), 'utf8'))
    const docs = await loadDocuments(['ops.gql'], fixture, log(), schema, { nonOptionalTypename })
    const dir = await tempDir()
    const types = join(dir, 'nuxt-airplane.d.ts')
    await writeFile(types, await generateTypes(schema, docs, nonOptionalTypename ? { nonOptionalTypename } : {}))
    const program = ts.createProgram([types, join(fixture, handlers)], {
      noEmit: true, strict: true, skipLibCheck: true, types: [],
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
      paths: { '#types': [types] },
    })
    const problems = ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
    return { docs, problems }
  }

  it('types handlers written without a cast, also where two types point at each other', async () => {
    const { docs, problems } = await typeCheck('handlers.ts')
    // Site holds items and each item its site: neither row is typed by the other's.
    expect(docs.rows.Site!.items!.ts).not.toContain('Row')
    expect(docs.rows.Item!.site!.ts).toBe('{ id: string, name: string }')
    expect(problems).toEqual([])
  }, 30_000)

  it('types handlers written without a cast under nonOptionalTypename, where rows carry __typename', async () => {
    const { docs, problems } = await typeCheck('handlers.typename.ts', true)
    expect(docs.rows.Site!.__typename).toEqual({ ts: `'Site'`, required: true })
    expect(docs.rows.Item!.site!.ts).toBe(`{ __typename: 'Site', id: string, name: string }`)
    expect(problems).toEqual([])
  }, 30_000)

  it('types a partly covered union or interface as the result does, so rows go in and come back out', async () => {
    const schema = buildSchema(`
      type Product { id: ID!, title: String!, code: String }
      type ProductNotFound { message: String! }
      union ProductResult = Product | ProductNotFound
      interface Node { id: ID! }
      type Item implements Node { id: ID!, label: String!, product: ProductResult, node: Node, nodes: [Node!]! }
      type Other implements Node { id: ID!, size: Int! }
      type Query { item(id: ID!): Item }
    `)
    const dir = await tempDir()
    await writeFile(join(dir, 'ops.gql'), `
      query GetItem($id: ID!) { item(id: $id) { id label product { ... on Product { title code } } node { id ... on Other { size } } nodes { ... on Other { size } } } }
    `)
    const docs = await loadDocuments(['*.gql'], dir, log(), schema)
    expect(docs.rows.Item).toEqual({
      id: { ts: 'string', required: true },
      label: { ts: 'string', required: true },
      product: { ts: '{ title: string, code: string | null } | Record<PropertyKey, never> | null', required: true },
      node: { ts: '{ id: string, size: number } | { id: string } | null', required: true },
      nodes: { ts: 'Array<{ size: number } | Record<PropertyKey, never>>', required: true },
    })
    // An arm that does not select the id on its own (`... on Other { size }`) makes no table.
    expect(Object.keys(docs.entities).sort()).toEqual(['Item'])
  })

  describe('__typename', () => {
    const schema = buildSchema(`
      type User { id: ID!, name: String! }
      type Team { id: ID!, size: Int! }
      union Contact = User | Team
      interface Node { id: ID! }
      type Item implements Node { id: ID!, label: String!, owner: User, contact: Contact!, node: Node, nodes: [Node!]! }
      type Other implements Node { id: ID!, size: Int! }
      union Hit = Item | Other
      type Query { item(id: ID!): Item, items: [Item!]!, search: [Hit!]! }
      type Mutation { touch(id: ID!): Item! }
      type Subscription { itemChanged: Item! }
    `)
    const OPS = `
      fragment Owner on User { name }
      query GetItem($id: ID!) { item(id: $id) { __typename id label owner { __typename ...Owner } contact { __typename ... on User { name } } node { __typename id } nodes { ... on Other { __typename size } } } }
      query GetItems { items { id label owner { name } contact { ... on Team { size } } } }
      query Search { search { __typename ... on Item { id label } } }
      mutation Touch($id: ID!) { touch(id: $id) { id label } }
      subscription ItemChanged { itemChanged { id label } }
    `

    async function load(nonOptionalTypename = false) {
      const dir = await tempDir()
      await writeFile(join(dir, 'ops.gql'), OPS)
      return loadDocuments(['*.gql'], dir, log(), schema, { nonOptionalTypename })
    }

    /** That every query's result goes into the rows it came from, under the given config. */
    async function assignable(docs: Awaited<ReturnType<typeof load>>, config: Record<string, unknown>) {
      const ts = await import('typescript')
      const dir = await tempDir()
      await writeFile(join(dir, 'types.d.ts'), await generateTypes(schema, docs, config))
      await writeFile(join(dir, 'use.ts'), [
        `import type { GetItemQuery, GetItemsQuery, SearchQuery, ItemRow } from './types'`,
        `declare const one: GetItemQuery, all: GetItemsQuery, found: SearchQuery`,
        `export const rows: ItemRow[] = [one.item!, ...all.items, ...found.search.filter(h => h.__typename === 'Item')]`,
      ].join('\n'))
      const program = ts.createProgram([join(dir, 'use.ts')], { noEmit: true, strict: true, skipLibCheck: true, types: [], moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext })
      return ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
    }

    it('is on a row and the objects in it where it is selected, typed as what the object is', async () => {
      const docs = await load()
      // Nothing is injected by default.
      for (const op of Object.values(docs.operations)) {
        expect(op.source).not.toMatch(/__typename(?![\s\S]*\{)/) // only what the documents select
        expect(op.root).toBeUndefined()
      }
      expect(docs.operations.GetItems!.source).not.toContain('__typename')
      // GetItem selects it, GetItems does not: optional, as any field. Search
      // asks beside the condition, so the Item it narrows to carries it too.
      expect(docs.rows.Item).toEqual({
        __typename: { ts: `'Item'`, required: false },
        id: { ts: 'string', required: true },
        label: { ts: 'string', required: true },
        owner: { ts: `{ __typename?: 'User', name: string } | null`, required: false },
        // In an arm it is the arm's type. Each arm is in one of the two
        // queries that select a contact, so its fields are optional too.
        contact: { ts: `{ __typename?: 'User', name?: string } | { __typename?: 'Team', size?: number }`, required: false },
        // An interface with no arm: any type that implements it.
        node: { ts: `{ __typename: 'Item' | 'Other', id: string } | null`, required: false },
        // What no arm covers: the rest.
        nodes: { ts: `Array<{ __typename: 'Other', size: number } | Record<PropertyKey, never>>`, required: false },
      })
      expect(await assignable(docs, {})).toEqual([])
    }, 30_000)

    it('counts the condition\'s own __typename and the one beside it once', async () => {
      const dir = await tempDir()
      await writeFile(join(dir, 'ops.gql'), 'query Search { search { __typename ... on Item { __typename id label } } }')
      const docs = await loadDocuments(['*.gql'], dir, log(), schema)
      expect(docs.rows.Item!.__typename).toEqual({ ts: `'Item'`, required: true })
      const out = await generateTypes(schema, docs)
      expect(out).toContain(`export type ItemRow = { __typename: 'Item', id: string, label: string }`)
    })

    it('is asked for everywhere under nonOptionalTypename, so the types say what comes back', async () => {
      const docs = await load(true)
      for (const op of Object.values(docs.operations)) {
        expect(op.hash).toBe(createHash('sha256').update(op.source).digest('hex'))
        // Every selection set asks for it once, except a subscription's root, where it is not allowed.
        const sent = parse(op.source)
        const subscriptionRoot = op.kind === 'subscription' ? (sent.definitions[0] as { selectionSet: SelectionSetNode }).selectionSet : null
        visit(sent, {
          SelectionSet: (set) => {
            const typenames = set.selections.filter(s => s.kind === Kind.FIELD && s.name.value === '__typename').length
            expect(typenames).toBe(set === subscriptionRoot ? 0 : 1)
          },
        })
      }
      expect(docs.operations.GetItem!.source).toMatch(/fragment Owner on User \{\s+__typename\s+name/)
      expect(docs.operations.GetItem!.root).toBe('Query')
      expect(docs.operations.Touch!.root).toBe('Mutation')
      expect(docs.operations.ItemChanged!.root).toBeUndefined()
      // Every row and object in it has it, required.
      expect(docs.rows.Item!.__typename).toEqual({ ts: `'Item'`, required: true })
      expect(docs.rows.Item!.owner!.ts).toBe(`{ __typename: 'User', name: string } | null`)
      expect(docs.rows.Item!.contact!.ts).toBe(`{ __typename: 'User', name?: string } | { __typename: 'Team', size?: number }`)
      expect(docs.rows.Item!.nodes!.ts).toBe(`Array<{ __typename: 'Other', size: number } | { __typename: 'Item' }>`)
      expect(await assignable(docs, { nonOptionalTypename: true })).toEqual([])
    }, 30_000)
  })

  it('emits a row type per entity and maps them onto NuxtAirplaneStores', async () => {
    const out = await generateTypes(NESTED, await nestedDocs())
    expect(out).toContain('export type SiteRow = { id: string, name: string, archived?: boolean, items?: Array<{ id: string, name: string, onHand: number }>, owner: { name: string, email?: string } | null, contact?: { name: string } | { size: number }, tags?: Array<string> | null }')
    expect(out).toContain('export type SiteItemRow = { id: string, name: string, onHand: number }')
    expect(out).toContain('"Site": SiteRow')
    expect(out).toContain('"SiteItem": SiteItemRow')
  })

  it('finds nothing without a schema', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'ops.gql'), 'query GetSites { sites { id name } }')
    const docs = await loadDocuments(['*.gql'], dir, log())
    expect(docs.entities).toEqual({})
  })
})

describe('generateTypes', () => {
  async function docs() {
    const dir = await tempDir()
    await writeFile(join(dir, 'ops.gql'), `
      query GetSites($archived: Boolean) { sites(archived: $archived) { id name } }
      mutation RenameSite($id: ID!, $name: String!) { renameSite(id: $id, name: $name) { id } }
      subscription SiteChanged($id: ID!) { siteChanged(id: $id) { id name } }
    `)
    return loadDocuments(['*.gql'], dir, log())
  }

  it('emits operation types and maps them onto the global interfaces', async () => {
    const out = await generateTypes(buildSchema(SDL), await docs())
    expect(out).toContain('export type GetSitesQuery = ')
    expect(out).toContain('export type GetSitesQueryVariables = ')
    expect(out).toContain('export type RenameSiteMutation = ')
    expect(out).toContain('"GetSites": { result: GetSitesQuery, variables: GetSitesQueryVariables }')
    expect(out).toContain('"RenameSite": { result: RenameSiteMutation, variables: RenameSiteMutationVariables }')
    expect(out).toMatch(/interface NuxtAirplaneSubscriptions \{\s+"SiteChanged": \{ result: SiteChangedSubscription, variables: SiteChangedSubscriptionVariables \}/)
    expect(out).toContain(`declare module '#nuxt-airplane/documents'`)
    // ID is a string on the wire.
    expect(out).toMatch(/id: string/)
    expect(out).not.toMatch(/id: string \| number/)
  })

  it('passes codegen config through', async () => {
    const out = await generateTypes(buildSchema(SDL), await docs(), { scalars: { ID: 'number' } })
    expect(out).toMatch(/id: number/)
  })

  describe('with custom scalars and enums', () => {
    const SDL2 = `
      scalar DateTime
      enum Status { OPEN CLOSED }
      type Site { id: ID!, name: String!, status: Status!, createdAt: DateTime! }
      input SiteInput { name: String!, status: Status! }
      type Query { sites: [Site!]! }
      type Mutation { createSite(input: SiteInput!): Site!, closeSite(id: ID!): Site! }
    `
    async function generate(config: Record<string, unknown> = {}) {
      const dir = await tempDir()
      await writeFile(join(dir, 'ops.gql'), `
        query GetSites { sites { id name status createdAt } }
        mutation CreateSite($input: SiteInput!) { createSite(input: $input) { id name status createdAt } }
        mutation CloseSite($id: ID!) { closeSite(id: $id) { id status } }
      `)
      const schema = buildSchema(SDL2)
      return generateTypes(schema, await loadDocuments(['*.gql'], dir, log(), schema), config)
    }

    it('adds the scalars it is given to its own ID mapping', async () => {
      const out = await generate({ scalars: { DateTime: 'string' } })
      expect(out).toMatch(/export type CloseSiteMutationVariables = Exact<\{\s*id: string;\s*\}>/)
      expect(out).toContain('DateTime: { input: string; output: string; }')
      expect(out).toMatch(/createdAt\??: Scalars\['DateTime'\]\['output'\]/)
    })

    it('maps a scalar it is not given to any, as codegen does', async () => {
      expect(await generate()).toContain('DateTime: { input: any; output: any; }')
    })

    it('declares each enum and input type once, enums as string unions', async () => {
      const out = await generate()
      expect(out.match(/export (type|enum) Status\b/g)).toEqual(['export type Status'])
      expect(out.match(/export (type|interface) SiteInput\b/g)).toHaveLength(1)
      expect(out).toContain('status: Status')
    })

    it('type-checks with library checks on', async () => {
      const ts = await import('typescript')
      const dir = await tempDir()
      const file = join(dir, 'nuxt-airplane.d.ts')
      await writeFile(file, await generate({ scalars: { DateTime: 'string' } }))
      // A row is written with a plain string for the enum, as a handler would.
      await writeFile(join(dir, 'use.ts'), `const row: NuxtAirplaneStores['Site'] = { id: 's1', name: 'North', status: 'CLOSED', createdAt: '2026-01-01' }\nexport default row\n`)
      const program = ts.createProgram([file, join(dir, 'use.ts')], { noEmit: true, strict: true, skipLibCheck: false, types: [] })
      const problems = ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
      expect(problems).toEqual([])
    })
  })

  it('falls back to untyped maps without a schema', async () => {
    const out = await generateTypes(null, await docs())
    expect(out).toContain('[name: string]: { result: any, variables: any }')
    expect(out).toContain(`declare module '#nuxt-airplane/handlers'`)
  })
})

describe('loadSchema', () => {
  it('reads an SDL file and caches it', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'schema.graphql'), SDL)
    const schema = await loadSchema({ schema: join(dir, 'schema.graphql'), endpoint: '', cacheDir: join(dir, 'cache') }, log())
    expect(schema?.getType('Site')).toBeDefined()
    expect(await readFile(join(dir, 'cache/schema.graphql'), 'utf8')).toContain('type Site')
  })

  it('introspects a URL with the given headers', async () => {
    const introspection = graphqlSync({ schema: buildSchema(SDL), source: getIntrospectionQuery() })
    const fetch = vi.fn(async () => Response.json(introspection))
    vi.stubGlobal('fetch', fetch)
    const dir = await tempDir()

    const schema = await loadSchema({ endpoint: 'https://api.test/graphql', cacheDir: dir, headers: { Authorization: 'Bearer t' } }, log())
    expect(schema?.getMutationType()?.getFields().renameSite).toBeDefined()
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.test/graphql')
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer t')
  })

  it('falls back to the cached schema when the endpoint is unreachable, and warns', async () => {
    const dir = await tempDir()
    await writeFile(join(dir, 'schema.graphql'), SDL)
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('ECONNREFUSED')
    }))
    const logger = log()
    const schema = await loadSchema({ endpoint: 'https://down.test/graphql', cacheDir: dir }, logger)
    expect(schema?.getType('Site')).toBeDefined()
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/Could not load GraphQL schema/))
  })

  it('returns null when nothing is available', async () => {
    const dir = await tempDir()
    expect(await loadSchema({ endpoint: '/relative', cacheDir: dir }, log())).toBeNull()
  })
})
