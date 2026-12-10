/**
 * Image admission: turn OpenAI and Anthropic image references into Session
 * prompt parts under the relay's caps.
 */

import { RelayError } from '../core/errors.js'

/** Raster formats the Harness attachment path accepts. */
export const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/** Caps applied before the Host's own image admission runs. */
export const MAX_IMAGES_PER_REQUEST = 8

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024

export const MAX_MESSAGE_IMAGE_BYTES = 24 * 1024 * 1024

/**
 * Shape one base64 image as a Session prompt part, validating the format the
 * attachment path accepts.
 * @param {unknown} mediaType Declared media type.
 * @param {unknown} data Base64 payload.
 * @param {string} [name] Optional display name.
 * @returns {{part: Record<string, unknown>, bytes: number}} prompt part and its size.
 */
export function imagePartFromBase64(mediaType, data, name) {
  const normalized = String(mediaType ?? '').toLowerCase().split(';')[0].trim()
  if (!IMAGE_MEDIA_TYPES.has(normalized)) {
    throw new RelayError(
      400,
      `unsupported image media type "${String(mediaType)}"; supported: ${[...IMAGE_MEDIA_TYPES].join(', ')}`,
      'image_rejected',
    )
  }
  const clean = String(data ?? '').replace(/\s+/g, '')
  if (clean === '' || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
    throw new RelayError(400, 'image payload is not valid base64', 'invalid_image')
  }
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0
  const bytes = Math.floor((clean.length * 3) / 4) - padding
  if (bytes > MAX_IMAGE_BYTES) {
    throw new RelayError(413, `one image may not exceed ${MAX_IMAGE_BYTES} bytes`, 'image_too_large')
  }
  const part = { type: 'image', mediaType: normalized, data: clean }
  if (typeof name === 'string' && name !== '') part.name = name
  return { part, bytes }
}

/**
 * Turn one image reference into a Session prompt part. Accepts base64 data URLs
 * and http(s) URLs (downloaded here, capped, and re-encoded).
 * @param {string} url Image reference.
 * @param {string} [name] Optional display name.
 * @returns {Promise<{part: Record<string, unknown>, bytes: number}>} prompt part and its size.
 */
export async function imagePartFromUrl(url, name) {
  const value = typeof url === 'string' ? url.trim() : ''
  if (value === '') throw new RelayError(400, 'image reference is empty', 'invalid_image')

  const dataUrl = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(value)
  if (dataUrl !== null) {
    if (dataUrl[2] !== ';base64') {
      throw new RelayError(400, 'image data URLs must be base64 encoded', 'unsupported_image')
    }
    return imagePartFromBase64(dataUrl[1], dataUrl[3], name)
  }

  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw new RelayError(400, 'image reference is not a valid URL', 'invalid_image')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new RelayError(400, 'image references must be data:, http: or https:', 'unsupported_image')
  }

  let response
  try {
    response = await fetch(parsed, { signal: AbortSignal.timeout(20_000), redirect: 'follow' })
  } catch (error) {
    throw new RelayError(502, `cannot download image: ${error instanceof Error ? error.message : String(error)}`, 'image_unavailable')
  }
  if (!response.ok) {
    throw new RelayError(502, `image download failed with HTTP ${response.status}`, 'image_unavailable')
  }
  const declared = Number(response.headers.get('content-length') ?? 0)
  if (declared > MAX_IMAGE_BYTES) {
    throw new RelayError(413, `one image may not exceed ${MAX_IMAGE_BYTES} bytes`, 'image_too_large')
  }
  const buffer = Buffer.from(await response.arrayBuffer())
  if (buffer.length > MAX_IMAGE_BYTES) {
    throw new RelayError(413, `one image may not exceed ${MAX_IMAGE_BYTES} bytes`, 'image_too_large')
  }
  const mediaType = (response.headers.get('content-type') ?? '').split(';')[0].trim()
  const leaf = decodeURIComponent(parsed.pathname.split('/').pop() ?? '')
  return imagePartFromBase64(mediaType, buffer.toString('base64'), name ?? (leaf === '' ? undefined : leaf))
}

/**
 * Collect image prompt parts from one OpenAI message content value.
 * @param {unknown} content Message content (string or typed parts).
 * @returns {Promise<Array<{part: Record<string, unknown>, bytes: number}>>} image parts.
 */
export async function openAiImages(content) {
  if (!Array.isArray(content)) return []
  const images = []
  for (const part of content) {
    if (part === null || typeof part !== 'object') continue
    if (part.type !== 'image_url' && part.type !== 'input_image') continue
    const source = part.image_url
    const url = typeof source === 'string' ? source : source?.url
    if (typeof url !== 'string') continue
    images.push(await imagePartFromUrl(url))
  }
  return images
}

/**
 * Cap one request's images and flatten them into Session prompt parts.
 * @param {Array<{part: Record<string, unknown>, bytes: number}>} images Collected images.
 * @returns {Record<string, unknown>[]} prompt parts.
 */
export function imagePromptParts(images) {
  if (images.length === 0) return []
  if (images.length > MAX_IMAGES_PER_REQUEST) {
    throw new RelayError(400, `at most ${MAX_IMAGES_PER_REQUEST} images are accepted per request`, 'too_many_images')
  }
  const total = images.reduce((sum, image) => sum + image.bytes, 0)
  if (total > MAX_MESSAGE_IMAGE_BYTES) {
    throw new RelayError(413, `images must total at most ${MAX_MESSAGE_IMAGE_BYTES} bytes`, 'image_too_large')
  }
  return images.map((image) => image.part)
}

/**
 * Collect image prompt parts from one Anthropic message content value.
 * @param {unknown} content Message content (string or blocks).
 * @returns {Promise<Array<{part: Record<string, unknown>, bytes: number}>>} image parts.
 */
export async function anthropicImages(content) {
  if (!Array.isArray(content)) return []
  const images = []
  for (const block of content) {
    if (block === null || typeof block !== 'object' || block.type !== 'image') continue
    const source = block.source
    if (source === null || typeof source !== 'object') continue
    if (source.type === 'base64') {
      images.push(imagePartFromBase64(source.media_type, source.data))
    } else if (source.type === 'url') {
      images.push(await imagePartFromUrl(source.url))
    } else {
      throw new RelayError(400, `unsupported image source "${String(source.type)}"`, 'unsupported_image')
    }
  }
  return images
}
