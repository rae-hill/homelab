import { Effect, Layer, Schedule } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { Env, type EnvDef, resolveCredential } from "../env.js"
import { PlankaApiError, PlankaAuthError, type PlankaError, PlankaTransportError, toPlankaError } from "../errors.js"
import type { PlankaRequest, PlankaServiceDef } from "../services/planka.js"
import { PlankaService } from "../services/planka.js"

const describeCause = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

const NETWORK_RETRY_ATTEMPTS = 2
const NETWORK_RETRY_DELAY = "1 second"

interface ResolvedDeps {
  readonly env: EnvDef
  readonly http: HttpClient.HttpClient
  readonly apiKey: string
}

/**
 * Planka HTTP interpreter. All requests authenticate with `X-Api-Key` (Planka >= 2.0.0);
 * the key is read once at startup from PLANKA_API_KEY_FILE (preferred) or PLANKA_API_KEY.
 *
 * Error mapping:
 *  - 401/403 -> PlankaAuthError (wrong/revoked key or lack of permission; do not retry)
 *  - other non-2xx -> PlankaApiError with Planka's message when present
 *  - transport/parse failures -> PlankaTransportError (GET retries briefly)
 */
export const PlankaServiceLive = Layer.effect(
  PlankaService,
  Effect.gen(function*() {
    const env = yield* Env
    const http = yield* HttpClient.HttpClient
    const apiKey = yield* resolveCredential("Planka API key", env.apiKey, env.apiKeyFile)
    return makeImpl({ env, http, apiKey })
  }),
)

const makeImpl = ({ apiKey, env, http }: ResolvedDeps): PlankaServiceDef => ({
  request: (request: PlankaRequest) => executeRequest({ apiKey, env, http }, request),
  // Planka keys are `<8-char prefix>_<32-char secret>`; the user row exposes apiKeyPrefix.
  apiKeyPrefix: apiKey.includes("_") ? apiKey.slice(0, apiKey.indexOf("_")) : apiKey.slice(0, 8),
})

const encodeRequest = (apiKey: string, env: EnvDef, request: PlankaRequest): HttpClientRequest.HttpClientRequest => {
  const base = HttpClientRequest.make(request.method)(`${env.baseUrl}${request.path}`).pipe(
    HttpClientRequest.setHeader("X-Api-Key", apiKey),
    HttpClientRequest.setHeader("Accept", "application/json"),
  )
  return request.body === undefined ? base : HttpClientRequest.bodyJsonUnsafe(request.body)(base)
}

const interpretBody = (text: string): unknown => {
  if (text.trim().length === 0) return undefined
  return JSON.parse(text)
}

const errorDetail = (status: number, text: string): string => {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    const message = typeof parsed.message === "string" ? parsed.message : undefined
    const code = typeof parsed.code === "string" ? parsed.code : undefined
    if (message !== undefined && code !== undefined && message.length > 0) return `${code}: ${message}`
    if (message !== undefined && message.length > 0) return message
    if (typeof parsed.error === "string") return parsed.error
  } catch {
    // fall through to the raw snippet
  }
  const snippet = text.trim().slice(0, 300)
  return snippet.length > 0 ? snippet : `HTTP ${status}`
}

const executeRequest = (
  deps: ResolvedDeps,
  request: PlankaRequest,
): Effect.Effect<unknown, PlankaError> => {
  const { apiKey, env, http } = deps
  const encoded = encodeRequest(apiKey, env, request)

  const exchange = http.execute(encoded).pipe(
    Effect.mapError(
      (error): PlankaError => new PlankaTransportError({ message: `Planka request failed: ${describeCause(error)}` }),
    ),
    Effect.flatMap((response) =>
      Effect.flatMap(
        response.text.pipe(
          Effect.mapError(
            (error): PlankaError =>
              new PlankaTransportError({ message: `Planka response read failed: ${describeCause(error)}` }),
          ),
        ),
        (text) =>
          Effect.gen(function*() {
            if (response.status === 401 || response.status === 403) {
              return yield* Effect.fail(
                new PlankaAuthError({
                  message: `Planka rejected the request (HTTP ${response.status}): ${
                    errorDetail(response.status, text)
                  }`,
                }),
              )
            }
            if (response.status < 200 || response.status >= 300) {
              return yield* Effect.fail(
                new PlankaApiError({
                  status: response.status,
                  message: `Planka API error (HTTP ${response.status}): ${errorDetail(response.status, text)}`,
                }),
              )
            }
            return yield* Effect.try({
              try: () => interpretBody(text),
              catch: (error) =>
                new PlankaApiError({
                  status: response.status,
                  message: `Planka returned invalid JSON (HTTP ${response.status}): ${describeCause(error)}`,
                }),
            })
          }),
      )
    ),
  )

  const withRetry = request.method === "GET"
    ? exchange.pipe(
      Effect.retry({
        schedule: Schedule.exponential(NETWORK_RETRY_DELAY),
        times: NETWORK_RETRY_ATTEMPTS,
        while: (error) => error._tag === "planka-mcp/PlankaTransportError",
      }),
    )
    : exchange

  return Effect.catch(withRetry, (error) => Effect.fail(toPlankaError(error)))
}
