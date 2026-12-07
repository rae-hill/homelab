# On-demand SSH user certificate issuance for the browserless deploy flow
# (docs/morph-deploy-plan.md §4). Installs `deploy-ssh-cert` on the
# workstation: checks whether the cert next to the nano sk key is missing or
# near expiry (`step ssh needs-renewal --expires-in 30m`, the
# homelab-ssh-cert-renewer pattern), and if so mints a fresh one:
#
#   token from the broker socket (socat)  ->  step ssh certificate --sign --token
#
# Output: <keyPath>-cert.pub (OpenSSH's CertificateFile convention), i.e. the
# state path referenced by the ssh host entries in home-configs/jacob-nixos.nix.
# Nothing long-lived lands at rest: certs default to 2h validity (step-ca
# kanidm-deploy claims) and are only re-issued when actually needed.
#
# The key file path is a RUNTIME parameter (--key / $DEPLOY_SSH_CERT_KEY,
# default constants.deploy.skKeyPath): the nano sk key may not exist yet
# (enrollment pending, docs/nano-yubikey-ssh-enrollment.md) — eval must never
# depend on it, and the script fails with a readable error at runtime instead.
{ config, ... }:
let
  # Flake-parts level capture — `constants` is not part of the NixOS module
  # system (same pattern as deploy-token-broker.nix / identity-step-ca.nix).
  c = config.constants;
in
{
  flake.modules.nixos.deploy-ssh-cert =
    {
      config,
      lib,
      pkgs,
      ...
    }:
    let
      cfg = config.services.deploy-ssh-cert;

      certScript = c.shell.mkScript pkgs {
        name = "deploy-ssh-cert";
        runtimeInputs = with pkgs; [
          step-cli
          socat
          coreutils
        ];
        text = ''
          set -euo pipefail

          KEY="${cfg.keyPath}"
          SOCKET="${cfg.tokenSocketPath}"
          CA_URL="${cfg.caUrl}"
          ROOT_CERT="${cfg.rootCert}"
          SUBJECT="${cfg.subject}"
          RENEW_WINDOW="${cfg.renewWindow}"

          # Runtime overrides (agent/owner convenience; defaults baked above).
          KEY="''${DEPLOY_SSH_CERT_KEY:-$KEY}"
          SOCKET="''${DEPLOY_TOKEN_SOCKET:-$SOCKET}"

          FORCE=0
          while [ $# -gt 0 ]; do
            case "$1" in
              --key) KEY="$2"; shift 2 ;;
              --socket) SOCKET="$2"; shift 2 ;;
              --force) FORCE=1; shift ;;
              -h|--help)
                echo "usage: deploy-ssh-cert [--key <path>] [--socket <path>] [--force]"
                echo "  --key     key file to certify (uses <key>.pub; writes <key>-cert.pub)"
                echo "  --socket  deploy token broker socket"
                echo "  --force   re-issue even if the current cert is still fresh"
                exit 0 ;;
              *) echo "deploy-ssh-cert: unknown argument: $1" >&2; exit 64 ;;
            esac
          done

          PUB="$KEY.pub"
          CERT="$KEY-cert.pub"

          # needs-renewal exit codes (repos/step-cli/command/ssh/needsRenewal.go):
          #   0 = needs renewal, 1 = still fresh, 2 = cert file missing.
          if [ "$FORCE" -ne 1 ] && [ -f "$CERT" ]; then
            if ! step ssh needs-renewal --expires-in "$RENEW_WINDOW" "$CERT"; then
              echo "deploy-ssh-cert: $CERT still valid (> $RENEW_WINDOW remaining) — nothing to do"
              exit 0
            fi
            echo "deploy-ssh-cert: cert expires within $RENEW_WINDOW — re-issuing"
          else
            echo "deploy-ssh-cert: no usable cert at $CERT — issuing"
          fi

          if [ ! -r "$PUB" ]; then
            echo "deploy-ssh-cert: public key not found: $PUB" >&2
            echo "deploy-ssh-cert: enroll the nano sk key first (docs/nano-yubikey-ssh-enrollment.md) or pass --key" >&2
            exit 1
          fi
          if [ ! -S "$SOCKET" ]; then
            echo "deploy-ssh-cert: broker socket missing: $SOCKET" >&2
            echo "deploy-ssh-cert: is deploy-token-broker.socket active? (docs/deploy-runbook.md)" >&2
            exit 1
          fi

          # Fresh client-credentials token from the broker (single-use at
          # step-ca — one token per issuance, never cached).
          TOKEN="$(socat - "UNIX-CONNECT:$SOCKET" 2>/dev/null || true)"
          if [ -z "$TOKEN" ]; then
            echo "deploy-ssh-cert: token broker returned no token at $SOCKET" >&2
            echo "deploy-ssh-cert: journalctl -u 'deploy-token-broker@*.service' for the broker error" >&2
            exit 1
          fi

          # --sign: certify the EXISTING pubkey (sk keys work like any other,
          # docs/morph-deploy-plan.md §2). The kanidm-deploy provisioner's
          # template stamps principals server-side; the subject arg only seeds
          # the request (KeyID comes from the token sub).
          step ssh certificate "$SUBJECT" "$PUB" \
            --sign \
            --token "$TOKEN" \
            --ca-url "$CA_URL" \
            --root "$ROOT_CERT"

          if [ ! -f "$CERT" ]; then
            echo "deploy-ssh-cert: step reported success but $CERT is missing" >&2
            exit 1
          fi
          echo "deploy-ssh-cert: issued $CERT"
          step ssh inspect "$CERT" 2>/dev/null | head -n 12 || true
        '';
      };
    in
    {
      options.services.deploy-ssh-cert = {
        enable = lib.mkEnableOption "on-demand deploy SSH cert issuance helper";

        keyPath = lib.mkOption {
          type = lib.types.str;
          default = c.deploy.skKeyPath;
          description = "Default key file to certify (overridable via --key / DEPLOY_SSH_CERT_KEY).";
        };

        tokenSocketPath = lib.mkOption {
          type = lib.types.str;
          default = c.deploy.tokenSocketPath;
          description = "Deploy token broker socket to fetch OIDC tokens from.";
        };

        caUrl = lib.mkOption {
          type = lib.types.str;
          default = c.ca.url;
          description = "step-ca URL.";
        };

        rootCert = lib.mkOption {
          type = lib.types.str;
          default = toString c.ca.rootCert;
          description = "step-ca root certificate (repo certs/ store path).";
        };

        subject = lib.mkOption {
          type = lib.types.str;
          default = "jacob";
          description = ''
            Subject argument for `step ssh certificate` (seeds the request;
            the cert KeyID comes from the token sub and principals from the
            provisioner template).
          '';
        };

        renewWindow = lib.mkOption {
          type = lib.types.str;
          default = "30m";
          description = "Re-issue when the current cert expires within this window.";
        };

        package = lib.mkOption {
          type = lib.types.package;
          default = certScript;
          readOnly = true;
          description = "The helper script package (scripts/deploy.sh fallback before host activation).";
        };

        _lintScript = lib.mkOption {
          type = lib.types.nullOr lib.types.package;
          default = null;
          internal = true;
          visible = false;
          description = "Internal registry harvested by modules/deploy/shellcheck.nix.";
        };
      };

      config = lib.mkIf cfg.enable {
        services.deploy-ssh-cert._lintScript = certScript;
        environment.systemPackages = [ certScript ];
      };
    };
}
