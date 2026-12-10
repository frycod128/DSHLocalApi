/**
 * OpenAI Chat Completions route: request reduction, the ping fast path, reply
 * production, and the non-streaming/streaming answers.
 */

import { randomUUID } from 'node:crypto'
import { RelayError } from '../core/errors.js'
import { readJsonObject, sendJson, sse } from '../core/http.js'
import { deploymentModel, selectModel } from '../core/models.js'
import { buildPrompt, lastOpenAiUser } from '../core/prompt.js'
import { answerOnce } from '../runner.js'
import { imagePromptParts, openAiImages } from './images.js'
import { isPing } from './ping.js'

/**
 * Emulate OpenAI streaming for an already-finished answer: clients that enable
 * `stream` receive the same text as ordered deltas, so they need no
 * non-streaming fallback.
 * @param {http.ServerResponse} res Response to write.
 * @param {{id: string, created: number, model: string, text: string, finishReason: string, usage: unknown, sessionId?: string, includeUsage: boolean, latencyMs?: number, ping?: boolean, cache?: string}} payload Answer.
 */
export function writeStream(res, payload) {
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
  if (typeof payload.cache === 'string' && payload.cache !== '') headers['x-dsh-cache'] = payload.cache
  res.writeHead(200, headers)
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
 * @param {Record<string, unknown>} log Request log record this handler annotates.
 */
export async function chatCompletions(ctx, options, state, req, res, log) {
  const startedAt = Date.now()
  const body = await readJsonObject(req, options.maxBodyBytes)

  const images = imagePromptParts(await openAiImages(lastOpenAiUser(body.messages)?.content))
  const prompt = buildPrompt(body, images.length > 0)
  const streaming = body.stream === true
  const includeUsage = streaming && body.stream_options?.include_usage === true
  const requestedModel = typeof body.model === 'string' && body.model.trim() !== '' ? body.model.trim() : undefined
  if (isPing(prompt, images.length)) {
    // A bare `ping` measures this relay, not a model: answer here so the probe
    // costs no conversation and stays fast.
    const latency = Date.now() - startedAt
    const model = requestedModel ?? deploymentModel(ctx, options)
    const id = `chatcmpl-${randomUUID().replaceAll('-', '')}`
    const created = Math.floor(Date.now() / 1000)
    const usage = { prompt_tokens: 0, completion_tokens: 1, total_tokens: 1 }
    if (streaming) {
      writeStream(res, {
        id,
        created,
        model,
        text: 'pong',
        finishReason: 'stop',
        usage,
        includeUsage,
        latencyMs: latency,
        ping: true,
      })
      return
    }
    sendJson(res, 200, {
      id,
      object: 'chat.completion',
      created,
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
      usage,
    }, { 'x-dsh-latency-ms': String(latency), 'x-dsh-ping': 'true' })
    return
  }
  const selection = await selectModel(ctx, options, state, requestedModel)
  const model = selection.model

  const controller = new AbortController()
  const onClose = () => {
    if (!controller.signal.aborted) {
      controller.abort(new RelayError(499, 'the client disconnected before the run finished', 'client_closed'))
    }
  }
  res.on('close', onClose)

  try {
    const answer = await answerOnce(ctx, options, state, log, res, prompt, images, controller.signal, 'openai')
    const reply = answer.reply
    const id = `chatcmpl-${randomUUID().replaceAll('-', '')}`
    const created = Math.floor(Date.now() / 1000)
    const usage = reply.usage
    if (answer.cache === 'miss') {
      ctx.logger.info(
        `localapi: completed session ${reply.sessionId} in ${Date.now() - startedAt} ms `
        + `(prompt ${prompt.length} chars, answer ${reply.text.length} chars)`,
      )
    } else {
      ctx.logger.info(`localapi: replayed a cached answer (${answer.cache}) in ${Date.now() - startedAt} ms`)
    }

    if (streaming) {
      writeStream(res, {
        id,
        created,
        model,
        text: reply.text,
        finishReason: reply.finishReason,
        usage,
        sessionId: reply.sessionId,
        includeUsage,
        cache: answer.cache === 'miss' ? undefined : answer.cache,
      })
      return
    }

    const cacheHeaders = answer.cache === 'miss' ? {} : { 'x-dsh-cache': answer.cache }
    const sessionHeaders = typeof reply.sessionId === 'string' && reply.sessionId !== ''
      ? { 'x-dsh-session-id': reply.sessionId } : {}
    sendJson(res, 200, {
      id,
      object: 'chat.completion',
      created,
      model,
      choices: [{
        index: 0,
        message: { role: 'assistant', content: reply.text },
        finish_reason: reply.finishReason,
      }],
      ...(usage === undefined ? {} : { usage }),
    }, { ...sessionHeaders, ...cacheHeaders })
  } finally {
    res.off('close', onClose)
  }
}
