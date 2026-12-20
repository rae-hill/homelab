{ inputs, ... }:
{
  flake.modules.nixos.host-praeconinus-system =
    {
      lib,
      config,
      pkgs,
      ...
    }:
    {
      # Boot (system-boot-generic), networking/DNS (system-networking +
      # system-networking-forwarding), locale (system-locale), and allowUnfree
      # (system-nix-base) come from modules/system — wired in default.nix.

      services.getty.autologinUser = "jacob";

      # Praeconinus is network-isolated from step-ca, so management access is
      # Tailscale SSH (tailnet identity + tailnet SSH policy) instead of
      # step-ca user certificates. The `--ssh` flag is declared in the shared
      # nixos.deployer-target module (system-configs/praeconinus/default.nix),
      # which every CI deploy host imports — `services.tailscale.extraSetFlags`
      # is list-valued and CONCATENATES (system-networking.nix comment), so a
      # second declaration here would emit `--ssh --ssh`. `tailscale set --ssh`
      # is runtime state the module's tailscaled-set oneshot re-applies on each
      # activation (nixpkgs 26.05 tailscale.nix extraSetFlags).
      # Owner practice confirmed 2026-12-08.

      # Systemd failure notifications, direct to Pushover (failure-notifs
      # module). Attach the shared/host-level services this host runs: caddy
      # (reverse proxy for the public API/UI), homelab-api + its secret
      # provisioner, and tailscaled — praeconinus is network-isolated from
      # step-ca, so Tailscale SSH IS the management path and losing it is
      # page-worthy.
      services.failure-notifs = {
        enable = true;
        attachServices = [
          "caddy"
          "homelab-api"
          "homelab-secret-provisioner"
          "tailscaled"
        ];
      };

      system.stateVersion = "25.05";
    };
}
