/**
 * Brand icon route (`/icon.svg`) for the local API relay.
 *
 * The repository root's `icon.svg` is served verbatim so the browser console's
 * favicon works from any console page. The file is read once and cached; a
 * deployment that somehow lacks it answers 404 instead of failing the request
 * lifecycle.
 */

import { readFile } from 'node:fs/promises'

/** Root-level icon, two directories above `src/pages/`. */
const ICON_URL = new URL('../../icon.svg', import.meta.url)

/** @type {Buffer | undefined} */
let cached

/**
 * Send the relay's brand icon.
 * @param {import('node:http').ServerResponse} res Response to write.
 * @returns {Promise<void>} settlement after the answer.
 */
export async function serveIcon(res) {
  if (res.writableEnded || res.destroyed) return
  if (cached === undefined) {
    try {
      cached = Buffer.from(await readFile(ICON_URL))
    } catch {
      if (res.writableEnded || res.destroyed) return
      res.writeHead(404, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end('icon.svg is missing\n')
      return
    }
  }
  res.writeHead(200, {
    'content-type': 'image/svg+xml; charset=utf-8',
    'content-length': String(cached.length),
    'cache-control': 'public, max-age=86400',
  })
  res.end(cached)
}
