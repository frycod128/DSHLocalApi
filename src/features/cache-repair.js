/**
 * Reply-cache hit repairs: unarchive a hidden conversation, or rebuild one that
 * no longer exists so a cache hit still points at an inspectable conversation.
 */

import { randomUUID } from 'node:crypto'
import { IMAGE_ONLY_PROMPT } from '../core/prompt.js'
import { resolveWorkspace } from '../core/session.js'
import { forgetReply, rememberReply } from './cache.js'

/**
 * Read the Workspace registry's durable archive set defensively: a composition
 * without the registry, or a registry that is not ready, must never change how
 * a cache hit is answered.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @returns {Set<string> | undefined} archived Session ids, or undefined when unknown.
 */
export function readArchivedSessionIds(ctx) {
  try {
    const registry = ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry
    const ids = registry?.archivedSessionIds
    return Array.isArray(ids) ? new Set(ids) : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether one cached conversation can still be recognized in the conversation
 * list. A live Session is always recognized; a stored one stays recognized
 * while its header is readable. `unknown` means no persistence peer could
 * answer, which must not justify rebuilding a conversation.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {string} sessionId Cached Session id.
 * @returns {Promise<'visible' | 'missing' | 'unknown'>} list presence.
 */
export async function cachedConversationPresence(ctx, sessionId) {
  try {
    if (ctx.sessions.get(sessionId) !== undefined) return 'visible'
  } catch {
    return 'unknown'
  }
  let persistence
  try {
    persistence = ctx.get?.('sessionPersistence')
  } catch {
    persistence = undefined
  }
  if (persistence === undefined || typeof persistence.stat !== 'function') return 'unknown'
  try {
    const snapshot = await persistence.stat(sessionId)
    return snapshot === undefined ? 'missing' : 'visible'
  } catch {
    return 'unknown'
  }
}

/**
 * Resolve the provider/model pair a rebuilt assistant message records.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {{model?: string}} entry Cached reply entry.
 * @returns {{provider: string, model: string}} message source.
 */
export function restoredMessageSource(ctx, entry) {
  let selection
  try {
    selection = ctx.get?.('agentDefaultModel')?.currentSelection?.()
  } catch {
    selection = undefined
  }
  const provider = typeof selection?.provider === 'string' && selection.provider !== ''
    ? selection.provider
    : 'localapi'
  const fallback = typeof selection?.model === 'string' && selection.model !== ''
    ? selection.model
    : 'deepseek-harness'
  const model = typeof entry.model === 'string' && entry.model !== '' ? entry.model : fallback
  return { provider, model }
}

/**
 * Convert a cached OpenAI-shaped usage report into the Session's token usage.
 * @param {unknown} usage Cached usage.
 * @returns {{inputTokens: number, outputTokens: number, totalTokens: number} | undefined} usage.
 */
export function restoredTokenUsage(usage) {
  if (usage === null || typeof usage !== 'object') return undefined
  const inputTokens = Number(usage.prompt_tokens) || 0
  const outputTokens = Number(usage.completion_tokens) || 0
  if (inputTokens === 0 && outputTokens === 0) return undefined
  return {
    inputTokens,
    outputTokens,
    totalTokens: Number(usage.total_tokens) || inputTokens + outputTokens,
  }
}

/**
 * Append one completed turn to a rebuilt Session: the cached prompt as the user
 * message and the cached answer as the assistant message. The permission knobs
 * match a relayed conversation, so continuing it later behaves the same way.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {{append: Function}} session Live Session to fill.
 * @param {{text: string, usage?: unknown, model?: string, prompt?: string}} entry Cached reply.
 * @param {string} prompt Prompt that produced the cached answer.
 */
export function appendRestoredTurn(ctx, options, session, entry, prompt) {
  const text = typeof prompt === 'string' && prompt !== ''
    ? prompt
    : (typeof entry.prompt === 'string' ? entry.prompt : '')
  const source = restoredMessageSource(ctx, entry)
  const usage = restoredTokenUsage(entry.usage)
  session.append('sandbox/mode', { mode: options.sandboxMode })
  session.append('approval/policy', { policy: options.approvalPolicy })
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('user/message', {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: text === '' ? IMAGE_ONLY_PROMPT : text }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: {
      id: randomUUID(),
      role: 'assistant',
      content: [{ type: 'text', text: entry.text }],
      source: { kind: 'model', provider: source.provider, model: source.model },
    },
    stream: [],
    ...(usage === undefined ? {} : { usage }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
}

/**
 * Rebuild one conversation whose Session disappeared: create a fresh Session in
 * the relay's workspace, then record the cached prompt and answer as one
 * completed turn.
 *
 * The rebuilt conversation deliberately gets a new identity. A deleted Session
 * may still exist in a recycle bin or trash directory, and reusing its id would
 * collide when that copy is restored later.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {{workspaceId?: string}} state Per-server cache.
 * @param {{sessionId?: string, text: string, usage?: unknown, model?: string, prompt?: string}} entry Cached reply.
 * @param {string} prompt Prompt that produced the cached answer.
 * @returns {Promise<string>} the rebuilt Session id.
 */
export async function restoreCachedConversation(ctx, options, state, entry, prompt) {
  const workspace = await resolveWorkspace(ctx, options, state)
  const request = { workspaceId: workspace.id }
  if (options.agentPreset !== undefined) request.agentPreset = options.agentPreset
  const created = await ctx.sessionController.create(request)
  const sessionId = created.sessionId
  const session = ctx.sessions.get(sessionId)
  if (session === undefined) {
    throw new Error(`the rebuilt session "${sessionId}" is not attached`)
  }
  appendRestoredTurn(ctx, options, session, entry, prompt)
  // The turn is written through the normal log path; flushing makes the rebuilt
  // conversation durable before the cached answer is replayed.
  await Promise.resolve(ctx.sessions.flush?.(session)).catch(() => undefined)
  return sessionId
}

/**
 * Apply the reply-cache hit repairs to one stored entry.
 *
 * The archive option lifts a hidden conversation back onto the list. The
 * restore option rebuilds a conversation that no longer exists; whether the
 * rebuilt one lands active or archived is decided by the archive option, as the
 * two are parent and sub-option.
 *
 * Its own sub-option, the clear option, is the opposite choice for that same
 * missing conversation and only applies while the parent is off: the stale
 * entry is dropped and the caller answers the request as a cache miss.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {{workspaceId?: string, replyCache?: Map<string, object>, cacheQueue?: Promise<void>, cacheRepairs?: Map<string, Promise<boolean>>}} state Per-server state.
 * @param {{key?: string, sessionId?: string, text: string, usage?: unknown, model?: string, prompt?: string}} entry Cached reply, updated when rebuilt.
 * @param {string} prompt Prompt that produced the cached answer.
 * @param {Record<string, unknown>} log Request-log record, annotated with what was repaired.
 * @returns {Promise<boolean>} whether the entry was dropped, which makes the caller answer as a cache miss.
 */
export async function repairCachedConversationNow(ctx, options, state, entry, prompt, log) {
  const sessionId = typeof entry.sessionId === 'string' ? entry.sessionId : ''
  if (sessionId === '') return false
  const repairs = []
  const archived = readArchivedSessionIds(ctx)?.has(sessionId) === true

  if (archived && options.cacheUnarchiveOnHit) {
    try {
      await ctx.workspaceRegistry.unarchiveSession(sessionId)
      repairs.push('unarchived')
    } catch (error) {
      ctx.logger.warn(
        `localapi: could not unarchive the cached conversation "${sessionId}": `
        + `${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  // The two missing-conversation choices are parent and sub-option: while the
  // restore option rebuilds the conversation the entry must stay, so only its
  // closed state lets the clear option drop the stale entry instead.
  const restore = options.cacheRestoreMissingOnHit === true
  const clear = options.cacheClearMissingOnHit === true && !restore
  let dropped = false
  if ((restore || clear) && (await cachedConversationPresence(ctx, sessionId)) === 'missing') {
    if (restore) {
      let rebuilt
      try {
        rebuilt = await restoreCachedConversation(ctx, options, state, entry, prompt)
      } catch (error) {
        ctx.logger.warn(
          `localapi: could not rebuild the missing cached conversation "${sessionId}": `
          + `${error instanceof Error ? error.message : String(error)}`,
        )
      }
      if (typeof rebuilt === 'string' && rebuilt !== '') {
        entry.sessionId = rebuilt
        repairs.push('restored')
        if (!options.cacheUnarchiveOnHit) {
          try {
            await ctx.workspaceRegistry.archiveSession(rebuilt)
            repairs.push('archived')
          } catch (error) {
            ctx.logger.warn(
              `localapi: could not archive the rebuilt conversation "${rebuilt}": `
              + `${error instanceof Error ? error.message : String(error)}`,
            )
          }
        }
        // Persist the repaired id so later hits address the rebuilt conversation.
        rememberReply(ctx, options, state, entry)
      }
    } else if (forgetReply(ctx, options, state, typeof entry.key === 'string' ? entry.key : '')) {
      dropped = true
      repairs.push('cleared')
    }
  }

  if (repairs.length > 0) {
    log.cacheRepair = repairs.join('+')
    if (dropped) {
      ctx.logger.info(
        `localapi: cache hit dropped the entry of the missing conversation "${sessionId}" (${log.cacheRepair})`,
      )
    } else {
      ctx.logger.info(`localapi: cache hit repaired conversation "${entry.sessionId}" (${log.cacheRepair})`)
    }
  }
  return dropped
}

/**
 * Run the hit repairs once per cached conversation, so overlapping identical
 * requests cannot rebuild the same conversation twice. A repair failure is a
 * warning: the cached answer is still replayed.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {{workspaceId?: string, replyCache?: Map<string, object>, cacheQueue?: Promise<void>, cacheRepairs?: Map<string, Promise<boolean>>}} state Per-server state.
 * @param {{key?: string, sessionId?: string}} entry Cached reply.
 * @param {string} prompt Prompt that produced the cached answer.
 * @param {Record<string, unknown>} log Request-log record.
 * @returns {Promise<boolean>} whether the entry was dropped, which makes the caller answer as a cache miss.
 */
export function repairCachedConversation(ctx, options, state, entry, prompt, log) {
  if (options.replyCache !== true) return Promise.resolve(false)
  const clearing = options.cacheClearMissingOnHit === true && options.cacheRestoreMissingOnHit !== true
  if (!options.cacheUnarchiveOnHit && !options.cacheRestoreMissingOnHit && !clearing) return Promise.resolve(false)
  const sessionId = typeof entry.sessionId === 'string' ? entry.sessionId : ''
  if (sessionId === '') return Promise.resolve(false)
  const repairs = state.cacheRepairs instanceof Map ? state.cacheRepairs : (state.cacheRepairs = new Map())
  const inflight = repairs.get(sessionId)
  if (inflight !== undefined) return inflight
  const task = repairCachedConversationNow(ctx, options, state, entry, prompt, log)
    .catch((error) => {
      ctx.logger.warn(
        `localapi: could not repair the cached conversation "${sessionId}": `
        + `${error instanceof Error ? error.message : String(error)}`,
      )
      return false
    })
    .finally(() => { repairs.delete(sessionId) })
  repairs.set(sessionId, task)
  return task
}
