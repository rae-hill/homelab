# morph deployment for the homelab NixOS fleet (docs/morph-deploy-plan.md §7).
#
# Consumed by the devshell `deploy` command (scripts/deploy.sh) and directly:
#   morph deploy deploy/fleet.nix switch [--on <host>] [--passwd|--passcmd …]
#
# ── Flake bridge (ZERO duplication of the per-host module lists) ─────────────
# morph evaluates each host entry as a NixOS module through its own
# eval-machines.nix, which honors `network.pkgs` for the nixpkgs pin. Instead
# of re-listing every host's modules here (drift risk), each host imports the
# EXACT module list, specialArgs and pkgs the flake itself evaluated, via
# nixpkgs 26.05's `_module.args.{modules,inputs,…}` exposure
# (repos/nixpkgs-26.05/nixos/lib/eval-config.nix:118-144) and the `.pkgs`
# attribute added by `withExtraAttrs`. morph adds only its own `deployment.*`
# options module on top (plus a healthcheck-commands.txt in
# system.extraDependencies — the sole, content-neutral delta vs the flake's
# toplevel drv).
#
# ⚠️ SYNC: nothing here duplicates host module lists, so adding a module to
# system-configs/<host>/default.nix needs NO change here. What DOES need manual
# sync: target hosts/users below (vs the remote-build-* commands in flake.nix)
# and the tag ordering (deploy constraints, docs/morph-deploy-plan.md §8).
#
# nix-darwin (mini) is NOT supported by morph — the dispatcher routes it to
# ssh + darwin-rebuild. The workstation (nixos) is `buildOnly` here (built by
# morph for parity checks); the dispatcher activates it locally with
# nixos-rebuild.
#
# NOTE: morph evaluates via nix-instantiate from this file's location, and
# builtins.getFlake below sees the COMMITTED git tree — commit before
# deploying (same semantics as every other nix command in this repo).
let
  # Repo root (this file lives in deploy/). Legacy (non-flake) evaluation keeps
  # the original path, so getFlake resolves the repo's git tree.
  self = builtins.getFlake (toString ./..);

  hostCfg = name: self.nixosConfigurations.${name};
  hostArgs = name: (hostCfg name)._module.args;

  # Per-host morph entry: the flake's exact modules + args + pkgs, plus the
  # deployment metadata morph needs. The generic post-activation health check
  # (no failed systemd units) stops a fleet rollout on a broken host.
  mkHost =
    name:
    {
      targetHost,
      targetUser,
      tags,
      buildOnly ? false,
      substituteOnDestination ? false,
    }:
    {
      imports = (hostArgs name).modules ++ [
        (
          { lib, ... }:
          {
            # The flake's specialArgs, verbatim (modules here take `inputs` /
            # `pkgs-unstable` as module args — same values as the flake eval).
            _module.args = {
              inputs = (hostArgs name).inputs;
              pkgs-unstable = (hostArgs name)."pkgs-unstable";
            };

            # Same nixpkgs (per-host system: praeconinus is aarch64-linux) and
            # the platform morph's evaluator must be told explicitly (it
            # evaluates with system = null; the flake passes `system =` to
            # nixosSystem, which never lands in _module.args.modules).
            nixpkgs.pkgs = (hostCfg name).pkgs;
            nixpkgs.hostPlatform = (hostCfg name).pkgs.stdenv.hostPlatform.system;

            deployment = {
              inherit
                targetHost
                targetUser
                tags
                buildOnly
                substituteOnDestination
                ;
              healthChecks.cmd = [
                {
                  description = "no failed systemd units after activation";
                  # Single joined string with embedded quotes — the pattern the
                  # morph README documents for cmd health checks (ssh runs it
                  # through the remote user shell).
                  cmd = [ ''test -z "$(systemctl list-units --failed --no-legend --no-pager)"'' ];
                  period = 5;
                  timeout = 60;
                }
              ];
            };
          }
        )
      ];
    };
in
{
  network = {
    # Pin morph's evaluator (lib, eval-config.nix, runCommand) to OUR
    # nixpkgs-26.05 — not morph's bundled default (data/eval-machines.nix head).
    pkgs = (hostCfg "nixos").pkgs;
    description = "Homelab NixOS fleet (docs/morph-deploy-plan.md)";
    # Deploy-order constraints (docs/morph-deploy-plan.md §8):
    #   dns  aedilis FIRST — Technitium records must exist before any host
    #        brings up new vhosts/ACME (docs/openclaw-mini-progress.md,
    #        2026-11-09 incident lesson).
    #   idm  augustus before cicero — the kanidm-deploy OIDC provisioner's
    #        Init fetches the step-deploy client's well-known doc; a missing
    #        client leaves the provisioner disabled until step-ca restarts
    #        (repos/step-ca/authority/authority.go:270-282).
    #   ca   cicero next (CA before general app hosts).
    #   app  praeconinus.
    ordering.tags = [
      "dns"
      "idm"
      "ca"
      "app"
    ];
  };

  aedilis = mkHost "aedilis" {
    targetHost = "aedilis.neko-bicolor.ts.net";
    targetUser = "admin";
    tags = [ "dns" ];
  };

  augustus = mkHost "augustus" {
    targetHost = "augustus.plato-splunk.media";
    targetUser = "jacob";
    tags = [ "idm" ];
  };

  cicero = mkHost "cicero" {
    targetHost = "cicero.plato-splunk.media";
    targetUser = "jacob";
    tags = [ "ca" ];
  };

  praeconinus = mkHost "praeconinus" {
    targetHost = "praeconinus.neko-bicolor.ts.net";
    targetUser = "jacob";
    tags = [ "app" ];
    # aarch64-linux built on the x86_64 workstation; let the target substitute
    # cacheable paths instead of receiving the full closure over ssh.
    substituteOnDestination = true;
  };

  # Workstation itself: built by morph for parity/CI, but ACTIVATED locally by
  # scripts/deploy.sh (nixos-rebuild switch — morph-to-localhost adds nothing).
  nixos = mkHost "nixos" {
    targetHost = "localhost";
    targetUser = "jacob";
    tags = [ ];
    buildOnly = true;
  };
}
