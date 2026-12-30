import { assert, describe, it } from "@effect/vitest"
import { Effect, Option } from "effect"
import { buildEnv, DEFAULT_BASE_URL } from "../src/env.js"

const rawEnv = (overrides: Record<string, unknown> = {}) => ({
  baseUrl: DEFAULT_BASE_URL,
  apiKey: Option.some("key"),
  apiKeyFile: Option.none<string>(),
  boardIds: Option.none<string>(),
  agentUserId: Option.none<string>(),
  readOnlyRaw: Option.none<string>(),
  ...overrides,
})

describe("planka-mcp env validation", () => {
  it.effect("accepts inline api key and defaults", () =>
    Effect.gen(function*() {
      const env = yield* buildEnv(rawEnv())
      assert.strictEqual(env.baseUrl, DEFAULT_BASE_URL)
      assert.isTrue(Option.isSome(env.apiKey))
      assert.deepStrictEqual(env.allowedBoardIds, [])
      assert.strictEqual(env.readOnly, false)
    }))

  it.effect("accepts API key file without inline value", () =>
    Effect.gen(function*() {
      const env = yield* buildEnv(rawEnv({
        apiKey: Option.none(),
        apiKeyFile: Option.some("/run/secrets/planka_agent_api_key"),
      }))
      assert.isTrue(Option.isSome(env.apiKeyFile))
    }))

  it.effect("parses comma-separated board allowlist and read-only flag", () =>
    Effect.gen(function*() {
      const env = yield* buildEnv(rawEnv({
        boardIds: Option.some(" board-1, board-2 ,, "),
        readOnlyRaw: Option.some("true"),
      }))
      assert.deepStrictEqual(env.allowedBoardIds, ["board-1", "board-2"])
      assert.strictEqual(env.readOnly, true)
    }))

  it.effect("rejects missing api key", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(buildEnv(rawEnv({
        apiKey: Option.none(),
        apiKeyFile: Option.none(),
      })))
      assert.include(error.message, "PLANKA_API_KEY")
    }))

  it.effect("rejects empty base URL", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(buildEnv(rawEnv({ baseUrl: "   " })))
      assert.include(error.message, "PLANKA_BASE_URL")
    }))
})
