/**
 * Request log: one JSONL record per request, bounded body capture, and size
 * rotation.
 *
 * The log is a plain append-only file next to the plugin-owned config store. A
 * failure to write it is reported once through the Host logger and never
 * changes the HTTP answer.
 */

import { appendFile, mkdir, rename, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, resolve as resolvePath } from 'node:path'
import { clipText } from '../core/prompt.js'

/** Largest body kept in one request-log record, per direction. */
export const LOG_BODY_LIMIT = 32 * 1024

/**
 * Project one captured body for the request log: JSON when the capture was
 * complete, an HTML page as bytes only, otherwise a bounded text form.
 * @param {string} text Captured text.
 * @param {string} [contentType] Content type of that side.
 * @param {number} [bytes] Observed byte count.
 * @param {boolean} [truncated] Whether capture hit the limit.
 * @returns {unknown} body to store in the record.
 */
export function capturedBody(text, contentType, bytes = Buffer.byteLength(text), truncated = false) {
  const type = typeof contentType === 'string' ? contentType : ''
  const start = text.trimStart()
  if (!truncated && (start.startsWith('{') || start.startsWith('['))) {
    try {
      return JSON.parse(text)
    } catch {
      // Fall through to a text form.
    }
  }
  // Console pages are static markup: their byte count identifies them, their
  // contents add nothing a log reader needs.
  if (type.startsWith('text/html')) return { bytes, contentType: type }
  return { bytes, text: clipText(text, LOG_BODY_LIMIT), ...(truncated ? { truncated: true } : {}) }
}

/**
 * Default JSONL request log, beside the plugin-owned config store.
 * @returns {string} absolute path.
 */
export function defaultLogPath() {
  return resolvePath(homedir(), '.dsh', 'localapi', 'requests.jsonl')
}

/**
 * Resolve the configured request-log file.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @returns {string} absolute path.
 */
export function logTarget(options) {
  return options.logPath === '' ? defaultLogPath() : resolvePath(options.logPath)
}

/**
 * Append one request record to the JSONL log. Every request is recorded, after
 * the answer is known, and a logging failure never changes the HTTP answer.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {{logBytes?: number, logQueue?: Promise<void>, logFile?: string, logError?: string}} state Per-server state.
 * @param {Record<string, unknown>} record JSON-serializable record.
 */
export function recordRequest(ctx, options, state, record) {
  if (!options.logRequests) return
  const target = logTarget(options)
  const line = JSON.stringify(record)
  state.logQueue = (state.logQueue ?? Promise.resolve()).then(async () => {
    await mkdir(dirname(target), { recursive: true })
    if (state.logFile !== target) {
      state.logFile = target
      state.logBytes = (await stat(target).catch(() => undefined))?.size ?? 0
    }
    if (state.logBytes + line.length > options.logMaxBytes && state.logBytes > 0) {
      await unlink(`${target}.1`).catch(() => undefined)
      await rename(target, `${target}.1`).catch(() => undefined)
      state.logBytes = 0
    }
    await appendFile(target, `${line}\n`)
    state.logBytes += line.length
  }).catch((error) => {
    state.logBytes = undefined
    if (state.logError === undefined) {
      state.logError = error instanceof Error ? error.message : String(error)
      ctx.logger.warn(`localapi: request log is unavailable: ${state.logError}`)
    }
  })
}
