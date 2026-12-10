/**
 * Plugin entry: start the relay for the Host, keep the runtime alive, and
 * rebind the listener when the config page saves a new config.
 */

import { closeServer } from './core/http.js'
import { resolveOptions } from './core/options.js'
import { loadReplyCache } from './features/cache.js'
import { readStore } from './features/config.js'
import { startRelay } from './server.js'

/** Host services this plugin cannot run without. */
export const inject = ['sessionController', 'sessions', 'workspaceRegistry']

/**
 * Start the loopback relay for this Host.
 *
 * Loader config is only the bootstrap layer: the browser config page persists
 * into this plugin's own store (`~/.dsh/localapi/config.json`) and rebinds the
 * listener in place, so DSH's profile configuration is never rewritten.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {unknown} config Loader row config.
 * @returns {Promise<void>} settlement once the listener is bound.
 */
export async function apply(ctx, config) {
  const loaderConfig = config !== null && typeof config === 'object' && !Array.isArray(config) ? config : {}
  const stored = await readStore(ctx)
  const baseOptions = resolveOptions(loaderConfig)
  const runtime = {
    options: resolveOptions({ ...loaderConfig, ...stored }),
    state: {
      baseOptions,
      workspaceId: undefined,
      running: 0,
      port: undefined,
      modelsCache: undefined,
      logQueue: undefined,
      logBytes: undefined,
      logFile: undefined,
      logError: undefined,
      replyCache: new Map(),
      pending: new Map(),
      cacheRepairs: new Map(),
      cacheQueue: undefined,
      cacheBytes: undefined,
      cacheFile: undefined,
      cacheError: undefined,
    },
    server: undefined,
    reloading: undefined,
    /**
     * Rebind the relay with one already-resolved config, serialized so two
     * saves cannot interleave their close/listen pair.
     * @param {typeof DEFAULTS} nextOptions Resolved config.
     * @returns {Promise<void>} settlement after the new listener is bound.
     */
    reload(nextOptions) {
      const run = async () => {
        const previous = runtime.server
        runtime.server = undefined
        await closeServer(previous)
        runtime.options = nextOptions
        // Flush queued cache appends, then reload the index from the new file.
        await (runtime.state.cacheQueue ?? Promise.resolve()).catch(() => undefined)
        await loadReplyCache(ctx, nextOptions, runtime.state)
        runtime.server = await startRelay(ctx, runtime)
      }
      runtime.reloading = (runtime.reloading ?? Promise.resolve()).then(run, run)
      return runtime.reloading
    },
  }

  await loadReplyCache(ctx, runtime.options, runtime.state)
  runtime.server = await startRelay(ctx, runtime)
  ctx.effect(() => async () => {
    await closeServer(runtime.server)
  }, 'localapi: loopback http server')
}
