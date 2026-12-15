// Each event is the whole order as it is now, so it replaces the row. The
// orders list, the order's page and anything else that reads `Order` follow.
export default defineSubscriptionHandler('OrderChanged', {
  store: ({ db }, data) => db.Order.put(data.orderChanged),
})
