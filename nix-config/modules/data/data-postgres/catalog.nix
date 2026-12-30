# postgres — catalog entry (manual step-ca cert consumed by the postgres server via postRun).
#
# No https vhost (postgres speaks the PG wire protocol on 5432, not HTTP). The catalog owns only
# the cert + its bare http challenge vhost. The cert uses a `postRun` hook (NOT reloadServices,
# NOT a caddy reload) that kicks postgresql-update-certs. Gated on the flake-level
# constants.services.postgres.enable switch (which host-augustus-programs wires to
# services.peesequel.enable), so disabling postgres removes the catalog entry too.
{ config, lib, ... }:
let
  svc = config.constants.services.postgres; # subdomain "postgres-augustus", acmePort 41872
in
{
  config.flake.catalog = lib.optionalAttrs svc.enable {
    postgres = {
      subdomain = svc.subdomain; # "postgres-augustus"
      host = "augustus";
      backend.none = { }; # no https vhost
      tls.cert.own = {
        ca = "internal";
        acmePort = svc.acmePort; # 41872
        certGroup = "postgres-certs";
        reloadServices = [ ]; # postgres uses postRun, not reloadServices
        reloadCaddy = false; # no Caddy vhost names this cert
        # `@systemctl@` is expanded by the acme generator to the host's immutable
        # config.systemd.package/bin/systemctl path (catalog entries are global).
        postRun = "@systemctl@ start postgresql-update-certs.service";
        challenge = {
          via = "caddy80";
          body.bare = { }; # today's http://postgres-augustus vhost is a bare reverse_proxy
        };
      };
      access.scope.tailnet = { };
      dns.tailnet = { };

      managedBy = {
        acme = true;
        dns = true;
      };
    };
  };
}
