// Entry point: builds service layers once (fail-fast on bad env), then launches the stdio
// MCP server. Side-effectful startup lives only here — server.ts is importable/testable.
import { NodeFileSystem, NodeRuntime, NodeStdio } from "@effect/platform-node"
import { Effect, Layer } from "effect"
import * as McpServer from "effect/ai/McpServer"
import { FetchHttpClient } from "effect/http"
import { EnvLive } from "./env.js"
import { PlankaServiceLive } from "./layers/planka-http.js"
import { makeServerOptions } from "./server.js"
import { PlankaService } from "./services/planka.js"
import { PolicyService, PolicyServiceLive } from "./services/policy.js"

const ServicesLive = PlankaServiceLive.pipe(
  Layer.provideMerge(PolicyServiceLive),
  Layer.provide(EnvLive),
  Layer.provide(NodeFileSystem.layer),
  Layer.provide(FetchHttpClient.layer),
)

const main = Effect.gen(function*() {
  const planka = yield* PlankaService
  const policy = yield* PolicyService
  const server = McpServer.layerStdio(makeServerOptions(planka, policy)).pipe(
    Layer.provide(NodeStdio.layer),
  )
  yield* Layer.launch(server)
})

NodeRuntime.runMain(main.pipe(Effect.provide(ServicesLive)))
