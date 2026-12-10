/**
 * The bare latency probe, answered without a model.
 */

/**
 * Whether one request is the bare latency probe: no images, and the whole prompt
 * is `ping` (case-insensitive). Such a request never reaches a model.
 * @param {string} prompt Prompt text.
 * @param {number} imageCount Images carried by the same request.
 * @returns {boolean} whether this is a latency probe.
 */
export function isPing(prompt, imageCount) {
  return imageCount === 0 && prompt.trim().toLowerCase() === 'ping'
}
