# On-demand SSH user certificate issuance for the browserless deploy flow
# (docs/morph-deploy-plan.md §3.7, §4). Installs `deploy-ssh-cert` on the
# workstation: checks whether the cert next to the nano sk key is missing or
# near expiry (`step ssh needs-renewal --expires-in 30m`, the
# homelab-ssh-cert-renewer pattern), and if so mints a fresh one:
#
#   step ca token (local JWK signature)  ->  step ssh certificate --sign --token
#
# TOKEN SOURCE (2026-12-19 — replaced the Kanidm token broker): a dedicated
# step-ca JWK provisioner named `deploy`, whose private half is a
# sops-provisioned file on this workstation, signed locally. The OIDC
# client-credentials path could never work: Kanidm returns an ENCRYPTED JWE
# whose payload carries no iss/aud/sub (repos/kanidm/server/lib/src/idm/
# oauth2.rs:1910-1933,1967), while step-cli's --token goes through a
# compact-JWS parser (three parts) and an OIDC provisioner verifies iss/aud/sub
# against JWKS. Full cite trail and the principal-pinning rationale for a
# dedicated (not reused per-host) provisioner: identity-step-ca.nix.
#
# `step ssh certificate` cannot mint its own JWK token — it registers
# flags.Provisioner + flags.Token but no --key/provisioner-password flag
# (repos/step-cli/command/ssh/certificate.go:173-216) — so the two-step flow is
# mandatory; `step ca token` is the command that accepts --key
# (repos/step-cli/command/ca/token.go:244-248).
#
# Output: <keyPath>-cert.pub (OpenSSH's CertificateFile convention), i.e. the
# state path referenced by the ssh host entries in home-configs/jacob-nixos.nix.
# Nothing long-lived lands at rest: certs default to 2h validity (the `deploy`
# provisioner's claims) and are only re-issued when actually needed.
#
# The key file path is a RUNTIME parameter (--key / $DEPLOY_SSH_CERT_KEY,
# default constants.deploy.skKeyPath): the nano sk key may not exist yet
# (enrollment pending, docs/nano-yubikey-ssh-enrollment.md) — eval must never
# depend on it, and the script fails with a readable error at runtime instead.
# The JWK/private-key paths are runtime parameters for the same reason: the
# sops file is owner-provisioned (docs/deploy-runbook.md Phase 1), so an
# unprovisioned workstation must EXPLAIN what to do, not fail cryptically.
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
          coreutils
        ];
        text = ''
          set -euo pipefail

          KEY="${cfg.keyPath}"
          PROVISIONER="${cfg.provisioner}"
          JWK_PRIV="${cfg.privateKeyPath}"
          JWK_PASSWORD_FILE="${cfg.provisionerPasswordPath}"
          CA_URL="${cfg.caUrl}"
          ROOT_CERT="${cfg.rootCert}"
          SUBJECT="${cfg.subject}"
          RENEW_WINDOW="${cfg.renewWindow}"

          # Runtime overrides (agent/owner convenience; defaults baked above).
          KEY="''${DEPLOY_SSH_CERT_KEY:-$KEY}"
          PROVISIONER="''${DEPLOY_SSH_CERT_PROVISIONER:-$PROVISIONER}"
          JWK_PRIV="''${DEPLOY_SSH_CERT_JWK:-$JWK_PRIV}"
          JWK_PASSWORD_FILE="''${DEPLOY_SSH_CERT_JWK_PASSWORD_FILE:-$JWK_PASSWORD_FILE}"

          FORCE=0
          while [ $# -gt 0 ]; do
            case "$1" in
              --key) KEY="$2"; shift 2 ;;
              --provisioner) PROVISIONER="$2"; shift 2 ;;
              --jwk) JWK_PRIV="$2"; shift 2 ;;
              --jwk-password-file) JWK_PASSWORD_FILE="$2"; shift 2 ;;
              --force) FORCE=1; shift ;;
              -h|--help)
                echo "usage: deploy-ssh-cert [--key <path>] [--provisioner <name>] [--jwk <path>] [--jwk-password-file <path>] [--force]"
                echo "  --key                key file to certify (uses <key>.pub; writes <key>-cert.pub)"
                echo "  --provisioner        step-ca JWK provisioner name (default: deploy)"
                echo "  --jwk                private JWK signing the token (sops secret)"
                echo "  --jwk-password-file  file with the private JWK's password (sops secret)"
                echo "  --force              re-issue even if the current cert is still fresh"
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

          # Token-signing material. Both files are sops secrets (owner 0400
          # jacob, /run/secrets/deploy-jwk.*); until the owner provisions
          # docs/deploy-runbook.md Phase 1 they do not exist, and this branch is
          # the whole error UX for that state.
          if [ ! -r "$JWK_PRIV" ]; then
            echo "deploy-ssh-cert: private JWK not readable: $JWK_PRIV" >&2
            echo "deploy-ssh-cert: provision it per docs/deploy-runbook.md Phase 1 (sops deploy-jwk.yaml -> /run/secrets/deploy-jwk.priv, then deploy nixos)" >&2
            exit 1
          fi
          if [ ! -r "$JWK_PASSWORD_FILE" ]; then
            echo "deploy-ssh-cert: private JWK password file not readable: $JWK_PASSWORD_FILE" >&2
            echo "deploy-ssh-cert: provision it per docs/deploy-runbook.md Phase 1 (sops deploy-jwk.yaml -> /run/secrets/deploy-jwk-password, then deploy nixos)" >&2
            exit 1
          fi

          # Mint a fresh single-use SSH-sign token LOCALLY, signed with the
          # dedicated `deploy` JWK provisioner's private key. `--ssh` selects
          # the /1.0/ssh/sign audience; the token's certType/KeyID/principals
          # are validated against the signing request by step-ca
          # (authority/provisioner/jwk.go:225-264) and the CERT's principals
          # are stamped server-side from the provisioner template — the subject
          # here only seeds the request.
          if ! TOKEN="$(step ca token "$SUBJECT" \
            --ssh \
            --provisioner "$PROVISIONER" \
            --key "$JWK_PRIV" \
            --provisioner-password-file "$JWK_PASSWORD_FILE" \
            --ca-url "$CA_URL" \
            --root "$ROOT_CERT")"; then
            echo "deploy-ssh-cert: step ca token failed (provisioner '$PROVISIONER', CA $CA_URL)" >&2
            echo "deploy-ssh-cert: is the CA reachable and the provisioner present? (step ca provisioner list; docs/deploy-runbook.md Phase 3)" >&2
            exit 1
          fi
          if [ -z "$TOKEN" ]; then
            echo "deploy-ssh-cert: step ca token produced no token (provisioner '$PROVISIONER')" >&2
            exit 1
          fi

          # --sign: certify the EXISTING pubkey (sk keys work like any other,
          # docs/morph-deploy-plan.md §2). The `deploy` provisioner's template
          # stamps principals server-side; the subject arg only seeds the
          # request (KeyID comes from the token sub).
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

        provisioner = lib.mkOption {
          type = lib.types.str;
          default = c.deploy.jwkProvisioner;
          description = ''
            step-ca JWK provisioner used to mint the SSH-sign token locally
            (overridable via --provisioner / DEPLOY_SSH_CERT_PROVISIONER). It is
            the dedicated `deploy` provisioner, whose SSH template pins the
            certificate principals server-side (identity-step-ca.nix).
          '';
        };

        privateKeyPath = lib.mkOption {
          type = lib.types.str;
          default = c.deploy.jwkPrivateKeyPath;
          description = ''
            Path to the private JWK that signs the token (sops secret, owner
            0400 jacob; overridable via --jwk / DEPLOY_SSH_CERT_JWK).
          '';
        };

        provisionerPasswordPath = lib.mkOption {
          type = lib.types.str;
          default = c.deploy.jwkPasswordPath;
          description = ''
            Path to the file holding the private JWK's password (sops secret,
            owner 0400 jacob; overridable via --jwk-password-file /
            DEPLOY_SSH_CERT_JWK_PASSWORD_FILE).
          '';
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
            Subject argument for `step ca token` / `step ssh certificate`
            (seeds the request; principals come from the provisioner template
            and the cert KeyID from the token sub).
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
