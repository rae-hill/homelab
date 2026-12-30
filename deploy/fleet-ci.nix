# morph deployment for the homelab NixOS fleet — CI path
# (docs/agentic-cicd-plan.md §8.2). Driven by .github/workflows/deploy.yml on
# every merge to main:
#
#   nix develop --command morph deploy deploy/fleet-ci.nix switch
#
# Differences from deploy/fleet.nix (the manual/break-glass file), and ONLY
# these — everything else (flake bridge, health check, tag ordering) comes
# from the shared deploy/lib.nix:
#
#  1. targetUser = "deployer" on all four NixOS hosts — the CI login is the
#     restricted service user (modules/deploy/deployer-user.nix +
#     deployer-sudoers.nix), never jacob/admin.
#  2. targetHost = the MagicDNS names for ALL hosts, including augustus and
#     cicero. The CI leg reaches hosts only through the tailnet (the workflow's
#     Tailscale action joins the runner as tag:client-deploy), so public DNS is neither
#     needed nor wanted — and praeconinus's isolation from step-ca (option A,
#     §8.5) is preserved: nothing here depends on step-ca or Kanidm.
#  3. The `nixos` (workstation) entry is DROPPED: the workstation and the
#     home-manager configs are excluded from CI by owner requirement.
#  4. every host sets substituteOnDestination = true: praeconinus (aarch64
#     cross-built on x86) for the original cross-build relief, and all hosts
#     so a full OS upgrade's cacheable closure paths come from
#     cache.nixos.org instead of being copied over the Tailscale SSH link
#     (26.05->26.11: ~18 GB / 2093 paths per x86 host at ~3 MB/s = ~90 min;
#     1773 of those paths are on cache.nixos.org, leaving ~1.6 GB local).
#
# Why a second file instead of env-var branching inside fleet.nix: morph
# evaluation is impure (`builtins.getFlake` on a path) so `builtins.getEnv`
# would technically work, but an impure env-dependent fleet definition is
# exactly the kind of invisible divergence fleet.nix's SYNC warning guards
# against. Two files over one shared lib keep the manual path untouched
# (break-glass must keep working verbatim).
let
  lib' = import ./lib.nix { };
in
{
  network = lib'.network;

  aedilis = lib'.mkHost "aedilis" {
    targetHost = "aedilis.neko-bicolor.ts.net";
    targetUser = "deployer";
    tags = [ "dns" ];
    substituteOnDestination = true;
  };

  augustus = lib'.mkHost "augustus" {
    targetHost = "augustus.neko-bicolor.ts.net";
    targetUser = "deployer";
    tags = [ "idm" ];
    substituteOnDestination = true;
  };

  cicero = lib'.mkHost "cicero" {
    targetHost = "cicero.neko-bicolor.ts.net";
    targetUser = "deployer";
    tags = [ "ca" ];
    substituteOnDestination = true;
  };

  praeconinus = lib'.mkHost "praeconinus" {
    targetHost = "praeconinus.neko-bicolor.ts.net";
    targetUser = "deployer";
    tags = [ "app" ];
    # aarch64-linux built on the x86_64-linux runner; let the target substitute
    # cacheable paths instead of receiving the full closure over ssh.
    substituteOnDestination = true;
  };
}
