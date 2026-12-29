{ config, lib, ... }@topLevel:
{
  # Systemd failure notifications, delivered DIRECTLY to Pushover.
  #
  # The handler is a TEMPLATE unit (failure-notifs@.service): every monitored
  # service attaches OnFailure=failure-notifs@%N.service, so each failing unit
  # gets its OWN handler instance. That is REQUIRED for systemd to pass the
  # MONITOR_* metadata (unit name / result / exit code / exit status / invocation
  # id) to the notifier — a single shared static handler makes systemd drop them
  # entirely, which is the "unknown failure reason" bug this module previously
  # had (see systemd.exec(5) + the script header). Enabled on the always-on
  # server hosts (augustus, cicero, praeconinus, aedilis); deliberately NOT on
  # the nixos workstation (desktop churn would page noisily) or the darwin mini.
  # The Pushover credentials are ONE fleet-shared secret (every host's sops file
  # carries the same age recipients) reused by each host's SecretSpec profile —
  # see secretspec.toml beside this module.
  #
  # Previously this posted to a local Apprise container
  # (failure-notifs -> Apprise -> Pushover). That indirection was unreliable, so
  # this now calls the Pushover Messages API directly
  # (https://api.pushover.net/1/messages.json), mirroring how Grafana already
  # talks to Pushover (userKey + apiToken). Apprise is no longer involved.
  #
  # Credentials are delivered by the SecretSpec exec wrapper (Phase 3b pilot
  # of docs/secretspec-migration-plan.md §4.3/§7) — see wrappedNotifyScript
  # below; there are no userKeyFile/tokenFile options and no /run/secrets
  # files for this service anymore.
  flake.modules.nixos.failure-notifs =
    {
      config,
      lib,
      pkgs,
      pkgs-unstable ? pkgs,
      ...
    }:
    let
      cfg = config.services.failure-notifs;

      notifyScript = topLevel.config.constants.shell.mkScript pkgs {
        name = "failure-notifs-pushover";
        runtimeInputs = with pkgs; [
          curl
          coreutils
          gawk
        ];
        text = ''
          set -euo pipefail

          # Free-form operator options are shell-escaped at build time (never
          # interpolated verbatim into the script) so a quote/$/backtick in an
          # emoji or title prefix cannot break TITLE= or inject commands.
          TITLE_BASE_FAILURE=${lib.escapeShellArg "${cfg.emoji} ${cfg.titlePrefix}"}
          TITLE_BASE_RESTART=${lib.escapeShellArg "${cfg.restartEmoji} ${cfg.restartTitlePrefix}"}

          # systemd hands a service started by OnFailure= the MONITOR_* variables
          # below — but ONLY when the handler instance has a SINGLE triggering unit.
          # The old static failure-notifs.service was shared by 20+ units, so systemd
          # dropped the metadata entirely and every alert read "unknown"
          # (systemd.exec(5): "when multiple services specify the same unit as their
          # OnFailure= ... handler, those variables will not be passed"). The handler
          # is now the TEMPLATE unit failure-notifs@%N.service: each failing unit gets
          # its own instance with exactly one trigger, so MONITOR_* is reliably set
          # (added in systemd 251; the fleet ships 260.x).
          #
          # $1 is the template instance name — ExecStart passes %i, the ESCAPED
          # instance exactly as it appears in failure-notifs@<instance>.service
          # (OnFailure= instantiates it with %N = the failed unit's full name
          # minus its type suffix; attachServices asserts .service units only).
          # Deliberately %i, NOT %I: %I UNESCAPES,
          # turning dashes back into slashes (restic-backups-minecraft would
          # render as restic/backups/minecraft), while %i is byte-exact and —
          # unit-name escaping admits no spaces — always a single legal argv
          # token. Fallback identity if MONITOR_UNIT is ever absent.
          # The old $SERVICE_RESULT/$EXIT_STATUS fallbacks were dead code:
          # systemd only defines those for ExecStop=/ExecStopPost= of the FAILED
          # service itself, never for an OnFailure= handler.
          SERVICE_NAME="''${MONITOR_UNIT:-''${1:-}}"
          SERVICE_RESULT="''${MONITOR_SERVICE_RESULT:-}"
          EXIT_CODE="''${MONITOR_EXIT_CODE:-}"
          EXIT_STATUS="''${MONITOR_EXIT_STATUS:-}"
          INVOCATION_ID="''${MONITOR_INVOCATION_ID:-}"

          [ -n "$SERVICE_NAME" ] || SERVICE_NAME="unknown-unit"
          [ -n "$SERVICE_RESULT" ] || SERVICE_RESULT="unknown"
          [ -n "$EXIT_CODE" ] || EXIT_CODE="unknown"
          [ -n "$EXIT_STATUS" ] || EXIT_STATUS="unknown"
          [ -n "$INVOCATION_ID" ] || INVOCATION_ID="unknown"

          # Restart classification: nixos-rebuild restarts units with a stop→start
          # cycle; the stop often exits non-zero (143/137/130), so systemd records
          # result=exit-code and fires OnFailure even though the unit is restarted
          # seconds later. Wait the grace period, then check the unit's live state:
          # active/activating/reloading, or a queued start/restart job in
          # list-jobs (NOT deactivating/stopping), means "restarting, not failed"
          # → send a RESTARTING notification (restart emoji + title prefix + state
          # detail) instead of a failure alert. A crash-loop (Restart=) bumps
          # NRestarts during the grace window — that is not a deploy stop→start,
          # so it stays a failure alert. Only a unit still failed/inactive with no
          # queued start/restart job (or a crash-loop) sends the failure alert.
          SYSTEMCTL="${pkgs.systemd}/bin/systemctl"
          UNIT="$SERVICE_NAME"
          case "$UNIT" in
            *.*) ;;
            *) UNIT="$UNIT.service" ;;
          esac
          ACTIVE_STATE="unknown"
          SUB_STATE="unknown"
          NOTIFY_KIND="failure"
          STATE_CHECKED="0"
          RESTART_GRACE_SECONDS=${toString cfg.restartGraceSeconds}
          if [ "$RESTART_GRACE_SECONDS" -gt 0 ]; then
            STATE_CHECKED="1"
            # Every systemctl call is bounded (timeout 10, coreutils): a stalled
            # D-Bus/job-queue response must never stop the Pushover POST — on
            # timeout the empty result falls through to the failure notification.
            sleep "$RESTART_GRACE_SECONDS"
            LOAD_STATE="$(timeout 10 "$SYSTEMCTL" show -p LoadState --value "$UNIT" 2>/dev/null || true)"
            ACTIVE_STATE="$(timeout 10 "$SYSTEMCTL" show -p ActiveState --value "$UNIT" 2>/dev/null || true)"
            SUB_STATE="$(timeout 10 "$SYSTEMCTL" show -p SubState --value "$UNIT" 2>/dev/null || true)"
            N_RESTARTS="$(timeout 10 "$SYSTEMCTL" show -p NRestarts --value "$UNIT" 2>/dev/null || true)"
            [ -n "$ACTIVE_STATE" ] || ACTIVE_STATE="unknown"
            [ -n "$SUB_STATE" ] || SUB_STATE="unknown"
            [ -n "$N_RESTARTS" ] || N_RESTARTS="0"
            RESTART_CANDIDATE=0
            if [ "$LOAD_STATE" = "loaded" ]; then
              case "$ACTIVE_STATE" in
                active|activating|reloading)
                  if [ "$SUB_STATE" = "auto-restart" ]; then
                    # activating/auto-restart = a FAILED unit waiting out
                    # RestartSec for an automatic Restart= retry — not a deploy
                    # stop→start restart; keep the failure alert.
                    RESTART_CANDIDATE=0
                  else
                    RESTART_CANDIDATE=1
                  fi
                  ;;
                deactivating)
                  # stuck/stopping — never classify as restarting
                  ;;
                *)
                  # A start/restart job may still be queued behind ordering deps
                  # (e.g. a large nixos-rebuild start wave not yet reached this
                  # unit), in which case ActiveState can read inactive/dead.
                  # list-jobs shows the queued job; only start/restart counts.
                  PENDING_JOB="$(timeout 10 "$SYSTEMCTL" list-jobs --no-legend --no-pager 2>/dev/null | gawk -v unit="$UNIT" '$2 == unit && ($3 == "start" || $3 == "restart") { print $3 }' || true)"
                  [ -n "$PENDING_JOB" ] && RESTART_CANDIDATE=1
                  ;;
              esac
            fi
            # NRestarts counts automatic Restart= retries and resets to 0 on any
            # manual start/restart (deploy stop→start) — so a non-zero value
            # within the grace window means a crash-loop, not a deploy restart.
            if [ "$RESTART_CANDIDATE" = 1 ] && [ "$N_RESTARTS" = "0" ]; then
              NOTIFY_KIND="restart"
            fi
            if [ "$NOTIFY_KIND" = "restart" ]; then
              echo "failure-notifs: unit $SERVICE_NAME is $ACTIVE_STATE/$SUB_STATE after ''${RESTART_GRACE_SECONDS}s grace — restarting/restarted (not failed); sending restarting notification"
            else
              echo "failure-notifs: unit $SERVICE_NAME is $ACTIVE_STATE/$SUB_STATE (load=$LOAD_STATE, nrestarts=$N_RESTARTS) after ''${RESTART_GRACE_SECONDS}s grace — sending failure notification"
            fi
          fi

          USER_KEY="$(cat "$PUSHOVER_USER_KEY_FILE")"
          API_TOKEN="$(cat "$PUSHOVER_TOKEN_FILE")"

          if [ "$NOTIFY_KIND" = "restart" ]; then
            TITLE="$TITLE_BASE_RESTART: $SERVICE_NAME"
            STATUS_LINE="Status: RESTARTING (not failed) — state $ACTIVE_STATE/$SUB_STATE after the grace window"
          else
            TITLE="$TITLE_BASE_FAILURE: $SERVICE_NAME"
            if [ "$STATE_CHECKED" = "1" ]; then
              STATUS_LINE="Status: FAILED — state $ACTIVE_STATE/$SUB_STATE"
            else
              STATUS_LINE="Status: FAILED (state check disabled)"
            fi
          fi
          MESSAGE="Unit: $SERVICE_NAME
          Host: ${config.networking.hostName}
          $STATUS_LINE
          Result: $SERVICE_RESULT
          Exit code: $EXIT_CODE
          Exit status: $EXIT_STATUS
          Invocation: $INVOCATION_ID"

          # --fail-with-body surfaces Pushover's JSON error (e.g. bad token) in logs
          # and makes the unit fail (paging-on-failure is intentional here).
          curl --fail-with-body --silent --show-error \
            --max-time 20 --retry 3 --retry-delay 5 --retry-connrefused \
            --form-string "token=$API_TOKEN" \
            --form-string "user=$USER_KEY" \
            --form-string "title=$TITLE" \
            --form-string "message=$MESSAGE" \
            --form-string "priority=${toString cfg.priority}" \
            https://api.pushover.net/1/messages.json

          echo ""
          echo "failure-notifs: pushover notification sent for $SERVICE_NAME (kind=$NOTIFY_KIND, result=$SERVICE_RESULT, exit=$EXIT_CODE/$EXIT_STATUS)"
        '';
      };

      # SecretSpec exec wrapper (migration plan §4.3 — the Phase 3b pilot,
      # first service cut over from sops-nix delivery). Resolves
      # pushover_user_key/pushover_token at service start into 0400 temp files
      # that die with the process; the glue maps them onto the script's
      # PUSHOVER_*_FILE env contract. The two secrets are declared `as_path = true`
      # under this host's profile — for augustus in
      # system-configs/augustus/secretspec.toml, for the other servers in
      # modules/homelab/homelab-failure-notifs/secretspec.toml — and EVERY host's
      # declaration points at the ONE fleet-shared encrypted sops yaml
      # (system-configs/augustus/secrets/failure-notifs.yaml: the Pushover user
      # key + app token are account-wide, and every host's sops file carries the
      # same age recipients, so a single file decrypts fleet-wide). The scope is
      # host-qualified (failure-notifs-<host>) to match the wrapper's per-host
      # `secretspec run`. The sops yaml remains the interim STORAGE read by the
      # manifest's sops provider until Phase 4 flips the chain to a 1Password SA.
      # SOPS_AGE_KEY_FILE rides on sops-nix's keyFile option while sops-nix is
      # still installed (Phase 5 replaces that bootstrap). Root-run service → the
      # age key (root-readable) adds no privilege delta (§4.3 boundary 4).
      wrappedNotifyScript = topLevel.config.constants.secretspec.mkWrapper pkgs {
        name = "failure-notifs-pushover-wrapped";
        profile = config.networking.hostName;
        scope = "failure-notifs-${config.networking.hostName}";
        ageKeyFile = config.sops.age.keyFile;
        secretspec = pkgs-unstable.secretspec;
        glueEnv = {
          PUSHOVER_USER_KEY_FILE = "$pushover_user_key";
          PUSHOVER_TOKEN_FILE = "$pushover_token";
        };
        target = notifyScript;
      };
    in
    {
      options.services.failure-notifs = {
        enable = lib.mkEnableOption "systemd failure notifications sent directly to Pushover";

        priority = lib.mkOption {
          type = lib.types.ints.between (-2) 2;
          default = 1;
          description = ''
            Pushover message priority (-2..2). Default 1 (high priority: bypasses
            quiet hours). Use 2 for emergency (requires acknowledgement).
          '';
        };

        titlePrefix = lib.mkOption {
          type = lib.types.str;
          default = "systemd failure";
          description = "Prefix for the Pushover notification title.";
        };

        emoji = lib.mkOption {
          type = lib.types.str;
          description = "Emoji prepended to the notification title.";
          default = "🚨";
        };

        restartEmoji = lib.mkOption {
          type = lib.types.str;
          default = "🔄";
          description = "Emoji prepended to the notification title when the unit is restarting rather than failed.";
        };

        restartTitlePrefix = lib.mkOption {
          type = lib.types.str;
          default = "systemd restarting";
          description = "Title prefix for notifications about units that are restarting rather than failed.";
        };

        restartGraceSeconds = lib.mkOption {
          type = lib.types.ints.unsigned;
          default = 20;
          description = ''
            Seconds the notification handler waits before sending a Pushover
            message. After the wait it checks the unit's current ActiveState
            and asks systemd for the job queue; if the unit is active,
            activating, or reloading, or has a queued start/restart job (not
            merely deactivating/stopping), and NRestarts is 0 (a deploy
            stop→start resets it; automatic Restart= crash-retries increment
            it), it sends a "restarting" notification (restartEmoji +
            restartTitlePrefix + state detail) instead of a failure alert. 0
            disables the wait and the state check (every notification is a
            failure alert).
          '';
        };

        attachServices = lib.mkOption {
          type = lib.types.listOf lib.types.str;
          description = "systemd **service** units (systemd.services keys, with or without .service suffix) to attach OnFailure=failure-notifs@%N.service to. Non-.service units are rejected by an assertion because %N strips the type suffix.";
          default = [ ];
        };

        _lintScript = lib.mkOption {
          type = lib.types.package;
          internal = true;
          description = "Internal: the Pushover notifier script, for the ShellCheck gate.";
        };

        _lintWrapper = lib.mkOption {
          type = lib.types.package;
          internal = true;
          description = "Internal: the SecretSpec exec wrapper (its glue script rides along in the build closure), for the ShellCheck gate.";
        };
      };

      config = lib.mkIf cfg.enable {
        assertions = map (name: {
          assertion = !(lib.hasInfix "." name) || lib.hasSuffix ".service" name;
          message = "services.failure-notifs.attachServices: '${name}' must be a systemd service unit — the failure-notifs@%N.service template strips the type suffix, so non-.service units cannot be monitored.";
        }) cfg.attachServices;

        # Register the notifier script + wrapper with the ShellCheck gate
        # (building the wrapper also lints its glue — a build-closure
        # dependency via getExe).
        services.failure-notifs._lintScript = notifyScript;
        services.failure-notifs._lintWrapper = wrappedNotifyScript;

        systemd.services = {
          # TEMPLATE handler unit. Each monitored service attaches
          # OnFailure=failure-notifs@%N.service, so a failing `foo.service`
          # starts `failure-notifs@foo.service`. Giving every trigger its OWN
          # instance is precisely what makes systemd populate MONITOR_* (a
          # single shared static handler suppresses them — see the script
          # header). Mirrors systemd.unit(5) Example 3, which installs
          # OnFailure=failure-handler@%N.service for all services.
          "failure-notifs@" = {
            description = "Send a Pushover notification when %i fails";
            after = [ "network-online.target" ];
            wants = [ "network-online.target" ];

            unitConfig = {
              StartLimitIntervalSec = 60;
              StartLimitBurst = 10;
            };

            serviceConfig = {
              Type = "oneshot";
              User = "root";
              # Derived from the configurable grace window + the curl retry budget
              # (4 × 20s max-time + retry delays ≈ 95s) so raising
              # restartGraceSeconds can never get the handler killed mid-flight.
              TimeoutStartSec = "${toString (cfg.restartGraceSeconds + 180)}s";
              # ExecStart is the SecretSpec wrapper: it resolves the Pushover
              # credentials (scope failure-notifs-<host>, as_path → 0400
              # child-lifetime temp files) and its glue exports
              # PUSHOVER_USER_KEY_FILE / PUSHOVER_TOKEN_FILE before exec'ing
              # the notifier script. systemd's MONITOR_* metadata still
              # reaches the script through env inheritance: `secretspec run`
              # builds the child env from the parent (repos/secretspec
              # secrets.rs run_command → child_env_from(env::vars_os(), …))
              # and its scope scrub only env_remove's out-of-scope SECRET
              # names, never MONITOR_*. The trailing %i passes the ESCAPED
              # instance name (= the failed unit's full name minus its type
              # suffix, byte-exact; %I would unescape dashes into slashes,
              # e.g. restic-backups-minecraft → restic/backups/minecraft) as
              # $1 — a fallback identity if MONITOR_UNIT is ever absent.
              ExecStart = "${lib.getExe wrappedNotifyScript} %i";
            };
          };
        }
        // builtins.listToAttrs (
          builtins.map (name: {
            inherit name;
            value = {
              # %N = the failing unit's full name minus its type suffix, so
              # `foo.service` → `failure-notifs@foo.service` (systemd.unit(5)
              # Example 3). attachServices asserts entries are .service units,
              # so stripping the suffix is safe (a non-service unit cannot be
              # attached and would otherwise query the wrong unit). A distinct
              # instance per unit ⇒ systemd passes MONITOR_* (systemd.exec(5)).
              # attachServices never lists the handler itself, so there is no
              # recursive OnFailure chain.
              unitConfig.OnFailure = [ "failure-notifs@%N.service" ];
            };
          }) cfg.attachServices
        );
      };
    };

  # Register the notifier script into the ShellCheck gate by harvesting the
  # package built inside the augustus NixOS evaluation (same pattern as
  # kanidm-posix / technitium-provisioning).
  flake.lintedShellScripts =
    let
      augustus = topLevel.config.flake.nixosConfigurations.augustus or null;
      script =
        if augustus == null then null else augustus.config.services.failure-notifs._lintScript or null;
      wrapper =
        if augustus == null then null else augustus.config.services.failure-notifs._lintWrapper or null;
    in
    lib.optionals (script != null) [ (_pkgs: script) ]
    ++ lib.optionals (wrapper != null) [
      (_pkgs: wrapper)
    ];
}
