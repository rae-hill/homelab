# calibre — catalog entry (vhost for the calibre-web UI; plain reverse proxy, no OIDC).
# calibre-web has its own local login, so no Kanidm OIDC client is configured.
{ config, ... }:
let
  svc = config.constants.services.calibre; # subdomain "calibre", port 8083 (calibre-web loopback)
in
{
  flake.modules.nixos.calibre-catalog =
    { ... }:
    {
      homelab.catalog.calibre = {
        subdomain = svc.subdomain;
        host = "augustus";
        backend.reverseProxy.port = svc.port; # 8083 (renderer emits 127.0.0.1 upstream)
        tls.cert.shared = { }; # shares Caddy's managed cert
        access.scope.public = { }; # augustus serves vhosts on the public :443 interface
        dns.tailnet = { };

        managedBy = {
          caddy = true;
          firewall = true;
          dns = true;
        };
      };
    };
}
