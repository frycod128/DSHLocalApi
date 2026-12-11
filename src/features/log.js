/**
 * Request log: one JSONL record per request, bounded body capture, size
 * rotation, the `/log` view model, and the console's clear action.
 *
 * The log is a plain append-only file next to the plugin-owned config store,
 * rotated once into `${path}.1`. A failure to write it is reported once through
 * the Host logger and never changes the HTTP answer.
 */

import { appendFile, mkdir, readFile, rename, rm, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, resolve as resolvePath } from 'node:path'
import { RelayError } from '../core/errors.js'
import { readBody, sameOrigin, sendJson } from '../core/http.js'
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
  // A console action may ask not to be recorded: the log clear would otherwise
  // be the one record that recreates the file it just deleted.
  if (record.skip === true) return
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

/**
 * One local calendar date as `YYYY-MM-DD`.
 * @param {Date | string | number} value Instant to format.
 * @returns {string | undefined} local date, or undefined for an invalid value.
 */
export function localDateOf(value) {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return undefined
  const pad = (part) => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * One local timestamp as `YYYY-MM-DD HH:mm:ss`.
 * @param {Date | string | number} value Instant to format.
 * @returns {string} local timestamp, or an empty string when invalid.
 */
export function localTimeOf(value) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (part) => String(part).padStart(2, '0')
  return `${localDateOf(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * Read every request-log record, oldest file first. A torn final line (a request
 * still being appended) is skipped instead of failing the query.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @returns {Promise<Record<string, unknown>[]>} records in file order.
 */
export async function readLogRecords(options) {
  const target = logTarget(options)
  const records = []
  for (const file of [`${target}.1`, target]) {
    let text
    try {
      text = await readFile(file, 'utf8')
    } catch {
      continue
    }
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      try {
        const record = JSON.parse(line)
        if (record !== null && typeof record === 'object' && !Array.isArray(record)) records.push(record)
      } catch {
        // A partially written line is expected while a request is appending.
      }
    }
  }
  return records
}

/**
 * Parse the `/log` query: `limit` (1..200, default 20), `date`
 * (`YYYY-MM-DD`, default today, meaning "this day and older") and `scope`
 * (`api` by default, `all` to include the server's own pages).
 * @param {URLSearchParams} searchParams Request query.
 * @returns {{limit: number, date: string, scope: string, notice?: string} | {error: string}} query or refusal.
 */
export function parseLogQuery(searchParams) {
  let limit = 20
  let notice
  const rawLimit = searchParams.get('limit')
  if (rawLimit !== null && rawLimit.trim() !== '') {
    const value = Number(rawLimit)
    if (!Number.isInteger(value) || value < 1) {
      return { error: 'limit must be a positive integer no greater than 200' }
    }
    if (value > 200) {
      notice = 'limit 上限是 200，已按 200 处理'
    }
    limit = Math.min(value, 200)
  }

  const rawScope = searchParams.get('scope')
  const scope = rawScope === null || rawScope.trim() === '' ? 'api' : rawScope.trim()
  if (scope !== 'api' && scope !== 'all') {
    return { error: 'scope must be "api" (model traffic only) or "all"' }
  }

  const rawDate = searchParams.get('date')
  let date
  if (rawDate !== null && rawDate.trim() !== '') {
    const value = rawDate.trim()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return { error: 'date must be formatted as YYYY-MM-DD' }
    }
    const parsed = new Date(`${value}T00:00:00`)
    if (Number.isNaN(parsed.getTime()) || localDateOf(parsed) !== value) {
      return { error: `date "${value}" is not a real calendar day` }
    }
    date = value
  } else {
    date = localDateOf(new Date())
  }
  return { limit, date, scope, ...(notice === undefined ? {} : { notice }) }
}

/**
 * Project one stored record for the log page.
 * @param {Record<string, unknown>} record Stored record.
 * @param {string} [date] Precomputed local date.
 * @returns {Record<string, unknown>} display record.
 */
export function presentLogRecord(record, date) {
  return {
    time: localTimeOf(record.time),
    date: date ?? localDateOf(record.time),
    category: categoryOf(record),
    method: record.method ?? '',
    path: record.path ?? '',
    route: record.route ?? '',
    status: record.status ?? 0,
    ok: record.ok === true,
    ms: record.ms ?? 0,
    auth: record.auth ?? '',
    cache: typeof record.cache === 'string' ? record.cache : '',
    cacheRepair: typeof record.cacheRepair === 'string' ? record.cacheRepair : '',
    error: typeof record.error?.code === 'string' ? record.error.code : '',
    request: record.request,
    response: record.response,
  }
}

/**
 * Classify one stored log record as model traffic or server bookkeeping.
 * @param {Record<string, unknown>} record Stored record.
 * @returns {'api' | 'server'} category.
 */
export function categoryOf(record) {
  if (record.category === 'api' || record.category === 'server') return record.category
  const route = typeof record.route === 'string' ? record.route : ''
  return /^(openai|anthropic):(chat|messages|models|count_tokens)$/.test(route) ? 'api' : 'server'
}

/**
 * Answer one `/log` query. `scope=api` (default) keeps model traffic and hides
 * the server's own console/health requests; `scope=all` shows everything. Date
 * filtering walks backwards from the selected local day.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {URLSearchParams} searchParams Request query.
 * @returns {Promise<Record<string, unknown>>} log view model.
 */
export async function queryLog(options, searchParams) {
  const parsed = parseLogQuery(searchParams)
  if (parsed.error !== undefined) throw new RelayError(400, parsed.error, 'invalid_request')

  const records = await readLogRecords(options)
  const datedAll = records
    .map((record) => ({ record, date: localDateOf(record.time), at: new Date(record.time).getTime() }))
    .filter((entry) => entry.date !== undefined && !Number.isNaN(entry.at))
  const apiCount = datedAll.filter((entry) => categoryOf(entry.record) === 'api').length
  const dated = parsed.scope === 'all'
    ? datedAll
    : datedAll.filter((entry) => categoryOf(entry.record) === 'api')
  dated.sort((left, right) => right.at - left.at)

  const matching = dated.filter((entry) => entry.date <= parsed.date)
  const earliest = dated.length === 0 ? undefined : dated[dated.length - 1]
  const target = logTarget(options)

  return {
    limit: parsed.limit,
    maxLimit: 200,
    date: parsed.date,
    scope: parsed.scope,
    notice: parsed.notice,
    total: dated.length,
    matched: matching.length,
    apiCount,
    serverCount: datedAll.length - apiCount,
    logPath: target,
    logEnabled: options.logRequests,
    records: matching.slice(0, parsed.limit).map((entry) => presentLogRecord(entry.record, entry.date)),
    earliest: earliest === undefined ? undefined : presentLogRecord(earliest.record, earliest.date),
  }
}

/**
 * Delete the whole request log: the current JSONL file and its `.1` rotation.
 *
 * The deletion runs behind the append queue, so a record written just before the
 * clear is removed with the file instead of recreating it. The clear request
 * itself is not recorded (its log record carries `skip`), so the log stays gone
 * until the next real request. The files are resolved from the running config,
 * never from the caller.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {{logBytes?: number, logQueue?: Promise<void>, logFile?: string, logError?: string}} state Per-server state.
 * @returns {Promise<{path: string, removed: {path: string, name: string, bytes: number}[], bytes: number}>} log path, deleted files, and their total size.
 */
export async function clearRequestLog(ctx, options, state) {
  const target = logTarget(options)
  const files = [target, `${target}.1`]
  const cleared = (state.logQueue ?? Promise.resolve()).then(async () => {
    const removed = []
    let bytes = 0
    for (const file of files) {
      const info = await stat(file).catch(() => undefined)
      if (info === undefined) continue
      await rm(file, { force: true })
      const size = info.isFile() ? info.size : 0
      removed.push({ path: file, name: basename(file), bytes: size })
      bytes += size
    }
    state.logFile = target
    state.logBytes = 0
    state.logError = undefined
    return { path: target, removed, bytes }
  })
  // The queue must settle even when the clear fails, so later records still write.
  state.logQueue = cleared.then(() => undefined, () => undefined)
  try {
    return await cleared
  } catch (error) {
    state.logBytes = undefined
    state.logError = error instanceof Error ? error.message : String(error)
    ctx.logger.warn(`localapi: request log could not be cleared: ${state.logError}`)
    throw new RelayError(500, `日志文件清空失败：${state.logError}`, 'log_clear_failed')
  }
}

/**
 * Answer `POST /_log`: the config page's "清空日志" button.
 *
 * The request carries no parameters, and the clear request itself is marked
 * `skip` by the dispatcher so it does not recreate the deleted file. It is a
 * state-changing console request, so it requires a same-origin caller.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {object} state Per-server state.
 * @param {import('node:http').IncomingMessage} req Request.
 * @param {import('node:http').ServerResponse} res Response.
 * @returns {Promise<void>} settlement after the answer.
 */
export async function clearLogRequest(ctx, options, state, req, res) {
  if (!sameOrigin(req)) throw new RelayError(403, 'cross-origin log clear rejected', 'forbidden')
  // The body is unused; draining it keeps the connection usable for the page.
  await readBody(req, 16 * 1024)
  const cleared = await clearRequestLog(ctx, options, state)
  ctx.logger.info(`localapi: cleared the request log at ${cleared.path} (${cleared.removed.length} files)`)
  sendJson(res, 200, { ok: true, ...cleared })
}
