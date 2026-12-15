# Changelog

## 0.9.1 (2026-12-15)

A tab in Nuxt DevTools. Nothing in this release breaks an existing app.

## New

### An Airplane tab in Nuxt DevTools (#134, #136, #137)

Run `nuxt dev`, open Nuxt DevTools and pick the plane. There is nothing to set up.

- **Operations** lists every query, mutation and subscription with its handler file and hooks, and points out missing ones. Pick one to run it with variables, see its document, or see its **data flow**: a graph of the tables its hooks write and read, and who else uses them. Running a mutation there is real: it goes through your app's queue to your server.
- **Activity** shows what the app did, step by step, with timings, retries and errors, in a color per kind.
- **Queue** shows the changes not sent yet and what each is waiting for, with buttons to retry or roll back.
- **Tables** shows the rows as your app does, next to the server's version where an unsent change touched one.

The tab and the recording behind it exist in development only. A production build has none of it. It needs Vite, Nuxt's default builder.

See [DevTools](https://treygrr.github.io/nuxt-airplane/guide/devtools).

## Repository

- The playground and the docs run on Nuxt 4.7.1. The module still supports Nuxt 4.0 and later. (#135)

## 0.9.0 (2026-12-15)

Progress for prefetches, and current dependencies. One change needs a look before upgrading.

## Upgrading from 0.8.0

- **Node 22.18 or later is required.** Node 20 is no longer supported. GraphQL Code Generator 7, which the module uses to generate types, needs it. (#130)

## New

### Prefetch progress (#132)

`useSync().prefetchProgress` says how far along each background page walk is, by query name. A handler says what it counts with the new `progress` hook:

```ts
prefetch: {
  next: …,
  progress: (data, { skip, take }) => ({ done: skip + take, total: data.items.totalCount }),
}

const { prefetchProgress } = useSync()
prefetchProgress.value.GetItemsPage // { pages: 3, done: 60, total: 800 }, absent when idle
```

- `pages` is always there, the first page included. `done` and `total` need the hook.
- With cursors, where the variables do not say how far a page is, add to the third argument: what `progress` returned for the page before.
- The entry goes when the walk ends, stops offline or fails.

See [Showing progress](https://treygrr.github.io/nuxt-airplane/guide/stores-and-query-handlers#showing-progress).

## Changed

- **`useSync().prefetching` counts from the request for the first page on**, not from the second page. A "syncing" check no longer reads false while the first one loads. (#132)
- **GraphQL Code Generator 7** generates the types. They came out the same for the playground. (#130)

## Repository

- The critical and high findings of `npm audit` are cleared. They were in development tooling, not in what the package installs. (#128, #131)

## 0.8.0 (2026-12-15)

Subscriptions. Nothing in this release breaks an existing app.

## New

### Subscriptions (#126)

`useAirplaneSubscription` follows a subscription the way `useAirplaneQuery` follows a query. Each event goes through its handler into the tables, so every query that reads them shows it.

```ts
// app/airplane/subscriptions/order-changed.ts
export default defineSubscriptionHandler('OrderChanged', {
  store: ({ db }, data) => db.Order.put(data.orderChanged),
})

// in a component
const { data, connected, ended, error, restart } = useAirplaneSubscription('OrderChanged')
```

- **Two transports.** Server-Sent Events on your GraphQL endpoint by default, or WebSocket (`graphql-transport-ws`) with the new option `subscriptions: { endpoint, protocol }`. Over WebSocket your `headers` go in the connection's first message, or what `connectionParams` in `defineAirplaneRequest` returns.
- **Offline and back.** The connection closes offline, opens again online, and is retried when it breaks. Events sent in between are lost, so the queries on the page that fill the same tables are fetched again; a handler can name others in `refetch`.
- **Without a handler** nothing is stored and `data` is the last event. `onData` is called once for each event, in order.
- **Changes still in the queue stay on top** of what an event brings, and rolling one back shows what the event said.
- **Shared.** Components asking for the same subscription use one connection per tab.

Every open tab stores each event, so write values in `store`, not increments. Over HTTP/1.1, Server-Sent Events count towards the browser's six connections per host: use HTTP/2 or WebSocket if you have several. See the [guide](https://treygrr.github.io/nuxt-airplane/guide/subscriptions).

## Changed

- **`handlers.generate` also writes a file for each subscription** that has no handler. If you have it on and have subscription documents, expect new files under `subscriptions/`. (#126)

## Docs

- Pages for subscriptions, `useAirplaneSubscription` and `defineSubscriptionHandlers`. (#126)
- **A new logo**, in the README, the docs and on the docs homepage, where it is animated. (#114)

## 0.7.1 (2026-11-19)

A small release: nothing changes in how the module behaves.

## Changed

- **The warning when the stored database cannot be opened** no longer suggests bumping the store version to migrate, which does not help. It now says what happens: the database is recreated, and cached data and queued changes are lost. (#110)
- **Type hints corrected** on three fields in the editor: a mutation handler's `refetch` default, what `resolve` re-keys, and the request context's `idempotencyKey`. (#110)

## Docs

- **Every docs page was checked against the code** and about 45 statements corrected. The ones most likely to have misled: there is no migration step for a changed primary key, `concurrency: 1` is not strictly oldest first, `prefetch.when` runs outside the Nuxt app context, and `queue: false` is what keeps a mutation out of the outbox. (#110)
- **A shorter README** that says what the module does and why. This is the one shown on the npm page. (#107)
- **`llms.txt` on the docs site** lists every section of every page, with a page on using the docs with AI tools. (#108, #111, #112)

## Releases

- Publishing a GitHub release now publishes that version to npm, with provenance. (#106)

## 0.7.0 (2026-11-19)

Twelve changes since 0.6.1. Three of them break existing apps; the upgrade steps are first.

## Upgrading from 0.6.1

- **`useQuery` is now `useAirplaneQuery`.** Rename the calls, or keep the old name with the new `imports` option: `airplane: { imports: { useAirplaneQuery: 'useQuery' } }`. (#94)
- **Row types changed.** (#100)
  - A field that only a mutation's result left out is now required. A `put` of a partial mutation result (`db.Site.put(result.renameSite)`) no longer compiles where the row needs more; use `db.Site.update(id, result.renameSite)`.
  - A nested entity is typed from what is selected on it at that place, so `SiteRow['items'][number]` is an inline type, not `SiteItemRow`.
  - Casts such as `put(row as never)` and `as unknown as QueryResult<'Name'>` can go.
- **Nothing is sent until the first page has hydrated.** Code that called `goOffline()` straight after startup to win a race no longer needs to. (#97)
- **With `codegen: { nonOptionalTypename: true }`**, the module now asks for `__typename` in every selection it sends, and a row an `apply` builds must write it. (#104)

## New

### Online queries, rendered on the server (#94)

`useOnlineQuery` asks the server and keeps nothing: for search suggestions, reports, live prices. It needs no handler.

```ts
const { data, error, fetching } = useOnlineQuery('Search', () => ({ term: term.value }), {
  enabled: () => term.value.length >= 2,
})
```

- It asks only while `enabled`, compares variables by value, and lets the latest request win.
- Offline it sends nothing and sets an `OfflineError`. It asks again on reconnect unless `refetchOnReconnect: false`.
- While Nuxt renders a page on the server, it asks there with your `defineAirplaneRequest` options and hands the answer to the browser in the page, so the browser does not ask again. `server: false` turns that off.
- After a sync it is asked again only when a mutation names it in `refetch`.

`useAirplaneQuery` also takes `enabled`: while `false` nothing is read or fetched.

### Local variables (#92)

A handler declares variables that reach its hooks and never the server, with their defaults. A filter the server has no argument for is answered from the tables, and toggling it fetches nothing.

```ts
export default defineQueryHandler('GetSiteItems', {
  local: { lowStock: false },
  read: async ({ db, variables, local }) => /* filter with local.lowStock */,
})

useAirplaneQuery('GetSiteItems', () => ({ siteId, lowStock: lowStockOnly.value }))
```

Mutation handlers take `local` too. The values are kept on the queued mutation and handed to `describe`, `apply`, `reconcile` and `revert`.

### "Work offline" is kept (#97)

- `goOffline()` / `goOnline()` survive a reload and hold in every open tab. Before, a reload or a second tab sent the queue the first tab was holding back.
- `startOffline: true` starts a device offline until the user chooses otherwise.
- Going offline while a batch is being sent lets what is in flight land and starts nothing more.

### Handlers without casts (#100, #104, #103)

- **Row types match what handlers do.** Mutations no longer make a row's fields optional. A handler that keeps nested entities in their own table can leave them off the row it writes. `update()` and `modify()` compile on types that reference each other.
- **`hasFields(row, 'archived', 'owner')`** checks that a row has the fields a `read` needs and types it as having them, in place of a cast.
- **`__typename` is on a row wherever a document selects it**, so narrowing on it compiles. With `nonOptionalTypename: true` the module requests it everywhere, and a `read` need not write the root one.
- **Eight helper types need no import:** `QueryName`, `QueryResult`, `QueryVariables`, `MutationName`, `MutationResult`, `MutationVariables`, `MutationRow`, `AirplaneDexie`.

### Results with no `id` (#99)

`store: 'result'` keeps a whole query result that has no table of its own, such as the signed-in user or feature flags, one per set of variables. It is cleared, evicted and rolled back like other cached data. `result(name, variables?)` on every handler context reads or changes one.

```ts
export default defineQueryHandler('GetViewer', { store: 'result' })
```

### Smaller additions

- **`isTempId(value)`** tells a placeholder id from a real one, in components and handlers, in place of matching `tmp-` by hand. (#98)
- **`useSync().failed`** lists the mutations the server refused. (#96)
- **The database schema is written to a file**, `.nuxt/nuxt-airplane/schema.ts`: every table, its indexes and where it comes from. `database.schemaFile` also writes a copy into the app to commit. (#93)
- **`imports` module option** renames the auto-imported `use*` composables. (#94)

## Fixed

- A page reloaded with changes queued, or with "work offline" on, no longer hydrates with a mismatch: `useSync()` reports what the server rendered until the page has hydrated. (#97)
- Two queries selecting different arms of the same union field produced a row type their results were not assignable to. (#104)
- A field selected both beside and inside a type condition was emitted twice in a row type. (#104)

## Docs and tests

- The landing page and the introduction say why the module exists. (#101)
- A rollback test now waits for syncing to settle. (#102)
