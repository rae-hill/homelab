#!/usr/bin/env bash
# reference-repos — manage the shared reference clones that replace the
# heavyweight vendored git submodules: the two nixpkgs trees plus the six
# big app repos (openclaw, opencode, t3code, astro, effect, kanidm)
# (docs/reference-repos.md).
#
#   reference-repos [ensure]                 # idempotent default: cache + symlinks
#   reference-repos status                   # manifest rev vs cache HEAD vs symlink
#   reference-repos update <name> <sha>      # re-point a pin (full 40-hex); update all re-syncs
#   reference-repos --help
#
# Architecture: ONE shallow clone per entry lives in a machine-wide cache
# (~/.cache/homelab-reference-repos/<name>; override with REFERENCE_REPOS_CACHE),
# pinned by repos/reference-repos.json (the single source of truth for revs),
# and is symlinked into the CURRENT checkout/worktree as repos/<name>. Fresh
# git worktrees therefore never re-clone gigabytes of upstream history. Nix
# evaluation never reads repos/ — nixpkgs comes from flake.lock — so this is
# purely human/agent browsing infrastructure.
#
# Safety guarantees (this script is called by agents):
#   - NEVER deletes a populated repos/<name> directory (pre-migration submodule
#     checkout): warns and skips. Migrate manually per docs/reference-repos.md.
#   - The only thing ever removed automatically is a symlink (stale re-point).
#   - No cache data is ever deleted; on corruption, remove the cache dir
#     yourself and re-run `ensure` (see runbook).
#
# Requires: git, jq (the devshell provides both).
set -euo pipefail

usage() {
  cat <<'EOF'
usage: reference-repos [ensure]              create/refresh cache clones + repos/<name> symlinks (idempotent)
       reference-repos status                show manifest rev vs cache HEAD vs symlink per entry
       reference-repos update <name> <sha>   re-point a pin: fetch sha, checkout, update manifest
                                             (FULL 40-char lowercase hex shas only — abbreviated
                                             shas can't be fetched by-SHA into a shallow cache,
                                             and branches/tags must be resolved to a sha first)
       reference-repos update all            re-sync every entry to its manifest pin (= ensure)
       reference-repos --help                this text

env:
  REFERENCE_REPOS_CACHE   cache root (default: $XDG_CACHE_HOME/homelab-reference-repos)
  PRJ_ROOT                repo root (devshell sets it; else derived via git)

manifest: repos/reference-repos.json — [{name, url, rev, branch?}]
docs:     docs/reference-repos.md
EOF
}

die() {
  echo "reference-repos: ERROR: $*" >&2
  exit 1
}

warn() {
  echo "reference-repos: WARNING: $*" >&2
}

# info goes to STDERR: sync_cache echoes the resolved sha on stdout and is
# consumed via command substitution — progress messages must not pollute it.
info() {
  echo "reference-repos: $*" >&2
}

# --- locations ---------------------------------------------------------------

repo_root="${PRJ_ROOT:-}"
if [[ -z "${repo_root}" ]]; then
  repo_root="$(git rev-parse --show-toplevel 2>/dev/null)" \
    || die "not inside a git checkout (and PRJ_ROOT unset)"
fi
manifest_path="${repo_root}/repos/reference-repos.json"
cache_root="${REFERENCE_REPOS_CACHE:-${XDG_CACHE_HOME:-${HOME}/.cache}/homelab-reference-repos}"

command -v jq >/dev/null 2>&1 || die "jq is required but not on PATH (enter the devshell: nix develop)"
[[ -f "${manifest_path}" ]] || die "manifest not found: ${manifest_path}"
# Validate up front so EVERY subcommand fails loudly on a malformed manifest —
# a jq failure inside a process substitution / command substitution would not
# propagate reliably and could masquerade as "0 entries, exit 0".
jq -e 'type == "array"' "${manifest_path}" >/dev/null 2>&1 \
  || die "manifest is not a valid JSON array: ${manifest_path}"

# Per-entry structural validation at load time (defense in depth):
# - name: one safe path segment — rejects '/', '..', and leading dashes so a
#   manifest value can never escape the cache root or repos/ (path escape).
# - rev: FULL 40-char lowercase hex sha — git's want-by-SHA (how a warm shallow
#   cache fetches a pin) needs the complete oid; abbreviated shas fail with
#   "couldn't find remote ref" and the blobless fallback doesn't deepen.
# - url: non-empty and no leading dash (option injection into remote add/set-url).
# Assignment form (not process substitution) so jq failures propagate under set -e.
# Delimiter is US (0x1F, unit separator), NOT tab: tab is an IFS-whitespace
# character, so `read` with IFS=tab trims leading tabs and collapses runs of
# them — an empty name field would shift every field left and produce a die
# blaming the wrong value. 0x1F is non-whitespace (empty fields preserved) and
# cannot collide with content given the validation regexes below. map(tostring)
# keeps non-string scalars readable for the validators instead of failing jq.
manifest_entries="$(jq -r '.[] | [(.name? // ""), (.rev? // ""), (.url? // "")] | map(tostring) | join("\u001f")' "${manifest_path}")" \
  || die "manifest entries are not readable: ${manifest_path}"
while IFS=$'\x1f' read -r _name _rev _url; do
  [[ -n "${_name}${_rev}${_url}" ]] || continue # tolerate the empty manifest
  [[ "${_name}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] \
    || die "invalid manifest entry name '${_name}' — must match ^[A-Za-z0-9][A-Za-z0-9._-]*\$ (one path segment: no '/', no '..', no leading '-')"
  [[ "${_rev}" =~ ^[0-9a-f]{40}$ ]] \
    || die "manifest entry '${_name}' pin '${_rev}' is not a full 40-char lowercase hex sha — abbreviated shas cannot be fetched by-SHA against a shallow cache; resolve via flake.lock or: git ls-remote origin | grep <prefix>"
  [[ -n "${_url}" && "${_url}" != -* ]] \
    || die "manifest entry '${_name}' has a missing or leading-dash url: '${_url}'"
done <<< "${manifest_entries}"
unset _name _rev _url manifest_entries

# Normalize the cache root to an absolute path: a relative REFERENCE_REPOS_CACHE
# would bake relative targets into the repos/<name> symlinks, which then break
# whenever the cwd differs from the repo root. pwd -P also canonicalizes any
# symlinked prefix so the link targets stay stable.
mkdir -p "${cache_root}" || die "cannot create cache root: ${cache_root}"
if ! cache_root_abs="$(cd "${cache_root}" 2>/dev/null && pwd -P)"; then
  die "cache root is not accessible: ${cache_root}"
fi
cache_root="${cache_root_abs}"

# --- manifest helpers --------------------------------------------------------

manifest_names() {
  jq -r '.[].name' "${manifest_path}"
}

# field <name> <key> — empty string when absent
field() {
  jq -r --arg n "$1" --arg k "$2" '.[] | select(.name == $n) | .[$k] // empty' "${manifest_path}"
}

require_entry() {
  [[ -n "$(field "$1" rev)" ]] \
    || die "no manifest entry '$1' (known: $(manifest_names | tr '\n' ' '))"
}

# validate_rev <rev> — revs must be FULL 40-char lowercase hex shas. Rejects
# abbreviated shas (git's want-by-SHA — how a warm shallow cache fetches a pin
# — needs the complete oid; abbrevs fail with "couldn't find remote ref"),
# branch/tag names, AND anything with a leading dash, so no CLI argument or
# manifest value can ever be parsed as a git OPTION (injection).
validate_rev() {
  [[ "$1" =~ ^[0-9a-f]{40}$ ]] \
    || die "invalid rev '$1' — revs must be full 40-char lowercase hex shas; abbreviated shas cannot be fetched by-SHA against a shallow cache. Resolve via flake.lock or: git ls-remote <url> | grep <prefix>"
}

# set_manifest_rev <name> <rev> — rewrite the manifest pin (atomic via mv)
set_manifest_rev() {
  local name="$1" rev="$2" tmp
  tmp="$(mktemp "${manifest_path}.XXXXXX")"
  jq --arg n "${name}" --arg r "${rev}" \
    'map(if .name == $n then .rev = $r else . end)' \
    "${manifest_path}" >"${tmp}" \
    || { rm -f "${tmp}"; die "failed to rewrite ${manifest_path}"; }
  # mktemp creates 0600 and the mode survives the mv — restore the manifest's
  # normal mode so the git-tracked file doesn't flip permissions.
  chmod --reference="${manifest_path}" "${tmp}" 2>/dev/null || chmod 644 "${tmp}"
  mv "${tmp}" "${manifest_path}"
}

# --- cache clone helpers -----------------------------------------------------

# fetch_rev <cache_dir> <rev> — make <rev> locally available, shallow when possible.
fetch_rev() {
  local dir="$1" rev="$2"
  if git -C "${dir}" cat-file -e "${rev}^{commit}" 2>/dev/null; then
    return 0
  fi
  info "fetching ${rev} into ${dir} ..."
  # GitHub serves shallow fetch-by-SHA (uploadpack.allowAnySHA1InWant). The `--`
  # ends git's option parsing so no rev value can be read as a flag (belt and
  # braces — validate_rev already admits full 40-char hex shas only). If the
  # server refuses want-by-sha, fall back to a blobless fetch of all refs — still bounded
  # (trees/commits only, no file contents until checkout) and it always reaches
  # any published rev. See docs/reference-repos.md failure modes.
  if ! git -C "${dir}" fetch --depth 1 origin -- "${rev}"; then
    warn "shallow fetch-by-rev failed; falling back to --filter=blob:none fetch of all refs"
    git -C "${dir}" fetch --filter=blob:none origin
  fi
  git -C "${dir}" cat-file -e "${rev}^{commit}" 2>/dev/null \
    || die "rev ${rev} still missing after fetch — revs must be full 40-char shas (abbreviated shas cannot be fetched by-SHA against a shallow cache; resolve via flake.lock or: git ls-remote origin | grep <prefix>); otherwise the pin is wrong or unreachable on origin (rewritten branch? typo?)"
}

# sync_cache <name> <rev> — ensure the cache clone exists and has <rev> checked
# out detached; echoes the FULL resolved sha of <rev>.
sync_cache() {
  local name="$1" rev="$2" url dir current_url full
  # Entry-point validation for BOTH CLI-supplied and manifest revs: full
  # 40-char hex shas only, so no value ever reaches git as an option.
  validate_rev "${rev}"
  url="$(field "${name}" url)"
  [[ -n "${url}" ]] || die "manifest entry '${name}' has no url"
  # Guard the remote add/set-url sites: a leading-dash url would be parsed as
  # an option by git-remote.
  [[ "${url}" != -* ]] || die "manifest url for '${name}' starts with '-': ${url}"
  dir="${cache_root}/${name}"
  if [[ ! -d "${dir}/.git" ]]; then
    [[ ! -e "${dir}" ]] \
      || die "${dir} exists but is not a git clone — inspect and remove it manually"
    info "creating reference clone ${dir}"
    mkdir -p "${dir}"
    git -C "${dir}" init -q
  fi
  current_url="$(git -C "${dir}" remote get-url origin 2>/dev/null || true)"
  if [[ "${current_url}" != "${url}" ]]; then
    if [[ -n "${current_url}" ]]; then
      git -C "${dir}" remote set-url origin "${url}"
    else
      git -C "${dir}" remote add origin "${url}"
    fi
  fi
  fetch_rev "${dir}" "${rev}"
  full="$(git -C "${dir}" rev-parse --verify "${rev}^{commit}")"
  local head
  head="$(git -C "${dir}" rev-parse HEAD 2>/dev/null || true)"
  if [[ "${head}" != "${full}" ]]; then
    git -C "${dir}" checkout -q --detach "${full}"
  fi
  echo "${full}"
}

# link_repo <name> — symlink repos/<name> -> cache clone in the CURRENT checkout.
# Never touches real directories (warn + skip).
link_repo() {
  local name="$1" dir link target
  dir="${cache_root}/${name}"
  link="${repo_root}/repos/${name}"
  if [[ -L "${link}" ]]; then
    target="$(readlink "${link}")"
    if [[ "${target}" == "${dir}" ]]; then
      return 0
    fi
    warn "re-pointing stale symlink repos/${name} (${target} -> ${dir})"
    rm "${link}" # a symlink, never a directory — safe by construction
    ln -s "${dir}" "${link}"
    return 0
  fi
  if [[ -e "${link}" ]]; then
    warn "repos/${name} is a real directory (pre-migration submodule checkout?) — leaving it alone."
    warn "  To migrate to the shared clone, see docs/reference-repos.md § Post-merge cleanup."
    return 0
  fi
  mkdir -p "${repo_root}/repos"
  ln -s "${dir}" "${link}"
  info "linked repos/${name} -> ${dir}"
}

# --- subcommands -------------------------------------------------------------

cmd_ensure() {
  local name rev names
  # Plain assignment (unlike process substitution) propagates jq's exit status
  # under set -e, so a manifest problem can never pass as "no entries".
  names="$(manifest_names)"
  if [[ -z "${names}" ]]; then
    info "manifest has no entries — nothing to ensure"
    return 0
  fi
  while IFS= read -r name; do
    rev="$(field "${name}" rev)"
    sync_cache "${name}" "${rev}" >/dev/null
    link_repo "${name}"
  done <<< "${names}"
  info "ensure complete (cache: ${cache_root})"
}

cmd_status() {
  local name rev dir head link link_state target names
  names="$(manifest_names)" # assignment propagates jq failures under set -e
  printf '%-18s %-13s %-13s %s\n' "NAME" "MANIFEST" "CACHE HEAD" "repos/<name>"
  [[ -n "${names}" ]] || return 0
  while IFS= read -r name; do
    rev="$(field "${name}" rev)"
    dir="${cache_root}/${name}"
    link="${repo_root}/repos/${name}"
    if [[ -d "${dir}/.git" ]]; then
      head="$(git -C "${dir}" rev-parse --short=12 HEAD 2>/dev/null || echo unknown)"
    else
      head="missing"
    fi
    if [[ -L "${link}" ]]; then
      target="$(readlink "${link}")"
      if [[ "${target}" == "${dir}" ]]; then
        link_state="symlink ok"
      else
        link_state="STALE symlink -> ${target}"
      fi
    elif [[ -e "${link}" ]]; then
      link_state="real dir (not managed)"
    else
      link_state="absent"
    fi
    printf '%-18s %-13s %-13s %s\n' "${name}" "${rev:0:12}" "${head}" "${link_state}"
  done <<< "${names}"
}

cmd_update() {
  local target="${1:-}" new_rev="${2:-}" name full
  [[ -n "${target}" ]] || { usage; die "update needs <name> <sha>, <name> (re-sync to manifest pin), or all"; }
  if [[ "${target}" == "all" ]]; then
    [[ -z "${new_rev}" ]] || die "'update all' takes no rev — update entries one by one"
    info "update all: re-syncing every entry to its manifest pin"
    cmd_ensure
    return 0
  fi
  require_entry "${target}"
  if [[ -n "${new_rev}" ]]; then
    # Validate at the CLI entry for a contextual error, then fetch + checkout
    # FIRST so a bad rev never rewrites the manifest.
    validate_rev "${new_rev}"
    full="$(sync_cache "${target}" "${new_rev}")"
    set_manifest_rev "${target}" "${full}"
    info "pinned ${target} at ${full} (repos/reference-repos.json updated — commit it)"
  else
    full="$(field "${target}" rev)"
    sync_cache "${target}" "${full}" >/dev/null
    info "${target} re-synced to manifest pin ${full}"
  fi
  link_repo "${target}"
}

main() {
  if [[ $# -eq 0 ]]; then
    set -- ensure
  fi
  local cmd="$1"
  shift
  case "${cmd}" in
    ensure) cmd_ensure "$@" ;;
    status) cmd_status "$@" ;;
    update) cmd_update "$@" ;;
    -h | --help | help) usage ;;
    *)
      usage
      die "unknown subcommand: ${cmd}"
      ;;
  esac
}

main "$@"
