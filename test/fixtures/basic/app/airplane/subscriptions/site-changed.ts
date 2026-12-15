export default defineSubscriptionHandler('SiteChanged', {
  store: ({ db }, data) => db.table('sites').put(data.siteChanged),
})
