/**
 * Model identity: the model this deployment actually runs, the advertised
 * catalog, and per-request model selection.
 */

import { RelayError } from './errors.js'
import { sendJson } from './http.js'

/**
 * Resolve the model id this deployment actually runs, for `GET /v1/models`.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @returns {string} model id.
 */
export function deploymentModel(ctx, options) {
  if (options.modelName !== undefined) return options.modelName
  try {
    const selection = ctx.get('agentDefaultModel')?.currentSelection()
    if (selection !== undefined && typeof selection.model === 'string' && selection.model !== '') return selection.model
  } catch {
    // An unconfigured model is reported by the run itself.
  }
  return 'deepseek-harness'
}

/**
 * List every model id this deployment advertises across its provider routes.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @returns {Promise<string[]>} model ids in adapter order.
 */
export async function knownModelIds(ctx) {
  const llm = ctx.get('llm')
  if (llm === undefined || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') return []
  let providers
  try {
    providers = llm.listProviders() ?? []
  } catch {
    return []
  }
  const ids = []
  for (const provider of providers) {
    const providerId = typeof provider === 'string' ? provider : provider?.id
    if (typeof providerId !== 'string' || providerId === '') continue
    let models
    try {
      models = await llm.listModels(providerId)
    } catch {
      // A provider that cannot answer a catalog read simply contributes nothing.
      continue
    }
    for (const model of models ?? []) {
      const modelId = typeof model === 'string' ? model : model?.id
      if (typeof modelId === 'string' && modelId !== '' && !ids.includes(modelId)) ids.push(modelId)
    }
  }
  return ids
}

/**
 * Cached catalog read; a model list changes rarely and `listModels` may call an
 * endpoint.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {{modelsCache?: {at: number, ids: string[]}}} state Per-server cache.
 * @returns {Promise<string[]>} model ids.
 */
export async function catalogModels(ctx, state) {
  const now = Date.now()
  if (state.modelsCache !== undefined && now - state.modelsCache.at < 30_000) return state.modelsCache.ids
  const ids = await knownModelIds(ctx)
  state.modelsCache = { at: now, ids }
  return ids
}

/**
 * Decide which model id one request names.
 *
 * `any` echoes whatever non-empty string the client sent (the Harness still runs
 * its own default model); `exact` requires a model this deployment advertises.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {{modelsCache?: {at: number, ids: string[]}}} state Per-server cache.
 * @param {unknown} requested Model from the request body.
 * @returns {Promise<{model: string, requested?: string, known: string[]}>} selection.
 */
export async function selectModel(ctx, options, state, requested) {
  const name = typeof requested === 'string' ? requested.trim() : ''
  if (options.modelMode === 'any') {
    return {
      model: name === '' ? deploymentModel(ctx, options) : name,
      ...(name === '' ? {} : { requested: name }),
      known: [],
    }
  }
  const known = await catalogModels(ctx, state)
  if (name === '') {
    throw new RelayError(
      400,
      `"model" is required in exact model mode; available: ${known.join(', ') || '(none advertised)'}`,
      'invalid_request',
    )
  }
  const match = known.find((id) => id.toLowerCase() === name.toLowerCase())
  if (match === undefined) {
    throw new RelayError(
      400,
      `model "${name}" is not offered by this deployment; available: ${known.join(', ') || '(none advertised)'}`,
      'invalid_request',
    )
  }
  return { model: match, requested: name, known }
}

/**
 * Answer a model listing in the dialect the request used. The catalog is
 * listed when the Host advertises one; otherwise this deployment's single
 * model stands in for it.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {{modelsCache?: {at: number, ids: string[]}}} state Per-server cache.
 * @param {http.ServerResponse} res Response to write.
 * @param {string} dialect `openai` or `anthropic`.
 */
export async function listModels(ctx, options, state, res, dialect) {
  const known = await catalogModels(ctx, state)
  const ids = known.length > 0 ? known : [deploymentModel(ctx, options)]
  if (dialect === 'anthropic') {
    sendJson(res, 200, {
      data: ids.map((id) => ({ type: 'model', id, display_name: id, created_at: '1970-01-01T00:00:00Z' })),
      has_more: false,
      first_id: ids[0] ?? null,
      last_id: ids[ids.length - 1] ?? null,
    })
    return
  }
  const created = Math.floor(Date.now() / 1000)
  sendJson(res, 200, {
    object: 'list',
    data: ids.map((id) => ({ id, object: 'model', created, owned_by: 'deepseek-harness' })),
  })
}
