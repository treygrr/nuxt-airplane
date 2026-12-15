// The catalog is fetched to the end in the background: the connection menu
// says how far along it is, and stops saying so once it is all there.

import { expect, lab, ready, test } from './helpers'

test('the connection menu counts the catalog up while it is saved for offline', async ({ page, request }) => {
  const { products } = await (await request.post('/api/graphql', { data: { query: '{ products(first: 1) { totalCount } }' }, headers: { authorization: 'Bearer test' } })).json().then(r => r.data)
  // Slow enough to be seen on its way.
  await lab(request).chaos({ latencyMs: 400, scope: 'all' })
  await page.goto('/search')
  await ready(page)
  await page.getByText('Synced', { exact: true }).click()
  const progress = page.locator('[data-test="offline-progress"]', { hasText: 'Catalog' })
  await expect(progress).toContainText(new RegExp(`[\\d,]+ of ${products.totalCount.toLocaleString('en-US')}`))
  const done = async () => Number((await progress.allTextContents()).join('').match(/([\d,]+) of/)?.[1]?.replaceAll(',', '') ?? 0)
  const first = await done()
  await expect.poll(done).toBeGreaterThan(first)
  await lab(request).chaos({ latencyMs: 0, scope: 'mutations' })
  await expect(progress).toHaveCount(0, { timeout: 30_000 })
  expect(await page.evaluate(() => client().db.Product!.count())).toBe(products.totalCount)
})
