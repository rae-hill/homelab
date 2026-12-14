import { Effect, Layer, Option, Schedule } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { Env, type EnvDef, resolveCredential } from "../env.js"
import {
  NotificationApiError,
  NotificationAuthError,
  type NotificationError,
  NotificationTransportError,
  toNotificationError,
} from "../errors.js"
import { composeMessage, planFor } from "../pushover-policy.js"
import type { NotifyInput, NotifyReceipt } from "../services/notification.js"
import { NotificationService } from "../services/notification.js"

const describeCause = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

/** Extra attempts after the first, 2s apart doubling — Pushover outages are usually brief. */
const NETWORK_RETRY_ATTEMPTS = 2
const NETWORK_RETRY_DELAY = "2 seconds"

interface ResolvedDeps {
  readonly env: EnvDef
  readonly http: HttpClient.HttpClient
  readonly credentials: { readonly userKey: string; readonly token: string }
}

/**
 * Pushover interpreter for NotificationService.
 *
 * Layering (mirrors proton-mail-mcp): this file is the implementation; `Env` supplies
 * credentials as Option (value or file path); the HttpClient is the platform's
 * (FetchHttpClient on Node — provided in main.ts, injected in tests).
 *
 * Failure policy:
 *  - network/transport errors retry briefly then fail `NotificationTransportError` —
 *    the agent may retry later or fall back to the ask card;
 *  - 401/403 (and Pushover's `token`-invalid 400 shape) fail `NotificationAuthError` —
 *    retrying is pointless, the credential is wrong;
 *  - any other API-level rejection fails `NotificationApiError` with Pushover's own
 *    human-readable reason.
 *
 * Success is decided by Pushover's JSON `status` field, never by HTTP 200 alone.
 */
export const NotificationServiceLive = Layer.effect(
  NotificationService,
  Effect.gen(function*() {
    const env = yield* Env
    const http = yield* HttpClient.HttpClient
    const credentials = {
      userKey: yield* resolveCredential("Pushover user key", env.userKey, env.userKeyFile),
      token: yield* resolveCredential("Pushover API token", env.token, env.tokenFile),
    }
    return makeImpl({ env, http, credentials })
  }),
)

const makeImpl = ({ credentials, env, http }: ResolvedDeps) => ({
  send: (input: NotifyInput): Effect.Effect<NotifyReceipt, NotificationError> =>
    sendNotification({ env, http, credentials }, input),
})

const sendNotification = (
  { credentials, env, http }: ResolvedDeps,
  input: NotifyInput,
): Effect.Effect<NotifyReceipt, NotificationError> => {
  const plan = planFor(input.severity)
  const device = input.device === undefined ? env.defaultDevice : Option.some(input.device)

  const body: Record<string, string> = {
    token: credentials.token,
    user: credentials.userKey,
    title: input.title,
    message: composeMessage(input.message, input.tags),
    priority: String(plan.priority),
  }
  if (plan.sound !== "none") body.sound = plan.sound
  if (plan.retry !== undefined) body.retry = String(plan.retry)
  if (plan.expire !== undefined) body.expire = String(plan.expire)
  if (Option.isSome(device) && device.value.length > 0) body.device = device.value

  const exchange = HttpClientRequest.post(env.apiUrl).pipe(
    HttpClientRequest.bodyUrlParams(body),
    http.execute,
    Effect.mapError(
      (error): NotificationError =>
        new NotificationTransportError({ message: `Pushover request failed: ${describeCause(error)}` }),
    ),
    Effect.retry({
      schedule: Schedule.exponential(NETWORK_RETRY_DELAY),
      times: NETWORK_RETRY_ATTEMPTS,
      while: (error) => error._tag === "notification-mcp/NotificationTransportError",
    }),
    Effect.flatMap((response) =>
      Effect.flatMap(response.text, (text) => interpretResponse(response.status, input.severity, text))
    ),
  )

  // Single boundary: nothing foreign escapes as a defect or throw.
  return Effect.catch(exchange, (error) => Effect.fail(toNotificationError(error)))
}

interface PushoverResponse {
  readonly status?: unknown
  readonly request?: unknown
  readonly errors?: unknown
}

/**
 * Interpret Pushover's JSON answer. The API replies 200 with `status: 1` on success and
 * 400 with `status: 0` + `errors: string[]` for rejections (bad token, invalid priority,
 * unacknowledged emergency params, …); anything else is an HTTP-level surprise.
 */
const interpretResponse = (
  httpStatus: number,
  severity: NotifyInput["severity"],
  text: string,
): Effect.Effect<NotifyReceipt, NotificationError> =>
  Effect.gen(function*() {
    const decoded = yield* Effect.try({
      try: () => JSON.parse(text) as PushoverResponse,
      catch: () =>
        new NotificationApiError({
          status: httpStatus,
          message: `Pushover returned a non-JSON body (HTTP ${httpStatus}): ${text.slice(0, 200)}`,
        }),
    })

    const errors = Array.isArray(decoded.errors) ? decoded.errors.map(String) : []
    const detail = errors.length > 0 ? errors.join("; ") : `HTTP ${httpStatus}`

    if (httpStatus === 401 || httpStatus === 403) {
      return yield* Effect.fail(new NotificationAuthError({ message: `Pushover rejected credentials: ${detail}` }))
    }
    // Pushover reports a bad application token as HTTP 400 with e.g.
    // "application token is invalid" — a credential problem, not a retryable one.
    if (httpStatus === 400 && errors.some((line) => /token|user key/i.test(line))) {
      return yield* Effect.fail(new NotificationAuthError({ message: `Pushover rejected credentials: ${detail}` }))
    }
    if (httpStatus !== 200 || decoded.status !== 1) {
      return yield* Effect.fail(
        new NotificationApiError({
          status: httpStatus,
          message: `Pushover rejected the notification: ${detail}`,
        }),
      )
    }

    return {
      severity,
      requestId: typeof decoded.request === "string" ? decoded.request : "",
      status: 1,
    }
  })

/**
 * Convenience layer for tests/hosts that already hold an env + HttpClient: provides the
 * Pushover interpreter without reading the process environment.
 */
export const notificationServiceLayer = (env: EnvDef, http: HttpClient.HttpClient) =>
  NotificationServiceLive.pipe(
    Layer.provide(Layer.succeed(Env, env)),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
  )
