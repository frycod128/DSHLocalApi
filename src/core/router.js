/**
 * URL routing for the relay's route space: console pages, API operations, and
 * loopback admission.
 *
 * Endpoints match on their suffix, so a client may keep the configured prefix,
 * drop it, or add extra segments of its own before the endpoint.
 */

/**
 * Split a pathname into the segments this relay's route space uses, dropping the
 * configured prefix.
 * @param {string} pathname URL pathname.
 * @param {string} basePath Configured prefix.
 * @returns {string[]} non-empty segments.
 */
export function pathSegments(pathname, basePath) {
  let path = pathname
  while (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1)
  if (path === basePath) return []
  if (path.startsWith(`${basePath}/`)) path = path.slice(basePath.length)
  return path.split('/').filter((segment) => segment !== '')
}

/** Browser-console pages, addressable only at the root of the route space. */
export const CONSOLE_PAGES = {
  config: '/config',
  log: '/log',
  logs: '/log',
  info: '/info',
  _test: '/_test',
  _config: '/_config',
  _cache: '/_cache',
  _log: '/_log',
  'icon.svg': '/icon.svg',
}

/** API operations (model traffic) as opposed to the server's own pages. */
export const API_OPERATIONS = new Set(['chat', 'messages', 'models', 'count_tokens'])

/**
 * Identify what one request addresses. Endpoints match on their suffix, so any
 * extra path segments in front of `v1/chat/completions` are tolerated; a path
 * carrying an `anthropic` segment selects the Claude-compatible dialect.
 * @param {string} pathname URL pathname.
 * @param {string} basePath Configured prefix.
 * @returns {{kind: 'console', page: string} | {kind: 'api', operation: string, dialect: string} | undefined} target.
 */
export function resolveTarget(pathname, basePath) {
  const segments = pathSegments(pathname, basePath)
  if (segments.length === 0) return { kind: 'console', page: '/' }
  if (segments.length === 1 && Object.hasOwn(CONSOLE_PAGES, segments[0])) {
    return { kind: 'console', page: CONSOLE_PAGES[segments[0]] }
  }

  const anthropicAt = segments.indexOf('anthropic')
  const prefixed = anthropicAt >= 0
  const rest = prefixed ? segments.slice(anthropicAt + 1) : segments
  const tail = rest.join('/')
  const endsWith = (suffix) => tail === suffix || tail.endsWith(`/${suffix}`)

  if (endsWith('chat/completions')) return { kind: 'api', operation: 'chat', dialect: 'openai' }
  if (endsWith('messages/count_tokens')) return { kind: 'api', operation: 'count_tokens', dialect: 'anthropic' }
  if (endsWith('messages')) return { kind: 'api', operation: 'messages', dialect: 'anthropic' }
  if (endsWith('models')) return { kind: 'api', operation: 'models', dialect: prefixed ? 'anthropic' : 'openai' }
  if (endsWith('health')) return { kind: 'api', operation: 'health', dialect: prefixed ? 'anthropic' : 'openai' }
  return undefined
}

/**
 * @param {string} address Socket peer address.
 * @returns {boolean} whether the peer is a loopback client.
 */
export function isLoopback(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}
