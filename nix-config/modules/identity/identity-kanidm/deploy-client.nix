# Kanidm OAuth2 M2M client for the browserless fleet-deploy flow
# (docs/morph-deploy-plan.md §3.5/§6). Basic (confidential) client
# `step-deploy`: the workstation token broker
# (modules/deploy/deploy-token-broker.nix) exchanges its client secret for
# OIDC client-credentials tokens, which the step-ca `kanidm-deploy` provisioner
# accepts to sign short-lived SSH user certs — no browser, no human present.
#
# Declared via the nixpkgs kanidm secret-provisioning module (same mechanism as
# the interactive `step-ca` client in system-configs/augustus/programs.nix).
# Reached on augustus only, through the identity-kanidm `kanidm` aggregate
# (complete.nix).
#
# Secret: ONE sops file shared with the workstation broker —
# modules/identity/identity-kanidm/secrets/step-deploy-m2m.yaml, key
# `step_deploy_oidc_client_secret` (`.sops.yaml` uses a single key group with
# all host age keys, so both hosts decrypt it). Created at live provisioning
# (docs/deploy-runbook.md); until the file exists in the git tree the
# declarations below are pathExists-gated INERT (sops-nix validates sopsFile
# existence at eval time) and `basicSecretFile = null` leaves Kanidm's
# randomly generated secret untouched (nixpkgs kanidm.nix:620-628).
{ config, ... }:
let
  c = config.constants;
in
{
  flake.modules.nixos.kanidm-deploy-client =
    {
      config,
      lib,
      ...
    }:
    let
      sopsFile = ./secrets/step-deploy-m2m.yaml;
      hasSecret = builtins.pathExists sopsFile;
      clientId = c.services.step-ca.deployClientId;
    in
    {
      sops.secrets = lib.optionalAttrs hasSecret {
        step_deploy_oidc_client_secret = {
          inherit sopsFile;
          owner = "kanidm";
        };
      };

      services.kanidm.provision.systems.oauth2."${clientId}" = {
        displayName = "Step SSH Deploy (M2M)";
        # originUrl/originLanding are mandatory module fields but UNUSED by the
        # client-credentials grant (no redirect flow ever happens). Loopback
        # placeholders mirror the interactive step-ca client's
        # http://127.0.0.1:10000 convention (distinct port to keep the two
        # clients visually apart in the Kanidm admin UI).
        originUrl = "http://127.0.0.1:10001";
        originLanding = "http://127.0.0.1:10001";
        # Basic (confidential) client — `public = false` is the module default
        # and PKCE is irrelevant for the CC grant.
        basicSecretFile =
          if hasSecret then config.sops.secrets.step_deploy_oidc_client_secret.path else null;
        # No scopeMaps/claimMaps: client-credentials tokens carry no user
        # session, so group-based scope/claim mapping does not apply, and
        # step-ca validates no scopes (docs/morph-deploy-plan.md §3.1).
      };
    };
}
