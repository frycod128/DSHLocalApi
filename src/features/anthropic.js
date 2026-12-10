/**
 * Anthropic Messages route, the Claude-compatible dialect: prompt reduction,
 * image admission, the ping fast path, token estimation, and the
 * non-streaming/streaming answers.
 *
 * The relay keeps no conversation state, so only the last user message (led by
 * the top-level `system` instruction) reaches the Harness.
 */

import { randomUUID } from 'node:crypto'
import { RelayError } from '../core/errors.js'
import { readJsonObject, sendJson } from '../core/http.js'
import { deploymentModel, selectModel } from '../core/models.js'
import { anthropicPrompt, anthropicUsage, lastAnthropicUser } from '../core/prompt.js'
import { runConversation } from '../core/session.js'
import { anthropicImages, imagePromptParts } from './images.js'
import { isPing } from './ping.js'

/**
 * Build one Anthropic Messages response body.
 * @param {{id: string, model: string, text: string, finishReason: string, usage?: unknown}} payload Answer.
 * @returns {Record<string, unknown>} body.
 */
export function anthropicMessage(payload) {
  const usage = anthropicUsage(payload.usage)
  return {
    id: payload.id,
    type: 'message',
    role: 'assistant',
    model: payload.model,
    content: payload.text === '' ? [] : [{ type: 'text', text: payload.text }],
    stop_reason: payload.finishReason === 'length' ? 'max_tokens' : 'end_turn',
    stop_sequence: null,
    ...(usage === undefined ? {} : { usage }),
  }
}

/**
 * Write one Anthropic Messages stream. The answer exists before the first byte,
 * so the events carry real usage from the start.
 * @param {http.ServerResponse} res Response to write.
 * @param {{id: string, model: string, text: string, finishReason: string, usage?: unknown, sessionId?: string, latencyMs?: number, ping?: boolean}} payload Answer.
 */
export function writeAnthropicStream(res, payload) {
  if (res.destroyed) return
  const headers = {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  }
  if (typeof payload.sessionId === 'string' && payload.sessionId !== '') headers['x-dsh-session-id'] = payload.sessionId
  if (typeof payload.latencyMs === 'number') headers['x-dsh-latency-ms'] = String(payload.latencyMs)
  if (payload.ping === true) headers['x-dsh-ping'] = 'true'
  res.writeHead(200, headers)
  res.flushHeaders?.()

  const send = (event, data) => {
    if (res.writableEnded || res.destroyed) return
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }
  const usage = anthropicUsage(payload.usage)
  send('message_start', {
    type: 'message_start',
    message: {
      id: payload.id,
      type: 'message',
      role: 'assistant',
      model: payload.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: usage ?? { input_tokens: 0, output_tokens: 0 },
    },
  })
  send('content_block_start', {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'text', text: '' },
  })
  const size = 400
  for (let index = 0; index < payload.text.length; index += size) {
    send('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: payload.text.slice(index, index + size) },
    })
  }
  send('content_block_stop', { type: 'content_block_stop', index: 0 })
  send('message_delta', {
    type: 'message_delta',
    delta: {
      stop_reason: payload.finishReason === 'length' ? 'max_tokens' : 'end_turn',
      stop_sequence: null,
    },
    ...(usage === undefined ? {} : { usage: { output_tokens: usage.output_tokens } }),
  })
  send('message_stop', { type: 'message_stop' })
  res.end()
}

/**
 * Build one Anthropic-shaped error body.
 * @param {RelayError} error Failure to report.
 * @returns {Record<string, unknown>} body.
 */
export function anthropicErrorBody(error) {
  const type = error.status === 401 ? 'authentication_error'
    : error.status === 403 ? 'permission_error'
      : error.status === 404 ? 'not_found_error'
        : error.status === 413 ? 'request_too_large'
          : error.status === 429 ? 'rate_limit_error'
            : error.status >= 500 ? 'api_error'
              : 'invalid_request_error'
  return { type: 'error', error: { type, message: error.message } }
}

/**
 * Very rough token estimate for Anthropic's count_tokens endpoint.
 * @param {string} text Prompt text.
 * @returns {number} estimated input tokens.
 */
export function estimateTokens(text) {
  return Math.max(1, Math.ceil(text.length / 3.5))
}

/**
 * Anthropic `count_tokens`. The relay cannot measure a prompt before the run, so
 * this answer is a documented estimate rather than a tokenizer result.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {http.IncomingMessage} req Request.
 * @param {http.ServerResponse} res Response to write.
 */
export async function countTokens(ctx, options, req, res) {
  const body = await readJsonObject(req, options.maxBodyBytes)
  const images = await anthropicImages(lastAnthropicUser(body)?.content)
  const prompt = anthropicPrompt(body, images.length > 0)
  // Images are billed by area; without decoding them here, reserve a flat
  // allowance per image so the estimate stays conservative.
  sendJson(res, 200, { input_tokens: estimateTokens(prompt) + images.length * 800 })
}

/**
 * Handle one Anthropic Messages request, the Claude-compatible dialect.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {{workspaceId?: string, running: number, port?: number, modelsCache?: {at: number, ids: string[]}}} state Per-server state.
 * @param {http.IncomingMessage} req Request.
 * @param {http.ServerResponse} res Response to write.
 */
export async function anthropicMessages(ctx, options, state, req, res) {
  const startedAt = Date.now()
  const body = await readJsonObject(req, options.maxBodyBytes)
  const images = imagePromptParts(await anthropicImages(lastAnthropicUser(body)?.content))
  const prompt = anthropicPrompt(body, images.length > 0)
  const content = [{ type: 'text', text: prompt }, ...images]
  const streaming = body.stream === true
  const requestedModel = typeof body.model === 'string' && body.model.trim() !== '' ? body.model.trim() : undefined
  if (isPing(prompt, images.length)) {
    // A bare `ping` measures this relay, not a model: answer here so the probe
    // costs no conversation and stays fast.
    const latency = Date.now() - startedAt
    const model = requestedModel ?? deploymentModel(ctx, options)
    const payload = {
      id: `msg_${randomUUID().replaceAll('-', '')}`,
      model,
      text: 'pong',
      finishReason: 'stop',
      usage: { prompt_tokens: 0, completion_tokens: 1, total_tokens: 1 },
      latencyMs: latency,
      ping: true,
    }
    if (streaming) {
      writeAnthropicStream(res, payload)
      return
    }
    sendJson(res, 200, anthropicMessage(payload), {
      'x-dsh-latency-ms': String(latency),
      'x-dsh-ping': 'true',
    })
    return
  }
  const selection = await selectModel(ctx, options, state, requestedModel)
  const model = selection.model

  if (options.maxConcurrentRuns > 0 && state.running >= options.maxConcurrentRuns) {
    res.setHeader('retry-after', '2')
    throw new RelayError(429, `the relay already runs ${state.running} conversations; retry shortly`, 'rate_limited')
  }

  const controller = new AbortController()
  const onClose = () => {
    if (!controller.signal.aborted) {
      controller.abort(new RelayError(499, 'the client disconnected before the run finished', 'client_closed'))
    }
  }
  res.on('close', onClose)

  state.running += 1
  try {
    const result = await runConversation(
      ctx,
      options,
      state,
      content,
      controller.signal,
    )
    const payload = {
      id: `msg_${randomUUID().replaceAll('-', '')}`,
      model,
      text: result.text,
      finishReason: result.finishReason,
      usage: result.usage,
      sessionId: result.sessionId,
    }
    if (streaming) {
      writeAnthropicStream(res, payload)
      return
    }
    sendJson(res, 200, anthropicMessage(payload), { 'x-dsh-session-id': result.sessionId })
  } finally {
    state.running -= 1
    res.off('close', onClose)
  }
}
