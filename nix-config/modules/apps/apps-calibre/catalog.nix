# calibre — catalog entries for the calibre-web UI and the calibre-server Content
# server. Both vhosts are mTLS-gated at Caddy (step-ca root trust pool): calibre-web's
# own local login remains behind the gate, and calibre-server has no app-level auth,
# so the client-certificate gate is the access control for the endpoints.
#
# calibre-web has no generic OIDC support upstream (only hardcoded GitHub/Google
# OAuth), and calibre-server has only password auth — hence mTLS instead of Kanidm OIDC.
{ config, ... }:
let
  c = config.constants;
  svc = c.services.calibre; # subdomain "calibre", port 8083 (calibre-web loopback)
  serverSvc = c.services.calibre-server; # subdomain "calibre-server"
in
{
  flake.modules.nixos.calibre-catalog =
    { ... }:
    {
      homelab.catalog = {
        calibre = {
          subdomain = svc.subdomain;
          host = "augustus";
          backend.reverseProxy.port = svc.port; # 8083 (renderer emits 127.0.0.1 upstream)
          tls = {
            cert.shared = { }; # shares Caddy's managed cert
            # Client-cert gated: mutual TLS using the step-ca root as trust pool.
            gate.mtls.trustPoolFile = c.ca.rootCert; # alford-root.crt; serverCert "managed"
          };
          access.scope.public = { }; # augustus serves vhosts on the public :443 interface
          dns.tailnet = { };

          managedBy = {
            caddy = true;
            firewall = true;
            dns = true;
          };
        };

        calibre-server = {
          subdomain = serverSvc.subdomain;
          host = "augustus";
          backend.reverseProxy.port = svc.serverPort; # 8080 (loopback Content server)
          tls = {
            cert.shared = { };
            gate.mtls.trustPoolFile = c.ca.rootCert;
          };
          access.scope.public = { };
          dns.tailnet = { };

          managedBy = {
            caddy = true;
            firewall = true;
            dns = true;
          };
        };
      };
    };
}
