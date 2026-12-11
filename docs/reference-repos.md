# Reference Repos — shared nixpkgs reference clones

Runbook for the mechanism that replaced the two vendored **nixpkgs git submodules**
(`repos/nixpkgs-26.05`, `repos/nixpkgs-unstable`) with **shared reference clones**.
Owner decision (Violet, 2026-12-11): remove nixpkgs as vendored submodules, clone to its own
directory instead. All other `repos/` entries remain submodules.

## Why

- **Worktree provisioning cost.** T3 delegate worktrees are provisioned with
  `git submodule update --init --recursive` — which ignores `.gitmodules`' `shallow = true` and
  pulled FULL nixpkgs clones per worktree: measured 2.8–3.5 GB of git-state per worktree module
  dir (not the ~0.5 GB working trees suggested). A delegate spawned 2026-12-11 sat in
  "preparing" for ~an hour on exactly these fetches.
- **Disk.** Measured across this machine on 2026-12-11: **~38 GB** of nixpkgs git-state
  (primary `.git/modules` + 12 per-worktree `modules/` dirs) plus ~4.8 GB of populated
  checkouts ≈ **~43 GB** of pure duplication, on a disk at ~90%.
- **Zero build impact.** Nix evaluation NEVER reads `repos/` — nixpkgs comes from `flake.lock`.
  `repos/` is purely human/agent browsing material (AGENTS.md → "NixOS Package & Module
  Reference"). De-vendoring nixpkgs changes no derivation, no host config, no deploy.

## Architecture

```
repos/reference-repos.json          git-tracked manifest: [{name, url, rev, branch?}]
                                    — THE single source of truth for the pins
~/.cache/homelab-reference-repos/   machine-wide cache (override: REFERENCE_REPOS_CACHE)
  └── <name>/                       ONE shallow clone per entry, detached at the manifest rev
repos/<name>                        per-checkout SYMLINK -> the cache clone (gitignored)
```

Every clone/worktree symlinks into the same cache, so the ~1 GB fetch happens **once per
machine per pin**, not once per worktree. Existing paths like
`repos/nixpkgs-26.05/nixos/modules/services/...` stay valid through the symlinks — no doc or
habit changes needed.

## Commands

`scripts/reference-repos.sh` (devshell command: `reference-repos`; requires `git` + `jq`).
It never runs a destructive `rm -rf`, and it never deletes a populated `repos/<name>`
directory — a real directory there is treated as a pre-migration checkout (warn + skip).

```sh
reference-repos                # = ensure: idempotent. Fetch missing pins into the cache
                               #   (shallow fetch-by-SHA; see failure modes), checkout, and
                               #   symlink repos/<name> in the CURRENT checkout. Safe to
                               #   re-run anywhere, any number of times.
reference-repos status         # manifest rev vs cache HEAD vs symlink state per entry
reference-repos update <name> <sha>   # re-point a pin: fetch sha into the cache, checkout,
                               #   rewrite repos/reference-repos.json (commit the manifest!)
                               #   FULL 40-char lowercase hex shas only — abbreviated shas
                               #   cannot be fetched by-SHA into a warm shallow cache, and
                               #   branches/tags/prefixes must be resolved first, e.g. via
                               #   flake.lock or `git ls-remote <url> | grep <prefix>`.
reference-repos update all     # re-sync every entry to its manifest pin
```

**Cache root override:** `REFERENCE_REPOS_CACHE` (default:
`$XDG_CACHE_HOME/homelab-reference-repos`, i.e. `~/.cache/homelab-reference-repos`). The
script normalizes it to an absolute path — relative values would otherwise bake broken
targets into the `repos/<name>` symlinks — but prefer setting an absolute path.

**After a fresh clone or worktree creation**, run `reference-repos` once (no devshell?
`bash scripts/reference-repos.sh`). There is deliberately **no devshell startup hook**: a
first-ever ensure on a cold cache downloads ~1 GB per pin and must never silently hang shell
entry.

**Delegates / freshly provisioned T3 worktrees:** worktree provisioning only runs
`git submodule update --init --recursive`, so `repos/nixpkgs-*` will be **absent** in a fresh
tree until `scripts/reference-repos.sh ensure` has run once in that tree — seconds when the
shared machine cache is warm (it only creates symlinks; no network). Controllers include this
step in delegate briefs.

## Pin-update workflow (mirrors `nix flake update`)

The nixpkgs pins should match `flake.lock` so browsing corroborates what the fleet builds.
When `nix flake update` moves a nixpkgs input:

```sh
rev=$(jq -r '.nodes["nixpkgs-unstable"].locked.rev' flake.lock)
reference-repos update nixpkgs-unstable "$rev"
git add repos/reference-repos.json
git commit --no-verify -m "repos(nixpkgs-unstable): re-pin reference clone to $rev"
```

For the root `nixpkgs` input (stable), resolve the deduped node name first:
`jq -r '.nodes[(.nodes[.root].inputs.nixpkgs)].locked.rev' flake.lock`.

`home-manager` and `nix-darwin` remain **submodules** — re-pin those the old way
(`effect-services` skill → "Keeping Vendored Submodules Up To Date").

## Post-merge cleanup for EXISTING checkouts (one time per clone)

Checkouts created before this change have `repos/nixpkgs-*` **populated as real submodule
directories**. After pulling the commit that removes the submodules, git leaves those
directories behind as untracked (now gitignored) leftovers — they silently keep occupying
~970 MB per checkout. In EVERY clone/worktree on EVERY machine (primary checkout
`~/git/homelab` plus each `~/.t3/worktrees/homelab/*` and
`~/.local/share/opencode/worktree/*`):

```sh
cd <checkout>
git status                                  # confirm you're on the post-merge commit
rm -rf repos/nixpkgs-26.05 repos/nixpkgs-unstable   # the leftover submodule checkouts
bash scripts/reference-repos.sh             # symlink in from the shared cache instead
```

Then, ONCE per machine, remove the orphaned submodule git-state and config (these live in the
**primary** clone's `.git` dir, shared by all its worktrees):

```sh
# primary clone's module dirs:
rm -rf ~/git/homelab/.git/modules/repos/nixpkgs-26.05
rm -rf ~/git/homelab/.git/modules/repos/nixpkgs-unstable
# linked worktrees keep per-worktree module dirs — list, then remove:
ls -d ~/git/homelab/.git/worktrees/*/modules/repos/nixpkgs-* 2>/dev/null
rm -rf ~/git/homelab/.git/worktrees/*/modules/repos/nixpkgs-*
# stale registration (deinit already removed it in most clones; ignore errors):
git -C ~/git/homelab config --remove-section submodule.repos/nixpkgs-26.05 2>/dev/null || true
git -C ~/git/homelab config --remove-section submodule.repos/nixpkgs-unstable 2>/dev/null || true
```

These `rm -rf` commands are deliberately NOT part of the script — they touch `.git` internals
and pre-migration checkouts, and the script stays safe for agents to call unattended.

Note: `git submodule deinit` (run during the migration) unregisters the submodule in the
**shared** `.git/config` of the clone it ran in. That is harmless for other worktrees of the
same clone: their populated `repos/nixpkgs-*` contents stay browsable until cleaned up as
above, and after this change lands the config entries are obsolete anyway.

## Failure modes

| Symptom                                                                                   | Cause / fix                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shallow fetch-by-rev failed; falling back to --filter=blob:none` (warning, then success) | The server rejects want-by-SHA (`uploadpack.allowAnySHA1InWant` off). GitHub allows it, so this should never fire for nixpkgs; the fallback fetches all refs bloblessly (commits+trees only, still bounded) and then checks out the pin.                                                                                            |
| `rev ... still missing after fetch`                                                       | The pin is wrong or unreachable (rewritten branch, typo). Fix the manifest: `reference-repos update <name> <good-sha>`.                                                                                                                                                                                                             |
| `invalid rev '...' — revs must be full 40-char lowercase hex shas`                        | Pins are full-40-hex-only by design: abbreviated shas cannot be fetched by-SHA against a warm shallow cache (git's want-by-SHA needs the complete oid), and the check also rejects branch/tag names and any value git could parse as an option (leading dash). Resolve first: flake.lock or `git ls-remote <url> \| grep <prefix>`. |
| `invalid manifest entry name '...'`                                                       | Names are load-validated as a single safe path segment (`^[A-Za-z0-9][A-Za-z0-9._-]*$`) — no `/`, no `..`, no leading dash — so an entry can never escape the cache root or `repos/`. Fix the name in `repos/reference-repos.json`.                                                                                                 |
| `repos/<name> is a real directory ... leaving it alone`                                   | Pre-migration submodule checkout (or something you created). Intentional: the script never deletes real directories. Migrate per "Post-merge cleanup" above.                                                                                                                                                                        |
| Stale symlink (`status` shows `STALE symlink -> ...`)                                     | The cache root moved (e.g. `REFERENCE_REPOS_CACHE` changed). `reference-repos` (ensure) re-points symlinks automatically — the only "removal" it ever does is `rm` on a symlink.                                                                                                                                                    |
| Cache corruption (git errors inside `~/.cache/homelab-reference-repos/<name>`)            | Delete the cache dir BY HAND and re-ensure: `rm -rf ~/.cache/homelab-reference-repos/<name> && reference-repos`. The script itself never deletes cache data.                                                                                                                                                                        |
| `<cache>/<name> exists but is not a git clone`                                            | Something non-git occupies the cache path. Inspect and remove manually, then re-ensure.                                                                                                                                                                                                                                             |

## Scope / future migration candidates

Only the two nixpkgs entries moved to this mechanism. `home-manager` (measured 23 MB) and
`nix-darwin` stay submodules — at that size the per-worktree clone cost is negligible, and
keeping them as submodules preserves the plain-`git` browsing experience. New **giant**
(nixpkgs-class) reference repos should use the reference-clone pattern: add an entry to
`repos/reference-repos.json`, gitignore `repos/<name>`, done — `ensure` picks it up
automatically. Small upstreams stay shallow submodules (`effect-services` skill → "Adding a
New Vendored Submodule").
