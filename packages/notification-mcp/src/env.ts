import { Config, Context, Data, Effect, FileSystem, Layer, Option } from "effect"

/**
 * Env configuration for the NotificationService Pushover interpreter.
 *
 * Credentials mirror the systemd `failure-notifs` handler: the SAME account-wide pair
 * (Pushover user key + application token). Two accepted shapes per value, in priority
 * order:
 *
 *   1. `PUSHOVER_USER_KEY_FILE` / `PUSHOVER_TOKEN_FILE` — a FILE path. This is the
 *      preferred shape: the MCP child is spawned with pointers only (sops-nix path or
 *      a wrapper-resolved temp file), so the secret never enters the agent's process
 *      environment where a stray `env` dump could leak it.
 *   2. `PUSHOVER_USER_KEY` / `PUSHOVER_TOKEN` — the value itself, for manual runs.
 *
 * `PUSHOVER_API_URL` exists for tests only and is NOT wired into the deployed server.
 */
export interface EnvDef {
  readonly userKey: Option.Option<string>
  readonly userKeyFile: Option.Option<string>
  readonly token: Option.Option<string>
  readonly tokenFile: Option.Option<string>
  /** Default Pushover device name applied when a call omits `device`. */
  readonly defaultDevice: Option.Option<string>
  readonly apiUrl: string
}

export class Env extends Context.Service<Env, EnvDef>()("notification-mcp/config/Env") {}

export class EnvError extends Data.TaggedError("notification-mcp/EnvError")<{
  readonly message: string
}> {}

/** Pure validation: at least one source per credential must be present. */
export const buildEnv = (raw: EnvDef): Effect.Effect<EnvDef, EnvError> =>
  Effect.gen(function*() {
    if (Option.isNone(raw.userKey) && Option.isNone(raw.userKeyFile)) {
      return yield* Effect.fail(
        new EnvError({
          message: "Pushover user key missing: set PUSHOVER_USER_KEY_FILE (preferred) or PUSHOVER_USER_KEY",
        }),
      )
    }
    if (Option.isNone(raw.token) && Option.isNone(raw.tokenFile)) {
      return yield* Effect.fail(
        new EnvError({
          message: "Pushover API token missing: set PUSHOVER_TOKEN_FILE (preferred) or PUSHOVER_TOKEN",
        }),
      )
    }
    if (raw.apiUrl.length === 0) {
      return yield* Effect.fail(new EnvError({ message: "PUSHOVER_API_URL must be non-empty" }))
    }
    return raw
  })

export const DEFAULT_API_URL = "https://api.pushover.net/1/messages.json"

export const EnvLive = Layer.effect(
  Env,
  Config.all({
    userKey: Config.option(Config.String("PUSHOVER_USER_KEY")),
    userKeyFile: Config.option(Config.String("PUSHOVER_USER_KEY_FILE")),
    token: Config.option(Config.String("PUSHOVER_TOKEN")),
    tokenFile: Config.option(Config.String("PUSHOVER_TOKEN_FILE")),
    defaultDevice: Config.option(Config.String("PUSHOVER_DEVICE")),
    apiUrl: Config.withDefault(Config.String("PUSHOVER_API_URL"), DEFAULT_API_URL),
  }).pipe(Effect.flatMap(buildEnv)),
)

/**
 * Resolve one credential: file (trimmed) wins over the inline value; empty files are a
 * typed failure, never a silently-blank credential (Pushover would answer 400 and the
 * agent would learn nothing actionable).
 */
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
