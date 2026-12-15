// The tab in Nuxt DevTools, on the build side: where its page is served and
// how DevTools is told about it. Development only.
//
// The page is not built ahead. Vite, which serves the app, serves the tab's
// few files as well, straight from the module's runtime directory.

import { addVitePlugin } from '@nuxt/kit'
import type { Nuxt } from '@nuxt/schema'

/** Where the tab's page is, below the app's base URL. */
export const DEVTOOLS_ROUTE = '__nuxt-airplane__'

/** Whether the app runs in development with Nuxt DevTools, on Vite. */
export function devtoolsOn(nuxt: Nuxt) {
  const { devtools } = nuxt.options as { devtools?: boolean | { enabled?: boolean } }
  const on = typeof devtools === 'object' ? devtools.enabled !== false : devtools !== false
  return nuxt.options.dev && !nuxt.options.test && on && nuxt.options.builder === '@nuxt/vite-builder'
}

const page = (script: string) => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Airplane</title>
</head>
<body>
  <div id="app"></div>
  <script type="module" src="${script}"></script>
</body>
</html>
`

/** Serves the tab and adds it to DevTools. `main` is the page's script. Returns whether it did. */
export function setupDevtools(nuxt: Nuxt, { main }: { main: string }) {
  if (!devtoolsOn(nuxt)) return false
  const route = `${nuxt.options.app.baseURL.replace(/\/$/, '')}/${DEVTOOLS_ROUTE}`
  addVitePlugin({
    name: 'nuxt-airplane:devtools',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use(route, (_req, res) => {
        res.setHeader('content-type', 'text/html; charset=utf-8')
        res.end(page(`${server.config.base.replace(/\/$/, '')}/@fs/${main.replace(/^\//, '')}`))
      })
    },
  }, { server: false })
  // Untyped: the hook is declared by DevTools, which is not a dependency.
  const { hook } = nuxt as unknown as { hook: (name: string, fn: (tabs: unknown[]) => void) => void }
  hook('devtools:customTabs', (tabs) => {
    tabs.push({ name: 'nuxt-airplane', title: 'Airplane', icon: 'carbon:plane', view: { type: 'iframe', src: `${route}/` } })
  })
  return true
}
