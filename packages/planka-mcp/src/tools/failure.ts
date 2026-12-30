import { Schema } from "effect"
import type { PlankaError } from "../errors.js"

/** Declared tool-failure shape carried in MCP `isError` results. */
export class PlankaToolFailure extends Schema.Class<PlankaToolFailure>("planka-mcp/PlankaToolFailure")({
  kind: Schema.Literals(["auth_error", "transport_error", "api_error", "policy_denied"]),
  message: Schema.String,
}) {}

export const toFailure = (error: PlankaError): PlankaToolFailure => {
  switch (error._tag) {
    case "planka-mcp/PlankaAuthError":
      return new PlankaToolFailure({ kind: "auth_error", message: error.message })
    case "planka-mcp/PlankaTransportError":
      return new PlankaToolFailure({ kind: "transport_error", message: error.message })
    case "planka-mcp/PlankaApiError":
      return new PlankaToolFailure({ kind: "api_error", message: error.message })
    case "planka-mcp/PlankaPolicyError":
      return new PlankaToolFailure({ kind: "policy_denied", message: error.message })
  }
}
