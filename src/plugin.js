/**
 * Plugin entry: start the loopback relay for the Host and keep its listener
 * alive for the lifetime of the plugin.
 *
 * The relay owns no model and stores no transcript of its own; the Session log
 * is the only record, so every relayed request stays inspectable in the
 * Harness conversation list.
 */

import { closeServer } from './core/http.js'
import { resolveOptions } from './core/options.js'
import { startRelay } from './server.js'

/** Host services this plugin cannot run without. */
export const inject = ['sessionController', 'sessions', 'workspaceRegistry']

/**
 * Start the loopback relay for this Host.
 *
 * Loader configuration is the only configuration layer in this version: there
 * is no plugin-owned store and no browser editor.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {unknown} config Loader row config.
 * @returns {Promise<void>} settlement once the listener is bound.
 */
export async function apply(ctx, config) {
  const runtime = {
    options: resolveOptions(config),
    state: {
      workspaceId: undefined,
      running: 0,
      port: undefined,
    },
    server: undefined,
  }

  runtime.server = await startRelay(ctx, runtime)
  ctx.effect(() => async () => {
    await closeServer(runtime.server)
  }, 'localapi: loopback http server')
}
