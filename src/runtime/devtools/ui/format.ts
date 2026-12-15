// How the tab writes things down.

export const json = (value: unknown, indent?: number) => JSON.stringify(value, null, indent) ?? 'undefined'

/** On one line, cut off at `max`. */
export function brief(value: unknown, max = 80) {
  if (value === undefined) return ''
  const text = typeof value === 'string' ? value : json(value)
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

export const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour12: false })

export function duration(ms: number | undefined) {
  if (ms === undefined) return '…'
  if (ms < 1) return '<1 ms'
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`
}

/** The variables an operation declares, with their types as written. */
export function declared(source: string): { name: string, type: string }[] {
  const list = /\b(?:query|mutation|subscription)\s+\w+\s*\(([\s\S]*?)\)\s*[{@]/.exec(source)?.[1] ?? ''
  return [...list.matchAll(/\$(\w+)\s*:\s*([[\]\w!]+)/g)].map(([, name, type]) => ({ name: name!, type: type! }))
}

/** Something to start from: every variable that has to be there, empty, and the handler's local ones as they default. */
export function template(source: string, local: Record<string, unknown> = {}) {
  const empty = (type: string) => {
    if (type.startsWith('[')) return []
    const named = type.replace('!', '')
    if (named === 'Int' || named === 'Float') return 0
    if (named === 'Boolean') return false
    return named === 'String' || named === 'ID' ? '' : {}
  }
  const required = declared(source).filter(v => v.type.endsWith('!')).map(v => [v.name, empty(v.type)])
  return json({ ...Object.fromEntries(required), ...local }, 2)
}
