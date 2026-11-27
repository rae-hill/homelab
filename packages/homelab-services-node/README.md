# homelab-services-node

Node.js **implementations** of the service and config definitions declared in
[`homelab-services`](../homelab-services), plus the _shell aggregates_ that wire related layers
together. This is where the backend's dependency graph is composed; the only thing above it is
`homelab-server`'s `main.ts`.

> **Note:** This README was written by AI. It was accurate against the codebase when written —
> treat it as a living document and fix it when it drifts.

## Directory layout

```
src/
├── layers/     # One file per service: exports XxxServiceLive over a private Impl class
├── config/     # Config implementations (layers for Env, ApiKeyConfig, …)
├── schemas/    # Node-side schema helpers
├── shell/      # Domain aggregates: authentication, authorization, config, cover-letter,
│               #   crypto, printing, profile-payload, tailor
└── index.ts    # Barrel: `Layers` (per-service namespaces) and `Shell` (aggregates)

assets/typst/   # Committed Typst assets for cover-letter PDF rendering: templates/letter.typ,
                #   images/signature.PNG, vendor/letterloom-3.0.0 (imported BY PATH). Production
                #   resolves them via TYPST_ASSETS_DIR (systemd unit); e2e/dev default to the
                #   repo-relative path.
test-utils/     # Exported as "homelab-services-node/test-utils" for tests elsewhere
```

Notable dependencies: `puppeteer-core` (resume PDF printing), `sharp` (image processing),
`@turbodocx/html-to-docx` (DOCX rendering), `jose` (JWK/JWT handling),
`@myriaddreamin/typst-ts-node-compiler` (Typst → PDF cover-letter rendering).

## The implementation pattern

An implementation file exports a **Layer** and contains a **private Impl class** (never exported).

Without Effect dependencies — `Layer.succeed`, Impl class first:

```ts
class FooServiceImpl implements Services.FooService.FooServiceDef { … }

export const FooServiceLive = Layer.succeed(Services.FooService.FooService, new FooServiceImpl())
```

With dependencies — `Layer.effect`, layer first (yields deps), then the Impl class:

```ts
export const FooServiceLive = Layer.effect(
  Services.FooService.FooService,
  Effect.gen(function*() {
    const env = yield* Config.Env.Env
    const bar = yield* Services.BarService.BarService
    return new FooServiceImpl(env, bar)
  }),
)

class FooServiceImpl implements Services.FooService.FooServiceDef {
  constructor(
    private readonly env: typeof Config.Env.Env.Service,
    private readonly bar: typeof Services.BarService.BarService.Service,
  ) {}
  // methods use Effect.gen({ self: this }, …) when referencing `this`
}
```

Inter-layer dependencies are **not** wired inline with `Layer.provide` inside layer files — that
happens in the shell aggregates.

## Shell aggregates (`src/shell/`)

Each shell file composes the layers of one domain into an `Aggregate`, wiring dependencies with
`Layer.provide` (input only — consumed, not re-exposed) and `Layer.provideMerge` (input **and**
merged into the aggregate's output, so downstream consumers can `yield*` it):

```ts
// shell/authentication.ts
export const Aggregate = AuthenticationServiceLive.pipe(
  Layer.provide(OIDCAuthenticationServiceLive),
  Layer.provideMerge(ClaimCheckServiceLive),
  Layer.provideMerge(TokenIssuerServiceLive),
)
```

`shell/index.ts` re-exports them as namespaces (`Shell.Authentication`, `Shell.Authorization`,
`Shell.Config`, `Shell.CoverLetter`, `Shell.Crypto`, `Shell.Printing`, `Shell.ProfilePayload`,
`Shell.Tailor`), and `homelab-server/src/main.ts` provides them to the HTTP server layer. If a
handler needs a service that an aggregate deliberately does not expose, `main.ts` provides that
layer separately. `CoverLetter` carries the LLM generation pipeline (`layers/cover-letter/`:
exemplars, digest, validation), the Typst document renderer, and the listing-cleanup cache it
shares with `Tailor` — `main.ts` provides both aggregates with one shared AI-infra layer set
(`SharedAiInfra`) so they draw from a single quota budget.

## Scripts

```sh
yarn workspace homelab-services-node lint
yarn workspace homelab-services-node typecheck
yarn workspace homelab-services-node test
yarn workspace homelab-services-node circular
```

See the `effect-services` skill in `.opencode/skills/` for the full pattern reference, including
the vendored upstream sources under `repos/` used to verify library behavior.
