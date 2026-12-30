import { Config, Context, Data, Effect, FileSystem, Layer, Option } from "effect"

/**
 * Env configuration for the Planka MCP server.
 *
 * Credentials:
 *   1. `PLANKA_API_KEY_FILE` — preferred: a path (sops secret path) so the value never
 *      enters opencode.json / the store / the server's inherited environment.
 *   2. `PLANKA_API_KEY` — inline value for manual runs/tests.
 *
 * API keys require Planka >= 2.0.0 (the homelab deploys 2.1.0 — the last Community
 * release retaining OIDC + API keys). The key belongs to a dedicated Planka user with
 * `boardUser` role and `editor` board membership(s), created via the runbook in
 * docs/planka-mcp.md. Planka OIDC is authorization-code only (no client_credentials),
 * so a Kanidm service account cannot authenticate the Planka API.
 */
export interface EnvDef {
  readonly baseUrl: string
  readonly apiKey: Option.Option<string>
  readonly apiKeyFile: Option.Option<string>
  /** Empty means all boards visible to the configured Planka user. */
  readonly allowedBoardIds: ReadonlyArray<string>
  readonly agentUserId: Option.Option<string>
  readonly readOnly: boolean
}

export class Env extends Context.Service<Env, EnvDef>()("planka-mcp/config/Env") {}

export class EnvError extends Data.TaggedError("planka-mcp/EnvError")<{
  readonly message: string
}> {}

export const DEFAULT_BASE_URL = "https://planka.plato-splunk.media/api"

/** Pure validation: a credential source must be present and the base URL non-empty. */
export const buildEnv = (
  raw: Omit<EnvDef, "allowedBoardIds" | "readOnly"> & {
    readonly boardIds: Option.Option<string>
    readonly readOnlyRaw: Option.Option<string>
  },
): Effect.Effect<EnvDef, EnvError> =>
  Effect.gen(function*() {
    if (Option.isNone(raw.apiKey) && Option.isNone(raw.apiKeyFile)) {
      return yield* Effect.fail(
        new EnvError({
          message: "Planka API key missing: set PLANKA_API_KEY_FILE (preferred) or PLANKA_API_KEY",
        }),
      )
    }
    const baseUrl = raw.baseUrl.trim().replace(/\/+$/, "")
    if (baseUrl.length === 0) {
      return yield* Effect.fail(new EnvError({ message: "PLANKA_BASE_URL must be non-empty" }))
    }
    const allowedBoardIds = Option.isNone(raw.boardIds)
      ? []
      : raw.boardIds.value
        .split(",")
        .map((id) => id.trim())
        .filter((id) => id.length > 0)
    const readOnlyRaw = Option.isNone(raw.readOnlyRaw) ? "" : raw.readOnlyRaw.value.trim().toLowerCase()
    const readOnly = ["1", "true", "yes", "on"].includes(readOnlyRaw)
    return {
      baseUrl,
      apiKey: raw.apiKey,
      apiKeyFile: raw.apiKeyFile,
      allowedBoardIds,
      agentUserId: raw.agentUserId,
      readOnly,
    }
  })

export const EnvLive = Layer.effect(
  Env,
  Config.all({
    baseUrl: Config.withDefault(Config.String("PLANKA_BASE_URL"), DEFAULT_BASE_URL),
    apiKey: Config.option(Config.String("PLANKA_API_KEY")),
    apiKeyFile: Config.option(Config.String("PLANKA_API_KEY_FILE")),
    boardIds: Config.option(Config.String("PLANKA_BOARD_IDS")),
    agentUserId: Config.option(Config.String("PLANKA_AGENT_USER_ID")),
    readOnlyRaw: Config.option(Config.String("PLANKA_READ_ONLY")),
  }).pipe(Effect.flatMap(buildEnv)),
)

/** Resolve the credential file (trimmed) or inline value; empty files fail fast. */
export const resolveCredential = (
  label: string,
  value: Option.Option<string>,
  file: Option.Option<string>,
): Effect.Effect<string, EnvError, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    if (Option.isSome(file)) {
      const content = yield* fs.readFileString(file.value).pipe(
        Effect.mapError((error) =>
          new EnvError({ message: `${label} file unreadable (${file.value}): ${error.message}` })
        ),
      )
      const trimmed = content.trim()
      if (trimmed.length === 0) {
        return yield* Effect.fail(new EnvError({ message: `${label} file is empty: ${file.value}` }))
      }
      return trimmed
    }
    if (Option.isSome(value)) {
      const trimmed = value.value.trim()
      if (trimmed.length === 0) {
        return yield* Effect.fail(new EnvError({ message: `${label} env value is empty` }))
      }
      return trimmed
    }
    return yield* Effect.fail(new EnvError({ message: `${label} is not configured` }))
  })
