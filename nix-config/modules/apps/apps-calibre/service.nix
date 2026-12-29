# calibre — runtime: calibre-web (web UI, behind Caddy) + calibre-server (Content
# server, loopback-only) sharing one library under /var/lib/calibre/library, with
# a restic backup to the CIFS share at /mnt/backups/calibre.
{ config, ... }:
let
  svc = config.constants.services.calibre;

  libraryDir = svc.libraryDir;
  calibreWebDir = svc.stateDir;
in
{
  flake.modules.nixos.calibre-service =
    {
      config,
      lib,
      pkgs,
      ...
    }:
    let
      sopsFile = ./secrets + "/${config.networking.hostName}.yaml";
    in
    {
      # Per-service sops file (module-local secrets/<host>.yaml); the restic
      # passphrase belongs to the backup job.
      sops.secrets.calibre_restic_backup_passphrase = {
        inherit sopsFile;
        owner = "restic";
      };

      # Shared group: both calibre-web and calibre-server run with this as their
      # primary group so they can read/write the one library directory.
      users.groups.calibre = { };

      # Directories: the library is group-writable by the calibre group; the
      # calibre-web state dir is created by the module's own tmpfiles rule
      # (0700 calibre-web:calibre).
      systemd.tmpfiles.rules = [
        "d /var/lib/calibre 0755 root root -"
        "d ${libraryDir} 2775 calibre-web calibre -"
      ];

      # Seed an empty Calibre library on first boot: calibre-web refuses to
      # start without metadata.db, and calibredb creates the empty database
      # when asked to list a non-existent library.
      systemd.services.calibre-library-init = {
        description = "Initialize the Calibre library database if missing";
        wantedBy = [ "multi-user.target" ];
        before = [
          "calibre-web.service"
          "calibre-server.service"
        ];
        environment.HOME = calibreWebDir;
        serviceConfig = {
          Type = "oneshot";
          RemainAfterExit = true;
          User = "calibre-web";
          Group = "calibre";
        };
        script = ''
          set -euo pipefail
          if [ ! -f "${libraryDir}/metadata.db" ]; then
            mkdir -p "${libraryDir}"
            ${pkgs.calibre}/bin/calibredb --library-path "${libraryDir}" list >/dev/null
            echo "initialized empty Calibre library at ${libraryDir}"
          fi
        '';
      };

      # calibre-web: the web UI, behind Caddy at https://calibre.plato-splunk.media.
      services.calibre-web = {
        enable = true;
        listen.ip = "127.0.0.1";
        listen.port = svc.port;
        user = "calibre-web";
        group = "calibre";
        dataDir = calibreWebDir;
        options = {
          calibreLibrary = libraryDir;
          enableBookConversion = true;
          enableBookUploading = true;
        };
      };

      # calibre-server: the Content server (OPDS/browse/read), loopback-only.
      # No auth is configured because it is not exposed outside the host; if it
      # is ever added to the catalog it must first be given --enable-auth and a
      # user database (calibre-server --userdb ... --manage-users -- add ...).
      services.calibre-server = {
        enable = true;
        libraries = [ libraryDir ];
        host = "127.0.0.1";
        port = svc.serverPort;
        user = "calibre-server";
        group = "calibre";
      };

      # Both services depend on the library-init oneshot completing first.
      systemd.services.calibre-web = {
        after = [ "calibre-library-init.service" ];
        wants = [ "calibre-library-init.service" ];
      };
      systemd.services.calibre-server = {
        after = [ "calibre-library-init.service" ];
        wants = [ "calibre-library-init.service" ];
      };

      # Restic backup to the SMB/CIFS share mounted at /mnt/backups.
      services.restic.backups.calibre = {
        user = "restic";
        repository = "/mnt/backups/calibre";
        initialize = true;
        passwordFile = config.sops.secrets.calibre_restic_backup_passphrase.path;
        paths = [
          libraryDir
          calibreWebDir
        ];
        timerConfig = {
          OnCalendar = "Mon..Sun *-*-* 23:30:00";
          Persistent = true;
        };
        package = pkgs.writeShellScriptBin "restic" ''
          exec /run/wrappers/bin/restic "$@"
        '';
      };

      services.failure-notifs.attachServices = [
        "calibre-web"
        "calibre-server"
        "restic-backups-calibre"
      ];
    };
}
