# homelab-e2e-tests

End-to-end tests for the homelab HTTP API. The suite runs against a **real** `homelab-server`
bundle (built with rolldown and booted by the runner), so it covers the whole stack: routing,
middleware, auth (OIDC + DPoP), handlers, services, and serialization.

> **Note:** This README was written by AI. It was accurate against the codebase when written —
> treat it as a living document and fix it when it drifts.

## Layout

```
src/
├── authentication.test.ts  # Cross-cutting auth tests
├── cert/ mobile-config/ oauth/ resume/ status/ well-known/
│                           # One directory per homelab-api endpoint group — mirrors
│                           # packages/homelab-api/src/homelab/ and homelab-server handlers
test-utils/
├── api-client.ts       # Typed HttpApiClient over homelab-api (same client frontends use)
├── access-tokens.ts    # Test token minting
├── dpop-tokens.ts      # DPoP-bound token helpers
├── testing-layer.ts    # Effect layer with test overrides
└── utils.ts
```

## Running

Use the devshell `e2e` command (wraps `scripts/e2e.sh`) — **do not hand-roll backend servers**:

```sh
e2e                 # full suite
e2e src/resume      # args pass through to vitest as test-file filters
```

The runner:

1. Bootstraps machine-local fixture secrets (secretspec, profile `e2e`, freshly generated —
   nothing stored; `scripts/stage-e2e-secrets.mjs`)
2. Builds the `homelab-server` rolldown bundle
3. Starts its own server on **:54328** and waits for readiness
4. Runs vitest, then kills the server; server logs land in `.e2e-log-dump.txt`

The live resume-print success test only runs where `CHROME_EXECUTABLE` is set (the devshell
provides it; CI skips it). The live cover-letter test is opt-in the same way
(`RUN_COVER_LETTER_LIVE=1` — it makes real, paid OpenRouter calls); the runner exports
`TYPST_ASSETS_DIR` from the repo root so the Typst renderer finds the committed assets. CI has no
Nix and falls back to the staging script's self-generation of fixtures. For watch-mode development
of the server itself, `seed-secrets` stages the same fixtures under the `development` profile.

## Conventions

- New endpoints get e2e coverage in the matching `src/<group>/` directory as part of the
  `adding-endpoints` workflow (see `.opencode/skills/adding-endpoints` and
  `docs/adding-new-homelab-endpoint.md`).
- Tests build requests through the typed `homelab-api` client, so contract drift fails here too.
- This package is private (never published) and has no build step of its own.

## Scripts

```sh
yarn workspace homelab-e2e-tests lint
yarn workspace homelab-e2e-tests typecheck
yarn workspace homelab-e2e-tests test:e2e        # vitest run (assumes a server — prefer `e2e`)
yarn workspace homelab-e2e-tests test:e2e:watch
```
