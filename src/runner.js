/**
 * The shared model-run path behind both API dialects: one cached or live reply
 * per prompt, with identical overlapping requests sharing one conversation.
 */

import { deploymentModel } from './core/models.js'
import { clipText } from './core/prompt.js'
import { RelayError } from './core/errors.js'
import { abortable, runConversation } from './core/session.js'
import { rememberReply, replyCacheKey } from './features/cache.js'
import { repairCachedConversation } from './features/cache-repair.js'

/**
 * Produce one reply for a prompt, replaying an identical stored reply when the
 * cache is enabled. Identical requests that overlap in time share one run, so a
 * burst of the same input costs one conversation.
 *
 * The key covers exactly what reaches the model: the composed prompt text and
 * the ordered image bytes. Cache hits create no conversation, consume no
 * concurrency slot, and report the conversation that first produced the answer.
 * A hit whose conversation disappeared is repaired by the cache sub-options; if
 * the clear sub-option drops that entry, this request runs as a cache miss.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {{workspaceId?: string, running: number, replyCache?: Map<string, object>, cacheQueue?: Promise<void>, pending?: Map<string, Promise<object>>, cacheRepairs?: Map<string, Promise<boolean>>}} state Per-server state.
 * @param {Record<string, unknown>} log Request-log record, annotated with the cache outcome.
 * @param {http.ServerResponse} res Response, used only for the 429 hint.
 * @param {string} prompt Prompt text.
 * @param {Record<string, unknown>[]} images Prompt image parts.
 * @param {AbortSignal} signal Cancellation for this request.
 * @param {string} dialect `openai` or `anthropic`.
 * @returns {Promise<{reply: {text: string, finishReason: string, usage?: unknown, sessionId?: string}, cache: 'hit' | 'shared' | 'miss'}>} answer.
 */
export async function answerOnce(ctx, options, state, log, res, prompt, images, signal, dialect) {
  // Hashing image bytes is only worth it when the result can be reused.
  const caching = options.replyCache === true
  const key = caching ? replyCacheKey(prompt, images) : undefined
  const entries = state.replyCache

  if (caching) {
    log.cacheKey = key.slice(0, 16)
    const stored = entries?.get(key)
    if (stored !== undefined) {
      // Refresh recency for pruning without rewriting the file on every hit.
      entries.delete(key)
      entries.set(key, stored)
      log.cache = 'hit'
      // A stored answer can outlive its conversation: the conversation may be
      // archived, deleted, or otherwise absent from the list. The cache
      // sub-options decide which of those states a hit repairs first.
      if (!(await repairCachedConversation(ctx, options, state, stored, prompt, log))) {
        return { reply: stored, cache: 'hit' }
      }
      // The clear sub-option dropped a stale entry: this request is answered as
      // if it had never been cached, and its fresh answer is remembered below.
      delete log.cache
    }
    const inflight = state.pending?.get(key)
    if (inflight !== undefined) {
      // Mark the hit only after the shared run succeeded; a failure is logged
      // as a failed request, not as a cache hit.
      const reply = await abortable(inflight, signal)
      log.cache = 'shared'
      return { reply, cache: 'shared' }
    }
  }

  if (options.maxConcurrentRuns > 0 && state.running >= options.maxConcurrentRuns) {
    res.setHeader('retry-after', '2')
    throw new RelayError(429, `the relay already runs ${state.running} conversations; retry shortly`, 'rate_limited')
  }

  const content = [{ type: 'text', text: prompt }, ...images]
  const task = (async () => {
    state.running += 1
    try {
      const result = await runConversation(ctx, options, state, content, signal)
      const reply = {
        key,
        time: new Date().toISOString(),
        text: result.text,
        finishReason: result.finishReason,
        usage: result.usage,
        sessionId: result.sessionId,
        model: deploymentModel(ctx, options),
        dialect,
        prompt: clipText(prompt, 2000),
        promptChars: prompt.length,
      }
      // A truncated turn would replay the truncation forever, so only a
      // normally finished answer becomes reusable.
      if (caching) {
        if (reply.finishReason === 'stop') rememberReply(ctx, options, state, reply)
        else log.cache = 'skipped'
      }
      return reply
    } finally {
      state.running -= 1
    }
  })()
  if (caching) state.pending.set(key, task)
  try {
    return { reply: await task, cache: 'miss' }
  } finally {
    if (caching) state.pending.delete(key)
  }
}
