{ config, ... }:
let
  c = config.constants;
  lokiPush = c.services.loki-push;
  ciceroMetrics = c.services.cicero-metrics;
in
{
  flake.modules.nixos.cicero-observability-alloy =
    { config, ... }:
    let
      inherit (config.security.acme.certs."${ciceroMetrics.domain}") directory;
    in
    {
      imports = [ ../../../modules/observability/alloy-collector-impl.nix ];

      # cicero ships its journal to augustus' Loki over the mTLS-gated
      # loki-push vhost; the client key is group-readable, hence the static
      # alloy user and the cicero-observability group.
      services.alloy-collector = {
        enable = true;
        pushUrl = "${lokiPush.url}/loki/api/v1/push";
        tls = {
          caFile = c.ca.rootCert;
          certFile = "${directory}/fullchain.pem";
          keyFile = "${directory}/key.pem";
        };
        extraGroups = [ "cicero-observability" ];
        certUnit = "acme-${ciceroMetrics.domain}.service";
        attachFailureNotifs = true;
      };
    };
}
