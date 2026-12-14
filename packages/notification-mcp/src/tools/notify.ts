import { Effect, Schema } from "effect"
import * as Tool from "effect/ai/Tool"
import * as Toolkit from "effect/ai/Toolkit"
import { NotificationService, SEVERITIES } from "../services/notification.js"
import { NotifyToolFailure, toFailure } from "./failure.js"

/**
 * The ONE tool this server exposes. Deliberately narrow: a single `notify` verb keeps
 * the agent surface small and the doctrine documentation (AGENTS.md "Contacting the
 * owner") unambiguous — there is exactly one way to reach the owner's phone.
 */
export const Notify = Tool.make("notify", {
  description: "Send a Pushover notification to the owner's phone. Use it BEFORE attempting an " +
    "ask-gated/permission-restricted operation (one line: what you are about to do, why, and which " +
    "confirmation card to expect), or when you are blocked and need an owner decision. The " +
    "permission ask card REMAINS the authoritative gate — this only makes sure she knows to look. " +
    "Severities: low = informational (quiet, no sound); normal = a decision is needed; high = " +
    "time-sensitive (bypasses quiet hours); emergency = production-down class and REPEATS until " +
    "acknowledged. Returns the Pushover request id for delivery correlation.",
  parameters: Schema.Struct({
    severity: Schema.Literals(SEVERITIES),
    title: Schema.String,
    message: Schema.String,
    tags: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  success: Schema.Struct({
    severity: Schema.Literals(SEVERITIES),
    requestId: Schema.String,
    status: Schema.Number,
  }),
  failure: NotifyToolFailure,
  dependencies: [NotificationService],
})

export const notifyToolkit = Toolkit.make(Notify)

export const notifyHandlers = notifyToolkit.toLayer({
  notify: (params) =>
    Effect.gen(function*() {
      const notifications = yield* NotificationService
      return yield* notifications
        .send({
          severity: params.severity,
          title: params.title,
          message: params.message,
          tags: params.tags,
        })
        .pipe(Effect.mapError(toFailure))
    }),
})
