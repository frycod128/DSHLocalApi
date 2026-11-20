/**
 * URL routing for the relay's route space and loopback admission.
 *
 * This first version matches exact paths; later versions widen the matcher to
 * suffixes and extra path segments.
 */

/**
 * Map a request path onto the plugin's own route space, tolerating clients that
 * drop the configured prefix (some tools append `/v1` to the base URL, others
 * treat the base URL as the origin root).
 * @param {string} pathname URL pathname.
 * @param {string} basePath Configured prefix.
 * @returns {string} route path, `basePath` itself reported as `/`.
 */
export function routeOf(pathname, basePath) {
  let path = pathname
  while (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1)
  if (path === basePath) return '/'
  if (path.startsWith(`${basePath}/`)) {
    const rest = path.slice(basePath.length)
    return rest.length === 0 ? '/' : rest
  }
  return path
}

/**
 * @param {string} address Socket peer address.
 * @returns {boolean} whether the peer is a loopback client.
 */
export function isLoopback(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}
