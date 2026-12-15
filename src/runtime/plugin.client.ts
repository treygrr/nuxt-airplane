import { defineNuxtPlugin, useRuntimeConfig } from '#app'
import { documents, documentsHash, entities, unusedEntities } from '#nuxt-airplane/documents'
import { handlers } from '#nuxt-airplane/handlers'
import { createWorker } from '#nuxt-airplane/worker'
import { createDevtools, files } from '#nuxt-airplane/devtools'
import { createAirplaneClient } from './client'
import { collect } from './collect'
import { remoteEngine, type Port } from './worker'
import type { AirplaneRuntimeConfig, EntityInfo, OperationDocument } from './types'

export default defineNuxtPlugin({
  name: 'nuxt-airplane',
  setup(nuxtApp) {
    const config = useRuntimeConfig().public.airplane as AirplaneRuntimeConfig
    // With `handlers.worker`, the handlers that write run in a worker and the page asks it for each write.
    // Typed here because the alias resolves to the generated file, where it is `undefined` without the option.
    let worker: Worker | undefined
    try {
      worker = (createWorker as (() => Worker) | undefined)?.()
    }
    catch (error) {
      // No workers here (an old webview, a strict content security policy): the handlers run on the page instead.
      console.warn('[nuxt-airplane] Could not start the worker, running the handlers on the page:', error)
    }
    const remote = worker ? remoteEngine(worker as unknown as Port, { ...config, documents: documents as Record<string, OperationDocument>, documentsHash, entities: entities as Record<string, EntityInfo>, unusedEntities }) : undefined
    // In development, and nothing at all in a production build.
    const devtools = (createDevtools as typeof import('./devtools/bridge').createDevtools | undefined)?.({ documents: documents as Record<string, OperationDocument>, files, worker: worker as unknown as Port | undefined })
    const collected = collect(handlers)
    const airplane = createAirplaneClient({
      ...config,
      documents: documents as Record<string, OperationDocument>,
      documentsHash,
      entities: entities as Record<string, EntityInfo>,
      unusedEntities,
      ...(devtools ? devtools.trace(collected) : collected),
      tap: devtools?.tap,
      runWithContext: fn => nuxtApp.runWithContext(fn),
      remote,
      // Nothing is sent before the page has hydrated: a plugin of the app
      // that decides to go offline, even after awaiting something, does so
      // first, and `useSync` shows the state the server rendered until then.
      autoStart: false,
    })
    // Once the first page is in: its layout and page hydrate when the root
    // suspense resolves, after `app:mounted`.
    nuxtApp.hooks.hookOnce('app:suspense:resolve', () => airplane.start())
    devtools?.attach(airplane)
    return { provide: { airplane } }
  },
})
