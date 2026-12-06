# NixOS (systemd) implementation of the YubiKey-attested step-ca client-cert
# renewal service — plan §6 Model A, superseding both the standalone MBP script
# (`step ca renew --daemon --exec 'ykman piv certificates import …'`) and the
# plan §2.4 home-manager sketch: the token is machine-bound (it lives
# permanently in the workstation), so a SYSTEM service is the right shape, and
# nix-darwin gets the identical options via darwin.nix.
#
# Unit layout (per enabled host):
#
#   yubikey-client-cert.service   long-running `step ca renew --daemon`
#                                 (renewScript wrapper: readiness gate + exec)
#   yubikey-client-cert-bootstrap manual one-shot issuance (in system PATH,
#                                 NOT a unit — enrollment is interactive and
#                                 gated on physical presence + CA-side
#                                 allowlist deploys; see the runbook)
#
# Key-absence design (documented per the feature brief): NO udev trigger, NO
# crash-loop. The renewScript wrapper polls `ykman list --serials` (plus the
# cert file and PIN secret) every 60s until the expected token is present, then
# execs the step daemon, which from then on absorbs renewal failures in-process
# (1-minute retry loop, renew.go:549-556) without exiting. systemd
# Restart=on-failure/RestartSec=60 only covers wrapper/daemon crashes. The unit
# is deliberately NOT wired to failure-notifs: nixos (the only Linux host with a
# token today) has no failure-notifs stack, and the wait-loop design means an
# unplugged token never reaches "failed" state anyway.
{ config, ... }:
let
  c = config.constants;
  yk = c.yubikeyClientCert;
in
{
  flake.modules.nixos.yubikey-client-cert =
    {
      config,
      lib,
      pkgs,
      ...
    }:
    let
      cfg = config.services.yubikey-client-cert;
      # Scripts are built whenever a serial is configured — even while
      # enable = false — so the ShellCheck gate (shellcheck.nix) lints them
      # before enrollment, and pre-enrollment evals stay green.
      scripts = if cfg.serial == null then null else yk.mkScripts pkgs cfg;
    in
    {
      imports = [
        (yk.optionsModule {
          caUrl = c.ca.url;
          rootCert = toString c.ca.rootCert;
        })
      ];

      config = lib.mkMerge [
        # Internal harvest list for flake.lintedShellScripts (shellcheck.nix).
        (lib.mkIf (scripts != null) {
          services.yubikey-client-cert._lintScripts = [
            scripts.importScript
            scripts.renewScript
            scripts.bootstrapScript
          ];
        })

        (lib.mkIf cfg.enable {
          assertions = [
            {
              assertion = cfg.serial != null;
              message = "services.yubikey-client-cert.serial must be set when the service is enabled";
            }
          ];

          # PIN delivery: module-local sops file (secrets/<host>.yaml, created
          # at live enrollment — see docs/yubikey-client-cert-runbook.md §7).
          # Rendered to the pinFile default /run/secrets/yk_client_pin, which
          # the yubikey: URI consumes via pin-source=. The management key and
          # PUK live in the SAME sops file but are deliberately NOT declared
          # here: they are enrollment-time-only material resolved via
          # secretspec (modules/identity/identity-yubikey-client-cert/
          # secretspec.toml), never rendered to /run/secrets on every boot.
          sops.secrets.yk_client_pin = {
            sopsFile = ./secrets + "/${config.networking.hostName}.yaml";
            owner = cfg.user;
            group = cfg.group;
            mode = "0400";
          };

          systemd.tmpfiles.rules = [
            "d ${cfg.stateDir} 0700 ${cfg.user} ${cfg.group} -"
          ];

          systemd.services.yubikey-client-cert = {
            description = "Keep the YubiKey PIV step-ca client certificate renewed";
            wants = [ "network-online.target" ];
            after = [ "network-online.target" ];
            wantedBy = [ "multi-user.target" ];
            serviceConfig = {
              Type = "simple";
              ExecStart = lib.getExe scripts.renewScript;
              User = cfg.user;
              Group = cfg.group;
              # Crash-only backstop: the readiness gate + the daemon's internal
              # 1-minute retry loop mean Restart fires only on real crashes
              # (e.g. step-kms-plugin killed by OOM). 60s keeps any residual
              # restart cycle far from a hot loop.
              Restart = "on-failure";
              RestartSec = 60;
            };
          };

          # Bootstrap helper on the system PATH (`sudo
          # yubikey-client-cert-bootstrap`) — manual enrollment only.
          environment.systemPackages = [ scripts.bootstrapScript ];
        })
      ];
    };
}
