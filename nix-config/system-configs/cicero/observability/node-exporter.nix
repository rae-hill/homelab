{ config, ... }:
{
  flake.modules.nixos.cicero-observability-node-exporter =
    { ... }:
    {
      services.prometheus.exporters.node = {
        enable = true;
        port = 9100;
        listenAddress = "127.0.0.1";
        enabledCollectors = [
          "systemd"
          "processes"
        ];
      };

      # Publish this host's repo revision as `homelab_configuration_revision_info`
      # through the exporter's textfile collector (module asserts the exporter).
      services.configuration-revision-metric.enable = true;
    };
}
