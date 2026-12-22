# Flake-module wrapper around the shared Alloy journald→Loki collector.
#
# The pipeline, its options and the DynamicUser/static-user split all live in
# alloy-collector-impl.nix, which is a plain NixOS module so that host-local
# modules can `imports = [ … ]` it directly. This wrapper exists only so a host
# config can say `nixos.alloy-collector` like every other shared module.
#
# Why the split matters: a module that defines `flake.modules.nixos.*` cannot be
# imported from inside a NixOS module. Nix then looks for a `flake` option in
# the host configuration and fails with "The option `flake' does not exist" —
# which is how this file came to exist.
{ ... }:
{
  flake.modules.nixos.alloy-collector = {
    imports = [ ./alloy-collector-impl.nix ];
  };
}
