# Socket-activated OIDC token broker for the browserless fleet-deploy flow
# (docs/morph-deploy-plan.md §5). Modeled on the Technitium provisioning token
# broker (modules/provisioners/provisioners-technitium/token.nix): a
# group-locked Unix socket, per-connection oneshot service, and the API
# credential readable ONLY by the broker's dedicated service user. Consumers
# (the deploy-ssh-cert helper, hence every `deploy <host>` run) connect to the
# socket and receive a fresh OIDC access token on stdout; they never see the
# Kanidm client secret.
#
# ONE deliberate deviation from the Technitium pattern: NO flock-guarded
# TTL cache. step-ca enforces single-use tokens (authority/authorize.go:194-226
# — reuse key = sha256(token) when the OIDC nonce claim is absent, which it
# always is for Kanidm client-credentials tokens), so a cached token would work
# exactly once and poison every later signing. Each connection therefore mints
# a fresh token; the broker keeps no state (no StateDirectory).
#
# The mint: POST ${idm.url}/oauth2/token, grant_type=client_credentials, HTTP
# Basic auth (client_id : basic secret). The Authorization header is fed via
# `curl --config` on stdin so the secret never appears on the process argv
# (same trick as the technitium api_call helper, provisioners-technitium/lib.nix).
{ config, ... }:
let
  # Bound at the flake-parts level (`constants` is a flake attr, not part of
  # the NixOS module system) — same pattern as identity-step-ca.nix / the
  # technitium token broker.
  c = config.constants;
in
{
  flake.modules.nixos.deploy-token-broker =
    {
      config,
      lib,
      pkgs,
      ...
    }:
    let
      cfg = config.services.deploy-token-broker;

      socketDir = builtins.dirOf cfg.socketPath;

      brokerScript = c.shell.mkScript pkgs {
        name = "deploy-token-broker";
        runtimeInputs = with pkgs; [
          curl
          jq
          coreutils
        ];
        text = ''
          set -euo pipefail
          umask 077

          TOKEN_URL="${cfg.tokenUrl}"
          CLIENT_ID="${cfg.clientId}"
          SECRET_FILE="${cfg.clientSecretFile}"

          if [ ! -r "$SECRET_FILE" ]; then
            echo "deploy-token-broker: client secret not readable: $SECRET_FILE" >&2
            echo "deploy-token-broker: provision it per docs/deploy-runbook.md (sops is agent-denied)" >&2
            exit 1
          fi

          # Basic-auth header via curl --config on stdin: the secret stays out of
          # argv (ps-visible) — the technitium api_call pattern.
          AUTH_B64="$(printf '%s:%s' "$CLIENT_ID" "$(cat "$SECRET_FILE")" | base64 -w 0)"

          RESP="$(curl -fsS --max-time 20 \
            --config <(printf 'header = "Authorization: Basic %s"\n' "$AUTH_B64") \
            --data-urlencode "grant_type=client_credentials" \
            "$TOKEN_URL")" || {
            echo "deploy-token-broker: token request to $TOKEN_URL failed" >&2
            echo "deploy-token-broker: does the kanidm oauth2 client '$CLIENT_ID' exist with this secret? (runbook)" >&2
            exit 1
          }

          TOKEN="$(printf '%s' "$RESP" | jq -r '.access_token // empty')"
          if [ -z "$TOKEN" ]; then
            echo "deploy-token-broker: no access_token in response:" >&2
            printf '%s\n' "$RESP" | jq -r '"  error=\(.error // "?") description=\(.error_description // "none")"' >&2
            exit 1
          fi

          # Emit the token to the connected client (StandardOutput=socket). No
          # trailing newline so the consumer captures it verbatim.
          printf '%s' "$TOKEN"
        '';
      };
    in
    {
      options.services.deploy-token-broker = {
        enable = lib.mkEnableOption "OIDC client-credentials token broker for fleet deploys";

        clientId = lib.mkOption {
          type = lib.types.str;
          default = c.services.step-ca.deployClientId;
          description = "Kanidm oauth2 client id (basic client) used for the client-credentials grant.";
        };

        tokenUrl = lib.mkOption {
          type = lib.types.str;
          default = "${c.idm.url}/oauth2/token";
          description = "Kanidm OAuth2 token endpoint.";
        };

        clientSecretFile = lib.mkOption {
          type = lib.types.str;
          description = ''
            Path to the file containing the Kanidm client basic secret. Read
            ONLY by the broker service user (sops secret, 0400). Wired by the
            consuming host (system-configs/nixos/deploy.nix).
          '';
        };

        socketPath = lib.mkOption {
          type = lib.types.str;
          default = c.deploy.tokenSocketPath;
          description = "Group-locked Unix socket serving one fresh token per connection.";
        };

        user = lib.mkOption {
          type = lib.types.str;
          default = "deploy-token-broker";
          description = "Dedicated system user running the per-connection broker oneshots.";
        };

        group = lib.mkOption {
          type = lib.types.str;
          default = "deploy-token-broker";
          description = ''
            Socket group. Members may connect and receive tokens (never the
            client secret). Keep membership minimal — socket possession is
            SSH-cert-minting authority for the principals stamped by the
            step-ca kanidm-deploy provisioner.
          '';
        };

        allowedUsers = lib.mkOption {
          type = lib.types.listOf lib.types.str;
          default = [ ];
          description = "Users added to the socket group (the workstation wires [ jacob ]).";
        };

        _lintScripts = lib.mkOption {
          type = lib.types.listOf lib.types.package;
          default = [ ];
          internal = true;
          visible = false;
          description = "Internal registry harvested by modules/deploy/shellcheck.nix.";
        };
      };

      config = lib.mkIf cfg.enable {
        services.deploy-token-broker._lintScripts = [ brokerScript ];

        users.users.${cfg.user} = {
          isSystemUser = true;
          group = cfg.group;
          description = "Deploy OIDC token broker";
        };
        users.groups.${cfg.group} = {
          members = cfg.allowedUsers;
        };

        # Socket parent dir (owned by the broker user) so the socket unit can bind.
        systemd.tmpfiles.rules = [
          "d ${socketDir} 0755 ${cfg.user} ${cfg.group} -"
        ];

        # Socket activation: per-connection (Accept=yes) spawns the template
        # below, handing it the connection on stdin/stdout. Group-locked 0660.
        systemd.sockets.deploy-token-broker = {
          description = "Fleet deploy: OIDC token broker socket";
          wantedBy = [ "sockets.target" ];
          socketConfig = {
            ListenStream = cfg.socketPath;
            Accept = "yes";
            SocketMode = "0660";
            SocketUser = cfg.user;
            SocketGroup = cfg.group;
          };
        };

        systemd.services."deploy-token-broker@" = {
          description = "Fleet deploy: OIDC token broker (per connection)";
          after = [ "network-online.target" ];
          wants = [ "network-online.target" ];

          serviceConfig = {
            Type = "oneshot";
            User = cfg.user;
            Group = cfg.group;
            ExecStart = lib.getExe brokerScript;
            StandardInput = "socket";
            StandardOutput = "socket";
            StandardError = "journal";
            # No StateDirectory: tokens are single-use at step-ca, so the
            # broker is deliberately stateless (see header).
            NoNewPrivileges = true;
            ProtectSystem = "strict";
            ProtectHome = true;
            PrivateTmp = true;
          };
        };
      };
    };
}
