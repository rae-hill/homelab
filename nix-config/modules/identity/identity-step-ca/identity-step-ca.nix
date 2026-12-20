{ inputs, config, ... }:
let
  c = config.constants;
  svc = c.services.step-ca;

  dbClientCert = "/var/lib/step-ca/certs/db-client.crt";
  dbClientKey = "/var/lib/step-ca/certs/db-client.key";

  # Fail-closed device serial → kanidm-user map (docs/step-client-certs-plan.md
  # §4.2), consumed by the `client` ACME provisioner template as `.devices`
  # (TOP LEVEL: provisioner templateData is json.Unmarshal'd onto the template
  # data map root — authority/provisioner/options.go:150-155; `.User` is ONLY
  # request-level --set data via x509util SetUserData. First exercised live
  # 2026-12-09: `.User.devices` rendered "index of untyped nil"):
  # the issued cert's OU is stamped from this lookup and issuance FAILS on any
  # serial not listed here — a template-level allowlist on top of the x509 name
  # policy (constants.x509PermittedCommonNames). Only YubiKey serials for now;
  # the Apple device serials join this map when the `eap` provisioner template
  # gains the same OU stamping (plan Phase 3 / RADIUS workstream — separate).
  devicesMap = {
    # YubiKey 5C Nano (fw 5.7.4) — workstation (nixos) mTLS client identity,
    # permanently plugged in; later RADIUS EAP-TLS. Enrolled per
    # docs/yubikey-client-cert-runbook.md.
    "34699974" = "jacob";
    # wtf robots, this is not decomissioned you psychopaths
    "27193970" = "jacob";
  };

  # SSH user-cert extensions stamped by BOTH OIDC provisioners below.
  # templateData.Extensions REPLACES the step-ca default set wholesale
  # (json.Unmarshal onto the TemplateData map, authority/provisioner/
  # options.go:150-155), so the five defaults from repos/crypto/sshutil/
  # templates.go DefaultExtensions(UserCert) must be restated here.
  #
  # `no-touch-required` is REQUIRED for the nano's touch-less sk keys to
  # authenticate: sshd ANDs the cert extension with the principals-file
  # option (openssh auth-options.c: OPTFLAG_AND(no_require_user_presence)),
  # so BOTH this extension AND the no-touch-required option in
  # users-human.nix authorizedPrincipals must be present. Touch-required
  # keys are unaffected (their signatures always carry the UP flag
  # regardless), and PIN verification stays enforced server-side by the
  # `verify-required` principals option. Root-caused 2026-12-08:
  # "rejected: user presence (authenticator touch) requirement not met".
  sshUserCertExtensions = {
    "permit-X11-forwarding" = "";
    "permit-agent-forwarding" = "";
    "permit-port-forwarding" = "";
    "permit-pty" = "";
    "permit-user-rc" = "";
    "no-touch-required" = "";
  };
in
{
  flake.modules.nixos.step-ca =
    {
      config,
      inputs,
      lib,
      pkgs,
      ...
    }:
    let
      sopsFile = ./secrets + "/${config.networking.hostName}.yaml";
    in
    {
      # Module-local sops file (secrets/<host>.yaml): the YubiKey PIN
      # (rendered into the pin-source template for the step-ca KMS) and the
      # intermediate cert password. The host's step_jwk_provisioner_password
      # (ssh-cert-renewer) lives separately, declared by
      # homelab-ssh-cert-renewer from its own secrets/<host>.yaml.
      sops.secrets = {
        yk_pin = {
          inherit sopsFile;
          owner = "step-ca";
          group = "step-ca";
        };
        intermediate_crt_password = {
          inherit sopsFile;
          owner = "step-ca";
          group = "step-ca";
        };
      };
      sops.templates."yk-pin.txt" = {
        content = config.sops.placeholder.yk_pin;
        owner = "step-ca";
        group = "step-ca";
      };

      services.step-ca = {
        enable = true;
        address = "0.0.0.0";
        port = svc.port;
        openFirewall = false;
        intermediatePasswordFile = config.sops.secrets.intermediate_crt_password.path;

        settings = {
          root = c.ca.rootCert;
          crt = c.ca.intermediateCert;
          key = "yubikey:slot-id=9c";

          metricsAddress = "127.0.0.1:${builtins.toString c.ca.metricsPortInternal}";

          insecureAddress = "";

          dnsNames = [ svc.domain ];

          kms = {
            type = "yubikey";
            uri = "yubikey:pin-source=${config.sops.templates."yk-pin.txt".path}";
          };

          logger = {
            format = "json";
          };

          db = {
            type = "badgerv2";
            dataSource = "/var/lib/step-ca/db";
          };

          ssh = {
            hostKey = "yubikey:slot-id=82";
            userKey = "yubikey:slot-id=83";
          };

          authority = {
            policy = {
              x509 = {
                allow = {
                  dns = [ "*.${c.baseDomain}" ] ++ c.x509PermittedCommonNames;
                  commonNames = c.x509PermittedCommonNames;
                  email = [ "@${c.baseDomain}" ];
                  ip = c.x509PermittedIps;
                };
                deny = {
                  dns = [
                    "postgres.${c.baseDomain}"
                    "root.${c.baseDomain}"
                  ];
                  email = [
                    "postgres@${c.baseDomain}"
                    "root@${c.baseDomain}"
                  ];
                };
                allowWildcardNames = false;
              };
              ssh = {
                host = {
                  allow = {
                    dns = [ "*.${c.baseDomain}" ];
                  };
                  deny = {
                    dns = [
                      "postgres.${c.baseDomain}"
                      "root.${c.baseDomain}"
                    ];
                  };
                };
                user = {
                  allow = {
                    principal = [ "*" ];
                    email = [ "@${c.baseDomain}" ];
                  };
                  deny = {
                    principal = [
                      "postgres"
                      "root"
                    ];
                    email = [
                      "postgres@${c.baseDomain}"
                      "root@${c.baseDomain}"
                    ];
                  };
                };
              };
            };
            provisioners = [
              {
                type = "ACME";
                name = "http";
                forceCN = true;
                challenges = [
                  "http-01"
                ];
                claims = {
                  "maxTLSCertDuration" = "73h";
                  "defaultTLSCertDuration" = "48h";
                };
              }
              {
                type = "ACME";
                name = "eap";
                forceCN = true;
                claims = {
                  "maxTLSCertDuration" = "729h";
                  "defaultTLSCertDuration" = "480h";
                };
                challenges = [
                  "device-attest-01"
                ];
                attestationFormats = [
                  "apple"
                ];
                options = {
                  x509 = {
                    template = ''
                      {
                        "subject": {
                          "commonName": {{ toJson .Insecure.CR.Subject.CommonName }}
                        },
                        "sans": {{ toJson (append .SANs (dict "type" "dn" "value" (toJson (dict "commonName" (.Insecure.CR.Subject.CommonName | lower))))) }},
                        "keyUsage": ["digitalSignature"],
                        "extKeyUsage": ["clientAuth"]
                      }
                    '';
                  };
                };
              }
              {
                type = "ACME";
                name = "client";
                forceCN = true;
                claims = {
                  "maxTLSCertDuration" = "729h";
                  "defaultTLSCertDuration" = "168h";
                };
                challenges = [
                  "device-attest-01"
                ];
                attestationFormats = [
                  "step"
                ];
                options = {
                  x509 = {
                    # Model A client certs (YubiKey-attested): CN = the attested
                    # device serial (verified against the order identifier,
                    # repos/step-ca/acme/challenge.go:903), OU = the owning
                    # kanidm user from the fail-closed devices map above, EKU
                    # clientAuth only. Unregistered serials fail at template
                    # render time (sprig `fail`), so the map doubles as an
                    # issuance allowlist independent of the x509 name policy.
                    # Template shape per .opencode/skills/adding-client-certs
                    # (ACME device-attest reads the CSR via .Insecure.CR).
                    template = ''
                      {
                        "subject": {
                          "commonName": {{ toJson .Insecure.CR.Subject.CommonName }},
                          "organizationalUnit": {{ $cn := .Insecure.CR.Subject.CommonName }}{{ $u := index .devices $cn }}{{ if not $u }}{{ fail (printf "unknown device serial %q" $cn) }}{{ end }}{{ toJson $u }}
                        },
                        "sans": {{ toJson .SANs }},
                        "keyUsage": ["digitalSignature"],
                        "extKeyUsage": ["clientAuth"]
                      }
                    '';
                    templateData = {
                      devices = devicesMap;
                    };
                  };
                };
              }
              {
                type = "SSHPOP";
                name = "sshpop";
                claims = {
                  enableSSHCA = true;
                };
              }
              {
                type = "OIDC";
                name = "kanidm";
                clientID = svc.clientId;
                clientSecret = "Fb6vJKX4DcxFxRY4DpFJtkAtXv9fGH2rkewYBJmJWmK8xq6PLT4xyHHaQzmxksGLjH9rGWsJarEeGo4nRbQGNkmfJQpvnrjW38bM";
                listenAddress = "127.0.0.1:10000";
                configurationEndpoint = c.idm.mkOidcEndpoint svc.clientId;
                domains = [ c.baseDomain ];
                claims = {
                  enableSSHCA = true;
                  defaultUserSSHCertDuration = "2h";
                };
                # Default template stays in use; templateData merges on top of
                # the generated data and its Extensions replace the defaults
                # (see sshUserCertExtensions comment).
                options.ssh.templateData = {
                  Extensions = sshUserCertExtensions;
                };
              }
              # Browserless M2M deploy provisioner (docs/morph-deploy-plan.md).
              # Consumes Kanidm client-credentials tokens (RFC 9068 JWTs: sub
              # set, NO email/groups/azp) from the workstation token broker.
              # Deliberate differences from the interactive `kanidm` entry:
              #   - clientSecret "": step-ca never uses it for validation
              #     (JWKS-only, oidc.go:80/214-298); only step-cli's browser
              #     flow reads it. Empty => no secret material on cicero.
              #   - no listenAddress/domains/groups/admins: CC tokens have no
              #     email (domains filter skipped, oidc.go:231), no groups
              #     (setting `groups` would fail-closed every token,
              #     oidc.go:246-259); empty `admins` pins the non-admin path
              #     to USER certs only (oidc.go:450-454) — no host certs.
              #   - custom SSH template: with email absent step-ca would render
              #     NIL principals (oidc.go:396-402 + DefaultTemplate), so the
              #     fixed principal list comes from templateData (merged
              #     top-level into the template data map, ssh_options.go:113-126;
              #     PascalCase keys per crypto/sshutil/templates.go:6-19).
              #     The fleet ssh user policy (allow principal "*") still applies.
              {
                type = "OIDC";
                name = "kanidm-deploy";
                clientID = svc.deployClientId;
                clientSecret = "";
                configurationEndpoint = c.idm.mkOidcEndpoint svc.deployClientId;
                claims = {
                  enableSSHCA = true;
                  defaultUserSSHCertDuration = "2h";
                  maxUserSSHCertDuration = "8h";
                };
                options.ssh = {
                  # DefaultTemplate shape (crypto/sshutil/templates.go:182-189);
                  # .CriticalOptions may be absent from the data map (renders null).
                  template = ''
                    {
                      "type": {{ toJson .Type }},
                      "keyId": {{ toJson .KeyID }},
                      "principals": {{ toJson .Principals }},
                      "extensions": {{ toJson .Extensions }},
                      "criticalOptions": {{ toJson .CriticalOptions }}
                    }
                  '';
                  templateData = {
                    Principals = c.deploy.sshPrincipals;
                    Extensions = sshUserCertExtensions;
                  };
                };
              }
              # Browserless deploy token source — a DEDICATED JWK provisioner
              # that mints tokens LOCALLY on the workstation (step ca token)
              # instead of consuming an OIDC access token from the Kanidm M2M
              # client. WHY the OIDC path was abandoned (verified against the
              # vendored sources, 2026-12-19):
              #   - Kanidm's client_credentials grant returns an ENCRYPTED JWE
              #     (5 dot-separated parts): the payload is built by
              #     JweBuilder::into_json (repos/kanidm/server/lib/src/idm/
              #     oauth2.rs:1919-1933) and sealed with the client's
              #     jwe_a128gcm_encrypt — not a JWS.
              #   - That payload is Oauth2TokenType::ClientAccess { scopes,
              #     session_id, uuid, exp, iat, nbf } (oauth2.rs:1910-1917):
              #     NO iss, NO aud, NO sub. id_token is None (oauth2.rs:1967).
              #   - step-cli's --token feeds go-jose's compact JWS parser, which
              #     requires exactly three parts; live error: "compact JWS
              #     format must have three parts". And an OIDC provisioner
              #     verifies iss/aud/sub plus a JWKS signature, so even a
              #     decrypted token could not validate. The kanidm-deploy OIDC
              #     block above is therefore INERT end-to-end; it, the
              #     deploy-token-broker and the Kanidm `step-deploy` M2M client
              #     retire in a SEPARATE follow-up PR (left declared here so
              #     this change is revertible on its own).
              #
              # WHY a dedicated JWK provisioner rather than reusing one of the
              # per-host JWK provisioners below (augustus./cicero./nixos./
              # aedilis.<baseDomain>): those have NO ssh template, so a user
              # cert's principals would come from the CLIENT REQUEST
              # (repos/step-ca/authority/provisioner/jwk.go:246-264 defaults
              # then overrides them from the token's step.ssh claims), while
              # the CA's ssh user policy allows principal "*" (see
              # authority.policy.ssh.user above) — reusing one would turn a
              # host-cert key into a mint for arbitrary-principal USER certs.
              # Server-side principal pinning (templateData below) is the
              # whole point; it is copied VERBATIM from the kanidm-deploy
              # block so retiring that block does not change cert shape.
              #
              # Residual, accepted: a JWK private-key holder can also ask for
              # certType=host (it travels in the token). That is inherent to
              # the JWK type and identical to the four host provisioners; the
              # ssh host policy still constrains names, and the private key
              # lives only in the owner's sops store (0400 jacob on the
              # workstation) — the same access class as the per-host
              # provisioner passwords.
              #
              # Token mint (workstation helper, modules/deploy/deploy-ssh-cert.nix):
              #   step ca token <subject> --ssh --provisioner deploy \
              #     --key <private JWK> --provisioner-password-file <password> …
              # `step ssh certificate` cannot mint its own JWK token — its flag
              # set registers flags.Provisioner + flags.Token but no
              # --key/provisioner-password option
              # (repos/step-cli/command/ssh/certificate.go:173-216), while
              # `step ca token` accepts --key (repos/step-cli/command/ca/
              # token.go:244-248) — hence the two-step design.
              {
                type = "JWK";
                name = "deploy";
                # Public half only; the private JWK is sops-provisioned on the
                # workstation (system-configs/nixos/deploy.nix). kid = RFC 7638
                # thumbprint of this key (`step crypto jwk thumbprint`).
                key = {
                  "use" = "sig";
                  "kty" = "EC";
                  "kid" = "OgvsYB4FsY0CtxQD-FVDfVQRvx2V5xqDCMxXl_Vqskg";
                  "crv" = "P-256";
                  "alg" = "ES256";
                  "x" = "xPQx1bP0SVGyTe0d1abp2WhYKxPMh5s400bC1MltzbE";
                  "y" = "qTHtJ1lmCTqPMP9AaJKMV1ZGbl68GeMgFYURDXqG0uk";
                };
                claims = {
                  enableSSHCA = true;
                  defaultUserSSHCertDuration = "2h";
                  maxUserSSHCertDuration = "8h";
                };
                options.ssh = {
                  # DefaultTemplate shape (crypto/sshutil/templates.go:182-189);
                  # .CriticalOptions may be absent from the data map (renders null).
                  template = ''
                    {
                      "type": {{ toJson .Type }},
                      "keyId": {{ toJson .KeyID }},
                      "principals": {{ toJson .Principals }},
                      "extensions": {{ toJson .Extensions }},
                      "criticalOptions": {{ toJson .CriticalOptions }}
                    }
                  '';
                  templateData = {
                    Principals = c.deploy.sshPrincipals;
                    Extensions = sshUserCertExtensions;
                  };
                };
              }
              {
                type = "JWK";
                name = "augustus.${c.baseDomain}";
                key = {
                  "use" = "sig";
                  "kty" = "EC";
                  "kid" = "7_wfaqwbLk94as2f7jKmvXs3yr51bDgLLdXgLRX_pu4";
                  "crv" = "P-256";
                  "alg" = "ES256";
                  "x" = "W4yiQ8BzNA76ehZeIK3cmHY4BlsoTHLdTrpR3-qBQ3E";
                  "y" = "vCnEkPmAyxHGOJPDc2hC-YqeDlF1rFwFpmW_efYaMSs";
                };
                claims = {
                  enableSSHCA = true;
                };
              }
              {
                type = "JWK";
                name = "cicero.${c.baseDomain}";
                key = {
                  "use" = "sig";
                  "kty" = "EC";
                  "kid" = "v3TMvBAmYNVhlOXOEIKOVLrEXqaPFPmoTsWVAWZNUuI";
                  "crv" = "P-256";
                  "alg" = "ES256";
                  "x" = "TNcsQAP1zbr6sFxG6SQMCn8vi10Ejm5VeYiFC90fhEM";
                  "y" = "Nh7W4ufWYjyE7tQx8vxbYFVGiVQyDtFHMwTJuA94cB0";
                };
                claims = {
                  enableSSHCA = true;
                };
              }
              {
                type = "JWK";
                name = "nixos.${c.baseDomain}";
                key = {
                  "use" = "sig";
                  "kty" = "EC";
                  "kid" = "a0gFjUpg-3LbloOKHC0KqxfAcTnyr8yV-b0gXb2QLDo";
                  "crv" = "P-256";
                  "alg" = "ES256";
                  "x" = "bHB9No_-BM7vng2OasKbaV5vaF0owAnx5fCEee94dhc";
                  "y" = "hI4jchAOkIl4AnaZWBZ8jOAxc-9ul4HkJPwmr6Qj-Pk";
                };
                claims = {
                  enableSSHCA = true;
                };
              }
              {
                type = "JWK";
                name = "aedilis.${c.baseDomain}";
                key = {
                  "use" = "sig";
                  "kty" = "EC";
                  "kid" = "Q5xqaHiNciXj8P5FhFq6pxZ21aCyg4B753_B-aojOSk";
                  "crv" = "P-256";
                  "alg" = "ES256";
                  "x" = "9frwGuTTeBfCjFVcfFyTbfTg1iHGIOvTt5J-BVpTO-c";
                  "y" = "VMAV3oyd2-CsNZIT3z59ykeiKu-HUnnsa8Lmohht7gg";
                };
                claims = {
                  enableSSHCA = true;
                };
              }
            ];
            template = { };
            backdate = "1m0s";
          };

          tls = {
            cipherSuites = [
              "TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256"
              "TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256"
            ];
            minVersion = 1.2;
            maxVersion = 1.3;
            renegotiation = false;
          };

          commonName = "Step Online CA";
        };
      };

      systemd.services.step-ca = {
        environment = {
          STEPPATH = "/var/lib/step-ca";
          PGSSLCERT = dbClientCert;
          PGSSLKEY = dbClientKey;
          PGSSLROOTCERT = toString c.ca.rootCert;
          PGSSLMODE = "verify-full";
        };
        # OIDC provisioners fetch their well-known configuration at Init; a
        # fleet reboot or deploy can bring step-ca up before kanidm (augustus)
        # is reachable, which hard-fails CA startup ("failed to initialize
        # provisioner") and leaves the unit down until a manual restart
        # (owner-observed 2026-12-09). Self-heal: retry every 15s for up to
        # ~10 minutes (startLimit*), then give up loudly — by then a human is
        # warranted. nixpkgs' step-ca module sets no Restart= by default.
        serviceConfig = {
          Restart = "on-failure";
          RestartSec = 15;
        };
        startLimitIntervalSec = 600;
        startLimitBurst = 40;
      };

      # cicero is the ONLY importer of this module and runs failure-notifs, so
      # the OnFailure attach lives here (nix-services skill placement: a
      # single-host-exclusive service attaches in its own service module).
      # step-ca is why cicero exists — a sustained CA outage is always
      # page-worthy. The Restart=/start-limit retry above means OnFailure only
      # fires once ~10 min of self-heal is exhausted, so this pages on a real
      # outage, not a transient restart.
      services.failure-notifs.attachServices = [ "step-ca" ];
    };
}
