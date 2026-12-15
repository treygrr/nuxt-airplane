// The DevTools tab as the dev server serves it: its page, and every file the page loads.
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { fetch, setup } from '@nuxt/test-utils/e2e'

describe('the DevTools tab', async () => {
  await setup({
    rootDir: fileURLToPath(new URL('./fixtures/basic', import.meta.url)),
    dev: true,
    // The dev server is the visitor's kind, not a test's: there the tab is left out.
    env: { NODE_ENV: 'development', TEST: '', VITEST: '' },
  })

  it('serves its page and compiles its views', async () => {
    const page = await fetch('/__nuxt-airplane__/')
    expect(page.headers.get('content-type')).toContain('text/html')
    const script = /src="([^"]+)"/.exec(await page.text())![1]!
    const main = await (await fetch(script)).text()
    const App = /"([^"]+\/App\.vue)"/.exec(main)![1]!
    const source = await (await fetch(App)).text()
    const views = [...source.matchAll(/"([^"]+\/(?:Operations|Activity|Queue|Tables)View\.vue)"/g)].map(m => m[1]!)
    expect(new Set(views).size).toBe(4)
    for (const view of views) {
      const res = await fetch(view)
      expect(res.status).toBe(200)
      expect(await res.text()).toContain('_sfc_render')
    }
  })
})
