import type { Severity } from "./services/notification.js"

/**
 * The severity → Pushover delivery policy, in ONE pure place so the mapping is testable
 * without an HTTP server and greppable when Pushover's API changes.
 *
 * Pushover priorities (https://pushover.net/api#priority):
 *  -2 lowest (no notification, badge only), -1 quiet (no sound/vibration),
 *   0 normal (respects quiet hours), 1 high (bypasses quiet hours), 2 emergency
 *   (REQUIRES `retry` + `expire`; repeats until the user acknowledges).
 *
 * Mapping rationale:
 *  - low:       -1 — informational; do not buzz her phone at night.
 *  - normal:     0 — the everyday "decision needed" page (the ask-card companion).
 *  - high:       1 — time-sensitive; must land even during quiet hours.
 *  - emergency:  2 — production-down class. `retry` 60s / `expire` 3600s: Pushover
 *                 re-alerts every minute for up to an hour until acknowledged. A crash
 *                 nobody sees is worthless — this is the ack-required tier.
 *
 * Sounds are the built-in Pushover tones (no custom app sounds to provision):
 *  - low       "none"       (quiet tier sends no sound)
 *  - normal    "pushover"   (Pushover's default tone)
 *  - high      "siren"
 *  - emergency "persistent" (the loudest built-in; paired with the 60s repeat)
 */
export interface DeliveryPlan {
  readonly priority: -1 | 0 | 1 | 2
  readonly sound: string
  /** Emergency only: seconds between re-alerts (Pushover minimum is 30). */
  readonly retry?: number | undefined
  /** Emergency only: seconds until Pushover stops retrying (max 10800). */
  readonly expire?: number | undefined
}

/** Emergency re-alert cadence: every 60s, for up to 1 hour, until acknowledged. */
export const EMERGENCY_RETRY_SECONDS = 60
export const EMERGENCY_EXPIRE_SECONDS = 3600

const PLANS: Record<Severity, DeliveryPlan> = {
  low: { priority: -1, sound: "none" },
  normal: { priority: 0, sound: "pushover" },
  high: { priority: 1, sound: "siren" },
  emergency: {
    priority: 2,
    sound: "persistent",
    retry: EMERGENCY_RETRY_SECONDS,
    expire: EMERGENCY_EXPIRE_SECONDS,
  },
}

export const planFor = (severity: Severity): DeliveryPlan => PLANS[severity]

/**
 * Append tags to the message body in a stable, greppable form. Pushover has no tag
 * field; tags are appended as `#hashtag` tokens (the notification-service convention),
 * normalized to a conservative alphabet (`[A-Za-z0-9_-]`) with runs collapsed, so a
 * hostile or sloppy tag (`../`, newlines, spaces) can never carry structure into the body.
 */
export const composeMessage = (message: string, tags: ReadonlyArray<string> | undefined): string => {
  if (tags === undefined || tags.length === 0) return message
  const normalized = tags
    .map((tag) =>
      tag
        .trim()
        .replace(/[^A-Za-z0-9_-]+/g, "-")
        .replace(/-{2,}/g, "-")
        .replace(/^-|-$/g, "")
    )
    .filter((tag) => tag.length > 0)
  if (normalized.length === 0) return message
  return `${message}\n\n${normalized.map((tag) => `#${tag}`).join(" ")}`
}
