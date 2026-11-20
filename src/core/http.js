/**
 * Transport helpers shared by every relay route: JSON/HTML answers, request
 * body reads, SSE frames, and listener shutdown.
 */

import { RelayError } from './errors.js'

/**
 * Send one JSON response.
 * @param {http.ServerResponse} res Response to write.
 * @param {number} status HTTP status.
 * @param {unknown} body JSON-serializable body.
 * @param {Record<string, string>} [headers] Extra headers.
 */
export function sendJson(res, status, body, headers = {}) {
  if (res.writableEnded || res.destroyed) return
  const data = Buffer.from(JSON.stringify(body))
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(data.length),
    'cache-control': 'no-store',
    ...headers,
  })
  res.end(data)
}

/**
 * Send one HTML response.
 * @param {http.ServerResponse} res Response to write.
 * @param {string} html Document.
 */
export function sendHtml(res, html) {
  if (res.writableEnded || res.destroyed) return
  const data = Buffer.from(html)
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': String(data.length),
    'cache-control': 'no-store',
  })
  res.end(data)
}

/**
 * Read the complete request body with a hard size cap.
 * @param {http.IncomingMessage} req Request to drain.
 * @param {number} limit Maximum accepted bytes.
 * @returns {Promise<Buffer>} raw body.
 */
export function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > limit) {
        settled = true
        reject(new RelayError(413, `request body exceeds ${limit} bytes`, 'body_too_large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks))
    })
    req.on('error', (error) => {
      if (settled) return
      settled = true
      reject(error)
    })
  })
}

/**
 * Read one JSON object body, tolerating a UTF-8 BOM that Windows clients prepend.
 * @param {http.IncomingMessage} req Request to drain.
 * @param {number} limit Maximum accepted bytes.
 * @returns {Promise<Record<string, unknown>>} parsed body.
 */
export async function readJsonObject(req, limit) {
  const raw = await readBody(req, limit)
  let body
  try {
    body = raw.length === 0 ? {} : JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
  } catch {
    throw new RelayError(400, 'request body is not valid JSON', 'invalid_json')
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new RelayError(400, 'request body must be a JSON object', 'invalid_request')
  }
  return body
}

/**
 * Reject state-changing requests a browser makes from another origin. Requests
 * without an `Origin` header (curl, SDK clients) are already loopback-only.
 * @param {http.IncomingMessage} req Request to check.
 * @returns {boolean} whether the request may proceed.
 */
export function sameOrigin(req) {
  const origin = req.headers.origin
  if (origin === undefined) return true
  const host = req.headers.host
  return typeof host === 'string' && (origin === `http://${host}` || origin === `https://${host}`)
}

/**
 * Write one Server-Sent Events frame.
 * @param {http.ServerResponse} res Response stream.
 * @param {unknown} payload JSON payload.
 */
export function sse(res, payload) {
  if (res.writableEnded || res.destroyed) return
  res.write(`data: ${JSON.stringify(payload)}\n\n`)
}

/**
 * Stop accepting connections and settle once the listener is closed.
 * @param {http.Server} server Listening server.
 * @returns {Promise<void>} settlement after close.
 */
export function closeServer(server) {
  if (!server.listening) return Promise.resolve()
  return new Promise((resolveClose) => {
    const timer = setTimeout(resolveClose, 2000)
    timer.unref?.()
    server.close(() => {
      clearTimeout(timer)
      resolveClose()
    })
    server.closeAllConnections?.()
  })
}
