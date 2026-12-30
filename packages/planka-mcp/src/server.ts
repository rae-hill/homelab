import { Effect, Layer } from "effect"
import * as McpProtocol from "effect/ai/McpProtocol"
import * as McpServer from "effect/ai/McpServer"
import type { PlankaServiceDef } from "./services/planka.js"
import { PlankaService } from "./services/planka.js"
import type { PolicyServiceDef } from "./services/policy.js"
import { PolicyService } from "./services/policy.js"
import { readHandlers, readToolkit } from "./tools/read.js"
import { writeHandlers, writeToolkit } from "./tools/write.js"

/**
 * Server assembly: read + write toolkits with request-level service middleware and
 * policy visibility gates (read-only mode hides all write tools). Exported as a
 * factory so main.ts and tests share the exact wiring.
 */
export const makeRegistrations = (planka: PlankaServiceDef, policy: PolicyServiceDef) => {
  const services = McpServer.middleware<{ provides: PlankaService | PolicyService }>()((effect) =>
    Effect.provideService(
      Effect.provideService(effect, PlankaService, planka),
      PolicyService,
      policy,
    )
  )
  const readGate = McpServer.visibility(() => Effect.succeed(policy.readEnabled))
  const writeGate = McpServer.visibility(() => Effect.succeed(policy.writeEnabled))

  return Layer.mergeAll(
    McpServer.toolkit(readToolkit).pipe(
      Layer.provide(readGate.combine(services).layer),
      Layer.provide(readHandlers),
    ),
    McpServer.toolkit(writeToolkit).pipe(
      Layer.provide(writeGate.combine(services).layer),
      Layer.provide(writeHandlers),
    ),
  )
}

export const makeServerOptions = (planka: PlankaServiceDef, policy: PolicyServiceDef) =>
  ({
    name: "planka-mcp",
    version: "0.1.0",
    instructions: "Manage Planka tickets over the Planka REST API (X-Api-Key) for the homelab fleet. " +
      "Discover with list_projects then get_board; cards carry lists, labels, assignees, checklist tasks " +
      "and comments. Use create_card/update_card/move_card/add_comment/create_task_list/add_task/update_task " +
      "and claim_card to organize and track work. Dates are ISO-8601 UTC; positions are Planka ordering " +
      "numbers (use 65536 to append). This server never deletes cards/users/boards or touches admin/config/" +
      "webhook endpoints. Board access is fenced by PLANKA_BOARD_IDS when configured and by the API key's " +
      "board membership; writes are disabled when PLANKA_READ_ONLY=true.",
    protocols: [McpProtocol.v2025_06_18, McpProtocol.v2025_11_25],
    registrations: makeRegistrations(planka, policy),
  }) as const
