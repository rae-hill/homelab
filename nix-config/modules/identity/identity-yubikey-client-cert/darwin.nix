# nix-darwin (launchd) counterpart of the yubikey-client-cert service — same
# options schema and same wrapper scripts as the NixOS module (lib.nix), so a
# host config is portable across platforms. Replaces the standalone MBP
# `renew_yk_cert` launchd job (decommission steps: docs/yubikey-client-cert-
# runbook.md §10).
#
# No token is enrolled on mini today; the module is imported there for parity
# and stays inert until `enable = true` + a configured `serial` + a `pinFile`
# delivered by whatever secret mechanism that host uses (no sops wiring is
# declared on darwin — pinFile has no darwin default provisioning).
{ config, ... }:
let
  c = config.constants;
  yk = c.yubikeyClientCert;
in
{
  flake.modules.darwin.yubikey-client-cert =
    {
      config,
      lib,
      pkgs,
      ...
    }:
    let
      cfg = config.services.yubikey-client-cert;
      scripts = if cfg.serial == null then null else yk.mkScripts pkgs cfg;
    in
    {
      imports = [
        (yk.optionsModule {
          caUrl = c.ca.url;
          rootCert = toString c.ca.rootCert;
        })
      ];

      config = lib.mkIf cfg.enable {
        assertions = [
          {
            assertion = cfg.serial != null;
            message = "services.yubikey-client-cert.serial must be set when the service is enabled";
          }
          {
            assertion = scripts != null;
            message = "services.yubikey-client-cert: internal error — scripts missing while enabled";
          }
        ];

        launchd.daemons.yubikey-client-cert = {
          command = lib.getExe scripts.renewScript;
          serviceConfig = {
            # The wrapper's readiness gate never exits while waiting, so
            # KeepAlive only fires on daemon crashes; ThrottleInterval=60 is
            # the launchd-side backstop against fast respawns.
            KeepAlive = true;
            RunAtLoad = true;
            ThrottleInterval = 60;
            UserName = cfg.user;
            GroupName = cfg.group;
            StandardOutPath = "/var/log/yubikey-client-cert.out.log";
            StandardErrorPath = "/var/log/yubikey-client-cert.err.log";
          };
        };

        # stateDir has no tmpfiles equivalent on darwin — the bootstrap script
        # mkdir -p's it, and launchd runs as root by default anyway.

        environment.systemPackages = [ scripts.bootstrapScript ];
      };
    };
}
