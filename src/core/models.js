/**
 * Model identity: the model this deployment actually runs for `GET /v1/models`.
 *
 * The client's `model` field is only echoed by the API; routing is always done
 * by the Harness Session.
 */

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
 * Answer a model listing in the dialect the request used. This deployment runs
 * exactly one model, so both shapes carry one entry.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 * @param {typeof DEFAULTS} options Resolved plugin config.
 * @param {http.ServerResponse} res Response to write.
 * @param {string} dialect `openai` or `anthropic`.
 */
export function listModels(ctx, options, res, dialect) {
  const id = deploymentModel(ctx, options)
  if (dialect === 'anthropic') {
    sendJson(res, 200, {
      data: [{ type: 'model', id, display_name: id, created_at: '1970-01-01T00:00:00Z' }],
      has_more: false,
      first_id: id,
      last_id: id,
    })
    return
  }
  sendJson(res, 200, {
    object: 'list',
    data: [{ id, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'deepseek-harness' }],
  })
}
