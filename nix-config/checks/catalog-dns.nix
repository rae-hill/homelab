{ config, lib, ... }:
let
  c = config.constants;

  # Golden snapshot of the service-derived DNS records from the deleted
  # `flake.catalogDns` map (service-registry.nix) — exact set-equality gate for
  # the catalog-as-source-of-truth DNS fold.
  expectedServices = [
    {
      subdomain = "idm";
      host = "augustus";
    }
    {
      subdomain = "openwebui";
      host = "augustus";
    }
    {
      subdomain = "radius";
      host = "augustus";
    }
    {
      subdomain = "home-assistant";
      host = "augustus";
    }
    {
      subdomain = "dev-tools";
      host = "augustus";
    }
    {
      subdomain = "planka";
      host = "augustus";
    }
    {
      subdomain = "postgres-augustus";
      host = "augustus";
    }
    {
      subdomain = "homelab-api";
      host = "augustus";
    }
    {
      subdomain = "homelab";
      host = "augustus";
    }
    {
      subdomain = "resume";
      host = "augustus";
    }
    {
      subdomain = "habitsync";
      host = "augustus";
    }
    {
      subdomain = "calibre";
      host = "augustus";
    }
    {
      subdomain = "calibre-server";
      host = "augustus";
    }
    {
      subdomain = "rustical";
      host = "augustus";
    }
    {
      subdomain = "prometheus";
      host = "augustus";
    }
    {
      subdomain = "prometheus-client";
      host = "augustus";
    }
    {
      subdomain = "grafana";
      host = "augustus";
    }
    {
      subdomain = "loki-push";
      host = "augustus";
    }
    {
      subdomain = "cicero-metrics";
      host = "cicero";
    }
    {
      subdomain = "ca-monitoring";
      host = "cicero";
    }
    {
      subdomain = "jellyfin";
      host = "mini";
    }
    {
      subdomain = "mini-jellyfin-metrics";
      host = "mini";
    }
    {
      subdomain = "mini-caddy-metrics";
      host = "mini";
    }
    {
      subdomain = "openclaw";
      host = "mini";
    }
    {
      subdomain = "opencode";
      host = "nixos";
    }
    {
      subdomain = "t3";
      host = "nixos";
    }
    {
      subdomain = "nixos-alloy";
      host = "nixos";
    }
    {
      subdomain = "nixos-metrics";
      host = "nixos";
    }
    {
      subdomain = "dns-admin";
      host = "aedilis";
    }
    {
      subdomain = "dns-metrics";
      host = "aedilis";
    }
  ];

  norm =
    r:
    let
      t = lib.head (lib.attrNames r);
      p = r.${t};
    in
    {
      type = t;
      name = p.name;
      address = p.address or null;
    };

  serviceRecords = lib.concatMap (
    s:
    let
      ts = c.hosts.${s.host}.tailscale;
      apex = "${s.subdomain}.${c.baseDomain}";
    in
    [
      {
        type = "A";
        name = apex;
        address = ts.v4;
      }
      {
        type = "AAAA";
        name = apex;
        address = ts.v6;
      }
    ]
  ) expectedServices;

  extraRecords = map norm (lib.concatLists (lib.attrValues c.dnsExtraRecords));

  actualZone =
    config.flake.nixosConfigurations.aedilis.config.services.technitium-server-complete.provision.ensureDnsRecords.zones.${c.baseDomain}.records;
  actualRecords = map norm actualZone;

  sortRecords = rs: lib.sort (a: b: builtins.toJSON a < builtins.toJSON b) rs;
  actualSorted = sortRecords actualRecords;
  expectedSorted = sortRecords (serviceRecords ++ extraRecords);
in
{
  perSystem =
    { pkgs, system, ... }:
    {
      checks = lib.optionalAttrs (system == "x86_64-linux") {
        catalog-dns =
          let
            actualFile = pkgs.writeText "catalog-dns-actual.json" (builtins.toJSON actualSorted);
            expectedFile = pkgs.writeText "catalog-dns-expected.json" (builtins.toJSON expectedSorted);
          in
          pkgs.runCommand "catalog-dns-check" { } ''
            ${pkgs.jq}/bin/jq -S . ${actualFile} > actual.json
            ${pkgs.jq}/bin/jq -S . ${expectedFile} > expected.json
            if ! ${pkgs.diffutils}/bin/diff -u expected.json actual.json; then
              echo "catalog-dns: generated zone differs from the golden snapshot" >&2
              echo "  actual: ${toString (builtins.length actualSorted)} records; expected: ${toString (builtins.length expectedSorted)} records" >&2
              exit 1
            fi
            echo "catalog-dns: ${toString (builtins.length expectedSorted)} records match the golden snapshot" > $out
          '';
      };
    };
}
