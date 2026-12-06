# Shared building blocks for the yubikey-client-cert modules (plan §6 Model A):
#
# - constants.yubikeyClientCert.optionsModule — the option schema shared verbatim
#   by the NixOS (systemd) and nix-darwin (launchd) implementations, so a host
#   config reads the same on either platform.
# - constants.yubikeyClientCert.mkScripts — builds the three runtime wrappers
#   (import / renew / bootstrap) with the shared constants.shell.mkScript helper
#   so they are ShellCheck-linted on build and harvestable into the
#   flake.lintedShellScripts gate (see shellcheck.nix).
#
# Like the technitium provisioning helpers (provisioners-technitium/lib.nix),
# these live in `constants` so nixos.nix / darwin.nix close over them at the
# flake-parts level instead of using relative-path imports.
{ config, lib, ... }:
{
  config.constants.yubikeyClientCert = {
    # optionsModule :: { caUrl, rootCert } -> NixOS/nix-darwin module declaring
    # options.services.yubikey-client-cert. caUrl/rootCert are the per-flake
    # step-ca defaults (constants.ca.*), captured at the flake-parts level.
    optionsModule =
      { caUrl, rootCert }:
      {
        config,
        lib,
        pkgs,
        ...
      }:
      {
        options.services.yubikey-client-cert = {
          enable = lib.mkEnableOption ''
            the YubiKey-attested step-ca client-certificate renewal service.
            Keep this DISABLED until the token has been enrolled and the PIN
            secret provisioned — see docs/yubikey-client-cert-runbook.md
          '';

          serial = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = ''
              YubiKey serial number (decimal, as printed by `ykman list --serials`).
              This is ALSO the certificate subject/CN: step-ca's device-attest-01
              flow requires the attested serial to equal the order identifier, and
              the serial must be registered in the step-ca `devices` serial→user
              map (modules/identity/identity-step-ca) plus `x509PermittedCommonNames`
              (constants.nix). Required when enable = true.
            '';
          };

          slot = lib.mkOption {
            type = lib.types.str;
            default = "9a";
            description = ''
              PIV slot holding the private key (lowercase hex, step-kms-plugin
              `slot-id` syntax). 9a = PIV Authentication. The renewed leaf is
              re-imported into the SAME slot after every renewal so PKCS#11
              consumers always present the current certificate.
            '';
          };

          stateDir = lib.mkOption {
            type = lib.types.str;
            default = "/var/lib/yubikey-client-cert";
            description = "Persistent state directory holding the renewed certificate chain.";
          };

          certPath = lib.mkOption {
            type = lib.types.str;
            # Lazy + null-safe: the scripts are only built when serial != null,
            # so the "unset" branch never feeds a real deployment.
            default =
              let
                ykcc = config.services.yubikey-client-cert;
              in
              if ykcc.serial == null then
                "${ykcc.stateDir}/yk-unset.crt"
              else
                "${ykcc.stateDir}/yk-${ykcc.serial}.crt";
            defaultText = lib.literalExpression ''"''${stateDir}/yk-''${serial}.crt"'';
            description = "Certificate chain file renewed by `step ca renew` (PEM: leaf + intermediates).";
          };

          pinFile = lib.mkOption {
            type = lib.types.str;
            default = "/run/secrets/yk_client_pin";
            description = ''
              Path to the file containing the PIV PIN, consumed via the
              `pin-source=` parameter of the yubikey: KMS URI (the PIN value
              itself never appears in unit files or process argv). On NixOS the
              module declares the `yk_client_pin` sops secret from its own
              secrets/<host>.yaml, which lands at this default path. Trailing
              whitespace is trimmed by the KMS URI parser.
            '';
          };

          provisioner = lib.mkOption {
            type = lib.types.str;
            default = "client";
            description = ''
              step-ca ACME provisioner used for the device-attest-01 bootstrap
              (the `client` provisioner in identity-step-ca.nix: challenges =
              device-attest-01, attestation format `step`).
            '';
          };

          notAfter = lib.mkOption {
            type = lib.types.str;
            default = "720h";
            description = ''
              Validity requested at bootstrap (`step ca certificate --not-after`).
              Must stay within the provisioner's maxTLSCertDuration (729h for
              `client`). The renewal daemon renews after 2/3 of validity, so the
              token must be plugged in at least once per final third (~10 days
              at 720h) or the cert expires and enrollment must be re-run.
            '';
          };

          caUrl = lib.mkOption {
            type = lib.types.str;
            default = caUrl;
            defaultText = "constants.ca.url";
            description = "step-ca URL (`--ca-url`).";
          };

          rootCert = lib.mkOption {
            type = lib.types.str;
            default = rootCert;
            defaultText = "constants.ca.rootCert";
            description = "step-ca root certificate path (`--root`).";
          };

          user = lib.mkOption {
            type = lib.types.str;
            default = "root";
            description = ''
              User the renewal service runs as. root gets pcscd/USB access
              without extra polkit rules; a non-root user additionally needs the
              cicero-style PC/SC polkit rules (see docs/step-client-certs-plan.md
              §2.3) and read access to pinFile.
            '';
          };

          group = lib.mkOption {
            type = lib.types.str;
            default = "root";
            description = "Group the renewal service runs as (NixOS unit + stateDir ownership).";
          };

          stepPackage = lib.mkOption {
            type = lib.types.package;
            default = pkgs.step-cli;
            defaultText = lib.literalExpression "pkgs.step-cli";
            description = "step CLI package (renew + certificate issuance).";
          };

          kmsPluginPackage = lib.mkOption {
            type = lib.types.package;
            default = pkgs.step-kms-plugin;
            defaultText = lib.literalExpression "pkgs.step-kms-plugin";
            description = ''
              step-kms-plugin package. step-cli shells out to it (via PATH) for
              every `yubikey:` URI operation — signing the renewal mTLS
              handshake and producing the device-attest-01 attestation.
            '';
          };

          ykmanPackage = lib.mkOption {
            type = lib.types.package;
            default = pkgs.yubikey-manager;
            defaultText = lib.literalExpression "pkgs.yubikey-manager";
            description = "ykman package (serial pre-flight checks + PIV certificate import).";
          };

          _lintScripts = lib.mkOption {
            type = lib.types.listOf lib.types.package;
            default = [ ];
            internal = true;
            description = ''
              Internal harvest list for the ShellCheck gate: the generated
              wrapper packages, stashed regardless of `enable` (as long as
              `serial` is set) and registered into flake.lintedShellScripts by
              shellcheck.nix.
            '';
          };
        };
      };

    # mkScripts :: pkgs -> cfg (services.yubikey-client-cert) ->
    #   { importScript, renewScript, bootstrapScript }
    #
    # The wrappers bake every value in at build time. `renewScript` and
    # `bootstrapScript` invoke `importScript` via `step ca renew --exec`:
    # step-cli splits the --exec string on spaces and runs it WITHOUT a shell
    # (repos/step-cli/command/ca/renew.go:401-413), so the callback must be a
    # single token — a store-path wrapper, never an inline "sh -c …" string
    # (the old MBP script embedded the raw PIN in --exec for this reason; the
    # wrapper reads the PIN file instead and keeps it out of argv).
    mkScripts =
      pkgs: cfg:
      let
        mkScript = config.constants.shell.mkScript pkgs;
        serial = cfg.serial;
        slotLower = lib.toLower cfg.slot;
        slotUpper = lib.toUpper cfg.slot;
        kmsUri = "yubikey:slot-id=${slotLower}?serial=${serial}&pin-source=${cfg.pinFile}";
        runtimeInputs = [
          cfg.stepPackage
          cfg.kmsPluginPackage
          cfg.ykmanPackage
          pkgs.coreutils
          pkgs.gnugrep
        ];

        importScript = mkScript {
          name = "yubikey-client-cert-import";
          inherit runtimeInputs;
          text = ''
            # Re-import the current leaf certificate into the PIV slot that
            # holds its private key (-v verifies cert/key match on the token).
            # Invoked by `step ca renew --exec` after every successful renewal
            # and by the bootstrap script after initial issuance.
            set -euo pipefail

            SERIAL="${serial}"
            SLOT="${slotUpper}"
            CERT="${cfg.certPath}"
            PIN_FILE="${cfg.pinFile}"

            if ! ykman list --serials | grep -qx -- "$SERIAL"; then
              echo "yubikey-client-cert-import: YubiKey $SERIAL is not present; cannot import $CERT" >&2
              exit 1
            fi
            if [[ ! -f "$CERT" ]]; then
              echo "yubikey-client-cert-import: no certificate at $CERT (run yubikey-client-cert-bootstrap first?)" >&2
              exit 1
            fi
            if [[ ! -r "$PIN_FILE" ]]; then
              echo "yubikey-client-cert-import: PIN file $PIN_FILE missing or unreadable" >&2
              exit 1
            fi

            pin="$(cat "$PIN_FILE")"
            ykman piv certificates import -P "$pin" -v "$SLOT" "$CERT"
            echo "yubikey-client-cert-import: installed current leaf into PIV slot $SLOT"
          '';
        };

        renewScript = mkScript {
          name = "yubikey-client-cert-renewd";
          inherit runtimeInputs;
          text = ''
            # Long-running renewal daemon wrapper:
            #
            # 1. Readiness gate — an unplugged token, a missing cert (bootstrap
            #    not run yet) or an unprovisioned PIN file must NOT crash-loop
            #    the service unit: log once per minute and keep polling. (The
            #    alternative udev-trigger design — start the unit from a
            #    SYSTEMD_WANTS rule on Yubico vendor id 1050 add events — was
            #    rejected: it leaves the unit "dead" between unplugs, hides
            #    the waiting state from systemctl, and needs darwin-side
            #    duplication anyway. The step daemon itself retries every
            #    minute on renewal errors without exiting — repos/step-cli/
            #    command/ca/renew.go:549-556 — so after the gate passes and
            #    `step` is exec'd, mid-run outages are absorbed in-process.)
            # 2. exec `step ca renew --daemon` with the yubikey: KMS URI
            #    (pin-source, never a PIN in argv) and the import callback.
            set -euo pipefail

            SERIAL="${serial}"
            CERT="${cfg.certPath}"
            PIN_FILE="${cfg.pinFile}"
            KMS_URI="${kmsUri}"
            IMPORT_CMD="${lib.getExe importScript}"
            CA_URL="${cfg.caUrl}"
            ROOT="${cfg.rootCert}"

            while true; do
              if [[ ! -r "$PIN_FILE" ]]; then
                echo "yubikey-client-cert: PIN file $PIN_FILE missing/unreadable (secret not provisioned?); retrying in 60s"
              elif [[ ! -f "$CERT" ]]; then
                echo "yubikey-client-cert: certificate $CERT missing (bootstrap not run yet?); retrying in 60s"
              elif ! ykman list --serials | grep -qx -- "$SERIAL"; then
                echo "yubikey-client-cert: YubiKey $SERIAL not plugged in; retrying in 60s"
              else
                break
              fi
              sleep 60
            done

            echo "yubikey-client-cert: starting step ca renew daemon for $CERT (slot ${slotLower})"
            exec step ca renew "$CERT" "$KMS_URI" \
              --daemon \
              --exec "$IMPORT_CMD" \
              --ca-url "$CA_URL" \
              --root "$ROOT"
          '';
        };

        bootstrapScript = mkScript {
          name = "yubikey-client-cert-bootstrap";
          inherit runtimeInputs;
          text = ''
            # One-time initial issuance via ACME device-attest-01 (run manually,
            # see docs/yubikey-client-cert-runbook.md). Subject MUST equal the
            # YubiKey serial: the CA verifies attested serial == order identifier
            # (repos/step-ca/acme/challenge.go:903) and the `devices` map in the
            # provisioner template fails closed on unregistered serials.
            set -euo pipefail

            SERIAL="${serial}"
            CERT="${cfg.certPath}"
            PIN_FILE="${cfg.pinFile}"
            KMS_URI="${kmsUri}"
            IMPORT_CMD="${lib.getExe importScript}"
            CA_URL="${cfg.caUrl}"
            ROOT="${cfg.rootCert}"
            PROVISIONER="${cfg.provisioner}"
            NOT_AFTER="${cfg.notAfter}"

            if ! ykman list --serials | grep -qx -- "$SERIAL"; then
              echo "yubikey-client-cert-bootstrap: YubiKey $SERIAL is not present" >&2
              exit 1
            fi
            if [[ ! -r "$PIN_FILE" ]]; then
              echo "yubikey-client-cert-bootstrap: PIN file $PIN_FILE missing/unreadable" >&2
              exit 1
            fi
            if [[ -e "$CERT" ]]; then
              echo "yubikey-client-cert-bootstrap: $CERT already exists; refusing to overwrite." >&2
              echo "  Remove it manually (and the PIV slot cert) to re-enroll." >&2
              exit 1
            fi

            mkdir -p "$(dirname "$CERT")"

            echo "yubikey-client-cert-bootstrap: requesting certificate for $SERIAL via device-attest-01 (provisioner: $PROVISIONER)"
            step ca certificate "$SERIAL" "$CERT" \
              --provisioner "$PROVISIONER" \
              --attestation-uri "$KMS_URI" \
              --ca-url "$CA_URL" \
              --root "$ROOT" \
              --not-after "$NOT_AFTER"

            echo "yubikey-client-cert-bootstrap: installing issued leaf into PIV slot"
            "$IMPORT_CMD"

            echo "yubikey-client-cert-bootstrap: done. Certificate summary:"
            step certificate inspect "$CERT" --short
          '';
        };
      in
      {
        inherit importScript renewScript bootstrapScript;
      };
  };
}
