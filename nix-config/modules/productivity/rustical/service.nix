# rustical — CalDAV/CardDAV server (https://github.com/lennart-k/rustical).
#
# Termination & identity:
#   - Caddy terminates TLS with a Caddy-managed cert from the internal step-ca
#     on cicero (services.caddy.useInternalCA) and reverse-proxies to the
#     loopback TCP bind below (catalog entry in ./catalog.nix).
#   - Login is OIDC-only against Kanidm, gated on the `rustical.access` group;
#     DAV clients (and the future openclaw proton-bridge automation) use app
#     tokens minted in the web UI or via `rustical principals app-token`.
{ config, ... }:
let
  c = config.constants;
  svc = c.services.rustical;
in
{
  flake.modules.nixos.rustical-service =
    {
      config,
      inputs,
      pkgs,
      pkgs-unstable,
      ...
    }:
    let
      sopsFile = ./secrets + "/${config.networking.hostName}.yaml";
    in
    {
      # nixpkgs 26.05 (augustus's base) ships rustical 0.12.15 and its module
      # predates the 0.13 config reshuffle (http.host/port -> http.bind, bare
      # CLI -> `rustical serve`), so it cannot drive the unstable package.
      # Swap the base module out for the nixpkgs-unstable one (0.19.1), which
      # matches pkgs-unstable.rustical.
      disabledModules = [ "services/web-apps/rustical.nix" ];
      imports = [ "${inputs.nixpkgs-unstable}/nixos/modules/services/web-apps/rustical.nix" ];

      sops.secrets.rustical_restic_backup_passphrase = {
        inherit sopsFile;
        owner = "restic";
      };

      # rustical layers RUSTICAL_* env vars over /etc/rustical/config.toml via
      # figment (`__` = nesting separator), so the OIDC client secret never
      # enters the world-readable Nix store config. sops-nix renders this at
      # activation; systemd (root) parses EnvironmentFile before exec, so the
      # default root:root 0400 perms are sufficient for the DynamicUser unit.
      sops.templates."rustical-oidc-env" = {
        content = "RUSTICAL_OIDC__CLIENT_SECRET=${config.sops.placeholder.rustical_client_secret}";
      };

      services.rustical = {
        enable = true;
        package = pkgs-unstable.rustical;
        environmentFiles = [ config.sops.templates."rustical-oidc-env".path ];
        settings = {
          # Loopback TCP instead of the module's unix-socket default: the
          # catalog caddy generator renders `reverse_proxy 127.0.0.1:<port>`.
          http.bind = "127.0.0.1:${toString svc.port}";

          oidc = {
            name = "Kanidm";
            issuer = "https://${c.idm.domain}/oauth2/openid/${svc.clientId}";
            client_id = svc.clientId;
            # client_secret arrives via RUSTICAL_OIDC__CLIENT_SECRET (above).
            # Scopes must match the kanidm scopeMap in catalog.nix; rustical
            # reads user id + groups from the USERINFO endpoint.
            scopes = [
              "openid"
              "profile"
              "groups_name"
            ];
            claim_userid = "preferred_username";
            require_group = "rustical.access";
            # Principals are auto-created on first OIDC login.
            allow_sign_up = true;
          };

          frontend = {
            # OIDC-only web login; no local passwords to phish/brute-force.
            allow_password_login = false;
          };

          # OTLP/gRPC traces to the local tempo, same endpoint kanidm and caddy
          # use on augustus.
          tracing.endpoint = "http://127.0.0.1:${toString c.services.tempo.grpcPort}";
        };
      };

      # Short preferred_username ("rae", not "rae@idm.plato-splunk.media") so
      # rustical principals — and their CalDAV URLs (/caldav/principal/rae) —
      # stay clean. Merges into the catalog-generated client (the homelab-catalog
      # oidc generator does not cover this field).
      services.kanidm.provision.systems.oauth2.rustical.preferShortUsername = true;

      services.restic.backups.rustical = {
        user = "restic";
        repository = "/mnt/backups/rustical";
        initialize = true;
        passwordFile = config.sops.secrets.rustical_restic_backup_passphrase.path;
        paths = [ svc.stateDir ];
        timerConfig = {
          OnCalendar = "Mon..Sun *-*-* 23:30:00";
          Persistent = true;
        };
        package = pkgs.writeShellScriptBin "restic" ''
          exec /run/wrappers/bin/restic "$@"
        '';
      };

      # rustical runs under systemd DynamicUser with UMask 0007, so its state
      # files are 0660 <dynamic-uid>:rustical. The backup job joins the dynamic
      # "rustical" group to read them — the same trick upstream's NixOS test
      # uses for nginx. The group only resolves while rustical.service is
      # running (a backup during an outage fails and pages via failure-notifs,
      # which is the desired signal anyway).
      systemd.services.restic-backups-rustical.serviceConfig.SupplementaryGroups = [ "rustical" ];

      services.failure-notifs.attachServices = [
        "rustical"
        "restic-backups-rustical"
      ];
    };
}
