// Entry point: builds the service layers once (fail-fast on bad env), then launches the
// stdio MCP server. Side-effectful startup lives only here — server.ts is
// importable/testable (proton-mail-mcp pattern).
import { NodeFileSystem, NodeRuntime, NodeStdio } from "@effect/platform-node"
import { Effect, Layer } from "effect"
import * as McpServer from "effect/ai/McpServer"
import { FetchHttpClient } from "effect/http"
import { EnvLive } from "./env.js"
import { NotificationServiceLive } from "./layers/pushover-notification.js"
import { makeServerOptions } from "./server.js"
import { NotificationService } from "./services/notification.js"

const ServicesLive = NotificationServiceLive.pipe(
  Layer.provide(EnvLive),
  Layer.provide(NodeFileSystem.layer),
  Layer.provide(FetchHttpClient.layer),
)

const main = Effect.gen(function*() {
  const notifications = yield* NotificationService
  const server = McpServer.layerStdio(makeServerOptions(notifications)).pipe(
    Layer.provide(NodeStdio.layer),
  )
  yield* Layer.launch(server)
})

NodeRuntime.runMain(main.pipe(Effect.provide(ServicesLive)))
