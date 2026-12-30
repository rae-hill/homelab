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
  flake.modules.nixos.deployer-target =
    { pkgs, ... }:
    {
      imports = with inputs.self.modules.nixos; [
        deployer-user
        deployer-sudoers
      ];

      # Tailnet SSH for the CI identity. The tailscaled-set oneshot (wantedBy
      # tailscaled.service) runs at boot and whenever tailscaled starts, setting
      # --ssh in tailscaled's state; it is inactive otherwise, so switch does not
      # revisit it.
      services.tailscale.extraSetFlags = [ "--ssh" ];

      # NEVER restart tailscaled during switch-to-configuration: the CI deploy
      # session IS Tailscale SSH, so a tailscaled restart kills the very command
      # running the activation. nixpkgs sets stopIfChanged=false (restart rather
      # than stop+start), which still drops the session whenever the tailscale
      # package/unit changes — hit live on the 26.05→26.11 rollout (aedilis:
      # tailscale 1.104.5→1.106.3, switch-to-configuration interrupted
      # mid-switch). This is a standing deploy-path property, not a one-off:
      # any future tailscale bump would otherwise break the rollout the same way.
      # Tradeoff: after a tailscale package/unit change the new binary takes
      # effect at the next reboot or manual `systemctl restart tailscaled`
      # (deploying-hosts skill); the running daemon stays healthy meanwhile.
      systemd.services.tailscaled.restartIfChanged = false;

      # NetworkManager-wait-online (nm-online -s) keeps its boot-time
      # network-online.target ordering guarantee, but during a full OS upgrade's
      # mass unit restart NetworkManager + wait-online restart together and
      # nm-online's default 60s budget (NM_ONLINE_TIMEOUT) expired, leaving a
      # failed unit that blocked 26.11's Grafana (wants/after
      # network-online.target) and failed the activation. Give the gate a wider
      # budget instead of disabling it (boot ordering stays intact): pass
      # `--timeout=180` explicitly and clear the packaged ExecStart first (so the
      # drop-in replaces rather than appends it). nm-online 1.58.1 reads
      # NM_ONLINE_TIMEOUT as the default and `-t/--timeout` overrides it
      # (src/nm-online/nm-online.c); TimeoutStartSec gives systemd headroom.
      systemd.services.NetworkManager-wait-online.serviceConfig = {
        ExecStart = [
          ""
          "${pkgs.networkmanager}/bin/nm-online -s -q --timeout=180"
        ];
        TimeoutStartSec = "240s";
      };
    };
}
