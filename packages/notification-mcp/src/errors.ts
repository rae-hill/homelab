import { Data, Effect } from "effect"

/**
 * Typed notification failures. Every error carries a human-readable `message`; the MCP
 * layer maps them 1:1 onto the single declared tool-failure shape (`notify_failure`) so
 * the calling agent can distinguish "credentials are wrong" (do not retry) from
 * "Pushover is unreachable" (retry later / fall back to the ask card).
 */

/** Pushover credentials missing or rejected (HTTP 400/401 class, or bad env). */
export class NotificationAuthError extends Data.TaggedError("notification-mcp/NotificationAuthError")<{
  readonly message: string
}> {}

/** Pushover could not be reached (network, DNS, TLS, timeout) — retryable. */
export class NotificationTransportError extends Data.TaggedError("notification-mcp/NotificationTransportError")<{
  readonly message: string
}> {}

/** Pushover answered, but with an unexpected status or an API-level rejection. */
export class NotificationApiError extends Data.TaggedError("notification-mcp/NotificationApiError")<{
  readonly status: number
  readonly message: string
}> {}

export type NotificationError = NotificationAuthError | NotificationTransportError | NotificationApiError

/**
 * Map any thrown value onto the typed error family. Used at the single boundary where
 * foreign errors (Effect HttpClientError, decode errors) enter this library; nothing
 * below this line throws.
 */
export const toNotificationError = (error: unknown): NotificationError => {
  if (
    error instanceof NotificationAuthError ||
    error instanceof NotificationTransportError ||
    error instanceof NotificationApiError
  ) {
    return error
  }
  const message = error instanceof Error ? error.message : String(error)
  return new NotificationTransportError({ message })
}

/** Run an Effect and surface its failure as a typed error (never a defect/throw). */
export const catchNotificationError = <A, R>(
  effect: Effect.Effect<A, unknown, R>,
): Effect.Effect<A, NotificationError, R> => Effect.mapError(effect, toNotificationError)
