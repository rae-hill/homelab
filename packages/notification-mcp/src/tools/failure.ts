import { Schema } from "effect"
import type { NotificationError } from "../errors.js"

/**
 * The single declared tool-failure shape (proton-mail-mcp pattern): tool errors surface
 * as MCP `isError` results carrying this JSON payload, so the agent can tell
 * "credentials are wrong, do not retry" from "Pushover is down, retry later" — and knows
 * to fall back to the ask card when the page did not get through.
 */
export class NotifyToolFailure extends Schema.Class<NotifyToolFailure>("notification-mcp/NotifyToolFailure")({
  kind: Schema.Literals(["auth_error", "transport_error", "api_error"]),
  message: Schema.String,
}) {}

export const toFailure = (error: NotificationError): NotifyToolFailure => {
  switch (error._tag) {
    case "notification-mcp/NotificationAuthError":
      return new NotifyToolFailure({ kind: "auth_error", message: error.message })
    case "notification-mcp/NotificationTransportError":
      return new NotifyToolFailure({ kind: "transport_error", message: error.message })
    case "notification-mcp/NotificationApiError":
      return new NotifyToolFailure({ kind: "api_error", message: error.message })
  }
}
