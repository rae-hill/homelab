import { Effect, Layer } from "effect"
import * as McpProtocol from "effect/ai/McpProtocol"
import * as McpServer from "effect/ai/McpServer"
import type { NotificationServiceDef } from "./services/notification.js"
import { NotificationService } from "./services/notification.js"
import { notifyHandlers, notifyToolkit } from "./tools/notify.js"

/**
 * Server assembly: the notify toolkit + the request-level service middleware.
 * Exported as a factory so main.ts (live layers) and tests (stubs) share the exact wiring
 * (proton-mail-mcp pattern: effect/ai McpTest `dependencies`/middleware).
 */
export const makeRegistrations = (notifications: NotificationServiceDef) => {
  const services = McpServer.middleware<{ provides: NotificationService }>()((effect) =>
    Effect.provideService(effect, NotificationService, notifications)
  )
  return McpServer.toolkit(notifyToolkit).pipe(
    Layer.provide(services.layer),
    Layer.provide(notifyHandlers),
  )
}

export const makeServerOptions = (notifications: NotificationServiceDef) =>
  ({
    name: "notification-mcp",
    version: "0.1.0",
    instructions: "Send a Pushover notification to the owner's phone. Exactly one tool: `notify` " +
      "(severity, title, message, optional tags). Use it BEFORE an ask-gated operation (announce what " +
      "you are about to attempt and which confirmation card to expect) or when blocked needing a " +
      "decision. The permission ask card remains the authoritative gate; this only ensures the owner " +
      "is looking. Severities: low (informational, quiet), normal (decision needed), high " +
      "(time-sensitive), emergency (production-down; repeats until acknowledged).",
    protocols: [McpProtocol.v2025_06_18, McpProtocol.v2025_11_25],
    registrations: makeRegistrations(notifications),
  }) as const
