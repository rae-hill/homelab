# calibre — feature aggregate. Preserves the `nixos.calibre` import name used by
# system-configs/augustus/default.nix. Importing it realizes the runtime AND
# registers the catalog entry; the caddy generator (imported once per host via
# homelab-service-*) renders the vhost.
{ inputs, ... }:
{
  flake.modules.nixos.calibre = {
    imports = with inputs.self.modules.nixos; [
      calibre-catalog
      calibre-service
    ];
  };
}
