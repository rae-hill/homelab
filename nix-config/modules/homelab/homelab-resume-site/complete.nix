{ config, inputs, ... }:
let
  resumeSiteUrl = config.constants.services.homelab.resumeSiteUrl;
in
{
  flake.modules.nixos.resume-site = {
    imports = with inputs.self.modules.nixos; [
      resume-site-service
    ];
  };

  # The PDF print service renders from this origin instead of the public
  # GitHub Pages deployment. mkDefault so a host-level override still wins.
  flake.modules.nixos.resume-site-service =
    { lib, ... }:
    {
      services.homelab-api.resumeSiteUrl = lib.mkDefault resumeSiteUrl;
    };
}
