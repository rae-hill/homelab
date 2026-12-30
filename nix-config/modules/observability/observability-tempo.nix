{ config, ... }:
let
  c = config.constants;
  svc = c.services.tempo;
in
{
  flake.modules.nixos.tempo =
    {
      config,
      lib,
      pkgs,
      ...
    }:
    {
      services.tempo = {
        enable = true;
        settings = {
          server = {
            http_listen_port = svc.port;
            http_listen_address = "127.0.0.1";
            grpc_listen_port = 9095;
            grpc_listen_address = "127.0.0.1";
          };

          distributor = {
            receivers = {
              otlp = {
                protocols = {
                  grpc = {
                    endpoint = "127.0.0.1:${toString svc.grpcPort}";
                    # Kanidm startup can produce large spans
                    max_recv_msg_size_mib = 20;
                  };
                };
              };
            };
          };

          storage = {
            trace = {
              backend = "local";
              local = {
                path = "${svc.stateDir}/traces";
              };
              wal = {
                path = "${svc.stateDir}/wal";
              };
            };
          };

          # Tempo 3.x: the standalone compactor was replaced by backend
          # scheduler/worker compaction jobs; local-blocks + traces_storage
          # were removed (TraceQL metrics use live-store/object storage).
          # Tempo 3 also defaults new component state to /var/tempo, which the
          # DynamicUser cannot create (StateDirectory is /var/lib/tempo) — keep
          # every local path under svc.stateDir.
          backend_scheduler = {
            local_work_path = "${svc.stateDir}/backend-scheduler";
            provider = {
              compaction = {
                compaction = {
                  block_retention = "2160h"; # 90 days
                };
              };
            };
          };

          block_builder = {
            wal = {
              path = "${svc.stateDir}/block-builder/traces";
            };
          };

          live_store = {
            wal = {
              path = "${svc.stateDir}/live-store/traces";
            };
            shutdown_marker_dir = "${svc.stateDir}/live-store/shutdown-marker";
          };

          metrics_generator = {
            ring = {
              instance_addr = "127.0.0.1";
              kvstore = {
                store = "inmemory";
              };
            };
            processor = {
              span_metrics = { };
              service_graphs = { };
            };
            storage = {
              path = "${svc.stateDir}/generator/wal";
              remote_write_flush_deadline = "1m";
              remote_write = [
                {
                  url = "http://127.0.0.1:${toString c.services.prometheus.port}/api/v1/write";
                  send_exemplars = true;
                }
              ];
            };
          };

          overrides = {
            defaults = {
              compaction = {
                block_retention = "2160h"; # 90 days
              };
              metrics_generator = {
                processors = [
                  "span-metrics"
                  "service-graphs"
                ];
              };
            };
          };
        };
      };

      services.failure-notifs.attachServices = [ "tempo" ];
    };
}
