import { Data, Effect } from "effect"

/** Typed Planka API failures; nothing below the MCP boundary throws. */
export class PlankaAuthError extends Data.TaggedError("planka-mcp/PlankaAuthError")<{
  readonly message: string
}> {}

export class PlankaTransportError extends Data.TaggedError("planka-mcp/PlankaTransportError")<{
  readonly message: string
}> {}

export class PlankaApiError extends Data.TaggedError("planka-mcp/PlankaApiError")<{
  readonly status: number
  readonly message: string
}> {}

/** Request denied by local MCP policy (board allowlist, read-only mode, missing agent id). */
export class PlankaPolicyError extends Data.TaggedError("planka-mcp/PlankaPolicyError")<{
  readonly message: string
}> {}

export type PlankaError =
  | PlankaAuthError
  | PlankaTransportError
  | PlankaApiError
  | PlankaPolicyError

export const toPlankaError = (error: unknown): PlankaError => {
  if (
    error instanceof PlankaAuthError ||
    error instanceof PlankaTransportError ||
    error instanceof PlankaApiError ||
    error instanceof PlankaPolicyError
  ) {
    return error
  }
  const message = error instanceof Error ? error.message : String(error)
  return new PlankaTransportError({ message })
}

export const catchPlankaError = <A, R>(
  effect: Effect.Effect<A, unknown, R>,
): Effect.Effect<A, PlankaError, R> => Effect.mapError(effect, toPlankaError)
