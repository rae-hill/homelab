{ config, inputs, ... }:
let
  # `constants` is a flake-parts option, so it is read at the outer scope; the
  # NixOS `config` inside the module below has no constants option.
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
      imports = [ inputs.self.modules.nixos.alloy-collector ];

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
      };

      # HERE, not in the shared collector: `services.failure-notifs` exists only
      # on hosts importing homelab-failure-notifs, and NixOS matches a
      # definition's option PATH against declared options before mkIf
      # discharges its value — a shared module mentioning this path fails to
      # evaluate on a host without the notifier, even with the flag false.
      # cicero's Alloy ships this host's journal to augustus' Loki; if it dies,
      # cicero goes dark in log terms, so it is worth a page.
      services.failure-notifs.attachServices = [ "alloy" ];
    };
}
