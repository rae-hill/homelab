import type { Effect } from "effect"
import { Context } from "effect"
import type { NotificationError } from "../errors.js"

/**
 * Severity ladder for owner-facing notifications. The single knob agents choose; the
 * interpreter owns the rest of the delivery policy:
 *
 * - `low`       Pushover priority -1 (quiet; no sound, respects quiet hours)
 * - `normal`    Pushover priority  0 (a decision is needed; default sound)
 * - `high`      Pushover priority  1 (time-sensitive; bypasses quiet hours, high-prio sound)
 * - `emergency` Pushover priority  2 (production-down class; REPEATS until acknowledged —
 *               sent with `retry`/`expire` so Pushover re-alerts when the owner sleeps
 *               through it)
 */
export const SEVERITIES = ["low", "normal", "high", "emergency"] as const

export type Severity = (typeof SEVERITIES)[number]

export interface NotifyInput {
  /** How loudly to page. See Severity. */
  readonly severity: Severity
  /** Short subject line (Pushover title; ~60 chars display comfortably). */
  readonly title: string
  /** One-to-few-line context: what is about to happen / what decision is needed. */
  readonly message: string
  /** Optional tags appended to the message for later search/automation. */
  readonly tags?: ReadonlyArray<string> | undefined
  /** Optional Pushover device name to target (omit = every registered device). */
  readonly device?: string | undefined
}

/** What Pushover accepted, surfaced back to the agent for correlation/debugging. */
export interface NotifyReceipt {
  readonly severity: Severity
  /** Pushover's `request` identifier — quote it when reporting delivery problems. */
  readonly requestId: string
  /** Echo of the API status line ("1" on success). */
  readonly status: number
}

/**
 * The capability: send one owner-facing notification. Implementations are responsible
 * for credential resolution, retry, and any transport detail; callers only ever see
 * NotifyInput → NotifyReceipt | NotificationError.
 */
export interface NotificationServiceDef {
  readonly send: (input: NotifyInput) => Effect.Effect<NotifyReceipt, NotificationError>
}

export class NotificationService extends Context.Service<NotificationService, NotificationServiceDef>()(
  "notification-mcp/NotificationService",
) {}
