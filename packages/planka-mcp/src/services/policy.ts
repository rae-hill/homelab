import { Context, Effect, Layer, type Option } from "effect"
import { Env } from "../env.js"
import { PlankaPolicyError } from "../errors.js"

/**
 * Runtime-checkable policy view of Env. Consulted by tool visibility gates and by
 * handlers before touching any board-scoped resource (defense in depth: the Planka
 * agent user is itself scoped by board membership).
 */
export interface PolicyServiceDef {
  readonly readEnabled: boolean
  readonly writeEnabled: boolean
  readonly allowedBoardIds: ReadonlyArray<string>
  readonly agentUserId: Option.Option<string>
  readonly isBoardAllowed: (boardId: string) => boolean
  /** Fail with PlankaPolicyError when a board is outside the configured allowlist. */
  readonly assertBoardAllowed: (boardId: string) => Effect.Effect<void, PlankaPolicyError>
}

export class PolicyService extends Context.Service<PolicyService, PolicyServiceDef>()(
  "planka-mcp/services/PolicyService",
) {}

export const policyFromEnv = (env: {
  readonly allowedBoardIds: ReadonlyArray<string>
  readonly agentUserId: Option.Option<string>
  readonly readOnly: boolean
}): PolicyServiceDef => {
  const isBoardAllowed = (boardId: string): boolean =>
    env.allowedBoardIds.length === 0 || env.allowedBoardIds.includes(boardId)
  return {
    readEnabled: true,
    writeEnabled: !env.readOnly,
    allowedBoardIds: env.allowedBoardIds,
    agentUserId: env.agentUserId,
    isBoardAllowed,
    assertBoardAllowed: (boardId) =>
      isBoardAllowed(boardId)
        ? Effect.void
        : Effect.fail(
          new PlankaPolicyError({
            message: `board ${boardId} is not in PLANKA_BOARD_IDS allowlist (${env.allowedBoardIds.join(", ")})`,
          }),
        ),
  }
}

export const PolicyServiceLive = Layer.effect(PolicyService, Effect.map(Env, policyFromEnv))
