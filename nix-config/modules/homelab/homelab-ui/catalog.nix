# homelab-ui — catalog entry (static frontend vhost on augustus).
#
# The canonical static `file_server` case: Caddy serves a built package root rather than
# reverse-proxying an app. One Caddy vhost (static) with a tempo-gated tracing span. No OIDC,
# no manual cert, no firewall opening, no runtime unit.
#
# Owns the `homelab` (frontend) origin. The sibling `homelab-api` origin + its OIDC client are
# owned by the homelab-api feature. See docs/service-consolidation/homelab-ui.md.
{ config, ... }:
let
  svc = config.constants.services.homelab;
in
{
  config.flake.catalog.homelab-ui = {
    # entry name "homelab-ui" so the tracing span reads `span homelab-ui`.
    subdomain = "homelab"; # fqdn homelab.plato-splunk.media == svc.frontendUrl
    host = "augustus";

    backend.static.package = "homelab-ui"; # resolved lazily on the host system as root * <store path>

    tls.cert.shared = { }; # shares Caddy's managed cert; no ACME cert / challenge vhost
    tracing.enable = true; # `tracing { span homelab-ui }` when the host runs Tempo
    access.scope.public = { }; # augustus serves this vhost on the public :443 interface
    dns.tailnet = { }; # emit homelab A/AAAA on aedilis (reproduces tailnetRewrites.homelab)

    # No oidc (static SPA). The caddy generator owns the vhost now.
    managedBy = {
      caddy = true;
      firewall = true;
      dns = true;
    };
  };
}
