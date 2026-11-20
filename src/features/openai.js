/**
 * OpenAI Chat Completions route: request reduction, reply production, and the
 * non-streaming/streaming answers.
 */

import { randomUUID } from 'node:crypto'
import { RelayError } from '../core/errors.js'
import { readJsonObject, sendJson, sse } from '../core/http.js'
import { selectModel } from '../core/models.js'
import { buildPrompt } from '../core/prompt.js'
import { runConversation } from '../core/session.js'

/**
 * Emulate OpenAI streaming for an already-finished answer: clients that enable
 * `stream` receive the same text as ordered deltas, so they need no
 * non-streaming fallback.
 * @param {http.ServerResponse} res Response to write.
 * @param {{id: string, created: number, model: string, text: string, finishReason: string, usage: unknown, sessionId: string, includeUsage: boolean}} payload Answer.
 */
export function writeStream(res, payload) {
  if (res.destroyed) return
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    'x-dsh-session-id': payload.sessionId,
  })
  res.flushHeaders?.()

  const frame = (delta, finish = null) => ({
    id: payload.id,
    object: 'chat.completion.chunk',
    created: payload.created,
    model: payload.model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })

  sse(res, frame({ role: 'assistant' }))
  const size = 400
  for (let index = 0; index < payload.text.length; index += size) {
    sse(res, frame({ content: payload.text.slice(index, index + size) }))
  }
  sse(res, frame({}, payload.finishReason))
  if (payload.includeUsage && payload.usage !== undefined) {
    sse(res, {
      id: payload.id,
      object: 'chat.completion.chunk',
      created: payload.created,
      model: payload.model,
      choices: [],
      usage: payload.usage,
    })
  }
  if (!res.writableEnded && !res.destroyed) res.write('data: [DONE]\n\n')
  res.end()
}

/**
 * Handle one pre-authorized Chat Completions request.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {{workspaceId?: string, running: number, port?: number, modelsCache?: {at: number, ids: string[]}}} state Per-server state.
 * @param {http.IncomingMessage} req Request.
 * @param {http.ServerResponse} res Response.
 */
export async function chatCompletions(ctx, options, state, req, res) {
  const startedAt = Date.now()
  const body = await readJsonObject(req, options.maxBodyBytes)

  const prompt = buildPrompt(body)
  const streaming = body.stream === true
  const includeUsage = streaming && body.stream_options?.include_usage === true
  const requestedModel = typeof body.model === 'string' && body.model.trim() !== '' ? body.model.trim() : undefined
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
      [{ type: 'text', text: prompt }],
      controller.signal,
    )
    const id = `chatcmpl-${randomUUID().replaceAll('-', '')}`
    const created = Math.floor(Date.now() / 1000)
    const usage = result.usage
    ctx.logger.info(
      `localapi: completed session ${result.sessionId} in ${Date.now() - startedAt} ms `
      + `(prompt ${prompt.length} chars, answer ${result.text.length} chars)`,
    )

    if (streaming) {
      writeStream(res, {
        id,
        created,
        model,
        text: result.text,
        finishReason: result.finishReason,
        usage,
        sessionId: result.sessionId,
        includeUsage,
      })
      return
    }

    sendJson(res, 200, {
      id,
      object: 'chat.completion',
      created,
      model,
      choices: [{
        index: 0,
        message: { role: 'assistant', content: result.text },
        finish_reason: result.finishReason,
      }],
      ...(usage === undefined ? {} : { usage }),
    }, { 'x-dsh-session-id': result.sessionId })
  } finally {
    state.running -= 1
    res.off('close', onClose)
  }
}
