# uxplay (AirPlay receiver) — merged from the old services/uxplay.nix (avahi
# mDNS publishing) and features/home/desktop/desktop-uxplay.nix (package).
{ inputs, ... }:
{
  # NixOS
  flake.modules.nixos.desktop-uxplay = { pkgs, ... }: {
    environment.systemPackages = with pkgs; [
      uxplay
    ];

    services.avahi = {
      enable = true;
      nssmdns4 = true;
      # nixpkgs 26.11 replaced the `publish.{enable,userServices}` booleans with
      # the avahi-daemon.conf settings (inverted semantics: disable-* = false).
      # These four keys mirror the module's own legacy-option translation
      # (avahi-daemon.nix), verified against services.avahi.settings.publish.
      settings.publish = {
        "disable-publishing" = false;
        "disable-user-service-publishing" = false;
        "publish-addresses" = true;
        "publish-workstation" = true;
      };
      openFirewall = true;
    };
  };

  flake.modules.nixos.desktop-uxplay-gnome = { pkgs, ... }: {
    environment.systemPackages = with pkgs; [
      gnomeExtensions.uxplay-control
    ];
  };
}
