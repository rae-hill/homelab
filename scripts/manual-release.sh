#!/usr/bin/env bash
# Manual release tool for the publishable libs (lib/* → @rae-hill/*).
#
# Usage:
#   scripts/manual-release.sh <lib> --auth token|oidc [options]   # real publish
#   scripts/manual-release.sh <lib> --dry-run [options]           # everything but the upload
#   scripts/manual-release.sh <lib> --pack-test [options]         # build + pack + inspect only
#
# <lib> is the lib/ directory name ("scratch") or the full package name
# ("@rae-hill/scratch"). Run from anywhere inside the repo, inside the devshell.
#
# Why this exists: automated releases (push to main → release.yml →
# multi-semantic-release → release.config.js publishCmd) publish from GitHub
# Actions via OIDC Trusted Publishing. Manual publishes are still needed for:
#   - BOOTSTRAP: the very first publish of a package (npm's per-package
#     Trusted Publisher / provenance flows are easiest once the package
#     exists — see docs/npm-lib-publishing-plan.md "Bootstrap runbook",
#     Path 2). First manual versions ship WITHOUT provenance, by design.
#   - TESTING the staged-publish flow (`yarn npm publish --staged`).
#   - INSPECTING what `yarn pack` actually ships (workspace: dep rewriting,
#     publishConfig.exports swap) without publishing anything.
#
# Options:
#   --auth token        Authenticate via YARN_NPM_AUTH_TOKEN (applies to any
#                       registry) or a login scoped to THIS script's registry:
#                         YARN_NPM_REGISTRY_SERVER=https://registry.npmjs.org/ yarn npm login
#                       Yarn stores tokens per registry URL (~/.yarnrc.yml
#                       npmRegistries map), so a plain `yarn npm login`
#                       (default registry.yarnpkg.com) is NOT visible to the
#                       npmjs.org-pinned publish — the preflight detects
#                       exactly that and prints the fix.
#                       The only mode that works outside CI. Provenance CANNOT
#                       be generated outside GitHub Actions/GitLab CI (yarn
#                       YN0091 — even for --dry-run), and package.json
#                       publishConfig.provenance overrides every env/config
#                       override, so on non-CI runs this script temporarily
#                       removes that one field (trap-restored byte-exact).
#   --auth oidc         GitHub Actions Trusted Publishing (what release.yml
#                       uses): requires GITHUB_ACTIONS=true and
#                       ACTIONS_ID_TOKEN_REQUEST_{TOKEN,URL} (job needs
#                       `permissions: id-token: write`). Fails fast locally.
#                       Optional with --dry-run (skips the env preflight).
#   --dry-run           Full pipeline — preflight, build, pack inspection,
#                       `yarn npm publish --dry-run` — but no upload and no
#                       auth required. Prints the exact command a real publish
#                       would run.
#   --pack-test         Stop after build + pack inspection. Answers "does
#                       yarn pack rewrite workspace: deps and apply
#                       publishConfig.exports?" for the real tarball.
#   --staged            Pass --staged to yarn npm publish: stage the package
#                       for later approval on npmjs.com instead of publishing
#                       immediately (yarnpkg/berry#7164; needs yarn > 4.14.1 —
#                       this repo pins 4.19.0, so it works). Still
#                       capability-checked at runtime so a stale pin fails
#                       with guidance instead of a cryptic CLI error.
#   --tag <dist-tag>    Publish under a dist-tag instead of `latest` (e.g. next).
#   --otp <code>        One-time password (classic tokens with 2FA enforcement).
#   --skip-build        Pack the existing dist/ as-is instead of rebuilding.
#   --yes               Skip the interactive type-the-package-name confirmation.
#   -h, --help          Show help.
#
# Mirrors the automated publishCmd (release.config.js): same registry pin
# (YARN_NPM_REGISTRY_SERVER=https://registry.npmjs.org/ — berry's default
# registry.yarnpkg.com alias has the wrong OIDC audience for Trusted
# Publishing), same --access public --tolerate-republish. If release.config.js
# publishCmd gains flags, mirror them in the publish_args assembly below.
#
# After a first (token-mode) publish, the bootstrap checklist is printed:
# verify on npmjs.com, tag the published commit '@rae-hill/<name>@<version>'
# (semantic-release baseline), and configure the npm Trusted Publisher within
# its 2-day window so CI releases carry provenance from then on.
set -euo pipefail

log()  { printf '==> %s\n' "$*"; }
warn() { printf 'WARN: %s\n' "$*" >&2; }
die()  { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

usage() { awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"; }

repo_root="$(git rev-parse --show-toplevel 2>/dev/null)" \
  || die "not inside a git checkout"

# ---------------------------------------------------------------- arguments
lib_arg="" auth_mode="" dist_tag="" otp=""
dry_run=0 pack_test=0 use_staged=0 skip_build=0 assume_yes=0

need_val() { [[ $# -ge 2 && -n "$2" ]] || die "$1 requires a value"; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --auth)       need_val "$@"; auth_mode="$2"; shift 2 ;;
    --tag)        need_val "$@"; dist_tag="$2"; shift 2 ;;
    --otp)        need_val "$@"; otp="$2"; shift 2 ;;
    --dry-run)    dry_run=1; shift ;;
    --pack-test)  pack_test=1; shift ;;
    --staged)     use_staged=1; shift ;;
    --skip-build) skip_build=1; shift ;;
    --yes)        assume_yes=1; shift ;;
    -h|--help)    usage; exit 0 ;;
    -*)           die "unknown option: $1 (see --help)" ;;
    *)            [[ -z "$lib_arg" ]] || die "unexpected extra argument: $1"; lib_arg="$1"; shift ;;
  esac
done

[[ -n "$lib_arg" ]] || { usage; exit 2; }
case "$auth_mode" in
  "")        (( dry_run || pack_test )) || die "--auth token|oidc is required for a real publish (dry-run/pack-test don't need it)" ;;
  token|oidc) ;;
  *)         die "--auth must be 'token' or 'oidc' (got: $auth_mode)" ;;
esac

# ------------------------------------------------------------ lib resolution
lib_name="${lib_arg#@rae-hill/}"
[[ "$lib_name" == */* ]] && die "expected 'scratch' or '@rae-hill/scratch', got: $lib_arg"
lib_dir="$repo_root/lib/$lib_name"
pkg_json="$lib_dir/package.json"
[[ -f "$pkg_json" ]] || die "no publishable lib at lib/$lib_name (package.json missing)"

json_field() { # json_field <file> <node-expression on `m`>
  json_file="$1" node -e '
    const m = JSON.parse(require("node:fs").readFileSync(process.env.json_file, "utf8"));
    const v = eval(process.argv[1]);
    if (v !== undefined) console.log(typeof v === "string" ? v : JSON.stringify(v));
  ' "$2"
}
pkg_name="$(json_field "$pkg_json" 'm.name')"
pkg_version="$(json_field "$pkg_json" 'm.version')"
[[ -n "$pkg_name" ]] || die "lib/$lib_name/package.json has no name"
[[ "$(json_field "$pkg_json" 'm.private')" != "true" ]] || die "$pkg_name is private — nothing to publish"
[[ "$pkg_name" == "@rae-hill/$lib_name" ]] || warn "package name $pkg_name does not follow the @rae-hill/<dir> convention"

# ------------------------------------------------------------------ env preflight
command -v yarn >/dev/null 2>&1 || die "yarn not found — run inside the devshell (nix develop)"
command -v node >/dev/null 2>&1 || die "node not found — run inside the devshell (nix develop)"
# Same registry pin as release.config.js publishCmd (OIDC audience is
# npmjs.org-native; berry defaults to the registry.yarnpkg.com alias).
export YARN_NPM_REGISTRY_SERVER="https://registry.npmjs.org/"

in_ci=0
if [[ "${GITHUB_ACTIONS:-}" == "true" ]]; then in_ci=1; fi

if (( use_staged )); then
  if ! yarn npm publish --help 2>&1 | grep -q -- "--staged"; then
    die "--staged requested but this yarn ($(yarn --version)) does not support it.
Staged publishing landed after yarnpkg/berry#7164 (merged 2026-06-01); this repo
pins $(json_field "$repo_root/package.json" 'm.packageManager'). Bump packageManager
(corepack follows it in CI) to a newer stable — and note release.config.js must not
pass --staged to the pinned yarn either, or every automated release fails."
  fi
fi

preflight_token_auth() {
  local who
  if who="$(yarn npm whoami 2>&1)"; then
    log "npm identity: $who @ registry.npmjs.org"
    return
  fi
  # Diagnose the classic trap: `yarn npm login` without the registry override
  # stores the token under npmRegistries."https://registry.yarnpkg.com" in
  # ~/.yarnrc.yml — yarn credentials are PER-REGISTRY-URL, so the npmjs.org
  # pin above (CI/OIDC parity, see release.config.js) finds nothing (YN0033)
  # even though interactive `yarn npm whoami` works against the default.
  local who_default
  if who_default="$(env -u YARN_NPM_REGISTRY_SERVER yarn npm whoami 2>/dev/null)"; then
    who_default="${who_default%%$'\n'*}" # first line = the identity, drop yarn's timing footer
    die "credentials found — but scoped to the WRONG REGISTRY ($who_default at the
default registry.yarnpkg.com). This script pins https://registry.npmjs.org/, and
yarn stores tokens per registry URL. Fix (adds a second ~/.yarnrc.yml entry;
the existing one stays, harmless):

  YARN_NPM_REGISTRY_SERVER=https://registry.npmjs.org/ yarn npm login

or: export YARN_NPM_AUTH_TOKEN=<token>   (the env var applies to every registry)"
  fi
  die "token auth not ready — \`yarn npm whoami\` failed:
  $who
Provide credentials one of two ways:
  1. YARN_NPM_REGISTRY_SERVER=https://registry.npmjs.org/ yarn npm login
     (IMPORTANT: a plain \`yarn npm login\` scopes the token to the default
     registry.yarnpkg.com and this script will NOT see it)
  2. export YARN_NPM_AUTH_TOKEN=<granular access token>   (npmjs.com → Access
     Tokens → Generate New Token → Granular: packages @rae-hill/$lib_name or the
     whole scope, permission Read and write; short expiry is fine)"
}
preflight_oidc_auth() {
  [[ "${GITHUB_ACTIONS:-}" == "true" ]] \
    || die "--auth oidc only works inside GitHub Actions (Trusted Publishing exchanges an
Actions OIDC token). Locally use --auth token, or trigger the Release workflow."
  [[ -n "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" && -n "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ]] \
    || die "GITHUB_ACTIONS is set but ACTIONS_ID_TOKEN_REQUEST_{TOKEN,URL} are missing —
the job needs \`permissions: id-token: write\`."
}

# Auth preflight runs BEFORE the build: fail fast on unusable credentials/env
# instead of after minutes of RsLib + attw. Optional for dry-run/pack-test —
# when given, it validates the credential path a real publish would use.
if [[ -n "$auth_mode" ]]; then
  if [[ "$auth_mode" == "token" ]]; then preflight_token_auth; else preflight_oidc_auth; fi
fi

# ------------------------------------------------------- workspace state warning
if [[ -n "$(git -C "$repo_root" status --porcelain)" ]]; then
  warn "working tree is dirty — the published artifact won't correspond to any commit"
fi

# ------------------------------------------------------------------ build
if (( ! skip_build )); then
  log "Building $pkg_name (RsLib; includes publint + arethetypeswrong gates)…"
  ( cd "$lib_dir" && yarn build )
else
  log "Skipping build (--skip-build)"
fi
[[ -d "$lib_dir/dist" ]] || die "no dist/ in $lib_dir — nothing to publish (drop --skip-build?)"

# ------------------------------------------------- provenance field handling
# publishConfig.provenance makes yarn attempt sigstore provenance, which only
# works in GitHub Actions / GitLab CI (YN0091 otherwise — even for --dry-run),
# and it overrides the npmPublishProvenance setting / env. Outside CI, remove
# just that field for the duration of this run; the EXIT trap restores the
# file byte-exact. Manual first versions ship without provenance by design
# (plan doc: "First version has no provenance; 0.1.1 onward does").
tmp_dir="$(mktemp -d)"
manifest_edited=0
restore_manifest() {
  if (( manifest_edited )) && [[ -f "$tmp_dir/package.json.bak" ]]; then
    cp -p "$tmp_dir/package.json.bak" "$pkg_json"
    manifest_edited=0
  fi
}
cleanup() { restore_manifest; rm -rf "$tmp_dir"; }
trap cleanup EXIT INT TERM

if (( ! in_ci )); then
  cp -p "$pkg_json" "$tmp_dir/package.json.bak"
  json_file="$pkg_json" node -e '
    const fs = require("node:fs");
    const m = JSON.parse(fs.readFileSync(process.env.json_file, "utf8"));
    if (m.publishConfig) delete m.publishConfig.provenance;
    fs.writeFileSync(process.env.json_file, JSON.stringify(m, null, 2) + "\n");
  '
  manifest_edited=1
  log "Non-CI run: publishConfig.provenance temporarily removed (restored on exit)."
fi

# ------------------------------------------------------------- pack + inspect
log "Packing $pkg_name@$pkg_version and inspecting the tarball…"
tarball="$tmp_dir/pkg.tgz"
( cd "$lib_dir" && yarn pack --out "$tarball" )
unpacked="$tmp_dir/unpacked"
mkdir -p "$unpacked"
tar -xzf "$tarball" -C "$unpacked"

log "Tarball contents ($(tar -tzf "$tarball" | wc -l | tr -d ' ') entries, $(du -h "$tarball" | cut -f1)):"
tar -tzf "$tarball" | sed 's/^/      /'

packed_json="$unpacked/package/package.json"
[[ -f "$packed_json" ]] || die "packed tarball has no package/package.json"
if ! packed_json="$packed_json" orig_json="$pkg_json" unpacked_dir="$unpacked" node <<'NODE'
const { existsSync, readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const packed = JSON.parse(readFileSync(process.env.packed_json, "utf8"));
const orig = JSON.parse(readFileSync(process.env.orig_json, "utf8"));
const root = join(process.env.unpacked_dir, "package");
let failed = false;
const check = (ok, msg) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${msg}`);
  if (!ok) failed = true;
};
const note = (msg) => console.log(`      ${msg}`);

check(packed.name === orig.name && packed.version === orig.version,
  `identity: ${packed.name}@${packed.version}`);

// workspace: protocol deps must be rewritten to real semver ranges at pack time.
const kinds = ["dependencies", "peerDependencies", "optionalDependencies"];
const leftovers = [];
const rewritten = [];
for (const kind of kinds) {
  for (const [dep, range] of Object.entries(packed[kind] ?? {})) {
    if (String(range).startsWith("workspace:")) leftovers.push(`${kind}.${dep}=${range}`);
  }
  for (const [dep, range] of Object.entries(orig[kind] ?? {})) {
    if (String(range).startsWith("workspace:")) {
      rewritten.push(`${dep}: ${range} -> ${(packed[kind] ?? {})[dep]}`);
    }
  }
}
check(leftovers.length === 0,
  leftovers.length === 0
    ? "no workspace: protocol left in packed manifest"
    : `workspace: protocol NOT rewritten (${leftovers.join(", ")})`);
if (rewritten.length > 0) {
  note(`workspace rewrites: ${rewritten.join("; ")}`);
} else {
  note("(this lib declares no workspace: deps — nothing to rewrite; the check stays armed for libs that do)");
}

// yarn applies publishConfig.exports onto the packed manifest (npm does not).
if (orig.publishConfig && orig.publishConfig.exports !== undefined) {
  check(isDeepStrictEqual(packed.exports, orig.publishConfig.exports),
    "publishConfig.exports swap applied to packed manifest");
}

check(existsSync(join(root, "dist")) && readdirSync(join(root, "dist")).length > 0,
  "dist/ present and non-empty in tarball");
check(!existsSync(join(root, "src")), "src/ excluded from tarball");
check(existsSync(join(root, "README.md")), "README.md included (always packed)");
check(existsSync(join(root, "LICENSE")), "LICENSE included (always packed)");
if (failed) process.exit(1);
NODE
then
  die "pack inspection failed — not publishing a broken manifest"
fi

if (( pack_test )); then
  log "--pack-test complete (nothing packed was published)."
  exit 0
fi

# ------------------------------------------------------------------- publish
publish_args=(npm publish --access public --tolerate-republish)
if (( in_ci )); then publish_args+=(--provenance); fi
if (( use_staged )); then publish_args+=(--staged); fi
if [[ -n "$dist_tag" ]]; then publish_args+=(--tag "$dist_tag"); fi
if [[ -n "$otp" ]]; then publish_args+=(--otp "$otp"); fi
if (( dry_run )); then publish_args+=(--dry-run); fi

log "Publish plan:"
printf '      package:  %s@%s\n' "$pkg_name" "$pkg_version"
printf '      registry: %s\n' "$YARN_NPM_REGISTRY_SERVER"
printf '      auth:     %s\n' "${auth_mode:-<none: dry-run>}"
printf '      staged:   %s\n' "$(if (( use_staged )); then echo "yes (approval required on npmjs.com)"; else echo no; fi)"
printf '      tag:      %s\n' "${dist_tag:-latest}"
printf '      command:  yarn %s\n' "${publish_args[*]}"

if (( ! dry_run && ! assume_yes )); then
  printf 'Type the package name to publish (%s): ' "$pkg_name"
  read -r confirmation
  # Forgive incidental whitespace and the short form (the argument everyone
  # just typed) while still requiring a deliberate, unambiguous answer.
  confirmation="${confirmation#"${confirmation%%[![:space:]]*}"}"
  confirmation="${confirmation%"${confirmation##*[![:space:]]}"}"
  if [[ "$confirmation" != "$pkg_name" && "$confirmation" != "$lib_name" ]]; then
    die "confirmation mismatch (typed: '$confirmation'; expected '$pkg_name' — the short form '$lib_name' is also accepted) — aborted, nothing published"
  fi
fi

( cd "$lib_dir" && yarn "${publish_args[@]}" )

restore_manifest
if ! git -C "$repo_root" diff --quiet -- "lib/$lib_name/package.json"; then
  warn "package.json restore mismatch — run: git checkout -- lib/$lib_name/package.json"
fi

if (( dry_run )); then
  log "DRY RUN complete — nothing was uploaded."
  exit 0
fi

log "Published: $pkg_name@$pkg_version → https://npmjs.com/package/$pkg_name"
if (( use_staged )); then
  log "The package is STAGED, not live: approve the staged version on npmjs.com before it becomes installable."
fi
if [[ "$auth_mode" == "token" ]]; then
  cat <<CHECKLIST

Bootstrap checklist (plan doc, Path 2 — one time per package):
  1. Verify it's live and public:  https://npmjs.com/package/$pkg_name
  2. Tag the published commit so semantic-release has its baseline:
       git tag '@rae-hill/$lib_name@$pkg_version'
       git push origin '@rae-hill/$lib_name@$pkg_version'
     (Tag pushes don't re-trigger release.yml — it filters on branch pushes.)
  3. Configure the npm Trusted Publisher (npmjs.com → @rae-hill scope or the
     package → Settings → Trusted Publisher: owner rae-hill, repo homelab,
     workflow release.yml, environment blank) WITHIN 2 DAYS or the config
     expires. From then on CI releases publish via OIDC with provenance.
CHECKLIST
fi
