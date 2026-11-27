# homelab-api

The **HTTP API contract** for the homelab backend: Effect `HttpApi` endpoint definitions shared by
the server (which implements them) and every frontend (which calls them through a type-safe
client). Contains no handlers and no runtime — pure definitions, schemas by reference.

> **Note:** This README was written by AI. It was accurate against the codebase when written —
> treat it as a living document and fix it when it drifts.

## Endpoint groups

```
src/homelab/
├── cert/           # Client certificate enrollment/profiles (step-ca backed)
├── mobile-config/  # Apple MDM / mobileconfig profile generation (wifi, dns, ethernet, eap)
├── oauth/          # OAuth/OIDC flows (token exchange, DPoP)
├── resume/         # Resume content, tailoring, cover letters, and printing
├── status/         # Health + self endpoints
├── well-known/     # .well-known discovery documents
└── index.ts        # HomelabApi = HttpApi.make("homelab").add(CertApi).add(…)
```

Each group is an `HttpApiGroup`; `src/index.ts` exports the aggregated `Homelab.HomelabApi` plus
per-group namespaces (`StatusEndpoints`, `CertEndpoints`, …).

## The endpoint pattern

One file per endpoint (e.g. `status/health.ts`):

```ts
export const URI = "Status_Health" satisfies ResourceURIs.ResourceURIs
export type URI = typeof URI

export const HealthEndpoint = HttpApiEndpoint.get("health", "/status/health", {
  success: Schemas.Health.HealthResponseSchema,
  error: [
    ApiErrors.HttpApiEncodeError,
    ApiErrors.AuthorizationError,
    ApiErrors.AuthenticationError,
  ],
  headers: Schemas.Token.TokenHeaders,
}).middleware(Middleware.AuthMiddleware)

export type HealthEndpointHandlerArgs = Types.Simplify<HttpApiEndpoint.Request<HealthEndpoint>>

declare module "homelab-services/resource-uris" {
  interface URIToParams {
    [URI]: HealthEndpointHandlerArgs
  }
}
```

Key pieces:

- **Schemas, errors, middleware** come from `homelab-services` — never redefined here.
- **`URI`** registers the endpoint in the fine-grained authorization map (`URIToParams`);
  server handlers pass it to `AuthorizationService.canView(identity, URI, args)` so authorization
  is checked per endpoint with fully typed params.
- **`HandlerArgs`** is the exact type server handlers receive, keeping definition and
  implementation in lockstep.

## Consumers

- **`homelab-server`** builds `HttpApiBuilder.layer(Homelab.HomelabApi, { openapiPath: "/openapi.json" })`
  and provides a handler layer per group; Swagger UI ships alongside.
- **Frontends** (`homelab-frontend`, `resume`) create a typed client from the same definition:

  ```ts
  const client = yield * HttpApiClient.make(Homelab.HomelabApi, { baseUrl: apiBaseUrl })
  ```

  Requests, responses, and errors are compile-time checked against the contract — a schema change
  here breaks non-conforming callers at typecheck time.

## Adding an endpoint

Follow the `adding-endpoints` skill in `.opencode/skills/` and
`docs/adding-new-homelab-endpoint.md`: schemas first (`homelab-services`/`shared`), then the
endpoint definition here, then the handler + unit test in `homelab-server`, then an e2e test in
`homelab-e2e-tests`.

## Scripts

```sh
yarn workspace homelab-api lint
yarn workspace homelab-api typecheck
yarn workspace homelab-api circular
```
