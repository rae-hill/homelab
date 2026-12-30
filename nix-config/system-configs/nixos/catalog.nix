# nixos workstation catalog entries (Alloy client cert + node_exporter metrics vhost).
#
# Extracted from observability.nix so the catalog is a flake-level, cross-host source
# of truth. The entries only reference flake-level constants; the runtime wiring stays
# in observability.nix.
{ config, ... }:
let
  c = config.constants;
  cert = c.services.nixos-alloy;
  metrics = c.services.nixos-metrics;
in
{
  config.flake.catalog = {
    # Alloy client cert for the journald → loki-push pipeline. `clientCertOnly`: the
    # certificate is presented outbound by Alloy to loki-push and Caddy never serves it,
    # so no https vhost is generated and no listen port is opened.
    nixos-alloy = {
      subdomain = cert.subdomain; # fqdn nixos-alloy.plato-splunk.media
      host = "nixos";
      clientCertOnly = true; # cert consumed outbound by Alloy; NO https vhost

      backend.none = { };
      tls.cert.own = {
        ca = "internal";
        acmePort = cert.acmePort; # 22484
        certGroup = "nixos-observability"; # Alloy joins this group to read key.pem
        reloadServices = [ "alloy.service" ]; # reload the client-cert consumer
        reloadCaddy = false; # no Caddy vhost names this cert
        challenge = {
          via = "caddy80"; # the Caddy already on this host fronts the listener
          body.bare = { }; # bare reverse_proxy, as cicero-metrics/prometheus-client
        };
      };

      access.scope.tailnet = { };
      dns.tailnet = { };

      managedBy = {
        acme = true;
        dns = true;
      };
    };

    # node_exporter metrics for the workstation, mTLS-gated on :443 — the port the
    # opencode vhost already opens on tailscale0. Shares Caddy's managed server cert.
    nixos-metrics = {
      subdomain = metrics.subdomain; # fqdn nixos-metrics.plato-splunk.media
      host = "nixos";

      backend.reverseProxy.port = 9100; # 127.0.0.1:9100 node_exporter

      tls = {
        cert.shared = { }; # shares Caddy's managed (internal-CA) cert
        gate.mtls.trustPoolFile = c.ca.rootCert;
      };

      access.scope.tailnet = { };
      dns.tailnet = { };

      managedBy = {
        caddy = true;
        firewall = true;
        dns = true;
      };
    };
  };
}
