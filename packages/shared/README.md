# shared

Browser-safe schemas, constants, and utilities shared by homelab frontends **and** backends —
the lowest layer of the monorepo's dependency stack. If a type or helper is needed on both sides
of the wire, it belongs here.

> **Note:** This README was written by AI. It was accurate against the codebase when written —
> treat it as a living document and fix it when it drifts.

## Directory layout

```
src/
├── constants.ts      # Cross-cutting constants
├── utils.ts          # Pure helpers
├── schemas/          # Shared Effect Schemas (incl. optionals helpers)
├── print-config/     # Print/layout configuration schemas + validation (resume site & server)
├── resume-content/   # Resume content model schemas (shared by resume UI and tailor services)
└── oidc/             # OIDC client stack (exported separately as "shared/oidc")
    ├── auth-service.ts  # AuthService: Effect service over oidc-client-ts (PKCE + refresh)
    ├── config.ts        # Client configuration + DEFAULT_OIDC_SCOPE
    ├── reachability.ts  # API reachability probe (tailscale-only endpoints from public sites)
    └── refresh.ts       # Token refresh handling

index.ts              # Barrel: Constants, PrintConfig, ResumeContent, Schemas, Utils
```

Two package exports:

- `shared` — the main barrel (namespace re-exports only, per house convention)
- `shared/oidc` — the OIDC client stack, kept separate because it depends on `oidc-client-ts`
  and browser globals; imported by `resume` (auth layer) and `homelab-frontend`

## Conventions

- **Browser-safe**: nothing here may import Node APIs. Node-only code belongs in
  `homelab-services-node`; runtime-agnostic service *definitions* belong in `homelab-services`.
- `Option<T>` over empty-string/null sentinels for absent values; `Data.TaggedError` for errors.
- Barrels use `export * as Namespace` — consumers write `import { Schemas } from "shared"`.

## Scripts

```sh
yarn workspace shared lint
yarn workspace shared typecheck
yarn workspace shared test
yarn workspace shared circular
```
