/**
 * Plugin-owned config store and the browser console's config write path.
 *
 * Deliberately outside the DSH profile: the config page may edit the relay
 * without rewriting the desktop's own `cordis.patch.yml`. The load order is
 * built-in defaults < Loader row < this store.
 */

import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { homedir } from 'node:os'
import { dirname, resolve as resolvePath } from 'node:path'
import { RelayError } from '../core/errors.js'
import { readBody, sameOrigin, sendJson } from '../core/http.js'
import { resolveOptions } from '../core/options.js'

/** Config keys the browser console may persist. */
export const EDITABLE_KEYS = [
  'port', 'basePath', 'apiKey', 'apiKeyMode', 'modelMode', 'workspacePath', 'agentPreset', 'modelName',
  'sandboxMode', 'approvalPolicy', 'requestTimeoutMs', 'maxBodyBytes', 'maxConcurrentRuns',
  'logRequests', 'logPath', 'logMaxBytes',
  'replyCache', 'cachePath', 'cacheMaxEntries', 'cacheUnarchiveOnHit', 'cacheRestoreMissingOnHit',
  'cacheClearMissingOnHit',
]

/**
 * Plugin-owned config store.
 * @returns {string} absolute path.
 */
export function storePath() {
  return resolvePath(homedir(), '.dsh', 'localapi', 'config.json')
}

/**
 * Read the plugin-owned config store; a missing or broken file is empty.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @returns {Promise<Record<string, unknown>>} stored overrides.
 */
export async function readStore(ctx) {
  let text
  try {
    text = await readFile(storePath(), 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      ctx.logger.warn(`localapi: ignored an unreadable config store: ${error instanceof Error ? error.message : String(error)}`)
    }
    return {}
  }
  let value
  try {
    value = JSON.parse(text)
  } catch {
    ctx.logger.warn(`localapi: ignored a malformed config store at ${storePath()}`)
    return {}
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const stored = {}
  for (const key of EDITABLE_KEYS) {
    if (Object.hasOwn(value, key)) stored[key] = value[key]
  }
  return stored
}

/**
 * Replace the plugin-owned config store atomically.
 * @param {Record<string, unknown>} next Complete config to persist.
 * @returns {Promise<void>} settlement after the rename.
 */
export async function writeStore(next) {
  const target = storePath()
  await mkdir(dirname(target), { recursive: true })
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`
  await writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  try {
    await rename(temp, target)
  } catch {
    // Windows occasionally refuses to replace an open file; retry once.
    await unlink(target).catch(() => undefined)
    await rename(temp, target)
  }
}

/**
 * Confirm a candidate port can still be bound on loopback, so a config save can
 * report the conflict before the relay rebinds.
 * @param {number} port Candidate port.
 * @returns {Promise<void>} settlement once the port is known to be free.
 */
export function probePort(port) {
  if (port === 0) return Promise.resolve()
  return new Promise((resolveProbe, rejectProbe) => {
    const probe = net.createServer()
    probe.once('error', (error) => {
      rejectProbe(new RelayError(
        409,
        `端口 ${port} 不可用：${error.code === 'EADDRINUSE' ? '已被占用' : error.message}`,
        'port_unavailable',
      ))
    })
    probe.once('listening', () => probe.close(() => resolveProbe()))
    probe.listen(port, '127.0.0.1')
  })
}

/**
 * Whether two config values describe the same setting. Config values are JSON
 * scalars, so string comparison also covers number, boolean, and string
 * spellings of one setting.
 * @param {unknown} left One value.
 * @param {unknown} right Other value.
 * @returns {boolean} whether both describe the same setting.
 */
export function sameConfigValue(left, right) {
  if (left === right) return true
  if (left === undefined || left === null || right === undefined || right === null) return false
  return String(left) === String(right)
}

/**
 * Keep only the submitted settings that differ from the effective defaults, so
 * the plugin store holds the user's overrides instead of a full snapshot.
 * @param {Record<string, unknown>} submitted Validated form values.
 * @param {typeof DEFAULTS} base Effective defaults (built-ins plus the Loader row).
 * @returns {Record<string, unknown>} overrides to persist.
 */
export function withoutDefaults(submitted, base) {
  const overrides = {}
  for (const [key, value] of Object.entries(submitted)) {
    if (Object.hasOwn(base, key) && sameConfigValue(value, base[key])) continue
    overrides[key] = value
  }
  return overrides
}

/**
 * Resolve one config layer, reporting a rejected setting as a 400 instead of an
 * internal error: a config page save the user can correct must not look like a
 * relay failure.
 * @param {unknown} config Raw config layer.
 * @returns {typeof DEFAULTS} resolved options.
 */
function resolveConfigOrReject(config) {
  try {
    return resolveOptions(config)
  } catch (error) {
    throw new RelayError(400, error instanceof Error ? error.message : String(error), 'invalid_config')
  }
}

/**
 * Keep only submitted config keys, validate them, and normalize the two values
 * this plugin derives (path prefix and port).
 * @param {Record<string, unknown>} body Submitted form values.
 * @returns {Record<string, unknown>} config object to persist.
 */
export function pickConfig(body) {
  const picked = {}
  for (const key of EDITABLE_KEYS) {
    const value = body[key]
    if (value === undefined || value === null) continue
    if (typeof value === 'string') {
      const trimmed = value.trim()
      // An empty field means "use the actual default", never an empty setting.
      if (trimmed === '') continue
      picked[key] = trimmed
      continue
    }
    picked[key] = value
  }
  const resolved = resolveConfigOrReject(picked)
  // Normalize only the values the form actually submitted; an omitted field
  // keeps following its base-layer value.
  if (picked.basePath !== undefined) picked.basePath = resolved.basePath
  if (picked.port !== undefined) picked.port = resolved.port
  return picked
}

/**
 * Persist browser-edited config into this plugin's own store and rebind the
 * relay in place.
 *
 * Only submitted settings that differ from the effective defaults are written,
 * so a field cleared in the browser falls back to the Loader row or the
 * built-in default instead of pinning the value it showed. A value the config
 * schema rejects is answered as a 400 before anything is written.
 *
 * The response is written before the rebind starts: applying a new config
 * closes the listener that served the request, so the page must already hold
 * the redirect target and poll the new address for readiness.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {{baseOptions: typeof DEFAULTS, port?: number}} state Per-server state.
 * @param {http.IncomingMessage} req Request.
 * @param {http.ServerResponse} res Response.
 * @param {(next: typeof DEFAULTS) => Promise<void>} reload Applies one resolved config.
 */
export async function saveConfig(ctx, options, state, req, res, reload) {
  if (!sameOrigin(req)) throw new RelayError(403, 'cross-origin config change rejected', 'forbidden')
  const raw = await readBody(req, 64 * 1024)
  let body
  try {
    body = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
  } catch {
    throw new RelayError(400, 'request body is not valid JSON', 'invalid_json')
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new RelayError(400, 'request body must be a JSON object', 'invalid_request')
  }

  const submitted = pickConfig(body)
  const overrides = withoutDefaults(submitted, state.baseOptions)
  const resolved = resolveConfigOrReject({ ...state.baseOptions, ...overrides })
  // A blank port field keeps the configured port (0 means "any free port", so
  // the bound port is not the configured value). Only a concrete new port needs
  // the page to follow the listener; when the config says 0 the rebind keeps the
  // current bound port, so a redirect (if any) still points at this listener.
  const portChanged = resolved.port !== 0 && resolved.port !== (state.port ?? options.port)
  const pathChanged = resolved.basePath !== options.basePath
  const boundPort = resolved.port === 0 ? (state.port ?? resolved.port) : resolved.port
  if (portChanged) await probePort(resolved.port)

  const redirect = portChanged || pathChanged ? `http://127.0.0.1:${boundPort}/` : null
  // The answer carries the whole result before the relay rebinds: the rebind
  // closes the very listener that served this request.
  sendJson(res, 200, {
    ok: true,
    port: boundPort,
    basePath: resolved.basePath,
    redirect,
    store: storePath(),
  })

  res.once('finish', () => {
    // The plugin-owned store is the only file written here; the DSH profile
    // configuration is never touched. A failure stays a log line, never a
    // Host-level uncaught exception.
    try {
      Promise.resolve()
        .then(() => writeStore(overrides))
        .then(() => reload(resolved))
        .catch((error) => {
          ctx.logger.error(
            `localapi: config was answered as saved but applying it failed: ${error instanceof Error ? error.message : String(error)}`,
          )
        })
    } catch (error) {
      ctx.logger.error(
        `localapi: config was answered as saved but applying it failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  })
}
