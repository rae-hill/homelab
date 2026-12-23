# nixos workstation — Alloy journald collector (client cert + mTLS push).
#
# The workstation's journal ships to augustus' `loki-push` vhost over mutual
# TLS. The pipeline itself is the shared collector module
# (modules/observability/observability-alloy-collector.nix, PR #51) — this file
# supplies only the three host-specific things: a client certificate, the group
# that owns its key, and the destination.
#
# WHY A CATALOG ENTRY AND NOT A BARE `security.acme.certs`. The two
# shape-identical precedents already in the fleet are `cicero-metrics` (cicero's
# Alloy client cert) and `prometheus-client` (augustus' scrape client cert):
# both are `clientCertOnly` entries whose cert is consumed OUTBOUND by a
# non-Caddy process, with `reloadCaddy = false` and the consumer named in
# `reloadServices`. Reusing that path buys three things a hand-written
# declaration would have to re-derive:
#
#   1. the ACME directory URL. The generator maps `ca = "internal"` to
#      `constants.ca.acmeDirectoryHttp` — the step-ca provisioner named `http`.
#      That distinction MATTERS: `identity-acme.nix` (the `nixos.acme` module)
#      defaults `security.acme.defaults.server` to `constants.ca.acmeDirectory`,
#      which addresses a provisioner named `acme` that identity-step-ca.nix
#      does not define. Every existing cert in the fleet works only because the
#      generator (or the host) sets `server` PER CERT. A bare declaration
#      leaning on the module defaults would point at a nonexistent directory.
#   2. the `http://<fqdn>` challenge vhost. The owner's instruction was to
#      reuse the Caddy already running on this host rather than add a web
#      server; the generator emits exactly that vhost (a bare `reverse_proxy`
#      to the loopback ACME listener) into services.caddy.virtualHosts, the same
#      mechanism by which opencode/t3 obtain their Caddy-managed certs.
#   3. the attrTag schema, which makes a missing `acmePort` or a forgotten
#      `challenge` block impossible rather than silently wrong.
#
# What the catalog entry does NOT do by itself: emit the DNS record. The
# homelab-service-dns generator reads the FLAKE-level `flake.catalogDns`
# aggregate (service-registry.nix), not the per-host `homelab.catalog` — see
# the comment in homelab-catalog/dns.nix. The `nixos-alloy` line added to that
# aggregate is therefore what makes the name resolvable to the CA; the
# `dns.tailnet` below is declared intent only.
#
# The entry is `clientCertOnly`: the certificate is presented outbound by Alloy
# to loki-push and Caddy never serves it, so no https vhost is generated and no
# listen port is opened (the firewall generator skips clientCertOnly entries).
# Verification of the certificate is loki-push's job — its vhost does
# `client_auth require_and_verify` against the step-ca root, which is why no
# per-cert client-auth configuration is needed on this side.
#
# CERTIFICATE LIFETIME — read before touching the provisioner. The `http`
# provisioner (identity-step-ca.nix) claims defaultTLSCertDuration = 48h and
# maxTLSCertDuration = 73h, so this cert is issued for 48h: lego sends no
# explicit notAfter, so step-ca applies the provisioner default
# (repos/step-ca/acme/api/order.go:271-273). That is already well inside the
# owner's 168h exposure bound. Do NOT "raise" the provisioner to 168h — that
# would LENGTHEN the window this cert type gets. The risk is on the other
# side (a 48h cert behind a daily renewal timer), which is documented in the
# change's report rather than papered over here.
#
# Renewal: `reloadServices = [ "alloy.service" ]` restarts Alloy after a new
# certificate lands, because Alloy reads its tls_config file paths once at
# component load and otherwise keeps presenting the cert it started with.
# `reloadCaddy = false` because no Caddy vhost names this cert.
{ config, inputs, ... }:
let
  c = config.constants;
  cert = c.services.nixos-alloy;
  lokiPush = c.services.loki-push;
  metrics = c.services.nixos-metrics;
  # The fqdn is derived once. `security.acme.certs.<domain>.directory` only
  # exists once the acme generator has contributed the cert for this host, so
  # the cert paths and the acme unit name both derive from this string instead
  # of restating it in three places.
  domain = "${cert.subdomain}.${c.baseDomain}";
in
{
  flake.modules.nixos.host-nixos-observability =
    { config, ... }:
    let
      inherit (config.security.acme.certs."${domain}") directory;
    in
    {
      imports = [ inputs.self.modules.nixos.alloy-collector ];

      # Client certificate: ACME (http-01) from the internal step-ca, for a name
      # that resolves only on the tailnet (the catalogDns entry in
      # service-registry.nix). The challenge reaches Caddy on tailscale0 :80,
      # which host-nixos-security already opens for the opencode/t3 managed
      # certs — this entry adds no firewall rule of its own.
      homelab.catalog.nixos-alloy = {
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
        dns.tailnet = { }; # declared intent; the record itself is catalogDns's job

        managedBy = {
          acme = true;
          dns = true;
        };
      };

      # OWNER DECISION 2026-12-23: acceptTerms is set true deliberately for this
      # work. The CA is the internal step-ca, not Let's Encrypt, so the terms
      # being accepted are not a public CA's — it is a module-level formality.
      # nixpkgs gates every `security.acme.certs` entry behind an assertion on
      # this flag (nixos/modules/security/acme/default.nix:1124-1131), which is
      # why it must be explicit rather than incidental. Deliberately NOT done by
      # importing `nixos.acme`: that module ALSO sets
      # `defaults.server = constants.ca.acmeDirectory` (a provisioner that does
      # not exist) and `defaults.listenHTTP = 127.0.0.1:1360`, leaving a
      # landmine for the next cert declared here without per-cert overrides.
      security.acme = {
        acceptTerms = true;
        defaults.email = c.acme.email;
      };

      # The cert's group. The ACME units chown the cert directory to
      # `acme:<group>` with `u=rwX,g=rX,o=` (acme/default.nix:636-640), so
      # Alloy must be a MEMBER of this group to read key.pem. Named after the
      # host the way cicero uses `cicero-observability`. This is an explicit
      # `users.groups` entry and NOT the catalog's `certGroup` option: that
      # option NAMES an existing group for the ACME unit, it does not create
      # one.
      users.groups.nixos-observability = { };

      # node_exporter metrics for the workstation, mTLS-gated on :443 — the port
      # the opencode vhost already opens on tailscale0 (access.scope.tailnet via
      # the firewall generator). Shares Caddy's managed server cert, so it needs
      # no security.acme.certs entry and no ACME challenge port of its own. The
      # sole consumer is augustus' Prometheus (job "nixos-node"), which is what
      # makes nixos' configuration-revision gauge scrapeable at all.
      homelab.catalog.nixos-metrics = {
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

      # Journald → loki-push over mTLS. A non-null `tls` switches Alloy to a
      # static `alloy` user (in the shared module), which is what makes the
      # group-owned key readable at all.
      services.alloy-collector = {
        enable = true;
        pushUrl = "${lokiPush.url}/loki/api/v1/push";
        tls = {
          caFile = c.ca.rootCert;
          certFile = "${directory}/fullchain.pem";
          keyFile = "${directory}/key.pem";
        };
        extraGroups = [ "nixos-observability" ];
        certUnit = "acme-${domain}.service";
      };

      # node_exporter on the workstation. It did NOT run here before this change
      # (verified live: `systemctl is-active prometheus-node-exporter` = inactive),
      # so the configuration-revision textfile collector had nothing to attach
      # to. Loopback-bound, exactly like cicero/aedilis/augustus; the mTLS Caddy
      # vhost above is the only way in, and `nixos-metrics` opens no NEW port
      # because it reuses the :443 the opencode vhost already opens on tailscale0.
      services.prometheus.exporters.node = {
        enable = true;
        port = 9100;
        listenAddress = "127.0.0.1";
        enabledCollectors = [
          "systemd"
          "processes"
        ];
      };

      # Publishes `homelab_configuration_revision_info` for this host. Requires
      # the exporter above (the module asserts it).
      services.configuration-revision-metric.enable = true;

      # No `services.failure-notifs` wiring here on purpose: nixos does not
      # import homelab-failure-notifs (that module's services exist on
      # augustus/cicero only). The shared collector no longer references it
      # (PR #51), so this host needs nothing.
    };
}
