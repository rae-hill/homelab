# Shared Grafana Alloy journald→Loki collector.
#
# WHY THIS MODULE EXISTS. Before it there were three unshared collector
# implementations: the augustus module (loopback, no TLS), a host-local cicero
# copy (mTLS client cert, static user), and a third buried in the Technitium
# module (caller-supplied cert files, wired from aedilis/technitium.nix). The
# next host needing a collector — the workstation `nixos`, so the deploy
# dashboard can show activation events — would have been the fourth copy of the
# same five relabel rules. This module is that pipeline written once; callers
# supply only the destination and the credential plumbing, and opt in with
# `imports = [ inputs.self.modules.nixos.alloy-collector ]` (the same
# cross-module import style as system-configs/cicero/observability/complete.nix).
#
# WHY IT IS ONE FILE. nix-config/modules/ is imported wholesale by import-tree
# (flake.nix:60), so EVERY .nix file under it must be a flake-parts module —
# there is no place in that tree for a bare NixOS module. Splitting the pipeline
# into an `alloy-collector-impl.nix` and a wrapper that imports it by path makes
# Nix evaluate the impl in flake scope and fail with "The option `environment'
# does not exist", because flake scope has no `environment`. One file, one flake
# module.
#
# WHAT IS GENERIC vs WHAT IS NOT. The journald source, the five relabel rules
# and the replay window are identical everywhere and live here. Only two things
# genuinely differ between hosts:
#
#   loopback (augustus) — Loki is on the same host, so the push is plaintext to
#   127.0.0.1 and the nixpkgs module default (DynamicUser = true) is correct:
#   nothing to read beyond the journal, which the systemd-journal group already
#   grants.
#
#   remote (cicero, later the workstation) — the push crosses the network to
#   augustus/loki-push.plato-splunk.media and must present a client certificate.
#   A DynamicUser cannot read a group-owned key, so setting `tls` switches Alloy
#   to a static `alloy` user and expects the caller to name the key's group in
#   `extraGroups`.
#
# The nixpkgs module (nixos/modules/services/monitoring/alloy.nix:117-125)
# already sets SupplementaryGroups = [ "systemd-journal" ] and
# StateDirectory = "alloy", so neither is repeated here. serviceConfig list
# attributes concatenate, so repeating the group would render
# `SupplementaryGroups=systemd-journal systemd-journal` in the unit — which is
# exactly what the pre-refactor augustus module did. Not duplicating it is the
# one intentional change to augustus's unit, and it is behaviourally identical.
#
# The TLS config is a plain file read, so cert existence is the caller's
# problem: pass `certUnit` and Alloy gets After=/Wants= on it, otherwise Alloy
# can start before its own key is written and stay failed until restarted.
#
# The Technitium collector (networking-technitium/options.nix) is deliberately
# NOT converted here: it takes caller-supplied paths rather than deriving them
# from an ACME cert, and it lives inside a module whose option namespace belongs
# to the DNS service. Folding it in is a separate change with its own blast
# radius; leaving it costs nothing until someone touches it.
{ config, ... }:
# `constants` is a flake-parts option (service-registry.nix), so it is read at
# the OUTER scope, exactly like deploy-ssh-cert.nix:41. Reading config.constants
# inside the NixOS module below fails with "attribute 'constants' missing" —
# that `config` is the NixOS one, which has no constants option.
let
  c = config.constants;
  alloySvc = c.services.alloy;
in
{
  flake.modules.nixos.alloy-collector =
    {
      config,
      lib,
      ...
    }:
    let
      cfg = config.services.alloy-collector;

      # Alloy HCL is whitespace-insensitive, so the TLS stanza is assembled as
      # its own string rather than fighting the heredoc's indentation.
      tlsFields = lib.optionalString (cfg.tls != null) ''
        tls_config {
          ca_file     = "${cfg.tls.caFile}"
          cert_file   = "${cfg.tls.certFile}"
          key_file    = "${cfg.tls.keyFile}"
        }
      '';
    in
    {
      options.services.alloy-collector = {
        enable = lib.mkEnableOption "Grafana Alloy journald→Loki log shipping";

        pushUrl = lib.mkOption {
          type = lib.types.str;
          example = "http://127.0.0.1:3100/loki/api/v1/push";
          description = ''
            Full Loki push endpoint, including the `/loki/api/v1/push` path. Use
            a loopback URL with `tls = null` when Loki is on this host, and an
            HTTPS URL with `tls` set when it is not.
          '';
        };

        maxAge = lib.mkOption {
          type = lib.types.str;
          default = "12h";
          description = ''
            How far back Alloy replays the journal on start. This is also the
            retry window: after this long with failed pushes the backlog is
            dropped, so a longer window recovers longer outages at the cost of
            replay volume on every start.
          '';
        };

        tls = lib.mkOption {
          type = lib.types.nullOr (
            lib.types.submodule {
              options = {
                caFile = lib.mkOption {
                  type = lib.types.path;
                  description = "CA bundle used to verify the remote Loki.";
                };
                certFile = lib.mkOption {
                  type = lib.types.path;
                  description = "Client certificate presented to the remote Loki (PEM, full chain).";
                };
                keyFile = lib.mkOption {
                  type = lib.types.path;
                  description = "Client private key for `certFile`.";
                };
              };
            }
          );
          default = null;
          description = ''
            mTLS client credentials for a remote Loki. `null` (the default)
            selects the loopback-plaintext shape and keeps the nixpkgs
            DynamicUser; setting it switches Alloy to a static `alloy` user so
            the key is readable.
          '';
        };

        extraGroups = lib.mkOption {
          type = lib.types.listOf lib.types.str;
          default = [ ];
          description = ''
            Extra groups for the static Alloy user, typically the group owning
            the TLS key. Ignored when `tls = null`, because a DynamicUser has no
            group membership to speak of.
          '';
        };

        certUnit = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          description = ''
            systemd unit that writes the certificates, e.g.
            `acme-example.service`. Alloy gets After=/Wants= on it so it does
            not race first issuance. Ignored when `tls = null`.
          '';
        };

        attachFailureNotifs = lib.mkOption {
          type = lib.types.bool;
          default = false;
          description = ''
            Attach `failure-notifs@` to the Alloy unit. Defaults to false
            because `services.failure-notifs` exists only on hosts that import
            the homelab-failure-notifs module, and the workstation deliberately
            does not. Hosts that do import it should opt in: a dead collector
            means that host goes dark in log terms with nothing saying so.
          '';
        };
      };

      config = lib.mkIf cfg.enable {
        services.alloy = {
          enable = true;
          extraFlags = [
            "--server.http.listen-addr=127.0.0.1:${toString alloySvc.port}"
            "--disable-reporting"
          ];
        };

        environment.etc."alloy/config.alloy".text = ''
            // Discover all systemd journal entries (services + podman containers)
            loki.source.journal "systemd" {
              relabel_rules = loki.relabel.journal.rules
              forward_to    = [loki.write.push.receiver]
              max_age       = "${cfg.maxAge}"
            }

            // Relabel rules to extract useful metadata
            loki.relabel "journal" {
              forward_to = []

              rule {
                source_labels = ["__journal__systemd_unit"]
                target_label  = "unit"
              }

              rule {
                source_labels = ["__journal__hostname"]
                target_label  = "hostname"
              }

              rule {
                source_labels = ["__journal_priority_keyword"]
                target_label  = "syslevel"
              }

              rule {
                source_labels = ["__journal_container_name"]
                target_label  = "container"
              }

              rule {
                source_labels = ["__journal__transport"]
                target_label  = "transport"
              }
            }

            // Push logs to Loki
            loki.write "push" {
              endpoint {
                url = "${cfg.pushUrl}"
          ${tlsFields}    }
            }
        '';

        # A DynamicUser cannot read a group-owned key, so the remote shape needs
        # a real account. SupplementaryGroups is not set here: the nixpkgs
        # module's systemd-journal entry is still part of the merge and list
        # attributes concatenate, so `extraGroups` appends to it.
        systemd.services.alloy.serviceConfig = lib.mkIf (cfg.tls != null) {
          DynamicUser = lib.mkForce false;
          User = "alloy";
          Group = "alloy";
          SupplementaryGroups = cfg.extraGroups;
        };

        users.users.alloy = lib.mkIf (cfg.tls != null) {
          isSystemUser = true;
          group = "alloy";
        };

        users.groups.alloy = lib.mkIf (cfg.tls != null) { };

        systemd.tmpfiles.rules = lib.mkIf (cfg.tls != null) [
          "d /var/lib/alloy 0750 alloy alloy -"
          "Z /var/lib/alloy - alloy alloy -"
        ];

        systemd.services.alloy.after = lib.mkIf (cfg.certUnit != null) [ cfg.certUnit ];
        systemd.services.alloy.wants = lib.mkIf (cfg.certUnit != null) [ cfg.certUnit ];

        services.failure-notifs.attachServices = lib.mkIf cfg.attachFailureNotifs [ "alloy" ];
      };
    };
}
