/**
 * Shared semantic-release configuration for all publishable libraries (lib/*).
 *
 * Executed per-project by @anolilab/multi-semantic-release (`yarn release`):
 * one semantic-release run per non-private workspace under lib/*, with cwd set
 * to the package directory and commit analysis scoped to commits touching that
 * package's path. Tags are per-package (MSR default `${name}@${version}`, e.g.
 * `@rae-hill/scratch@0.1.0`).
 *
 * Version bumping does NOT use @semantic-release/npm (removed 2026-11-30): its
 * prepare step shells out to `npm version`, and npm ≥ 8.5 treats a workspace
 * dir inside a `workspaces` root as an implicit workspace, reifying the WHOLE
 * monorepo — which dies on Yarn's `workspace:*` protocol deps
 * (EUNSUPPORTEDPROTOCOL, observed in CI). The bump instead rides
 * @semantic-release/exec below: `yarn version <v> --immediate` is idempotent
 * (same-version = no-op success), touches only the workspace's own
 * package.json, and never churns yarn.lock. MSR also writes the new version
 * into the manifest itself during prepare, so the exec is belt-and-braces.
 *
 * 0.x policy: libs stay on 0.x until a deliberate 1.0 decision — the custom
 * releaseRules map BREAKING CHANGE commits to `minor` (semrel's default is
 * major → 1.0.0). Going 1.0 someday = change `zeroMajorReleaseRules`.
 * First releases need baseline tags (`scripts/bootstrap-release-tags.sh`):
 * with no reachable `<name>@<version>` tag, semantic-release unconditionally
 * starts at its hardcoded FIRST_RELEASE 1.0.0, ignoring package.json.
 *
 * Publishing is `yarn npm publish` via @semantic-release/exec, because yarn
 * berry:
 *   - applies publishConfig.exports overrides to the packed manifest
 *     (npm does not — its publishConfig only carries registry-side config),
 *   - rewrites `workspace:` protocol deps to real semver ranges,
 *   - does OIDC trusted publishing + sigstore provenance natively
 *     (GITHUB_ACTIONS + id-token: write; no npm token exists anywhere),
 *   - supports --staged (registry-side staged publishing; yarn ≥ 4.15, the
 *     repo pins 4.19.0).
 *
 * MSR-level knobs live in the root package.json "multi-release" key —
 * notably `deps.bump: "ignore"` so MSR never rewrites `workspace:` ranges
 * (yarn pack does the publish-time rewrite; see docs/npm-lib-publishing-plan.md).
 */

// 0.x version policy, shared with release-packages.config.js: conventional
// commits; breaking changes bump MINOR while on 0.x. Rules match in order and
// unmatched commits fall through to commit-analyzer's defaults (which ignore
// docs/chore/etc.), so this list only needs the types we release on.
export const zeroMajorReleaseRules = [
  { breaking: true, release: "minor" },
  { revert: true, release: "patch" },
  { type: "feat", release: "minor" },
  { type: "fix", release: "patch" },
  { type: "perf", release: "patch" },
]

export default {
  branches: ["main"],
  plugins: [
    ["@semantic-release/commit-analyzer", { releaseRules: zeroMajorReleaseRules }],
    "@semantic-release/release-notes-generator",
    // Per-library CHANGELOG.md.
    "@semantic-release/changelog",
    [
      "@semantic-release/exec",
      {
        // Bump the manifest FIRST — `yarn docs` derives the versioned output
        // folder (docs/v<major>.<minor>/) from it — then rebuild dist/ (RsLib,
        // incl. publint + arethetypeswrong) and regenerate the TypeDoc
        // markdown so the release commit carries matching artifacts.
        prepareCmd: "yarn version ${nextRelease.version} --immediate && yarn build && yarn docs",
        // OIDC trusted publishing; provenance via publishConfig.provenance
        // (the flag is belt-and-braces). --tolerate-republish keeps reruns
        // idempotent; --staged holds the version for approval on npmjs.com.
        // `yarn npm publish` has no --registry flag: the registry comes from
        // config/env, so pin npmjs.org via YARN_NPM_REGISTRY_SERVER (berry
        // defaults to the registry.yarnpkg.com alias — same backend, but the
        // OIDC audience and trusted-publisher config are npmjs.org-native).
        publishCmd:
          "YARN_NPM_REGISTRY_SERVER=https://registry.npmjs.org/ yarn npm publish --access public --provenance --tolerate-republish --staged",
      },
    ],
    // Commit bump + changelog + regenerated docs back to main. GITHUB_TOKEN
    // pushes never re-trigger workflows, so this cannot recurse.
    [
      "@semantic-release/git",
      {
        assets: ["package.json", "CHANGELOG.md", "docs"],
      },
    ],
    // GitHub Release with generated notes + issue/PR comments.
    "@semantic-release/github",
  ],
}
