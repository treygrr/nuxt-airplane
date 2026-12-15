// What others change at a site. An event says what is there now, or that an
// item is gone, and brings the site with its new totals.
export default defineSubscriptionHandler('SiteItemChanged', {
  async store({ db }, { siteItemChanged: { site, item, removedId } }) {
    await db.Site.put(site)
    if (item) await db.SiteItem.put(item)
    if (removedId) {
      await db.SiteItem.delete(removedId)
      await db.SiteCartLine.delete(removedId)
    }
  },
})
