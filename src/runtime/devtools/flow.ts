// Development only. How an operation's hooks and the tables hang together,
// for the graph in the DevTools tab.

import type { OperationDocument } from '../types'
import { MUTATION_HOOKS, QUERY_HOOKS, type HookRun } from './trace'
import type { TableUse } from './watch-tables'

export interface FlowLink extends TableUse {
  hook: string
  table: string
  /** It happened. If not, the hook's code mentions the table, and it has not run yet. */
  seen: boolean
}

export interface FlowTable {
  name: string
  /** The other operations whose hooks use it. */
  others: { name: string, kind: OperationDocument['kind'], read?: true, write?: true }[]
}

export interface Flow {
  hooks: { name: string, on: boolean, ran: boolean, resolves: boolean }[]
  links: FlowLink[]
  tables: FlowTable[]
}

/** Hooks that write what they reach, as far as their code tells. */
const WRITING = new Set(['store', 'apply', 'reconcile', 'revert'])

/** The tables a hook's code reaches by name: `db.Site`, `db.table('Site')`. */
export function tablesInCode(code: string, names: string[]) {
  return names.filter((name) => {
    const word = name.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
    return new RegExp(`\\.\\s*${word}(?![\\w$])|(?:table\\(|\\[)\\s*(['"\`])${word}\\1`).test(code)
  })
}

export interface FlowOptions {
  documents: Record<string, OperationDocument>
  handlerOf: (name: string) => Record<string, unknown> | undefined
}

export function createFlow({ documents, handlerOf }: FlowOptions) {
  /** What was seen, by operation and hook. A hook may take another way each time it runs, so it adds up. */
  const seen: Record<string, Record<string, { tables: Record<string, TableUse>, resolved: boolean }>> = {}

  function heard({ name, hook, tables = {}, resolved }: HookRun) {
    const known = (seen[name] ??= {})[hook] ??= { tables: {}, resolved: false }
    for (const [table, use] of Object.entries(tables)) known.tables[table] = { ...known.tables[table], ...use }
    known.resolved ||= !!resolved
  }

  /** `learned`: the tables each query is known to fill, also from before this page. */
  function linksOf(name: string, tables: string[], learned: Record<string, string[]>): FlowLink[] {
    const { kind } = documents[name]!
    const handler = handlerOf(name) ?? {}
    return (kind === 'mutation' ? MUTATION_HOOKS : QUERY_HOOKS).flatMap((hook) => {
      const fn = handler[hook]
      // The built-in pair of `store: 'result'`.
      if (handler.store === 'result' && typeof fn !== 'function') return [{ hook, table: 'results', [hook === 'store' ? 'write' : 'read']: true, seen: true }]
      if (typeof fn !== 'function') return []
      const links = new Map<string, FlowLink>()
      for (const table of tablesInCode(String(fn), tables)) links.set(table, { hook, table, [WRITING.has(hook) ? 'write' : 'read']: true, seen: false })
      if (hook === 'store') for (const table of learned[name] ?? []) links.set(table, { hook, table, write: true, seen: true })
      for (const [table, use] of Object.entries(seen[name]?.[hook]?.tables ?? {})) links.set(table, { ...(links.get(table)?.seen && links.get(table)), hook, table, ...use, seen: true })
      return [...links.values()]
    })
  }

  function flow(name: string, tables: string[], learned: Record<string, string[]>): Flow {
    const { kind } = documents[name]!
    const handler = handlerOf(name) ?? {}
    const links = linksOf(name, tables, learned)
    const mine = new Set(links.map(l => l.table))
    const others = new Map([...mine].map(table => [table, [] as FlowTable['others']]))
    for (const other of Object.values(documents)) {
      if (other.name === name) continue
      const uses = new Map<string, TableUse>()
      for (const { table, read, write } of linksOf(other.name, tables, learned)) {
        if (mine.has(table)) uses.set(table, { ...uses.get(table), ...(read && { read }), ...(write && { write }) })
      }
      for (const [table, use] of uses) others.get(table)!.push({ name: other.name, kind: other.kind, ...use })
    }
    return {
      links,
      hooks: (kind === 'mutation' ? MUTATION_HOOKS : QUERY_HOOKS).map(hook => ({
        name: hook,
        on: !!handler[hook] || handler.store === 'result',
        ran: !!seen[name]?.[hook],
        resolves: !!seen[name]?.[hook]?.resolved || (hook === 'reconcile' && typeof handler[hook] === 'function' && /\bresolve\s*\(/.test(String(handler[hook]))),
      })),
      tables: tables.filter(table => mine.has(table)).map(table => ({ name: table, others: others.get(table)! })),
    }
  }

  return { heard, flow }
}
