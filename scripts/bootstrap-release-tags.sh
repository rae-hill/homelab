#!/usr/bin/env bash
# One-time (per workspace) baseline tags for semantic-release.
#
# WHY: semantic-release computes the next version from the last reachable
# `<name>@<version>` tag; with NO tag it unconditionally starts at its
# hardcoded FIRST_RELEASE 1.0.0 — the manifest's version is ignored. Tagging
# every workspace at its CURRENT package.json version gives the repo a 0.x
# baseline: earlier history is excluded, and the first conventional commit
# after the tag produces the expected bump (fix → +patch; feat — and, under
# this repo's 0.x policy, BREAKING CHANGE — → +minor).
#
# Usage:
#   scripts/bootstrap-release-tags.sh                  # dry-run: print the plan
#   scripts/bootstrap-release-tags.sh --apply          # tag every untagged workspace at HEAD
#   scripts/bootstrap-release-tags.sh --apply --at SHA # ...at a specific commit instead
#
# Afterwards push EXACTLY the tags this script prints — never
# `git push --tags`, which would also push local-only backup tags. Safe to
# re-run at any time: workspaces that already have their baseline tag are
# skipped, so this also bootstraps newly added workspaces. Tags are
# lightweight, matching what semantic-release itself creates.
#
# Needs node on PATH (devshell) for manifest parsing; talks to git only —
# nothing is pushed and no remote is contacted.
set -euo pipefail

log()  { printf '==> %s\n' "$*"; }
warn() { printf 'WARN: %s\n' "$*" >&2; }
die()  { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
usage() { awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"; }

repo_root="$(git rev-parse --show-toplevel 2>/dev/null)" || die "not inside a git checkout"
cd "$repo_root"
command -v node >/dev/null 2>&1 || die "node not found — run inside the devshell (nix develop)"

apply=0
at="HEAD"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --apply) apply=1; shift ;;
    --at)    [[ $# -ge 2 && -n "${2:-}" ]] || die "--at requires a commit-ish"; at="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

branch="$(git rev-parse --abbrev-ref HEAD)"
[[ "$branch" == "main" ]] || warn "on branch '$branch', not main — baseline tags normally belong on main's HEAD"
git rev-parse --verify --quiet "${at}^{commit}" >/dev/null || die "no such commit: $at"
at_sha="$(git rev-parse --short "$at")"

if [[ -n "$(git status --porcelain)" ]]; then
  warn "working tree is dirty — tags point at commits, not the working tree; make sure $at_sha is what you mean"
fi

manifest_field() { # manifest_field <file> <field>
  json_file="$1" node -e '
    const m = JSON.parse(require("node:fs").readFileSync(process.env.json_file, "utf8"));
    const v = m[process.argv[1]];
    if (v === undefined) process.exit(1);
    console.log(v);
  ' "$2"
}

created=()
skipped=()
for manifest in packages/*/package.json lib/*/package.json; do
  [[ -f "$manifest" ]] || continue
  name="$(manifest_field "$manifest" name)" || die "$manifest has no name"
  version="$(manifest_field "$manifest" version)" || die "$manifest has no version"
  tag="${name}@${version}"
  if git rev-parse --verify --quiet "refs/tags/${tag}" >/dev/null; then
    skipped+=("$tag")
    continue
  fi
  if (( apply )); then
    git tag "$tag" "$at"
    log "tagged $tag -> $at_sha"
  else
    log "would tag $tag -> $at_sha"
  fi
  created+=("$tag")
done

echo
log "already tagged (${#skipped[@]}): ${skipped[*]:-none}"
if (( ${#created[@]} == 0 )); then
  log "nothing to do — every workspace already has its baseline tag."
  exit 0
fi
if (( ! apply )); then
  log "dry-run only — re-run with --apply to create these ${#created[@]} tag(s)."
  exit 0
fi
echo
log "Push the new tags EXPLICITLY (never 'git push --tags' — that would push local-only backup tags):"
printf '  git push origin'
printf " '%s'" "${created[@]}"
printf '\n'
