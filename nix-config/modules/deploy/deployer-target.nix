# CI deploy targets (docs/agentic-cicd-plan.md §8.3) — one import for every
# NixOS host the merge-triggered workflow deploys to.
#
# Adds:
#   1. the restricted `deployer` login (deployer-user.nix);
#   2. activation-only sudo for it (deployer-sudoers.nix);
#   3. Tailscale SSH (`--ssh`) so tailscaled authenticates the `tag:client-deploy` node
#      against the tailnet ACL (sshd is bypassed entirely on this path).
#
# praeconinus already carried a hand-written `--ssh` (its management path is
# Tailscale SSH, network-isolated from step-ca); it now gets the flag from
# here like every other host, and its host module no longer sets it — the
# option is list-valued and definitions CONCATENATE
# (system-networking.nix's comment warns about exactly this), so two
# declarations would emit `--ssh --ssh`.
{ inputs, ... }:
{
  flake.modules.nixos.deployer-target = {
    imports = with inputs.self.modules.nixos; [
      deployer-user
      deployer-sudoers
    ];

    # Tailnet SSH for the CI identity. The tailscaled-set oneshot re-applies
    # the flag on every activation (nixpkgs 26.05 tailscale.nix extraSetFlags),
    # so activation cannot silently drop the CI ingress.
    services.tailscale.extraSetFlags = [ "--ssh" ];
  };
}
