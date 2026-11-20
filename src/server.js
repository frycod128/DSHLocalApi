/**
 * HTTP host of the relay: the request lifecycle (body capture, request log,
 * error mapping) and every route dispatch.
 */

import http from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { RelayError, errorBody } from './core/errors.js'
import { sendHtml, sendJson } from './core/http.js'
import { deploymentModel } from './core/models.js'
import { isLoopback, routeOf } from './core/router.js'
import { PLUGIN_NAME, PLUGIN_VERSION } from './core/version.js'
import { saveConfig, storePath } from './features/config.js'
import { LOG_BODY_LIMIT, capturedBody, logTarget, recordRequest } from './features/log.js'
import { chatCompletions } from './features/openai.js'
import { configPage } from './pages/config.js'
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
 * @param {{workspaceId?: string, running: number, port?: number, baseOptions: typeof DEFAULTS}} state Per-server state.
 * @param {http.IncomingMessage} req Request.
 * @param {http.ServerResponse} res Response.
 * @param {Record<string, unknown>} log Request log record this handler annotates.
 * @param {(next: typeof DEFAULTS) => Promise<void>} reload Rebind callback for console saves.
 */
export async function handleRequest(ctx, options, state, req, res, log, reload) {
  if (!isLoopback(req.socket.remoteAddress ?? '')) {
    throw new RelayError(403, 'this relay accepts loopback clients only', 'forbidden')
  }
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const route = routeOf(url.pathname, options.basePath)
  log.route = route === '' ? '/' : route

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
        config: '/config',
        icon: '/icon.svg',
      },
      behavior: {
        workspace: 'default workspace',
        conversation: 'one new conversation per request',
        sandboxMode: options.sandboxMode,
        approvalPolicy: options.approvalPolicy,
        configStore: storePath(),
        requestLog: options.logRequests ? logTarget(options) : 'disabled',
      },
    })
    return
  }

  // Browser console: loopback only, no API key (a browser cannot send one), and
  // its state-changing endpoints additionally require a same-origin request.
  if (req.method === 'GET' && (route === '/' || route === '')) {
    sendHtml(res, await testPage(ctx, options, state))
    return
  }
  if (req.method === 'GET' && route === '/config') {
    sendHtml(res, configPage(options))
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
  if (req.method === 'POST' && route === '/_config') {
    await saveConfig(ctx, options, state, req, res, reload)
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
 * Create and bind one relay listener for the runtime's current config.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {{options: typeof DEFAULTS, state: object, reload: (next: typeof DEFAULTS) => Promise<void>}} runtime Relay runtime.
 * @returns {Promise<http.Server>} bound server.
 */
export async function startRelay(ctx, runtime) {
  const { options, state } = runtime
  const server = http.createServer((req, res) => {
    const startedAt = Date.now()
    const log = {
      time: new Date().toISOString(),
      method: req.method,
      path: req.url,
      client: req.socket.remoteAddress,
      route: 'unknown',
    }

    // Capture the exact bytes on both sides: the log holds the request body the
    // client sent and the response body this relay answered with, nothing from
    // the conversation that ran in between.
    const requestChunks = []
    let requestBytes = 0
    let requestTruncated = false
    req.on('data', (chunk) => {
      requestBytes += chunk.length
      if (requestBytes <= LOG_BODY_LIMIT) requestChunks.push(chunk)
      else requestTruncated = true
    })
    const responseChunks = []
    let responseBytes = 0
    // `writeHead(status, headers)` bypasses the header map, so remember the
    // content type it was called with; `res.getHeader()` would not see it.
    let responseType
    const writeHead = res.writeHead.bind(res)
    res.writeHead = (status, reasonOrHeaders, maybeHeaders) => {
      const headers = typeof reasonOrHeaders === 'string' ? maybeHeaders : reasonOrHeaders
      if (Array.isArray(headers)) {
        for (let index = 0; index + 1 < headers.length; index += 2) {
          if (String(headers[index]).toLowerCase() === 'content-type') responseType = String(headers[index + 1])
        }
      } else if (headers !== null && typeof headers === 'object') {
        for (const [name, value] of Object.entries(headers)) {
          if (name.toLowerCase() !== 'content-type') continue
          responseType = Array.isArray(value) ? String(value[0]) : String(value)
        }
      }
      if (typeof reasonOrHeaders === 'string') return writeHead(status, reasonOrHeaders, maybeHeaders)
      return writeHead(status, reasonOrHeaders)
    }
    const capture = (chunk) => {
      if (chunk === undefined || chunk === null) return
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      responseBytes += buffer.length
      if (responseBytes <= LOG_BODY_LIMIT) responseChunks.push(buffer)
    }
    const write = res.write.bind(res)
    const end = res.end.bind(res)
    res.write = (chunk, ...rest) => {
      capture(chunk)
      return write(chunk, ...rest)
    }
    res.end = (chunk, ...rest) => {
      capture(chunk)
      return end(chunk, ...rest)
    }

    let settled = false
    const finalize = (failure) => {
      if (settled) return
      settled = true
      log.status = res.statusCode
      log.ms = Date.now() - startedAt
      log.ok = failure === undefined && res.statusCode >= 200 && res.statusCode < 400
      const requestText = Buffer.concat(requestChunks).toString('utf8')
      const responseText = Buffer.concat(responseChunks).toString('utf8')
      if (requestText !== '') {
        log.request = capturedBody(requestText, req.headers['content-type'], requestBytes, requestTruncated)
      }
      if (responseText !== '') {
        log.response = capturedBody(responseText, responseType, responseBytes, responseBytes > LOG_BODY_LIMIT)
      }
      if (failure !== undefined) log.error = { code: failure.code, message: failure.message }
      recordRequest(ctx, options, state, log)
    }
    // `finish` covers a complete answer; `close` also covers a client that
    // disconnected mid-run, so no request leaves without a log line.
    res.once('finish', () => finalize())
    res.once('close', () => finalize())

    handleRequest(ctx, options, state, req, res, log, runtime.reload).catch((error) => {
      const failure = error instanceof RelayError
        ? error
        : new RelayError(500, error instanceof Error ? error.message : String(error), 'internal_error')
      if (failure.status >= 500) {
        ctx.logger.error(`localapi: ${failure.message}${error instanceof Error && error.stack ? `\n${error.stack}` : ''}`)
      }
      if (res.headersSent) {
        res.end()
        finalize(failure)
        return
      }
      sendJson(res, failure.status, errorBody(failure))
      finalize(failure)
    })
  })
  server.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
  })

  // Port 0 asks the OS for any free port on first bind; a reload with port 0
  // keeps the port this runtime already bound, so an in-place config save does
  // not move the console to an unpredictable address.
  const listenPort = options.port === 0 && state.port !== undefined ? state.port : options.port
  await new Promise((resolveListen, rejectListen) => {
    const onError = (error) => {
      server.off('listening', onListening)
      rejectListen(new Error(
        `localapi: cannot listen on 127.0.0.1:${listenPort}: ${error instanceof Error ? error.message : String(error)}`,
      ))
    }
    const onListening = () => {
      server.off('error', onError)
      resolveListen()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(listenPort, '127.0.0.1')
  })

  const address = server.address()
  state.port = typeof address === 'object' && address !== null ? address.port : options.port
  ctx.logger.info(
    `localapi: OpenAI-compatible relay listening on http://127.0.0.1:${state.port}${options.basePath} `
    + `(sandbox ${options.sandboxMode}, approval ${options.approvalPolicy})`,
  )
  return server
}
