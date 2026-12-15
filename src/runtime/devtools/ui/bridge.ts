// The tab's side of the bridge: finds the app and asks it again when something changed.

import { onScopeDispose, shallowRef, watch, type ShallowRef } from 'vue'
import type { Bridge, BRIDGE } from '../bridge'

/** Spelled out so the page does not load the app's half of the bridge for it. */
const NAME: typeof BRIDGE = '__NUXT_AIRPLANE__'

/** The frames around this page, and the window that opened it, closest first. */
function* windows(): Generator<Window> {
  const { opener } = window as { opener: Window | null }
  for (let w: Window = window; ; w = w.parent) {
    yield w
    if (w === w.parent) break
  }
  if (opener) yield opener
}

function find(): Bridge | undefined {
  for (const w of windows()) {
    try {
      const found = (w as unknown as Record<string, Bridge | undefined>)[NAME]
      if (found) return found
    }
    catch {
      // Another origin's.
    }
  }
}

export const app = shallowRef<Bridge>()

/** Looks for the app, and again after it was reloaded. */
export function connect() {
  const look = () => {
    const found = find()
    if (found !== app.value) app.value = found
  }
  look()
  const timer = setInterval(look, 1000)
  onScopeDispose(() => clearInterval(timer))
}

/** What `ask` resolves with, asked again whenever the app says something changed, or what `also` returns did. */
export function live<T>(ask: (app: Bridge) => T | Promise<T>, also: () => unknown = () => undefined): ShallowRef<T | undefined> {
  const value = shallowRef<T>()
  let asked = 0
  async function refresh() {
    if (!app.value) return
    const mine = ++asked
    try {
      const answer = await ask(app.value)
      if (mine === asked) value.value = answer
    }
    catch (error) {
      console.warn('[nuxt-airplane]', error)
    }
  }
  watch(app, (found, _, onCleanup) => {
    if (found) onCleanup(found.onChange(refresh))
  }, { immediate: true })
  watch([app, also], refresh, { immediate: true })
  return value
}

/** Opens a file in the editor, by way of Vite. */
export function openFile(file: string) {
  void fetch(`${import.meta.env.BASE_URL}__open-in-editor?file=${encodeURIComponent(file)}`)
}

/** Follows the theme of DevTools, which marks its page, or else the system's. */
export function followTheme() {
  const system = matchMedia('(prefers-color-scheme: dark)')
  let around: HTMLElement | undefined
  try {
    if (window.parent !== window) around = window.parent.document.documentElement
  }
  catch {
    // Another origin's.
  }
  const apply = () => document.documentElement.classList.toggle('dark', around ? around.classList.contains('dark') : system.matches)
  apply()
  system.addEventListener('change', apply)
  const observer = new MutationObserver(apply)
  if (around) observer.observe(around, { attributes: true, attributeFilter: ['class'] })
  onScopeDispose(() => {
    system.removeEventListener('change', apply)
    observer.disconnect()
  })
}
