# morph deployment for the homelab NixOS fleet — MANUAL / BREAK-GLASS path
# (docs/morph-deploy-plan.md §7; docs/agentic-cicd-plan.md §8.2/§8.5).
#
# Consumed by the devshell `deploy` command (scripts/deploy.sh) and directly:
#   morph deploy deploy/fleet.nix switch [--on <host>] [--passwd|--passcmd …]
#
# This is the outage/escape path: it needs the workstation's step-ca user cert
# (broker + kanidm) and human sudo, and it targets `jacob`/`admin` over the
# SAME hostnames as before. The routine path is deploy/fleet-ci.nix, driven by
# .github/workflows/deploy.yml on merge to main (Tailscale WIF → `deployer`).
# The machinery (flake bridge, health check, tag ordering) is shared with the
# CI file via deploy/lib.nix — this file only holds the manual host table.
#
# ⚠️ SYNC: nothing here duplicates host module lists, so adding a module to
# system-configs/<host>/default.nix needs NO change here. What DOES need manual
# sync: the target hosts/users below (vs the remote-build-* commands in
# flake.nix) and the tag ordering (deploy constraints, docs/morph-deploy-plan.md
# §8).
#
# nix-darwin (mini) is NOT supported by morph — the dispatcher routes it to
# ssh + darwin-rebuild. The workstation (nixos) is `buildOnly` here (built by
# morph for parity checks); the dispatcher activates it locally with
# nixos-rebuild.
#
# NOTE: morph evaluates via nix-instantiate from this file's location, and
# builtins.getFlake in lib.nix sees the COMMITTED git tree — commit before
# deploying (same semantics as every other nix command in this repo).
let
  lib' = import ./lib.nix { };
in
{
  network = lib'.network;

  aedilis = lib'.mkHost "aedilis" {
    targetHost = "aedilis.neko-bicolor.ts.net";
    targetUser = "admin";
    tags = [ "dns" ];
    substituteOnDestination = true;
  };

  # Manual path keeps the PUBLIC names: the owner/Controller shells reach
  # augustus/cicero over the public DNS + step-ca host certs
  # (home-configs/jacob-nixos.nix ssh match blocks).
  augustus = lib'.mkHost "augustus" {
    targetHost = "augustus.plato-splunk.media";
    targetUser = "jacob";
    tags = [ "idm" ];
    substituteOnDestination = true;
  };

  cicero = lib'.mkHost "cicero" {
    targetHost = "cicero.plato-splunk.media";
    targetUser = "jacob";
    tags = [ "ca" ];
    substituteOnDestination = true;
  };

  praeconinus = lib'.mkHost "praeconinus" {
    targetHost = "praeconinus.neko-bicolor.ts.net";
    targetUser = "jacob";
    tags = [ "app" ];
    # aarch64-linux built on the x86_64 workstation; let the target substitute
    # cacheable paths instead of receiving the full closure over ssh.
    substituteOnDestination = true;
  };

  # Workstation itself: built by morph for parity/CI, but ACTIVATED locally by
  # scripts/deploy.sh (nixos-rebuild switch — morph-to-localhost adds nothing).
  nixos = lib'.mkHost "nixos" {
    targetHost = "localhost";
    targetUser = "jacob";
    tags = [ ];
    buildOnly = true;
  };
}
