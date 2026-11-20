/**
 * HTTP host of the relay: the request lifecycle (listener setup, error mapping)
 * and every route dispatch.
 */

import http from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { RelayError, errorBody } from './core/errors.js'
import { sendHtml, sendJson } from './core/http.js'
import { deploymentModel } from './core/models.js'
import { isLoopback, routeOf } from './core/router.js'
import { PLUGIN_NAME, PLUGIN_VERSION } from './core/version.js'
import { chatCompletions } from './features/openai.js'
import { runTest, testPage } from './pages/console.js'
import { serveIcon } from './pages/icon.js'

/**
 * Compare one presented key with the configured placeholder without leaking
 * length-independent timing.
 * @param {http.IncomingMessage} req Request headers.
 * @param {string} apiKey Configured key; an empty string disables the check.
 * @returns {boolean} whether the request is authorized.
 */
function authorized(req, apiKey) {
  if (apiKey === '') return true
  let token
  const header = req.headers.authorization
  if (typeof header === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    if (match !== null) token = match[1].trim()
  }
  if (token === undefined) {
    const key = req.headers['x-api-key']
    if (typeof key === 'string') token = key.trim()
  }
  if (token === undefined) return false
  const presented = Buffer.from(token)
  const expected = Buffer.from(apiKey)
  return presented.length === expected.length && timingSafeEqual(presented, expected)
}

/**
 * Handle every HTTP request on the relay.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {{workspaceId?: string, running: number, port?: number}} state Per-server state.
 * @param {http.IncomingMessage} req Request.
 * @param {http.ServerResponse} res Response.
 */
export async function handleRequest(ctx, options, state, req, res) {
  if (!isLoopback(req.socket.remoteAddress ?? '')) {
    throw new RelayError(403, 'this relay accepts loopback clients only', 'forbidden')
  }
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const route = routeOf(url.pathname, options.basePath)

  if (req.method === 'OPTIONS') {
    res.writeHead(204, { allow: 'GET, POST, OPTIONS' })
    res.end()
    return
  }
  if (req.method === 'GET' && route === '/health') {
    sendJson(res, 200, { ok: true, name: PLUGIN_NAME, version: PLUGIN_VERSION })
    return
  }
  if (req.method === 'GET' && route === '/info') {
    sendJson(res, 200, {
      name: PLUGIN_NAME,
      version: PLUGIN_VERSION,
      protocol: 'openai-chat-completions',
      baseUrl: `http://127.0.0.1:${state.port ?? options.port}${options.basePath}`,
      endpoints: {
        chatCompletions: `${options.basePath}/v1/chat/completions`,
        models: `${options.basePath}/v1/models`,
        health: `${options.basePath}/health`,
        console: '/',
        icon: '/icon.svg',
      },
      behavior: {
        workspace: 'default workspace',
        conversation: 'one new conversation per request',
        sandboxMode: options.sandboxMode,
        approvalPolicy: options.approvalPolicy,
      },
    })
    return
  }

  // Browser console: loopback only, no API key (a browser cannot send one), and
  // its state-changing endpoint additionally requires a same-origin request.
  if (req.method === 'GET' && (route === '/' || route === '')) {
    sendHtml(res, await testPage(ctx, options, state))
    return
  }
  if (req.method === 'GET' && route === '/icon.svg') {
    await serveIcon(res)
    return
  }
  if (req.method === 'POST' && route === '/_test') {
    await runTest(ctx, options, state, req, res)
    return
  }

  // Only two API operations exist in this version. Check the route before the
  // key so an unknown path answers 404 instead of claiming an auth failure.
  const isApiRoute = (req.method === 'GET' && route === '/v1/models')
    || (req.method === 'POST' && route === '/v1/chat/completions')
  if (!isApiRoute) {
    throw new RelayError(404, `no route for ${req.method} ${url.pathname}`, 'not_found')
  }
  if (!authorized(req, options.apiKey)) {
    throw new RelayError(401, 'invalid API key: send "Authorization: Bearer <apiKey>"', 'invalid_api_key')
  }

  if (req.method === 'GET' && route === '/v1/models') {
    const id = deploymentModel(ctx, options)
    sendJson(res, 200, {
      object: 'list',
      data: [{ id, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'deepseek-harness' }],
    })
    return
  }
  if (req.method === 'POST' && route === '/v1/chat/completions') {
    await chatCompletions(ctx, options, state, req, res)
    return
  }
  throw new RelayError(404, `no route for ${req.method} ${url.pathname}`, 'not_found')
}

/**
 * Create and bind one relay listener for the runtime's config.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {{options: typeof DEFAULTS, state: object}} runtime Relay runtime.
 * @returns {Promise<http.Server>} bound server.
 */
export async function startRelay(ctx, runtime) {
  const { options, state } = runtime
  const server = http.createServer((req, res) => {
    handleRequest(ctx, options, state, req, res).catch((error) => {
      const failure = error instanceof RelayError
        ? error
        : new RelayError(500, error instanceof Error ? error.message : String(error), 'internal_error')
      if (failure.status >= 500) {
        ctx.logger.error(`localapi: ${failure.message}${error instanceof Error && error.stack ? `\n${error.stack}` : ''}`)
      }
      if (res.headersSent) {
        res.end()
        return
      }
      sendJson(res, failure.status, errorBody(failure))
    })
  })
  server.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
  })

  await new Promise((resolveListen, rejectListen) => {
    const onError = (error) => {
      server.off('listening', onListening)
      rejectListen(new Error(
        `localapi: cannot listen on 127.0.0.1:${options.port}: ${error instanceof Error ? error.message : String(error)}`,
      ))
    }
    const onListening = () => {
      server.off('error', onError)
      resolveListen()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(options.port, '127.0.0.1')
  })

  const address = server.address()
  state.port = typeof address === 'object' && address !== null ? address.port : options.port
  ctx.logger.info(
    `localapi: OpenAI-compatible relay listening on http://127.0.0.1:${state.port}${options.basePath} `
    + `(sandbox ${options.sandboxMode}, approval ${options.approvalPolicy})`,
  )
  return server
}
