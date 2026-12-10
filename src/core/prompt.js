/**
 * Reduce one OpenAI Chat Completions request to the single prompt this relay
 * runs, and shape run results back into OpenAI usage fields.
 */

import { RelayError } from './errors.js'

/** Placeholder text for an image-only prompt. */
export const IMAGE_ONLY_PROMPT = '请查看这张图片并回答。'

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
 * @param {boolean} [hasImages] Whether the same message carries images, which
 * makes an otherwise empty text prompt valid.
 * @returns {string} prompt text.
 */
export function buildPrompt(body, hasImages = false) {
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
    if (!hasImages) {
      throw new RelayError(400, 'the request carries no non-empty user message', 'invalid_request')
    }
    user = IMAGE_ONLY_PROMPT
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

/**
 * Flatten Anthropic message content (a string, or blocks) into plain text.
 * @param {unknown} content Content value.
 * @returns {string} concatenated text.
 */
export function anthropicText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    } else if (block.type === 'tool_result') {
      const nested = anthropicText(block.content)
      if (nested !== '') parts.push(nested)
    }
  }
  return parts.join('\n')
}

/**
 * The last user message of an Anthropic request.
 * @param {unknown} body Parsed request body.
 * @returns {Record<string, unknown> | undefined} last user message.
 */
export function lastAnthropicUser(body) {
  const messages = body?.messages
  if (!Array.isArray(messages)) return undefined
  let found
  for (const message of messages) {
    if (message !== null && typeof message === 'object' && message.role === 'user') found = message
  }
  return found
}

/**
 * Reduce one Anthropic Messages request to the single prompt this relay runs.
 * The relay keeps no conversation state, so only the last user message is
 * forwarded; the top-level `system` instruction leads it verbatim.
 * @param {unknown} body Parsed request body.
 * @param {boolean} [hasImages] Whether the same message carries images.
 * @returns {string} prompt.
 */
export function anthropicPrompt(body, hasImages = false) {
  const system = body?.system === undefined ? '' : anthropicText(body.system).trim()
  let user = ''
  const messages = Array.isArray(body?.messages) ? body.messages : []
  for (const message of messages) {
    if (message === null || typeof message !== 'object' || message.role !== 'user') continue
    const text = anthropicText(message.content).trim()
    if (text !== '') user = text
  }
  if (user === '') {
    if (!hasImages) {
      throw new RelayError(400, 'the request carries no non-empty user message', 'invalid_request')
    }
    user = IMAGE_ONLY_PROMPT
  }
  return system === '' ? user : `${system}\n\n${user}`
}

/**
 * Map one run's OpenAI-shaped usage onto Anthropic's token fields.
 * @param {{prompt_tokens?: number, completion_tokens?: number, prompt_tokens_details?: {cached_tokens?: number}}} [usage] Usage.
 * @returns {{input_tokens: number, output_tokens: number, cache_read_input_tokens?: number} | undefined} usage.
 */
export function anthropicUsage(usage) {
  if (usage === undefined) return undefined
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0
  return {
    input_tokens: Math.max(0, (usage.prompt_tokens ?? 0) - cached),
    output_tokens: usage.completion_tokens ?? 0,
    ...(cached > 0 ? { cache_read_input_tokens: cached } : {}),
  }
}
