// Development only. Which tables a hook touches, told by handing it a `db`
// that takes note. Dexie does the work on its own objects as ever: the
// wrappers only see the calls pass.

/** What was done to a table. */
export interface TableUse {
  read?: true
  write?: true
}

const READS = new Set(['get', 'bulkGet', 'toArray', 'count', 'each', 'eachKey', 'eachPrimaryKey', 'eachUniqueKey', 'first', 'last', 'keys', 'primaryKeys', 'uniqueKeys', 'sortBy'])
const WRITES = new Set(['add', 'put', 'update', 'upsert', 'set', 'delete', 'clear', 'modify', 'bulkAdd', 'bulkPut', 'bulkUpdate', 'bulkDelete'])

/** A `where()` or a collection: the read or the write comes at the end of the chain. */
const goesOn = (value: unknown): value is object =>
  !!value && typeof value === 'object' && (typeof (value as { modify?: unknown }).modify === 'function' || typeof (value as { anyOf?: unknown }).anyOf === 'function')

function noting<T extends object>(target: T, note: (kind: keyof TableUse) => void): T {
  return new Proxy(target, {
    get(_, key) {
      const value = Reflect.get(target, key, target) as unknown
      if (typeof value !== 'function' || key === 'constructor') return value
      return (...args: unknown[]) => {
        if (READS.has(key as string)) note('read')
        else if (WRITES.has(key as string)) note('write')
        const returned = value.apply(target, args) as unknown
        return goesOn(returned) ? noting(returned, note) : returned
      }
    },
  })
}

interface Context {
  db: { tables: { name: string }[], table: (name: string) => object }
  result?: (...args: unknown[]) => object
  resolve?: (...args: unknown[]) => unknown
}

/** A hook's context whose `db` and `result` take note, and the notes. */
export function watchTables(context: Context) {
  const tables: Record<string, TableUse> = {}
  const used = { tables, resolved: false }
  const of = (name: string, table: object) => noting(table, (kind) => {
    (tables[name] ??= {})[kind] = true
  })
  const { db, result, resolve } = context
  const names = new Set(db.tables.map(t => t.name))
  const watched = new Proxy(db, {
    get(_, key) {
      const value = Reflect.get(db, key, db) as unknown
      if (typeof key === 'string' && names.has(key)) return of(key, value as object)
      if (key === 'table') return (name: string) => of(name, db.table(name))
      return typeof value === 'function' && key !== 'constructor' && !/^[A-Z]/.test(String(key)) ? value.bind(db) : value
    },
  })
  return {
    used,
    context: {
      ...context,
      db: watched,
      ...(result && { result: (...args: unknown[]) => of('results', result(...args)) }),
      ...(resolve && {
        resolve: (...args: unknown[]) => {
          used.resolved = true
          return resolve(...args)
        },
      }),
    },
  }
}
