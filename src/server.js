/**
 * HTTP host of the relay: the request lifecycle (body capture, request log,
 * error mapping) and every route dispatch.
 */

import http from 'node:http'
import { RelayError, errorBody } from './core/errors.js'
import { sendHtml, sendJson } from './core/http.js'
import { deploymentModel, listModels } from './core/models.js'
import { API_OPERATIONS, isLoopback, resolveTarget } from './core/router.js'
import { PLUGIN_NAME, PLUGIN_VERSION } from './core/version.js'
import { anthropicErrorBody, anthropicMessages, countTokens } from './features/anthropic.js'
import { authorizeRequest } from './features/auth.js'
import { clearCacheRequest } from './features/cache.js'
import { saveConfig, storePath } from './features/config.js'
import { LOG_BODY_LIMIT, capturedBody, clearLogRequest, logTarget, recordRequest } from './features/log.js'
import { chatCompletions } from './features/openai.js'
import { configPage } from './pages/config.js'
import { runTest, testPage } from './pages/console.js'
import { serveIcon } from './pages/icon.js'
import { logPage } from './pages/log.js'

/**
 * Handle every HTTP request on the relay.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {{workspaceId?: string, running: number, port?: number, baseOptions: typeof DEFAULTS, modelsCache?: {at: number, ids: string[]}, replyCache?: Map<string, object>, pending?: Map<string, Promise<object>>, cacheRepairs?: Map<string, Promise<boolean>>}} state Per-server state.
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
  const target = resolveTarget(url.pathname, options.basePath)
  if (target === undefined) {
    throw new RelayError(
      404,
      `no endpoint for ${req.method} ${url.pathname}; try ${options.basePath}/v1/chat/completions `
      + `or ${options.basePath}/anthropic/v1/messages`,
      'not_found',
    )
  }
  // The log names the addressed operation in one field: `openai:chat`,
  // `anthropic:messages`, `console:/config`, and so on.
  log.route = target.kind === 'console' ? `console:${target.page}` : `${target.dialect}:${target.operation}`
  log.dialect = target.kind === 'console' ? 'console' : target.dialect
  log.category = target.kind === 'api' && API_OPERATIONS.has(target.operation) ? 'api' : 'server'

  if (req.method === 'OPTIONS') {
    res.writeHead(204, { allow: 'GET, POST, OPTIONS' })
    res.end()
    return
  }
  if (target.kind === 'api' && target.operation === 'health' && req.method === 'GET') {
    sendJson(res, 200, { ok: true, name: PLUGIN_NAME, version: PLUGIN_VERSION })
    return
  }

  // Browser console: loopback only, no API key (a browser cannot send one), and
  // its state-changing endpoints additionally require a same-origin request.
  if (target.kind === 'console') {
    if (req.method === 'GET' && target.page === '/icon.svg') {
      await serveIcon(res)
      return
    }
    if (req.method === 'GET' && target.page === '/') {
      sendHtml(res, await testPage(ctx, options, state))
      return
    }
    if (req.method === 'GET' && target.page === '/config') {
      sendHtml(res, await configPage(ctx, options, state))
      return
    }
    if (req.method === 'GET' && target.page === '/log') {
      await logPage(options, url.searchParams, res)
      return
    }
    if (req.method === 'GET' && target.page === '/info') {
      sendJson(res, 200, {
        name: PLUGIN_NAME,
        version: PLUGIN_VERSION,
        protocol: 'openai-chat-completions',
        baseUrl: `http://127.0.0.1:${state.port ?? options.port}${options.basePath}`,
        endpoints: {
          chatCompletions: `${options.basePath}/v1/chat/completions`,
          models: `${options.basePath}/v1/models`,
          anthropicMessages: `${options.basePath}/anthropic/v1/messages`,
          health: `${options.basePath}/health`,
          console: '/',
          config: '/config',
          cacheClear: '/_cache',
          logClear: '/_log',
          icon: '/icon.svg',
        },
        behavior: {
          workspace: 'default workspace',
          conversation: 'one new conversation per request',
          sandboxMode: options.sandboxMode,
          approvalPolicy: options.approvalPolicy,
          apiKeyMode: options.apiKeyMode,
          modelMode: options.modelMode,
          model: deploymentModel(ctx, options),
          configStore: storePath(),
          requestLog: options.logRequests ? logTarget(options) : 'disabled',
          replyCache: options.replyCache
            ? (options.cachePath === '' ? '~/.dsh/localapi/cache.jsonl' : options.cachePath)
            : 'disabled',
          replyCacheUnarchiveOnHit: options.replyCache && options.cacheUnarchiveOnHit,
          replyCacheRestoreMissingOnHit: options.replyCache && options.cacheRestoreMissingOnHit,
          // The clear sub-option only takes effect while its parent is off.
          replyCacheClearMissingOnHit: options.replyCache && options.cacheClearMissingOnHit
            && !options.cacheRestoreMissingOnHit,
        },
      })
      return
    }
    if (req.method === 'POST' && target.page === '/_test') {
      await runTest(ctx, options, state, req, res)
      return
    }
    if (req.method === 'POST' && target.page === '/_config') {
      await saveConfig(ctx, options, state, req, res, reload)
      return
    }
    if (req.method === 'POST' && target.page === '/_cache') {
      await clearCacheRequest(ctx, options, state, req, res)
      return
    }
    if (req.method === 'POST' && target.page === '/_log') {
      // The clear request itself must not be recorded: it would recreate the
      // log file it just deleted.
      log.skip = true
      await clearLogRequest(ctx, options, state, req, res)
      return
    }
    throw new RelayError(404, `no route for ${req.method} ${url.pathname}`, 'not_found')
  }

  // Auth is the `apiKeyMode` decision: `any` accepts every non-empty credential,
  // `exact` compares the presented key against `apiKey`.
  const auth = authorizeRequest(req, options)
  log.auth = auth.mode === 'exact' ? (auth.ok ? 'exact-ok' : 'exact-denied') : (auth.ok ? 'any' : 'missing')
  if (auth.source !== undefined) log.keySource = auth.source
  if (!auth.ok) {
    throw new RelayError(
      401,
      options.apiKeyMode === 'exact'
        ? 'invalid API key'
        : 'missing API key: send "Authorization: Bearer <any non-empty string>" or "x-api-key: <any non-empty string>"',
      'invalid_api_key',
    )
  }

  if (req.method === 'GET' && target.operation === 'models') {
    await listModels(ctx, options, state, res, target.dialect)
    return
  }
  if (req.method === 'POST' && target.operation === 'count_tokens') {
    await countTokens(ctx, options, req, res)
    return
  }
  if (req.method === 'POST' && target.operation === 'chat') {
    await chatCompletions(ctx, options, state, req, res, log)
    return
  }
  if (req.method === 'POST' && target.operation === 'messages') {
    await anthropicMessages(ctx, options, state, req, res, log)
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
      dialect: 'unknown',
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
      sendJson(res, failure.status, log.dialect === 'anthropic' ? anthropicErrorBody(failure) : errorBody(failure))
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
    `localapi: OpenAI/Anthropic-compatible relay listening on http://127.0.0.1:${state.port}${options.basePath} `
    + `(sandbox ${options.sandboxMode}, approval ${options.approvalPolicy}, key ${options.apiKeyMode}, model ${options.modelMode})`,
  )
  return server
}
