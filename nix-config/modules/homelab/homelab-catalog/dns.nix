# DNS record generator (nixos, aedilis only via the import matrix).
#
# DNS is CENTRAL: aedilis must emit records for services on EVERY host. The catalog is
# a flake-level aggregate (`flake.catalog`, defined by options.nix), and every host's
# NixOS `homelab.catalog` is populated from it (complete.nix), so aedilis's
# `config.homelab.catalog` contains every service on every host. The generator filters
# to entries whose `managedBy.dns` is on and whose `dns` attrTag is non-null.
#
# Groups by zone, derives A/AAAA from constants.hosts.<host>.tailscale, and merges the
# non-service static extras (nas + public endpoints + host apexes) from constants.dnsExtraRecords.
# The record attrTag shape matches technitium-provisioning/options.nix. Upsert-only semantics.
#
# See docs/service-consolidation/catalog-and-generators.md §3.6 and dns-records.md.
{ config, ... }@topLevel:
let
  c = topLevel.config.constants;
in
{
  flake.modules.nixos.homelab-service-dns =
    {
      config,
      lib,
      ...
    }:
    let
      inherit (lib)
        attrValues
        groupBy
        concatMap
        mapAttrs
        ;

      tagOf = v: lib.head (lib.attrNames v);

      wanted = attrValues (
        lib.filterAttrs (_: e: e.managedBy.dns && e.dns != null) config.homelab.catalog
      );

      mkRecordsFor =
        e:
        let
          apex = "${e.subdomain}.${e.zone}";
          kind = tagOf e.dns;
        in
        if kind == "cname" then
          [
            {
              CNAME = {
                name = apex;
                cname = e.dns.cname.target;
              };
            }
          ]
        else if kind == "public" then
          [
            {
              A = {
                name = apex;
                address = e.dns.public.v4;
              };
            }
            {
              AAAA = {
                name = apex;
                address = e.dns.public.v6;
              };
            }
          ]
        else
          let
            ts = c.hosts.${e.host}.tailscale;
          in
          [
            {
              A = {
                name = apex;
                address = ts.v4;
              };
            }
            {
              AAAA = {
                name = apex;
                address = ts.v6;
              };
            }
          ];

      byZone = groupBy (e: e.zone) wanted;

      generatedRecordsByZone = mapAttrs (_zone: svcs: concatMap mkRecordsFor svcs) byZone;

      # Non-service outliers (nas LAN record + public endpoint identities + host apexes),
      # keyed by zone. Declared in constants (replaces nasRecords/publicEndpointRecords).
      extrasByZone = c.dnsExtraRecords or { };

      allZoneNames = lib.unique (lib.attrNames generatedRecordsByZone ++ lib.attrNames extrasByZone);

      zones = lib.listToAttrs (
        map (zone: {
          name = zone;
          value = {
            type = "Primary";
            records = (generatedRecordsByZone.${zone} or [ ]) ++ (extrasByZone.${zone} or [ ]);
          };
        }) allZoneNames
      );
    in
    {
      services.technitium-server-complete.provision.ensureDnsRecords.zones = zones;
    };
}
