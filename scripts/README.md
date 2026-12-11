# scripts/

Dev and CI helpers. Each script is self-documenting — its header comment carries usage and
rationale; this index is just a map.

> **Note:** This README was written by AI. It was accurate against the codebase when written —
> treat it as a living document and fix it when it drifts.

| Script                      | What it does                                                                                                                                                                                                                        |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `e2e.sh`                    | Stages e2e fixture secrets, builds the `homelab-server` rolldown bundle, boots it on `:54328`, runs the vitest e2e suite, tears down. Wrapped by the devshell `e2e` command; args pass through as vitest test-file filters.         |
| `reference-repos.sh`        | Manages the shared nixpkgs reference clones that replaced the vendored nixpkgs submodules: `ensure` (default) / `status` / `update <name\|all> [rev]` against `repos/reference-repos.json` + `~/.cache/homelab-reference-repos`. Wrapped by the devshell `reference-repos` command; see `docs/reference-repos.md`. |
| `manual-release.sh`         | Manual/first npm publish for `lib/*` (`@rae-hill/*`): token or OIDC auth preflight, build, pack-manifest inspection, `--dry-run`, `--staged` passthrough. See `lib/README.md`.                                                      |
| `bootstrap-release-tags.sh` | One-time-per-workspace baseline tags (`<name>@<version>`) so semantic-release starts from 0.x instead of its hardcoded untagged 1.0.0. Dry-run by default; `--apply` creates tags and prints the exact `git push origin …` command. |
| `typedoc-versioned.mjs`     | Generates a lib's TypeDoc markdown into `docs/v<major>.<minor>/` and dprint-formats the output (wired as each lib's `yarn docs`).                                                                                                   |
| `stage-e2e-secrets.mjs`     | Generates/stages the machine-local e2e fixture secrets (secretspec `e2e` profile; self-generates in CI, which has no Nix).                                                                                                          |
| `stage-test-secrets.mjs`    | Stages randomly generated unit-test secrets into `packages/homelab-services-node/private/`. The devshell `seed-secrets` command runs both staging scripts.                                                                          |
| `clean.mjs`                 | `yarn clean`: removes `.tsbuildinfo`, `build/`, `dist/`, `coverage/` from the root and every `packages/*` workspace.                                                                                                                |
