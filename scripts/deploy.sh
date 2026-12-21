#!/usr/bin/env bash
# deploy — unified fleet deployment dispatcher (docs/morph-deploy-plan.md).
#
#   deploy <host|all|list> [extra args -> morph]
#
#   morph hosts (remote NixOS): aedilis augustus cicero praeconinus
#   nixos:  local nixos-rebuild switch (workstation itself)
#   mini:   ssh + darwin-rebuild ON mini (morph has no nix-darwin support);
#           mini pulls origin/main — push landed work first.
#   all:    morph fleet in tag order (dns→idm→ca→app), then nixos, then mini.
#
# Before any remote operation the dispatcher gates on a fresh SSH user cert
# (deploy-ssh-cert: needs-renewal check → broker token → step ssh certificate;
# on-demand issuance, nothing long-lived at rest).
#
# sudo (plan §9): interactive TTYs get morph --passwd automatically; the
# Controller passes --passcmd 'cat <request_secret file>' explicitly. No
# NOPASSWD anywhere. Legacy flake.nix remote-build-* commands remain available
# until morph is proven (docs/deploy-runbook.md rollback notes).
set -euo pipefail

usage() {
  cat <<'EOF'
usage: deploy <host|all|list> [extra args -> morph]

hosts:
  aedilis | augustus | cicero | praeconinus   morph (remote NixOS)
  nixos                                       local nixos-rebuild switch --sudo
  mini                                        ssh + sudo darwin-rebuild (on mini)
  all                                         fleet (tag order) + nixos + mini

examples:
  deploy augustus                        # TTY: morph --passwd added for you
  deploy augustus --passwd               # human, explicit
  deploy augustus --passcmd 'cat /tmp/sudo-pass'   # Controller one-shot
  deploy all --dry-run                   # eval+print only (morph global flag)

env:
  DEPLOY_SKIP_CERT=1   skip the cert freshness gate (migration/emergency only)
  PRJ_ROOT             repo root (devshell sets it; else derived from script path)
EOF
}

die() {
  echo "deploy: $*" >&2
  exit 1
}

REPO_ROOT="${PRJ_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
FLEET="$REPO_ROOT/deploy/fleet.nix"

# nix/morph evaluate the COMMITTED git tree (builtins.getFlake in fleet.nix);
# a nix-store copy of this script (devshell exec via ${self}) has no .git.
git -C "$REPO_ROOT" rev-parse --git-dir >/dev/null 2>&1 ||
  die "not running from a git checkout (REPO_ROOT=$REPO_ROOT) — run from the devshell inside the repo"

ensure_cert() {
  if [[ "${DEPLOY_SKIP_CERT:-0}" == "1" ]]; then
    echo "deploy: DEPLOY_SKIP_CERT=1 — skipping the cert freshness gate" >&2
    return 0
  fi
  local helper
  if command -v deploy-ssh-cert >/dev/null 2>&1; then
    helper="deploy-ssh-cert"
  else
    echo "deploy: deploy-ssh-cert not on PATH — building it from the flake" >&2
    helper="$(nix build --no-link --print-out-paths \
      "$REPO_ROOT#nixosConfigurations.nixos.config.services.deploy-ssh-cert.package")/bin/deploy-ssh-cert"
  fi
  "$helper" || die "SSH cert issuance failed — see docs/deploy-runbook.md (enrollment/broker/provisioning state)"
}

has_sudo_flag() {
  local a
  for a in "$@"; do
    case "$a" in
      --passwd | --passcmd) return 0 ;;
    esac
  done
  return 1
}

morph_deploy() { # <on-glob|""> [extra morph args...]
  local on="$1"
  shift
  local -a args=(deploy "$FLEET" switch)
  if [[ -n "$on" ]]; then
    args+=(--on "$on")
  fi
  # Humans at a TTY get the interactive sudo prompt; agents/Controllers pass
  # --passcmd explicitly (deploying-hosts skill). Never NOPASSWD (plan §9).
  if ! has_sudo_flag "$@" && [[ -t 0 && -t 2 ]]; then
    args+=(--passwd)
  fi
  args+=("$@")
  (
    cd "$REPO_ROOT"
    morph "${args[@]}"
  )
}

deploy_nixos() {
  echo "deploy: workstation (nixos) — local nixos-rebuild switch" >&2
  # --sudo IS REQUIRED. nixos-rebuild-ng never auto-escalates: the flag is
  # documented as "Prefixes activation commands with sudo", and its
  # process.py:179 only prefixes the LOCAL branch `if sudo:`. Without it the
  # system-profile write runs unprivileged and dies with
  #   error: creating symlink "/nix/var/nix/profiles/system-NNN-link.tmp-…"
  #   -> "/nix/store/…-nixos-system-nixos-…": Permission denied
  #   Command 'nix-env -p /nix/var/nix/profiles/system --set …' returned
  #   non-zero exit status 1.
  # Hit live by the owner 2026-12-20. The legacy remote-build-* apps in
  # flake.nix have always passed --sudo --ask-sudo-password for exactly this
  # reason; only this local path was missing it.
  #
  # --sudo is also STRICTLY BETTER than the workaround `sudo nixos-rebuild
  # switch`: with the flag the build runs unprivileged (sandboxed, as the
  # invoking user) and only activation escalates, whereas wrapping the whole
  # command builds as root — a nix trusted user, which can bypass the build
  # sandbox.
  #
  # Deliberately NOT --ask-sudo-password: that flag is for REMOTE activation
  # (it implies --sudo and feeds the password on stdin). Locally sudo prompts
  # on the TTY, so this path is owner-only by construction — an agent cannot
  # supply the password, and by policy must not.
  (
    cd "$REPO_ROOT"
    nixos-rebuild switch --flake ".#nixos" --sudo
  )
}

deploy_mini() {
  echo "deploy: mini — darwin-rebuild over ssh; mini pulls origin/main," >&2
  echo "deploy:   so merged state is what lands (Controller: merge to origin/main BEFORE mini)" >&2
  # nix-darwin now requires ROOT for switch/activate/rollback/check:
  # repos/nix-darwin/pkgs/nix-tools/darwin-rebuild.sh:149 exits 1 with
  # "system activation must now be run as root" otherwise, and the CHANGELOG
  # records "darwin-rebuild must now be run as root … all activation scripts
  # are now executed as root". Migration prerequisites are already satisfied:
  # system.primaryUser = "jacob" (system-configs/mini/programs.nix) and there
  # are no extra/pre/postUserActivation overrides (those options were removed).
  #   -t          remote sudo needs a TTY to prompt on. There is no NOPASSWD
  #               anywhere in this repo and none may be added
  #               (docs/morph-deploy-plan.md §9), so the prompt is the design.
  #   env PATH=…  LOAD-BEARING: macOS sudo applies a secure_path that omits
  #               /run/current-system/sw/bin and the nix profile bin, so
  #               without it neither darwin-rebuild nor nix resolves and the
  #               failure is "command not found" rather than activation.
  #               Quoted inside the single-quoted remote command, so $PATH
  #               expands REMOTELY (jacob's PATH), which is what we want.
  # The `git pull` stays UNPRIVILEGED on purpose — running it under sudo would
  # leave root-owned files inside jacob's checkout.
  # Owner-verified working invocation, 2026-12-19.
  ssh -t jacob@mini.plato-splunk.media \
    'set -e; cd ~/git/homelab && git pull --ff-only && sudo env PATH="$PATH" darwin-rebuild switch --flake ".#mini"'
}

target="${1:-}"
if [[ $# -gt 0 ]]; then shift; fi

case "$target" in
  "" | -h | --help | help)
    usage
    exit 0
    ;;
  list)
    echo "morph hosts: aedilis augustus cicero praeconinus"
    echo "local:       nixos"
    echo "darwin/ssh:  mini"
    echo "aggregate:   all   (fleet in tag order: aedilis augustus cicero praeconinus, then nixos, mini)"
    ;;
  all)
    ensure_cert
    morph_deploy "" "$@"
    deploy_nixos
    deploy_mini
    ;;
  nixos)
    deploy_nixos
    ;;
  mini)
    ensure_cert
    deploy_mini
    ;;
  praeconinus)
    # Tailscale-SSH host (network-isolated from step-ca): authenticates by
    # tailnet identity, no deploy cert involved — and it must stay deployable
    # during a step-ca/kanidm outage.
    morph_deploy "$target" "$@"
    ;;
  aedilis | augustus | cicero)
    ensure_cert
    morph_deploy "$target" "$@"
    ;;
  *)
    usage >&2
    die "unknown host: $target"
    ;;
esac
