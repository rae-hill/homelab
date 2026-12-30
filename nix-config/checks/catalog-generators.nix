{ config, lib, ... }:
let
  # Golden per-host snapshots of the non-DNS catalog generators (pre-refactor
  # baseline). The catalog is now merged globally, so every host sees entries
  # for services on other hosts; these snapshots assert the generators' host
  # filters still emit exactly the local set on each host (caddy, acme,
  # firewall, oidc) and that mini's darwin Caddyfile has the expected sites.
  expected = {
    aedilis = {
      caddy = [
        "http://dns-admin.plato-splunk.media"
        "http://dns-metrics.plato-splunk.media"
        "http://dns.plato-splunk.media"
        "https://dns-admin.plato-splunk.media:8443"
        "https://dns-metrics.plato-splunk.media:9443"
      ];
      acme = [
        "dns-admin.plato-splunk.media"
        "dns-metrics.plato-splunk.media"
        "dns.plato-splunk.media"
      ];
      firewall = {
        tcp = [
          80
          443
          853
        ];
        ts = [
          22
          53
          5252
          8443
          9443
          22481
          22483
        ];
      };
      oidc = [ ];
    };
    augustus = {
      caddy = [
        "http://homelab-api.plato-splunk.media"
        "http://idm.plato-splunk.media"
        "http://postgres-augustus.plato-splunk.media"
        "http://prometheus-client.plato-splunk.media"
        "http://radius.plato-splunk.media"
        "https://calibre-server.plato-splunk.media"
        "https://calibre.plato-splunk.media"
        "https://dev-tools.plato-splunk.media"
        "https://grafana.plato-splunk.media"
        "https://habitsync.plato-splunk.media"
        "https://home-assistant.plato-splunk.media"
        "https://homelab-api.plato-splunk.media"
        "https://homelab.plato-splunk.media"
        "https://idm.plato-splunk.media"
        "https://loki-push.plato-splunk.media"
        "https://openwebui.plato-splunk.media"
        "https://planka.plato-splunk.media"
        "https://prometheus.plato-splunk.media"
        "https://resume.plato-splunk.media"
        "https://rustical.plato-splunk.media"
      ];
      acme = [
        "idm.plato-splunk.media"
        "postgres-augustus.plato-splunk.media"
        "prometheus-client.plato-splunk.media"
        "radius.plato-splunk.media"
      ];
      firewall = {
        tcp = [
          80
          443
          1812
          1813
          5201
        ];
        ts = [
          22
          443
          5252
          5432
          25565
        ];
      };
      oidc = [
        "grafana"
        "habitsync"
        "home-assistant"
        "homelab"
        "openwebui"
        "planka"
        "rustical"
        "step-ca"
        "step-deploy"
        "technitium"
      ];
    };
    cicero = {
      caddy = [
        "http://cicero-metrics.plato-splunk.media"
        "https://ca-monitoring.plato-splunk.media:8443"
        "https://cicero-metrics.plato-splunk.media:8443"
      ];
      acme = [ "cicero-metrics.plato-splunk.media" ];
      firewall = {
        tcp = [ 22 ];
        ts = [
          22
          80
          443
          5252
          8443
        ];
      };
      oidc = [ ];
    };
    nixos = {
      caddy = [
        "http://nixos-alloy.plato-splunk.media"
        "https://nixos-metrics.plato-splunk.media"
        "https://opencode.plato-splunk.media"
        "https://t3.plato-splunk.media"
      ];
      acme = [ "nixos-alloy.plato-splunk.media" ];
      firewall = {
        tcp = [
          10200
          10300
          27036
          27037
          49545
          56503
          58042
        ];
        ts = [
          22
          80
          443
          5252
        ];
      };
      oidc = [ ];
    };
    # praeconinus runs a restricted hand-written deployment (no catalog import);
    # snapshot its hand-written vhost/firewall too so a cross-host catalog leak
    # into the public-facing host is caught.
    praeconinus = {
      caddy = [ "https://praeconinus.neko-bicolor.ts.net:8443" ];
      acme = [ ];
      firewall = {
        tcp = [ 443 ];
        ts = [
          22
          443
          5252
        ];
      };
      oidc = [ ];
    };
  };

  sorted = rs: lib.sort (a: b: a < b) rs;
  attrNamesSorted = cfg: path: sorted (builtins.attrNames (lib.attrByPath path { } cfg));

  actualFor =
    name:
    let
      cfg = config.flake.nixosConfigurations.${name}.config;
      actual = {
        caddy = attrNamesSorted cfg [
          "services"
          "caddy"
          "virtualHosts"
        ];
        acme = attrNamesSorted cfg [
          "security"
          "acme"
          "certs"
        ];
        firewall = {
          tcp = sorted (lib.attrByPath [ "networking" "firewall" "allowedTCPPorts" ] [ ] cfg);
          ts = sorted (
            lib.attrByPath [ "networking" "firewall" "interfaces" "tailscale0" "allowedTCPPorts" ] [ ] cfg
          );
        };
        oidc = attrNamesSorted cfg [
          "services"
          "kanidm"
          "provision"
          "systems"
          "oauth2"
        ];
      };
    in
    {
      inherit actual;
      expected = expected.${name};
      ok = actual == expected.${name};
    };

  nixosResults = lib.mapAttrs (name: _: actualFor name) expected;

  miniFragment =
    config.flake.darwinConfigurations.mini.config.environment.etc."caddy_nix/catalog-sites.caddy".text;
  parseSiteUrl =
    line:
    let
      m = builtins.match "^(https://[^ ]+) \\{$" line;
    in
    if m == null then null else builtins.head m;
  miniActualUrls = sorted (
    lib.filter (x: x != null) (map parseSiteUrl (lib.splitString "\n" miniFragment))
  );
  miniExpectedUrls = sorted [
    "https://jellyfin.plato-splunk.media"
    "https://mini-caddy-metrics.plato-splunk.media"
    "https://mini-jellyfin-metrics.plato-splunk.media"
    "https://openclaw.plato-splunk.media"
  ];
  miniOk = miniActualUrls == miniExpectedUrls;

  failedHosts = lib.attrNames (lib.filterAttrs (_: r: !r.ok) nixosResults);
  allOk = failedHosts == [ ] && miniOk;
in
{
  perSystem =
    { pkgs, system, ... }:
    {
      checks = lib.optionalAttrs (system == "x86_64-linux") {
        catalog-generators =
          if allOk then
            pkgs.runCommand "catalog-generators-check" { } ''
              echo "catalog-generators: caddy/acme/firewall/oidc golden snapshots match on ${toString (builtins.length (lib.attrNames expected))} hosts + mini Caddyfile" > $out
            ''
          else
            throw "catalog-generators: golden mismatch (hosts: ${builtins.toJSON failedHosts}, miniOk: ${toString miniOk})";
      };
    };
}
