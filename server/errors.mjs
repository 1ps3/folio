/**
 * An error whose message is safe and useful to show to the person using Folio.
 * Anything else that reaches the API error handler is logged and reported as a
 * generic 500.
 */
export class UserError extends Error {
  /** `details` are sent beside the message, for a page that can do more than show it. */
  constructor(message, statusCode = 400, details = undefined) {
    super(message);
    this.details = details;
    this.name = 'UserError';
    this.statusCode = statusCode;
  }
}

export function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}
