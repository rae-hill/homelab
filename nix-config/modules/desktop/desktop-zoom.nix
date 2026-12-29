{
  flake.modules.nixos.desktop-zoom =
    { pkgs, ... }:
    {
      # No home-manager module :(
      # Use the 26.11 stable package: nixpkgs 26.11's programs.zoom-us module
      # still passes the deprecated *XdgDesktopPortalSupport flags, which make
      # pkgs-unstable.zoom-us warn (both currently ship 7.2.5.6661).
      programs.zoom-us = {
        enable = true;
        package = pkgs.zoom-us;
      };
    };
}
