/**
 * The structured failure every relay route maps onto one HTTP status, plus the
 * OpenAI-shaped error body.
 */

/** A failure that maps onto one HTTP status plus an OpenAI-shaped error body. */
export class RelayError extends Error {
  /**
   * @param {number} status HTTP status code.
   * @param {string} message Human-readable cause.
   * @param {string} code Stable machine-readable code.
   */
  constructor(status, message, code) {
    super(message)
    this.name = 'RelayError'
    this.status = status
    this.code = code
  }
}

/**
 * Build an OpenAI-compatible error body.
 * @param {RelayError} error Failure to report.
 * @returns {{error: {message: string, type: string, code: string}}} body.
 */
export function errorBody(error) {
  const type = error.status >= 500 ? 'server_error'
    : error.status === 401 ? 'authentication_error'
      : error.status === 429 ? 'rate_limit_error'
        : 'invalid_request_error'
  return { error: { message: error.message, type, code: error.code } }
}
