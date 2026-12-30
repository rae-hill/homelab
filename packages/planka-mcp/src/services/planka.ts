import type { Effect } from "effect"
import { Context } from "effect"
import type { PlankaError } from "../errors.js"

/**
 * Planka's REST API is JSON over HTTPS under baseUrl (default
 * https://planka.plato-splunk.media/api). This capability exposes a narrow request
 * primitive; tool handlers own the board/policy checks and response summarization.
 * The HTTP interpreter is the only place that sees the API key.
 */
export interface PlankaRequest {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE"
  /** API path beginning with `/` (e.g. `/boards/123`). */
  readonly path: string
  readonly body?: unknown
}

export interface PlankaServiceDef {
  readonly request: (request: PlankaRequest) => Effect.Effect<unknown, PlankaError>
  /** Prefix of the configured API key (Planka stores it as User.apiKeyPrefix). */
  readonly apiKeyPrefix: string
}

export class PlankaService extends Context.Service<PlankaService, PlankaServiceDef>()(
  "planka-mcp/services/PlankaService",
) {}
