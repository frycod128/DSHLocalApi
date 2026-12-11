/**
 * Config validation, defaults, and path-prefix normalization for the local API
 * relay.
 *
 * Built-in defaults sit below the Loader row; the plugin-owned store
 * (`~/.dsh/localapi/config.json`) overlays both and is written by the browser
 * config page.
 */

/** Defaults; a `config:` block in the Loader patch overrides them. */
export const DEFAULTS = {
  port: 8790,
  basePath: '/deepseekharness',
  apiKey: 'sk-localapikey',
  apiKeyMode: 'any',
  modelMode: 'any',
  workspacePath: undefined,
  agentPreset: undefined,
  modelName: undefined,
  sandboxMode: 'workspace-write',
  approvalPolicy: 'never',
  requestTimeoutMs: 600_000,
  maxBodyBytes: 16 * 1024 * 1024,
  maxConcurrentRuns: 4,
  logRequests: true,
  logPath: '',
  logMaxBytes: 8 * 1024 * 1024,
  replyCache: true,
  cachePath: '',
  cacheMaxEntries: 500,
  /** Reply-cache sub-options: only effective while `replyCache` is true. */
  cacheUnarchiveOnHit: true,
  cacheRestoreMissingOnHit: false,
  /**
   * `cacheRestoreMissingOnHit`'s sub-option: only effective while that parent is
   * false, where a hit whose conversation disappeared drops its entry and the
   * request is answered as a cache miss.
   */
  cacheClearMissingOnHit: false,
}

const SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access'])
const APPROVAL_POLICIES = new Set(['ask', 'never'])

/** Credential check modes: any non-empty string, or an exact `apiKey` match. */
export const KEY_MODES = new Set(['any', 'exact'])

/** Model name modes: echo any non-empty name, or require a catalog id. */
export const MODEL_MODES = new Set(['any', 'exact'])

/**
 * Validate the Loader config and apply defaults.
 * @param {unknown} config Raw `config` object from the patch row.
 * @returns {typeof DEFAULTS} resolved options.
 */
export function resolveOptions(config) {
  const raw = config !== null && typeof config === 'object' && !Array.isArray(config) ? config : {}
  const options = {
    ...DEFAULTS,
    ...Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== undefined && value !== null)),
  }

  if (typeof options.port !== 'number' || !Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
    throw new Error(`localapi: "port" must be an integer between 0 and 65535, got ${JSON.stringify(options.port)}`)
  }
  if (typeof options.basePath !== 'string' || options.basePath.trim() === '') {
    throw new Error('localapi: "basePath" must be a non-empty string')
  }
  options.basePath = normalizeBasePath(options.basePath)
  if (typeof options.apiKey !== 'string') {
    throw new Error('localapi: "apiKey" must be a string')
  }
  if (!KEY_MODES.has(options.apiKeyMode)) {
    throw new Error(`localapi: "apiKeyMode" must be one of ${[...KEY_MODES].join(', ')}`)
  }
  if (options.apiKeyMode === 'exact' && options.apiKey.trim() === '') {
    throw new Error('localapi: "apiKeyMode: exact" needs a non-empty "apiKey"')
  }
  if (!MODEL_MODES.has(options.modelMode)) {
    throw new Error(`localapi: "modelMode" must be one of ${[...MODEL_MODES].join(', ')}`)
  }
  if (typeof options.logRequests !== 'boolean') {
    throw new Error('localapi: "logRequests" must be true or false')
  }
  if (typeof options.logPath !== 'string') {
    throw new Error('localapi: "logPath" must be a string ("" uses ~/.dsh/localapi/requests.jsonl)')
  }
  if (!Number.isInteger(options.logMaxBytes) || options.logMaxBytes < 4096) {
    throw new Error('localapi: "logMaxBytes" must be an integer of at least 4096')
  }
  if (typeof options.replyCache !== 'boolean') {
    throw new Error('localapi: "replyCache" must be true or false')
  }
  if (typeof options.cachePath !== 'string') {
    throw new Error('localapi: "cachePath" must be a string ("" uses ~/.dsh/localapi/cache.jsonl)')
  }
  if (!Number.isInteger(options.cacheMaxEntries) || options.cacheMaxEntries < 1) {
    throw new Error('localapi: "cacheMaxEntries" must be a positive integer')
  }
  if (typeof options.cacheUnarchiveOnHit !== 'boolean') {
    throw new Error('localapi: "cacheUnarchiveOnHit" must be true or false')
  }
  if (typeof options.cacheRestoreMissingOnHit !== 'boolean') {
    throw new Error('localapi: "cacheRestoreMissingOnHit" must be true or false')
  }
  if (typeof options.cacheClearMissingOnHit !== 'boolean') {
    throw new Error('localapi: "cacheClearMissingOnHit" must be true or false')
  }
  if (!SANDBOX_MODES.has(options.sandboxMode)) {
    throw new Error(`localapi: "sandboxMode" must be one of ${[...SANDBOX_MODES].join(', ')}`)
  }
  if (!APPROVAL_POLICIES.has(options.approvalPolicy)) {
    throw new Error(`localapi: "approvalPolicy" must be one of ${[...APPROVAL_POLICIES].join(', ')}`)
  }
  if (!Number.isInteger(options.requestTimeoutMs) || options.requestTimeoutMs <= 0) {
    throw new Error('localapi: "requestTimeoutMs" must be a positive integer')
  }
  if (!Number.isInteger(options.maxBodyBytes) || options.maxBodyBytes <= 0 || options.maxBodyBytes > 64 * 1024 * 1024) {
    throw new Error('localapi: "maxBodyBytes" must be a positive integer no greater than 67108864')
  }
  if (!Number.isInteger(options.maxConcurrentRuns) || options.maxConcurrentRuns < 0) {
    throw new Error('localapi: "maxConcurrentRuns" must be a non-negative integer (0 means unlimited)')
  }
  if (options.workspacePath !== undefined && (typeof options.workspacePath !== 'string' || options.workspacePath.trim() === '')) {
    throw new Error('localapi: "workspacePath" must be an existing absolute directory path')
  }
  if (options.agentPreset !== undefined && (typeof options.agentPreset !== 'string' || options.agentPreset.trim() === '')) {
    throw new Error('localapi: "agentPreset" must be a non-empty preset id when set')
  }
  if (options.modelName !== undefined && (typeof options.modelName !== 'string' || options.modelName.trim() === '')) {
    throw new Error('localapi: "modelName" must be a non-empty model id when set')
  }
  return options
}

/**
 * Normalize the URL prefix clients must keep in their base URL.
 * @param {string} value Configured prefix.
 * @returns {string} prefix with one leading slash and no trailing slash.
 */
export function normalizeBasePath(value) {
  let prefix = value.trim()
  if (!prefix.startsWith('/')) prefix = `/${prefix}`
  while (prefix.length > 1 && prefix.endsWith('/')) prefix = prefix.slice(0, -1)
  return prefix
}
