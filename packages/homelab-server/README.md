# homelab-server

The homelab backend **runtime**: an Effect `HttpApi` server that implements the endpoints defined
in [`homelab-api`](../homelab-api) with handlers, composes the service layers from
[`homelab-services-node`](../homelab-services-node), and wires up OTel tracing, structured
logging, and Swagger. This is the composition root of the backend — every layer meets here.

> **Note:** This README was written by AI. It was accurate against the codebase when written —
> treat it as a living document and fix it when it drifts.

## Directory layout

```
src/
├── main.ts       # Composition root: HttpRouter.serve over ApiLive + all shell aggregates
├── api.ts        # HttpApiBuilder.layer(Homelab.HomelabApi) + handler/middleware/CORS layers
├── server.ts     # HttpServerLive (port from env)
├── env.ts        # EnvLive: process env → typed config
├── logger.ts     # Structured logging layer
├── otel.ts       # OpenTelemetry tracing/metrics/logs export (OTLP gRPC → Alloy → Tempo)
├── uuids.ts      # ProfileUuidConfigLive
├── handlers/     # One directory per API group: cert/, mobile-config/, oauth/, resume/,
│                 #   status/, well-known/ — each exports a <Group>ApiLive handler layer
└── middleware/   # Server-side middleware implementations (auth, basic auth)

test/ test-utils/ # Unit tests and helpers; handlers have colocated unit tests
rolldown.config.js # Bundles to dist/bundle/main.js for Nix deployment
```

## How it comes together

`api.ts` builds the API layer from the `homelab-api` definition:

```ts
export const ApiLive = HttpApiBuilder.layer(Homelab.HomelabApi, { openapiPath: "/openapi.json" })
  .pipe(
    Layer.provide(CertApiLive),
    Layer.provide(MobileConfigApiLive),
    // … one handler layer per endpoint group
    Layer.provide(AuthMiddlewareLive),
    Layer.provide(BasicAuthMiddlewareLive),
    Layer.provide(HttpRouter.cors()),
  )
```

`main.ts` then serves it with everything else provided:

- `Shell.<Domain>.Aggregate` for every domain (Authentication, Authorization, Config,
  CoverLetter, Crypto, Printing, ProfilePayload, Tailor) — the aggregates from
  `homelab-services-node`
- `SharedAiInfra` — `Tailor` and `CoverLetter` are merged and provided with one shared set of
  AI-infra layers (tailor quota + listing-cleanup cache), so both features draw from a single
  quota budget and reuse listing-cleanup results between tailor → cover-letter calls
- Individual layers the aggregates deliberately don't expose (`CertificateServiceLive`,
  `UuidServiceLive`, …)
- Platform layers: Node file system/path/runtime, filtered `FetchHttpClient`, `HttpServerLive`
- `LoggerLive`, `OtelLive`, Swagger, and per-request server spans (`HttpMiddleware.tracer`) so
  Tempo traces get a resolving root even without an inbound `traceparent`

## Handler pattern

Handlers are thin — authenticate (middleware), authorize (fine-grained), delegate (services):

```ts
export const handleHealth = Effect.fn("handleHealth")(function*(
  args: Homelab.StatusEndpoints.Health.HealthEndpointHandlerArgs,
) {
  const identity = yield* Middleware.CurrentIdentity
  yield* Services.AuthorizationService.canView(identity, "Status_Health", args)
  return yield* /* …service calls… */
})
```

The `URI` string (`"Status_Health"`) and the `HandlerArgs` type both come from the endpoint
definition in `homelab-api`, so authorization params are compile-time checked per endpoint.
Business logic lives in services, never in handlers.

## Running

```sh
yarn workspace homelab-server dev     # tsx watch with .env-local
yarn workspace homelab-server build   # rolldown bundle → dist/bundle/main.js
yarn workspace homelab-server serve   # dotenvx + node dist/bundle/main.js
yarn workspace homelab-server test    # vitest unit tests
```

Deployment: the rolldown bundle is packaged as a NixOS systemd service
(`nix-config/modules/homelab/homelab-api/`); see `docs/nix-nodejs-services.md`. End-to-end
coverage lives in [`homelab-e2e-tests`](../homelab-e2e-tests) — run it with the devshell `e2e`
command, never by hand-rolling a server.

## Adding an endpoint

See the `adding-endpoints` skill in `.opencode/skills/` and `docs/adding-new-homelab-endpoint.md`:
define schemas + endpoint in `homelab-services`/`homelab-api` first, then add the handler and its
unit test here.
