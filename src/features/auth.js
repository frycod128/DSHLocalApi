/**
 * Credential handling for API requests (console pages stay keyless).
 */

import { timingSafeEqual } from 'node:crypto'

/**
 * Read the credential a client presented. OpenAI clients send
 * `Authorization: Bearer <key>`; Anthropic clients send `x-api-key`.
 * @param {http.IncomingMessage} req Request headers.
 * @returns {{token: string, source: 'authorization' | 'x-api-key'} | undefined} credential.
 */
export function presentedKey(req) {
  const header = req.headers.authorization
  if (typeof header === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    if (match !== null && match[1].trim() !== '') {
      return { token: match[1].trim(), source: 'authorization' }
    }
  }
  const key = req.headers['x-api-key']
  if (typeof key === 'string' && key.trim() !== '') {
    return { token: key.trim(), source: 'x-api-key' }
  }
  return undefined
}

/**
 * Decide whether one request carries an acceptable credential. `any` accepts
 * every non-empty string and leaves the model route to the Harness; `exact`
 * compares against the configured placeholder without leaking its length.
 * @param {http.IncomingMessage} req Request headers.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @returns {{ok: boolean, mode: string, source?: string}} decision.
 */
export function authorizeRequest(req, options) {
  const presented = presentedKey(req)
  if (presented === undefined) return { ok: false, mode: options.apiKeyMode }
  if (options.apiKeyMode === 'any') return { ok: true, mode: 'any', source: presented.source }
  const expected = Buffer.from(options.apiKey)
  const actual = Buffer.from(presented.token)
  const ok = actual.length === expected.length && timingSafeEqual(actual, expected)
  return { ok, mode: 'exact', source: presented.source }
}
