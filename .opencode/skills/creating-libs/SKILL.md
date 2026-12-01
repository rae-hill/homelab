---
name: creating-libs
description: Stand up a new publishable library under lib/; questions on npm publishing (@rae-hill/*), semantic-release/multi-semantic-release releases with OIDC Trusted Publishing + provenance, TypeDoc/RsPress docs, or RsLib ESM builds for libs.
---

# Creating a New Publishable Library (`lib/*`)

Scaffold a new publishable ESM-only library under `lib/` from the canonical template at `lib/scratch`. See `docs/npm-lib-publishing-plan.md` for design rationale.

## Overview

| Aspect   | Detail                                                                                                                           |
| -------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Location | `lib/<name>` → publishes to npm as `@rae-hill/<name>`                                                                            |
| Build    | **RsLib** bundleless ESM + `.d.ts` into `dist/` (publint + arethetypeswrong on every build)                                      |
| Types    | Solution tsconfig pattern: `tsconfig.json` (references src + test)                                                               |
| Tests    | **Vitest** (merges `../../vitest.shared.js`)                                                                                     |
| Linting  | Root `eslint.config.mjs`; ignores `dist`, `doc_build`, `docs`, `yarn/**`                                                         |
| Docs     | **TypeDoc** → committed markdown in `docs/v<major>.<minor>/`; **RsPress v2** → gitignored HTML in `doc_build/`                   |
| Releases | **multi-semantic-release** per lib → `yarn npm publish` via **OIDC Trusted Publishing** + **provenance** (no NPM_TOKEN anywhere) |
| Version  | Starts `0.1.0`; thereon owned entirely by semantic-release                                                                       |

`packages/*` = private apps (never published). `lib/*` = publishable libs.

## Step-by-step Scaffold Recipe

For `<name>`, create these files under `lib/<name>/`:

### Files (with key content changes)

```
lib/<name>/
├── src/index.ts                    # TSDoc @packageDocumentation header + functions
├── test/<name>.test.ts             # vitest tests
├── package.json                    # name @rae-hill/<name>; version 0.1.0; description changed; export paths unchanged
├── rslib.config.ts                 # COPY VERBATIM from lib/scratch (TODO about generate-exports stays)
├── typedoc.json                    # COPY; update the sourceLinkTemplate path segment to lib/<name>/src
│                                   #   (entryPoints: ["src/index.ts"]; disableGit+template keep docs byte-identical
│                                   #   across worktrees/main/CI — see the Docs note below)
├── rspress.config.ts               # title: "@rae-hill/<name>" (rest verbatim)
├── tsconfig.json                   # solution file; references tsconfig.src.json + tsconfig.test.json
├── tsconfig.src.json               # COPY VERBATIM (extends ../../tsconfig.base.json; include src)
├── tsconfig.test.json              # COPY VERBATIM (includes src + test; types node)
├── tsconfig.rslib.json             # COPY VERBATIM — the dts source project for RsLib (declarationDir dist);
│                                   #   tsconfig.json is the solution file (include: []) and would emit nothing
├── eslint.config.mjs               # COPY VERBATIM (two-liner re-exporting the root eslint.config.mjs)
├── vitest.config.ts                # COPY VERBATIM (mergeConfig(shared))
├── release.config.js               # one-liner re-export of root release config (verbatim)
├── README.md                       # title + examples updated for <name>
└── LICENSE                         # COPY VERBATIM from lib/scratch/LICENSE (MIT rae-hill)
```

**File-specific notes:**

- **package.json**: Change `name` to `@rae-hill/<name>`, update `version` to `0.1.0`, write a one-line `description`, update `repository.directory` to `lib/<name>`, change `repository.url` to `git+https://github.com/rae-hill/homelab.git`. All other fields (exports, publishConfig.exports, devDependencies, scripts) copy verbatim.
- **src/index.ts**: Start with JSDoc `@packageDocumentation` block. Each exported function gets full TSDoc: `@param`, `@returns`, `@example` with `import { ... } from "@rae-hill/<name>"`.
- **test/<name>.test.ts**: Import from `../src/<name>.js` (extension required in ESM). Group tests by describe block per exported function.
- **release.config.js**: Copy verbatim — it's just `export { default } from "../../release.config.js"`.
- **README.md**: Update title, usage import example, development commands referencing `@rae-hill/<name>`.
- **LICENSE**: Copy verbatim from `lib/scratch/LICENSE`. No modification.

**⚠ VERSION WARNING:** Starter version is `0.1.0`. After merging the scaffold, NEVER hand-edit `version` again — semantic-release owns versions exclusively. Never hand-tag except the initial baseline bootstrap tag below.

## Hard Rules

| Rule                                      | Rationale                                                                                            |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| **ESM-only**                              | `"type": "module"`, `.js` extensions in imports                                                      |
| **`workspace:^` for lib→lib deps**        | Yarn links locally, rewrites to `^<version>` at pack time; plain semver flips to registry resolution |
| **Never depend on `packages/*`**          | Private app territory; must not pull in apps                                                         |
| **`publishConfig.provenance: true`**      | Sigstore provenance on `yarn npm publish`                                                            |
| **`repository.url` exact match**          | Provenance verification rejects mismatched URLs (`git+https://github.com/rae-hill/homelab.git`)      |
| **`repository.directory` = `lib/<name>`** | Provenance requires matching directory                                                               |
| **`files: ["dist"]`**                     | Berry includes README/LICENSE automatically                                                          |
| **`yarn npm publish` only**               | Applies publishConfig.swap + workspace rewrite; `npm publish` does neither                           |

## Registration

**None needed.** Root workspaces glob `lib/*`, release workflow gates use the root scripts
`typecheck:libs`/`lint:libs`/`test:libs` (`yarn workspaces foreach --include '@rae-hill/*'`), and
MSR discovers non-private workspaces automatically. Do NOT add to root `tsconfig.build.json` —
libs typecheck via their own solution tsconfigs through repo-wide `yarn typecheck`.

## Docs Workflow

| Command          | Effect                                      | Output                              | Git status    |
| ---------------- | ------------------------------------------- | ----------------------------------- | ------------- |
| `yarn docs`      | TypeDoc via `scripts/typedoc-versioned.mjs` | Markdown → `docs/v<major>.<minor>/` | **COMMITTED** |
| `yarn docs:dev`  | RsPress live-reload server                  | HTML → `doc_build/`                 | gitignored    |
| `yarn docs:site` | RsPress static build                        | HTML → `doc_build/`                 | gitignored    |

`typedoc-versioned.mjs` reads `package.json` version for output folder. RsPress `multiVersion` scans `docs/` at config time — new minor folders auto-appear in the dropdown without config churn. `_meta.json` per version controls sidebars. HTML is never committed.

**Source links are environment-independent (do not remove these keys).** TypeDoc normally infers GitHub source links from git, but its repo discovery `stat()`s `.git` and requires a _directory_ — in linked worktrees (every agent worktree) `.git` is a gitlink file, so `Defined in:` renders as plain text there while the main checkout and CI (`actions/checkout`) render links: regenerated docs flip-flopped by generation site. Each lib's typedoc.json therefore pins link output: `"disableGit": true` + `"gitRevision": "main"` + explicit `"sourceLinkTemplate"` (`.../blob/{gitRevision}/lib/<name>/src/{path}#L{line}` — `{path}` is relative to the entry points' common directory, i.e. `src/`). Regeneration is byte-identical in every environment.

**Pre-commit hook** (`libRefresh` in `lint-staged.config.js`) runs build + docs and stages docs when staged files touch `lib/<name>/{src,test,**}` or `{package.json,typedoc.json,rslib.config.ts,rspress.config.ts,vitest.config.ts}`. Human commits rely on this. **Agents with `--no-verify` MUST manually run both steps and `git add lib/<name>/docs` before committing.**

## Release Mechanics

| Conventional commit | Bump at 0.x                                                                                 | Bump at ≥1.x |
| ------------------- | ------------------------------------------------------------------------------------------- | ------------ |
| `fix:`, `perf:`     | patch                                                                                       | patch        |
| `feat:`             | minor                                                                                       | minor        |
| `BREAKING CHANGE:`  | **minor** — 0.x policy (custom `releaseRules`; a deliberate 1.0 = edit `release.config.js`) | major        |
| Non-conventional    | No release                                                                                  | No release   |

Per-lib artifacts: CHANGELOG.md, GitHub Release, release commit pushed back to `main`, tag
`@rae-hill/<name>@<version>` (MSR default `${name}@${version}` — no `v`; confirm in the dry-run
log). Workflow triggers on push to `main` touching `lib/**`, `release.config.js`,
`typedoc-versioned.mjs`, `release.yml`, or `.github/actions/setup/**`; since 2026-11-30 also
`packages/**` and `release-packages.config.js` — the workflow's second step versions the private
`packages/*` (tags + changelogs, never published). Gates:
`yarn typecheck:libs` → `lint:libs` → `test:libs` → `yarn release` → `yarn release:packages`.

### First-Release Bootstrap

1. Scaffold with version `0.1.0`; merge to main.
2. Run `scripts/bootstrap-release-tags.sh --apply` and push exactly the tags it prints (it tags
   every untagged workspace — libs AND `packages/*` — at its current manifest version). Without a
   baseline tag, semantic-release's first release is a hardcoded **1.0.0** regardless of
   package.json; with it, prior history is ignored and later commits bump from 0.x as expected.
3. The first conventional commit touching `lib/<name>` releases via CI: `fix:` → 0.1.1,
   `feat:`/`BREAKING CHANGE:` → 0.2.0 (0.x policy: breaking bumps minor).

**Trusted Publishing scope level** (npmjs.com → `@rae-hill` scope → Settings → Trusted Publisher → `rae-hill/homelab/release.yml`). Covers all future libs. If unavailable during bootstrap, add per-package entries individually after each package exists. Must succeed within **2 days** of TP config creation or it expires.

**Manual / first-publish alternative** — `scripts/manual-release.sh <name> --auth token`: token-auth publish for the bootstrap case (plan doc Path 2); first version ships WITHOUT provenance (the script temporarily removes `publishConfig.provenance`, which overrides every env setting and makes yarn hard-fail — YN0091 — outside CI; trap-restored byte-exact). Same script: `--dry-run` (full pipeline, no upload, no auth needed), `--pack-test` (manifest inspection: `workspace:` rewriting + `publishConfig.exports` swap + contents), `--staged` (registry-side staging; needs yarn > 4.14.1 — the repo pins 4.19.0), `--auth oidc` (CI env preflight). Prints the post-publish checklist (baseline tag, TP within 2 days). Details in the script header.

## Validation Checklist

Run from repo root **inside the devshell**:

```sh
yarn install
yarn typecheck:libs && yarn lint:libs && yarn test:libs   # or the per-workspace equivalents
yarn workspace @rae-hill/<name> build           # dist/ created; publint + arethetypeswrong pass?
yarn workspace @rae-hill/<name> docs            # check docs/v0.1/*.md exists
# Inspect the exact publish artifact (manifest swap + file list):
(cd lib/<name> && yarn pack --out /tmp/<name>.tgz && tar -xzOf /tmp/<name>.tgz package/package.json)
#   → exports must show dist paths; files ["dist"]; README/LICENSE present
scripts/manual-release.sh <name> --pack-test    # automates build + the pack inspection above
yarn release --dry-run                          # only this lib listed; private packages skipped
```

After `yarn.lock` changes: update the four `fetchYarnBerryDeps` sites (one shared hash) per the `nix-hashes` skill.

## Gotchas

- **npm age gate** (5-day): Blocks installing versions published < 5 days ago. Pin older patches if blocked.
- **RsLib `generate-exports`** needs @rslib/core ≥ 1.1.0 stable. Hand-written blocks remain. Once available, uncomment `exports: { source: true }` and DELETE handwritten exports/publishConfig.exports.
- **Never `npm publish`**: Doesn't apply publishConfig.swap or workspace rewrite. Always `yarn npm publish`.
- **Semantic-release owns versions**: Never hand-edit `version` or create tags (except bootstrap `@v0.0.0`).
- **Provenance needs public repo**: Private repos make provenance impossible.
- **Lockfile stability**: Version bumps don't dirty `yarn.lock` (Berry lockfiles don't record workspace versions).
- **Local dry-run caveats**: `yarn npm publish --dry-run` FAILS locally whenever
  `publishConfig.provenance` is set (berry refuses provenance outside GHA/GitLab CI, and
  `--no-provenance` does not override `publishConfig`). Use `yarn pack` + tarball inspection for
  local validation. `yarn release --dry-run` on a detached HEAD or non-`main` branch exits early
  with "triggered on the branch undefined"/"behind the remote" — expected; CI checkouts are on
  main and pass these checks.
- **attw ESM-only carve-out**: `ignoreResolutions: ["node10", "node16-cjs"]` in rslib.config.ts is
  deliberate (ESM-only packages legitimately fail those modes); genuine node16-esm/bundler
  failures still fail the build. Do not widen the ignore list casually.
- **Devshell specifics**: `corepack` is provided by the flake devshell (stripped-shims wrapper) —
  rsbuild-plugin-arethetypeswrong spawns `corepack yarn pack` and fails without it. Bare shells
  have no node/yarn at all; always work inside `nix develop`.
- **Commit-message hazard**: never quote `BREAKING CHANGE` in a non-breaking commit's body — the
  conventional parser matches the bare phrase (no colon needed), the commit analyzes as breaking,
  and the 0.x policy turns it into a MINOR release. Observed live: `61f2f92012` (`fix(scratch):`)
  described the old README's "BREAKING CHANGE -> major" claim and released 0.2.0 instead of 0.1.1.
- **CI has no Nix tools**: the root `postinstall` (`yarn-berry-fetcher` → missing-hashes.json) is
  guarded to no-op when the tool is absent. Any yarn command run after a manifest edit (e.g. the
  release prepare's `yarn version`) triggers an install freshness pass that executes workspace
  build scripts — an unguarded postinstall killed release prepares with
  `YN0009: root-workspace couldn't be built` (CI installs use `--mode=skip-build`, so root's
  scripts had "never been built").
