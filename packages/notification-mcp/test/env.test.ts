import { assert, describe, it } from "@effect/vitest"
import { Effect, Option } from "effect"
import { buildEnv, type EnvDef } from "../src/env.js"

const rawEnv = (overrides: Partial<EnvDef> = {}): EnvDef => ({
  userKey: Option.some("u"),
  userKeyFile: Option.none(),
  token: Option.some("t"),
  tokenFile: Option.none(),
  defaultDevice: Option.none(),
  apiUrl: "https://api.pushover.net/1/messages.json",
  ...overrides,
})

describe("env validation", () => {
  it.effect("accepts inline credentials", () =>
    Effect.gen(function*() {
      const env = yield* buildEnv(rawEnv())
      assert.isTrue(Option.isSome(env.userKey))
    }))

  it.effect("accepts file credentials without inline values", () =>
    Effect.gen(function*() {
      const env = yield* buildEnv(
        rawEnv({
          userKey: Option.none(),
          userKeyFile: Option.some("/run/secrets/pushover_user_key"),
          token: Option.none(),
          tokenFile: Option.some("/run/secrets/pushover_token"),
        }),
      )
      assert.isTrue(Option.isSome(env.userKeyFile))
    }))

  it.effect("fails when the user key has no source", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(buildEnv(rawEnv({ userKey: Option.none(), userKeyFile: Option.none() })))
      assert.include(error.message, "PUSHOVER_USER_KEY")
    }))

  it.effect("fails when the token has no source", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(buildEnv(rawEnv({ token: Option.none(), tokenFile: Option.none() })))
      assert.include(error.message, "PUSHOVER_TOKEN")
    }))
})
