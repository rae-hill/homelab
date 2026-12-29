{ inputs, ... }:
{
  flake.modules.nixos.host-cicero-system =
    {
      lib,
      config,
      pkgs,
      ...
    }:
    {
      # Boot (system-boot-systemd), networking/DNS (system-networking), locale
      # (system-locale), and allowUnfree (system-nix-base) come from modules/system
      # — wired in default.nix. Only cicero-specific settings live here.

      # nixpkgs 26.11's home-assistant module enables bluetooth when a
      # bluetooth-using component (default_config/esphome) is present; keep it
      # off explicitly on this headless server.
      hardware.bluetooth = {
        enable = lib.mkForce false;
      };

      networking.hosts = {
        "127.0.0.1" = [
          "ca.plato-splunk.media"
          "cicero-metrics.plato-splunk.media"
          "ca-monitoring.plato-splunk.media"
        ];
      };

      environment.sessionVariables = {
        CA_URL = "https://ca.plato-splunk.media";
        CA_FINGERPRINT = "56c220018d0c65d5283d46d7c769eb471c18b2e903b205a9457261b2c52f2392";
      };

      services.getty.autologinUser = "jacob";

      services.xserver.xkb = {
        layout = "us";
        variant = "";
      };

      # Systemd failure notifications, direct to Pushover (failure-notifs
      # module). cicero-exclusive services attach in their own modules per the
      # nix-services skill's placement rules (step-ca in identity-step-ca, alloy
      # in ./observability/alloy.nix); the shared/host-level services this host
      # runs attach here: caddy (reverse proxy for the CA + observability
      # vhosts) and tailscaled (the management path to this CA host).
      services.failure-notifs = {
        enable = true;
        attachServices = [
          "caddy"
          "tailscaled"
        ];
      };

      system.stateVersion = "25.11";
    };
}
