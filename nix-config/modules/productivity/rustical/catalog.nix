# rustical — catalog entry (vhost + OIDC basic client; OIDC is app-handled).
{ config, ... }:
let
  svc = config.constants.services.rustical; # subdomain "rustical", port 4000, clientId "rustical"
in
{
  flake.modules.nixos.rustical-catalog =
    { config, ... }:
    {
      # kanidm-owned OIDC client secret, from the per-service sops file
      # (module-local secrets/<host>.yaml); consumed via oidc.client.basic.secretRef
      # and rendered into the rustical-oidc-env template in service.nix.
      sops.secrets.rustical_client_secret = {
        sopsFile = ./secrets + "/${config.networking.hostName}.yaml";
        owner = "kanidm";
      };

      homelab.catalog.rustical = {
        subdomain = svc.subdomain;
        host = "augustus";
        backend.reverseProxy.port = svc.port; # 4000 (loopback; rustical http.bind)
        tls.cert.shared = { }; # Caddy-managed cert from the internal step-ca (useInternalCA)
        access.scope.public = { }; # augustus serves vhosts on the public :443 interface
        dns.tailnet = { };

        oidc = {
          clientId = svc.clientId; # "rustical"
          client.basic.secretRef = "rustical_client_secret";
          # rustical's OIDC router mounts the callback at this fixed path
          # (repos/rustical/crates/frontend/src/lib.rs).
          callbackPath = "/frontend/login/oidc/callback";
          landingPath = "/";
          displayName = "RustiCal";
          # rustical does PKCE (openidconnect crate), so no
          # allowInsecureClientDisablePkce. It gates login on the kanidm
          # `groups` userinfo claim (oidc.require_group = "rustical.access" in
          # service.nix); kanidm only emits PLAIN group names for the
          # `groups_name` scope (the bare `groups` scope emits uuid + SPN).
          scopeMaps."rustical.access" = [
            "openid"
            "profile"
            "groups_name"
          ];
        };

        managedBy = {
          caddy = true;
          oidc = true;
          firewall = true;
          dns = true;
        };
      };
    };
}
