# morph deployment for the homelab NixOS fleet (docs/morph-deploy-plan.md §7).
#
# Consumed by the devshell `deploy` command (scripts/deploy.sh) and directly:
#   morph deploy deploy/fleet.nix switch [--on <host>] [--passwd|--passcmd …]
#
# ── Flake bridge (ZERO duplication of the per-host module lists) ─────────────
# morph evaluates each host entry as a NixOS module through its own
# eval-machines.nix. Instead of re-listing every host's modules here (drift
# risk), each host imports the EXACT module list the flake itself evaluated
# (nixpkgs 26.05's `_module.args.modules` exposure,
# repos/nixpkgs-26.05/nixos/lib/eval-config.nix:118-144), with the flake's
# specialArgs reconstructed verbatim (`inputs` via network.specialArgs,
# per-host `pkgs-unstable` via a shim) and the evaluator pinned to the same
# nixpkgs-26.05 source (network.lib/evalConfig/runCommand). Each host then
# constructs its own pkgs from its own nixpkgs.config/overlays modules —
# exactly like the flake eval. morph adds only its own `deployment.*` options
# module on top (plus a healthcheck-commands.txt in system.extraDependencies
# — the sole, content-neutral delta vs the flake's toplevel drv). Verified:
# all five nodes' system.build.toplevel.drvPath evaluate through morph's
# eval-machines.nix, and info.machines.<host> parses as morph's Go expects
# (docs/morph-deploy-plan.md §7.2).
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
  # the original path. The git+file:// flakeref is REQUIRED (vs a plain path):
  # a plain-path getFlake carries no git metadata in this nix version, so
  # `self.rev` would be absent and homelab-api's dirty-tree deploy guard
  # (modules/homelab/homelab-api/systemd-service.nix) would throw even on a
  # clean tree. git+file:// mirrors flake-CLI semantics: clean tree → .rev
  # (HEAD), dirty tree → .dirtyRev and no .rev → the guard blocks the deploy,
  # exactly as intended.
  self = builtins.getFlake ("git+file://" + toString ./..);

  hostCfg = name: self.nixosConfigurations.${name};
  # The flake's per-host module list, exposed by nixpkgs 26.05's eval-config
  # (nixos/lib/eval-config.nix:118-130 modulesModule). NOTE: specialArgs are
  # NOT part of _module.args (they are externally-provided module args), so
  # `inputs`/`pkgs-unstable` are reconstructed below — identical expressions to
  # every system-configs/<host>/default.nix, hence identical values.
  hostModules = name: (hostCfg name)._module.args.modules;

  # flake.nix's outputs bind `outputs = { self, ... }@inputs`, so the internal
  # `inputs` = the locked input flakes + self. getFlake exposes the locked
  # inputs as `.inputs`; adding self reconstructs the exact attrset.
  inputs = self.inputs // {
    inherit self;
  };

  mkPkgsUnstable =
    system:
    import inputs.nixpkgs-unstable {
      inherit system;
      config.allowUnfree = true;
    };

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
    let
      system = (hostCfg name).pkgs.stdenv.hostPlatform.system;
    in
    {
      imports = hostModules name ++ [
        (
          { ... }:
          {
            # `pkgs-unstable` per host system (praeconinus is aarch64-linux),
            # identical to the flake's specialArgs construction. Config-level
            # `_module.args` is safe for it (value depends only on `system`,
            # never back on this config). `inputs` must NOT be provided this
            # way: modules like desktop-restic use `inputs.self.modules…` in
            # their IMPORTS lists, which are expanded before any config
            # exists — resolving `inputs` through config._module.args then
            # cycles (config → imports → inputs → config). `inputs` therefore
            # comes from network.specialArgs below (externally provided, same
            # for every host — it is the same flake).
            _module.args.pkgs-unstable = mkPkgsUnstable system;

            # The platform morph's evaluator must be told explicitly (it
            # evaluates with system = null; the flake passes `system =` to
            # nixosSystem, which turns it into this same assignment). pkgs is
            # deliberately NOT injected as an external instance: hosts set
            # nixpkgs.config/overlays in their own modules, and the nixpkgs
            # module asserts against mixing those with an externally created
            # pkgs. Each host therefore constructs its pkgs exactly like the
            # flake eval does (same nixpkgs source via network.evalConfig,
            # same overlays/config modules) — identical value, identical
            # toplevel.
            nixpkgs.hostPlatform = system;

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
    # Pin morph's evaluator to OUR nixpkgs-26.05 (data/eval-machines.nix head):
    # lib + eval-config.nix + phase-2 runCommand all come from the same
    # nixpkgs source the flake evaluates with. Deliberately NOT setting
    # network.pkgs: eval-machines would mkDefault it into every host's
    # nixpkgs.pkgs, tripping the "externally created instance" assertion for
    # hosts that set nixpkgs.config/overlays (augustus, nixos, aedilis, …).
    lib = (hostCfg "nixos").lib;
    # inputs.nixpkgs.outPath, NOT pkgs.path: the latter is a fingerprinted
    # wrapper path that is never materialized in the store ("path is not
    # valid" at eval); the input's outPath is the real nixpkgs-26.05 source
    # the flake's pkgs are built from.
    evalConfig = "${inputs.nixpkgs.outPath}/nixos/lib/eval-config.nix";
    runCommand = (hostCfg "nixos").pkgs.runCommand;
    # Externally-provided module args (eval-machines passes these straight to
    # eval-config, like nixosSystem's specialArgs). `inputs` MUST live here,
    # not in config._module.args — see the mkHost comment. Same attrset for
    # every host: it is the same flake; only pkgs-unstable is per-host and
    # lives in each host's shim module.
    specialArgs = { inherit inputs; };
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
