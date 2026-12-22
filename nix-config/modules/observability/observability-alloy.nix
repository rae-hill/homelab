# augustus runs the central observability stack, so its collector pushes to the
# Loki on the same host. Plaintext loopback is correct here: the traffic never
# leaves the machine, and the nixpkgs module's DynamicUser already has the
# systemd-journal group, which is the only privilege a journald reader needs.
#
# The journald pipeline itself (source, relabel rules, replay window) lives in
# alloy-collector-impl.nix; this file only names the destination.
{ config, ... }:
let
  c = config.constants;
  lokiSvc = c.services.loki;
in
{
  flake.modules.nixos.alloy = {
    imports = [ ./alloy-collector-impl.nix ];

    services.alloy-collector = {
      enable = true;
      pushUrl = "http://127.0.0.1:${toString lokiSvc.port}/loki/api/v1/push";
      attachFailureNotifs = true;
    };
  };
}
