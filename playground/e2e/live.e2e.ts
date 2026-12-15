// Subscriptions, over the WebSocket the shop has open: what others do shows
// up as it happens, in every tab, and what happened unheard is caught up with.

import type { APIRequestContext, Page } from '@playwright/test'
import { drained, expect, lab, ready, serverQuery, test } from './helpers'

const live = (page: Page) => expect(page.getByText('Live', { exact: true }).first()).toBeVisible()

async function firstItem(request: APIRequestContext) {
  const { siteItems } = await serverQuery<{ siteItems: { edges: { node: { variantId: string } }[] } }>(request, '{ siteItems(siteId: "site-1", first: 1, sort: NAME) { edges { node { variantId } } } }')
  return siteItems.edges[0]!.node.variantId
}
const setOnHand = (request: APIRequestContext, v: string, n: number) =>
  serverQuery(request, 'mutation($v: ID!, $n: Int!) { updateSiteItemOnHand(siteId: "site-1", variantId: $v, onHand: $n) { id } }', { v, n })

test('a count changed elsewhere, and an item removed, show on the site\'s page as they happen', async ({ page, request }) => {
  await page.goto('/inventory/site-1')
  await ready(page)
  await live(page)
  const variantId = await firstItem(request)
  await setOnHand(request, variantId, 4321)
  await expect(page.getByText('4,321')).toBeVisible()
  await serverQuery(request, 'mutation($v: ID!) { removeSiteItem(siteId: "site-1", variantId: $v) }', { v: variantId })
  await expect(page.getByText('4,321')).toHaveCount(0)
})

test('an order appears in an open list, and every tab has one socket for all it follows', async ({ page, context, request }) => {
  const sockets: string[] = []
  page.on('websocket', socket => sockets.push(socket.url()))
  await page.goto('/orders')
  await ready(page)
  await live(page)
  const other = await context.newPage()
  await other.goto('/p/p-1')
  await ready(other)
  await other.getByRole('button', { name: 'Add to cart' }).click()
  await drained(other)
  const { placeOrder } = await serverQuery<{ placeOrder: { id: string, number: string } }>(request, 'mutation($a: ID!) { placeOrder(addressId: $a) { id number } }', {
    a: (await serverQuery<{ addresses: { id: string }[] }>(request, '{ addresses { id } }')).addresses[0]!.id,
  })
  await expect(page.getByText(placeOrder.number)).toBeVisible()
  await expect(page.getByText(placeOrder.number)).toHaveCount(1)
  // The layout and the list follow the same subscription.
  expect(sockets).toHaveLength(1)
})

test('what changed while offline is there once the connection is back', async ({ page, context, request }) => {
  await page.goto('/inventory/site-1')
  await ready(page)
  await live(page)
  const variantId = await firstItem(request)
  await setOnHand(request, variantId, 1111)
  await expect(page.getByText('1,111')).toBeVisible()

  await context.setOffline(true)
  await expect(page.getByText('Not live')).toBeVisible()
  await setOnHand(request, variantId, 2222)
  await page.waitForTimeout(500)
  await expect(page.getByText('1,111')).toBeVisible()

  await context.setOffline(false)
  await live(page)
  await expect(page.getByText('2,222')).toBeVisible()
})

test('a refused connection is tried again, and is live once the session is good', async ({ page, request }) => {
  await lab(request).chaos({ sessionExpired: true })
  await page.goto('/orders')
  await ready(page)
  await expect(page.getByText('Not live')).toBeVisible()
  await lab(request).chaos({ sessionExpired: false })
  await live(page)
})

test('the lab follows mutations with a subscription that keeps nothing', async ({ page, request }) => {
  await page.goto('/dev')
  await ready(page)
  await live(page)
  await setOnHand(request, await firstItem(request), 5)
  await expect(page.locator('[data-test="live-activity"]').getByText('updateSiteItemOnHand')).toBeVisible()
  expect(await page.evaluate(async () => (await client().db.queries!.toArray()).filter(r => r.document === 'LabActivity').length)).toBe(0)
})
