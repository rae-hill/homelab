# t3code — catalog entry (mTLS web-UI vhost on the nixos workstation).
#
# Mirrors the opencode catalog entry (docs/service-consolidation/opencode.md):
#
#   - Caddy vhost https://t3.plato-splunk.media reverse-proxying into the
#     loopback `t3 serve` user service (127.0.0.1:<port> — never exposed
#     directly). Caddy passes the client Host through unchanged and proxies
#     WebSocket upgrades, which T3's /ws channel needs.
#   - Caddy-managed server cert from the internal step-ca (host-level
#     useInternalCA is already set on nixos by the opencode feature), gated by
#     mutual TLS with the step-ca root as trust pool — only device client certs
#     chain to it (same gate as opencode / loki-push / cicero-metrics).
#   - Tailscale-only :443 (access.scope.tailnet → the firewall generator opens
#     tailscale0 alone; the opening is already in place for opencode).
#   - A/AAAA on aedilis pointing at the nixos tailnet address (the record
#     itself is folded from flake.catalogDns in service-registry.nix;
#     `dns`/`managedBy.dns` here are declared intent).
#
# The HTTP-01 challenge for the managed cert arrives over the tailnet on :80,
# already opened by hand in system-configs/nixos/security.nix.
#
# Deployment order: aedilis (DNS) before nixos (cert issuance), same as
# opencode. Reverse-proxying T3 is not an upstream-verified topology — run the
# phase-2 smoke test in docs/t3code-nixos-plan.md before calling it done
# (fallback: Option B, `--lan` + tailscale0-only :3773).
{ config, ... }:
let
  c = config.constants;
  svc = c.services.t3code; # subdomain "t3", port 3773
in
{
  flake.modules.nixos.t3code-catalog =
    { ... }:
    {
      homelab.catalog.t3code = {
        subdomain = svc.subdomain; # fqdn t3.plato-splunk.media
        host = "nixos";

        # Reverse-proxy into the loopback t3code user service.
        backend.reverseProxy.port = svc.port; # 3773

        tls = {
          # Caddy manages the server cert via the internal step-ca (useInternalCA);
          # no security.acme.certs entry.
          cert.shared = { };
          # Client-cert gated: mutual TLS using the step-ca root as trust pool.
          gate.mtls.trustPoolFile = c.ca.rootCert; # alford-root.crt; serverCert "managed"
        };

        # Tailscale-only: the firewall generator opens :443 on tailscale0 alone.
        access.scope.tailnet = { };

        # Emit the t3 A/AAAA on aedilis (-> nixos tailnet addr).
        dns.tailnet = { };

        managedBy = {
          caddy = true;
          firewall = true;
          dns = true;
        };
      };
    };
}
