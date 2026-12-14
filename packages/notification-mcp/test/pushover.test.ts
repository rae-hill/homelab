import { NodeFileSystem } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Option } from "effect"
import type { HttpClientRequest } from "effect/http"
import { HttpClient, HttpClientResponse } from "effect/http"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DEFAULT_API_URL, Env, type EnvDef } from "../src/env.js"
import { NotificationServiceLive } from "../src/layers/pushover-notification.js"
import type { NotifyInput } from "../src/services/notification.js"
import { NotificationService } from "../src/services/notification.js"

/** Capture every request the interpreter sends; answer with a canned HTTP result. */
interface Reply {
  readonly status: number
  readonly body: string
}

const makeHttp = (reply: Reply) => {
  const seen: Array<HttpClientRequest.HttpClientRequest> = []
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      seen.push(request)
      const web = new Response(reply.body, { status: reply.status, headers: { "content-type": "application/json" } })
      return HttpClientResponse.fromWeb(request, web)
    })
  )
  return { client, seen }
}

const envWith = (overrides: Partial<EnvDef> = {}): EnvDef => ({
  userKey: Option.some("user-key"),
  userKeyFile: Option.none(),
  token: Option.some("app-token"),
  tokenFile: Option.none(),
  defaultDevice: Option.none(),
  apiUrl: DEFAULT_API_URL,
  ...overrides,
})

const layerFor = (env: EnvDef, client: HttpClient.HttpClient) =>
  NotificationServiceLive.pipe(
    Layer.provide(Layer.succeed(Env, env)),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    Layer.provide(NodeFileSystem.layer),
  )

const send = (input: NotifyInput, env: EnvDef, client: HttpClient.HttpClient) =>
  Effect.flatMap(NotificationService, (service) => service.send(input)).pipe(Effect.provide(layerFor(env, client)))

/** Form bodies are `application/x-www-form-urlencoded`; read the retained text. */
const bodyString = (request: HttpClientRequest.HttpClientRequest): string => {
  const body = request.body
  if (body._tag === "Uint8Array" && body.text !== undefined) return body.text
  throw new Error(`unexpected body variant ${body._tag}`)
}

const OK = (requestId: string): Reply => ({ status: 200, body: `{"status":1,"request":"${requestId}"}` })

describe("severity → Pushover delivery plan", () => {
  it.effect("maps low → priority -1, no sound, no retry/expire", () =>
    Effect.gen(function*() {
      const { client, seen } = makeHttp(OK("r-low"))
      const receipt = yield* send({ severity: "low", title: "t", message: "m" }, envWith(), client)
      assert.strictEqual(receipt.severity, "low")
      assert.strictEqual(receipt.requestId, "r-low")
      assert.strictEqual(receipt.status, 1)
      const body = bodyString(seen[0])
      assert.include(body, "priority=-1")
      assert.notInclude(body, "sound=")
      assert.notInclude(body, "retry=")
      assert.notInclude(body, "expire=")
    }))

  it.effect("maps normal → priority 0 with the default sound", () =>
    Effect.gen(function*() {
      const { client, seen } = makeHttp(OK("r-normal"))
      yield* send({ severity: "normal", title: "t", message: "m" }, envWith(), client)
      const body = bodyString(seen[0])
      assert.include(body, "priority=0")
      assert.include(body, "sound=pushover")
      assert.notInclude(body, "retry=")
    }))

  it.effect("maps high → priority 1 with the siren sound (bypasses quiet hours)", () =>
    Effect.gen(function*() {
      const { client, seen } = makeHttp(OK("r-high"))
      yield* send({ severity: "high", title: "t", message: "m" }, envWith(), client)
      const body = bodyString(seen[0])
      assert.include(body, "priority=1")
      assert.include(body, "sound=siren")
    }))

  it.effect("maps emergency → priority 2 WITH retry+expire (ack-required, repeats)", () =>
    Effect.gen(function*() {
      const { client, seen } = makeHttp(OK("r-em"))
      yield* send({ severity: "emergency", title: "server down", message: "augustus unreachable" }, envWith(), client)
      const body = bodyString(seen[0])
      assert.include(body, "priority=2")
      assert.include(body, "retry=60")
      assert.include(body, "expire=3600")
      assert.include(body, "sound=persistent")
    }))
})

describe("request composition", () => {
  it.effect("appends tags as normalized hashtags and keeps the message intact", () =>
    Effect.gen(function*() {
      const { client, seen } = makeHttp(OK("x"))
      yield* send(
        {
          severity: "normal",
          title: "permission needed",
          message: "about to run rm -rf",
          tags: ["permission", "has space", "weird/../tag"],
        },
        envWith(),
        client,
      )
      const body = decodeURIComponent(bodyString(seen[0]).replace(/\+/g, " "))
      assert.include(body, "about to run rm -rf")
      assert.include(body, "#permission")
      assert.include(body, "#has-space")
      // Conservative alphabet: traversal slashes/dots collapse, runs merge.
      assert.include(body, "#weird-tag")
    }))

  it.effect("targets the default device when set and the call omits one", () =>
    Effect.gen(function*() {
      const { client, seen } = makeHttp(OK("x"))
      yield* send(
        { severity: "normal", title: "t", message: "m" },
        envWith({ defaultDevice: Option.some("iphone") }),
        client,
      )
      assert.include(bodyString(seen[0]), "device=iphone")
    }))

  it.effect("reads credentials from files when the *_FILE form is used", () =>
    Effect.gen(function*() {
      const dir = mkdtempSync(join(tmpdir(), "notification-mcp-test-"))
      const keyFile = join(dir, "user-key")
      const tokenFile = join(dir, "token")
      writeFileSync(keyFile, "  file-user-key\n")
      writeFileSync(tokenFile, "file-app-token\n")
      const { client, seen } = makeHttp(OK("x"))
      yield* send(
        { severity: "normal", title: "t", message: "m" },
        envWith({
          userKey: Option.none(),
          userKeyFile: Option.some(keyFile),
          token: Option.none(),
          tokenFile: Option.some(tokenFile),
        }),
        client,
      )
      const body = bodyString(seen[0])
      assert.include(body, "user=file-user-key")
      assert.include(body, "token=file-app-token")
    }))
})

describe("typed failures (never throws)", () => {
  it.effect("HTTP 401 → NotificationAuthError (do not retry)", () =>
    Effect.gen(function*() {
      const { client } = makeHttp({ status: 401, body: `{"status":0,"errors":["invalid user key"]}` })
      const error = yield* Effect.flip(send({ severity: "normal", title: "t", message: "m" }, envWith(), client))
      assert.strictEqual(error._tag, "notification-mcp/NotificationAuthError")
    }))

  it.effect("HTTP 400 with a token error → NotificationAuthError", () =>
    Effect.gen(function*() {
      const { client } = makeHttp({ status: 400, body: `{"status":0,"errors":["application token is invalid"]}` })
      const error = yield* Effect.flip(send({ severity: "normal", title: "t", message: "m" }, envWith(), client))
      assert.strictEqual(error._tag, "notification-mcp/NotificationAuthError")
    }))

  it.effect("HTTP 400 with a validation error → NotificationApiError carrying the reason", () =>
    Effect.gen(function*() {
      const { client } = makeHttp({ status: 400, body: `{"status":0,"errors":["priority must be integer"]}` })
      const error = yield* Effect.flip(send({ severity: "normal", title: "t", message: "m" }, envWith(), client))
      assert.strictEqual(error._tag, "notification-mcp/NotificationApiError")
      if (error._tag === "notification-mcp/NotificationApiError") {
        assert.include(error.message, "priority must be integer")
        assert.strictEqual(error.status, 400)
      }
    }))

  it.effect("HTTP 200 with status:0 is NOT success", () =>
    Effect.gen(function*() {
      const { client } = makeHttp({ status: 200, body: `{"status":0,"errors":["rate limited"]}` })
      const error = yield* Effect.flip(send({ severity: "normal", title: "t", message: "m" }, envWith(), client))
      assert.strictEqual(error._tag, "notification-mcp/NotificationApiError")
    }))

  it.effect("non-JSON body → NotificationApiError, not a defect", () =>
    Effect.gen(function*() {
      const { client } = makeHttp({ status: 200, body: "<html>gateway</html>" })
      const error = yield* Effect.flip(send({ severity: "normal", title: "t", message: "m" }, envWith(), client))
      assert.strictEqual(error._tag, "notification-mcp/NotificationApiError")
    }))

  it.effect("missing credentials → typed EnvError, never a throw", () =>
    Effect.gen(function*() {
      const { client } = makeHttp(OK("x"))
      const error = yield* Effect.flip(
        send(
          { severity: "low", title: "t", message: "m" },
          envWith({ userKey: Option.none(), userKeyFile: Option.none() }),
          client,
        ),
      )
      assert.strictEqual(error._tag, "notification-mcp/EnvError")
    }))
})
