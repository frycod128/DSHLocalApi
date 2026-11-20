/**
 * Model identity: the model this deployment actually runs for `GET /v1/models`.
 *
 * The client's `model` field is only echoed by the API; routing is always done
 * by the Harness Session.
 */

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
