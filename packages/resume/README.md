# resume

Rae Hill's resume / personal home page ([resume.rae-hill.dev](https://resume.rae-hill.dev)),
ported from the standalone `portfolio` repo into the monorepo.

> **Note:** This README was expanded by AI (the original sections are human-written). It was
> accurate against the codebase when written — treat it as a living document and fix it when it
> drifts.

## Stack

- [Vite](https://vite.dev) 8 (rolldown) CSR/SPA build with vendor chunk splitting
  (react / chakra / state / router groups — see `vite.config.ts`)
- [TanStack Router](https://tanstack.com/router) file-based routes in `src/routes/`
  (type-safe route tree generated into `src/routeTree.gen.ts` — never edit by hand; it is
  excluded from dprint and eslint)
- React 18 + [Redux Toolkit](https://redux-toolkit.js.org) (`src/state/print-config/` — the
  print/layout configuration slice, with `effect` Schema-based persistence validation)
- [Chakra UI](https://chakra-ui.com) 3 theming (`src/theme/`) + Emotion + next-themes color mode
- Effect 4 for all effectful work (API calls, auth, browser storage), bridged into Redux at the
  React boundary

## Directory layout

```
src/
├── routes/          # TanStack file routes: index, resume, oauth-callback, __root
├── state/
│   ├── print-config/  # Redux slice: print/layout configuration + persistence validation
│   ├── tailor/        # Redux slice: AI tailoring session state
│   ├── homelab/       # Effect ⇄ Redux bridge: OIDC auth (runtime.ts), remote print
│   │                  #   (print.ts), tailoring API calls (tailor.ts), cover-letter
│   │                  #   request/download (cover-letter.ts), hooks, slice
│   └── services.ts    # Browser service runtime (runBrowser) over homelab-services-browser
├── components/      # resume/, tailoring/ (incl. the Actions tab's cover-letter download),
│                    #   chakra/, ui/ + fabs, header, content editor, homelab-auth-button,
│                    #   resume-download
├── theme/           # Chakra 3 theme
├── hooks/ constants/ css/
├── env.ts           # Vite env (import.meta.env) → build-time config incl. `homelabEnv`
└── main.tsx prod-side-effects.ts util.ts
```

## How the monorepo's Effect services come together here

Resume is the fullest example of the frontend consumption pattern described in the root README:

- **Typed API client** — `state/homelab/print.ts`, `tailor.ts`, and `cover-letter.ts` call the
  backend through `HttpApiClient.make(Homelab.HomelabApi, …)` (the same typed client the e2e tests
  use), so remote printing, AI tailoring, and cover-letter generation are compile-time checked
  against `homelab-api`.
- **OIDC auth** — `shared/oidc` provides the `AuthService` layer (Kanidm authority, PKCE +
  refresh); `state/homelab/runtime.ts` builds and caches the auth layer, probes API reachability,
  and dispatches results into Redux. The whole integration stays dark when the API is
  unreachable (the site is public; the API is tailscale-only) or when `homelabEnv.enabled` is
  false at build time.
- **Browser-local services** — `state/services.ts` composes the `homelab-services-browser`
  layers (tailor entry store + preset snapshot) over `window.localStorage` behind a lazily built,
  cached layer, exposed as `runBrowser(program)`.
- **Shared schemas** — resume content and print-config types come from `shared`
  (`ResumeContent`, `PrintConfig`), the same schemas the server validates against.

Effects are always _composed_ as Effects; `Effect.runPromise` is only used at the React boundary
(provider / thunks), and results land in Redux via dispatches.

## Scripts

```sh
yarn workspace resume dev        # vite dev server
yarn workspace resume build      # production build → dist/
yarn workspace resume preview    # serve the production build locally
yarn workspace resume lint       # eslint (run via root `yarn lint` in CI)
yarn workspace resume typecheck  # tsc --noEmit
```

Homelab integration env vars (all public, baked into the bundle): `VITE_HOMELAB_API_URL`,
`VITE_OIDC_AUTHORITY`, `VITE_OIDC_CLIENT_ID`, plus `VITE_COMMIT_HASH` for the print footer
revision stamp.

## Deployment

GitHub Actions (`.github/workflows/resume-deploy.yml`) builds on pushes to `main` that touch
this package (or the lockfile), then publishes `dist/` via the official Pages actions
(`configure-pages` → `upload-pages-artifact` → `deploy-pages`), copying `index.html` →
`404.html` for SPA deep-link fallback. The custom domain `resume.rae-hill.dev` is carried by
`public/CNAME`. `resume-deploy-manual.yml` provides a `workflow_dispatch` redeploy.

## Docs

`docs/` contains the design/planning history carried over from the portfolio repo
(TanStack migration plan, print-config feature spec, effects & presets plan, dynamic
content plan).
