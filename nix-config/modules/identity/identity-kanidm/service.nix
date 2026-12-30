{ config, ... }:
let
  c = config.constants;
  svc = c.services.kanidm;
  unix = c.unix;
in
{
  flake.modules.nixos.kanidm-service =
    {
      config,
      inputs,
      lib,
      pkgs,
      ...
    }:
    let
      inherit (config.security.acme.certs."${svc.domain}") directory;
      sopsFile = ./secrets + "/${config.networking.hostName}.yaml";
    in
    {
      # The catalog entry (catalog.nix) lives at the flake level and cannot read
      # host NixOS options; assert the two duplicated constants stay in sync.
      assertions = [
        {
          assertion = config.services.kanidm.provision.instanceUrl == "https://localhost:8443";
          message = "identity-kanidm/catalog.nix hardcodes instanceUrl https://localhost:8443; keep services.kanidm.provision.instanceUrl / server bindaddress in sync.";
        }
        {
          assertion = config.security.acme.certs."${svc.domain}".directory == "/var/lib/acme/${svc.domain}";
          message = "identity-kanidm/catalog.nix hardcodes the nixpkgs ACME cert directory /var/lib/acme/${svc.domain}.";
        }
      ];

      # Per-service sops file (module-local secrets/<host>.yaml). The restic backup
      # passphrase is restic-owned and rendered into a template for the
      # services.restic.backups.kanidm job below.
      sops.secrets = {
        kanidm_admin_passphrase = {
          inherit sopsFile;
          owner = "kanidm";
          group = "kanidm";
        };
        kanidm_idm_admin_passphrase = {
          inherit sopsFile;
          owner = "kanidm";
          group = "kanidm";
        };
        kanidm_restic_backup_passphrase = {
          inherit sopsFile;
          owner = "restic";
        };
      };
      sops.templates."kanidm-backup-passphrase" = {
        content = config.sops.placeholder.kanidm_restic_backup_passphrase;
        owner = "restic";
      };

      services.kanidm = {
        # 1.11 reached end-of-life 2026-12-01; kanidm upgrades must be sequential
        # (1.11 → 1.12) and `kanidmd domain upgrade-check` must pass BEFORE the
        # switch (https://kanidm.github.io/kanidm/master/server_updates.html).
        # Keep in lockstep with identity-kanidm-client.nix AND the
        # kanidm/radius container tag in modules/networking/networking-radius
        # (server ↔ radius container versions must match exactly).
        package = pkgs.kanidmWithSecretProvisioning_1_12;

        client = {
          enable = true;
          settings.uri = config.services.kanidm.server.settings.origin;
        };

        server = {
          enable = true;
          settings = {
            domain = svc.domain;
            origin = "https://${svc.domain}";
            ldapbindaddress = "127.0.0.1:636";
            bindaddress = "127.0.0.1:8443";

            tls_key = "${directory}/key.pem";
            tls_chain = "${directory}/fullchain.pem";

            online_backup = {
              versions = 7;
              path = svc.backupPath;
            };
          };
        };

        provision = {
          adminPasswordFile = config.sops.secrets.kanidm_admin_passphrase.path;
          idmAdminPasswordFile = config.sops.secrets.kanidm_idm_admin_passphrase.path;

          enable = true;
          autoRemove = true;

          groups = {
            "radius.access" = { };
            "radius.access_home" = { };
            "radius.access_guest" = { };
            "radius.access_private" = { };
            "radius.access_admin" = { };
            "radius.access_servers" = { };

            "openwebui.admins" = { };
            "openwebui.access" = { };

            "home-assistant.access" = { };
            "home-assistant.admins" = { };

            "nextcloud.admins" = { };
            "nextcloud.access" = { };

            "jellyfin.admins" = { };
            "jellyfin.access" = { };

            "planka.access" = { };
            "planka.admins" = { };
            "planka.project_owner" = { };

            "step-ca.access" = { };

            "homelab.admins" = { };
            "homelab.access" = { };
            "homelab.resume.printing" = { };
            "homelab.resume.tailoring" = { };
            "homelab.resume.coverletter" = { };

            "habitsync.access" = { };

            "grafana.access" = { };
            "grafana.admins" = { };

            "technitium.access" = { };
            "technitium.admins" = { };

            "rustical.access" = { };

            # POSIX (unix) login groups. POSIX *enablement* (gidnumber) is set
            # imperatively by the kanidm-posix oneshot — kanidm-provision cannot
            # manage POSIX attributes. These entries just ensure the groups exist
            # and carry membership.
            "${unix.groups.workstations.name}" = { };
            "${unix.groups.sysadmins.name}" = { };
          };

          persons = {
            "guest" = {
              displayName = "Guest Account";
              mailAddresses = [ "guest@a.plato-splunk.media" ];
              groups = [
                "radius.access"
                "radius.access_guest"
              ];
            };
            kaitlyn = {
              displayName = "Kaitlyn Hill";
              mailAddresses = [ "kaitlynxone@gmail.com" ];
              groups = [
                "radius.access"
                "radius.access_home"
                "planka.access"
                "planka.project_owner"
                "homelab.access"
                "habitsync.access"
              ];
            };
            # TODO: Remove deadname
            jacob = {
              displayName = "Jacob Alford";
              mailAddresses = [ "jacob@plato-splunk.media" ];
              groups = [
                "planka.access"
                "planka.project_owner"
                "planka.admins"

                "step-ca.access"
              ];
            };
            rae = {
              displayName = "Rae Hill";
              mailAddresses = [ "rae@plato-splunk.media" ];
              groups = [
                "radius.access"
                "radius.access_home"

                "openwebui.admins"
                "openwebui.access"

                "nextcloud.admins"
                "nextcloud.access"

                "jellyfin.admins"
                "jellyfin.access"

                "home-assistant.access"
                "home-assistant.admins"

                "planka.access"
                "planka.project_owner"
                "planka.admins"

                "step-ca.access"

                "homelab.admins"
                "homelab.resume.printing"
                "homelab.resume.tailoring"
                "homelab.resume.coverletter"

                "habitsync.access"

                "grafana.access"
                "grafana.admins"

                "technitium.access"
                "technitium.admins"

                "rustical.access"

                # POSIX (unix) login — workstation greeter + sudo via map_group.
                "${unix.groups.workstations.name}"
                "${unix.groups.sysadmins.name}"
              ];
            };
            "g1447dk9fp" = {
              displayName = "Rae's iPhone";
              mailAddresses = [ "G1447DK9FP@a.plato-splunk.media" ];
              groups = [
                "radius.access"
                "radius.access_admin"
              ];
            };
            "d2tn90jvjv" = {
              displayName = "Rae's iPad";
              mailAddresses = [ "D2TN90JVJV@a.plato-splunk.media" ];
              groups = [
                "radius.access"
                "radius.access_admin"
              ];
            };
            "w9pry4jlcy" = {
              displayName = "mbp";
              mailAddresses = [ "W9PRY4JLCY@a.plato-splunk.media" ];
              groups = [
                "radius.access"
                "radius.access_admin"
              ];
            };
            "c0wr4xr52g" = {
              displayName = "mini";
              mailAddresses = [ "C0WR4XR52G@a.plato-splunk.media" ];
              groups = [
                "radius.access"
                "radius.access_servers"
              ];
            };
            "grafana-mini" = {
              displayName = "mini";
              mailAddresses = [ "grafana-mini@a.plato-splunk.media" ];
              groups = [
                "grafana.access"
              ];
            };
          };
        };
      };

      # Caddy https vhost + the idm ACME challenge vhost + the cert are now generated from the
      # catalog (modules/identity/identity-kanidm/catalog.nix). The ldap route and its DNS record are REMOVED
      # (approved: homelab is OIDC-exclusive, LDAP unused). The server's own LDAP bindaddress
      # setting is kept for config parity, but nothing routes to it.

      users.groups.idm.members = [
        "caddy"
        "kanidm"
      ];

      services.restic.backups.kanidm = {
        user = "restic";
        repository = "/mnt/backups/kanidm";
        initialize = true;
        passwordFile = config.sops.templates."kanidm-backup-passphrase".path;
        paths = [ svc.backupPath ];
        timerConfig = {
          OnCalendar = "Mon..Sun *-*-* 23:30:00";
          Persistent = true;
        };
        package = pkgs.writeShellScriptBin "restic" ''
          exec /run/wrappers/bin/restic "$@"
        '';
      };

      systemd.services.kanidm.environment = {
        KANIDM_OTEL_GRPC_URL = "http://127.0.0.1:${toString c.services.tempo.grpcPort}";
      };

      services.failure-notifs.attachServices = [
        "kanidm"
        "restic-backups-kanidm"
        "kanidm-posix-provision"
      ];
    };
}
