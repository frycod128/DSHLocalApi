/**
 * Reduce one OpenAI Chat Completions request to the single prompt this relay
 * runs, and shape run results back into OpenAI usage fields.
 */

import { RelayError } from './errors.js'

/**
 * Shorten one string for the request log.
 * @param {string} value Text to clip.
 * @param {number} [limit] Maximum characters kept.
 * @returns {string} clipped text.
 */
export function clipText(value, limit = 600) {
  if (value.length <= limit) return value
  return `${value.slice(0, limit)}…`
}

/**
 * The last user message of an OpenAI request.
 * @param {unknown} messages Request messages.
 * @returns {Record<string, unknown> | undefined} last user message.
 */
export function lastOpenAiUser(messages) {
  if (!Array.isArray(messages)) return undefined
  let found
  for (const message of messages) {
    if (message !== null && typeof message === 'object' && message.role === 'user') found = message
  }
  return found
}

/**
 * Flatten one OpenAI message `content` value into plain text.
 * @param {unknown} content String or array of typed parts.
 * @returns {string} concatenated text.
 */
export function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push(part)
      continue
    }
    if (part === null || typeof part !== 'object') continue
    if ((part.type === 'text' || part.type === 'input_text') && typeof part.text === 'string') {
      parts.push(part.text)
    }
  }
  return parts.join('\n')
}

/**
 * Reduce one Chat Completions request to the single prompt this relay runs.
 * The relay keeps no conversation state, so only the last user message is
 * forwarded; client system/developer instructions lead it verbatim.
 * @param {Record<string, unknown>} body Parsed request body.
 * @returns {string} prompt text.
 */
export function buildPrompt(body) {
  const messages = body.messages
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new RelayError(400, '"messages" must be a non-empty array', 'invalid_request')
  }
  const system = []
  let user = ''
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    const text = contentText(message.content).trim()
    if (text === '') continue
    if (message.role === 'system' || message.role === 'developer') system.push(text)
    else if (message.role === 'user') user = text
  }
  if (user === '') {
    throw new RelayError(400, 'the request carries no non-empty user message', 'invalid_request')
  }
  return system.length === 0 ? user : `${system.join('\n\n')}\n\n${user}`
}

/**
 * Concatenate the text blocks of one assistant message.
 * @param {unknown} message Session assistant message.
 * @returns {string} visible text.
 */
export function messageText(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      text += block.text
    }
  }
  return text
}

/**
 * Sum one run's token usage across every assistant step of the turn.
 *
 * The Harness reports `inputTokens` as the uncached input of one model call and
 * `cacheReadTokens` as the cached prefix it reused; OpenAI's `prompt_tokens`
 * counts both, so they are folded together here.
 * @param {readonly {type: string, data?: {usage?: unknown}}[]} events Session events of the run.
 * @returns {{prompt_tokens: number, completion_tokens: number, total_tokens: number, prompt_tokens_details?: {cached_tokens: number}} | undefined} usage.
 */
export function toOpenAiUsage(events) {
  let prompt = 0
  let completion = 0
  let total = 0
  let cached = 0
  let seen = false
  for (const event of events) {
    if (event.type !== 'assistant/message' || event.data === undefined || event.data.usage == null) continue
    const usage = event.data.usage
    if (typeof usage !== 'object') continue
    seen = true
    prompt += Number(usage.inputTokens) || 0
    prompt += Number(usage.cacheReadTokens) || 0
    prompt += Number(usage.cacheWriteTokens) || 0
    completion += Number(usage.outputTokens) || 0
    total += Number(usage.totalTokens) || 0
    cached += Number(usage.cacheReadTokens) || 0
  }
  if (!seen) return undefined
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total > 0 ? total : prompt + completion,
    ...(cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
  }
}
