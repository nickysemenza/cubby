/** Refusal thrown by Browser Companion handlers and mapped to HTTP status codes. */
export class ClipRefusal extends Error {
  constructor(
    readonly code:
      | "invalid_payload"
      | "domain_denied"
      | "grant_revoked"
      | "binding_invalid"
      | "account_conflict"
      | "not_found"
      | "conflict",
    message: string,
  ) {
    super(message);
  }
}
