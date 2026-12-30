import { NodeFileSystem } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Option } from "effect"
import type { HttpClientRequest } from "effect/http"
import { HttpClient, HttpClientResponse } from "effect/http"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { EnvDef } from "../src/env.js"
import { Env } from "../src/env.js"
import { PlankaServiceLive } from "../src/layers/planka-http.js"
import { PlankaService } from "../src/services/planka.js"

const envWith = (overrides: Partial<EnvDef> = {}): EnvDef => ({
  baseUrl: "https://planka.example/api",
  apiKey: Option.some("test-api-key"),
  apiKeyFile: Option.none<string>(),
  allowedBoardIds: [],
  agentUserId: Option.none<string>(),
  readOnly: false,
  ...overrides,
})

const makeHttp = (reply: { status: number; body: string }) => {
  const seen: Array<HttpClientRequest.HttpClientRequest> = []
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      seen.push(request)
      const web = new Response(reply.body, {
        status: reply.status,
        headers: { "content-type": "application/json" },
      })
      return HttpClientResponse.fromWeb(request, web)
    })
  )
  return { client, seen }
}

const layerFor = (env: EnvDef, client: HttpClient.HttpClient) =>
  PlankaServiceLive.pipe(
    Layer.provide(Layer.succeed(Env, env)),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    Layer.provide(NodeFileSystem.layer),
  )

const request = (method: "GET" | "POST", path: string, env: EnvDef, client: HttpClient.HttpClient) =>
  Effect.flatMap(
    PlankaService,
    (service) => service.request({ method, path, body: method === "POST" ? { name: "x" } : undefined }),
  )
    .pipe(Effect.provide(layerFor(env, client)))

describe("Planka HTTP layer", () => {
  it.effect("sends X-Api-Key and parses JSON", () =>
    Effect.gen(function*() {
      const { client, seen } = makeHttp({ status: 200, body: `{"items":[],"included":{}}` })
      const result = yield* request("GET", "/projects", envWith(), client)
      assert.deepStrictEqual(result, { items: [], included: {} })
      assert.strictEqual(seen[0]?.headers["x-api-key"], "test-api-key")
      assert.strictEqual(seen[0]?.url, "https://planka.example/api/projects")
    }))

  it.effect("reads the API key from PLANKA_API_KEY_FILE", () =>
    Effect.gen(function*() {
      const dir = mkdtempSync(join(tmpdir(), "planka-mcp-test-"))
      const keyFile = join(dir, "key")
      writeFileSync(keyFile, "  file-key\n")
      const { client, seen } = makeHttp({ status: 200, body: `{"ok":true}` })
      yield* request(
        "GET",
        "/projects",
        envWith({ apiKey: Option.none(), apiKeyFile: Option.some(keyFile) }),
        client,
      )
      assert.strictEqual(seen[0]?.headers["x-api-key"], "file-key")
    }))

  it.effect("401/403 map to PlankaAuthError", () =>
    Effect.gen(function*() {
      const { client } = makeHttp({ status: 401, body: `{"code":"UNAUTHORIZED","message":"Invalid API key"}` })
      const error = yield* Effect.flip(request("GET", "/projects", envWith(), client))
      assert.strictEqual(error._tag, "planka-mcp/PlankaAuthError")
      if (error._tag === "planka-mcp/PlankaAuthError") assert.include(error.message, "Invalid API key")
    }))

  it.effect("non-2xx maps to PlankaApiError with status", () =>
    Effect.gen(function*() {
      const { client } = makeHttp({ status: 404, body: `{"code":"NOT_FOUND","message":"Board not found"}` })
      const error = yield* Effect.flip(request("GET", "/projects", envWith(), client))
      assert.strictEqual(error._tag, "planka-mcp/PlankaApiError")
      if (error._tag === "planka-mcp/PlankaApiError") {
        assert.strictEqual(error.status, 404)
        assert.include(error.message, "Board not found")
      }
    }))

  it.effect("invalid JSON maps to PlankaApiError", () =>
    Effect.gen(function*() {
      const { client } = makeHttp({ status: 200, body: "<html>bad</html>" })
      const error = yield* Effect.flip(request("GET", "/projects", envWith(), client))
      assert.strictEqual(error._tag, "planka-mcp/PlankaApiError")
    }))
})
