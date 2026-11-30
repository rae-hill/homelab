/**
 * semantic-release configuration for the PRIVATE app workspaces (packages/*).
 *
 * Same machinery as the libs (release.config.js) — per-workspace commit
 * analysis, CHANGELOG.md, version bump, `<name>@<version>` tag, release
 * commit pushed back to main, GitHub Release — with everything
 * publish-related removed: these packages are `"private": true` and are
 * NEVER published to npm. Versioning them keeps deployed artifacts
 * traceable (the Nix derivations read these versions from the manifests)
 * and gives each app its own changelog and tags.
 *
 * Run via `yarn release:packages` — multi-semantic-release with
 * --no-ignore-private and lib/** ignored — invoked by release.yml after the
 * libs step. Shares the 0.x policy (breaking → minor) with the libs.
 *
 * Requires baseline tags before the first run, like every semrel workspace:
 * `scripts/bootstrap-release-tags.sh` (untagged first release = hardcoded
 * 1.0.0). The version bump is MSR's own manifest write plus the idempotent
 * `yarn version` exec below (see release.config.js for why npm's plugin is
 * not used anywhere in this repo).
 */
import { zeroMajorReleaseRules } from "./release.config.js"

export default {
  branches: ["main"],
  plugins: [
    ["@semantic-release/commit-analyzer", { releaseRules: zeroMajorReleaseRules }],
    "@semantic-release/release-notes-generator",
    "@semantic-release/changelog",
    [
      "@semantic-release/exec",
      {
        // Idempotent belt-and-braces over MSR's own manifest write. No build
        // or docs steps here — packages are built by their Nix derivations.
        prepareCmd: "yarn version ${nextRelease.version} --immediate",
      },
    ],
    [
      "@semantic-release/git",
      {
        assets: ["package.json", "CHANGELOG.md"],
      },
    ],
    "@semantic-release/github",
  ],
}
