/**
 * Reply cache: the in-memory index, its JSONL persistence, and recency-pruned
 * eviction.
 */

import { createHash } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, resolve as resolvePath } from 'node:path'
import { RelayError } from '../core/errors.js'
import { readBody, sameOrigin, sendJson } from '../core/http.js'

/** Reply-cache record format; a mismatch drops entries instead of misreading them. */
export const CACHE_VERSION = 1

/**
 * Default JSONL reply cache, beside the request log.
 * @returns {string} absolute path.
 */
export function defaultCachePath() {
  return resolvePath(homedir(), '.dsh', 'localapi', 'cache.jsonl')
}

/**
 * Resolve the configured reply-cache file.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @returns {string} absolute path.
 */
export function cacheTarget(options) {
  return options.cachePath === '' ? defaultCachePath() : resolvePath(options.cachePath)
}

/**
 * Derive the cache key for one model input: the exact prompt text plus the
 * ordered image bytes. Fields that never reach the model (model name, sampling
 * parameters, message layout) are deliberately excluded, so the same input
 * written two different ways still hits.
 * @param {string} prompt Prompt text sent to the Session.
 * @param {Record<string, unknown>[]} images Prompt image parts.
 * @returns {string} hex SHA-256 key.
 */
export function replyCacheKey(prompt, images) {
  const hash = createHash('sha256')
  hash.update(`localapi-reply-v${CACHE_VERSION}\n`)
  hash.update(prompt)
  hash.update('\n')
  for (const image of images) {
    hash.update(`image ${String(image.mediaType ?? '')} `)
    hash.update(createHash('sha256').update(String(image.data ?? '')).digest('hex'))
    hash.update('\n')
  }
  return hash.digest('hex')
}

/**
 * Validate one stored record into an entry, dropping anything this version
 * cannot replay safely.
 * @param {unknown} value Parsed JSON line.
 * @returns {{key: string, text: string, finishReason: string, usage?: unknown, sessionId?: string, model?: string, dialect: string, time?: string, prompt?: string, promptChars?: number} | undefined} entry.
 */
export function decodeCacheEntry(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  if (value.v !== CACHE_VERSION) return undefined
  if (typeof value.key !== 'string' || !/^[a-f0-9]{64}$/.test(value.key)) return undefined
  if (typeof value.text !== 'string' || value.text === '') return undefined
  if (value.finishReason !== 'stop' && value.finishReason !== 'length') return undefined
  return {
    key: value.key,
    text: value.text,
    finishReason: value.finishReason,
    usage: value.usage !== null && typeof value.usage === 'object' && !Array.isArray(value.usage) ? value.usage : undefined,
    sessionId: typeof value.sessionId === 'string' && value.sessionId !== '' ? value.sessionId : undefined,
    model: typeof value.model === 'string' ? value.model : undefined,
    dialect: value.dialect === 'anthropic' ? 'anthropic' : 'openai',
    time: typeof value.time === 'string' ? value.time : undefined,
    prompt: typeof value.prompt === 'string' ? value.prompt : undefined,
    promptChars: Number.isInteger(value.promptChars) && value.promptChars >= 0 ? value.promptChars : undefined,
  }
}

/**
 * Load the reply cache into memory at startup. Later lines win for one key, and
 * the map is trimmed to `cacheMaxEntries` keeping the most recently appended.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {{replyCache?: Map<string, object>, cacheFile?: string, cacheBytes?: number}} state Per-server state.
 * @returns {Promise<void>} settlement after the read.
 */
export async function loadReplyCache(ctx, options, state) {
  const entries = new Map()
  const target = cacheTarget(options)
  state.cacheFile = target
  state.cacheBytes = undefined
  if (!options.replyCache) {
    state.replyCache = entries
    return
  }
  let text
  try {
    text = await readFile(target, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      ctx.logger.warn(`localapi: ignored an unreadable reply cache at ${target}: ${error instanceof Error ? error.message : String(error)}`)
    }
    state.replyCache = entries
    return
  }
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let value
    try {
      value = JSON.parse(line)
    } catch {
      continue
    }
    const entry = decodeCacheEntry(value)
    if (entry === undefined) continue
    entries.delete(entry.key)
    entries.set(entry.key, entry)
  }
  while (entries.size > options.cacheMaxEntries) entries.delete(entries.keys().next().value)
  state.replyCache = entries
  state.cacheBytes = Buffer.byteLength(text)
}

/**
 * Replace the cache file with exactly the entries currently in memory.
 * @param {string} target Cache file path.
 * @param {Map<string, object>} entries Entries to write, oldest first.
 * @returns {Promise<void>} settlement after the rename.
 */
export async function writeReplyCacheFile(target, entries) {
  const lines = []
  for (const entry of entries.values()) {
    const { key, time, text, finishReason, usage, sessionId, model, dialect, prompt, promptChars } = entry
    lines.push(JSON.stringify({
      v: CACHE_VERSION, key, time, text, finishReason, usage, sessionId, model, dialect, prompt, promptChars,
    }))
  }
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`
  await writeFile(temp, lines.length === 0 ? '' : `${lines.join('\n')}\n`, 'utf8')
  try {
    await rename(temp, target)
  } catch {
    // Windows occasionally refuses to replace an open file; retry once.
    await unlink(target).catch(() => undefined)
    await rename(temp, target)
  }
}

/**
 * Remember one successful answer: update the in-memory index and append it to
 * the JSONL cache file. A cache failure never changes the HTTP answer.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {{replyCache?: Map<string, object>, cacheFile?: string, cacheBytes?: number, cacheQueue?: Promise<void>, cacheError?: string}} state Per-server state.
 * @param {Record<string, unknown>} entry Cache entry.
 */
export function rememberReply(ctx, options, state, entry) {
  if (!options.replyCache) return
  const entries = state.replyCache ?? new Map()
  state.replyCache = entries
  entries.delete(entry.key)
  entries.set(entry.key, entry)
  let evicted = false
  while (entries.size > options.cacheMaxEntries) {
    entries.delete(entries.keys().next().value)
    evicted = true
  }

  const target = cacheTarget(options)
  const line = JSON.stringify({
    v: CACHE_VERSION,
    key: entry.key,
    time: entry.time,
    text: entry.text,
    finishReason: entry.finishReason,
    usage: entry.usage,
    sessionId: entry.sessionId,
    model: entry.model,
    dialect: entry.dialect,
    prompt: entry.prompt,
    promptChars: entry.promptChars,
  })
  state.cacheQueue = (state.cacheQueue ?? Promise.resolve()).then(async () => {
    await mkdir(dirname(target), { recursive: true })
    if (state.cacheFile !== target) {
      state.cacheFile = target
      state.cacheBytes = (await stat(target).catch(() => undefined))?.size ?? 0
    }
    await appendFile(target, `${line}\n`)
    state.cacheBytes = (state.cacheBytes ?? 0) + line.length
    // Keep the file bounded: rewrite it once the oldest entry was evicted.
    if (evicted) {
      await writeReplyCacheFile(target, entries)
      state.cacheBytes = (await stat(target).catch(() => undefined))?.size ?? 0
    }
  }).catch((error) => {
    state.cacheBytes = undefined
    if (state.cacheError === undefined) {
      state.cacheError = error instanceof Error ? error.message : String(error)
      ctx.logger.warn(`localapi: reply cache is unavailable: ${state.cacheError}`)
    }
  })
}

/**
 * Drop one cached answer.
 *
 * The in-memory index loses the entry at once, so an overlapping request cannot
 * replay it again, and the JSONL file is rewritten so the deletion survives a
 * restart. Dropping the only entry leaves an empty cache file. A cache failure
 * never changes the HTTP answer.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {{replyCache?: Map<string, object>, cacheFile?: string, cacheBytes?: number, cacheQueue?: Promise<void>, cacheError?: string}} state Per-server state.
 * @param {string} key Cache key to drop.
 * @returns {boolean} whether an indexed entry was dropped.
 */
export function forgetReply(ctx, options, state, key) {
  if (!options.replyCache) return false
  const entries = state.replyCache
  if (!(entries instanceof Map) || typeof key !== 'string' || key === '') return false
  if (!entries.delete(key)) return false
  const target = cacheTarget(options)
  state.cacheQueue = (state.cacheQueue ?? Promise.resolve()).then(async () => {
    await mkdir(dirname(target), { recursive: true })
    state.cacheFile = target
    await writeReplyCacheFile(target, entries)
    state.cacheBytes = (await stat(target).catch(() => undefined))?.size ?? 0
  }).catch((error) => {
    state.cacheBytes = undefined
    if (state.cacheError === undefined) {
      state.cacheError = error instanceof Error ? error.message : String(error)
      ctx.logger.warn(`localapi: reply cache is unavailable: ${state.cacheError}`)
    }
  })
  return true
}

/**
 * Drop every cached answer: empty the in-memory index and delete the JSONL file.
 *
 * The index is emptied at once, so a request overlapping the clear cannot replay
 * an answer that is being removed. The file is deleted behind the append queue,
 * so a write queued before the clear cannot recreate it; an answer that finishes
 * after the clear is appended to a fresh file as usual. The path is always the
 * one in force, never one supplied by the caller.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {{replyCache?: Map<string, object>, cacheFile?: string, cacheBytes?: number, cacheQueue?: Promise<void>, cacheError?: string}} state Per-server state.
 * @returns {Promise<{path: string, dropped: number, removed: boolean}>} cleared file, entries dropped from the index, and whether the file existed.
 */
export async function clearReplyCache(ctx, options, state) {
  const entries = state.replyCache instanceof Map ? state.replyCache : (state.replyCache = new Map())
  const dropped = entries.size
  entries.clear()
  const target = cacheTarget(options)
  const cleared = (state.cacheQueue ?? Promise.resolve()).then(async () => {
    const existed = (await stat(target).catch(() => undefined)) !== undefined
    await rm(target, { force: true })
    state.cacheFile = target
    state.cacheBytes = 0
    state.cacheError = undefined
    return { path: target, dropped, removed: existed }
  })
  // The queue must settle even when the clear fails, so a later append still runs.
  state.cacheQueue = cleared.then(() => undefined, () => undefined)
  try {
    return await cleared
  } catch (error) {
    state.cacheBytes = undefined
    state.cacheError = error instanceof Error ? error.message : String(error)
    ctx.logger.warn(`localapi: reply cache could not be cleared: ${state.cacheError}`)
    throw new RelayError(500, `缓存文件清空失败：${state.cacheError}`, 'cache_clear_failed')
  }
}

/**
 * Answer `POST /_cache`: the config page's "清空缓存" button.
 *
 * This endpoint takes no parameters, so it can only ever delete the cache file
 * the running config points at. It is a state-changing console request, so it
 * requires a same-origin caller like the other console writes.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {object} state Per-server state.
 * @param {import('node:http').IncomingMessage} req Request.
 * @param {import('node:http').ServerResponse} res Response.
 * @returns {Promise<void>} settlement after the answer.
 */
export async function clearCacheRequest(ctx, options, state, req, res) {
  if (!sameOrigin(req)) throw new RelayError(403, 'cross-origin cache clear rejected', 'forbidden')
  // The body is unused; draining it keeps the connection usable for the page.
  await readBody(req, 16 * 1024)
  const cleared = await clearReplyCache(ctx, options, state)
  ctx.logger.info(`localapi: cleared the reply cache at ${cleared.path} (${cleared.dropped} entries)`)
  sendJson(res, 200, { ok: true, ...cleared })
}
