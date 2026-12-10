/**
 * Harness conversation lifecycle: workspace resolution, one prompt per request,
 * waiting for the turn to settle, and quiet cancellation.
 */

import { randomUUID } from 'node:crypto'
import { resolve as resolvePath } from 'node:path'
import { RelayError } from './errors.js'
import { messageText, toOpenAiUsage } from './prompt.js'

/**
 * Cancel one live turn, ignoring an already-settled session.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {string} sessionId Session whose active turn should stop.
 */
export function cancelQuietly(ctx, sessionId) {
  try {
    ctx.sessionController.cancel({ sessionId })
  } catch {
    // The turn already settled, or the agent was never published.
  }
}

/**
 * Await one shared promise while still honoring this request's cancellation.
 * Used when an identical request is already running: a disconnect must not
 * cancel the run another client is waiting for, and vice versa.
 * @template T
 * @param {Promise<T>} promise Shared work.
 * @param {AbortSignal} [signal] This request's cancellation.
 * @returns {Promise<T>} the shared result or this request's abort reason.
 */
export function abortable(promise, signal) {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolveAbortable, rejectAbortable) => {
    const onAbort = () => rejectAbortable(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolveAbortable(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        rejectAbortable(error)
      },
    )
  })
}

/**
 * Resolve the workspace new conversations run in, preferring the same default
 * workspace initialization the Web UI performs on first use.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {{workspaceId?: string}} state Per-server cache.
 * @returns {Promise<import('@deepseek-ai/dsh-workspace').Workspace>} workspace entity.
 */
export async function resolveWorkspace(ctx, options, state) {
  if (options.workspacePath !== undefined) {
    const directory = resolvePath(options.workspacePath)
    const existing = await ctx.workspaceRegistry.resolveByPath(directory).catch(() => undefined)
    if (existing !== undefined) return existing
    try {
      return await ctx.workspaceRegistry.create(directory)
    } catch (error) {
      throw new RelayError(
        503,
        `workspacePath "${directory}" is not an existing directory the Harness owns: ${error instanceof Error ? error.message : String(error)}`,
        'workspace_unavailable',
      )
    }
  }

  if (state.workspaceId !== undefined) {
    const cached = ctx.workspaceRegistry.get(state.workspaceId)
    if (cached !== undefined) return cached
    state.workspaceId = undefined
  }

  const controller = ctx.get('workspaceController')
  if (controller !== undefined && typeof controller.initializeDefault === 'function') {
    try {
      const value = await controller.initializeDefault(AbortSignal.timeout(15_000))
      const id = value?.workspace?.workspaceId
      if (id !== undefined) {
        const workspace = ctx.workspaceRegistry.get(id)
        if (workspace !== undefined) {
          state.workspaceId = id
          return workspace
        }
      }
    } catch (error) {
      ctx.logger.warn(`localapi: default workspace initialization failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const fallback = ctx.get('workingDirectory')?.defaultDirectory
  if (typeof fallback === 'string' && fallback !== '') {
    const existing = await ctx.workspaceRegistry.resolveByPath(fallback).catch(() => undefined)
    if (existing !== undefined) {
      state.workspaceId = existing.id
      return existing
    }
  }

  const workspaces = ctx.workspaceRegistry.list()
  if (workspaces.length === 1) {
    state.workspaceId = workspaces[0].id
    return workspaces[0]
  }
  throw new RelayError(
    503,
    'no default workspace is available; set "workspacePath" in the plugin config to choose one',
    'workspace_unavailable',
  )
}

/**
 * Create one Session in the workspace, pin the requested permission knobs on
 * it, run the prompt, and wait for the turn to settle.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {{workspaceId?: string}} state Per-server cache.
 * @param {Record<string, unknown>[]} content Prompt content parts (text plus images).
 * @param {AbortSignal} signal Cancellation for a disconnected client.
 * @returns {Promise<{sessionId: string, text: string, finishReason: string, usage: unknown}>} run result.
 */
export async function runConversation(ctx, options, state, content, signal) {
  const workspace = await resolveWorkspace(ctx, options, state)
  const request = { workspaceId: workspace.id }
  if (options.agentPreset !== undefined) request.agentPreset = options.agentPreset
  const created = await ctx.sessionController.create(request)
  const sessionId = created.sessionId
  const session = ctx.sessions.get(sessionId)
  if (session === undefined) {
    throw new RelayError(500, `session "${sessionId}" was created but is not attached`, 'session_missing')
  }

  // Permission knobs are log-only Session events; the last one wins for every
  // enforcing capability, so these two appends pin this conversation to
  // "write inside the workspace, never ask for escalation".
  session.append('sandbox/mode', { mode: options.sandboxMode })
  session.append('approval/policy', { policy: options.approvalPolicy })

  signal.throwIfAborted()
  try {
    await ctx.sessionController.prompt({
      requestId: `localapi-${randomUUID()}`,
      sessionId,
      mode: 'queue',
      content,
    }, signal)
  } catch (error) {
    if (signal.aborted) throw signal.reason
    const message = error instanceof Error ? error.message : String(error)
    // The Host rejects images it cannot admit (media type, size, or a model
    // without image input); report that as a client error instead of a 500.
    if (/image|attachment|modalit/i.test(message)) {
      throw new RelayError(400, message, 'image_rejected')
    }
    throw error
  }

  let waited
  try {
    waited = await ctx.sessionController.wait({
      sessionId,
      afterSeq: -1,
      timeoutMs: options.requestTimeoutMs,
      maxMessages: 50,
    }, signal)
  } catch (error) {
    cancelQuietly(ctx, sessionId)
    if (signal.aborted) throw signal.reason
    if (error?.code === 'session/wait-timeout') {
      throw new RelayError(504, `the run did not finish within ${options.requestTimeoutMs} ms`, 'timeout')
    }
    throw error
  }

  if (waited.reason === 'timeout') {
    cancelQuietly(ctx, sessionId)
    throw new RelayError(504, `the run did not finish within ${options.requestTimeoutMs} ms`, 'timeout')
  }
  if (waited.reason === 'input-required') {
    cancelQuietly(ctx, sessionId)
    throw new RelayError(
      409,
      'the run asked for user input or approval, which this relay cannot answer; the conversation stays in the workspace for inspection',
      'input_required',
    )
  }

  const events = session.snapshotEvents(0)
  let turnEnd
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index].type === 'turn/end') {
      turnEnd = events[index]
      break
    }
  }
  const reasonKind = turnEnd?.data?.reason?.kind
  if (reasonKind === 'error' || reasonKind === 'blocked') {
    const failure = turnEnd.data.reason?.error?.message
    throw new RelayError(
      502,
      typeof failure === 'string' && failure !== '' ? failure : `the run ended with "${String(reasonKind)}"`,
      'run_failed',
    )
  }

  let record
  for (const candidate of waited.output.records) {
    if (candidate.type !== 'event' || candidate.event.type !== 'assistant/message') continue
    if (messageText(candidate.event.data.message) === '') continue
    record = candidate
    break
  }
  if (record === undefined) {
    throw new RelayError(502, 'the run finished without an assistant message', 'empty_response')
  }

  return {
    sessionId,
    text: messageText(record.event.data.message),
    usage: toOpenAiUsage(events),
    finishReason: reasonKind === 'max-tokens' ? 'length' : 'stop',
  }
}
