import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import * as McpProtocol from "effect/ai/McpProtocol"
import * as McpTest from "effect/ai/McpTest"
import { NotificationAuthError } from "../src/errors.js"
import { makeRegistrations } from "../src/server.js"
import type { NotificationServiceDef } from "../src/services/notification.js"
import { NotificationService } from "../src/services/notification.js"

const makeStub = (calls: Array<{ title: string; severity: string }>): NotificationServiceDef => ({
  send: (input) => {
    calls.push({ title: input.title, severity: input.severity })
    if (input.title === "fail") {
      return Effect.fail(new NotificationAuthError({ message: "bad token" }))
    }
    return Effect.succeed({ severity: input.severity, requestId: `req-${calls.length}`, status: 1 })
  },
})

const makeClient = (notifications: NotificationServiceDef) =>
  McpTest.makeClient(makeRegistrations(notifications), {
    protocols: [McpProtocol.v2025_11_25],
  })

const contentJson = (result: { content: unknown }): string =>
  (result.content as ReadonlyArray<{ type: string; text?: string | undefined }>)
    .map((part) => part.text ?? "")
    .join("")

describe("notify tool surface", () => {
  it.effect("exposes exactly one tool named `notify`", () =>
    Effect.gen(function*() {
      const client = yield* makeClient(makeStub([]))
      const tools = yield* client.listTools()
      assert.deepStrictEqual(tools.tools.map((tool) => tool.name), ["notify"])
      // The description is the agent's discovery path — it must point at the ask-card doctrine.
      assert.include(tools.tools[0]?.description ?? "", "ask-gated")
    }))

  it.effect("forwards severity/title/message to the service and returns the receipt", () =>
    Effect.gen(function*() {
      const calls: Array<{ title: string; severity: string }> = []
      const client = yield* makeClient(makeStub(calls))
      const result = yield* client.callTool({
        name: "notify",
        arguments: { severity: "high", title: "heads up", message: "about to merge" },
      })
      assert.notStrictEqual(result.isError, true)
      assert.deepStrictEqual(calls, [{ title: "heads up", severity: "high" }])
      assert.include(contentJson(result), "req-1")
    }))

  it.effect("a typed service failure surfaces as an isError result with the failure kind", () =>
    Effect.gen(function*() {
      const client = yield* makeClient(makeStub([]))
      const result = yield* client.callTool({
        name: "notify",
        arguments: { severity: "normal", title: "fail", message: "m" },
      })
      assert.strictEqual(result.isError, true)
      assert.include(contentJson(result), "auth_error")
    }))

  it.effect("rejects an unknown severity at the schema boundary", () =>
    Effect.gen(function*() {
      const client = yield* makeClient(makeStub([]))
      // MCP parameter validation failures surface as isError results (InvalidParams),
      // never dispatch to the handler.
      const result = yield* client.callTool({
        name: "notify",
        arguments: { severity: "panic", title: "t", message: "m" },
      })
      assert.strictEqual(result.isError, true)
      assert.include(contentJson(result), "low")
    }))

  it.effect("the middleware provides NotificationService to the handler", () =>
    Effect.gen(function*() {
      // Registration must declare the dependency so the middleware discharges it; the
      // stubbed service here records one call, proving the wiring (not the layer).
      const calls: Array<{ title: string; severity: string }> = []
      const client = yield* makeClient(makeStub(calls))
      yield* client.callTool({ name: "notify", arguments: { severity: "low", title: "t", message: "m" } })
      assert.strictEqual(calls.length, 1)
      assert.strictEqual(calls[0]?.severity, "low")
    }))

  it.effect("NotificationService tag is addressable as a dependency", () =>
    Effect.gen(function*() {
      const stub = makeStub([])
      const resolved = yield* Effect.provideService(
        Effect.map(NotificationService, (s) => s === stub),
        NotificationService,
        stub,
      )
      assert.isTrue(resolved)
    }))
})
